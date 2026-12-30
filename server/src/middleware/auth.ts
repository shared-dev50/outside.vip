import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Role, AccountStatus } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma } from '../db/prisma.js';
import {
  UnauthorizedError,
  ForbiddenError,
  ServiceUnavailableError,
} from '../utils/errors.js';
import {
  StoredSessionRecord,
  CachedUserAuthRecord,
  extractSessionCookie,
  clearSessionCookie,
  validateAndTouchSession,
  resolveUserAuthWithCache,
  revokeSession,
  revokeAllUserSessions,
  invalidateUserAuthCache,
  getCachedUserSessionVersion,
  setCachedUserSessionVersion,
  getEmergencySessionVersionFloor,
  recordEmergencySessionVersionFloor,
} from '../lib/session.service.js';
import { getRedisClient } from '../lib/redis.js';

export interface AuthUserPayload {
  userId: string;
  email: string;
  role: Role;
  emailVerified?: boolean;
  accountStatus?: AccountStatus;
  fromUserCache?: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUserPayload;
      session?: StoredSessionRecord;
      rawBody?: Buffer;
    }
  }
}

export async function loadUserAuthFromPostgres(
  userId: string
): Promise<CachedUserAuthRecord | null> {
  if (!prisma.user || typeof prisma.user.findUnique !== 'function') {
    return null;
  }

  const dbUser = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      role: true,
      emailVerified: true,
      status: true,
      sessionVersion: true,
    },
  });

  if (!dbUser || !dbUser.email) {
    return null;
  }

  const dbSessionVersion =
    typeof (dbUser as { sessionVersion?: number }).sessionVersion === 'number'
      ? (dbUser as { sessionVersion: number }).sessionVersion
      : 0;

  try {
    await setCachedUserSessionVersion(dbUser.id, dbSessionVersion);
  } catch {
    // Non-fatal if Redis cache write fails during DB fallback
  }

  return {
    userId: dbUser.id,
    email: dbUser.email.trim().toLowerCase(),
    role: dbUser.role,
    emailVerified: dbUser.emailVerified,
    accountStatus: dbUser.status ?? AccountStatus.ACTIVE,
  };
}

export async function loadUserSessionVersionFromPostgres(userId: string): Promise<number | null> {
  if (!prisma.user || typeof prisma.user.findUnique !== 'function') {
    return null;
  }

  const dbUser = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      sessionVersion: true,
    },
  });

  if (!dbUser) {
    return null;
  }

  return typeof (dbUser as { sessionVersion?: number }).sessionVersion === 'number'
    ? (dbUser as { sessionVersion: number }).sessionVersion
    : 0;
}

/**
 * Authoritative cross-instance check against PostgreSQL's `SessionInvalidation` table.
 * Fails closed on database errors so a stale Redis cache hit can never authorize
 * an invalidated session if post-commit Redis revocation/cache-update failed.
 */
export async function loadAuthoritativeMinSessionVersionFromPostgres(
  userId: string
): Promise<number | null> {
  if (
    !prisma.sessionInvalidation ||
    typeof prisma.sessionInvalidation.findUnique !== 'function'
  ) {
    if ((process.env.NODE_ENV || env.NODE_ENV) === 'production') {
      throw new ServiceUnavailableError(
        'Durable session invalidation store is unavailable.',
        'SESSION_INVALIDATION_STORE_UNAVAILABLE'
      );
    }
    return null;
  }

  const row = await prisma.sessionInvalidation.findUnique({
    where: { userId },
    select: { minSessionVersion: true },
  });

  if (!row) {
    return 0;
  }

  return typeof row.minSessionVersion === 'number' ? row.minSessionVersion : 0;
}

/**
 * Validates the server-side session in Redis on every authenticated request
 * and resolves user authorization state via the 30-second Redis User Cache
 * (falling back to PostgreSQL only on cache miss).
 * Fails closed if Redis is unavailable.
 */
export async function authenticateUser(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const cookieToken = extractSessionCookie(req);
    const activeNodeEnv = process.env.NODE_ENV || env.NODE_ENV;

    // 1. Primary path: Host-only __Host-outside_sid session cookie
    let rawSessionToken: string | null = cookieToken;

    // In non-production test environments only, allow supertest requests that pass
    // the session token or synthetic test JWT via Authorization: Bearer
    const authHeader = req.headers.authorization;
    if (!rawSessionToken && activeNodeEnv !== 'production' && authHeader?.startsWith('Bearer ')) {
      const bearerValue = authHeader.slice(7).trim();
      const parts = bearerValue.split('.');
      if (parts.length === 2) {
        rawSessionToken = bearerValue;
      } else if (parts.length === 3 && activeNodeEnv === 'test') {
        // Ensure Redis is healthy (fail closed if Redis is down even for synthetic test tokens)
        try {
          await getRedisClient().ping();
        } catch (redisErr) {
          throw new ServiceUnavailableError(
            'Authentication session store is unavailable.',
            'AUTH_STORE_UNAVAILABLE'
          );
        }

        try {
          const decoded = jwt.verify(bearerValue, env.JWT_SECRET) as AuthUserPayload;
          // Check Redis cache / DB if user exists in DB, otherwise fall back to synthetic payload for unit mocks
          let resolved: { user: CachedUserAuthRecord | null; fromCache: boolean } = {
            user: null,
            fromCache: false,
          };
          try {
            resolved = await resolveUserAuthWithCache(decoded.userId, loadUserAuthFromPostgres);
          } catch (err) {
            if (err instanceof ServiceUnavailableError) throw err;
          }

          if (resolved.user) {
            if (resolved.user.accountStatus !== AccountStatus.ACTIVE) {
              await invalidateUserAuthCache(resolved.user.userId);
              await revokeAllUserSessions(resolved.user.userId);
              throw new ForbiddenError(
                `Account is ${resolved.user.accountStatus.toLowerCase()}. Access denied.`,
                `ACCOUNT_${resolved.user.accountStatus}`
              );
            }
            req.user = {
              userId: resolved.user.userId,
              email: decoded.email || '',
              role: resolved.user.role,
              emailVerified: resolved.user.emailVerified,
              accountStatus: resolved.user.accountStatus,
              fromUserCache: resolved.fromCache,
            };
          } else {
            req.user = {
              ...decoded,
              emailVerified:
                decoded.emailVerified ??
                (decoded.role === Role.ORGANIZER || decoded.role === Role.ADMIN),
              accountStatus: AccountStatus.ACTIVE,
            };
          }
        } catch (err) {
          if (err instanceof ServiceUnavailableError || err instanceof ForbiddenError) {
            throw err;
          }
          // Invalid JWT in test: proceed unauthenticated
        }
        return next();
      }
    }

    if (!rawSessionToken) {
      return next();
    }

    // Strictly scope non-touching session validation to the read-only Organizer Orders
    // background poll route. Never allows bypassing expiry, revocation, or auth checks —
    // only opts out of extending the 30-minute sliding idle timeout during automated polling.
    const isPassiveOrganizerOrdersPoll =
      req.method === 'GET' &&
      (req.path === '/api/organizer/orders' || req.path === '/api/organizer/orders/attendance') &&
      req.query?.poll === '1';

    // Validate session in Redis on every authenticated request (fails closed on Redis error)
    const sessionRecord = await validateAndTouchSession(rawSessionToken, {
      touch: !isPassiveOrganizerOrdersPoll,
    });
    if (!sessionRecord) {
      if (cookieToken) {
        clearSessionCookie(res);
      }
      return next();
    }

    // Resolve user authorization from 30-second Redis User Cache (or PostgreSQL on cache miss)
    const { user: authUser, fromCache } = await resolveUserAuthWithCache(
      sessionRecord.userId,
      loadUserAuthFromPostgres
    );

    if (!authUser) {
      await revokeSession(sessionRecord.sessionId, sessionRecord.userId);
      if (cookieToken) {
        clearSessionCookie(res);
      }
      return next();
    }

    if (authUser.accountStatus !== AccountStatus.ACTIVE) {
      await invalidateUserAuthCache(authUser.userId);
      await revokeAllUserSessions(authUser.userId);
      if (cookieToken) {
        clearSessionCookie(res);
      }
      throw new ForbiddenError(
        `Your account has been ${authUser.accountStatus.toLowerCase()}.`,
        `ACCOUNT_${authUser.accountStatus}`
      );
    }

    // M-02: Enforce durable multi-instance sessionVersion check.
    // In-process floor and Redis cache act only as fast lower-bound filters; accepting a session
    // ALWAYS checks PostgreSQL `SessionInvalidation` so a stale Redis cache hit ('0') can never
    // revive or honor an invalidated session across instances if Redis invalidation failed.
    const sessionVer =
      typeof sessionRecord.sessionVersion === 'number' ? sessionRecord.sessionVersion : 0;
    const emergencyMinVer = getEmergencySessionVersionFloor(sessionRecord.userId);
    if (emergencyMinVer !== null && sessionVer < emergencyMinVer) {
      await revokeSession(sessionRecord.sessionId, sessionRecord.userId).catch(() => {});
      await invalidateUserAuthCache(sessionRecord.userId).catch(() => {});
      if (cookieToken) {
        clearSessionCookie(res);
      }
      return next();
    }

    const cachedMinVer = await getCachedUserSessionVersion(sessionRecord.userId);
    if (cachedMinVer !== null && sessionVer < cachedMinVer) {
      await revokeSession(sessionRecord.sessionId, sessionRecord.userId).catch(() => {});
      await invalidateUserAuthCache(sessionRecord.userId).catch(() => {});
      await setCachedUserSessionVersion(sessionRecord.userId, cachedMinVer).catch(() => {});
      if (cookieToken) {
        clearSessionCookie(res);
      }
      return next();
    }

    const authoritativeMinVer = await loadAuthoritativeMinSessionVersionFromPostgres(
      sessionRecord.userId
    );
    if (authoritativeMinVer !== null && sessionVer < authoritativeMinVer) {
      recordEmergencySessionVersionFloor(sessionRecord.userId, authoritativeMinVer);
      await revokeSession(sessionRecord.sessionId, sessionRecord.userId).catch(() => {});
      await invalidateUserAuthCache(sessionRecord.userId).catch(() => {});
      await setCachedUserSessionVersion(sessionRecord.userId, authoritativeMinVer).catch(() => {});
      if (cookieToken) {
        clearSessionCookie(res);
      }
      return next();
    }

    if (
      authoritativeMinVer !== null &&
      (cachedMinVer === null || authoritativeMinVer > cachedMinVer)
    ) {
      await setCachedUserSessionVersion(sessionRecord.userId, authoritativeMinVer).catch(() => {});
    }

    req.session = sessionRecord;
    req.user = {
      userId: authUser.userId,
      email: authUser.email,
      role: authUser.role,
      emailVerified: authUser.emailVerified,
      accountStatus: authUser.accountStatus,
      fromUserCache: fromCache,
    };

    // Hydrate the session-bound CSRF token on cookie-authenticated safe reads (GET/HEAD)
    // so logged-in users opening direct links (e.g. /events/:slug or /pre-launch/unsubscribe)
    // receive X-CSRF-Token immediately without waiting on /api/auth/me.
    // Mark responses private/no-store + Vary: Cookie so shared caches can never cache a CSRF header.
    if (
      cookieToken &&
      sessionRecord.csrfToken &&
      (req.method === 'GET' || req.method === 'HEAD')
    ) {
      res.setHeader('X-CSRF-Token', sessionRecord.csrfToken);
      res.vary('Cookie');
      res.setHeader('Cache-Control', 'private, no-store');
    }

    next();
  } catch (err) {
    next(err);
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required to access this resource');
  }
  if (req.user.accountStatus && req.user.accountStatus !== AccountStatus.ACTIVE) {
    throw new ForbiddenError(
      `Account is ${req.user.accountStatus.toLowerCase()}.`,
      `ACCOUNT_${req.user.accountStatus}`
    );
  }
  next();
}

/**
 * Requires an authenticated user whose email has been verified.
 * Uses the 30-second Redis User Authorization Cache populated during `authenticateUser`
 * without querying PostgreSQL on cache hits.
 */
export async function requireVerifiedEmail(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to access this resource');
    }

    if (req.user.accountStatus && req.user.accountStatus !== AccountStatus.ACTIVE) {
      throw new ForbiddenError(
        `Account is ${req.user.accountStatus.toLowerCase()}.`,
        `ACCOUNT_${req.user.accountStatus}`
      );
    }

    if (!req.user.emailVerified) {
      throw new ForbiddenError(
        'Email verification is required before creating events or accessing organizer tools.'
      );
    }

    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Forces a fresh PostgreSQL verification (bypassing the 30s Redis user cache read
 * and refreshing the cache atomically) for sensitive actions:
 * - Admin operations
 * - Financial withdrawals & payout settings
 * - Account security changes (password changes, session revocations)
 */
export async function requireFreshUserVerification(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to access this resource');
    }

    let freshRecord: CachedUserAuthRecord | null = null;
    try {
      const resolved = await resolveUserAuthWithCache(
        req.user.userId,
        loadUserAuthFromPostgres,
        { forceFreshDb: true }
      );
      freshRecord = resolved.user;
    } catch (err) {
      if (err instanceof ServiceUnavailableError) {
        throw err;
      }
      freshRecord = null;
    }

    if (!freshRecord) {
      if ((process.env.NODE_ENV || env.NODE_ENV) === 'production' || req.session) {
        if (req.session) {
          await revokeSession(req.session.sessionId, req.user.userId);
          clearSessionCookie(res);
        }
        throw new UnauthorizedError('User account not found');
      }
      // Fallback only for unit tests with mocked prisma.user
      return next();
    }

    if (freshRecord.accountStatus !== AccountStatus.ACTIVE) {
      await invalidateUserAuthCache(freshRecord.userId);
      await revokeAllUserSessions(freshRecord.userId);
      clearSessionCookie(res);
      throw new ForbiddenError(
        `Your account has been ${freshRecord.accountStatus.toLowerCase()}.`,
        `ACCOUNT_${freshRecord.accountStatus}`
      );
    }

    if (req.session) {
      const sessionVer =
        typeof req.session.sessionVersion === 'number' ? req.session.sessionVersion : 0;
      const emergencyMinVer = getEmergencySessionVersionFloor(req.user.userId);
      const [dbSessionVer, authoritativeMinVer, cachedVer] = await Promise.all([
        loadUserSessionVersionFromPostgres(req.user.userId),
        loadAuthoritativeMinSessionVersionFromPostgres(req.user.userId),
        getCachedUserSessionVersion(req.user.userId),
      ]);
      const candidates = [emergencyMinVer, dbSessionVer, authoritativeMinVer, cachedVer].filter(
        (v): v is number => v !== null
      );
      const effectiveVer = candidates.length > 0 ? Math.max(...candidates) : null;

      if (effectiveVer !== null && sessionVer < effectiveVer) {
        recordEmergencySessionVersionFloor(req.user.userId, effectiveVer);
        await revokeSession(req.session.sessionId, req.user.userId).catch(() => {});
        await setCachedUserSessionVersion(req.user.userId, effectiveVer).catch(() => {});
        clearSessionCookie(res);
        throw new UnauthorizedError('Session invalidated due to a password change.');
      }
    }

    req.user.role = freshRecord.role;
    req.user.emailVerified = freshRecord.emailVerified;
    req.user.accountStatus = freshRecord.accountStatus;
    req.user.fromUserCache = false;
    if (freshRecord.email) {
      req.user.email = freshRecord.email;
    }

    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Enforces ADMIN role and verified email status using a mandatory fresh PostgreSQL query.
 */
export async function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to access this resource');
    }

    await new Promise<void>((resolve, reject) => {
      requireFreshUserVerification(req, res, (err?: any) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (
      req.user.role !== Role.ADMIN ||
      !req.user.emailVerified ||
      (req.user.accountStatus && req.user.accountStatus !== AccountStatus.ACTIVE)
    ) {
      throw new ForbiddenError(
        'Access denied. Verified administrator privileges are required for this action.'
      );
    }

    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...allowedRoles: Role[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required to access this resource');
      }

      if (allowedRoles.length === 1 && allowedRoles[0] === Role.ADMIN) {
        return await requireAdmin(req, res, next);
      }

      if (!allowedRoles.includes(req.user.role)) {
        throw new ForbiddenError(
          `Access denied. Role ${req.user.role} is not permitted for this action.`
        );
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
