import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import {
  enforceRedisSlidingWindowLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';

export const EVENT_PASSWORD_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
export const EVENT_PASSWORD_IP_EVENT_MAX = 5;
export const EVENT_PASSWORD_EVENT_GLOBAL_MAX = 30;
export const EVENT_PASSWORD_IP_GLOBAL_MAX = 20;

const EVENT_PWD_IP_EVENT_PREFIX = 'event_pwd_ip_event:';
const EVENT_PWD_EVENT_PREFIX = 'event_pwd_event:';
const EVENT_PWD_IP_PREFIX = 'event_pwd_ip:';

export async function resetEventPasswordRateLimits(): Promise<void> {
  await Promise.all([
    resetSlidingWindowRateLimitsByPrefixForTests(EVENT_PWD_IP_EVENT_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(EVENT_PWD_EVENT_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(EVENT_PWD_IP_PREFIX),
  ]);
}

export interface EventAccessTokenPayload {
  eventId: string;
  scope: 'event_access';
  pwdSig?: string;
  iat?: number;
  exp?: number;
}

/**
 * Enforces atomic Redis sliding-window rate limits for event password verification
 * before password hashing/comparison runs, scoped by both trusted client IP and event ID.
 * Never alters behavior based on whether a password attempt matched, and fails closed
 * with 503 if production Redis is unavailable.
 */
export async function enforceEventPasswordRateLimit(params: {
  eventId: string;
  clientIp: string;
}): Promise<void> {
  const ipHash = hashRateLimitIdentifier(params.clientIp);
  const eventHash = hashRateLimitIdentifier(params.eventId);

  await enforceRedisSlidingWindowLimit({
    key: `${EVENT_PWD_IP_EVENT_PREFIX}${ipHash}:${eventHash}`,
    maxRequests: EVENT_PASSWORD_IP_EVENT_MAX,
    windowMs: EVENT_PASSWORD_ATTEMPT_WINDOW_MS,
    message: 'Too many incorrect password attempts. Please try again later.',
    code: 'EVENT_PASSWORD_RATE_LIMIT',
  });

  await enforceRedisSlidingWindowLimit({
    key: `${EVENT_PWD_IP_PREFIX}${ipHash}`,
    maxRequests: EVENT_PASSWORD_IP_GLOBAL_MAX,
    windowMs: EVENT_PASSWORD_ATTEMPT_WINDOW_MS,
    message: 'Too many incorrect password attempts from your network. Please try again later.',
    code: 'EVENT_PASSWORD_RATE_LIMIT',
  });

  await enforceRedisSlidingWindowLimit({
    key: `${EVENT_PWD_EVENT_PREFIX}${eventHash}`,
    maxRequests: EVENT_PASSWORD_EVENT_GLOBAL_MAX,
    windowMs: EVENT_PASSWORD_ATTEMPT_WINDOW_MS,
    message: 'Too many password verification attempts for this event. Please try again later.',
    code: 'EVENT_PASSWORD_RATE_LIMIT',
  });
}

export async function hashEventPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyEventPasswordMatch(
  plaintext: string,
  storedHash?: string | null
): Promise<boolean> {
  if (!storedHash) return false;
  return bcrypt.compare(plaintext, storedHash);
}

/**
 * Creates a deterministic fingerprint of the event's password hash.
 * If the organizer changes or clears the password, this fingerprint will change,
 * automatically invalidating previously issued event access tokens.
 */
export function createPasswordFingerprint(passwordHash?: string | null): string {
  if (!passwordHash) return 'none';
  return crypto.createHash('sha256').update(passwordHash).digest('hex').substring(0, 16);
}

/**
 * Signs a short-lived event access token bound to the specific event ID and current password hash.
 */
export function signEventAccessToken(eventId: string, passwordHash?: string | null): string {
  return jwt.sign(
    {
      eventId,
      scope: 'event_access',
      pwdSig: createPasswordFingerprint(passwordHash),
    } satisfies EventAccessTokenPayload,
    env.JWT_SECRET,
    { expiresIn: '12h' }
  );
}

/**
 * Verifies an event access token.
 * Validates scope, eventId, token expiration, and matches the password fingerprint
 * so password changes or resets immediately invalidate previously granted access.
 */
export function verifyEventAccessToken(
  token?: string | null,
  eventId?: string,
  currentPasswordHash?: string | null
): boolean {
  if (!token || !eventId) return false;

  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as EventAccessTokenPayload;
    if (decoded.eventId !== eventId || decoded.scope !== 'event_access') {
      return false;
    }

    if (currentPasswordHash) {
      const expectedSig = createPasswordFingerprint(currentPasswordHash);
      if (!decoded.pwdSig || decoded.pwdSig !== expectedSig) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}
