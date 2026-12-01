import crypto from 'node:crypto';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { getRedisClient } from './redis.js';
import {
  CLOUDINARY_DESTROY_TIMEOUT_MS,
  deleteCloudinaryAsset,
  isCloudinaryAssetOwnedBy,
  isCloudinaryConfigured,
  parseEventCoverPublicId,
} from './cloudinary.js';
import {
  BadRequestError,
  ForbiddenError,
  ServiceUnavailableError,
} from '../utils/errors.js';
import { summarizeSafeErrorForLog } from '../utils/logRedaction.js';

export const CLOUDINARY_ASSET_LOCK_TTL_MS = 20_000;
const CLOUDINARY_LOCK_RENEW_INTERVAL_MS = 5_000;
const CLEANUP_TX_TIMEOUT_MS = 15_000;
const CLEANUP_TX_MAX_WAIT_MS = 5_000;
const ATTACH_LOCK_RETRY_ATTEMPTS = 5;
const ATTACH_LOCK_RETRY_DELAY_MS = 100;

function isProductionEnv(): boolean {
  return (process.env.NODE_ENV || env.NODE_ENV) === 'production';
}

export function normalizePublicIdValue(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Validates all Cloudinary publicIds supplied on event create/update and enforces
 * ownership on newly referenced user-scoped assets (`outside-vip/event-covers/<userId>/...`).
 * Legacy unscoped paths (`outside-vip/event-covers/<asset>`) remain valid to preserve existing events.
 */
export function validateEventAssetPublicIds(params: {
  actorUserId: string;
  publicIds: Array<string | null | undefined>;
  existingAllowedPublicIds?: ReadonlySet<string>;
}): void {
  const { actorUserId, publicIds, existingAllowedPublicIds } = params;

  for (const raw of publicIds) {
    const normalized = normalizePublicIdValue(raw);
    if (!normalized) continue;

    const parsed = parseEventCoverPublicId(normalized);
    if (parsed.kind === 'invalid') {
      throw new BadRequestError('Invalid Cloudinary asset identifier.');
    }

    if (parsed.kind === 'scoped') {
      const isOwnedByActor = parsed.ownerUserId === actorUserId;
      const isAlreadyOnExistingEvent = existingAllowedPublicIds?.has(parsed.publicId) ?? false;
      if (!isOwnedByActor && !isAlreadyOnExistingEvent) {
        throw new ForbiddenError(
          'You do not have permission to reference a Cloudinary asset owned by another user.'
        );
      }
    }
  }
}

export function extractScopedAssetIds(publicIds: Array<string | null | undefined>): string[] {
  const unique = new Set<string>();
  for (const raw of publicIds) {
    const normalized = normalizePublicIdValue(raw);
    if (!normalized) continue;
    const parsed = parseEventCoverPublicId(normalized);
    if (parsed.kind === 'scoped') {
      unique.add(parsed.publicId);
    }
  }
  return Array.from(unique).sort();
}

function buildAssetLockKey(publicId: string): string {
  const digest = crypto.createHash('sha256').update(publicId).digest('hex');
  return `cld:asset:lock:${digest}`;
}

/**
 * Acquires deterministic PostgreSQL transaction-scoped advisory locks for the given Cloudinary assets.
 * Prevents concurrent attach/update/delete transactions from racing across READ COMMITTED snapshots.
 */
export async function acquireCloudinaryAssetLocksInTx(
  tx: any,
  publicIds: Array<string | null | undefined>
): Promise<void> {
  if (!tx || typeof tx.$executeRaw !== 'function') return;
  const scopedIds = extractScopedAssetIds(publicIds);
  for (const pid of scopedIds) {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext('cloudinary_asset'), hashtext(${pid}))
    `;
  }
}

/**
 * Coordinates Redis short-lived per-asset locks while attaching scoped assets to an event,
 * preventing attachment from racing with an active Cloudinary deletion HTTP call.
 *
 * In production, Redis unavailability or lock acquisition failure fails closed (503 ServiceUnavailableError)
 * so an attachment cannot proceed while Cloudinary destruction may be in progress.
 */
export async function withCloudinaryAssetAttachLocks<T>(
  publicIds: Array<string | null | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const scopedIds = extractScopedAssetIds(publicIds);
  if (scopedIds.length === 0) {
    return fn();
  }

  const isProduction = isProductionEnv();
  let redis: ReturnType<typeof getRedisClient> | null = null;
  try {
    redis = getRedisClient();
  } catch (err) {
    if (isProduction) {
      throw new ServiceUnavailableError(
        'Asset coordination service is temporarily unavailable. Please retry shortly.',
        'REDIS_UNAVAILABLE'
      );
    }
    console.warn('[Cloudinary] Redis unavailable in non-production; falling back to DB advisory lock:', summarizeSafeErrorForLog(err));
    redis = null;
  }

  if (!redis) {
    if (isProduction) {
      throw new ServiceUnavailableError(
        'Asset coordination service is temporarily unavailable. Please retry shortly.',
        'REDIS_UNAVAILABLE'
      );
    }
    return fn();
  }

  const acquiredLocks: Array<{ key: string; lockId: string }> = [];
  let redisLockOperational = true;

  try {
    for (const pid of scopedIds) {
      const key = buildAssetLockKey(pid);
      const lockId = crypto.randomUUID();
      let acquired = false;

      for (let attempt = 0; attempt < ATTACH_LOCK_RETRY_ATTEMPTS; attempt++) {
        try {
          acquired = await redis.setNxPx(key, lockId, CLOUDINARY_ASSET_LOCK_TTL_MS);
        } catch (err) {
          if (isProduction) {
            throw new ServiceUnavailableError(
              'Asset coordination lock failed. Please retry shortly.',
              'CLOUDINARY_ASSET_LOCK_FAILED'
            );
          }
          console.warn('[Cloudinary] Redis attach lock unavailable, falling back to DB advisory lock:', summarizeSafeErrorForLog(err));
          redisLockOperational = false;
          break;
        }

        if (acquired) {
          acquiredLocks.push({ key, lockId });
          break;
        }

        if (attempt < ATTACH_LOCK_RETRY_ATTEMPTS - 1) {
          await new Promise((resolve) => setTimeout(resolve, ATTACH_LOCK_RETRY_DELAY_MS));
        }
      }

      if (!redisLockOperational) {
        break;
      }

      if (!acquired) {
        throw new ServiceUnavailableError(
          'Image asset is currently being updated or removed. Please retry shortly.',
          'CLOUDINARY_ASSET_LOCK_TIMEOUT'
        );
      }
    }

    return await fn();
  } finally {
    for (const lock of acquiredLocks.reverse()) {
      await redis.delLockIfMatches(lock.key, lock.lockId).catch(() => {});
    }
  }
}

/**
 * Counts all references to a Cloudinary publicId across Event, EventGalleryImage, and EventFeature.
 * Fails closed (throws) if any required model count cannot be verified.
 */
export async function countCloudinaryAssetReferences(publicId: string, db: any = prisma): Promise<{
  eventCount: number;
  galleryCount: number;
  featureCount: number;
  total: number;
}> {
  if (
    !db?.event ||
    typeof db.event.count !== 'function' ||
    !db?.eventGalleryImage ||
    typeof db.eventGalleryImage.count !== 'function' ||
    !db?.eventFeature ||
    typeof db.eventFeature.count !== 'function'
  ) {
    throw new Error('All asset reference tables (Event, EventGalleryImage, EventFeature) must be queryable.');
  }

  const [eventCount, galleryCount, featureCount] = await Promise.all([
    db.event.count({ where: { coverImagePublicId: publicId } }),
    db.eventGalleryImage.count({ where: { publicId } }),
    db.eventFeature.count({ where: { imagePublicId: publicId } }),
  ]);

  return {
    eventCount,
    galleryCount,
    featureCount,
    total: eventCount + galleryCount + featureCount,
  };
}

export interface CleanupOrphanedCloudinaryAssetsParams {
  candidatePublicIds: Array<string | null | undefined>;
  authorizedOwnerIds: string | ReadonlyArray<string>;
  destroyTimeoutMs?: number;
}

export interface CleanupOrphanedCloudinaryAssetsResult {
  deleted: string[];
  skipped: string[];
}

/**
 * Safely deletes orphaned user-scoped Cloudinary assets ONLY after:
 * 1. The owning DB transaction has already committed.
 * 2. Strict folder ownership is verified against `authorizedOwnerIds`.
 * 3. Per-asset Redis lock (with token-checked renewal and release) AND a single PostgreSQL
 *    advisory-locked transaction hold coordination continuously across BOTH the cross-table
 *    reference count (Event, EventGalleryImage, EventFeature) AND the bounded Cloudinary
 *    `destroy` call.
 *
 * Never throws: cleanup failures fail closed (assets are skipped rather than destroyed unprotected).
 */
export async function cleanupOrphanedCloudinaryAssets(
  params: CleanupOrphanedCloudinaryAssetsParams
): Promise<CleanupOrphanedCloudinaryAssetsResult> {
  const { candidatePublicIds, authorizedOwnerIds, destroyTimeoutMs = CLOUDINARY_DESTROY_TIMEOUT_MS } = params;
  const uniqueCandidates = Array.from(
    new Set(
      candidatePublicIds
        .map((id) => normalizePublicIdValue(id))
        .filter((id): id is string => Boolean(id))
    )
  ).sort();

  const deleted: string[] = [];
  const skipped: string[] = [];

  if (uniqueCandidates.length === 0 || !isCloudinaryConfigured()) {
    return { deleted, skipped: uniqueCandidates };
  }

  if (typeof (prisma as any).$transaction !== 'function') {
    console.warn('[Cloudinary] Skipping cleanup because transactional coordination is unavailable.');
    return { deleted, skipped: uniqueCandidates };
  }

  for (const pid of uniqueCandidates) {
    if (!isCloudinaryAssetOwnedBy(pid, authorizedOwnerIds)) {
      skipped.push(pid);
      continue;
    }

    let redis: ReturnType<typeof getRedisClient>;
    const lockKey = buildAssetLockKey(pid);
    const lockId = crypto.randomUUID();
    let lockAcquired = false;

    try {
      redis = getRedisClient();
      lockAcquired = await redis.setNxPx(lockKey, lockId, CLOUDINARY_ASSET_LOCK_TTL_MS);
    } catch (lockErr) {
      console.warn(`[Cloudinary] Skipping cleanup for "${pid}" because lock coordination failed:`, summarizeSafeErrorForLog(lockErr));
      skipped.push(pid);
      continue;
    }

    if (!lockAcquired) {
      console.warn(`[Cloudinary] Skipping cleanup for "${pid}" because asset lock is currently held.`);
      skipped.push(pid);
      continue;
    }

    const renewTimer = setInterval(() => {
      void redis.extendLockIfMatches(lockKey, lockId, CLOUDINARY_ASSET_LOCK_TTL_MS).catch(() => {});
    }, CLOUDINARY_LOCK_RENEW_INTERVAL_MS);
    if (typeof (renewTimer as any).unref === 'function') {
      (renewTimer as any).unref();
    }

    try {
      const wasDeleted = await prisma.$transaction(
        async (tx) => {
          await acquireCloudinaryAssetLocksInTx(tx, [pid]);
          const refs = await countCloudinaryAssetReferences(pid, tx);

          if (refs.total > 0) {
            return false;
          }

          return deleteCloudinaryAsset(pid, {
            authorizedOwnerIds,
            timeoutMs: destroyTimeoutMs,
          });
        },
        {
          timeout: CLEANUP_TX_TIMEOUT_MS,
          maxWait: CLEANUP_TX_MAX_WAIT_MS,
        }
      );

      if (wasDeleted) {
        deleted.push(pid);
      } else {
        skipped.push(pid);
      }
    } catch (err) {
      console.error(`[Cloudinary] Failed safe cleanup check for asset "${pid}":`, summarizeSafeErrorForLog(err));
      skipped.push(pid);
    } finally {
      clearInterval(renewTimer);
      await redis.delLockIfMatches(lockKey, lockId).catch(() => {});
    }
  }

  return { deleted, skipped };
}
