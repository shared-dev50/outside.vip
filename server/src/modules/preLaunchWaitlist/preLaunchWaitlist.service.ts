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

export const PRE_LAUNCH_BROADCAST_LEASE_MS = 2 * 60 * 1000;
export const PRE_LAUNCH_ENQUEUE_BATCH_SIZE = 250;
export const PRE_LAUNCH_LIST_DEFAULT_LIMIT = 100;
export const PRE_LAUNCH_LIST_MAX_LIMIT = 500;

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
      // Acquire Event FOR SHARE so concurrent event cancellation or publishing
      // (which acquire Event FOR UPDATE) cannot commit while we insert an ACTIVE registration.
      const lockedEvents = await tx.$queryRaw<Array<{ status: EventStatus }>>`
        SELECT status
        FROM "Event"
        WHERE id = ${event.id}
        FOR SHARE
      `;
      const freshEvent = lockedEvents[0];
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
export async function getOrganizerPreLaunchWaitlist(
  eventId: string,
  options?: {
    limit?: number;
    offset?: number;
  }
) {
  const limit = Math.max(
    1,
    Math.min(
      Math.trunc(options?.limit ?? PRE_LAUNCH_LIST_DEFAULT_LIMIT),
      PRE_LAUNCH_LIST_MAX_LIMIT
    )
  );
  const offset = Math.max(0, Math.trunc(options?.offset ?? 0));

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
      preLaunchBroadcastLeaseUntil: true,
      preLaunchBroadcastRecipientCount: true,
      preLaunchBroadcastError: true,
    },
  });

  if (!event) {
    throw new NotFoundError('Event not found');
  }

  const [entryCountsByStatus, outboxCountsByStatus, pageEntries] = await Promise.all([
    prisma.preLaunchWaitlistEntry.groupBy({
      by: ['status'],
      where: { eventId: event.id },
      _count: { id: true },
    }),
    prisma.emailOutbox.groupBy({
      by: ['status'],
      where: {
        eventId: event.id,
        type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
      },
      _count: { id: true },
    }),
    prisma.preLaunchWaitlistEntry.findMany({
      where: { eventId: event.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: limit,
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
  ]);

  const pageEntryIds = pageEntries.map((e) => e.id);
  const pageOutboxRows =
    pageEntryIds.length > 0
      ? await prisma.emailOutbox.findMany({
          where: {
            eventId: event.id,
            type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
            preLaunchEntryId: { in: pageEntryIds },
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
        })
      : [];

  let activeCount = 0;
  let unsubscribedCount = 0;
  let cancelledCount = 0;
  for (const row of entryCountsByStatus) {
    const count = row._count.id;
    if (row.status === PreLaunchWaitlistEntryStatus.ACTIVE) activeCount = count;
    else if (row.status === PreLaunchWaitlistEntryStatus.UNSUBSCRIBED) unsubscribedCount = count;
    else if (row.status === PreLaunchWaitlistEntryStatus.CANCELLED) cancelledCount = count;
  }
  const totalEntries = activeCount + unsubscribedCount + cancelledCount;

  let queuedCount = 0;
  let sentCount = 0;
  let failedCount = 0;
  let cancelledEmailCount = 0;
  let totalQueuedRecords = 0;
  for (const row of outboxCountsByStatus) {
    const count = row._count.id;
    totalQueuedRecords += count;
    if (
      row.status === EmailOutboxStatus.PENDING ||
      row.status === EmailOutboxStatus.PROCESSING
    ) {
      queuedCount += count;
    } else if (row.status === EmailOutboxStatus.SENT) {
      sentCount += count;
    } else if (row.status === EmailOutboxStatus.FAILED_PERMANENT) {
      failedCount += count;
    } else if (row.status === EmailOutboxStatus.CANCELLED) {
      cancelledEmailCount += count;
    }
  }

  const outboxByEntryId = new Map<string, (typeof pageOutboxRows)[number]>();
  for (const row of pageOutboxRows) {
    if (row.preLaunchEntryId) {
      outboxByEntryId.set(row.preLaunchEntryId, row);
    }
  }

  const nowMs = Date.now();
  const isStaleEnqueueing =
    event.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUEING &&
    (!event.preLaunchBroadcastLeaseUntil ||
      event.preLaunchBroadcastLeaseUntil.getTime() <= nowMs);

  const canTrigger =
    event.status === EventStatus.PUBLISHED &&
    event.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.NOT_STARTED &&
    activeCount > 0;

  const canRecover =
    event.status === EventStatus.PUBLISHED &&
    (event.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUE_FAILED ||
      isStaleEnqueueing);

  return {
    event: {
      id: event.id,
      title: event.title,
      slug: event.slug,
      status: event.status,
    },
    summary: {
      totalEntries,
      activeCount,
      unsubscribedCount,
      cancelledCount,
    },
    broadcast: {
      status: event.preLaunchBroadcastStatus,
      initiatedAt: event.preLaunchNotifiedAt,
      initiatedByUserId: event.preLaunchNotifiedByUserId,
      enqueuedAt: event.preLaunchBroadcastEnqueuedAt,
      leaseExpiresAt: event.preLaunchBroadcastLeaseUntil,
      isStaleEnqueueing,
      recipientCount: event.preLaunchBroadcastRecipientCount,
      error: event.preLaunchBroadcastError,
      canTrigger,
      canRecover,
    },
    delivery: {
      totalQueuedRecords,
      queuedCount,
      sentCount,
      failedCount,
      cancelledCount: cancelledEmailCount,
    },
    pagination: {
      total: totalEntries,
      limit,
      offset,
      hasMore: offset + pageEntries.length < totalEntries,
    },
    entries: pageEntries.map((entry) => {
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

interface BroadcastBatchTargetEvent {
  id: string;
  slug: string;
  title: string;
  startAt: Date | null;
  timezone: string | null;
  venueName: string | null;
  city: string | null;
}

/**
 * Shared scalable, resumable batch enqueueing helper for both initial broadcast
 * execution and recovery:
 * - Cursor-paginates ACTIVE registrations (`id > lastId`, bounded `batchSize`) so
 *   high-volume waitlists (1,000+ / 50,000+) never exceed Prisma transaction timeouts
 *   or PostgreSQL parameter limits.
 * - Uses deterministic `dedupeKey` / `idempotencyKey` with `skipDuplicates: true`, so
 *   partial batch persistence followed by retry inserts ONLY missing records.
 * - Extends `Event.preLaunchBroadcastLeaseUntil` guarded by current lease ownership on
 *   each batch so active large broadcasts stay leased while crashed workers become
 *   recoverable once the lease expires.
 * - Transitions `ENQUEUEING -> ENQUEUED` inside a final `Event FOR UPDATE` transaction
 *   ONLY once all batches succeed and lease ownership still holds.
 */
async function executeBatchedPreLaunchBroadcastEnqueue(params: {
  event: BroadcastBatchTargetEvent;
  organizerName: string;
  initiatedAt: Date;
  initialLeaseUntil: Date;
  leaseMs: number;
  batchSize?: number;
  enqueueHookForTest?: (tx: Prisma.TransactionClient) => Promise<void>;
  onBatchBeforeInsertForTest?: (info: {
    batchIndex: number;
    entries: Array<{ id: string; fullName: string; email: string }>;
  }) => Promise<void>;
  onBeforeFinalizeForTest?: () => Promise<void>;
}): Promise<{
  newlyEnqueuedCount: number;
  totalIntendedCount: number;
  alreadyExistedCount: number;
  totalOutboxRecords: number;
  batchesProcessed: number;
  enqueuedAt: Date;
}> {
  const batchSize = Math.max(
    1,
    Math.min(Math.trunc(params.batchSize ?? PRE_LAUNCH_ENQUEUE_BATCH_SIZE), 1000)
  );
  let activeLeaseUntil = params.initialLeaseUntil;

  try {
    if (params.enqueueHookForTest) {
      await prisma.$transaction(async (tx) => {
        await params.enqueueHookForTest!(tx);
      });
    }

    let lastEntryId: string | null = null;
    let batchIndex = 0;
    let totalIntendedCount = 0;
    let newlyEnqueuedCount = 0;

    while (true) {
      const batch: Array<{ id: string; fullName: string; email: string }> =
        await prisma.preLaunchWaitlistEntry.findMany({
          where: {
            eventId: params.event.id,
            status: PreLaunchWaitlistEntryStatus.ACTIVE,
            createdAt: { lte: params.initiatedAt },
            ...(lastEntryId ? { id: { gt: lastEntryId } } : {}),
          },
          orderBy: { id: 'asc' },
          take: batchSize,
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        });

      if (batch.length === 0) {
        break;
      }

      if (params.onBatchBeforeInsertForTest) {
        await params.onBatchBeforeInsertForTest({ batchIndex, entries: batch });
      }

      // Pre-insert lease & eligibility guard: verify exact lease ownership AND that the event
      // is still PUBLISHED before inserting any EmailOutbox rows for this batch, extending the
      // lease atomically so long multi-batch runs stay leased while stalled/ineligible workers abort.
      const nextLeaseUntil = new Date(
        Math.max(Date.now() + params.leaseMs, activeLeaseUntil.getTime() + 1)
      );
      const preInsertGuard = await prisma.event.updateMany({
        where: {
          id: params.event.id,
          status: EventStatus.PUBLISHED,
          preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUEING,
          preLaunchBroadcastLeaseUntil: activeLeaseUntil,
        },
        data: {
          preLaunchBroadcastLeaseUntil: nextLeaseUntil,
        },
      });

      if (preInsertGuard.count === 0) {
        const currentEv = await prisma.event.findUnique({
          where: { id: params.event.id },
          select: {
            status: true,
            preLaunchBroadcastStatus: true,
            preLaunchBroadcastLeaseUntil: true,
          },
        });

        if (
          currentEv &&
          currentEv.status !== EventStatus.PUBLISHED &&
          currentEv.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUEING &&
          currentEv.preLaunchBroadcastLeaseUntil?.getTime() === activeLeaseUntil.getTime()
        ) {
          throw new ConflictError(
            'Broadcast enqueueing aborted because the event is no longer published.',
            'EVENT_NOT_PUBLISHED'
          );
        }

        throw new ConflictError(
          'Broadcast enqueueing lease was lost to another worker or event state changed.',
          'PRE_LAUNCH_BROADCAST_LEASE_LOST'
        );
      }

      activeLeaseUntil = nextLeaseUntil;

      const { enqueuedCount } = await enqueuePreLaunchTicketsLiveEmails(prisma, {
        eventId: params.event.id,
        eventTitle: params.event.title,
        eventSlug: params.event.slug,
        eventStartAtIso: params.event.startAt ? params.event.startAt.toISOString() : null,
        eventTimezone: params.event.timezone || 'UTC',
        venueName: params.event.venueName || '',
        city: params.event.city || '',
        organizerName: params.organizerName,
        entries: batch,
      });

      totalIntendedCount += batch.length;
      newlyEnqueuedCount += enqueuedCount;
      batchIndex += 1;
      lastEntryId = batch[batch.length - 1].id;

      if (batch.length < batchSize) {
        break;
      }
    }

    if (params.onBeforeFinalizeForTest) {
      await params.onBeforeFinalizeForTest();
    }

    // Final atomic verification & transition (`ENQUEUEING -> ENQUEUED`) under Event FOR UPDATE
    const finalization = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{
          status: EventStatus;
          preLaunchBroadcastStatus: PreLaunchBroadcastStatus;
          preLaunchBroadcastLeaseUntil: Date | null;
        }>
      >`
        SELECT
          status,
          "preLaunchBroadcastStatus",
          "preLaunchBroadcastLeaseUntil"
        FROM "Event"
        WHERE id = ${params.event.id}
        FOR UPDATE
      `;

      const ev = locked[0];
      if (
        !ev ||
        ev.preLaunchBroadcastStatus !== PreLaunchBroadcastStatus.ENQUEUEING ||
        !ev.preLaunchBroadcastLeaseUntil ||
        ev.preLaunchBroadcastLeaseUntil.getTime() !== activeLeaseUntil.getTime()
      ) {
        throw new ConflictError(
          'Broadcast enqueueing lease was lost before finalization.',
          'PRE_LAUNCH_BROADCAST_LEASE_LOST'
        );
      }

      if (ev.status !== EventStatus.PUBLISHED) {
        throw new ConflictError(
          'Broadcast enqueueing cannot finalize because the event is no longer published.',
          'EVENT_NOT_PUBLISHED'
        );
      }

      // Verify every remaining ACTIVE recipient registered at or before initiatedAt
      // is accounted for in EmailOutbox before transitioning to ENQUEUED.
      const missingRows = await tx.$queryRaw<Array<{ missing: number }>>`
        SELECT COUNT(*)::int AS missing
        FROM "PreLaunchWaitlistEntry" e
        WHERE e."eventId" = ${params.event.id}
          AND e.status = 'ACTIVE'::"PreLaunchWaitlistEntryStatus"
          AND e."createdAt" <= ${params.initiatedAt}
          AND NOT EXISTS (
            SELECT 1
            FROM "EmailOutbox" o
            WHERE o."eventId" = ${params.event.id}
              AND o.type = 'PRE_LAUNCH_TICKETS_LIVE'::"EmailOutboxType"
              AND o."preLaunchEntryId" = e.id
          )
      `;
      const missingCount = missingRows[0]?.missing ?? 0;
      if (missingCount > 0) {
        throw new Error(
          `Broadcast enqueue incomplete: ${missingCount} active registration(s) still missing EmailOutbox records.`
        );
      }

      const totalOutboxRecords = await tx.emailOutbox.count({
        where: {
          eventId: params.event.id,
          type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
        },
      });

      const enqueuedAt = new Date();
      await tx.event.update({
        where: { id: params.event.id },
        data: {
          preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUED,
          preLaunchBroadcastEnqueuedAt: enqueuedAt,
          preLaunchBroadcastLeaseUntil: null,
          preLaunchBroadcastRecipientCount: Math.max(totalIntendedCount, totalOutboxRecords),
          preLaunchBroadcastError: null,
        },
      });

      return { totalOutboxRecords, enqueuedAt };
    });

    return {
      newlyEnqueuedCount,
      totalIntendedCount,
      alreadyExistedCount: Math.max(0, totalIntendedCount - newlyEnqueuedCount),
      totalOutboxRecords: finalization.totalOutboxRecords,
      batchesProcessed: batchIndex,
      enqueuedAt: finalization.enqueuedAt,
    };
  } catch (err) {
    const isLeaseLost =
      err instanceof ConflictError && err.code === 'PRE_LAUNCH_BROADCAST_LEASE_LOST';

    if (!isLeaseLost) {
      const safeError = sanitizeEmailLogMessage(
        err instanceof Error ? err.message : String(err ?? 'Unknown enqueue error')
      );

      // Guard failure transition by exact lease ownership so a stalled worker cannot
      // overwrite a newer recovery claim or an already-completed ENQUEUED broadcast.
      await prisma.event
        .updateMany({
          where: {
            id: params.event.id,
            preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUEING,
            preLaunchBroadcastLeaseUntil: activeLeaseUntil,
          },
          data: {
            preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUE_FAILED,
            preLaunchBroadcastLeaseUntil: null,
            preLaunchBroadcastError: safeError,
          },
        })
        .catch(() => {});
    }

    throw err;
  }
}

/**
 * Initiates the explicit one-time "Tickets Now Available" broadcast for a PUBLISHED event.
 *
 * Strictly separates three lifecycle phases:
 * 1. Initiation (`NOT_STARTED -> ENQUEUEING` with `preLaunchNotifiedAt`, `preLaunchNotifiedByUserId`,
 *    and a bounded `preLaunchBroadcastLeaseUntil`), committed atomically under `Event FOR UPDATE`.
 *    Once initiated, a second broadcast can NEVER be started through an accidental retry
 *    (returns 409 `PRE_LAUNCH_BROADCAST_ALREADY_INITIATED`).
 * 2. Scalable resumable enqueueing (`ENQUEUEING -> ENQUEUED` across bounded cursor batches,
 *    or `ENQUEUE_FAILED` on error — leaving the event safely PUBLISHED and recoverable).
 * 3. Individual email delivery (handled asynchronously by `EmailOutbox` with exponential-backoff
 *    retries and live status visibility).
 */
export async function triggerPreLaunchBroadcast(params: {
  eventId: string;
  actorUserId: string;
  leaseMs?: number;
  batchSize?: number;
  enqueueHookForTest?: (tx: Prisma.TransactionClient) => Promise<void>;
  onBatchBeforeInsertForTest?: (info: {
    batchIndex: number;
    entries: Array<{ id: string; fullName: string; email: string }>;
  }) => Promise<void>;
  onBeforeFinalizeForTest?: () => Promise<void>;
}) {
  const leaseMs = Math.max(1_000, params.leaseMs ?? PRE_LAUNCH_BROADCAST_LEASE_MS);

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
    const leaseUntil = new Date(initiatedAt.getTime() + leaseMs);
    await tx.event.update({
      where: { id: ev.id },
      data: {
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUEING,
        preLaunchNotifiedAt: initiatedAt,
        preLaunchNotifiedByUserId: params.actorUserId,
        preLaunchBroadcastLeaseUntil: leaseUntil,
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
      leaseUntil,
      activeCount,
      organizerName: organizer?.organizer?.displayName || organizer?.name || 'Outside.vip',
    };
  });

  // Phase 2: Scalable batched EmailOutbox enqueueing (distinct from initiation & delivery)
  const enqueueResult = await executeBatchedPreLaunchBroadcastEnqueue({
    event: initiation.event,
    organizerName: initiation.organizerName,
    initiatedAt: initiation.initiatedAt,
    initialLeaseUntil: initiation.leaseUntil,
    leaseMs,
    batchSize: params.batchSize,
    enqueueHookForTest: params.enqueueHookForTest,
    onBatchBeforeInsertForTest: params.onBatchBeforeInsertForTest,
    onBeforeFinalizeForTest: params.onBeforeFinalizeForTest,
  });

  // Trigger asynchronous EmailOutbox dispatch without marking emails as sent here
  triggerEmailOutboxDispatch();

  return {
    broadcast: {
      status: PreLaunchBroadcastStatus.ENQUEUED,
      initiatedAt: initiation.initiatedAt,
      enqueuedAt: enqueueResult.enqueuedAt,
      recipientCount: enqueueResult.totalOutboxRecords,
      enqueuedCount: enqueueResult.newlyEnqueuedCount,
      batchesProcessed: enqueueResult.batchesProcessed,
    },
  };
}

/**
 * Explicit, idempotent recovery path for a broadcast in `ENQUEUE_FAILED` state OR an
 * abandoned `ENQUEUEING` state whose lease has expired (`preLaunchBroadcastLeaseUntil <= NOW()`).
 *
 * - Serializes recovery under `Event FOR UPDATE` so concurrent recovery calls can never
 *   claim the same work (the loser receives 409 `PRE_LAUNCH_BROADCAST_NOT_RECOVERABLE`).
 * - Preserves the original `preLaunchNotifiedAt` / `preLaunchNotifiedByUserId` initiation record
 *   so recovery completes the SAME single broadcast rather than initiating a second one.
 * - Uses bounded batched `createMany({ skipDuplicates: true })` against deterministic
 *   `EmailOutbox.dedupeKey` / `idempotencyKey`, inserting ONLY missing records without duplicates.
 */
export async function recoverPreLaunchBroadcast(params: {
  eventId: string;
  actorUserId: string;
  leaseMs?: number;
  batchSize?: number;
  enqueueHookForTest?: (tx: Prisma.TransactionClient) => Promise<void>;
  onBatchBeforeInsertForTest?: (info: {
    batchIndex: number;
    entries: Array<{ id: string; fullName: string; email: string }>;
  }) => Promise<void>;
  onBeforeFinalizeForTest?: () => Promise<void>;
}) {
  const leaseMs = Math.max(1_000, params.leaseMs ?? PRE_LAUNCH_BROADCAST_LEASE_MS);

  // Phase 1: Atomic recovery claim under Event FOR UPDATE
  // (`ENQUEUE_FAILED -> ENQUEUEING` OR expired `ENQUEUEING -> ENQUEUEING` with new lease)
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
        preLaunchBroadcastLeaseUntil: Date | null;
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
        "preLaunchNotifiedByUserId",
        "preLaunchBroadcastLeaseUntil"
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

    const now = new Date();
    const isExpiredEnqueueing =
      ev.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUEING &&
      (!ev.preLaunchBroadcastLeaseUntil ||
        ev.preLaunchBroadcastLeaseUntil.getTime() <= now.getTime());

    const canRecover =
      ev.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUE_FAILED ||
      isExpiredEnqueueing;

    if (!canRecover) {
      throw new ConflictError(
        ev.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUED
          ? 'Broadcast enqueueing has already completed. Individual email retries are handled automatically by the email outbox.'
          : ev.preLaunchBroadcastStatus === PreLaunchBroadcastStatus.ENQUEUEING
          ? 'Broadcast enqueueing is already in progress.'
          : 'No failed broadcast enqueue exists to recover for this event.',
        'PRE_LAUNCH_BROADCAST_NOT_RECOVERABLE'
      );
    }

    const leaseUntil = new Date(
      Math.max(
        now.getTime() + leaseMs,
        (ev.preLaunchBroadcastLeaseUntil?.getTime() ?? 0) + 1
      )
    );

    await tx.event.update({
      where: { id: ev.id },
      data: {
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUEING,
        preLaunchBroadcastLeaseUntil: leaseUntil,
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
      initiatedAt: ev.preLaunchNotifiedAt ?? now,
      leaseUntil,
      reclaimedStaleLease: isExpiredEnqueueing,
      organizerName: organizer?.organizer?.displayName || organizer?.name || 'Outside.vip',
    };
  });

  // Phase 2: Idempotently enqueue any missing EmailOutbox records in bounded batches
  const recoveryResult = await executeBatchedPreLaunchBroadcastEnqueue({
    event: claim.event,
    organizerName: claim.organizerName,
    initiatedAt: claim.initiatedAt,
    initialLeaseUntil: claim.leaseUntil,
    leaseMs,
    batchSize: params.batchSize,
    enqueueHookForTest: params.enqueueHookForTest,
    onBatchBeforeInsertForTest: params.onBatchBeforeInsertForTest,
    onBeforeFinalizeForTest: params.onBeforeFinalizeForTest,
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
      batchesProcessed: recoveryResult.batchesProcessed,
      reclaimedStaleLease: claim.reclaimedStaleLease,
    },
  };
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
 * Called when an event is unpublished back to DRAFT (`PRE_LAUNCH -> DRAFT` or `PUBLISHED -> DRAFT`)
 * or reverted from `PUBLISHED -> PRE_LAUNCH`:
 * - PRESERVES all pre-launch waitlist registrations intact.
 * - Cancels any PENDING launch notification emails (leaving previously SENT emails recorded as SENT).
 */
export async function cancelPendingPreLaunchBroadcastOnUnpublish(
  tx: Prisma.TransactionClient,
  eventIds: string[],
  options?: {
    code?: string;
    message?: string;
  }
): Promise<number> {
  return cancelPendingPreLaunchEmailsForEventIds(tx, eventIds, {
    types: [EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE],
    code: options?.code ?? 'EVENT_UNPUBLISHED',
    message:
      options?.message ??
      'Cancelled pending launch notification because the event was unpublished to draft.',
  });
}
