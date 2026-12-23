import crypto from 'crypto';
import { env } from '../../config/env.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_64_REGEX = /^[0-9a-f]{64}$/;

function deriveUnsubscribeHmacKey(): Buffer {
  const secret =
    process.env.SESSION_SECRET?.trim() ||
    env.SESSION_SECRET.trim() ||
    env.JWT_SECRET.trim();
  return crypto
    .createHash('sha256')
    .update(`outside_pre_launch_unsubscribe_v1:${secret}`, 'utf8')
    .digest();
}

/**
 * Generates an HMAC-SHA256 unsubscribe token scoped strictly to an individual
 * `PreLaunchWaitlistEntry.id`. Never encodes email addresses so an old email's
 * unsubscribe link can never affect a subsequent registration by the same email.
 */
export function signPreLaunchUnsubscribeToken(entryId: string): string {
  const sig = crypto
    .createHmac('sha256', deriveUnsubscribeHmacKey())
    .update(`pre_launch_unsubscribe:${entryId}`, 'utf8')
    .digest('hex');
  return `${entryId}.${sig}`;
}

/**
 * Verifies an unsubscribe token in constant time and returns the scoped `entryId`
 * if valid, or `null` if malformed or tampered.
 */
export function verifyPreLaunchUnsubscribeToken(
  rawToken: string | null | undefined
): string | null {
  if (!rawToken || typeof rawToken !== 'string') {
    return null;
  }

  const trimmed = rawToken.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== trimmed.lastIndexOf('.')) {
    return null;
  }

  const entryId = trimmed.slice(0, dotIdx);
  const providedSig = trimmed.slice(dotIdx + 1).toLowerCase();

  if (!UUID_REGEX.test(entryId) || !HEX_64_REGEX.test(providedSig)) {
    return null;
  }

  const expectedSig = crypto
    .createHmac('sha256', deriveUnsubscribeHmacKey())
    .update(`pre_launch_unsubscribe:${entryId}`, 'utf8')
    .digest('hex');

  const providedBuf = Buffer.from(providedSig, 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');
  if (providedBuf.length !== expectedBuf.length) {
    return null;
  }

  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  return entryId;
}
