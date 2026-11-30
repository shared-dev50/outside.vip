import { Request, Response, NextFunction } from 'express';
import { env } from '../../config/env.js';
import {
  getAutocompleteSuggestions,
  getPlaceDetails,
  isGooglePlacesConfigured,
  MAX_PLACES_INPUT_LENGTH,
  PLACE_ID_REGEX,
  PLACES_COUNTRY_CODE_REGEX,
  PLACES_SESSION_TOKEN_REGEX,
  PLACES_WORLDWIDE_CODES,
} from './places.service.js';
import { BadRequestError, UnauthorizedError } from '../../utils/errors.js';
import {
  enforceRedisSlidingWindowLimit,
  extractClientIpForRateLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';

export const PLACES_BURST_WINDOW_MS = 60 * 1000;
export const PLACES_SUSTAINED_WINDOW_MS = 15 * 60 * 1000;
export const PLACES_AUTOCOMPLETE_USER_BURST_MAX = 30;
export const PLACES_AUTOCOMPLETE_USER_SUSTAINED_MAX = 120;
export const PLACES_AUTOCOMPLETE_IP_BURST_MAX = 60;
export const PLACES_DETAILS_USER_BURST_MAX = 15;
export const PLACES_DETAILS_USER_SUSTAINED_MAX = 60;
export const PLACES_DETAILS_IP_BURST_MAX = 30;

const PLACES_AUTOCOMPLETE_USER_BURST_PREFIX = 'places_ac_user_burst:';
const PLACES_AUTOCOMPLETE_USER_SUSTAINED_PREFIX = 'places_ac_user_sustained:';
const PLACES_AUTOCOMPLETE_IP_BURST_PREFIX = 'places_ac_ip_burst:';
const PLACES_DETAILS_USER_BURST_PREFIX = 'places_det_user_burst:';
const PLACES_DETAILS_USER_SUSTAINED_PREFIX = 'places_det_user_sustained:';
const PLACES_DETAILS_IP_BURST_PREFIX = 'places_det_ip_burst:';

export async function resetPlacesRateLimits(): Promise<void> {
  await Promise.all([
    resetSlidingWindowRateLimitsByPrefixForTests(PLACES_AUTOCOMPLETE_USER_BURST_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PLACES_AUTOCOMPLETE_USER_SUSTAINED_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PLACES_AUTOCOMPLETE_IP_BURST_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PLACES_DETAILS_USER_BURST_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PLACES_DETAILS_USER_SUSTAINED_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PLACES_DETAILS_IP_BURST_PREFIX),
  ]);
}

function validateOptionalSessionToken(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new BadRequestError('Invalid Places session token format.', 'INVALID_PLACES_SESSION_TOKEN');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!PLACES_SESSION_TOKEN_REGEX.test(trimmed)) {
    throw new BadRequestError('Invalid Places session token format.', 'INVALID_PLACES_SESSION_TOKEN');
  }
  return trimmed;
}

function validateOptionalCountryCode(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new BadRequestError('Invalid countryCode parameter.', 'INVALID_PLACES_COUNTRY_CODE');
  }
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return undefined;
  if (!PLACES_WORLDWIDE_CODES.has(trimmed) && !PLACES_COUNTRY_CODE_REGEX.test(trimmed)) {
    throw new BadRequestError(
      'countryCode must be a 2-letter ISO code or ALL/GLOBAL/WORLDWIDE.',
      'INVALID_PLACES_COUNTRY_CODE'
    );
  }
  return trimmed;
}

export async function checkPlacesStatus(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    res.json({
      success: true,
      data: {
        configured: isGooglePlacesConfigured(),
        defaultCountryCode: (env.DEFAULT_PLACES_COUNTRY_CODE || 'US').trim().toUpperCase(),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function autocompletePlaces(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      throw new UnauthorizedError('Authentication required to search venue locations.');
    }

    if (req.query.input !== undefined && typeof req.query.input !== 'string') {
      throw new BadRequestError('Search input must be a string.', 'INVALID_PLACES_INPUT');
    }

    const rawInput = typeof req.query.input === 'string' ? req.query.input : '';
    const trimmedInput = rawInput.trim();
    if (trimmedInput.length > MAX_PLACES_INPUT_LENGTH || /[\x00-\x1F\x7F]/.test(trimmedInput)) {
      throw new BadRequestError(
        `Search input must be at most ${MAX_PLACES_INPUT_LENGTH} printable characters.`,
        'INVALID_PLACES_INPUT'
      );
    }

    const sessionToken = validateOptionalSessionToken(req.query.sessionToken);
    const countryCode = validateOptionalCountryCode(req.query.countryCode);

    const userHash = hashRateLimitIdentifier(userId);
    const ipHash = hashRateLimitIdentifier(extractClientIpForRateLimit(req));

    // Enforce atomic Redis-backed quotas before invoking billed Google Places endpoints
    await enforceRedisSlidingWindowLimit({
      key: `${PLACES_AUTOCOMPLETE_USER_BURST_PREFIX}${userHash}`,
      maxRequests: PLACES_AUTOCOMPLETE_USER_BURST_MAX,
      windowMs: PLACES_BURST_WINDOW_MS,
      message: 'Too many location search requests. Please wait before trying again.',
      code: 'PLACES_RATE_LIMIT',
    });

    await enforceRedisSlidingWindowLimit({
      key: `${PLACES_AUTOCOMPLETE_USER_SUSTAINED_PREFIX}${userHash}`,
      maxRequests: PLACES_AUTOCOMPLETE_USER_SUSTAINED_MAX,
      windowMs: PLACES_SUSTAINED_WINDOW_MS,
      message: 'Location search limit reached. Please try again later.',
      code: 'PLACES_RATE_LIMIT',
    });

    await enforceRedisSlidingWindowLimit({
      key: `${PLACES_AUTOCOMPLETE_IP_BURST_PREFIX}${ipHash}`,
      maxRequests: PLACES_AUTOCOMPLETE_IP_BURST_MAX,
      windowMs: PLACES_BURST_WINDOW_MS,
      message: 'Too many location search requests from your network. Please wait before trying again.',
      code: 'PLACES_RATE_LIMIT',
    });

    const result = await getAutocompleteSuggestions({
      input: trimmedInput,
      sessionToken,
      countryCode,
    });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function getDetails(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      throw new UnauthorizedError('Authentication required to look up venue details.');
    }

    const rawPlaceId = typeof req.params.placeId === 'string' ? req.params.placeId.trim() : '';
    const normalizedPlaceId = rawPlaceId.replace(/^places\//, '');
    if (!normalizedPlaceId || !PLACE_ID_REGEX.test(normalizedPlaceId)) {
      throw new BadRequestError('Valid Google Place ID is required.', 'INVALID_PLACE_ID');
    }

    const sessionToken = validateOptionalSessionToken(req.query.sessionToken);

    const userHash = hashRateLimitIdentifier(userId);
    const ipHash = hashRateLimitIdentifier(extractClientIpForRateLimit(req));

    // Enforce atomic Redis-backed quotas before invoking billed Google Place Details
    await enforceRedisSlidingWindowLimit({
      key: `${PLACES_DETAILS_USER_BURST_PREFIX}${userHash}`,
      maxRequests: PLACES_DETAILS_USER_BURST_MAX,
      windowMs: PLACES_BURST_WINDOW_MS,
      message: 'Too many venue detail lookups. Please wait before trying again.',
      code: 'PLACES_RATE_LIMIT',
    });

    await enforceRedisSlidingWindowLimit({
      key: `${PLACES_DETAILS_USER_SUSTAINED_PREFIX}${userHash}`,
      maxRequests: PLACES_DETAILS_USER_SUSTAINED_MAX,
      windowMs: PLACES_SUSTAINED_WINDOW_MS,
      message: 'Venue detail lookup limit reached. Please try again later.',
      code: 'PLACES_RATE_LIMIT',
    });

    await enforceRedisSlidingWindowLimit({
      key: `${PLACES_DETAILS_IP_BURST_PREFIX}${ipHash}`,
      maxRequests: PLACES_DETAILS_IP_BURST_MAX,
      windowMs: PLACES_BURST_WINDOW_MS,
      message: 'Too many venue detail lookups from your network. Please wait before trying again.',
      code: 'PLACES_RATE_LIMIT',
    });

    const result = await getPlaceDetails({
      placeId: normalizedPlaceId,
      sessionToken,
    });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
