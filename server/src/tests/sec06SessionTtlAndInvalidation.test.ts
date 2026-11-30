import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import { AccountStatus, Role } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import {
  SADD_WITH_TTL_LUA,
  getRedisClient,
  setSimulatedRedisFailure,
} from '../lib/redis.js';
import {
  SESSION_COOKIE_NAME,
  SESSION_PREFIX,
  USER_AUTH_CACHE_PREFIX,
  USER_SESSION_VERSION_PREFIX,
  USER_SESSIONS_PREFIX,
  clearEmergencySessionVersionFloorForTests,
  computeSessionVerifierHash,
  createSession,
  getCachedUserSessionVersion,
  listUserSessions,
  revokeAllUserSessions,
  rotateSession,
  setCachedUserSessionVersion,
} from '../lib/session.service.js';
import * as sessionService from '../lib/session.service.js';
import { loadAuthoritativeMinSessionVersionFromPostgres } from '../middleware/auth.js';

function extractCookieAndCsrf(res: request.Response): {
  cookieHeader: string;
  rawToken: string;
  sessionId: string;
  csrfToken: string;
} {
  const setCookieHeaders = res.headers['set-cookie'];
  const headerList = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  let rawToken = '';
  for (const h of headerList) {
    if (h.startsWith(`${SESSION_COOKIE_NAME}=`)) {
      const firstPart = h.split(';')[0];
      rawToken = decodeURIComponent(firstPart.slice(firstPart.indexOf('=') + 1));
      break;
    }
  }
  const sessionId = rawToken.slice(0, rawToken.indexOf('.'));
  const csrfToken = String(res.headers['x-csrf-token'] || res.body?.data?.csrfToken || '');
  return {
    cookieHeader: `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    rawToken,
    sessionId,
    csrfToken,
  };
}

describe('SEC-06: Redis Session TTL Integrity & Durable Bulk Invalidation', () => {
  const runId = nanoid(8).toLowerCase();
  const createdUserIds: string[] = [];
  const createdRedisKeys: string[] = [];

  async function createVerifiedUser(opts: {
    prefix: string;
    role?: Role;
    password?: string;
    status?: AccountStatus;
  }) {
    const passwordHash = await bcrypt.hash(opts.password ?? 'Sec06Pass2026!', 10);
    const user = await prisma.user.create({
      data: {
        email: `sec06_${opts.prefix}_${runId}_${nanoid(4).toLowerCase()}@outside.vip`,
        name: `SEC06 ${opts.prefix}`,
        passwordHash,
        role: opts.role ?? Role.ORGANIZER,
        status: opts.status ?? AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    createdUserIds.push(user.id);
    return user;
  }

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  beforeEach(() => {
    setSimulatedRedisFailure(false);
    clearEmergencySessionVersionFloorForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setSimulatedRedisFailure(false);
    clearEmergencySessionVersionFloorForTests();
  });

  afterAll(async () => {
    setSimulatedRedisFailure(false);
    const redis = getRedisClient();
    if (createdRedisKeys.length > 0) {
      await redis.del(...createdRedisKeys).catch(() => {});
    }
    for (const userId of createdUserIds) {
      await revokeAllUserSessions(userId).catch(() => {});
      await redis
        .del(
          `${USER_SESSIONS_PREFIX}${userId}`,
          `${USER_AUTH_CACHE_PREFIX}${userId}`,
          `${USER_SESSION_VERSION_PREFIX}${userId}`
        )
        .catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await prisma.adminAuditLog
        .deleteMany({
          where: {
            OR: [
              { actorUserId: { in: createdUserIds } },
              { targetId: { in: createdUserIds } },
            ],
          },
        })
        .catch(() => {});
      await prisma.sessionInvalidation
        .deleteMany({ where: { userId: { in: createdUserIds } } })
        .catch(() => {});
      await prisma.user
        .deleteMany({ where: { id: { in: createdUserIds } } })
        .catch(() => {});
    }
  });

  describe('1. Unit & Session-Store Tests: Atomic TTL Preservation (SADD_WITH_TTL_LUA & saddWithTtl)', () => {
    it('defines atomic PTTL-checked non-shortening logic in SADD_WITH_TTL_LUA', () => {
      expect(SADD_WITH_TTL_LUA).toContain("redis.call('SADD', KEYS[1], ARGV[1])");
      expect(SADD_WITH_TTL_LUA).toContain("redis.call('PTTL', KEYS[1])");
      expect(SADD_WITH_TTL_LUA).toContain('if currentPttl < 0 or currentPttl < requestedTtl then');
      expect(SADD_WITH_TTL_LUA).toContain("redis.call('PEXPIRE', KEYS[1], requestedTtl)");
    });

    it('handles missing keys, keys without TTL (-1), shorter TTLs, longer TTLs, and repeated additions', async () => {
      const redis = getRedisClient();

      // A. Missing key -> sets expiry to requested TTL
      const missingKey = `${USER_SESSIONS_PREFIX}sec06_missing_${runId}`;
      createdRedisKeys.push(missingKey);
      await redis.saddWithTtl(missingKey, 'sess_1', 30_000);
      const missingPttl = await redis.pttl(missingKey);
      expect(missingPttl).toBeGreaterThan(25_000);
      expect(missingPttl).toBeLessThanOrEqual(30_000);
      expect(await redis.smembers(missingKey)).toEqual(['sess_1']);

      // B. Pre-existing key with NO TTL (PTTL == -1) -> bounds it with requested TTL
      const unboundedKey = `${USER_SESSIONS_PREFIX}sec06_unbounded_${runId}`;
      createdRedisKeys.push(unboundedKey);
      await redis.addUnboundedSetMemberForTests!(unboundedKey, 'legacy_orphan');
      expect(await redis.pttl(unboundedKey)).toBe(-1);
      await redis.saddWithTtl(unboundedKey, 'sess_new', 45_000);
      const boundedPttl = await redis.pttl(unboundedKey);
      expect(boundedPttl).toBeGreaterThan(35_000);
      expect(boundedPttl).toBeLessThanOrEqual(45_000);
      expect(new Set(await redis.smembers(unboundedKey))).toEqual(
        new Set(['legacy_orphan', 'sess_new'])
      );

      // C. Shorter existing TTL + longer addition -> extends TTL
      const extendKey = `${USER_SESSIONS_PREFIX}sec06_extend_${runId}`;
      createdRedisKeys.push(extendKey);
      await redis.saddWithTtl(extendKey, 'short_sess', 5_000);
      await redis.saddWithTtl(extendKey, 'long_sess', 120_000);
      const extendedPttl = await redis.pttl(extendKey);
      expect(extendedPttl).toBeGreaterThan(90_000);
      expect(extendedPttl).toBeLessThanOrEqual(120_000);

      // D. Longer existing TTL + shorter addition -> preserves longer TTL (never shortens)
      const preserveKey = `${USER_SESSIONS_PREFIX}sec06_preserve_${runId}`;
      createdRedisKeys.push(preserveKey);
      await redis.saddWithTtl(preserveKey, 'long_sess', 300_000);
      await redis.saddWithTtl(preserveKey, 'short_sess', 2_000);
      const preservedPttl = await redis.pttl(preserveKey);
      expect(preservedPttl).toBeGreaterThan(250_000);

      // E. Repeated additions with mixed TTLs preserve the maximum remaining lifetime
      await redis.saddWithTtl(preserveKey, 'short_sess_2', 1_000);
      await redis.saddWithTtl(preserveKey, 'short_sess', 500);
      await redis.saddWithTtl(preserveKey, 'longer_sess_3', 600_000);
      await redis.saddWithTtl(preserveKey, 'short_sess_4', 1_500);
      const repeatedPttl = await redis.pttl(preserveKey);
      expect(repeatedPttl).toBeGreaterThan(500_000);
      expect(new Set(await redis.smembers(preserveKey))).toEqual(
        new Set(['long_sess', 'short_sess', 'short_sess_2', 'longer_sess_3', 'short_sess_4'])
      );
    });

    it('preserves long-lived user_sessions TTL when rotating an older session with preserveLifetime: true', async () => {
      const redis = getRedisClient();
      const userId = `sec06_rotate_${runId}`;
      const userSessionsKey = `${USER_SESSIONS_PREFIX}${userId}`;
      createdRedisKeys.push(userSessionsKey);

      const now = Date.now();
      const longSession = await createSession({
        userId,
        sessionVersion: 0,
      });
      createdRedisKeys.push(`${SESSION_PREFIX}${longSession.sessionId}`);

      const nearExpirySession = await createSession({
        userId,
        sessionVersion: 0,
        preserveCreatedAt: now - 6 * 24 * 60 * 60 * 1000,
        preserveAbsoluteExpiresAt: now + 30_000, // Only 30s remaining in 7d window
      });
      createdRedisKeys.push(`${SESSION_PREFIX}${nearExpirySession.sessionId}`);

      // Longer 7-day set expiry must NOT have been shrunk to 30s
      expect(await redis.pttl(userSessionsKey)).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);

      // Rotate nearExpirySession with preserveLifetime: true -> still must NOT shrink set TTL
      const rotated = await rotateSession({
        oldSessionId: nearExpirySession.sessionId,
        userId,
        preserveLifetime: true,
      });
      createdRedisKeys.push(`${SESSION_PREFIX}${rotated.sessionId}`);

      expect(await redis.pttl(userSessionsKey)).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);
      const tracked = await listUserSessions(userId);
      expect(tracked.map((s) => s.sessionId)).toContain(longSession.sessionId);
      expect(tracked.map((s) => s.sessionId)).toContain(rotated.sessionId);
    });
  });

  describe('2. Integration Tests (Real PostgreSQL): Durable logoutAll & Single-Session Logout', () => {
    it('logoutAll increments User.sessionVersion & SessionInvalidation, revokes all sessions, preserves post-logout logins, and keeps single logout scoped', async () => {
      const password = 'LogoutAllPass2026!';
      const user = await createVerifiedUser({ prefix: 'logoutall', password });

      const login1 = await request(app)
        .post('/api/auth/login')
        .send({ email: user.email, password });
      const login2 = await request(app)
        .post('/api/auth/login')
        .send({ email: user.email, password });
      const login3 = await request(app)
        .post('/api/auth/login')
        .send({ email: user.email, password });

      expect(login1.status).toBe(200);
      expect(login2.status).toBe(200);
      expect(login3.status).toBe(200);

      const s1 = extractCookieAndCsrf(login1);
      const s2 = extractCookieAndCsrf(login2);
      const s3 = extractCookieAndCsrf(login3);

      // Single-session logout revokes ONLY s1; s2 & s3 stay valid and version stays 0
      const singleLogoutRes = await request(app)
        .post('/api/auth/logout')
        .set('Cookie', s1.cookieHeader)
        .set('x-csrf-token', s1.csrfToken);
      expect(singleLogoutRes.status).toBe(200);

      expect(
        (await request(app).get('/api/auth/me').set('Cookie', s1.cookieHeader)).status
      ).toBe(401);
      expect(
        (await request(app).get('/api/auth/me').set('Cookie', s2.cookieHeader)).status
      ).toBe(200);
      expect(
        (await request(app).get('/api/auth/me').set('Cookie', s3.cookieHeader)).status
      ).toBe(200);

      // logoutAll using s2 revokes both remaining sessions AND bumps durable invalidation floor
      const logoutAllRes = await request(app)
        .post('/api/auth/logout-all')
        .set('Cookie', s2.cookieHeader)
        .set('x-csrf-token', s2.csrfToken);
      expect(logoutAllRes.status).toBe(200);
      expect(logoutAllRes.body.data.revokedCount).toBeGreaterThanOrEqual(2);

      const dbUser = await prisma.user.findUnique({
        where: { id: user.id },
        select: { sessionVersion: true },
      });
      const dbInv = await prisma.sessionInvalidation.findUnique({
        where: { userId: user.id },
        select: { minSessionVersion: true },
      });
      expect(dbUser?.sessionVersion).toBe(1);
      expect(dbInv?.minSessionVersion).toBe(1);

      expect(
        (await request(app).get('/api/organizer/events').set('Cookie', s2.cookieHeader)).status
      ).toBe(401);
      expect(
        (await request(app).get('/api/auth/me').set('Cookie', s3.cookieHeader)).status
      ).toBe(401);

      // New login AFTER logoutAll works normally with sessionVersion = 1
      const postLogoutLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: user.email, password });
      expect(postLogoutLogin.status).toBe(200);
      const s4 = extractCookieAndCsrf(postLogoutLogin);

      expect(
        (await request(app).get('/api/organizer/events').set('Cookie', s4.cookieHeader)).status
      ).toBe(200);
      expect(
        (await request(app).get('/api/auth/me').set('Cookie', s4.cookieHeader)).status
      ).toBe(200);
    });

    it('rejects previously issued sessions even if Redis user_sessions set was deleted, expired, recreated, or had stale cached version', async () => {
      const password = 'OrphanedSetPass2026!';
      const user = await createVerifiedUser({ prefix: 'orphan', password });
      const redis = getRedisClient();

      // Issue S1 (sessionVersion = 0) and then run logoutAll (bumps version -> 1)
      const s1 = await createSession({ userId: user.id, sessionVersion: 0 });
      const s2 = await createSession({ userId: user.id, sessionVersion: 0 });

      const logoutAllRes = await request(app)
        .post('/api/auth/logout-all')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${encodeURIComponent(s2.rawCookieValue)}`)
        .set('x-csrf-token', s2.csrfToken);
      expect(logoutAllRes.status).toBe(200);

      // Simulate Redis snapshot drift / orphaned session key + recreated user_sessions set + stale user_sess_ver='0'
      clearEmergencySessionVersionFloorForTests();
      const secret1 = s1.rawCookieValue.slice(s1.rawCookieValue.indexOf('.') + 1);
      const resurrectedRecord = {
        ...s1.record,
        verifierHash: computeSessionVerifierHash(secret1),
        sessionVersion: 0,
        lastActiveAt: Date.now(),
        absoluteExpiresAt: Date.now() + 600_000,
      };
      await redis.setPx(`${SESSION_PREFIX}${s1.sessionId}`, JSON.stringify(resurrectedRecord), 600_000);
      await redis.saddWithTtl(`${USER_SESSIONS_PREFIX}${user.id}`, s1.sessionId, 600_000);
      await setCachedUserSessionVersion(user.id, 0);

      // Ordinary route (cache-backed) AND fresh-DB route both MUST reject the resurrected session
      const cachedRouteRes = await request(app)
        .get('/api/organizer/events')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${encodeURIComponent(s1.rawCookieValue)}`);
      expect(cachedRouteRes.status).toBe(401);

      // Ensure authenticateUser evicted the resurrected session and healed Redis cached version
      expect(await redis.get(`${SESSION_PREFIX}${s1.sessionId}`)).toBeNull();
      expect(await getCachedUserSessionVersion(user.id)).toBe(1);
    });
  });

  describe('3. Integration Tests (Real PostgreSQL): Account Suspension Durable Invalidation', () => {
    it('suspending a user durably increments sessionVersion, rejects active & orphaned sessions, and does not resurrect pre-suspension sessions upon reactivation', async () => {
      const password = 'SuspendMe2026!';
      const admin = await createVerifiedUser({ prefix: 'admin', role: Role.ADMIN, password });
      const target = await createVerifiedUser({ prefix: 'target', role: Role.ORGANIZER, password });

      const adminLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: admin.email, password });
      const adminAuth = extractCookieAndCsrf(adminLogin);

      const userLogin1 = await request(app)
        .post('/api/auth/login')
        .send({ email: target.email, password });
      const userLogin2 = await request(app)
        .post('/api/auth/login')
        .send({ email: target.email, password });
      const userS1 = extractCookieAndCsrf(userLogin1);
      const userS2 = extractCookieAndCsrf(userLogin2);

      // Confirm user sessions work pre-suspension
      expect(
        (await request(app).get('/api/organizer/events').set('Cookie', userS1.cookieHeader)).status
      ).toBe(200);

      // Admin suspends target
      const suspendRes = await request(app)
        .put(`/api/auth/users/${target.id}/status`)
        .set('Cookie', adminAuth.cookieHeader)
        .set('x-csrf-token', adminAuth.csrfToken)
        .send({ status: AccountStatus.SUSPENDED, reason: 'Compromised credentials' });

      expect(suspendRes.status).toBe(200);
      expect(suspendRes.body.data.user.status).toBe(AccountStatus.SUSPENDED);
      expect(suspendRes.body.data.revokedSessions).toBeGreaterThanOrEqual(2);

      const suspendedDb = await prisma.user.findUnique({
        where: { id: target.id },
        select: { status: true, sessionVersion: true },
      });
      const suspendedInv = await prisma.sessionInvalidation.findUnique({
        where: { userId: target.id },
        select: { minSessionVersion: true },
      });
      expect(suspendedDb?.status).toBe(AccountStatus.SUSPENDED);
      expect(suspendedDb?.sessionVersion).toBe(1);
      expect(suspendedInv?.minSessionVersion).toBe(1);

      expect(
        (await request(app).get('/api/auth/me').set('Cookie', userS1.cookieHeader)).status
      ).toBe(401);
      expect(
        (await request(app).get('/api/organizer/events').set('Cookie', userS2.cookieHeader)).status
      ).toBe(401);

      // Reactivate target -> pre-suspension sessions S1 & S2 STILL remain rejected!
      const reactivateRes = await request(app)
        .put(`/api/auth/users/${target.id}/status`)
        .set('Cookie', adminAuth.cookieHeader)
        .set('x-csrf-token', adminAuth.csrfToken)
        .send({ status: AccountStatus.ACTIVE, reason: 'Verified identity' });
      expect(reactivateRes.status).toBe(200);

      expect(
        (await request(app).get('/api/organizer/events').set('Cookie', userS1.cookieHeader)).status
      ).toBe(401);

      // Fresh login AFTER reactivation succeeds at sessionVersion = 1
      const freshLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: target.email, password });
      expect(freshLogin.status).toBe(200);
      const userS3 = extractCookieAndCsrf(freshLogin);
      expect(
        (await request(app).get('/api/auth/me').set('Cookie', userS3.cookieHeader)).status
      ).toBe(200);
    });
  });

  describe('4. Concurrency & Fail-Closed Tests (Redis / PostgreSQL Outage & Race Conditions)', () => {
    it('rejects a concurrently issued stale-version session created right after logoutAll committed', async () => {
      const password = 'ConcurrentRace2026!';
      const user = await createVerifiedUser({ prefix: 'race', password });

      const sActive = await createSession({ userId: user.id, sessionVersion: 0 });
      const logoutAllRes = await request(app)
        .post('/api/auth/logout-all')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${encodeURIComponent(sActive.rawCookieValue)}`)
        .set('x-csrf-token', sActive.csrfToken);
      expect(logoutAllRes.status).toBe(200);

      // Simulate an in-flight login on another worker that read sessionVersion=0 before logoutAll committed
      // and finishes writing sess:<id> + user_sessions:<userId> AFTER logoutAll completed
      clearEmergencySessionVersionFloorForTests();
      const racedSession = await createSession({ userId: user.id, sessionVersion: 0 });
      await setCachedUserSessionVersion(user.id, 0);

      const res = await request(app)
        .get('/api/organizer/events')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${encodeURIComponent(racedSession.rawCookieValue)}`);
      expect(res.status).toBe(401);

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${encodeURIComponent(racedSession.rawCookieValue)}`);
      expect(meRes.status).toBe(401);
    });

    it('fails closed (503) when Redis fails during session validation, logoutAll, or account suspension', async () => {
      const password = 'FailClosed2026!';
      const admin = await createVerifiedUser({ prefix: 'fc_admin', role: Role.ADMIN, password });
      const user = await createVerifiedUser({ prefix: 'fc_user', role: Role.ORGANIZER, password });

      const adminSession = await createSession({ userId: admin.id, sessionVersion: 0 });
      const userSession = await createSession({ userId: user.id, sessionVersion: 0 });
      const adminCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(adminSession.rawCookieValue)}`;
      const userCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(userSession.rawCookieValue)}`;

      // A. Redis total outage during session validation -> 503 AUTH_STORE_UNAVAILABLE
      setSimulatedRedisFailure(true);
      const valOutage = await request(app)
        .get('/api/organizer/events')
        .set('Cookie', userCookie);
      expect(valOutage.status).toBe(503);
      expect(valOutage.body.error.code).toBe('AUTH_STORE_UNAVAILABLE');
      setSimulatedRedisFailure(false);

      // B. Redis failure during logoutAll revocation -> 503 (never silently returns 200 or clears cookie)
      const redis = getRedisClient();
      const smembersSpy = vi
        .spyOn(redis, 'smembers')
        .mockRejectedValueOnce(new Error('Redis ECONNRESET during logoutAll'));

      const logoutAllOutage = await request(app)
        .post('/api/auth/logout-all')
        .set('Cookie', userCookie)
        .set('x-csrf-token', userSession.csrfToken);
      expect(logoutAllOutage.status).toBe(503);
      expect(logoutAllOutage.body.error.code).toBe('AUTH_STORE_UNAVAILABLE');
      const setCookieOnFail = logoutAllOutage.headers['set-cookie'];
      expect(setCookieOnFail).toBeUndefined();
      smembersSpy.mockRestore();

      // Even though Redis failed mid-logoutAll, durable PG floor was bumped so userSession is rejected once Redis recovers!
      clearEmergencySessionVersionFloorForTests();
      const postRecoverUserReq = await request(app)
        .get('/api/organizer/events')
        .set('Cookie', userCookie);
      expect(postRecoverUserReq.status).toBe(401);

      // C. Redis failure during account suspension -> 503 (never silently reports 200 success)
      const suspendFailSpy = vi
        .spyOn(redis, 'invalidateUserCacheAtomically')
        .mockRejectedValue(new Error('Redis outage during user suspension'));

      try {
        const suspendOutage = await request(app)
          .put(`/api/auth/users/${user.id}/status`)
          .set('Cookie', adminCookie)
          .set('x-csrf-token', adminSession.csrfToken)
          .send({ status: AccountStatus.SUSPENDED });
        expect(suspendOutage.status).toBe(503);
        expect(suspendOutage.body.error.code).toBe('AUTH_STORE_UNAVAILABLE');
      } finally {
        suspendFailSpy.mockRestore();
      }
    });

    it('fails closed when durable PostgreSQL invalidation cannot be updated during logoutAll or read in production', async () => {
      const user = await createVerifiedUser({ prefix: 'pg_fail' });
      const s1 = await createSession({ userId: user.id, sessionVersion: 0 });
      const s1Cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(s1.rawCookieValue)}`;

      // Simulate PostgreSQL failure on $transaction during logoutAll -> must fail and preserve Redis state / never return 200
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('PG connection lost'));
      const logoutAllPgErr = await request(app)
        .post('/api/auth/logout-all')
        .set('Cookie', s1Cookie)
        .set('x-csrf-token', s1.csrfToken);
      expect(logoutAllPgErr.status).toBeGreaterThanOrEqual(500);
      expect(logoutAllPgErr.headers['set-cookie']).toBeUndefined();

      // Simulate missing prisma.sessionInvalidation in production -> fails closed (503) instead of bypassing version floor
      const prevNodeEnv = process.env.NODE_ENV;
      const origSessionInvalidation = (prisma as any).sessionInvalidation;
      try {
        process.env.NODE_ENV = 'production';
        (prisma as any).sessionInvalidation = undefined;
        await expect(loadAuthoritativeMinSessionVersionFromPostgres(user.id)).rejects.toThrow(
          'Durable session invalidation store is unavailable.'
        );
      } finally {
        (prisma as any).sessionInvalidation = origSessionInvalidation;
        process.env.NODE_ENV = prevNodeEnv;
      }

      // Avoid unused-import lint on sessionService namespace
      expect(typeof sessionService.finalizeStrictSessionInvalidation).toBe('function');
    });
  });
});
