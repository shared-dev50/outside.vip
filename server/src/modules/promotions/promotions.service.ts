import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { env } from '../../config/env.js';
import { getRedisClient } from '../../lib/redis.js';
import { hashRateLimitIdentifier } from '../../lib/session.service.js';
import { BadRequestError } from '../../utils/errors.js';
import {
  ATTRIBUTION_WINDOW_MS,
  CLICK_DEDUP_WINDOW_SECONDS,
  COOKIE_MAX_AGE_SECONDS,
  ALLOWED_QUERY_PARAMS,
  CLICK_ID_QUERY_PARAMS,
  COOKIELESS_CLICK_RETRY_DEDUP_WINDOW_MS,
  COOKIELESS_LINK_BURST_MAX,
  COOKIELESS_LINK_BURST_WINDOW_MS,
  COOKIELESS_IP_SUSTAINED_MAX,
  COOKIELESS_IP_SUSTAINED_WINDOW_MS,
  SIGNED_LINK_BURST_MAX,
  SIGNED_LINK_BURST_WINDOW_MS,
  SIGNED_IP_SUSTAINED_MAX,
  SIGNED_IP_SUSTAINED_WINDOW_MS,
  SIGNED_VISITOR_TOKEN_REGEX,
  MAX_UTM_PARAM_LENGTH,
  MAX_CLICK_ID_PARAM_LENGTH,
  MAX_REFERRER_LENGTH,
  MAX_USER_AGENT_LENGTH,
  isBotUserAgent,
  isValidSlugFormat,
  isValidVisitorToken,
  sanitizeOptionalMetadataField,
} from './promotions.constants.js';

export interface ResolveSlugResult {
  slug: string;
  isPrimary: boolean;
  link: {
    id: string;
    eventId: string;
    type: 'CAMPAIGN' | 'HOST';
    status: 'ACTIVE' | 'DISABLED' | 'ARCHIVED';
    name: string;
    hostMemberId: string | null;
  };
  event: {
    id: string;
    slug: string | null;
    title: string;
    tagline?: string | null;
    description: string;
    coverImageUrl: string;
    isPasswordProtected?: boolean;
    status: string;
    organizerId: string;
  };
}

export interface RecordClickParams {
  rawVid?: string | null;
  canonicalVisitorId?: string | null;
  visitorIdHash?: string | null;
  eventId: string;
  promotionLinkId: string;
  referrer?: string | null;
  userAgent?: string | null;
  utmParams?: Record<string, string>;
  isBot?: boolean;
}

export interface UpsertAttributionParams {
  rawVid: string;
  eventId: string;
  promotionLinkId: string;
  clickedAt?: Date;
  incrementClickCount?: boolean;
}

function signVisitorTokenPayload(payload: string, hmacKey: string): string {
  return crypto
    .createHmac('sha256', hmacKey)
    .update(`outside_vid_sig_v1:${payload}`)
    .digest('hex')
    .slice(0, 32);
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractVisitorTokenSubject(rawVid: string): string {
  const trimmed = rawVid.trim();
  const match = trimmed.match(SIGNED_VISITOR_TOKEN_REGEX);
  return match ? match[1] : trimmed;
}

/**
 * Derives a deterministic, unkeyed canonical visitor ID from the visitor token.
 * For server-signed tokens (`<nonce>_<issuedAt>_<sig>`), uses the stable nonce so
 * re-signing during HMAC key rotation preserves continuity.
 */
export function deriveCanonicalVisitorId(rawVid: string): string {
  if (!isValidVisitorToken(rawVid)) {
    throw new BadRequestError(
      'Invalid or malformed visitor identity token.',
      'INVALID_VISITOR_TOKEN'
    );
  }
  const subject = extractVisitorTokenSubject(rawVid);
  return crypto
    .createHash('sha256')
    .update(`outside_canonical_vid_v1:${subject}`)
    .digest('hex');
}

/**
 * Computes a versioned keyed HMAC hash of the visitor identity subject for tamper-proof lookup.
 */
export function hashVisitorId(
  rawVid: string,
  key = env.PROMOTION_ATTRIBUTION_HMAC_KEY,
  version = env.PROMOTION_ATTRIBUTION_KEY_VERSION
): string {
  if (!isValidVisitorToken(rawVid)) {
    throw new BadRequestError(
      'Invalid or malformed visitor identity token.',
      'INVALID_VISITOR_TOKEN'
    );
  }
  const subject = extractVisitorTokenSubject(rawVid);
  const hmac = crypto
    .createHmac('sha256', key)
    .update(subject)
    .digest('hex');
  return `v${version}:${hmac}`;
}

/**
 * Generates an opaque, integrity-protected server-signed visitor cookie token:
 * `<32-hex-nonce>_<base36-issuedAtSec>_<32-hex-hmac>`.
 */
export function generateVisitorToken(now = Date.now()): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const issuedAtSec = Math.max(0, Math.floor(now / 1000)).toString(36);
  const payload = `${nonce}_${issuedAtSec}`;
  const sig = signVisitorTokenPayload(payload, env.PROMOTION_ATTRIBUTION_HMAC_KEY);
  return `${payload}_${sig}`;
}

export type VerifiedVisitorTokenResult =
  | {
      valid: true;
      nonce: string;
      canonicalSignedToken: string;
      rotated: boolean;
    }
  | {
      valid: false;
    };

/**
 * Verifies an incoming `outside_vid` cookie against server HMAC keys and max-age bounds.
 * Rejects unsigned, forged, tampered, future-dated, or expired visitor tokens.
 */
export function verifySignedVisitorToken(
  rawVid: unknown,
  now = Date.now()
): VerifiedVisitorTokenResult {
  if (!isValidVisitorToken(rawVid)) {
    return { valid: false };
  }

  const trimmed = rawVid.trim();
  const match = trimmed.match(SIGNED_VISITOR_TOKEN_REGEX);
  if (!match) {
    return { valid: false };
  }

  const [, nonce, issuedAtStr, suppliedSig] = match;
  const issuedAtSec = Number.parseInt(issuedAtStr, 36);
  if (!Number.isFinite(issuedAtSec) || issuedAtSec <= 0) {
    return { valid: false };
  }

  const issuedAtMs = issuedAtSec * 1000;
  const maxAgeMs = COOKIE_MAX_AGE_SECONDS * 1000;
  if (issuedAtMs > now + 60_000 || now - issuedAtMs > maxAgeMs) {
    return { valid: false };
  }

  const payload = `${nonce}_${issuedAtStr}`;
  const currentKey = env.PROMOTION_ATTRIBUTION_HMAC_KEY;
  const expectedCurrentSig = signVisitorTokenPayload(payload, currentKey);
  if (timingSafeHexEqual(suppliedSig, expectedCurrentSig)) {
    return {
      valid: true,
      nonce,
      canonicalSignedToken: trimmed,
      rotated: false,
    };
  }

  const previousKey = env.PROMOTION_ATTRIBUTION_HMAC_KEY_PREVIOUS;
  if (previousKey && previousKey !== currentKey) {
    const expectedPrevSig = signVisitorTokenPayload(payload, previousKey);
    if (timingSafeHexEqual(suppliedSig, expectedPrevSig)) {
      return {
        valid: true,
        nonce,
        canonicalSignedToken: `${payload}_${expectedCurrentSig}`,
        rotated: true,
      };
    }
  }

  return { valid: false };
}

/**
 * Filters an incoming query object to only retain whitelisted marketing/tracking params
 * that conform to field-specific maximum length and character bounds.
 * Oversized or malformed values are safely omitted without truncation.
 */
export function extractWhitelistedParams(
  query: Record<string, unknown>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (!ALLOWED_QUERY_PARAMS.has(key)) continue;
    const maxLen = CLICK_ID_QUERY_PARAMS.has(key)
      ? MAX_CLICK_ID_PARAM_LENGTH
      : MAX_UTM_PARAM_LENGTH;
    const sanitized = sanitizeOptionalMetadataField(value, maxLen);
    if (sanitized !== null) {
      result[key] = sanitized;
    }
  }
  return result;
}

/**
 * Resolves a URL slug from the PromotionSlugRegistry, including historical aliases.
 */
export async function resolvePromotionSlug(
  rawSlug: string
): Promise<ResolveSlugResult | null> {
  if (!rawSlug || typeof rawSlug !== 'string') return null;
  const normalizedSlug = rawSlug.trim().toLowerCase();
  if (!isValidSlugFormat(normalizedSlug)) return null;

  const registry = await prisma.promotionSlugRegistry.findUnique({
    where: { slug: normalizedSlug },
    include: {
      promotionLink: {
        include: {
          event: {
            select: {
              id: true,
              slug: true,
              title: true,
              tagline: true,
              description: true,
              coverImageUrl: true,
              isPasswordProtected: true,
              status: true,
              organizerId: true,
            },
          },
        },
      },
    },
  });

  if (!registry || !registry.promotionLink || !registry.promotionLink.event) {
    return null;
  }

  return {
    slug: registry.slug,
    isPrimary: registry.isPrimary,
    link: {
      id: registry.promotionLink.id,
      eventId: registry.promotionLink.eventId,
      type: registry.promotionLink.type,
      status: registry.promotionLink.status,
      name: registry.promotionLink.name,
      hostMemberId: registry.promotionLink.hostMemberId,
    },
    event: registry.promotionLink.event,
  };
}

/**
 * SEC-10 Part E: Evaluates whether a cookie-less human resolver request is permitted
 * to record click and visitor attribution analytics.
 *
 * Combines three short-lived Redis protections keyed by non-reversible SHA-256 digests:
 * 1. 30-second duplicate/retry deduplication per (ipHash, promotionLinkId, slugHash, uaHash)
 *    to prevent immediate cookie-less retries from counting as new clicks or unique visitors.
 * 2. 60-second per-(ipHash, promotionLinkId) burst ceiling (3 cookie-less clicks/min)
 *    to allow distinct first-time visitors behind a shared NAT while stopping User-Agent/alias rotation floods.
 * 3. 60-second per-ipHash global ceiling (15 cookie-less clicks/min) across all promotional links.
 *
 * Resilience policy on Redis failure:
 * - Navigation and cookie issuance in handleShortLinkRedirect fail OPEN (HTTP 302 redirect still succeeds).
 * - Cookie-less database analytics recording fails CLOSED (returns false) so an attacker cannot
 *   exploit a Redis outage to flood PostgreSQL with synthetic visitor records.
 */
export async function shouldRecordCookielessResolverAnalytics(params: {
  ip?: string | null;
  promotionLinkId: string;
  slug: string;
  userAgent?: string | null;
}): Promise<boolean> {
  const { ip, promotionLinkId, slug, userAgent } = params;
  const ipHash = hashRateLimitIdentifier(ip || 'unknown');
  const slugHash = hashRateLimitIdentifier((slug || '').slice(0, 64).toLowerCase());
  const safeUa = sanitizeOptionalMetadataField(userAgent, MAX_USER_AGENT_LENGTH) || 'unknown';
  const uaHash = hashRateLimitIdentifier(safeUa.toLowerCase());

  try {
    const redis = getRedisClient();

    // 1. Short-lived duplicate/retry deduplication for identical cookie-less requests
    const retryDedupKey = `cookieless_dedup:${ipHash}:${promotionLinkId}:${slugHash}:${uaHash}`;
    const isFirstRetry = await redis.setNxPx(
      retryDedupKey,
      '1',
      COOKIELESS_CLICK_RETRY_DEDUP_WINDOW_MS
    );
    if (!isFirstRetry) {
      return false;
    }

    // 2. Per-IP per-link burst budget (allows distinct NAT visitors while bounding link floods)
    const linkBurstKey = `ratelimit:cookieless_link:${ipHash}:${promotionLinkId}`;
    const linkBurstCount = await redis.incrWithTtl(
      linkBurstKey,
      COOKIELESS_LINK_BURST_WINDOW_MS
    );
    if (linkBurstCount > COOKIELESS_LINK_BURST_MAX) {
      console.warn('[Promotions] Cookie-less link burst limit exceeded; suppressing analytics write', {
        event: 'RATE_LIMIT_TRIGGERED',
        scope: 'cookieless_resolver_link_burst',
        linkId: promotionLinkId,
      });
      return false;
    }

    // 3. Per-IP global resolver sustained budget across all links
    const ipSustainedKey = `ratelimit:cookieless_ip:${ipHash}`;
    const ipSustainedCount = await redis.incrWithTtl(
      ipSustainedKey,
      COOKIELESS_IP_SUSTAINED_WINDOW_MS
    );
    if (ipSustainedCount > COOKIELESS_IP_SUSTAINED_MAX) {
      console.warn('[Promotions] Cookie-less global IP limit exceeded; suppressing analytics write', {
        event: 'RATE_LIMIT_TRIGGERED',
        scope: 'cookieless_resolver_ip_sustained',
        linkId: promotionLinkId,
      });
      return false;
    }

    return true;
  } catch {
    console.warn('[Promotions] Redis unavailable during cookie-less resolver check; failing closed for analytics write', {
      event: 'COOKIELESS_RESOLVER_REDIS_OUTAGE',
      linkId: promotionLinkId,
    });
    return false;
  }
}

/**
 * SEC-12: Bounds analytics writes for verified signed-cookie requests per trusted IP so
 * replaying harvested valid cookies from one network cannot inflate unique visitors or clicks,
 * while exempting already-deduplicated repeat clicks (`click_dedup`) and failing closed for
 * DB analytics writes during a Redis outage (redirect still succeeds).
 */
export async function shouldRecordSignedResolverAnalytics(params: {
  ip?: string | null;
  promotionLinkId: string;
  canonicalVisitorId: string;
}): Promise<boolean> {
  const { ip, promotionLinkId, canonicalVisitorId } = params;
  const ipHash = hashRateLimitIdentifier(ip || 'unknown');

  try {
    const redis = getRedisClient();

    const alreadyDeduplicated = await redis.get(
      `click_dedup:${canonicalVisitorId}:${promotionLinkId}`
    );
    if (alreadyDeduplicated) {
      return true;
    }

    const linkBurst = await redis.consumeSlidingWindowRateLimit(
      `ratelimit:signed_link:${ipHash}:${promotionLinkId}`,
      SIGNED_LINK_BURST_MAX,
      SIGNED_LINK_BURST_WINDOW_MS
    );
    if (!linkBurst.allowed) {
      return false;
    }

    const ipSustained = await redis.consumeSlidingWindowRateLimit(
      `ratelimit:signed_ip:${ipHash}`,
      SIGNED_IP_SUSTAINED_MAX,
      SIGNED_IP_SUSTAINED_WINDOW_MS
    );
    if (!ipSustained.allowed) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Records a click event with bot detection and 15-minute deduplication via Redis.
 */
export async function recordPromotionClick(
  params: RecordClickParams
): Promise<boolean> {
  const {
    canonicalVisitorId,
    visitorIdHash,
    eventId,
    promotionLinkId,
    referrer,
    userAgent,
    utmParams = {},
    isBot = false,
  } = params;

  // 1. Bots are completely ignored for click recording and attribution
  if (isBot || isBotUserAgent(userAgent)) {
    return false;
  }

  // 2. 15-minute Redis click deduplication if visitor identity is present
  if (canonicalVisitorId) {
    try {
      const redis = getRedisClient();
      const dedupKey = `click_dedup:${canonicalVisitorId}:${promotionLinkId}`;
      const isNewClick = await redis.setNxPx(
        dedupKey,
        '1',
        CLICK_DEDUP_WINDOW_SECONDS * 1000
      );

      if (!isNewClick) {
        // Duplicate click within 15-minute window; skip raw log insert
        return false;
      }
    } catch {
      // Redis unavailable: proceed gracefully with database write
    }
  }

  // 3. Insert raw PromotionClick record with bounded optional metadata
  const safeReferrer = sanitizeOptionalMetadataField(referrer, MAX_REFERRER_LENGTH);
  const safeUserAgent = sanitizeOptionalMetadataField(userAgent, MAX_USER_AGENT_LENGTH);
  const safeUtmParams = extractWhitelistedParams(utmParams as Record<string, unknown>);

  await prisma.promotionClick.create({
    data: {
      eventId,
      promotionLinkId,
      visitorIdHash: visitorIdHash || null,
      canonicalVisitorId: canonicalVisitorId || null,
      referrer: safeReferrer,
      userAgent: safeUserAgent,
      utmSource: safeUtmParams.utm_source || null,
      utmMedium: safeUtmParams.utm_medium || null,
      utmCampaign: safeUtmParams.utm_campaign || null,
      utmTerm: safeUtmParams.utm_term || null,
      utmContent: safeUtmParams.utm_content || null,
      fbclid: safeUtmParams.fbclid || null,
      gclid: safeUtmParams.gclid || null,
      ttclid: safeUtmParams.ttclid || null,
    },
  });

  return true;
}

/**
 * Upserts persistent event-specific visitor attribution and daily visitor-day records.
 * Uses PostgreSQL advisory locking for collision-safe serialization across key rotations.
 */
export async function upsertVisitorAttribution(
  params: UpsertAttributionParams
): Promise<{
  canonicalVisitorId: string;
  visitorIdHash: string;
  expiresAt: Date;
}> {
  const { rawVid, eventId, promotionLinkId } = params;
  const clickedAt = params.clickedAt || new Date();
  const shouldIncrementClickCount = params.incrementClickCount ?? true;

  const canonicalVisitorId = deriveCanonicalVisitorId(rawVid);
  const currentKey = env.PROMOTION_ATTRIBUTION_HMAC_KEY;
  const currentVersion = env.PROMOTION_ATTRIBUTION_KEY_VERSION;
  const visitorIdHashV2 = hashVisitorId(rawVid, currentKey, currentVersion);

  const prevKey = env.PROMOTION_ATTRIBUTION_HMAC_KEY_PREVIOUS;
  const visitorIdHashV1 =
    prevKey && prevKey !== currentKey ? hashVisitorId(rawVid, prevKey, 'v1') : null;

  // Execute database attribution update within a transaction
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // 1. Transaction-scoped advisory lock serializes concurrent visits for this (event, visitor)
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(
        (hashtext(${eventId})::BIGINT << 32) | (hashtext(${canonicalVisitorId})::BIGINT & 4294967295)
      )
    `;

    // 2. Query existing attribution record by unique (canonicalVisitorId, eventId)
    const existing = await tx.promotionVisitorAttribution.findUnique({
      where: {
        canonicalVisitorId_eventId: {
          canonicalVisitorId,
          eventId,
        },
      },
    });

    // 3. Determine winning click timestamp and winning promotionLinkId (last-click-wins)
    let winningClick = clickedAt;
    let winningLink = promotionLinkId;

    if (existing && existing.clickedAt > clickedAt) {
      // Delayed older request cannot overwrite a newer click
      winningClick = existing.clickedAt;
      winningLink = existing.promotionLinkId;
    }

    // Expiration is strictly calculated from the winning click (30-day attribution window)
    const expiresAt = new Date(winningClick.getTime() + ATTRIBUTION_WINDOW_MS);

    // 4. Atomic upsert into PromotionVisitorAttribution keyed by (canonicalVisitorId, eventId)
    // Upgrades visitorIdHash to latest key version in-place without creating duplicate records
    await tx.promotionVisitorAttribution.upsert({
      where: {
        canonicalVisitorId_eventId: {
          canonicalVisitorId,
          eventId,
        },
      },
      create: {
        canonicalVisitorId,
        visitorIdHash: visitorIdHashV2,
        eventId,
        promotionLinkId: winningLink,
        clickedAt: winningClick,
        expiresAt,
      },
      update: {
        visitorIdHash: visitorIdHashV2,
        promotionLinkId: winningLink,
        clickedAt: winningClick,
        expiresAt,
      },
    });

    // 5. Upsert into PromotionVisitorDay using canonicalVisitorId
    const visitDate = new Date(
      Date.UTC(clickedAt.getUTCFullYear(), clickedAt.getUTCMonth(), clickedAt.getUTCDate())
    );

    await tx.promotionVisitorDay.upsert({
      where: {
        promotionLinkId_canonicalVisitorId_visitDate: {
          promotionLinkId: winningLink,
          canonicalVisitorId,
          visitDate,
        },
      },
      create: {
        eventId,
        promotionLinkId: winningLink,
        canonicalVisitorId,
        visitDate,
        clickCount: shouldIncrementClickCount ? 1 : 0,
      },
      update: shouldIncrementClickCount
        ? {
            clickCount: { increment: 1 },
          }
        : {},
    });

    return { canonicalVisitorId, visitorIdHash: visitorIdHashV2, expiresAt, winningLink };
  });

  // 7. Synchronize Redis cache post-commit (Redis failure does not fail the request)
  try {
    const redis = getRedisClient();
    const remainingMs = result.expiresAt.getTime() - Date.now();
    if (remainingMs > 0) {
      await redis.setPx(
        `visitor_attr:${eventId}:${canonicalVisitorId}`,
        result.winningLink,
        remainingMs
      );
      await redis.setPx(
        `visitor_attr:${eventId}:${result.visitorIdHash}`,
        result.winningLink,
        remainingMs
      );
    }
  } catch (err) {
    console.warn('[Promotions] Redis attribution cache sync failed (falling back to DB):', err);
  }

  return {
    canonicalVisitorId: result.canonicalVisitorId,
    visitorIdHash: result.visitorIdHash,
    expiresAt: result.expiresAt,
  };
}

export interface PrunePromotionClicksResult {
  deletedCount: number;
  cutoffDate: Date;
}

/**
 * Prunes raw PromotionClick log records older than the specified retention window (default 90 days).
 * Independent analytics summaries (PromotionVisitorDay) and persistent attribution (PromotionVisitorAttribution)
 * are strictly preserved and unaffected.
 */
export async function pruneExpiredPromotionClicks(
  olderThanDays = 90
): Promise<PrunePromotionClicksResult> {
  const cutoffDate = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);

  const result = await prisma.promotionClick.deleteMany({
    where: {
      clickedAt: {
        lt: cutoffDate,
      },
    },
  });

  return {
    deletedCount: result.count,
    cutoffDate,
  };
}
