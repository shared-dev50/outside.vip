import { prisma } from '../../db/prisma.js';
import { ForbiddenError } from '../../utils/errors.js';

export type TicketValidityWindowCheckResult =
  | { valid: true }
  | {
      valid: false;
      code: 'TICKET_NOT_YET_VALID' | 'TICKET_EXPIRED';
      message: string;
      logNotes: string;
    };

function formatDateInEventTimezone(date: Date, timezone?: string | null): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC',
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Validates whether a ticket is within its tier's configured admission validity window.
 * Shared by Door Scanner (`checkInTicket`) and Platform Admin manual check-in.
 */
export function validateTicketValidityWindow(params: {
  validityStartAt: Date | null;
  validityEndAt: Date | null;
  eventTimezone?: string | null;
  now?: Date;
}): TicketValidityWindowCheckResult {
  const now = params.now ?? new Date();

  if (params.validityStartAt && now < params.validityStartAt) {
    const formattedStart = formatDateInEventTimezone(
      params.validityStartAt,
      params.eventTimezone
    );
    return {
      valid: false,
      code: 'TICKET_NOT_YET_VALID',
      message: `Ticket is not yet valid for entry. Admission begins on ${formattedStart}.`,
      logNotes: `Ticket scanned before validity window begins (${params.validityStartAt.toISOString()})`,
    };
  }

  if (params.validityEndAt && now > params.validityEndAt) {
    const formattedEnd = formatDateInEventTimezone(params.validityEndAt, params.eventTimezone);
    return {
      valid: false,
      code: 'TICKET_EXPIRED',
      message: `Ticket validity expired on ${formattedEnd}. Entry is no longer permitted.`,
      logNotes: `Ticket scanned after validity window expired (${params.validityEndAt.toISOString()})`,
    };
  }

  return { valid: true };
}

export type AtomicCheckInOutcome =
  | { kind: 'SUCCESS'; checkInTime: Date }
  | { kind: 'RECOVERED_IDEMPOTENCY_SUCCESS'; checkInTime: Date }
  | { kind: 'EVENT_CANCELLED' }
  | { kind: 'REFUND_PENDING_TICKET' }
  | { kind: 'REFUNDED_TICKET' }
  | { kind: 'CANCELLED_TICKET' }
  | { kind: 'UNPAID_ORDER' }
  | { kind: 'ALREADY_CHECKED_IN'; checkedInAt: Date | null };

export interface ExecuteAtomicTicketCheckInParams {
  ticketId: string;
  orderId: string;
  eventId: string;
  ticketToken: string;
  scannerUserId: string;
  enforceActiveStaff: boolean;
  idempotencyKey?: string | null;
  successLogNotes?: string | null;
  fallbackEventStatus: string;
  fallbackOrderStatus: string;
  fallbackTicketStatus: string;
  fallbackCheckedInAt: Date | null;
}

/**
 * Shared serialized atomic check-in protecting against concurrent refunds and duplicate scans.
 * Canonical lock order matches refund orchestration:
 *   Order + Event (FOR SHARE) -> EventStaff (FOR SHARE, if staff) -> Ticket (FOR UPDATE).
 *
 * Used identically by both Door Scanner (`POST /api/scanner/check-in`, `POST /api/organizer/check-in`)
 * and Platform Admin manual check-in (`POST /api/admin/orders/:orderId/tickets/:ticketId/check-in`).
 */
export async function executeAtomicTicketCheckIn(
  params: ExecuteAtomicTicketCheckInParams
): Promise<AtomicCheckInOutcome> {
  const {
    ticketId,
    orderId,
    eventId,
    ticketToken,
    scannerUserId,
    enforceActiveStaff,
    idempotencyKey,
    successLogNotes,
    fallbackEventStatus,
    fallbackOrderStatus,
    fallbackTicketStatus,
    fallbackCheckedInAt,
  } = params;

  return prisma.$transaction(async (tx) => {
    const orderRows = await tx.$queryRaw<
      Array<{ status: string; eventStatus?: string }>
    >`
      SELECT o.status, e.status AS "eventStatus"
      FROM "Order" o
      JOIN "Event" e ON e.id = o."eventId"
      WHERE o.id = ${orderId}
      FOR SHARE
    `;

    if (enforceActiveStaff) {
      const staffRows = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status FROM "EventStaff"
        WHERE "eventId" = ${eventId} AND "userId" = ${scannerUserId}
        FOR SHARE
      `;

      if (!staffRows || staffRows.length === 0 || staffRows[0].status !== 'ACTIVE') {
        throw new ForbiddenError(
          'Your staff scanning access for this event has been revoked or is inactive.'
        );
      }
    }

    const lockedTickets = await tx.$queryRaw<
      Array<{
        id: string;
        status: string;
        checkedInAt: Date | null;
        checkedInByUserId: string | null;
      }>
    >`
      SELECT id, status, "checkedInAt", "checkedInByUserId"
      FROM "Ticket"
      WHERE id = ${ticketId}
      FOR UPDATE
    `;

    const lockedTicket = lockedTickets[0];
    const currentEventStatus = orderRows[0]?.eventStatus ?? fallbackEventStatus;
    const currentOrderStatus = orderRows[0]?.status ?? fallbackOrderStatus;
    const currentTicketStatus = lockedTicket?.status ?? fallbackTicketStatus;

    if (currentEventStatus === 'CANCELLED') {
      await tx.checkInLog.create({
        data: {
          ticketId,
          eventId,
          scannedToken: ticketToken,
          scannedByUserId: scannerUserId,
          result: 'EVENT_CANCELLED',
          notes: 'Event transitioned to CANCELLED before check-in committed.',
        },
      });
      return { kind: 'EVENT_CANCELLED' };
    }

    if (currentTicketStatus === 'REFUND_PENDING') {
      await tx.checkInLog.create({
        data: {
          ticketId,
          eventId,
          scannedToken: ticketToken,
          scannedByUserId: scannerUserId,
          result: 'REFUND_PENDING_TICKET',
          notes: 'Ticket transitioned to REFUND_PENDING before check-in committed.',
        },
      });
      return { kind: 'REFUND_PENDING_TICKET' };
    }

    if (currentTicketStatus === 'REFUNDED') {
      await tx.checkInLog.create({
        data: {
          ticketId,
          eventId,
          scannedToken: ticketToken,
          scannedByUserId: scannerUserId,
          result: 'REFUNDED_TICKET',
          notes: 'Ticket transitioned to REFUNDED before check-in committed.',
        },
      });
      return { kind: 'REFUNDED_TICKET' };
    }

    if (
      currentTicketStatus === 'CANCELLED' ||
      currentOrderStatus === 'CANCELLED' ||
      currentOrderStatus === 'REFUNDED'
    ) {
      await tx.checkInLog.create({
        data: {
          ticketId,
          eventId,
          scannedToken: ticketToken,
          scannedByUserId: scannerUserId,
          result: 'CANCELLED_TICKET',
          notes: 'Ticket or parent order was cancelled/refunded before check-in committed.',
        },
      });
      return { kind: 'CANCELLED_TICKET' };
    }

    if (currentOrderStatus !== 'COMPLETED') {
      return { kind: 'UNPAID_ORDER' };
    }

    if (currentTicketStatus === 'CHECKED_IN') {
      if (idempotencyKey && lockedTicket?.checkedInByUserId === scannerUserId) {
        const matchingSuccessLog = await tx.checkInLog.findFirst({
          where: {
            ticketId,
            scannedByUserId: scannerUserId,
            result: 'SUCCESS',
            notes: `idem:${idempotencyKey}`,
          },
          orderBy: { createdAt: 'desc' },
        });
        if (matchingSuccessLog) {
          return {
            kind: 'RECOVERED_IDEMPOTENCY_SUCCESS',
            checkInTime: lockedTicket.checkedInAt || matchingSuccessLog.createdAt,
          };
        }
      }

      await tx.checkInLog.create({
        data: {
          ticketId,
          eventId,
          scannedToken: ticketToken,
          scannedByUserId: scannerUserId,
          result: 'ALREADY_CHECKED_IN',
          notes: 'Attempted concurrent re-entry. Ticket was already checked in.',
        },
      });
      return {
        kind: 'ALREADY_CHECKED_IN',
        checkedInAt: lockedTicket?.checkedInAt ?? fallbackCheckedInAt,
      };
    }

    if (currentTicketStatus !== 'ISSUED') {
      return { kind: 'CANCELLED_TICKET' };
    }

    const nowCheckIn = new Date();
    await tx.ticket.update({
      where: { id: ticketId },
      data: {
        status: 'CHECKED_IN',
        checkedInAt: nowCheckIn,
        checkedInByUserId: scannerUserId,
      },
    });

    const resolvedNotes = idempotencyKey
      ? `idem:${idempotencyKey}`
      : successLogNotes || undefined;

    await tx.checkInLog.create({
      data: {
        ticketId,
        eventId,
        scannedToken: ticketToken,
        scannedByUserId: scannerUserId,
        result: 'SUCCESS',
        notes: resolvedNotes,
      },
    });

    return { kind: 'SUCCESS', checkInTime: nowCheckIn };
  });
}
