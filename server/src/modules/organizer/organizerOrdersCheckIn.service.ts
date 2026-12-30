import { EventStatus, OrderStatus, Role, TicketStatus } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { ForbiddenError } from '../../utils/errors.js';
import { resolveEventAuthorization } from '../eventTeam/eventTeam.permissions.js';
import {
  executeAtomicTicketCheckIn,
  validateTicketValidityWindow,
} from '../scanner/ticketCheckIn.service.js';

export interface OrganizerManualCheckInActor {
  userId: string;
  role: Role;
  email: string;
}

export interface OrganizerManualCheckInTicketDto {
  id: string;
  ticketCode: string;
  orderId: string;
  orderNumber: string;
  tierName: string;
  status: TicketStatus;
  checkedInAt: string | null;
}

export interface OrganizerManualCheckInOrderSummaryDto {
  total: number;
  issued: number;
  checkedIn: number;
  cancelled: number;
  refundPending: number;
  refunded: number;
}

export type OrganizerManualCheckInServiceResult =
  | {
      ok: true;
      httpStatus: 200;
      data: {
        result: 'SUCCESS';
        message: string;
        ticket: OrganizerManualCheckInTicketDto;
        ticketsSummary: OrganizerManualCheckInOrderSummaryDto;
      };
    }
  | {
      ok: false;
      httpStatus: 400 | 403 | 404 | 409;
      code: string;
      message: string;
      ticket?: Partial<OrganizerManualCheckInTicketDto>;
    };

async function computeOrderTicketSummary(
  orderId: string
): Promise<OrganizerManualCheckInOrderSummaryDto> {
  const rows = await prisma.ticket.groupBy({
    by: ['status'],
    where: { orderId },
    _count: { _all: true },
  });

  const summary: OrganizerManualCheckInOrderSummaryDto = {
    total: 0,
    issued: 0,
    checkedIn: 0,
    cancelled: 0,
    refundPending: 0,
    refunded: 0,
  };

  for (const row of rows) {
    const count = row._count._all;
    summary.total += count;
    if (row.status === TicketStatus.ISSUED) summary.issued += count;
    else if (row.status === TicketStatus.CHECKED_IN) summary.checkedIn += count;
    else if (row.status === TicketStatus.CANCELLED) summary.cancelled += count;
    else if (row.status === TicketStatus.REFUND_PENDING) summary.refundPending += count;
    else if (row.status === TicketStatus.REFUNDED) summary.refunded += count;
  }

  return summary;
}

/**
 * Organizer Dashboard manual ticket check-in for an individual ticket in an order.
 *
 * Security & synchronization guarantees:
 * - Authorized for the event owner, delegated Event Team ADMIN with `canViewOrders`,
 *   or Platform ADMIN. Does NOT require Platform ADMIN and does NOT alter Door Scanner STAFF permissions.
 * - Looks up strictly by `(ticketId, orderId)` — never requires or exposes secret `ticketToken`
 *   or unnecessary attendee PII in responses.
 * - Executes the exact same shared atomic PostgreSQL lock/update/CheckInLog transaction
 *   (`ticketCheckIn.service.ts`) used by Door Scanner so both surfaces stay 100% synchronized.
 */
export async function manualCheckInOrganizerOrderTicket(params: {
  orderId: string;
  ticketId: string;
  actor: OrganizerManualCheckInActor;
}): Promise<OrganizerManualCheckInServiceResult> {
  const { orderId, ticketId, actor } = params;

  const ticket = await prisma.ticket.findFirst({
    where: {
      id: ticketId,
      orderId,
    },
    select: {
      id: true,
      ticketToken: true,
      orderId: true,
      eventId: true,
      status: true,
      checkedInAt: true,
      event: {
        select: {
          id: true,
          organizerId: true,
          status: true,
          timezone: true,
        },
      },
      ticketTier: {
        select: {
          name: true,
          validityStartAt: true,
          validityEndAt: true,
        },
      },
      order: {
        select: {
          orderNumber: true,
          status: true,
        },
      },
    },
  });

  if (!ticket) {
    return {
      ok: false,
      httpStatus: 404,
      code: 'TICKET_NOT_FOUND',
      message: 'Ticket not found for this order.',
    };
  }

  // Authorize caller strictly for this event:
  // Event owner, Platform ADMIN, or delegated Event Team ADMIN with `canViewOrders`.
  // Door STAFF and HOST users are NOT permitted on Organizer Orders endpoints (STAFF uses Door Scanner).
  const isPlatformAdmin = actor.role === Role.ADMIN;
  const isEventOwner = ticket.event.organizerId === actor.userId;

  if (!isPlatformAdmin && !isEventOwner) {
    try {
      await resolveEventAuthorization(ticket.eventId, actor, 'canViewOrders');
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return {
          ok: false,
          httpStatus: 403,
          code: 'FORBIDDEN',
          message: 'You do not have permission to check in tickets for this event.',
        };
      }
      throw err;
    }
  }

  // Only published events are eligible for live ticket admission (cancelled returns EVENT_CANCELLED below)
  if (
    ticket.event.status !== EventStatus.PUBLISHED &&
    ticket.event.status !== EventStatus.CANCELLED
  ) {
    return {
      ok: false,
      httpStatus: 400,
      code: 'EVENT_NOT_PUBLISHED',
      message: 'Tickets can only be checked in for published events.',
    };
  }

  // Enforce the exact same tier validity-window checks as Door Scanner
  if (
    ticket.event.status !== EventStatus.CANCELLED &&
    ticket.order.status === OrderStatus.COMPLETED &&
    ticket.status === TicketStatus.ISSUED
  ) {
    const validityCheck = validateTicketValidityWindow({
      validityStartAt: ticket.ticketTier.validityStartAt,
      validityEndAt: ticket.ticketTier.validityEndAt,
      eventTimezone: ticket.event.timezone,
    });

    if (!validityCheck.valid) {
      await prisma.checkInLog.create({
        data: {
          ticketId: ticket.id,
          eventId: ticket.eventId,
          scannedToken: ticket.ticketToken,
          scannedByUserId: actor.userId,
          result: validityCheck.code,
          notes: `manual_organizer_orders_check_in: ${validityCheck.logNotes}`,
        },
      });
      return {
        ok: false,
        httpStatus: 400,
        code: validityCheck.code,
        message: validityCheck.message,
      };
    }
  }

  const outcome = await executeAtomicTicketCheckIn({
    ticketId: ticket.id,
    orderId: ticket.orderId,
    eventId: ticket.eventId,
    ticketToken: ticket.ticketToken,
    scannerUserId: actor.userId,
    enforceActiveStaff: false,
    successLogNotes: 'manual_organizer_orders_check_in',
    fallbackEventStatus: ticket.event.status,
    fallbackOrderStatus: ticket.order.status,
    fallbackTicketStatus: ticket.status,
    fallbackCheckedInAt: ticket.checkedInAt,
  });

  if (outcome.kind === 'EVENT_CANCELLED') {
    return {
      ok: false,
      httpStatus: 400,
      code: 'EVENT_CANCELLED',
      message: 'This event has been cancelled. Tickets are no longer valid for entry.',
    };
  }

  if (outcome.kind === 'REFUND_PENDING_TICKET') {
    return {
      ok: false,
      httpStatus: 400,
      code: 'REFUND_PENDING_TICKET',
      message: 'This ticket has a refund pending and is not valid for entry.',
    };
  }

  if (outcome.kind === 'REFUNDED_TICKET') {
    return {
      ok: false,
      httpStatus: 400,
      code: 'REFUNDED_TICKET',
      message: 'This ticket has been refunded and is not valid for entry.',
    };
  }

  if (outcome.kind === 'CANCELLED_TICKET') {
    return {
      ok: false,
      httpStatus: 400,
      code: 'CANCELLED_TICKET',
      message: 'This ticket has been cancelled or refunded and is not valid for entry.',
    };
  }

  if (outcome.kind === 'UNPAID_ORDER') {
    return {
      ok: false,
      httpStatus: 400,
      code: 'UNPAID_ORDER',
      message: 'Order is not completed or paid. Admission denied.',
    };
  }

  if (outcome.kind === 'ALREADY_CHECKED_IN') {
    return {
      ok: false,
      httpStatus: 409,
      code: 'ALREADY_CHECKED_IN',
      message: 'This ticket has already been used and cannot be re-admitted.',
      ticket: {
        id: ticket.id,
        ticketCode: ticket.id.slice(0, 8).toUpperCase(),
        orderId: ticket.orderId,
        orderNumber: ticket.order.orderNumber,
        tierName: ticket.ticketTier.name,
        status: TicketStatus.CHECKED_IN,
        checkedInAt: outcome.checkedInAt ? outcome.checkedInAt.toISOString() : null,
      },
    };
  }

  const ticketsSummary = await computeOrderTicketSummary(ticket.orderId);

  return {
    ok: true,
    httpStatus: 200,
    data: {
      result: 'SUCCESS',
      message: 'Ticket checked in successfully.',
      ticket: {
        id: ticket.id,
        ticketCode: ticket.id.slice(0, 8).toUpperCase(),
        orderId: ticket.orderId,
        orderNumber: ticket.order.orderNumber,
        tierName: ticket.ticketTier.name,
        status: TicketStatus.CHECKED_IN,
        checkedInAt: outcome.checkInTime.toISOString(),
      },
      ticketsSummary,
    },
  };
}
