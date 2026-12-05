import crypto from 'crypto';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EventStatus,
  OrderStatus,
  PaymentProvider,
  Prisma,
  Role,
  TicketStatus,
  TicketTierStatus,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../utils/errors.js';
import { summarizeSafeErrorForLog } from '../../utils/logRedaction.js';
import {
  enforceRedisSlidingWindowLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';
import { resolveEventAuthorization } from '../eventTeam/eventTeam.permissions.js';
import { fulfillOrderCompletionInTx } from '../orders/orderFulfillment.service.js';
import { triggerEmailOutboxDispatch } from '../notifications/emailOutboxWorker.js';
import { IssueComplimentaryTicketsBody } from './complimentaryTickets.schemas.js';

export const COMP_ISSUANCE_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const COMP_ISSUANCE_USER_MAX = 30;
export const COMP_ISSUANCE_EVENT_MAX = 60;
export const COMP_ISSUANCE_IP_MAX = 50;

const COMP_ISSUANCE_USER_PREFIX = 'comp_issue_user:';
const COMP_ISSUANCE_EVENT_PREFIX = 'comp_issue_event:';
const COMP_ISSUANCE_IP_PREFIX = 'comp_issue_ip:';

export interface ComplimentaryIssuerActor {
  userId: string;
  role: Role;
  email?: string;
}

export interface IssuedComplimentaryTicketDto {
  id: string;
  ticketCode: string;
  ticketTierId: string;
  status: TicketStatus;
  attendeeName: string;
  attendeeEmail: string;
  ticketToken: string;
}

export interface IssueComplimentaryTicketsResult {
  replayed: boolean;
  order: {
    id: string;
    orderNumber: string;
    eventId: string;
    status: OrderStatus;
    paymentProvider: PaymentProvider;
    isComplimentary: true;
    issuedByUserId: string;
    complimentaryNote: string | null;
    recipientName: string;
    recipientEmail: string;
    totalInCents: 0;
    platformFeeInCents: 0;
    organizerNetInCents: 0;
    currency: string;
    quantity: number;
    ticketTierId: string;
    ticketTierName: string;
    createdAt: string;
  };
  tickets: IssuedComplimentaryTicketDto[];
  enqueuedEmail: boolean;
}

/**
 * Clears complimentary ticket issuance rate-limit counters in non-production tests.
 */
export async function resetComplimentaryIssuanceRateLimits(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('resetComplimentaryIssuanceRateLimits is not permitted in production');
  }
  await Promise.all([
    resetSlidingWindowRateLimitsByPrefixForTests(COMP_ISSUANCE_USER_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(COMP_ISSUANCE_EVENT_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(COMP_ISSUANCE_IP_PREFIX),
  ]);
}

function isIdempotencyUniqueViolation(error: unknown): boolean {
  const err = error as { code?: string; meta?: { target?: string[] | string }; message?: string };
  if (err?.code !== 'P2002') return false;
  const target = err.meta?.target;
  if (Array.isArray(target)) return target.includes('idempotencyKey');
  if (typeof target === 'string') return target.includes('idempotencyKey');
  return String(err.message || '').includes('idempotencyKey');
}

function buildScopedComplimentaryIdempotencyKey(
  eventId: string,
  issuerUserId: string,
  clientKey?: string
): string {
  const suffix = clientKey || `auto_${crypto.randomUUID()}`;
  return `comp:${eventId}:${issuerUserId}:${suffix}`;
}

async function resolveVerifiedActiveIssuer(actor: ComplimentaryIssuerActor): Promise<void> {
  const dbUser = await prisma.user.findUnique({
    where: { id: actor.userId },
    select: { id: true, status: true, emailVerified: true },
  });
  if (!dbUser) {
    throw new ForbiddenError('Issuer account not found.');
  }
  if (dbUser.status !== AccountStatus.ACTIVE) {
    throw new ForbiddenError(`Account is ${dbUser.status.toLowerCase()}.`, `ACCOUNT_${dbUser.status}`);
  }
  if (!dbUser.emailVerified) {
    throw new ForbiddenError(
      'Email verification is required before issuing complimentary tickets.',
      'EMAIL_NOT_VERIFIED'
    );
  }
}

const replayOrderSelect = {
  id: true,
  orderNumber: true,
  eventId: true,
  status: true,
  paymentProvider: true,
  isComplimentary: true,
  issuedByUserId: true,
  complimentaryNote: true,
  customerName: true,
  customerEmail: true,
  totalInCents: true,
  platformFeeInCents: true,
  organizerNetInCents: true,
  currency: true,
  createdAt: true,
  items: {
    select: {
      ticketTierId: true,
      quantity: true,
      ticketTier: { select: { name: true } },
    },
  },
  tickets: {
    orderBy: { createdAt: 'asc' as const },
    select: {
      id: true,
      ticketTierId: true,
      status: true,
      attendeeName: true,
      attendeeEmail: true,
      ticketToken: true,
    },
  },
  emailOutbox: {
    take: 1,
    select: { id: true },
  },
} satisfies Prisma.OrderSelect;

type LoadedComplimentaryOrder = Prisma.OrderGetPayload<{ select: typeof replayOrderSelect }>;

function assertReplayMatchesRequest(
  existingOrder: LoadedComplimentaryOrder,
  eventId: string,
  issuerUserId: string,
  input: IssueComplimentaryTicketsBody
): void {
  const firstItem = existingOrder.items[0];
  const matches =
    existingOrder.eventId === eventId &&
    existingOrder.isComplimentary === true &&
    existingOrder.issuedByUserId === issuerUserId &&
    existingOrder.customerEmail.trim().toLowerCase() === input.recipientEmail &&
    existingOrder.customerName.trim() === input.recipientName &&
    (existingOrder.complimentaryNote ?? null) === input.complimentaryNote &&
    firstItem?.ticketTierId === input.ticketTierId &&
    firstItem?.quantity === input.quantity;

  if (!matches) {
    throw new ConflictError(
      'This Idempotency-Key was already used with different complimentary ticket parameters.',
      'COMPLIMENTARY_IDEMPOTENCY_CONFLICT'
    );
  }
}

function serializeIssuanceResult(
  order: LoadedComplimentaryOrder,
  issuerUserId: string,
  replayed: boolean,
  enqueuedEmail: boolean
): IssueComplimentaryTicketsResult {
  const firstItem = order.items[0];
  return {
    replayed,
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      eventId: order.eventId,
      status: order.status,
      paymentProvider: order.paymentProvider,
      isComplimentary: true,
      issuedByUserId: order.issuedByUserId || issuerUserId,
      complimentaryNote: order.complimentaryNote ?? null,
      recipientName: order.customerName,
      recipientEmail: order.customerEmail,
      totalInCents: 0,
      platformFeeInCents: 0,
      organizerNetInCents: 0,
      currency: (order.currency || 'USD').toUpperCase(),
      quantity: firstItem?.quantity ?? order.tickets.length,
      ticketTierId: firstItem?.ticketTierId ?? order.tickets[0]?.ticketTierId ?? '',
      ticketTierName: firstItem?.ticketTier?.name ?? 'Ticket Pass',
      createdAt: order.createdAt.toISOString(),
    },
    tickets: order.tickets.map((t) => ({
      id: t.id,
      ticketCode: t.id.slice(0, 8).toUpperCase(),
      ticketTierId: t.ticketTierId,
      status: t.status,
      attendeeName: t.attendeeName,
      attendeeEmail: t.attendeeEmail,
      ticketToken: t.ticketToken,
    })),
    enqueuedEmail,
  };
}

/**
 * Issues zero-dollar complimentary tickets for an event as an atomic transaction:
 * authorizes event/ticket management permission, validates event & tier state,
 * locks Event then TicketTier FOR UPDATE, increments soldQuantity, creates COMPLETED
 * complimentary Order + OrderItem, fulfills QR tickets + EmailOutbox via fulfillOrderCompletionInTx,
 * and triggers non-blocking outbox dispatch post-commit.
 */
export async function issueComplimentaryTickets(params: {
  eventId: string;
  actor: ComplimentaryIssuerActor;
  input: IssueComplimentaryTicketsBody;
  clientIdempotencyKey?: string;
  ipAddress?: string | null;
}): Promise<IssueComplimentaryTicketsResult> {
  const { eventId, actor, input, clientIdempotencyKey, ipAddress } = params;

  await resolveVerifiedActiveIssuer(actor);
  await resolveEventAuthorization(eventId, actor, 'canManageTickets');

  const scopedIdempotencyKey = buildScopedComplimentaryIdempotencyKey(
    eventId,
    actor.userId,
    clientIdempotencyKey
  );

  // Fast idempotent replay lookup before rate limiting or acquiring inventory locks
  if (clientIdempotencyKey) {
    const existing = await prisma.order.findUnique({
      where: { idempotencyKey: scopedIdempotencyKey },
      select: replayOrderSelect,
    });
    if (existing) {
      assertReplayMatchesRequest(existing, eventId, actor.userId, input);
      return serializeIssuanceResult(
        existing,
        actor.userId,
        true,
        existing.emailOutbox.length > 0
      );
    }
  }

  const normalizedIp = ipAddress || 'unknown';
  await Promise.all([
    enforceRedisSlidingWindowLimit({
      key: `${COMP_ISSUANCE_USER_PREFIX}${hashRateLimitIdentifier(actor.userId)}`,
      maxRequests: COMP_ISSUANCE_USER_MAX,
      windowMs: COMP_ISSUANCE_RATE_LIMIT_WINDOW_MS,
      message: 'Too many complimentary ticket requests. Please wait before trying again.',
      code: 'COMPLIMENTARY_RATE_LIMIT',
    }),
    enforceRedisSlidingWindowLimit({
      key: `${COMP_ISSUANCE_EVENT_PREFIX}${hashRateLimitIdentifier(eventId)}`,
      maxRequests: COMP_ISSUANCE_EVENT_MAX,
      windowMs: COMP_ISSUANCE_RATE_LIMIT_WINDOW_MS,
      message: 'Too many complimentary ticket requests for this event. Please wait before trying again.',
      code: 'COMPLIMENTARY_EVENT_RATE_LIMIT',
    }),
    enforceRedisSlidingWindowLimit({
      key: `${COMP_ISSUANCE_IP_PREFIX}${hashRateLimitIdentifier(normalizedIp)}`,
      maxRequests: COMP_ISSUANCE_IP_MAX,
      windowMs: COMP_ISSUANCE_RATE_LIMIT_WINDOW_MS,
      message: 'Too many complimentary ticket requests from your network. Please wait before trying again.',
      code: 'COMPLIMENTARY_RATE_LIMIT',
    }),
  ]);

  let txResult: { orderId: string; enqueuedEmail: boolean };

  try {
    txResult = await prisma.$transaction(
      async (tx) => {
        // Canonical lock order: Event FOR UPDATE -> TicketTier FOR UPDATE
        const lockedEvents = await tx.$queryRaw<
          Array<{ id: string; status: EventStatus; endAt: Date }>
        >`
          SELECT id, status, "endAt"
          FROM "Event"
          WHERE id = ${eventId}
          FOR UPDATE
        `;
        const lockedEvent = lockedEvents[0];
        if (!lockedEvent) {
          throw new NotFoundError('Event not found');
        }

        const txNow = new Date();
        if (lockedEvent.status === EventStatus.CANCELLED) {
          throw new ConflictError(
            'Cannot issue complimentary tickets for a cancelled event.',
            'EVENT_CANCELLED'
          );
        }
        if (lockedEvent.status !== EventStatus.PUBLISHED) {
          throw new ConflictError(
            `Complimentary tickets can only be issued for published events (current status: ${lockedEvent.status}).`,
            'EVENT_NOT_PUBLISHED'
          );
        }
        if (lockedEvent.endAt < txNow) {
          throw new ConflictError(
            'Cannot issue complimentary tickets for an event that has already ended.',
            'EVENT_ENDED'
          );
        }

        const eventForSnapshot = await tx.event.findUniqueOrThrow({
          where: { id: eventId },
          include: {
            organizer: {
              select: {
                name: true,
                organizer: { select: { displayName: true } },
              },
            },
          },
        });

        const lockedTiers = await tx.$queryRaw<
          Array<{
            id: string;
            eventId: string;
            name: string;
            currency: string;
            status: TicketTierStatus;
            totalCapacity: number;
            soldQuantity: number;
            reservedQuantity: number;
          }>
        >`
          SELECT id, "eventId", name, currency, status, "totalCapacity", "soldQuantity", "reservedQuantity"
          FROM "TicketTier"
          WHERE id = ${input.ticketTierId}
          FOR UPDATE
        `;
        const lockedTier = lockedTiers[0];
        if (!lockedTier || lockedTier.eventId !== eventId) {
          throw new NotFoundError('Ticket tier not found for this event.');
        }

        const availableCapacity =
          lockedTier.totalCapacity - lockedTier.soldQuantity - lockedTier.reservedQuantity;
        if (availableCapacity < input.quantity) {
          throw new ConflictError(
            `Not enough capacity remaining on tier '${lockedTier.name}' (${Math.max(0, availableCapacity)} available, ${input.quantity} requested).`,
            'INSUFFICIENT_TIER_CAPACITY'
          );
        }

        // Preserve tier visibility, sales status, pricing, and reservedQuantity
        await tx.ticketTier.update({
          where: { id: lockedTier.id },
          data: {
            soldQuantity: { increment: input.quantity },
          },
        });

        const orderNumber = `OUT-${txNow.getFullYear()}-${crypto.randomInt(100_000_000, 1_000_000_000)}`;
        const orderAccessToken = nanoid(32);

        const createdOrder = await tx.order.create({
          data: {
            orderNumber,
            userId: null,
            eventId,
            status: OrderStatus.COMPLETED,
            isComplimentary: true,
            issuedByUserId: actor.userId,
            complimentaryNote: input.complimentaryNote,
            paymentProvider: PaymentProvider.FREE,
            paymentReference: null,
            customerEmail: input.recipientEmail,
            customerName: input.recipientName,
            totalInCents: 0,
            platformFeeInCents: 0,
            organizerNetInCents: 0,
            currency: (lockedTier.currency || 'USD').toUpperCase(),
            orderAccessToken,
            idempotencyKey: scopedIdempotencyKey,
            expiresAt: txNow,
            items: {
              create: [
                {
                  ticketTierId: lockedTier.id,
                  quantity: input.quantity,
                  unitPriceInCents: 0,
                  subtotalInCents: 0,
                },
              ],
            },
          },
          include: {
            items: {
              include: { ticketTier: true },
            },
          },
        });

        const fulfillment = await fulfillOrderCompletionInTx(tx, {
          order: {
            ...createdOrder,
            event: eventForSnapshot,
          },
          existingTicketCount: 0,
          now: txNow,
        });

        return {
          orderId: createdOrder.id,
          enqueuedEmail: fulfillment.enqueuedEmail,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 10_000,
      }
    );
  } catch (error) {
    if (clientIdempotencyKey && isIdempotencyUniqueViolation(error)) {
      const concurrent = await prisma.order.findUnique({
        where: { idempotencyKey: scopedIdempotencyKey },
        select: replayOrderSelect,
      });
      if (concurrent) {
        assertReplayMatchesRequest(concurrent, eventId, actor.userId, input);
        return serializeIssuanceResult(
          concurrent,
          actor.userId,
          true,
          concurrent.emailOutbox.length > 0
        );
      }
    }

    if (
      error instanceof ConflictError ||
      error instanceof BadRequestError ||
      error instanceof ForbiddenError ||
      error instanceof NotFoundError
    ) {
      throw error;
    }

    console.error('[ComplimentaryTickets] Transaction failed:', summarizeSafeErrorForLog(error));
    throw error;
  }

  if (txResult.enqueuedEmail) {
    triggerEmailOutboxDispatch();
  }

  const loadedOrder = await prisma.order.findUniqueOrThrow({
    where: { id: txResult.orderId },
    select: replayOrderSelect,
  });

  return serializeIssuanceResult(loadedOrder, actor.userId, false, txResult.enqueuedEmail);
}
