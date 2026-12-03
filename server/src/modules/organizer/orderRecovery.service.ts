import crypto from 'crypto';
import {
  EmailOutboxStatus,
  EventStatus,
  OrderStatus,
  Prisma,
  Role,
  TicketStatus,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { normalizeEmail } from '../../config/env.js';
import { recordAdminAuditLog } from '../../lib/auditLogger.js';
import {
  maskEmailForLog,
  ORDER_CONFIRMATION_TEMPLATE_VERSION,
  OrderConfirmationContentSnapshot,
  OrderConfirmationSnapshotItem,
  resolveEmailFrom,
  sanitizeEmailLogMessage,
  normalizeClientOrigin,
} from '../../lib/email.service.js';
import { getRedisClient } from '../../lib/redis.js';
import {
  enforceRedisSlidingWindowLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  TooManyRequestsError,
  UnauthorizedError,
} from '../../utils/errors.js';
import { resolveEventAuthorization } from '../eventTeam/eventTeam.permissions.js';
import {
  dispatchEmailOutboxItemById,
  enqueueOrderConfirmationRecoveryEmail,
} from '../notifications/emailOutbox.service.js';
import { isTicketAdmissionEligible } from '../orders/ticketPdf.service.js';

export const TICKET_RESEND_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const TICKET_RESEND_USER_MAX = 20;
export const TICKET_RESEND_IP_MAX = 40;
export const TICKET_RESEND_ORDER_MAX = 5;
export const TICKET_RESEND_COOLDOWN_MS = 30_000;

const TICKET_RESEND_USER_PREFIX = 'ticket_resend_user:';
const TICKET_RESEND_IP_PREFIX = 'ticket_resend_ip:';
const TICKET_RESEND_ORDER_PREFIX = 'ticket_resend_order:';
const TICKET_RESEND_COOLDOWN_PREFIX = 'ticket_resend_cooldown:';

export interface OrderRecoveryActor {
  userId: string;
  role: Role;
  email?: string;
}

export interface SerializedRecoveryTicket {
  id: string;
  ticketCode: string;
  ticketTierId: string;
  tierName: string;
  status: TicketStatus;
  attendeeName: string;
  attendeeEmail: string;
  checkedInAt: string | null;
  refundedAt: string | null;
  cancelledAt: string | null;
  admissionEligible: boolean;
  resendEligible: boolean;
  resendIneligibleReason: string | null;
  qrToken: string | null;
}

export interface OrganizerOrderTicketsResponse {
  order: {
    id: string;
    orderNumber: string;
    status: OrderStatus;
    isComplimentary: boolean;
    issuedByUserId: string | null;
    complimentaryNote: string | null;
    customerName: string;
    customerEmail: string;
    currency: string;
    eventId: string;
    eventTitle: string;
    eventStatus: EventStatus;
  };
  canManageRecovery: boolean;
  eligibleTicketsCount: number;
  tickets: SerializedRecoveryTicket[];
}

export interface ResendTicketsResult {
  replayed: boolean;
  scope: 'ORDER' | 'TICKET';
  orderId: string;
  orderNumber: string;
  recipientEmail: string;
  resentTicketCount: number;
  ticketIds: string[];
  outboxId: string;
  status: 'SENT';
  providerMessageId: string | null;
  sentAt: string | null;
}

export async function resetTicketRecoveryRateLimits(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('resetTicketRecoveryRateLimits is not permitted in production');
  }
  const redis = getRedisClient();
  await Promise.all([
    resetSlidingWindowRateLimitsByPrefixForTests(TICKET_RESEND_USER_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(TICKET_RESEND_IP_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(TICKET_RESEND_ORDER_PREFIX),
    redis.delByPrefixForTests ? redis.delByPrefixForTests(TICKET_RESEND_COOLDOWN_PREFIX) : Promise.resolve(),
  ]);
}

function getTicketIneligibleReason(
  orderStatus: OrderStatus,
  eventStatus: EventStatus,
  ticketStatus: TicketStatus
): string | null {
  if (eventStatus === EventStatus.CANCELLED) {
    return 'Event has been cancelled.';
  }
  if (orderStatus !== OrderStatus.COMPLETED) {
    return `Order must be completed before resending tickets (status: ${orderStatus.toLowerCase()}).`;
  }
  switch (ticketStatus) {
    case TicketStatus.REFUNDED:
      return 'Ticket has been refunded.';
    case TicketStatus.REFUND_PENDING:
      return 'Ticket has a refund in progress.';
    case TicketStatus.CANCELLED:
      return 'Ticket has been cancelled.';
    case TicketStatus.ISSUED:
    case TicketStatus.CHECKED_IN:
      return null;
    default:
      return 'Ticket is not eligible for recovery resend.';
  }
}

async function authorizeAndLoadOrderForRecovery(orderId: string, actor: OrderRecoveryActor) {
  if (!actor?.userId) {
    throw new UnauthorizedError('Authentication required to access order tickets.');
  }

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderNumber: true,
      status: true,
      isComplimentary: true,
      issuedByUserId: true,
      complimentaryNote: true,
      customerName: true,
      customerEmail: true,
      totalInCents: true,
      currency: true,
      orderAccessToken: true,
      createdAt: true,
      eventId: true,
      event: {
        select: {
          id: true,
          title: true,
          status: true,
          organizerId: true,
          startAt: true,
          endAt: true,
          timezone: true,
          venueName: true,
          venueAddress: true,
          city: true,
          country: true,
          organizer: {
            select: {
              name: true,
              organizer: {
                select: { displayName: true },
              },
            },
          },
        },
      },
      items: {
        select: {
          id: true,
          ticketTierId: true,
          quantity: true,
          unitPriceInCents: true,
          subtotalInCents: true,
          ticketTier: {
            select: {
              id: true,
              name: true,
              priceInCents: true,
              currency: true,
              validityStartAt: true,
              validityEndAt: true,
            },
          },
        },
      },
      tickets: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          ticketToken: true,
          orderId: true,
          ticketTierId: true,
          attendeeName: true,
          attendeeEmail: true,
          status: true,
          checkedInAt: true,
          refundedAt: true,
          cancelledAt: true,
          ticketTier: {
            select: {
              id: true,
              name: true,
              priceInCents: true,
              currency: true,
              validityStartAt: true,
              validityEndAt: true,
            },
          },
        },
      },
    },
  });

  if (!order) {
    throw new NotFoundError('Order not found.');
  }

  const isAdmin = actor.role === Role.ADMIN;
  const isEventOwner = order.event.organizerId === actor.userId;

  if (!isAdmin && !isEventOwner) {
    try {
      await resolveEventAuthorization(order.eventId, actor, 'canViewOrders');
    } catch (err) {
      if (err instanceof ForbiddenError) {
        throw new ForbiddenError('You do not have permission to manage tickets for this order.');
      }
      throw err;
    }
  }

  return order;
}

export async function getOrganizerOrderTickets(
  orderId: string,
  actor: OrderRecoveryActor
): Promise<OrganizerOrderTicketsResponse> {
  const order = await authorizeAndLoadOrderForRecovery(orderId, actor);

  const tickets: SerializedRecoveryTicket[] = order.tickets.map((t) => {
    const admissionEligible =
      order.status === OrderStatus.COMPLETED &&
      order.event.status !== EventStatus.CANCELLED &&
      isTicketAdmissionEligible(t.status);
    const ineligibleReason = getTicketIneligibleReason(
      order.status,
      order.event.status,
      t.status
    );
    const resendEligible = admissionEligible && Boolean(order.orderAccessToken);

    return {
      id: t.id,
      ticketCode: t.id.slice(0, 8).toUpperCase(),
      ticketTierId: t.ticketTierId,
      tierName: t.ticketTier?.name ?? 'Ticket Pass',
      status: t.status,
      attendeeName: t.attendeeName || order.customerName,
      attendeeEmail: order.customerEmail,
      checkedInAt: t.checkedInAt ? t.checkedInAt.toISOString() : null,
      refundedAt: t.refundedAt ? t.refundedAt.toISOString() : null,
      cancelledAt: t.cancelledAt ? t.cancelledAt.toISOString() : null,
      admissionEligible,
      resendEligible,
      resendIneligibleReason:
        ineligibleReason ||
        (!order.orderAccessToken ? 'Order recovery link is unavailable for this legacy order.' : null),
      qrToken: admissionEligible ? t.ticketToken : null,
    };
  });

  return {
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      isComplimentary: Boolean(order.isComplimentary),
      issuedByUserId: order.issuedByUserId ?? null,
      complimentaryNote: order.complimentaryNote ?? null,
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      currency: (order.currency || 'USD').toUpperCase(),
      eventId: order.event.id,
      eventTitle: order.event.title,
      eventStatus: order.event.status,
    },
    canManageRecovery: true,
    eligibleTicketsCount: tickets.filter((t) => t.resendEligible).length,
    tickets,
  };
}

function buildRecoverySnapshotItemsFromTickets(
  tickets: Array<{
    ticketTierId: string;
    ticketTier?: {
      id: string;
      name: string;
      priceInCents: number;
      currency: string;
      validityStartAt: Date | null;
      validityEndAt: Date | null;
    } | null;
  }>,
  orderCurrency: string,
  isComplimentaryOrder = false
): OrderConfirmationSnapshotItem[] {
  const grouped = new Map<string, OrderConfirmationSnapshotItem>();
  for (const ticket of tickets) {
    const tier = ticket.ticketTier;
    const key = tier?.id || ticket.ticketTierId;
    const unitPrice = isComplimentaryOrder ? 0 : tier?.priceInCents ?? 0;
    const existing = grouped.get(key);
    if (existing) {
      existing.quantity += 1;
      existing.subtotalInCents += unitPrice;
    } else {
      grouped.set(key, {
        tierName: tier?.name || 'Ticket Pass',
        quantity: 1,
        unitPriceInCents: unitPrice,
        subtotalInCents: unitPrice,
        currency: (tier?.currency || orderCurrency || 'USD').toUpperCase(),
        validityStartAtIso: tier?.validityStartAt ? tier.validityStartAt.toISOString() : null,
        validityEndAtIso: tier?.validityEndAt ? tier.validityEndAt.toISOString() : null,
      });
    }
  }
  return Array.from(grouped.values());
}

async function executeTicketRecoveryResend(params: {
  orderId: string;
  actor: OrderRecoveryActor;
  scope: 'ORDER' | 'TICKET';
  targetTicketId?: string;
  headerIdempotencyKey?: string;
  ipAddress?: string | null;
  clientOrigin?: string | null;
}): Promise<ResendTicketsResult> {
  const { orderId, actor, scope, targetTicketId, headerIdempotencyKey, ipAddress, clientOrigin } = params;
  const order = await authorizeAndLoadOrderForRecovery(orderId, actor);

  // When targetTicketId is requested, validate strictly that this ticket belongs to this order
  // BEFORE order/state validation so invalid cross-order pairings fail with 404 cleanly.
  let targetTicket: (typeof order.tickets)[number] | undefined;
  if (scope === 'TICKET') {
    targetTicket = order.tickets.find((t) => t.id === targetTicketId);
    if (!targetTicket) {
      throw new NotFoundError(`Ticket '${targetTicketId}' not found on this order.`);
    }
  }

  if (order.event.status === EventStatus.CANCELLED) {
    throw new BadRequestError(
      'Cannot resend tickets for a cancelled event.',
      'EVENT_CANCELLED_NO_ADMISSION_PASSES'
    );
  }

  if (order.status !== OrderStatus.COMPLETED) {
    throw new BadRequestError(
      `Tickets can only be resent for completed orders (current status: ${order.status.toLowerCase()}).`,
      'ORDER_NOT_COMPLETED'
    );
  }

  if (!order.orderAccessToken || !order.customerEmail?.trim()) {
    throw new BadRequestError(
      'This order does not have a valid recipient email or pass access token.',
      'ORDER_NOT_ELIGIBLE_FOR_RESEND'
    );
  }

  const eligibleTickets =
    scope === 'TICKET' && targetTicket
      ? isTicketAdmissionEligible(targetTicket.status)
        ? [targetTicket]
        : []
      : order.tickets.filter((t) => isTicketAdmissionEligible(t.status));

  if (scope === 'TICKET' && targetTicket && eligibleTickets.length === 0) {
    throw new BadRequestError(
      `Ticket '#${targetTicket.id.slice(0, 8).toUpperCase()}' is not eligible for resend (status: ${targetTicket.status}).`,
      'TICKET_NOT_ELIGIBLE_FOR_RESEND'
    );
  }

  if (eligibleTickets.length === 0) {
    throw new BadRequestError(
      'No eligible tickets remain to resend on this order.',
      'NO_ELIGIBLE_TICKETS_FOR_RESEND'
    );
  }

  const recipientEmail = normalizeEmail(order.customerEmail);
  const scopeTag = scope === 'TICKET' ? `ticket_${targetTicket!.id}` : 'order_all';
  const scopePrefix = `ticket_recovery:${scopeTag}:${order.id}`;

  const cleanHeaderKey = headerIdempotencyKey?.trim().slice(0, 128) || undefined;
  if (cleanHeaderKey) {
    const existingByKey = await prisma.emailOutbox.findUnique({
      where: { dedupeKey: `${scopePrefix}:idem_${cleanHeaderKey}` },
      select: {
        id: true,
        status: true,
        providerMessageId: true,
        sentAt: true,
      },
    });
    if (existingByKey) {
      if (existingByKey.status === EmailOutboxStatus.SENT) {
        return {
          replayed: true,
          scope,
          orderId: order.id,
          orderNumber: order.orderNumber,
          recipientEmail,
          resentTicketCount: eligibleTickets.length,
          ticketIds: eligibleTickets.map((t) => t.id),
          outboxId: existingByKey.id,
          status: 'SENT',
          providerMessageId: existingByKey.providerMessageId,
          sentAt: existingByKey.sentAt ? existingByKey.sentAt.toISOString() : null,
        };
      }
      if (
        existingByKey.status === EmailOutboxStatus.PENDING ||
        existingByKey.status === EmailOutboxStatus.PROCESSING
      ) {
        throw new ConflictError(
          'This ticket resend request is already being processed.',
          'TICKET_RESEND_IN_PROGRESS'
        );
      }
      if (existingByKey.status === EmailOutboxStatus.FAILED_PERMANENT) {
        throw new ConflictError(
          'This ticket resend Idempotency-Key belongs to a failed attempt. Retry with a new Idempotency-Key.',
          'TICKET_RESEND_IDEMPOTENCY_FAILED'
        );
      }
    }
  }

  const normalizedIp = ipAddress || 'unknown';
  await Promise.all([
    enforceRedisSlidingWindowLimit({
      key: `${TICKET_RESEND_USER_PREFIX}${hashRateLimitIdentifier(actor.userId)}`,
      maxRequests: TICKET_RESEND_USER_MAX,
      windowMs: TICKET_RESEND_RATE_LIMIT_WINDOW_MS,
      message: 'Too many ticket resend requests. Please wait before trying again.',
      code: 'TICKET_RESEND_RATE_LIMIT',
    }),
    enforceRedisSlidingWindowLimit({
      key: `${TICKET_RESEND_IP_PREFIX}${hashRateLimitIdentifier(normalizedIp)}`,
      maxRequests: TICKET_RESEND_IP_MAX,
      windowMs: TICKET_RESEND_RATE_LIMIT_WINDOW_MS,
      message: 'Too many ticket resend requests from your network. Please wait before trying again.',
      code: 'TICKET_RESEND_RATE_LIMIT',
    }),
    enforceRedisSlidingWindowLimit({
      key: `${TICKET_RESEND_ORDER_PREFIX}${hashRateLimitIdentifier(order.id)}`,
      maxRequests: TICKET_RESEND_ORDER_MAX,
      windowMs: TICKET_RESEND_RATE_LIMIT_WINDOW_MS,
      message: 'Too many ticket resend attempts for this order. Please wait a few minutes before retrying.',
      code: 'TICKET_RESEND_ORDER_RATE_LIMIT',
    }),
  ]);

  // Duplicate-click cooldown per (orderId, scopeTarget):
  // Checked both in DB (fallback when Redis is unavailable) and atomically in Redis.
  const cooldownCutoff = new Date(Date.now() - TICKET_RESEND_COOLDOWN_MS);
  const recentOutbox = await prisma.emailOutbox.findFirst({
    where: {
      orderId: order.id,
      dedupeKey: { startsWith: `${scopePrefix}:` },
      createdAt: { gte: cooldownCutoff },
      status: { in: [EmailOutboxStatus.PROCESSING, EmailOutboxStatus.SENT] },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true },
  });

  if (recentOutbox) {
    throw new TooManyRequestsError(
      'This ticket email was just sent. Please wait 30 seconds before sending again.',
      'TICKET_RESEND_COOLDOWN',
      Math.ceil(TICKET_RESEND_COOLDOWN_MS / 1000)
    );
  }

  const cooldownRedisKey = `${TICKET_RESEND_COOLDOWN_PREFIX}${hashRateLimitIdentifier(scopePrefix)}`;
  const cooldownLockToken = crypto.randomUUID();
  let acquiredRedisCooldown = false;
  try {
    const redis = getRedisClient();
    const acquired = await redis.setNxPx(
      cooldownRedisKey,
      cooldownLockToken,
      TICKET_RESEND_COOLDOWN_MS
    );
    if (!acquired) {
      throw new TooManyRequestsError(
        'This ticket email was just sent. Please wait 30 seconds before sending again.',
        'TICKET_RESEND_COOLDOWN',
        Math.ceil(TICKET_RESEND_COOLDOWN_MS / 1000)
      );
    }
    acquiredRedisCooldown = true;
  } catch (err) {
    if (err instanceof TooManyRequestsError) {
      throw err;
    }
    // Fail gracefully to DB cooldown guard above if Redis is unavailable in local dev
  }

  const releaseCooldownOnFailure = async () => {
    if (!acquiredRedisCooldown) return;
    try {
      await getRedisClient().delLockIfMatches(cooldownRedisKey, cooldownLockToken);
    } catch {
      // Ignore cleanup error
    }
  };

  try {
    const requestToken = cleanHeaderKey ? `idem_${cleanHeaderKey}` : crypto.randomUUID();
    const dedupeKey = `${scopePrefix}:${requestToken}`;
    const idempotencyKey = `ticket-recovery:${scopeTag}:${order.id}:${requestToken}`;

    const isComplimentaryOrder = Boolean(order.isComplimentary);
    const snapshotItems = buildRecoverySnapshotItemsFromTickets(
      eligibleTickets,
      order.currency,
      isComplimentaryOrder
    );
    const snapshotTotalCents = isComplimentaryOrder
      ? 0
      : scope === 'TICKET'
        ? eligibleTickets[0]?.ticketTier?.priceInCents ?? 0
        : order.totalInCents;

    const organizerName =
      order.event.organizer?.organizer?.displayName ||
      order.event.organizer?.name ||
      'Outside.vip';

    const snapshot: OrderConfirmationContentSnapshot = {
      templateVersion: ORDER_CONFIRMATION_TEMPLATE_VERSION,
      clientOrigin: normalizeClientOrigin(clientOrigin),
      fromEmail: resolveEmailFrom(),
      orderNumber: order.orderNumber,
      purchaseDateIso: order.createdAt.toISOString(),
      totalInCents: snapshotTotalCents,
      currency: (order.currency || 'USD').toUpperCase(),
      buyerName:
        scope === 'TICKET' && eligibleTickets[0]?.attendeeName
          ? eligibleTickets[0].attendeeName
          : order.customerName,
      eventTitle: order.event.title,
      eventStartAtIso: order.event.startAt.toISOString(),
      eventEndAtIso: order.event.endAt ? order.event.endAt.toISOString() : null,
      eventTimezone: order.event.timezone || 'UTC',
      venueName: order.event.venueName,
      venueAddress: order.event.venueAddress,
      city: order.event.city,
      country: order.event.country,
      organizerName,
      totalTickets: eligibleTickets.length,
      items: snapshotItems,
      ...(isComplimentaryOrder
        ? {
            isComplimentary: true,
            complimentaryNote: order.complimentaryNote ?? null,
          }
        : {}),
      recoveryScope: scope,
      ...(scope === 'TICKET' && targetTicket
        ? {
            targetTicketId: targetTicket.id,
            targetTicketCode: targetTicket.id.slice(0, 8).toUpperCase(),
          }
        : {}),
      attachPdf: true,
    };

    const enqueued = await prisma.$transaction(async (tx: Prisma.TransactionClient) =>
      enqueueOrderConfirmationRecoveryEmail(tx, {
        orderId: order.id,
        recipientEmail,
        dedupeKey,
        idempotencyKey,
        snapshot,
      })
    );

    if (!enqueued.outboxId) {
      throw new ConflictError('Unable to enqueue ticket resend right now.', 'TICKET_RESEND_CONFLICT');
    }

    const dispatchOutcome = await dispatchEmailOutboxItemById(enqueued.outboxId);
    const outboxRecord = await prisma.emailOutbox.findUnique({
      where: { id: enqueued.outboxId },
      select: {
        id: true,
        status: true,
        provider: true,
        providerMessageId: true,
        sentAt: true,
        lastErrorCode: true,
        lastErrorMessage: true,
      },
    });

    if (dispatchOutcome !== 'accepted') {
      // Do not allow an explicitly failed synchronous resend to unexpectedly deliver later
      // in the background worker after reporting failure to the organizer.
      if (outboxRecord?.status === EmailOutboxStatus.PENDING) {
        await prisma.emailOutbox
          .updateMany({
            where: {
              id: enqueued.outboxId,
              status: EmailOutboxStatus.PENDING,
            },
            data: {
              status: EmailOutboxStatus.FAILED_PERMANENT,
              failedAt: new Date(),
            },
          })
          .catch(() => {});
      }

      const safeErrMessage = sanitizeEmailLogMessage(
        outboxRecord?.lastErrorMessage || 'Email delivery provider rejected or failed to deliver the ticket email.',
        [order.orderAccessToken]
      );

      await recordAdminAuditLog({
        actorUserId: actor.userId,
        actorEmail: actor.email || `${actor.userId}@outside.vip`,
        action: 'TICKET_RESEND_FAILED',
        targetType: 'Order',
        targetId: order.id,
        metadata: {
          scope,
          orderNumber: order.orderNumber,
          eventId: order.event.id,
          ticketIds: eligibleTickets.map((t) => t.id),
          recipientMasked: maskEmailForLog(recipientEmail),
          outboxId: enqueued.outboxId,
          dispatchOutcome,
          errorCode: outboxRecord?.lastErrorCode || 'EMAIL_DELIVERY_FAILED',
        },
        ipAddress: ipAddress || null,
      });

      await releaseCooldownOnFailure();

      throw new AppError(
        `Failed to send ticket email: ${safeErrMessage}`,
        502,
        true,
        outboxRecord?.lastErrorCode || 'EMAIL_DELIVERY_FAILED'
      );
    }

    await recordAdminAuditLog({
      actorUserId: actor.userId,
      actorEmail: actor.email || `${actor.userId}@outside.vip`,
      action: scope === 'TICKET' ? 'SINGLE_TICKET_RESENT' : 'ORDER_TICKETS_RESENT',
      targetType: 'Order',
      targetId: order.id,
      metadata: {
        scope,
        orderNumber: order.orderNumber,
        eventId: order.event.id,
        ticketIds: eligibleTickets.map((t) => t.id),
        resentTicketCount: eligibleTickets.length,
        recipientMasked: maskEmailForLog(recipientEmail),
        outboxId: enqueued.outboxId,
        provider: outboxRecord?.provider || null,
        providerMessageId: outboxRecord?.providerMessageId || null,
      },
      ipAddress: ipAddress || null,
    });

    return {
      replayed: false,
      scope,
      orderId: order.id,
      orderNumber: order.orderNumber,
      recipientEmail,
      resentTicketCount: eligibleTickets.length,
      ticketIds: eligibleTickets.map((t) => t.id),
      outboxId: enqueued.outboxId,
      status: 'SENT',
      providerMessageId: outboxRecord?.providerMessageId ?? null,
      sentAt: outboxRecord?.sentAt ? outboxRecord.sentAt.toISOString() : null,
    };
  } catch (err) {
    if (!(err instanceof TooManyRequestsError) && !(err instanceof ConflictError)) {
      await releaseCooldownOnFailure();
    }
    throw err;
  }
}

export async function resendOrganizerOrderTickets(
  orderId: string,
  actor: OrderRecoveryActor,
  options?: {
    headerIdempotencyKey?: string;
    ipAddress?: string | null;
    clientOrigin?: string | null;
  }
): Promise<ResendTicketsResult> {
  return executeTicketRecoveryResend({
    orderId,
    actor,
    scope: 'ORDER',
    headerIdempotencyKey: options?.headerIdempotencyKey,
    ipAddress: options?.ipAddress,
    clientOrigin: options?.clientOrigin,
  });
}

export async function resendOrganizerSingleTicket(
  orderId: string,
  ticketId: string,
  actor: OrderRecoveryActor,
  options?: {
    headerIdempotencyKey?: string;
    ipAddress?: string | null;
    clientOrigin?: string | null;
  }
): Promise<ResendTicketsResult> {
  return executeTicketRecoveryResend({
    orderId,
    actor,
    scope: 'TICKET',
    targetTicketId: ticketId,
    headerIdempotencyKey: options?.headerIdempotencyKey,
    ipAddress: options?.ipAddress,
    clientOrigin: options?.clientOrigin,
  });
}
