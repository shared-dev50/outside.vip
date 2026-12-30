import crypto from 'crypto';
import net from 'net';
import { Request, Response } from 'express';
import { Role, AccountStatus, Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { getRedisClient } from './redis.js';
import { ServiceUnavailableError, TooManyRequestsError } from '../utils/errors.js';

export const SESSION_COOKIE_NAME = '__Host-outside_sid';
export const SESSION_PREFIX = 'sess:';
export const USER_SESSIONS_PREFIX = 'user_sessions:';
export const USER_AUTH_CACHE_PREFIX = 'user_auth_cache:';
export const USER_AUTH_VERSION_PREFIX = 'user_auth_ver:';
export const USER_SESSION_VERSION_PREFIX = 'user_sess_ver:';

export interface StoredSessionRecord {
  sessionId: string;
  userId: string;
  verifierHash: string;
  csrfToken: string;
  sessionVersion?: number;
  createdAt: number;
  lastActiveAt: number;
  absoluteExpiresAt: number;
  ipAddress: string | null;
  userAgent: string | null;
}

const emergencySessionVersionFloor = new Map<string, { minVersion: number; recordedAt: number }>();

export function recordEmergencySessionVersionFloor(userId: string, minVersion: number): void {
  const existing = emergencySessionVersionFloor.get(userId);
  if (!existing || minVersion > existing.minVersion) {
    emergencySessionVersionFloor.set(userId, { minVersion, recordedAt: Date.now() });
  }
  if (emergencySessionVersionFloor.size > 1000) {
    const cutoff = Date.now() - 60_000;
    for (const [k, v] of emergencySessionVersionFloor.entries()) {
      if (v.recordedAt < cutoff) {
        emergencySessionVersionFloor.delete(k);
      }
    }
  }
}

export function getEmergencySessionVersionFloor(userId: string): number | null {
  const entry = emergencySessionVersionFloor.get(userId);
  if (!entry) return null;
  if (Date.now() - entry.recordedAt > 60_000) {
    emergencySessionVersionFloor.delete(userId);
    return null;
  }
  return entry.minVersion;
}

export function clearEmergencySessionVersionFloorForTests(): void {
  emergencySessionVersionFloor.clear();
}

export async function getCachedUserSessionVersion(userId: string): Promise<number | null> {
  try {
    const redis = getRedisClient();
    const raw = await redis.get(`${USER_SESSION_VERSION_PREFIX}${userId}`);
    if (raw === null) return null;
    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  } catch (err) {
    wrapRedisError(err);
  }
}

export async function setCachedUserSessionVersion(
  userId: string,
  sessionVersion: number
): Promise<void> {
  try {
    const redis = getRedisClient();
    const normalized = Number.isFinite(sessionVersion) && sessionVersion >= 0
      ? Math.floor(sessionVersion)
      : 0;
    await redis.setPx(
      `${USER_SESSION_VERSION_PREFIX}${userId}`,
      String(normalized),
      getUserAuthCacheTtlMs()
    );
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Atomically persists a strictly monotonic durable session-version floor inside the
 * same PostgreSQL transaction as a password reset or password change so every instance
 * immediately rejects older sessions even if post-commit Redis invalidation fails.
 */
export async function recordDurableSessionInvalidationTx(
  tx: Prisma.TransactionClient,
  userId: string,
  minSessionVersion: number
): Promise<void> {
  const normalized =
    Number.isFinite(minSessionVersion) && minSessionVersion >= 0
      ? Math.floor(minSessionVersion)
      : 0;
  await tx.$executeRaw`
    INSERT INTO "SessionInvalidation" ("userId", "minSessionVersion", "updatedAt")
    VALUES (${userId}, ${normalized}, NOW())
    ON CONFLICT ("userId") DO UPDATE
    SET
      "minSessionVersion" = GREATEST("SessionInvalidation"."minSessionVersion", EXCLUDED."minSessionVersion"),
      "updatedAt" = NOW()
  `;
}

export interface IssuedSession {
  sessionId: string;
  rawCookieValue: string;
  csrfToken: string;
  record: StoredSessionRecord;
}

/**
 * Contains authorization fields and email identity cached in Redis (30s TTL).
 */
export interface CachedUserAuthRecord {
  userId: string;
  email: string;
  role: Role;
  emailVerified: boolean;
  accountStatus: AccountStatus;
}

export function getSessionIdleTimeoutMs(): number {
  const raw = process.env.SESSION_IDLE_TIMEOUT_MS;
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return env.SESSION_IDLE_TIMEOUT_MS || 1_800_000;
}

export function getSessionAbsoluteTimeoutMs(): number {
  const raw = process.env.SESSION_ABSOLUTE_TIMEOUT_MS;
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return env.SESSION_ABSOLUTE_TIMEOUT_MS || 604_800_000;
}

export function getUserAuthCacheTtlMs(): number {
  const raw = process.env.USER_AUTH_CACHE_TTL_MS;
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return env.USER_AUTH_CACHE_TTL_MS || 30_000;
}

export function computeSessionVerifierHash(sessionSecret: string): string {
  return crypto.createHash('sha256').update(sessionSecret, 'utf8').digest('hex');
}

export function timingSafeHexEquals(aHex: string, bHex: string): boolean {
  const aBuf = Buffer.from(aHex, 'utf8');
  const bBuf = Buffer.from(bHex, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function wrapRedisError(err: unknown): never {
  if (err instanceof ServiceUnavailableError) {
    throw err;
  }
  const message = err instanceof Error ? err.message : 'Unknown Redis error';
  throw new ServiceUnavailableError(
    `Authentication session store is temporarily unavailable (${message}).`,
    'AUTH_STORE_UNAVAILABLE'
  );
}

/**
 * Generates a cryptographically random session with 128-bit sessionId,
 * 256-bit sessionSecret (stored only as a SHA-256 verifier in Redis), and 256-bit csrfToken.
 */
export async function createSession(params: {
  userId: string;
  sessionVersion?: number;
  ipAddress?: string | null;
  userAgent?: string | null;
  preserveCreatedAt?: number;
  preserveAbsoluteExpiresAt?: number;
}): Promise<IssuedSession> {
  try {
    const redis = getRedisClient();
    const now = Date.now();
    const idleTimeoutMs = getSessionIdleTimeoutMs();
    const absoluteTimeoutMs = getSessionAbsoluteTimeoutMs();

    // 128 bits of entropy for sessionId, 256 bits for sessionSecret, 256 bits for csrfToken
    const sessionId = crypto.randomBytes(16).toString('base64url');
    const sessionSecret = crypto.randomBytes(32).toString('base64url');
    const csrfToken = crypto.randomBytes(32).toString('base64url');
    const verifierHash = computeSessionVerifierHash(sessionSecret);

    const createdAt = params.preserveCreatedAt ?? now;
    const absoluteExpiresAt = params.preserveAbsoluteExpiresAt ?? createdAt + absoluteTimeoutMs;
    const effectiveTtlMs = Math.max(1, Math.min(idleTimeoutMs, absoluteExpiresAt - now));

    const record: StoredSessionRecord = {
      sessionId,
      userId: params.userId,
      verifierHash,
      csrfToken,
      sessionVersion:
        typeof params.sessionVersion === 'number' && Number.isFinite(params.sessionVersion)
          ? Math.floor(params.sessionVersion)
          : 0,
      createdAt,
      lastActiveAt: now,
      absoluteExpiresAt,
      ipAddress: params.ipAddress ?? null,
      userAgent: params.userAgent ?? null,
    };

    const sessionKey = `${SESSION_PREFIX}${sessionId}`;
    const userSessionsKey = `${USER_SESSIONS_PREFIX}${params.userId}`;

    await redis.setPx(sessionKey, JSON.stringify(record), effectiveTtlMs);
    try {
      await redis.saddWithTtl(
        userSessionsKey,
        sessionId,
        Math.max(1, absoluteExpiresAt - now)
      );
    } catch (err) {
      await redis.del(sessionKey).catch(() => {});
      throw err;
    }

    return {
      sessionId,
      rawCookieValue: `${sessionId}.${sessionSecret}`,
      csrfToken,
      record,
    };
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Validates `<sessionId>.<sessionSecret>` against Redis on every authenticated request.
 * Enforces the 30-minute idle timeout and 7-day absolute lifetime.
 * When `options.touch !== false` (default), refreshes `lastActiveAt` and extends sliding Redis TTL.
 * When `options.touch === false` (strictly for passive read-only background polling), validates all
 * expiry and cryptographic checks without extending the idle timeout or writing to Redis.
 * Fails closed (throws 503 ServiceUnavailableError) if Redis is unreachable.
 */
export async function validateAndTouchSession(
  rawCookieValue: string,
  options?: { touch?: boolean }
): Promise<StoredSessionRecord | null> {
  if (!rawCookieValue || typeof rawCookieValue !== 'string') {
    return null;
  }

  const dotIndex = rawCookieValue.indexOf('.');
  if (dotIndex <= 0 || dotIndex === rawCookieValue.length - 1) {
    return null;
  }

  const sessionId = rawCookieValue.slice(0, dotIndex).trim();
  const sessionSecret = rawCookieValue.slice(dotIndex + 1).trim();
  if (!sessionId || !sessionSecret) {
    return null;
  }

  try {
    const redis = getRedisClient();
    const sessionKey = `${SESSION_PREFIX}${sessionId}`;
    const rawJson = await redis.get(sessionKey);
    if (!rawJson) {
      return null;
    }

    let record: StoredSessionRecord;
    try {
      record = JSON.parse(rawJson) as StoredSessionRecord;
    } catch {
      await redis.del(sessionKey);
      return null;
    }

    const incomingHash = computeSessionVerifierHash(sessionSecret);
    if (!timingSafeHexEquals(incomingHash, record.verifierHash)) {
      return null;
    }

    const now = Date.now();
    const idleTimeoutMs = getSessionIdleTimeoutMs();

    // Enforce 7-day absolute lifetime and 30-minute idle timeout
    if (
      now >= record.absoluteExpiresAt ||
      now - record.lastActiveAt > idleTimeoutMs
    ) {
      await redis.del(sessionKey);
      await redis.srem(`${USER_SESSIONS_PREFIX}${record.userId}`, sessionId);
      return null;
    }

    if (options?.touch !== false) {
      // Sliding idle timeout renewal capped by absoluteExpiresAt
      record.lastActiveAt = now;
      const remainingAbsoluteMs = record.absoluteExpiresAt - now;
      const nextTtlMs = Math.max(1, Math.min(idleTimeoutMs, remainingAbsoluteMs));
      await redis.setPx(sessionKey, JSON.stringify(record), nextTtlMs);
    }

    return record;
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Rotates a session identifier after login or privilege/verification changes.
 * Destroys the old session ID immediately and issues a new sessionId + sessionSecret + csrfToken.
 */
export async function rotateSession(params: {
  oldSessionId?: string | null;
  userId: string;
  sessionVersion?: number;
  ipAddress?: string | null;
  userAgent?: string | null;
  preserveLifetime?: boolean;
}): Promise<IssuedSession> {
  try {
    const redis = getRedisClient();
    let preserveCreatedAt: number | undefined;
    let preserveAbsoluteExpiresAt: number | undefined;
    let preserveSessionVersion: number | undefined = params.sessionVersion;

    if (params.oldSessionId) {
      const oldKey = `${SESSION_PREFIX}${params.oldSessionId}`;
      const existingRaw = await redis.get(oldKey);
      if (existingRaw) {
        try {
          const parsed = JSON.parse(existingRaw) as StoredSessionRecord;
          if (parsed.userId === params.userId && preserveSessionVersion === undefined) {
            preserveSessionVersion = parsed.sessionVersion;
          }
          if (params.preserveLifetime && parsed.userId === params.userId) {
            preserveCreatedAt = parsed.createdAt;
            preserveAbsoluteExpiresAt = parsed.absoluteExpiresAt;
          }
          await redis.srem(`${USER_SESSIONS_PREFIX}${parsed.userId}`, params.oldSessionId);
        } catch {
          // Ignore malformed record
        }
      }
      await redis.del(oldKey);
      await redis.setPx(`rotated_sess_user:${params.oldSessionId}`, params.userId, 60_000);
    }

    return await createSession({
      userId: params.userId,
      sessionVersion: preserveSessionVersion,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      preserveCreatedAt,
      preserveAbsoluteExpiresAt,
    });
  } catch (err) {
    wrapRedisError(err);
  }
}

export async function revokeSession(sessionId: string, userId?: string): Promise<boolean> {
  try {
    const redis = getRedisClient();
    const sessionKey = `${SESSION_PREFIX}${sessionId}`;
    let ownerId = userId;

    if (!ownerId) {
      const raw = await redis.get(sessionKey);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as StoredSessionRecord;
          ownerId = parsed.userId;
        } catch {
          // Ignore
        }
      }
    }

    const deleted = await redis.del(sessionKey);
    if (ownerId) {
      await redis.srem(`${USER_SESSIONS_PREFIX}${ownerId}`, sessionId);
    }
    return deleted > 0;
  } catch (err) {
    wrapRedisError(err);
  }
}

export async function revokeAllUserSessions(
  userId: string,
  exceptSessionId?: string
): Promise<number> {
  try {
    const redis = getRedisClient();
    const userSessionsKey = `${USER_SESSIONS_PREFIX}${userId}`;
    const sessionIds = await redis.smembers(userSessionsKey);

    const toDelete = sessionIds.filter((sid) => sid !== exceptSessionId);
    if (toDelete.length > 0) {
      await redis.del(...toDelete.map((sid) => `${SESSION_PREFIX}${sid}`));
      await redis.srem(userSessionsKey, ...toDelete);
    }

    if (!exceptSessionId) {
      await redis.del(userSessionsKey);
    }

    return toDelete.length;
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Applies fail-closed in-process and Redis bulk invalidation after a durable
 * `sessionVersion` increment and `SessionInvalidation` floor commit in PostgreSQL.
 */
export async function finalizeStrictSessionInvalidation(
  userId: string,
  nextSessionVersion: number
): Promise<number> {
  recordEmergencySessionVersionFloor(userId, nextSessionVersion);
  await invalidateUserAuthCache(userId);
  await setCachedUserSessionVersion(userId, nextSessionVersion);
  return await revokeAllUserSessions(userId);
}

export async function listUserSessions(userId: string): Promise<
  Array<{
    sessionId: string;
    createdAt: number;
    lastActiveAt: number;
    absoluteExpiresAt: number;
    ipAddress: string | null;
    userAgent: string | null;
  }>
> {
  try {
    const redis = getRedisClient();
    const userSessionsKey = `${USER_SESSIONS_PREFIX}${userId}`;
    const sessionIds = await redis.smembers(userSessionsKey);
    const active: Array<{
      sessionId: string;
      createdAt: number;
      lastActiveAt: number;
      absoluteExpiresAt: number;
      ipAddress: string | null;
      userAgent: string | null;
    }> = [];
    const staleIds: string[] = [];

    for (const sid of sessionIds) {
      const raw = await redis.get(`${SESSION_PREFIX}${sid}`);
      if (!raw) {
        staleIds.push(sid);
        continue;
      }
      try {
        const parsed = JSON.parse(raw) as StoredSessionRecord;
        active.push({
          sessionId: parsed.sessionId,
          createdAt: parsed.createdAt,
          lastActiveAt: parsed.lastActiveAt,
          absoluteExpiresAt: parsed.absoluteExpiresAt,
          ipAddress: parsed.ipAddress,
          userAgent: parsed.userAgent,
        });
      } catch {
        staleIds.push(sid);
      }
    }

    if (staleIds.length > 0) {
      await redis.srem(userSessionsKey, ...staleIds);
    }

    return active.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  } catch (err) {
    wrapRedisError(err);
  }
}

export async function getCachedUserAuth(userId: string): Promise<CachedUserAuthRecord | null> {
  try {
    const redis = getRedisClient();
    const raw = await redis.get(`${USER_AUTH_CACHE_PREFIX}${userId}`);
    if (!raw) return null;

    try {
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed.userId !== 'string' ||
        typeof parsed.email !== 'string' ||
        !parsed.email.trim() ||
        typeof parsed.role !== 'string' ||
        typeof parsed.emailVerified !== 'boolean' ||
        typeof parsed.accountStatus !== 'string'
      ) {
        // Treat legacy or incomplete records missing email as cache misses
        await redis.del(`${USER_AUTH_CACHE_PREFIX}${userId}`).catch(() => {});
        return null;
      }
      return {
        userId: parsed.userId,
        email: parsed.email.trim().toLowerCase(),
        role: parsed.role as Role,
        emailVerified: parsed.emailVerified,
        accountStatus: parsed.accountStatus as AccountStatus,
      };
    } catch {
      await redis.del(`${USER_AUTH_CACHE_PREFIX}${userId}`).catch(() => {});
      return null;
    }
  } catch (err) {
    wrapRedisError(err);
  }
}

export async function getUserAuthCacheVersion(userId: string): Promise<string> {
  try {
    const redis = getRedisClient();
    const ver = await redis.get(`${USER_AUTH_VERSION_PREFIX}${userId}`);
    return ver ?? '0';
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Atomically populates `user_auth_cache:<userId>` (30s TTL) with
 * `{ userId, email, role, emailVerified, accountStatus }` if and only if
 * `user_auth_ver:<userId>` still matches `expectedVersion`.
 */
export async function populateUserAuthCacheAtomically(
  record: CachedUserAuthRecord,
  expectedVersion: string
): Promise<boolean> {
  try {
    const redis = getRedisClient();
    const minimalPayload: CachedUserAuthRecord = {
      userId: record.userId,
      email: (record.email || '').trim().toLowerCase(),
      role: record.role,
      emailVerified: record.emailVerified,
      accountStatus: record.accountStatus,
    };

    return await redis.setUserCacheIfVersionMatches(
      `${USER_AUTH_CACHE_PREFIX}${record.userId}`,
      `${USER_AUTH_VERSION_PREFIX}${record.userId}`,
      expectedVersion,
      JSON.stringify(minimalPayload),
      getUserAuthCacheTtlMs()
    );
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Immediately invalidates `user_auth_cache:<userId>` and atomically increments
 * `user_auth_ver:<userId>` so any in-flight DB read cannot repopulate stale data.
 */
export async function invalidateUserAuthCache(userId: string): Promise<number> {
  try {
    const redis = getRedisClient();
    const [nextVer] = await Promise.all([
      redis.invalidateUserCacheAtomically(
        `${USER_AUTH_CACHE_PREFIX}${userId}`,
        `${USER_AUTH_VERSION_PREFIX}${userId}`
      ),
      redis.del(`${USER_SESSION_VERSION_PREFIX}${userId}`),
    ]);
    return nextVer;
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Resolves a user's authorization record using the 30s Redis User Cache for ordinary
 * requests, or forces a fresh PostgreSQL lookup when `forceFreshDb` is true.
 */
export async function resolveUserAuthWithCache(
  userId: string,
  dbLoader: (id: string) => Promise<CachedUserAuthRecord | null>,
  options?: {
    forceFreshDb?: boolean;
    onBeforeCacheWrite?: () => Promise<void>;
  }
): Promise<{ user: CachedUserAuthRecord | null; fromCache: boolean }> {
  if (!options?.forceFreshDb) {
    const cached = await getCachedUserAuth(userId);
    if (cached) {
      return { user: cached, fromCache: true };
    }
  }

  const versionBeforeDb = await getUserAuthCacheVersion(userId);
  const freshUser = await dbLoader(userId);

  if (!freshUser) {
    await invalidateUserAuthCache(userId);
    return { user: null, fromCache: false };
  }

  if (options?.onBeforeCacheWrite) {
    await options.onBeforeCacheWrite();
  }

  // Only cache ACTIVE accounts or cache exact status with atomic version check
  await populateUserAuthCacheAtomically(freshUser, versionBeforeDb);
  return { user: freshUser, fromCache: false };
}

/**
 * Sets the host-only `__Host-outside_sid` cookie:
 * HttpOnly, Secure, SameSite=Lax, Path=/, NO Domain attribute.
 */
export function setSessionCookie(res: Response, rawCookieValue: string): void {
  const maxAgeSeconds = Math.floor(getSessionAbsoluteTimeoutMs() / 1000);
  const cookieHeader = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawCookieValue)}`,
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
  ].join('; ');

  res.append('Set-Cookie', cookieHeader);
}

/**
 * Clears `__Host-outside_sid` immediately.
 */
export function clearSessionCookie(res: Response): void {
  const cookieHeader = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
  ].join('; ');

  res.append('Set-Cookie', cookieHeader);
}

export function extractSessionCookie(req: Request): string | null {
  if (req.cookies && typeof req.cookies[SESSION_COOKIE_NAME] === 'string') {
    const val = req.cookies[SESSION_COOKIE_NAME].trim();
    return val ? decodeURIComponent(val) : null;
  }

  const rawCookieHeader = req.headers.cookie;
  if (!rawCookieHeader) return null;

  const pairs = rawCookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const name = pair.slice(0, eqIdx).trim();
    if (name === SESSION_COOKIE_NAME) {
      const value = pair.slice(eqIdx + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

/**
 * Used exclusively by `POST /api/auth/verify-email` when a client retries
 * submitting an OTP code with a session token that was just rotated moments earlier,
 * allowing `verifyEmail` to return `400 VERIFICATION_CODE_USED` rather than `401`.
 */
export async function resolveRotatedSessionUserId(req: Request): Promise<string | null> {
  const rawToken =
    extractSessionCookie(req) ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7).trim()
      : null);

  if (!rawToken) return null;
  const dotIdx = rawToken.indexOf('.');
  if (dotIdx <= 0) return null;
  const sessionId = rawToken.slice(0, dotIdx).trim();
  if (!sessionId) return null;

  try {
    const redis = getRedisClient();
    return await redis.get(`rotated_sess_user:${sessionId}`);
  } catch {
    return null;
  }
}

export const SLIDING_WINDOW_RATE_LIMIT_PREFIX = 'ratelimit:sliding:';

/**
 * Enforces an atomic, Redis-backed genuine sliding-window rate limit using
 * sorted-set timestamps via Lua. Fails closed when Redis is unavailable.
 */
export async function checkRedisSlidingWindowRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  nowMs?: number
): Promise<{ allowed: boolean; count: number; retryAfterSeconds: number }> {
  try {
    const redis = getRedisClient();
    const fullKey = `${SLIDING_WINDOW_RATE_LIMIT_PREFIX}${key}`;
    const result = await redis.consumeSlidingWindowRateLimit(
      fullKey,
      maxRequests,
      windowMs,
      nowMs
    );
    const retryAfterSeconds = result.allowed
      ? 0
      : Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    return {
      allowed: result.allowed,
      count: result.count,
      retryAfterSeconds,
    };
  } catch (err) {
    wrapRedisError(err);
  }
}

export async function resetSlidingWindowRateLimitsByPrefixForTests(prefix: string): Promise<void> {
  if ((process.env.NODE_ENV || env.NODE_ENV) === 'production') {
    throw new Error('resetSlidingWindowRateLimitsByPrefixForTests is not permitted in production');
  }
  const redis = getRedisClient();
  if (redis.delByPrefixForTests) {
    await redis.delByPrefixForTests(`${SLIDING_WINDOW_RATE_LIMIT_PREFIX}${prefix}`);
  }
}

export async function checkRedisRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): Promise<boolean> {
  try {
    const redis = getRedisClient();
    const count = await redis.incrWithTtl(`ratelimit:${key}`, windowMs);
    return count <= maxRequests;
  } catch (err) {
    wrapRedisError(err);
  }
}

export const TRUSTED_EDGE_PROXY_SECRET_HEADER = 'x-outside-proxy-secret';
export const MIN_TRUSTED_PROXY_SHARED_SECRET_LENGTH = 32;

function normalizeCandidateIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith('::ffff:')) {
    candidate = candidate.slice(7);
  }
  return net.isIP(candidate) !== 0 ? candidate : null;
}

function parseForwardedIpList(headerVal: unknown): string[] {
  const raw = Array.isArray(headerVal)
    ? headerVal.join(',')
    : typeof headerVal === 'string'
      ? headerVal
      : '';
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => normalizeCandidateIp(entry))
    .filter((ip): ip is string => ip !== null);
}

function isAuthenticatedTrustedEdgeProxy(
  req: { headers?: Request['headers'] } | null | undefined
): boolean {
  const configuredSecret = (
    process.env.TRUSTED_PROXY_SHARED_SECRET ??
    env.TRUSTED_PROXY_SHARED_SECRET ??
    ''
  ).trim();
  if (configuredSecret.length < MIN_TRUSTED_PROXY_SHARED_SECRET_LENGTH) {
    return false;
  }

  const rawHeader = req?.headers?.[TRUSTED_EDGE_PROXY_SECRET_HEADER];
  const supplied = Array.isArray(rawHeader)
    ? rawHeader[0]
    : typeof rawHeader === 'string'
      ? rawHeader.trim()
      : '';
  if (!supplied) return false;

  const expectedBuf = Buffer.from(configuredSecret, 'utf8');
  const suppliedBuf = Buffer.from(supplied, 'utf8');
  if (expectedBuf.length !== suppliedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, suppliedBuf);
}

/**
 * Resolves the authoritative client IP for rate limiting without trusting arbitrary
 * client-supplied `X-Forwarded-For` prefixes or direct requests pretending to come
 * from the Vercel edge.
 *
 * - Under the default single-hop proxy configuration (`trust proxy = 1` on Render),
 *   strictly relies on the single-hop `req.ip` (appended by Render ingress) with
 *   `req.socket.remoteAddress` fallback, ignoring `x-vercel-forwarded-for` and extra hops.
 * - Unwraps a second edge proxy hop ONLY when `TRUSTED_PROXY_SHARED_SECRET` (>= 32 chars)
 *   is configured AND cryptographically verified on `x-outside-proxy-secret`.
 */
export function extractClientIpForRateLimit(
  req:
    | (Pick<Request, 'ip' | 'socket'> & { headers?: Request['headers'] })
    | null
    | undefined
): string {
  if (req && isAuthenticatedTrustedEdgeProxy(req)) {
    const vercelIps = parseForwardedIpList(req.headers?.['x-vercel-forwarded-for']);
    if (vercelIps.length > 0) {
      return vercelIps[vercelIps.length - 1];
    }
    const xffIps = parseForwardedIpList(req.headers?.['x-forwarded-for']);
    if (xffIps.length >= 2) {
      return xffIps[xffIps.length - 2];
    }
  }

  const singleHopIp = normalizeCandidateIp(req?.ip);
  if (singleHopIp) {
    return singleHopIp;
  }

  const socketIp = normalizeCandidateIp(req?.socket?.remoteAddress);
  if (socketIp) {
    return socketIp;
  }

  return 'untrusted:unknown';
}

/**
 * Enforces a Redis-backed sliding-window rate limit and throws a `TooManyRequestsError`
 * populated with `retryAfterSeconds` (causing errorHandler to set `Retry-After`).
 */
export async function enforceRedisSlidingWindowLimit(params: {
  key: string;
  maxRequests: number;
  windowMs: number;
  message: string;
  code: string;
}): Promise<void> {
  const result = await checkRedisSlidingWindowRateLimit(
    params.key,
    params.maxRequests,
    params.windowMs
  );
  if (!result.allowed) {
    throw new TooManyRequestsError(
      params.message,
      params.code,
      result.retryAfterSeconds
    );
  }
}

/**
 * Derives a non-reversible SHA-256 hash for rate-limit key components
 * (such as normalized client IPs or User-Agent strings) so raw personal
 * identifiers are never persisted in Redis keys.
 */
export function hashRateLimitIdentifier(raw: string): string {
  return crypto
    .createHash('sha256')
    .update(`outside_ratelimit_v1:${(raw || 'unknown').trim()}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Increments a Redis rate-limit counter with TTL and returns whether the request
 * is allowed along with the current count and remaining Retry-After seconds.
 */
export async function checkRedisRateLimitWithRetryAfter(
  key: string,
  maxRequests: number,
  windowMs: number
): Promise<{ allowed: boolean; count: number; retryAfterSeconds: number }> {
  try {
    const redis = getRedisClient();
    const fullKey = `ratelimit:${key}`;
    const count = await redis.incrWithTtl(fullKey, windowMs);
    if (count <= maxRequests) {
      return { allowed: true, count, retryAfterSeconds: 0 };
    }
    const pttl = await redis.pttl(fullKey);
    const retryAfterSeconds =
      pttl > 0
        ? Math.max(1, Math.ceil(pttl / 1000))
        : Math.max(1, Math.ceil(windowMs / 1000));
    return { allowed: false, count, retryAfterSeconds };
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Atomically acquires a fixed-duration cooldown lock in Redis using SET ... NX PX.
 * Prevents concurrent duplicate requests from bypassing cooldown enforcement.
 */
export async function acquireRedisCooldown(
  key: string,
  cooldownMs: number
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  try {
    const redis = getRedisClient();
    const fullKey = `cooldown:${key}`;
    const acquired = await redis.setNxPx(fullKey, '1', cooldownMs);
    if (acquired) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const pttl = await redis.pttl(fullKey);
    const retryAfterSeconds =
      pttl > 0
        ? Math.max(1, Math.ceil(pttl / 1000))
        : Math.max(1, Math.ceil(cooldownMs / 1000));
    return { allowed: false, retryAfterSeconds };
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Releases a previously acquired Redis cooldown key (e.g., if a downstream
 * rate limit rejected the request before the action was executed).
 */
export async function releaseRedisCooldown(key: string): Promise<void> {
  try {
    const redis = getRedisClient();
    await redis.del(`cooldown:${key}`);
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Atomically acquires an ownership-tagged cooldown lock in Redis using SET ... NX PX.
 * Returns the unique `ownerToken` so only the request that acquired this cooldown
 * can release it on rollback.
 */
export async function acquireOwnedRedisCooldown(
  key: string,
  cooldownMs: number
): Promise<{ allowed: boolean; retryAfterSeconds: number; ownerToken: string | null }> {
  try {
    const redis = getRedisClient();
    const fullKey = `cooldown:${key}`;
    const ownerToken = crypto.randomUUID();
    const acquired = await redis.setNxPx(fullKey, ownerToken, cooldownMs);
    if (acquired) {
      return { allowed: true, retryAfterSeconds: 0, ownerToken };
    }
    const pttl = await redis.pttl(fullKey);
    const retryAfterSeconds =
      pttl > 0
        ? Math.max(1, Math.ceil(pttl / 1000))
        : Math.max(1, Math.ceil(cooldownMs / 1000));
    return { allowed: false, retryAfterSeconds, ownerToken: null };
  } catch (err) {
    wrapRedisError(err);
  }
}

/**
 * Atomically releases a Redis cooldown key ONLY if it is still owned by `ownerToken`.
 * Prevents slow or failed requests from releasing another request's cooldown.
 */
export async function releaseOwnedRedisCooldown(
  key: string,
  ownerToken: string | null
): Promise<boolean> {
  if (!ownerToken) return false;
  try {
    const redis = getRedisClient();
    return await redis.delLockIfMatches(`cooldown:${key}`, ownerToken);
  } catch {
    return false;
  }
}
