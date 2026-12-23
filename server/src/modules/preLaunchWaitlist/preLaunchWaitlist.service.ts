import {
  EmailOutboxStatus,
  EmailOutboxType,
  EventStatus,
  PreLaunchBroadcastStatus,
  PreLaunchWaitlistEntryStatus,
  Prisma,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { normalizeEmail } from '../../config/env.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../utils/errors.js';
import { verifyEventAccessToken } from '../events/passwordAccess.service.js';
import {
  cancelPendingPreLaunchEmailsForEntryId,
  cancelPendingPreLaunchEmailsForEventIds,
  enqueuePreLaunchConfirmationEmail,
  enqueuePreLaunchTicketsLiveEmails,
} from '../notifications/emailOutbox.service.js';
import { triggerEmailOutboxDispatch } from '../notifications/emailOutboxWorker.js';
import { verifyPreLaunchUnsubscribeToken } from './preLaunchWaitlist.tokens.js';
import { sanitizeEmailLogMessage } from '../../lib/email.service.js';

export type PreLaunchLaunchEmailDeliveryStatus =
  | 'NOT_QUEUED'
  | 'PENDING'
  | 'PROCESSING'
  | 'SENT'
  | 'FAILED_PERMANENT'
  | 'CANCELLED';

function isActiveEntryUniqueViolation(error: unknown): boolean {
  const err = error as {
    code?: unknown;
    meta?: { target?: unknown; constraint?: unknown };
  } | null;
  if (!err || err.code !== 'P2002') return false;
  const target = JSON.stringify(err.meta?.target ?? '');
  const constraint = String(err.meta?.constraint ?? '');
  return (
    target.includes('normalizedEmail') ||
    constraint.includes('PreLaunchWaitlistEntry_eventId_normalizedEmail_active_key')
  );
}

/**
 * Registers an attendee on the event-wide pre-launch notification list.
 * - Accepts only fullName and email (event-wide, no tier selection, no reservation/priority).
 * - Idempotent for existing ACTIVE registrations (returns existing entry without duplicating
 *   rows or confirmation emails).
 * - Allows fresh re-registration after UNSUBSCRIBED or CANCELLED, issuing a brand-new entry ID
 *   so old unsubscribe links can never affect the new registration.
 */
export async function registerPreLaunchWaitlistEntry(params: {
  eventSlug: string;
  fullName: string;
  email: string;
  accessToken?: string;
  authenticatedUserId?: string;
  authenticatedUserRole?: string;
  clientOrigin?: string | null;
}): Promise<{
  registered: true;
  alreadyRegistered: boolean;
  entry: {
    id: string;
    status: PreLaunchWaitlistEntryStatus;
    createdAt: Date;
  };
}> {
  const event = await prisma.event.findUnique({
    where: { slug: params.eventSlug },
    select: {
      id: true,
      slug: true,
      title: true,
      status: true,
      organizerId: true,
      isPasswordProtected: true,
      passwordHash: true,
      startAt: true,
      timezone: true,
      venueName: true,
      city: true,
      organizer: {
        select: {
          name: true,
          organizer: { select: { displayName: true } },
        },
      },
    },
  });

  if (
    !event ||
    event.status === EventStatus.DRAFT ||
    event.status === EventStatus.ARCHIVED
  ) {
    throw new NotFoundError('Event not found');
  }

  if (event.status !== EventStatus.PRE_LAUNCH) {
    throw new ConflictError(
      event.status === EventStatus.PUBLISHED
        ? 'Ticket sales are already open for this event.'
        : 'Pre-launch registration is not available for this event.',
      'EVENT_NOT_IN_PRE_LAUNCH'
    );
  }

  if (event.isPasswordProtected) {
    const isOwnerOrAdmin =
      Boolean(params.authenticatedUserId) &&
      (params.authenticatedUserId === event.organizerId ||
        params.authenticatedUserRole === 'ADMIN');
    const hasToken = params.accessToken
      ? verifyEventAccessToken(params.accessToken, event.id, event.passwordHash)
      : false;

    if (!isOwnerOrAdmin && !hasToken) {
      throw new ForbiddenError(
        'Please unlock this password-protected event before joining the pre-launch list.',
        'EVENT_PASSWORD_REQUIRED'
      );
    }
  }

  const cleanName = params.fullName.trim();
  const cleanEmail = params.email.trim();
  const normalizedEmail = normalizeEmail(cleanEmail);
  const organizerName =
    event.organizer?.organizer?.displayName || event.organizer?.name || 'Outside.vip';

  const existingActive = await prisma.preLaunchWaitlistEntry.findFirst({
    where: {
      eventId: event.id,
      normalizedEmail,
      status: PreLaunchWaitlistEntryStatus.ACTIVE,
    },
    select: {
      id: true,
      status: true,
      createdAt: true,
    },
  });

  if (existingActive) {
    return {
      registered: true,
      alreadyRegistered: true,
      entry: existingActive,
    };
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      // Re-verify event is still in PRE_LAUNCH before inserting
      const freshEvent = await tx.event.findUnique({
        where: { id: event.id },
        select: { status: true },
      });
      if (!freshEvent || freshEvent.status !== EventStatus.PRE_LAUNCH) {
        throw new ConflictError(
          'Pre-launch registration is no longer open for this event.',
          'EVENT_NOT_IN_PRE_LAUNCH'
        );
      }

      const entry = await tx.preLaunchWaitlistEntry.create({
        data: {
          eventId: event.id,
          fullName: cleanName,
          email: cleanEmail,
          normalizedEmail,
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
        select: {
          id: true,
          status: true,
          createdAt: true,
        },
      });

      await enqueuePreLaunchConfirmationEmail(tx, {
        eventId: event.id,
        entryId: entry.id,
        recipientEmail: normalizedEmail,
        recipientName: cleanName,
        eventTitle: event.title,
        eventSlug: event.slug,
        eventStartAtIso: event.startAt ? event.startAt.toISOString() : null,
        eventTimezone: event.timezone || 'UTC',
        venueName: event.venueName || '',
        city: event.city || '',
        organizerName,
        clientOrigin: params.clientOrigin,
      });

      return entry;
    });

    triggerEmailOutboxDispatch();

    return {
      registered: true,
      alreadyRegistered: false,
      entry: created,
    };
  } catch (err) {
    // Handle concurrent duplicate registration cleanly against the partial unique index
    if (isActiveEntryUniqueViolation(err)) {
      const concurrentExisting = await prisma.preLaunchWaitlistEntry.findFirst({
        where: {
          eventId: event.id,
          normalizedEmail,
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
        select: {
          id: true,
          status: true,
          createdAt: true,
        },
      });

      if (concurrentExisting) {
        return {
          registered: true,
          alreadyRegistered: true,
          entry: concurrentExisting,
        };
      }
    }
    throw err;
  }
}

/**
 * Read-only inspection of a scoped unsubscribe token for the confirmation page.
 * Intentionally does NOT mutate state on GET so email link prefetchers cannot
 * silently unsubscribe attendees. Returns no personal information (no email/name).
 */
export async function inspectPreLaunchUnsubscribeToken(rawToken: string): Promise<{
  valid: boolean;
  status?: PreLaunchWaitlistEntryStatus;
  alreadyUnsubscribed?: boolean;
  eventTitle?: string;
  eventSlug?: string;
}> {
  const entryId = verifyPreLaunchUnsubscribeToken(rawToken);
  if (!entryId) {
    return { valid: false };
  }

  const entry = await prisma.preLaunchWaitlistEntry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      status: true,
      event: {
        select: {
          title: true,
          slug: true,
          status: true,
        },
      },
    },
  });

  if (!entry) {
    return { valid: false };
  }

  const isEventPublic =
    entry.event.status === EventStatus.PRE_LAUNCH ||
    entry.event.status === EventStatus.PUBLISHED;

  return {
    valid: true,
    status: entry.status,
    alreadyUnsubscribed: entry.status !== PreLaunchWaitlistEntryStatus.ACTIVE,
    eventTitle: entry.event.title,
    eventSlug: isEventPublic ? entry.event.slug : undefined,
  };
}

/**
 * Unsubscribes strictly the individual `PreLaunchWaitlistEntry` encoded in the HMAC token.
 * An old unsubscribe token NEVER affects a subsequent registration made by the same email.
 */
export async function unsubscribePreLaunchWaitlistByToken(rawToken: string): Promise<{
  unsubscribed: true;
  alreadyUnsubscribed: boolean;
  status: PreLaunchWaitlistEntryStatus;
  eventTitle: string;
  eventSlug?: string;
}> {
  const entryId = verifyPreLaunchUnsubscribeToken(rawToken);
  if (!entryId) {
    throw new BadRequestError(
      'This unsubscribe link is invalid or malformed.',
      'INVALID_UNSUBSCRIBE_TOKEN'
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    const entry = await tx.preLaunchWaitlistEntry.findUnique({
      where: { id: entryId },
      select: {
        id: true,
        status: true,
        event: {
          select: {
            title: true,
            slug: true,
            status: true,
          },
        },
      },
    });

    if (!entry) {
      throw new NotFoundError('Registration not found.', 'UNSUBSCRIBE_ENTRY_NOT_FOUND');
    }

    const isEventPublic =
      entry.event.status === EventStatus.PRE_LAUNCH ||
      entry.event.status === EventStatus.PUBLISHED;

    if (entry.status !== PreLaunchWaitlistEntryStatus.ACTIVE) {
      return {
        unsubscribed: true as const,
        alreadyUnsubscribed: true,
        status: entry.status,
        eventTitle: entry.event.title,
        eventSlug: isEventPublic ? entry.event.slug : undefined,
      };
    }

    const updated = await tx.preLaunchWaitlistEntry.updateMany({
      where: {
        id: entry.id,
        status: PreLaunchWaitlistEntryStatus.ACTIVE,
      },
      data: {
        status: PreLaunchWaitlistEntryStatus.UNSUBSCRIBED,
        unsubscribedAt: new Date(),
      },
    });

    await cancelPendingPreLaunchEmailsForEntryId(
      tx,
      entry.id,
      'Attendee unsubscribed from pre-launch notification list.'
    );

    return {
      unsubscribed: true as const,
      alreadyUnsubscribed: updated.count === 0,
      status: PreLaunchWaitlistEntryStatus.UNSUBSCRIBED,
      eventTitle: entry.event.title,
      eventSlug: isEventPublic ? entry.event.slug : undefined,
    };
  });

  return result;
}

/**
 * Returns owner-only pre-launch waitlist visibility for an event, strictly separating:
 * 1) Registration status (`ACTIVE`, `UNSUBSCRIBED`, `CANCELLED`)
 * 2) Explicit one-time broadcast state (`NOT_STARTED`, `ENQUEUEING`, `ENQUEUED`, `ENQUEUE_FAILED`)
 * 3) Live `EmailOutbox` individual email delivery status (`PENDING`/`PROCESSING`, `SENT`, `FAILED_PERMANENT`, `CANCELLED`).
 */
export async function getOrganizerPreLaunchWaitlist(eventId: string) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      title: true,
      slug: true,
      status: true,
      organizerId: true,
      preLaunchBroadcastStatus: true,
      preLaunchNotifiedAt: true,
      preLaunchNotifiedByUserId: true,
      preLaunchBroadcastEnqueuedAt: true,
      preLaunchBroadcastRecipientCount: true,
      preLaunchBroadcastError: true,
    },
  });

  if (!event) {
    throw new NotFoundError('Event not found');
  }

  const [entries, outboxRows] = await Promise.all([
    prisma.preLaunchWaitlistEntry.findMany({
      where: { eventId: event.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        fullName: true,
        email: true,
        status: true,
        unsubscribedAt: true,
        cancelledAt: true,
        createdAt: true,
      },
    }),
    prisma.emailOutbox.findMany({
      where: {
        eventId: event.id,
        type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
      },
      select: {
        id: true,
        preLaunchEntryId: true,
        status: true,
        attempts: true,
        sentAt: true,
        failedAt: true,
        lastErrorCode: true,
        lastErrorMessage: true,
      },
    }),
  ]);

  let activeCount = 0;
  let unsubscribedCount = 0;
  let cancelledCount = 0;
  for (const e of entries) {
    if (e.status === PreLaunchWaitlistEntryStatus.ACTIVE) activeCount += 1;
    else if (e.status === PreLaunchWaitlistEntryStatus.UNSUBSCRIBED) unsubscribedCount += 1;
    else if (e.status === PreLaunchWaitlistEntryStatus.CANCELLED) cancelledCount += 1;
  }

  const outboxByEntryId = new Map<string, (typeof outboxRows)[number]>();
  let queuedCount = 0;
  let sentCount = 0;
  let failedCount = 0;
  let cancelledEmailCount = 0;

  for (const row of outboxRows) {
    if (row.preLaunchEntryId) {
      outboxByEntryId.set(row.preLaunchEntryId, row);
    }
    if (
      row.status === EmailOutboxStatus.PENDING ||
      row.status === EmailOutboxStatus.PROCESSING
    ) {
      queuedCount += 1;
    } else if (row.status === EmailOutboxStatus.SENT) {
      sentCount += 1;
    } else if (row.status === EmailOutboxStatus.FAILED_PERMANENT) {
      failedCount += 1;
    } else if (row.status === EmailOutboxStatus.CANCELLED) {
      cancelledEmailCount += 1;
    }
  }

  const canTrigger =
    event.status === EventStatus.PUBLISHED &&
    event.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.NOT_STARTED &&
    activeCount > 0;

  const canRecover =
    event.status === EventStatus.PUBLISHED &&
    event.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUE_FAILED;

  return {
    event: {
      id: event.id,
      title: event.title,
      slug: event.slug,
      status: event.status,
    },
    summary: {
      totalEntries: entries.length,
      activeCount,
      unsubscribedCount,
      cancelledCount,
    },
    broadcast: {
      status: event.preLaunchBroadcastStatus,
      initiatedAt: event.preLaunchNotifiedAt,
      initiatedByUserId: event.preLaunchNotifiedByUserId,
      enqueuedAt: event.preLaunchBroadcastEnqueuedAt,
      recipientCount: event.preLaunchBroadcastRecipientCount,
      error: event.preLaunchBroadcastError,
      canTrigger,
      canRecover,
    },
    delivery: {
      totalQueuedRecords: outboxRows.length,
      queuedCount,
      sentCount,
      failedCount,
      cancelledCount: cancelledEmailCount,
    },
    entries: entries.map((entry) => {
      const outbox = outboxByEntryId.get(entry.id);
      const launchEmailStatus: PreLaunchLaunchEmailDeliveryStatus = outbox
        ? (outbox.status as PreLaunchLaunchEmailDeliveryStatus)
        : 'NOT_QUEUED';
      return {
        id: entry.id,
        fullName: entry.fullName,
        email: entry.email,
        status: entry.status,
        createdAt: entry.createdAt,
        unsubscribedAt: entry.unsubscribedAt,
        cancelledAt: entry.cancelledAt,
        launchEmailStatus,
        launchEmailSentAt: outbox?.sentAt ?? null,
        launchEmailAttempts: outbox?.attempts ?? 0,
        launchEmailLastError: outbox?.lastErrorMessage ?? null,
      };
    }),
  };
}

/**
 * Initiates the explicit one-time "Tickets Now Available" broadcast for a PUBLISHED event.
 *
 * Strictly separates three lifecycle phases:
 * 1. Initiation (`NOT_STARTED -> ENQUEUEING` with `preLaunchNotifiedAt` & `preLaunchNotifiedByUserId`),
 *    committed atomically under `Event FOR UPDATE`. Once initiated, a second broadcast can NEVER
 *    be started through an accidental retry (returns 409 `PRE_LAUNCH_BROADCAST_ALREADY_INITIATED`).
 * 2. Enqueueing (`ENQUEUEING -> ENQUEUED` with `preLaunchBroadcastEnqueuedAt`, or `ENQUEUE_FAILED`
 *    if an unexpected error occurs while enqueueing — leaving the event safely PUBLISHED).
 * 3. Individual email delivery (handled asynchronously by `EmailOutbox` with exponential-backoff
 *    retries and live status visibility).
 */
export async function triggerPreLaunchBroadcast(params: {
  eventId: string;
  actorUserId: string;
  clientOrigin?: string | null;
  enqueueHookForTest?: (tx: Prisma.TransactionClient) => Promise<void>;
}) {
  // Phase 1: Atomic initiation claim under Event FOR UPDATE
  const initiation = await prisma.$transaction(async (tx) => {
    const lockedEvents = await tx.$queryRaw<
      Array<{
        id: string;
        slug: string;
        title: string;
        status: EventStatus;
        organizerId: string;
        startAt: Date | null;
        timezone: string | null;
        venueName: string | null;
        city: string | null;
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus;
      }>
    >`
      SELECT
        id,
        slug,
        title,
        status,
        "organizerId",
        "startAt",
        timezone,
        "venueName",
        city,
        "preLaunchBroadcastStatus"
      FROM "Event"
      WHERE id = ${params.eventId}
      FOR UPDATE
    `;

    const ev = lockedEvents[0];
    if (!ev) {
      throw new NotFoundError('Event not found');
    }

    if (ev.status !== EventStatus.PUBLISHED) {
      throw new ConflictError(
        'Ticket sales must be published before sending the pre-launch notification broadcast.',
        'EVENT_NOT_PUBLISHED'
      );
    }

    if (ev.preLaunchBroadcastStatus !== PreLaunchBroadcastStatus.NOT_STARTED) {
      throw new ConflictError(
        'The one-time pre-launch broadcast has already been initiated for this event. Individual delivery retries are handled automatically by the email outbox.',
        'PRE_LAUNCH_BROADCAST_ALREADY_INITIATED'
      );
    }

    const activeCount = await tx.preLaunchWaitlistEntry.count({
      where: {
        eventId: ev.id,
        status: PreLaunchWaitlistEntryStatus.ACTIVE,
      },
    });

    if (activeCount === 0) {
      throw new BadRequestError(
        'There are no active pre-launch waitlist registrations to notify.',
        'NO_ACTIVE_PRE_LAUNCH_REGISTRATIONS'
      );
    }

    const initiatedAt = new Date();
    await tx.event.update({
      where: { id: ev.id },
      data: {
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUEING,
        preLaunchNotifiedAt: initiatedAt,
        preLaunchNotifiedByUserId: params.actorUserId,
        preLaunchBroadcastRecipientCount: activeCount,
        preLaunchBroadcastEnqueuedAt: null,
        preLaunchBroadcastError: null,
      },
    });

    const organizer = await tx.user.findUnique({
      where: { id: ev.organizerId },
      select: {
        name: true,
        organizer: { select: { displayName: true } },
      },
    });

    return {
      event: ev,
      initiatedAt,
      activeCount,
      organizerName: organizer?.organizer?.displayName || organizer?.name || 'Outside.vip',
    };
  });

  // Phase 2: Durable EmailOutbox enqueueing (distinct from initiation & delivery)
  try {
    const enqueueResult = await prisma.$transaction(async (tx) => {
      if (params.enqueueHookForTest) {
        await params.enqueueHookForTest(tx);
      }

      const activeEntries = await tx.preLaunchWaitlistEntry.findMany({
        where: {
          eventId: initiation.event.id,
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          fullName: true,
          email: true,
        },
      });

      const { enqueuedCount } = await enqueuePreLaunchTicketsLiveEmails(tx, {
        eventId: initiation.event.id,
        eventTitle: initiation.event.title,
        eventSlug: initiation.event.slug,
        eventStartAtIso: initiation.event.startAt
          ? initiation.event.startAt.toISOString()
          : null,
        eventTimezone: initiation.event.timezone || 'UTC',
        venueName: initiation.event.venueName || '',
        city: initiation.event.city || '',
        organizerName: initiation.organizerName,
        clientOrigin: params.clientOrigin,
        entries: activeEntries,
      });

      const enqueuedAt = new Date();
      await tx.event.update({
        where: { id: initiation.event.id },
        data: {
          preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUED,
          preLaunchBroadcastEnqueuedAt: enqueuedAt,
          preLaunchBroadcastRecipientCount: activeEntries.length,
          preLaunchBroadcastError: null,
        },
      });

      return {
        enqueuedCount,
        recipientCount: activeEntries.length,
        enqueuedAt,
      };
    });

    // Trigger asynchronous EmailOutbox dispatch without marking emails as sent here
    triggerEmailOutboxDispatch();

    return {
      broadcast: {
        status: PreLaunchBroadcastStatus.ENQUEUED,
        initiatedAt: initiation.initiatedAt,
        enqueuedAt: enqueueResult.enqueuedAt,
        recipientCount: enqueueResult.recipientCount,
        enqueuedCount: enqueueResult.enqueuedCount,
      },
    };
  } catch (err) {
    const safeError = sanitizeEmailLogMessage(
      err instanceof Error ? err.message : String(err ?? 'Unknown enqueue error')
    );

    await prisma.event
      .update({
        where: { id: initiation.event.id },
        data: {
          preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUE_FAILED,
          preLaunchBroadcastError: safeError,
        },
      })
      .catch(() => {});

    throw err;
  }
}

/**
 * Explicit, idempotent recovery path for a broadcast whose enqueueing failed (`ENQUEUE_FAILED`).
 *
 * - Strictly requires `preLaunchBroadcastStatus === ENQUEUE_FAILED` and `status === PUBLISHED`
 *   under `Event FOR UPDATE` (rejects `NOT_STARTED`, `ENQUEUEING`, and `ENQUEUED` with 409).
 * - Preserves the original `preLaunchNotifiedAt` / `preLaunchNotifiedByUserId` initiation record
 *   so recovery completes the SAME single broadcast rather than initiating a second one.
 * - Uses deterministic `EmailOutbox.dedupeKey` / `idempotencyKey` with `skipDuplicates: true`,
 *   guaranteeing zero duplicate outbox rows or emails even if partial outbox records were created
 *   before the earlier failure.
 */
export async function recoverPreLaunchBroadcast(params: {
  eventId: string;
  actorUserId: string;
  clientOrigin?: string | null;
  enqueueHookForTest?: (tx: Prisma.TransactionClient) => Promise<void>;
}) {
  // Phase 1: Atomic recovery claim under Event FOR UPDATE (`ENQUEUE_FAILED -> ENQUEUEING`)
  const claim = await prisma.$transaction(async (tx) => {
    const lockedEvents = await tx.$queryRaw<
      Array<{
        id: string;
        slug: string;
        title: string;
        status: EventStatus;
        organizerId: string;
        startAt: Date | null;
        timezone: string | null;
        venueName: string | null;
        city: string | null;
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus;
        preLaunchNotifiedAt: Date | null;
        preLaunchNotifiedByUserId: string | null;
      }>
    >`
      SELECT
        id,
        slug,
        title,
        status,
        "organizerId",
        "startAt",
        timezone,
        "venueName",
        city,
        "preLaunchBroadcastStatus",
        "preLaunchNotifiedAt",
        "preLaunchNotifiedByUserId"
      FROM "Event"
      WHERE id = ${params.eventId}
      FOR UPDATE
    `;

    const ev = lockedEvents[0];
    if (!ev) {
      throw new NotFoundError('Event not found');
    }

    if (ev.status !== EventStatus.PUBLISHED) {
      throw new ConflictError(
        'Event must be published to resume failed pre-launch broadcast enqueueing.',
        'EVENT_NOT_PUBLISHED'
      );
    }

    if (ev.preLaunchBroadcastStatus !== PreLaunchBroadcastStatus.ENQUEUE_FAILED) {
      throw new ConflictError(
        ev.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUED
          ? 'Broadcast enqueueing has already completed. Individual email retries are handled automatically by the email outbox.'
          : ev.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUEING
          ? 'Broadcast enqueueing is already in progress.'
          : 'No failed broadcast enqueue exists to recover for this event.',
        'PRE_LAUNCH_BROADCAST_NOT_RECOVERABLE'
      );
    }

    await tx.event.update({
      where: { id: ev.id },
      data: {
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUEING,
        preLaunchBroadcastError: null,
      },
    });

    const organizer = await tx.user.findUnique({
      where: { id: ev.organizerId },
      select: {
        name: true,
        organizer: { select: { displayName: true } },
      },
    });

    return {
      event: ev,
      initiatedAt: ev.preLaunchNotifiedAt ?? new Date(),
      organizerName: organizer?.organizer?.displayName || organizer?.name || 'Outside.vip',
    };
  });

  // Phase 2: Idempotently enqueue any missing EmailOutbox records for ACTIVE entries
  try {
    const recoveryResult = await prisma.$transaction(async (tx) => {
      if (params.enqueueHookForTest) {
        await params.enqueueHookForTest(tx);
      }

      const activeEntries = await tx.preLaunchWaitlistEntry.findMany({
        where: {
          eventId: claim.event.id,
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
          ...(claim.event.preLaunchNotifiedAt
            ? { createdAt: { lte: claim.event.preLaunchNotifiedAt } }
            : {}),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          fullName: true,
          email: true,
        },
      });

      const { enqueuedCount: newlyEnqueuedCount } = await enqueuePreLaunchTicketsLiveEmails(tx, {
        eventId: claim.event.id,
        eventTitle: claim.event.title,
        eventSlug: claim.event.slug,
        eventStartAtIso: claim.event.startAt ? claim.event.startAt.toISOString() : null,
        eventTimezone: claim.event.timezone || 'UTC',
        venueName: claim.event.venueName || '',
        city: claim.event.city || '',
        organizerName: claim.organizerName,
        clientOrigin: params.clientOrigin,
        entries: activeEntries,
      });

      const totalOutboxRecords = await tx.emailOutbox.count({
        where: {
          eventId: claim.event.id,
          type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
        },
      });

      const enqueuedAt = new Date();
      await tx.event.update({
        where: { id: claim.event.id },
        data: {
          preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUED,
          preLaunchBroadcastEnqueuedAt: enqueuedAt,
          preLaunchBroadcastRecipientCount: totalOutboxRecords,
          preLaunchBroadcastError: null,
        },
      });

      return {
        newlyEnqueuedCount,
        alreadyExistedCount: Math.max(0, activeEntries.length - newlyEnqueuedCount),
        totalOutboxRecords,
        enqueuedAt,
      };
    });

    triggerEmailOutboxDispatch();

    return {
      broadcast: {
        status: PreLaunchBroadcastStatus.ENQUEUED,
        initiatedAt: claim.initiatedAt,
        enqueuedAt: recoveryResult.enqueuedAt,
        recipientCount: recoveryResult.totalOutboxRecords,
        enqueuedCount: recoveryResult.newlyEnqueuedCount,
        alreadyExistedCount: recoveryResult.alreadyExistedCount,
      },
    };
  } catch (err) {
    const safeError = sanitizeEmailLogMessage(
      err instanceof Error ? err.message : String(err ?? 'Unknown enqueue recovery error')
    );

    await prisma.event
      .update({
        where: { id: claim.event.id },
        data: {
          preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUE_FAILED,
          preLaunchBroadcastError: safeError,
        },
      })
      .catch(() => {});

    throw err;
  }
}

/**
 * Called inside `executeEventCancellationInTx` when an event or series is cancelled:
 * - Cancels all ACTIVE pre-launch waitlist registrations (`ACTIVE -> CANCELLED`).
 * - Cancels any PENDING pre-launch outbox emails (leaving SENT records untouched).
 */
export async function cancelPreLaunchWaitlistForEventIds(
  tx: Prisma.TransactionClient,
  eventIds: string[]
): Promise<{ cancelledEntriesCount: number; cancelledEmailsCount: number }> {
  const uniqueIds = Array.from(new Set(eventIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return { cancelledEntriesCount: 0, cancelledEmailsCount: 0 };
  }

  const now = new Date();
  const entryRes = await tx.preLaunchWaitlistEntry.updateMany({
    where: {
      eventId: { in: uniqueIds },
      status: PreLaunchWaitlistEntryStatus.ACTIVE,
    },
    data: {
      status: PreLaunchWaitlistEntryStatus.CANCELLED,
      cancelledAt: now,
    },
  });

  const cancelledEmailsCount = await cancelPendingPreLaunchEmailsForEventIds(tx, uniqueIds, {
    types: [
      EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
      EmailOutboxType.PRE_LAUNCH_CONFIRMATION,
    ],
    code: 'EVENT_CANCELLED',
    message: 'Cancelled pending pre-launch notification because the event was cancelled.',
  });

  return {
    cancelledEntriesCount: entryRes.count,
    cancelledEmailsCount,
  };
}

/**
 * Called when an event is unpublished back to DRAFT (`PRE_LAUNCH -> DRAFT` or `PUBLISHED -> DRAFT`):
 * - PRESERVES all pre-launch waitlist registrations intact.
 * - Cancels any PENDING launch notification emails (leaving previously SENT emails recorded as SENT).
 */
export async function cancelPendingPreLaunchBroadcastOnUnpublish(
  tx: Prisma.TransactionClient,
  eventIds: string[]
): Promise<number> {
  return cancelPendingPreLaunchEmailsForEventIds(tx, eventIds, {
    types: [EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE],
    code: 'EVENT_UNPUBLISHED',
    message: 'Cancelled pending launch notification because the event was unpublished to draft.',
  });
}
