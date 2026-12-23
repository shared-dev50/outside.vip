import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma.js';
import {
  joinWaitlist,
  lookupWaitlistOffer,
  declineWaitlistOffer,
  getOrganizerWaitlist,
} from './waitlist.service.js';
import { runWaitlistMaintenancePass } from './waitlistWorker.js';
import { joinWaitlistSchema } from './waitlist.schema.js';
import { BadRequestError, NotFoundError, ForbiddenError } from '../../utils/errors.js';
import { verifyEventAccessToken } from '../events/passwordAccess.service.js';
import { isEventPubliclyPublished } from '../events/eventMetadata.service.js';
import {
  enforceRedisSlidingWindowLimit,
  extractClientIpForRateLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';

export const WAITLIST_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const WAITLIST_JOIN_IP_MAX = 15;
export const WAITLIST_JOIN_IP_EVENT_MAX = 5;
export const WAITLIST_JOIN_EMAIL_EVENT_MAX = 5;
export const WAITLIST_OFFER_LOOKUP_IP_MAX = 30;
export const WAITLIST_OFFER_DECLINE_IP_MAX = 15;

const WAITLIST_JOIN_IP_PREFIX = 'waitlist_join_ip:';
const WAITLIST_JOIN_EVENT_PREFIX = 'waitlist_join_evt:';
const WAITLIST_JOIN_EMAIL_PREFIX = 'waitlist_join_email:';
const WAITLIST_OFFER_LOOKUP_IP_PREFIX = 'waitlist_offer_lookup_ip:';
const WAITLIST_OFFER_DECLINE_IP_PREFIX = 'waitlist_offer_decline_ip:';

export async function resetWaitlistRateLimits(): Promise<void> {
  await Promise.all([
    resetSlidingWindowRateLimitsByPrefixForTests(WAITLIST_JOIN_IP_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(WAITLIST_JOIN_EVENT_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(WAITLIST_JOIN_EMAIL_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(WAITLIST_OFFER_LOOKUP_IP_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(WAITLIST_OFFER_DECLINE_IP_PREFIX),
  ]);
}

export async function handleJoinWaitlist(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const slug = (req.params.slug || '').trim();
    if (!slug) {
      throw new BadRequestError('Event slug is required');
    }

    const clientIp = extractClientIpForRateLimit(req);
    const ipHash = hashRateLimitIdentifier(clientIp);
    const slugHash = hashRateLimitIdentifier(slug);

    await enforceRedisSlidingWindowLimit({
      key: `${WAITLIST_JOIN_IP_PREFIX}${ipHash}`,
      maxRequests: WAITLIST_JOIN_IP_MAX,
      windowMs: WAITLIST_RATE_LIMIT_WINDOW_MS,
      message: 'Too many waitlist registration attempts. Please try again in a few minutes.',
      code: 'WAITLIST_RATE_LIMIT',
    });

    await enforceRedisSlidingWindowLimit({
      key: `${WAITLIST_JOIN_EVENT_PREFIX}${ipHash}:${slugHash}`,
      maxRequests: WAITLIST_JOIN_IP_EVENT_MAX,
      windowMs: WAITLIST_RATE_LIMIT_WINDOW_MS,
      message: 'Too many waitlist registration attempts for this event. Please wait a few minutes.',
      code: 'WAITLIST_RATE_LIMIT',
    });

    const input = joinWaitlistSchema.parse(req.body);

    const normalizedEmailHash = hashRateLimitIdentifier(
      input.customerEmail.trim().toLowerCase()
    );
    await enforceRedisSlidingWindowLimit({
      key: `${WAITLIST_JOIN_EMAIL_PREFIX}${normalizedEmailHash}:${slugHash}`,
      maxRequests: WAITLIST_JOIN_EMAIL_EVENT_MAX,
      windowMs: WAITLIST_RATE_LIMIT_WINDOW_MS,
      message: 'Too many waitlist registration attempts for this email address. Please wait a few minutes.',
      code: 'WAITLIST_RATE_LIMIT',
    });

    const event = await prisma.event.findUnique({
      where: { slug },
      select: {
        id: true,
        slug: true,
        isPasswordProtected: true,
        passwordHash: true,
        status: true,
      },
    });

    if (!event || !isEventPubliclyPublished(event)) {
      throw new NotFoundError(`Event with slug '${slug}' was not found`);
    }

    if (event.isPasswordProtected) {
      const accessToken =
        (req.headers['x-event-access-token'] as string) ||
        (req.headers.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.substring(7)
          : undefined);

      const hasAccess = accessToken
        ? verifyEventAccessToken(accessToken, event.id, event.passwordHash)
        : false;

      if (!hasAccess) {
        throw new ForbiddenError(
          'This event is password protected. Please unlock the event before joining the waitlist.'
        );
      }
    }

    const result = await joinWaitlist({
      eventId: event.id,
      ticketTierId: input.ticketTierId,
      customerName: input.customerName,
      customerEmail: input.customerEmail,
      customerPhone: input.customerPhone,
      quantity: input.quantity,
    });

    res.status(201).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleLookupWaitlistOffer(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const clientIp = extractClientIpForRateLimit(req);
    await enforceRedisSlidingWindowLimit({
      key: `${WAITLIST_OFFER_LOOKUP_IP_PREFIX}${hashRateLimitIdentifier(clientIp)}`,
      maxRequests: WAITLIST_OFFER_LOOKUP_IP_MAX,
      windowMs: WAITLIST_RATE_LIMIT_WINDOW_MS,
      message: 'Too many waitlist offer lookup requests. Please wait a few minutes.',
      code: 'WAITLIST_OFFER_RATE_LIMIT',
    });

    const { token } = req.params;
    const result = await lookupWaitlistOffer(token);

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleDeclineWaitlistOffer(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const clientIp = extractClientIpForRateLimit(req);
    await enforceRedisSlidingWindowLimit({
      key: `${WAITLIST_OFFER_DECLINE_IP_PREFIX}${hashRateLimitIdentifier(clientIp)}`,
      maxRequests: WAITLIST_OFFER_DECLINE_IP_MAX,
      windowMs: WAITLIST_RATE_LIMIT_WINDOW_MS,
      message: 'Too many waitlist offer decline requests. Please wait a few minutes.',
      code: 'WAITLIST_OFFER_RATE_LIMIT',
    });

    const { token } = req.params;
    const result = await declineWaitlistOffer(token);

    res.json({
      success: true,
      message: result.message,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleWaitlistMaintenance(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await runWaitlistMaintenancePass();
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetOrganizerWaitlist(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { id: eventId } = req.params;
    const { ticketTierId } = req.query;
    const organizerId = req.user!.userId;

    const result = await getOrganizerWaitlist(
      eventId,
      organizerId,
      typeof ticketTierId === 'string' ? ticketTierId : undefined
    );

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
