import { NextFunction, Request, Response } from 'express';
import { prisma } from '../../db/prisma.js';
import {
  enforceRedisSlidingWindowLimit,
  extractClientIpForRateLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { recordAdminAuditLog } from '../../lib/auditLogger.js';
import {
  joinPreLaunchWaitlistSchema,
  unsubscribePreLaunchWaitlistSchema,
} from './preLaunchWaitlist.schema.js';
import {
  getOrganizerPreLaunchWaitlist,
  inspectPreLaunchUnsubscribeToken,
  recoverPreLaunchBroadcast,
  registerPreLaunchWaitlistEntry,
  triggerPreLaunchBroadcast,
  unsubscribePreLaunchWaitlistByToken,
} from './preLaunchWaitlist.service.js';

export const PRE_LAUNCH_JOIN_WINDOW_MS = 15 * 60 * 1000;
export const PRE_LAUNCH_JOIN_IP_MAX = 15;
export const PRE_LAUNCH_JOIN_IP_EVENT_MAX = 5;
export const PRE_LAUNCH_UNSUBSCRIBE_WINDOW_MS = 15 * 60 * 1000;
export const PRE_LAUNCH_UNSUBSCRIBE_IP_MAX = 20;
export const PRE_LAUNCH_UNSUBSCRIBE_INSPECT_IP_MAX = 30;

const PRE_LAUNCH_JOIN_IP_PREFIX = 'pre_launch_join_ip:';
const PRE_LAUNCH_JOIN_EVENT_PREFIX = 'pre_launch_join_evt:';
const PRE_LAUNCH_UNSUB_IP_PREFIX = 'pre_launch_unsub_ip:';
const PRE_LAUNCH_UNSUB_INSPECT_IP_PREFIX = 'pre_launch_unsub_inspect_ip:';

export async function resetPreLaunchWaitlistRateLimits(): Promise<void> {
  await Promise.all([
    resetSlidingWindowRateLimitsByPrefixForTests(PRE_LAUNCH_JOIN_IP_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PRE_LAUNCH_JOIN_EVENT_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PRE_LAUNCH_UNSUB_IP_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PRE_LAUNCH_UNSUB_INSPECT_IP_PREFIX),
  ]);
}

/**
 * POST /api/events/:slug/pre-launch-waitlist
 * Public event-wide pre-launch notification list registration (fullName + email only).
 */
export async function handleJoinPreLaunchWaitlist(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const slug = (req.params.slug || '').trim();
    if (!slug) {
      throw new BadRequestError('Event slug is required.');
    }

    const clientIp = extractClientIpForRateLimit(req);
    const ipHash = hashRateLimitIdentifier(clientIp);

    await enforceRedisSlidingWindowLimit({
      key: `${PRE_LAUNCH_JOIN_IP_PREFIX}${ipHash}`,
      maxRequests: PRE_LAUNCH_JOIN_IP_MAX,
      windowMs: PRE_LAUNCH_JOIN_WINDOW_MS,
      message: 'Too many waitlist registration attempts. Please try again in a few minutes.',
      code: 'PRE_LAUNCH_WAITLIST_RATE_LIMIT',
    });

    await enforceRedisSlidingWindowLimit({
      key: `${PRE_LAUNCH_JOIN_EVENT_PREFIX}${ipHash}:${hashRateLimitIdentifier(slug)}`,
      maxRequests: PRE_LAUNCH_JOIN_IP_EVENT_MAX,
      windowMs: PRE_LAUNCH_JOIN_WINDOW_MS,
      message: 'Too many registration attempts for this event. Please wait a few minutes.',
      code: 'PRE_LAUNCH_WAITLIST_RATE_LIMIT',
    });

    const parsed = joinPreLaunchWaitlistSchema.parse(req.body ?? {});

    if (typeof parsed.website === 'string' && parsed.website.trim().length > 0) {
      throw new BadRequestError(
        'Unable to process your registration.',
        'PRE_LAUNCH_SPAM_DETECTED'
      );
    }

    const accessToken =
      (req.headers['x-event-access-token'] as string | undefined) || undefined;

    const result = await registerPreLaunchWaitlistEntry({
      eventSlug: slug,
      fullName: parsed.fullName,
      email: parsed.email,
      accessToken,
      authenticatedUserId: req.user?.userId,
      authenticatedUserRole: req.user?.role,
    });

    res.status(result.alreadyRegistered ? 200 : 201).json({
      success: true,
      data: {
        registered: result.registered,
        alreadyRegistered: result.alreadyRegistered,
        entry: result.entry,
        message: result.alreadyRegistered
          ? 'You are already registered to be notified when tickets go on sale.'
          : 'You are on the pre-launch notification list! Check your email for confirmation.',
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/pre-launch-waitlist/unsubscribe?token=...
 * Read-only preview of a scoped unsubscribe token (safe against email scanner prefetchers).
 */
export async function handleInspectPreLaunchUnsubscribe(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const clientIp = extractClientIpForRateLimit(req);
    await enforceRedisSlidingWindowLimit({
      key: `${PRE_LAUNCH_UNSUB_INSPECT_IP_PREFIX}${hashRateLimitIdentifier(clientIp)}`,
      maxRequests: PRE_LAUNCH_UNSUBSCRIBE_INSPECT_IP_MAX,
      windowMs: PRE_LAUNCH_UNSUBSCRIBE_WINDOW_MS,
      message: 'Too many unsubscribe verification requests. Please wait a few minutes.',
      code: 'PRE_LAUNCH_UNSUBSCRIBE_RATE_LIMIT',
    });

    const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    if (!token) {
      res.status(400).json({
        success: false,
        error: {
          message: 'Unsubscribe token is required.',
          statusCode: 400,
          code: 'INVALID_UNSUBSCRIBE_TOKEN',
        },
      });
      return;
    }

    const result = await inspectPreLaunchUnsubscribeToken(token);
    if (!result.valid) {
      res.status(400).json({
        success: false,
        error: {
          message: 'This unsubscribe link is invalid or no longer recognized.',
          statusCode: 400,
          code: 'INVALID_UNSUBSCRIBE_TOKEN',
        },
      });
      return;
    }

    res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/pre-launch-waitlist/unsubscribe
 * Confirms unsubscribe for strictly the single PreLaunchWaitlistEntry encoded in the HMAC token.
 */
export async function handleConfirmPreLaunchUnsubscribe(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const clientIp = extractClientIpForRateLimit(req);
    await enforceRedisSlidingWindowLimit({
      key: `${PRE_LAUNCH_UNSUB_IP_PREFIX}${hashRateLimitIdentifier(clientIp)}`,
      maxRequests: PRE_LAUNCH_UNSUBSCRIBE_IP_MAX,
      windowMs: PRE_LAUNCH_UNSUBSCRIBE_WINDOW_MS,
      message: 'Too many unsubscribe requests. Please wait a few minutes.',
      code: 'PRE_LAUNCH_UNSUBSCRIBE_RATE_LIMIT',
    });

    const parsed = unsubscribePreLaunchWaitlistSchema.parse(req.body ?? {});
    const result = await unsubscribePreLaunchWaitlistByToken(parsed.token);

    res.json({
      success: true,
      data: {
        ...result,
        message: result.alreadyUnsubscribed
          ? 'This registration is already unsubscribed from notifications.'
          : 'You have been unsubscribed from pre-launch notifications for this event.',
      },
    });
  } catch (err) {
    next(err);
  }
}

async function assertPreLaunchOwnerOrPlatformAdmin(
  req: Request,
  eventId: string,
  auditAction?: string
) {
  const actorUserId = req.user!.userId;
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      organizerId: true,
      title: true,
    },
  });

  if (!event) {
    throw new NotFoundError('Event not found');
  }

  const isOwner = event.organizerId === actorUserId;
  const isPlatformAdmin = req.user!.role === 'ADMIN';

  if (!isOwner && !isPlatformAdmin) {
    throw new ForbiddenError(
      'Only the event owner can view or manage pre-launch waitlist registrations.'
    );
  }

  if (!isOwner && isPlatformAdmin && auditAction) {
    await recordAdminAuditLog({
      actorUserId,
      actorEmail: req.user!.email,
      action: auditAction,
      targetType: 'Event',
      targetId: event.id,
      metadata: { eventOrganizerId: event.organizerId },
      ipAddress: req.ip,
    });
  }

  return event;
}

/**
 * GET /api/organizer/events/:id/pre-launch-waitlist
 * Owner-only (or Platform Admin) visibility into registrations, explicit broadcast state,
 * and live EmailOutbox delivery status.
 */
export async function handleGetOrganizerPreLaunchWaitlist(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { id } = req.params;
    await assertPreLaunchOwnerOrPlatformAdmin(
      req,
      id,
      'ADMIN_PRE_LAUNCH_WAITLIST_VIEW'
    );
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    const rawOffset = typeof req.query.offset === 'string' ? Number(req.query.offset) : undefined;
    const data = await getOrganizerPreLaunchWaitlist(id, {
      limit: Number.isFinite(rawLimit) ? rawLimit : undefined,
      offset: Number.isFinite(rawOffset) ? rawOffset : undefined,
    });
    res.json({
      success: true,
      data,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/organizer/events/:id/pre-launch-waitlist/notify
 * Owner-only (or Platform Admin) one-time trigger to broadcast "Tickets Now Available"
 * notifications via EmailOutbox once the event is PUBLISHED.
 */
export async function handleNotifyPreLaunchWaitlist(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { id } = req.params;
    await assertPreLaunchOwnerOrPlatformAdmin(
      req,
      id,
      'ADMIN_PRE_LAUNCH_WAITLIST_NOTIFY_OVERRIDE'
    );

    const result = await triggerPreLaunchBroadcast({
      eventId: id,
      actorUserId: req.user!.userId,
    });

    res.status(202).json({
      success: true,
      data: {
        ...result,
        message: `Queued launch notification emails for ${result.broadcast.enqueuedCount} active registrant(s). Delivery progress is tracked via the email outbox.`,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/organizer/events/:id/pre-launch-waitlist/notify/recover
 * Explicit owner-only (or Platform Admin) recovery endpoint for broadcasts in ENQUEUE_FAILED state
 * or abandoned ENQUEUEING state whose lease has expired.
 * Idempotently enqueues only missing EmailOutbox records without duplicating existing entries.
 */
export async function handleRecoverPreLaunchWaitlistBroadcast(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { id } = req.params;
    await assertPreLaunchOwnerOrPlatformAdmin(
      req,
      id,
      'ADMIN_PRE_LAUNCH_WAITLIST_RECOVER_OVERRIDE'
    );

    const result = await recoverPreLaunchBroadcast({
      eventId: id,
      actorUserId: req.user!.userId,
    });

    res.status(202).json({
      success: true,
      data: {
        ...result,
        message:
          result.broadcast.enqueuedCount > 0
            ? `Resumed broadcast enqueueing and queued ${result.broadcast.enqueuedCount} remaining email(s) without duplicating existing records.`
            : 'All active registrants already had queued or sent notifications; broadcast marked ENQUEUED.',
      },
    });
  } catch (err) {
    next(err);
  }
}
