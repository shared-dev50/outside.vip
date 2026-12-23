import crypto from 'crypto';
import type Stripe from 'stripe';
import { Prisma, OrderStatus, PaymentProvider, ReservationStatus, TicketTierStatus, EventStatus, WaitlistOfferStatus, WaitlistEntryStatus } from '@prisma/client';
import { nanoid } from 'nanoid';
import { prisma } from '../../db/prisma.js';
import { stripe } from '../../lib/stripe.js';
import { env } from '../../config/env.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  ForbiddenError,
  TooManyRequestsError,
  ServiceUnavailableError,
  isPaymentReferenceUniqueViolation,
} from '../../utils/errors.js';
import { isTicketTierHidden, isTicketTierSalesDisabled } from '../../utils/ticketTierState.js';
import { verifyEventAccessToken } from '../events/passwordAccess.service.js';
import {
  clearWaitlistDeliveryKeysBestEffort,
  hashOfferToken,
  processWaitlistForTier,
} from '../waitlist/waitlist.service.js';
import { isSupportedPlatformCurrency } from '../finance/stripeCountries.js';
import { fulfillOrderCompletionInTx } from '../orders/orderFulfillment.service.js';
import { cancelPendingWaitlistOfferEmails } from '../notifications/emailOutbox.service.js';
import { triggerEmailOutboxDispatch } from '../notifications/emailOutboxWorker.js';
import { summarizeSafeErrorForLog } from '../../utils/logRedaction.js';
import {
  enforceRedisSlidingWindowLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';
import {
  calculateFinancialBreakdown,
  calculateCheckoutFeeBreakdown,
  CheckoutFeeBreakdown,
  resolveOrderFeeBreakdown,
  SERVICE_FEE_CENTS,
  STRIPE_MIN_USD_CHARGE_CENTS,
} from './checkout.financials.js';
import { CreateCheckoutSessionInput } from './checkout.schema.js';

export interface CheckoutResult {
  orderNumber: string;
  orderAccessToken: string;
  status: OrderStatus;
  paymentProvider: PaymentProvider;
  isFreeOrder: boolean;
  clientSecret: string | null;
  publishableKey?: string;
  totalInCents: number;
  currency: string;
  expiresAt: string;
  breakdown?: CheckoutFeeBreakdown;
}

export const FREE_ORDER_BURST_WINDOW_MS = 15 * 60 * 1000;
export const FREE_ORDER_BURST_MAX_ORDERS_PER_EMAIL = 10;

export const CHECKOUT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const CHECKOUT_REQ_AUTH_USER_MAX = 40;
export const CHECKOUT_REQ_IP_MAX = 100;
export const PAID_CHECKOUT_HOLD_AUTH_USER_MAX = 8;
export const PAID_CHECKOUT_HOLD_AUTH_IP_MAX = 15;
export const PAID_CHECKOUT_HOLD_ANON_IP_MAX = 10;
export const PAID_CHECKOUT_HOLD_ANON_EMAIL_MAX = 6;
export const FREE_CHECKOUT_HOLD_IP_MAX = 80;

export const CHECKOUT_REQ_USER_PREFIX = 'checkout_req_user:';
export const CHECKOUT_REQ_IP_PREFIX = 'checkout_req_ip:';
const PAID_CHECKOUT_HOLD_USER_PREFIX = 'paid_checkout_hold_user:';
const PAID_CHECKOUT_HOLD_IP_PREFIX = 'paid_checkout_hold_ip:';
const PAID_CHECKOUT_HOLD_EMAIL_PREFIX = 'paid_checkout_hold_email:';
const FREE_CHECKOUT_HOLD_IP_PREFIX = 'free_checkout_hold_ip:';

export async function resetCheckoutRateLimits(): Promise<void> {
  await Promise.all([
    resetSlidingWindowRateLimitsByPrefixForTests(CHECKOUT_REQ_USER_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(CHECKOUT_REQ_IP_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PAID_CHECKOUT_HOLD_USER_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PAID_CHECKOUT_HOLD_IP_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(PAID_CHECKOUT_HOLD_EMAIL_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(FREE_CHECKOUT_HOLD_IP_PREFIX),
  ]);
}

export interface CheckoutRateLimitContext {
  clientIp?: string;
}

function normalizeCheckoutEmail(email: string): string {
  return email.trim().toLowerCase();
}

function deriveFreeOrderBurstAdvisoryKeys(
  eventId: string,
  normalizedEmail: string
): [number, number] {
  const digest = crypto
    .createHash('sha256')
    .update(`outside_free_burst_v1:${eventId}:${normalizedEmail}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function areRequestedItemsEquivalent(
  requestedItems: CreateCheckoutSessionInput['items'],
  existingItems: Array<{ ticketTierId: string; quantity: number }>
): boolean {
  const requestedMap = new Map<string, number>();
  for (const item of requestedItems) {
    requestedMap.set(item.ticketTierId, (requestedMap.get(item.ticketTierId) || 0) + item.quantity);
  }
  const existingMap = new Map<string, number>();
  for (const item of existingItems) {
    existingMap.set(item.ticketTierId, (existingMap.get(item.ticketTierId) || 0) + item.quantity);
  }
  if (requestedMap.size !== existingMap.size) {
    return false;
  }
  for (const [tierId, qty] of requestedMap.entries()) {
    if (existingMap.get(tierId) !== qty) {
      return false;
    }
  }
  return true;
}

function assertIdempotentOrderMatchesInput(
  existingOrder: {
    eventId: string;
    customerEmail: string;
    items: Array<{ ticketTierId: string; quantity: number }>;
  },
  input: CreateCheckoutSessionInput
): void {
  const emailMatches =
    existingOrder.customerEmail.trim().toLowerCase() === input.customerEmail.trim().toLowerCase();
  const itemsMatch = areRequestedItemsEquivalent(input.items, existingOrder.items);
  if (existingOrder.eventId !== input.eventId || !emailMatches || !itemsMatch) {
    throw new ConflictError(
      'This idempotency key has already been used for a different checkout request.',
      'IDEMPOTENCY_KEY_CONFLICT'
    );
  }
}

function buildFreeCheckoutResult(
  order: {
    orderNumber: string;
    orderAccessToken: string | null;
    status: OrderStatus;
    paymentProvider: PaymentProvider;
    totalInCents: number;
    currency: string;
    expiresAt: Date;
    items?: Array<{ quantity: number }>;
  },
  breakdown?: CheckoutFeeBreakdown
): CheckoutResult {
  const totalQty = (order.items || []).reduce((sum, item) => sum + item.quantity, 0);
  return {
    orderNumber: order.orderNumber,
    orderAccessToken: order.orderAccessToken || '',
    status: order.status,
    paymentProvider: order.paymentProvider,
    isFreeOrder: true,
    clientSecret: null,
    totalInCents: order.totalInCents,
    currency: order.currency,
    expiresAt: order.expiresAt.toISOString(),
    breakdown: breakdown || calculateCheckoutFeeBreakdown(0, totalQty),
  };
}

async function resolveExistingOrderReplay(
  existingOrder: {
    id: string;
    orderNumber: string;
    orderAccessToken: string | null;
    eventId: string;
    customerEmail: string;
    status: OrderStatus;
    paymentProvider: PaymentProvider;
    paymentReference: string | null;
    totalInCents: number;
    platformFeeInCents?: number | null;
    organizerNetInCents?: number | null;
    checkoutPlatformFeeInCents?: number | null;
    checkoutServiceFeeInCents?: number | null;
    checkoutProcessingFeeInCents?: number | null;
    checkoutServiceFeePerTicketInCents?: number | null;
    currency: string;
    expiresAt: Date;
    items: Array<{ ticketTierId: string; quantity: number; unitPriceInCents?: number }>;
  },
  input: CreateCheckoutSessionInput,
  options: {
    now: Date;
    verifiedOfferId?: string | null;
    hasOfferToken?: boolean;
  }
): Promise<CheckoutResult> {
  assertIdempotentOrderMatchesInput(existingOrder, input);

  if (
    existingOrder.status === OrderStatus.COMPLETED &&
    existingOrder.paymentProvider === PaymentProvider.FREE
  ) {
    if (options.hasOfferToken) {
      if (!options.verifiedOfferId) {
        throw new BadRequestError('This waitlist offer does not belong to the replayed order');
      }
    }
    return buildFreeCheckoutResult(existingOrder);
  }

  if (existingOrder.status === OrderStatus.COMPLETED) {
    throw new ConflictError('This checkout session has already been completed', 'IDEMPOTENCY_CONFLICT');
  }

  if (existingOrder.status === OrderStatus.CANCELLED) {
    throw new ConflictError(
      'This checkout payment session was canceled. Please start a new checkout.',
      'PAYMENT_SESSION_CANCELED'
    );
  }

  if (
    existingOrder.status === OrderStatus.EXPIRED ||
    existingOrder.status === OrderStatus.REFUNDED ||
    existingOrder.expiresAt <= options.now
  ) {
    throw new ConflictError(
      'This checkout session is no longer active. Please start a new checkout.',
      'IDEMPOTENCY_CONFLICT'
    );
  }

  if (existingOrder.paymentProvider === PaymentProvider.FREE) {
    throw new ConflictError(
      'A checkout request with this idempotency key is already being processed.',
      'IDEMPOTENCY_CONFLICT'
    );
  }

  if (
    existingOrder.totalInCents <= 0 ||
    (existingOrder.currency.toUpperCase() === 'USD' &&
      existingOrder.totalInCents < STRIPE_MIN_USD_CHARGE_CENTS)
  ) {
    throw new BadRequestError(
      `Paid checkout total must be at least $${(STRIPE_MIN_USD_CHARGE_CENTS / 100).toFixed(2)} USD to process payment.`,
      'PAYMENT_AMOUNT_BELOW_MINIMUM'
    );
  }

  if (!existingOrder.paymentReference) {
    throw new ConflictError(
      'A checkout request with this idempotency key is already being processed.',
      'IDEMPOTENCY_CONFLICT'
    );
  }

  let paymentIntent: Stripe.PaymentIntent | null = null;
  try {
    paymentIntent = await stripe.paymentIntents.retrieve(existingOrder.paymentReference);
  } catch (retrieveErr) {
    console.warn(
      `[CheckoutReplay] Transient failure retrieving PaymentIntent ${existingOrder.paymentReference} for order ${existingOrder.orderNumber}:`,
      retrieveErr
    );
    throw new ServiceUnavailableError(
      'Unable to verify existing checkout payment session with Stripe. Please retry shortly.',
      'PAYMENT_PROVIDER_UNAVAILABLE'
    );
  }

  if (paymentIntent.status === 'canceled') {
    throw new ConflictError(
      'This checkout payment session was canceled. Please start a new checkout.',
      'PAYMENT_SESSION_CANCELED'
    );
  }

  if (!paymentIntent.client_secret) {
    throw new ConflictError(
      'A checkout request with this idempotency key is already being processed.',
      'IDEMPOTENCY_CONFLICT'
    );
  }

  return {
    orderNumber: existingOrder.orderNumber,
    orderAccessToken: existingOrder.orderAccessToken || '',
    status: existingOrder.status,
    paymentProvider: existingOrder.paymentProvider,
    isFreeOrder: false,
    clientSecret: paymentIntent.client_secret,
    publishableKey: env.STRIPE_PUBLISHABLE_KEY,
    totalInCents: existingOrder.totalInCents,
    currency: existingOrder.currency,
    expiresAt: existingOrder.expiresAt.toISOString(),
    breakdown: resolveOrderFeeBreakdown(existingOrder, {
      paymentIntentMetadata: paymentIntent.metadata,
    }),
  };
}

function isIdempotencyUniqueViolation(error: any): boolean {
  if (error?.code !== 'P2002') return false;
  const target = error?.meta?.target;
  if (Array.isArray(target)) return target.includes('idempotencyKey');
  if (typeof target === 'string') return target.includes('idempotencyKey');
  return String(error?.message || '').includes('idempotencyKey');
}

export const DEFAULT_RESERVATION_EXPIRY_BATCH_SIZE = 50;

interface ExpiredReservationBatchResult {
  claimedOrderCount: number;
  releasedReservationCount: number;
  releasedTierIds: string[];
  cancelledWaitlistDeliveryKeys: string[];
}

async function releaseExpiredReservationBatch(
  tx: Prisma.TransactionClient,
  batchSize: number
): Promise<ExpiredReservationBatchResult> {
  // Pass UTC Date parameter matching Prisma's TIMESTAMP(3) UTC column storage
  const now = new Date();

  // Canonical Lock Hierarchy:
  // Order (FOR UPDATE SKIP LOCKED) -> TicketReservation (FOR UPDATE) ->
  // TicketWaitlistOffer (FOR UPDATE) -> TicketTier (sorted id ASC FOR UPDATE)
  const lockedOrders = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT o.id
    FROM "Order" o
    WHERE o.status = 'PENDING'::"OrderStatus"
      AND EXISTS (
        SELECT 1
        FROM "TicketReservation" r
        WHERE r."orderId" = o.id
          AND r.status = 'ACTIVE'::"ReservationStatus"
          AND r."expiresAt" < (${now}::timestamptz AT TIME ZONE 'UTC')
      )
    ORDER BY o."expiresAt" ASC, o.id ASC
    LIMIT ${batchSize}
    FOR UPDATE OF o SKIP LOCKED
  `;

  if (lockedOrders.length === 0) {
    return {
      claimedOrderCount: 0,
      releasedReservationCount: 0,
      releasedTierIds: [],
      cancelledWaitlistDeliveryKeys: [],
    };
  }

  const lockedOrderIds = lockedOrders.map((o) => o.id);

  const lockedReservations = await tx.$queryRaw<
    Array<{
      id: string;
      orderId: string;
      ticketTierId: string;
      quantity: number;
    }>
  >`
    SELECT r.id, r."orderId", r."ticketTierId", r.quantity
    FROM "TicketReservation" r
    WHERE r."orderId" = ANY(${lockedOrderIds})
      AND r.status = 'ACTIVE'::"ReservationStatus"
      AND r."expiresAt" < (${now}::timestamptz AT TIME ZONE 'UTC')
    ORDER BY r.id ASC
    FOR UPDATE
  `;

  if (lockedReservations.length === 0) {
    return {
      claimedOrderCount: lockedOrders.length,
      releasedReservationCount: 0,
      releasedTierIds: [],
      cancelledWaitlistDeliveryKeys: [],
    };
  }

  const reservationIds = lockedReservations.map((r) => r.id);
  const affectedOrderIds = Array.from(new Set(lockedReservations.map((r) => r.orderId)));
  const tierQuantityMap = new Map<string, number>();

  for (const reservation of lockedReservations) {
    tierQuantityMap.set(
      reservation.ticketTierId,
      (tierQuantityMap.get(reservation.ticketTierId) || 0) + reservation.quantity
    );
  }

  const linkedPendingOffers = await tx.$queryRaw<
    Array<{
      id: string;
      entryId: string;
      orderId: string | null;
      ticketTierId: string;
      quantity: number;
    }>
  >`
    SELECT id, "entryId", "orderId", "ticketTierId", quantity
    FROM "TicketWaitlistOffer"
    WHERE "orderId" = ANY(${affectedOrderIds})
      AND status = 'PENDING'::"WaitlistOfferStatus"
    ORDER BY id ASC
    FOR UPDATE
  `;

  // If a linked partial-claim offer expired before its post-attach excess release completed,
  // also release the remaining unshrunk offer hold difference so zero reservedQuantity leaks.
  const orderTierReservedQty = new Map<string, number>();
  for (const reservation of lockedReservations) {
    const k = `${reservation.orderId}:${reservation.ticketTierId}`;
    orderTierReservedQty.set(k, (orderTierReservedQty.get(k) || 0) + reservation.quantity);
  }
  for (const offer of linkedPendingOffers) {
    if (!offer.orderId) continue;
    const k = `${offer.orderId}:${offer.ticketTierId}`;
    const resQty = orderTierReservedQty.get(k) || 0;
    if (offer.quantity > resQty) {
      const extraHold = offer.quantity - resQty;
      tierQuantityMap.set(
        offer.ticketTierId,
        (tierQuantityMap.get(offer.ticketTierId) || 0) + extraHold
      );
    }
  }

  const sortedTierIds = Array.from(tierQuantityMap.keys()).sort();
  if (sortedTierIds.length > 0) {
    const lockedTiers = await tx.$queryRaw<
      Array<{
        id: string;
        totalCapacity: number;
        soldQuantity: number;
        reservedQuantity: number;
        status: TicketTierStatus;
        isHidden: boolean;
        salesDisabled: boolean;
        isManuallySoldOut: boolean;
        salesStartAt: Date | null;
        salesEndAt: Date | null;
      }>
    >`
      SELECT
        id,
        "totalCapacity",
        "soldQuantity",
        "reservedQuantity",
        status,
        "isHidden",
        "salesDisabled",
        "isManuallySoldOut",
        "salesStartAt",
        "salesEndAt"
      FROM "TicketTier"
      WHERE id = ANY(${sortedTierIds})
      ORDER BY id ASC
      FOR UPDATE
    `;

    const lockedTierMap = new Map(lockedTiers.map((t) => [t.id, t]));
    for (const tierId of sortedTierIds) {
      const releaseQty = tierQuantityMap.get(tierId) || 0;
      const lockedTier = lockedTierMap.get(tierId);
      if (!lockedTier || releaseQty <= 0) continue;

      const nextReserved = Math.max(0, lockedTier.reservedQuantity - releaseQty);
      if (lockedTier.reservedQuantity < releaseQty) {
        console.warn(
          `[ReservationExpiry] Clamping reservedQuantity for tier ${tierId}: had ${lockedTier.reservedQuantity}, releasing ${releaseQty}`
        );
      }

      const restoreActive =
        lockedTier.status === TicketTierStatus.SOLD_OUT &&
        !lockedTier.isManuallySoldOut &&
        !isTicketTierHidden(lockedTier) &&
        !isTicketTierSalesDisabled(lockedTier) &&
        !(lockedTier.salesStartAt && lockedTier.salesStartAt > now) &&
        !(lockedTier.salesEndAt && lockedTier.salesEndAt < now) &&
        lockedTier.totalCapacity - lockedTier.soldQuantity - nextReserved > 0;

      await tx.ticketTier.update({
        where: { id: tierId },
        data: {
          reservedQuantity: nextReserved,
          ...(restoreActive ? { status: TicketTierStatus.ACTIVE } : {}),
        },
      });
    }
  }

  const releasedResult = await tx.ticketReservation.updateMany({
    where: {
      id: { in: reservationIds },
      status: ReservationStatus.ACTIVE,
    },
    data: { status: ReservationStatus.RELEASED },
  });

  // Only mark orders EXPIRED if they remain PENDING and have no active reservations left
  const remainingActiveOrders = await tx.ticketReservation.findMany({
    where: {
      orderId: { in: affectedOrderIds },
      status: ReservationStatus.ACTIVE,
    },
    select: { orderId: true },
  });
  const stillActiveOrderIds = new Set(remainingActiveOrders.map((r) => r.orderId));
  const ordersToExpire = affectedOrderIds.filter((id) => !stillActiveOrderIds.has(id));

  if (ordersToExpire.length > 0) {
    await tx.order.updateMany({
      where: {
        id: { in: ordersToExpire },
        status: OrderStatus.PENDING,
      },
      data: { status: OrderStatus.EXPIRED },
    });
  }

  let cancelledWaitlistDeliveryKeys: string[] = [];
  if (linkedPendingOffers.length > 0) {
    const offerIds = linkedPendingOffers.map((o) => o.id);
    const entryIds = Array.from(new Set(linkedPendingOffers.map((o) => o.entryId)));

    await tx.ticketWaitlistOffer.updateMany({
      where: {
        id: { in: offerIds },
        status: WaitlistOfferStatus.PENDING,
      },
      data: { status: WaitlistOfferStatus.EXPIRED },
    });

    await tx.ticketWaitlistEntry.updateMany({
      where: {
        id: { in: entryIds },
        status: WaitlistEntryStatus.OFFERED,
      },
      data: { status: WaitlistEntryStatus.EXPIRED },
    });

    // Collect cancelled outbox Redis delivery keys WITHOUT deleting inside `tx`;
    // callers delete them strictly post-commit so rollbacks never strand delivery secrets.
    cancelledWaitlistDeliveryKeys = await cancelPendingWaitlistOfferEmails(
      offerIds,
      'WAITLIST_OFFER_EXPIRED',
      'Cancelled pending waitlist offer email because the linked checkout reservation expired.',
      tx
    );
  }

  return {
    claimedOrderCount: lockedOrders.length,
    releasedReservationCount: releasedResult.count,
    releasedTierIds: sortedTierIds,
    cancelledWaitlistDeliveryKeys,
  };
}

/**
 * Atomically sweeps and releases expired ACTIVE reservations belonging to PENDING orders
 * in bounded PostgreSQL transactions using FOR UPDATE SKIP LOCKED.
 * Loops until all claimable batches are drained and performs Redis cleanup & waitlist
 * advancement strictly post-commit.
 */
export async function releaseExpiredReservations(
  txClientOrOptions?:
    | Prisma.TransactionClient
    | { batchSize?: number; postCommitCleanupKeys?: string[] },
  options?: { batchSize?: number; postCommitCleanupKeys?: string[] }
): Promise<number> {
  const isExternalTx = Boolean(
    txClientOrOptions &&
      typeof txClientOrOptions === 'object' &&
      '$queryRaw' in txClientOrOptions
  );
  const resolvedOptions = isExternalTx
    ? options
    : (txClientOrOptions as { batchSize?: number; postCommitCleanupKeys?: string[] } | undefined);
  const batchSize = Math.max(
    1,
    Math.min(resolvedOptions?.batchSize ?? DEFAULT_RESERVATION_EXPIRY_BATCH_SIZE, 200)
  );

  let totalReleased = 0;
  const affectedTierIds = new Set<string>();

  if (isExternalTx) {
    const externalTx = txClientOrOptions as Prisma.TransactionClient;
    let batchResult: ExpiredReservationBatchResult;
    do {
      batchResult = await releaseExpiredReservationBatch(externalTx, batchSize);
      totalReleased += batchResult.releasedReservationCount;
      for (const tierId of batchResult.releasedTierIds) {
        affectedTierIds.add(tierId);
      }
      if (
        resolvedOptions?.postCommitCleanupKeys &&
        batchResult.cancelledWaitlistDeliveryKeys.length > 0
      ) {
        resolvedOptions.postCommitCleanupKeys.push(
          ...batchResult.cancelledWaitlistDeliveryKeys
        );
      }
    } while (batchResult.claimedOrderCount === batchSize);

    return totalReleased;
  }

  let batchResult: ExpiredReservationBatchResult;
  do {
    batchResult = await prisma.$transaction(
      async (tx) => releaseExpiredReservationBatch(tx, batchSize),
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 10000,
      }
    );
    totalReleased += batchResult.releasedReservationCount;
    for (const tierId of batchResult.releasedTierIds) {
      affectedTierIds.add(tierId);
    }
    if (batchResult.cancelledWaitlistDeliveryKeys.length > 0) {
      await clearWaitlistDeliveryKeysBestEffort(batchResult.cancelledWaitlistDeliveryKeys);
    }
  } while (batchResult.claimedOrderCount === batchSize);

  for (const tierId of Array.from(affectedTierIds).sort()) {
    await processWaitlistForTier(tierId).catch((err) => {
      console.error(`Error advancing waitlist after releasing reservations for tier ${tierId}:`, summarizeSafeErrorForLog(err));
    });
  }

  return totalReleased;
}

/**
 * Creates an atomic ticket reservation, creates the PENDING Order record,
 * and initializes a hosted Stripe Checkout Session.
 */
export async function createCheckoutSession(
  input: CreateCheckoutSessionInput,
  authenticatedUserId?: string,
  rateLimitContext?: CheckoutRateLimitContext
): Promise<CheckoutResult> {
  const {
    eventId,
    items,
    customerEmail,
    customerName,
    customerPhone,
    idempotencyKey: clientIdempotency,
    offerToken,
    marketingConsent,
  } = input;

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: {
      ticketTiers: true,
      organizer: {
        select: {
          name: true,
          organizer: {
            select: {
              displayName: true,
            },
          },
        },
      },
    },
  });

  if (!event) {
    throw new NotFoundError('Event not found');
  }

  if (event.status !== EventStatus.PUBLISHED) {
    throw new BadRequestError('Tickets can only be purchased for published events');
  }

  const now = new Date();
  if (event.endAt < now) {
    throw new BadRequestError('This event has already concluded');
  }

  if (event.isPasswordProtected) {
    if (!verifyEventAccessToken(input.eventAccessToken, event.id, event.passwordHash)) {
      throw new ForbiddenError(
        'This event is password protected. Valid access token required to checkout.'
      );
    }
  }

  const finalIdempotencyKey = clientIdempotency || `idem_${nanoid(24)}`;
  const existingOrder = clientIdempotency
    ? await prisma.order.findUnique({
        where: { idempotencyKey: finalIdempotencyKey },
        include: { items: { include: { ticketTier: true } } },
      })
    : null;

  let verifiedOffer: any = null;
  if (offerToken) {
    const tokenHash = hashOfferToken(offerToken);
    verifiedOffer = await prisma.ticketWaitlistOffer.findUnique({
      where: { tokenHash },
      include: { entry: true, ticketTier: true },
    });

    if (!verifiedOffer) {
      throw new BadRequestError('Invalid waitlist offer token');
    }

    if (verifiedOffer.entry.customerEmail.toLowerCase() !== customerEmail.trim().toLowerCase()) {
      throw new BadRequestError('Customer email does not match the waitlist offer recipient');
    }

    if (items.length !== 1 || items[0].ticketTierId !== verifiedOffer.ticketTierId) {
      throw new BadRequestError('Checkout items do not match the offered ticket tier');
    }

    if (items[0].quantity > verifiedOffer.quantity) {
      throw new BadRequestError(`Cannot purchase more tickets than offered (${verifiedOffer.quantity})`);
    }
  }

  // Idempotent replay for already-completed FREE orders (including waitlist free claims with same idempotencyKey)
  if (
    existingOrder &&
    existingOrder.status === OrderStatus.COMPLETED &&
    existingOrder.paymentProvider === PaymentProvider.FREE
  ) {
    return resolveExistingOrderReplay(existingOrder, input, {
      now,
      hasOfferToken: Boolean(offerToken),
      verifiedOfferId:
        verifiedOffer && verifiedOffer.orderId === existingOrder.id ? verifiedOffer.id : null,
    });
  }

  if (verifiedOffer) {
    if (verifiedOffer.status !== WaitlistOfferStatus.PENDING || verifiedOffer.expiresAt < now) {
      throw new BadRequestError('This waitlist offer has expired or is no longer valid');
    }

    if (verifiedOffer.orderId) {
      const existingLinkedOrder = await prisma.order.findUnique({
        where: { id: verifiedOffer.orderId },
      });
      if (existingLinkedOrder && existingLinkedOrder.status === OrderStatus.COMPLETED) {
        throw new BadRequestError('This waitlist offer has already been completed and purchased');
      }
      if (
        existingLinkedOrder &&
        existingLinkedOrder.status === OrderStatus.PENDING &&
        existingLinkedOrder.expiresAt > now &&
        existingLinkedOrder.idempotencyKey !== (clientIdempotency || '')
      ) {
        throw new ConflictError('A checkout session is already in progress for this waitlist offer');
      }
    }
  }

  if (existingOrder) {
    return resolveExistingOrderReplay(existingOrder, input, {
      now,
      hasOfferToken: Boolean(offerToken),
      verifiedOfferId:
        verifiedOffer && verifiedOffer.orderId === existingOrder.id ? verifiedOffer.id : null,
    });
  }

  if (event.isManuallySoldOut) {
    throw new ConflictError('Tickets for this event are currently sold out.', 'EVENT_SOLD_OUT');
  }

  const requestedTierMap = new Map<string, number>();
  for (const item of items) {
    if (requestedTierMap.has(item.ticketTierId)) {
      throw new BadRequestError('Duplicate ticket tier specified in checkout request');
    }
    requestedTierMap.set(item.ticketTierId, item.quantity);
  }

  const tierIds = Array.from(requestedTierMap.keys());
  const foundTiers = event.ticketTiers.filter((t) => requestedTierMap.has(t.id));

  if (foundTiers.length !== tierIds.length) {
    throw new BadRequestError('One or more selected ticket tiers do not belong to this event');
  }

  for (const tier of foundTiers) {
    const qty = requestedTierMap.get(tier.id)!;
    const isVerifiedOfferTier = Boolean(verifiedOffer && verifiedOffer.ticketTierId === tier.id);

    if (isTicketTierHidden(tier)) {
      throw new BadRequestError(`Ticket tier '${tier.name}' is currently unavailable for purchase`);
    }

    if (isTicketTierSalesDisabled(tier)) {
      throw new BadRequestError(`Sales for '${tier.name}' are currently disabled`);
    }

    if (tier.isManuallySoldOut && !isVerifiedOfferTier) {
      throw new ConflictError(
        `Ticket tier '${tier.name}' is currently sold out.`,
        'TIER_SOLD_OUT'
      );
    }

    if (
      tier.status !== TicketTierStatus.ACTIVE &&
      !(isVerifiedOfferTier && tier.status === TicketTierStatus.SOLD_OUT)
    ) {
      throw new BadRequestError(`Ticket tier '${tier.name}' is currently unavailable for purchase`);
    }

    if (tier.salesStartAt && tier.salesStartAt > now) {
      throw new BadRequestError(`Sales for '${tier.name}' have not started yet`);
    }

    if (tier.salesEndAt && tier.salesEndAt < now) {
      throw new BadRequestError(`Sales for '${tier.name}' have concluded`);
    }

    // Preserve claimability of an already-issued valid offer if minPerOrder was later raised
    // above verifiedOffer.quantity, provided the buyer claims the full offered quantity.
    const offerExemptFromRaisedMin =
      isVerifiedOfferTier &&
      verifiedOffer.quantity < tier.minPerOrder &&
      qty === verifiedOffer.quantity;

    if (qty < tier.minPerOrder && !offerExemptFromRaisedMin) {
      throw new BadRequestError(
        `Minimum purchase for '${tier.name}' is ${tier.minPerOrder} ticket(s)`
      );
    }

    if (qty > tier.maxPerOrder) {
      throw new BadRequestError(
        `Maximum purchase for '${tier.name}' is ${tier.maxPerOrder} tickets per order`
      );
    }
  }

  const currency = foundTiers[0].currency.toUpperCase();
  if (!foundTiers.every((t) => t.currency.toUpperCase() === currency)) {
    throw new BadRequestError('All ticket tiers in a single checkout must share the same currency');
  }
  if (!isSupportedPlatformCurrency(currency)) {
    throw new BadRequestError(
      `Unsupported ticket currency '${currency}'. Only USD purchases are currently supported.`,
      'UNSUPPORTED_CURRENCY'
    );
  }

  // Enforce hold-initiation rate limits BEFORE releasing expired reservations,
  // opening inventory transactions, or creating Stripe PaymentIntents.
  // Existing-order idempotent replays return early above without consuming hold quota.
  const isPaidCart = foundTiers.some((t) => t.priceInCents > 0);
  const ipHash = rateLimitContext?.clientIp
    ? hashRateLimitIdentifier(rateLimitContext.clientIp)
    : null;

  if (isPaidCart) {
    if (authenticatedUserId) {
      await enforceRedisSlidingWindowLimit({
        key: `${PAID_CHECKOUT_HOLD_USER_PREFIX}${hashRateLimitIdentifier(authenticatedUserId)}`,
        maxRequests: PAID_CHECKOUT_HOLD_AUTH_USER_MAX,
        windowMs: CHECKOUT_RATE_LIMIT_WINDOW_MS,
        message: 'Too many paid checkout attempts. Please complete or wait for existing ticket holds to expire before starting another.',
        code: 'CHECKOUT_RATE_LIMIT',
      });
      if (ipHash) {
        await enforceRedisSlidingWindowLimit({
          key: `${PAID_CHECKOUT_HOLD_IP_PREFIX}${ipHash}`,
          maxRequests: PAID_CHECKOUT_HOLD_AUTH_IP_MAX,
          windowMs: CHECKOUT_RATE_LIMIT_WINDOW_MS,
          message: 'Too many paid checkout attempts from your network. Please wait before trying again.',
          code: 'CHECKOUT_RATE_LIMIT',
        });
      }
    } else {
      if (ipHash) {
        await enforceRedisSlidingWindowLimit({
          key: `${PAID_CHECKOUT_HOLD_IP_PREFIX}${ipHash}`,
          maxRequests: PAID_CHECKOUT_HOLD_ANON_IP_MAX,
          windowMs: CHECKOUT_RATE_LIMIT_WINDOW_MS,
          message: 'Too many paid checkout attempts from your network. Please wait before trying again.',
          code: 'CHECKOUT_RATE_LIMIT',
        });
      }
      await enforceRedisSlidingWindowLimit({
        key: `${PAID_CHECKOUT_HOLD_EMAIL_PREFIX}${hashRateLimitIdentifier(normalizeCheckoutEmail(customerEmail))}`,
        maxRequests: PAID_CHECKOUT_HOLD_ANON_EMAIL_MAX,
        windowMs: CHECKOUT_RATE_LIMIT_WINDOW_MS,
        message: 'Too many paid checkout attempts for this email address. Please wait before trying again.',
        code: 'CHECKOUT_RATE_LIMIT',
      });
    }
  } else if (ipHash) {
    await enforceRedisSlidingWindowLimit({
      key: `${FREE_CHECKOUT_HOLD_IP_PREFIX}${ipHash}`,
      maxRequests: FREE_CHECKOUT_HOLD_IP_MAX,
      windowMs: CHECKOUT_RATE_LIMIT_WINDOW_MS,
      message: 'Too many free ticket registration requests from your network. Please wait before trying again.',
      code: 'FREE_CHECKOUT_RATE_LIMIT',
    });
  }

  await releaseExpiredReservations();

  // Stripe requires session expiry to be at least 30 minutes in the future.
  // 30m + 60s buffer absorbs clock skew.
  const reservationHoldMinutes = 30;
  const expiresAt = new Date(Date.now() + (reservationHoldMinutes * 60 + 60) * 1000);
  const orderNumber = `OUT-${now.getFullYear()}-${crypto.randomInt(100_000_000, 1_000_000_000)}`;
  const orderAccessToken = `oat_${nanoid(32)}`;

  let reservationResult: {
    mode: 'FREE' | 'FREE_REPLAY' | 'STRIPE';
    order: any;
    feeBreakdown: CheckoutFeeBreakdown;
    enqueuedEmail: boolean;
    releasedWaitlistTierIds: string[];
    pendingPaidPartialRelease: {
      ticketTierId: string;
      offerId: string;
      orderId: string;
      claimedQuantity: number;
    } | null;
  };

  try {
    reservationResult = await prisma.$transaction(
      async (tx) => {
        // Guard against concurrent event cancellation or closure inside the checkout transaction
        // Canonical lock order: Event (FOR SHARE) -> TicketWaitlistOffer -> TicketTier
        const lockedEvents = await tx.$queryRaw<
          Array<{ status: EventStatus; endAt: Date; isManuallySoldOut: boolean }>
        >`
          SELECT status, "endAt", "isManuallySoldOut"
          FROM "Event"
          WHERE id = ${event.id}
          FOR SHARE
        `;
        const liveEvent = lockedEvents[0];
        const txCheckNow = new Date();
        if (!liveEvent || liveEvent.status !== EventStatus.PUBLISHED) {
          throw new BadRequestError(
            liveEvent?.status === EventStatus.CANCELLED
              ? 'This event has been cancelled and ticket sales are closed.'
              : 'Tickets can only be purchased for published events.',
            liveEvent?.status === EventStatus.CANCELLED ? 'EVENT_CANCELLED' : 'EVENT_NOT_PUBLISHED'
          );
        }
        if (liveEvent.endAt < txCheckNow) {
          throw new BadRequestError('This event has already concluded');
        }
        if (liveEvent.isManuallySoldOut) {
          throw new ConflictError(
            'Tickets for this event are currently sold out.',
            'EVENT_SOLD_OUT'
          );
        }

        // Lock waitlist offer BEFORE TicketTier to maintain canonical lock order:
        // TicketWaitlistOffer -> TicketTier (sorted id ASC)
        if (verifiedOffer) {
          const lockedOffers = await tx.$queryRaw<
            Array<{
              id: string;
              status: WaitlistOfferStatus;
              expiresAt: Date;
              orderId: string | null;
            }>
          >`
            SELECT id, status, "expiresAt", "orderId"
            FROM "TicketWaitlistOffer"
            WHERE id = ${verifiedOffer.id}
            FOR UPDATE
          `;
          const lockedOffer = lockedOffers[0];
          const lockNow = new Date();
          if (!lockedOffer) {
            throw new BadRequestError('This waitlist offer has expired or is no longer valid');
          }
          if (
            lockedOffer.status === WaitlistOfferStatus.ACCEPTED &&
            lockedOffer.orderId &&
            clientIdempotency
          ) {
            const linkedOrder = await tx.order.findUnique({
              where: { id: lockedOffer.orderId },
              include: { items: { include: { ticketTier: true } } },
            });
            if (
              linkedOrder &&
              linkedOrder.status === OrderStatus.COMPLETED &&
              linkedOrder.paymentProvider === PaymentProvider.FREE &&
              linkedOrder.idempotencyKey === clientIdempotency
            ) {
              assertIdempotentOrderMatchesInput(linkedOrder, input);
              const totalQty = linkedOrder.items.reduce((sum, item) => sum + item.quantity, 0);
              return {
                mode: 'FREE_REPLAY' as const,
                order: linkedOrder,
                feeBreakdown: calculateCheckoutFeeBreakdown(0, totalQty),
                enqueuedEmail: false,
                releasedWaitlistTierIds: [] as string[],
                pendingPaidPartialRelease: null,
              };
            }
          }
          if (
            lockedOffer.status !== WaitlistOfferStatus.PENDING ||
            lockedOffer.expiresAt < lockNow
          ) {
            throw new BadRequestError('This waitlist offer has expired or is no longer valid');
          }
          if (lockedOffer.orderId) {
            const linkedOrder = await tx.order.findUnique({
              where: { id: lockedOffer.orderId },
              select: { status: true, expiresAt: true, idempotencyKey: true },
            });
            if (linkedOrder && linkedOrder.status === OrderStatus.COMPLETED) {
              throw new BadRequestError('This waitlist offer has already been completed and purchased');
            }
            if (
              linkedOrder &&
              linkedOrder.status === OrderStatus.PENDING &&
              linkedOrder.expiresAt > lockNow &&
              linkedOrder.idempotencyKey !== (clientIdempotency || '')
            ) {
              throw new ConflictError('A checkout session is already in progress for this waitlist offer');
            }
          }
        }

        // Lock tier rows in deterministic ID order to prevent overselling and deadlocks
        const lockedTiers = await tx.$queryRaw<
          Array<{
            id: string;
            totalCapacity: number;
            soldQuantity: number;
            reservedQuantity: number;
            priceInCents: number;
            currency: string;
            name: string;
            status: TicketTierStatus;
            isHidden: boolean;
            salesDisabled: boolean;
            isManuallySoldOut: boolean;
            salesStartAt: Date | null;
            salesEndAt: Date | null;
          }>
        >`
          SELECT
            id,
            "totalCapacity",
            "soldQuantity",
            "reservedQuantity",
            "priceInCents",
            currency,
            name,
            status,
            "isHidden",
            "salesDisabled",
            "isManuallySoldOut",
            "salesStartAt",
            "salesEndAt"
          FROM "TicketTier"
          WHERE id = ANY(${tierIds})
          ORDER BY id ASC
          FOR UPDATE
        `;

        const lockedMap = new Map(lockedTiers.map((t) => [t.id, t]));
        const txNow = new Date();

        let ticketSubtotalInCents = 0;
        let totalTicketQuantity = 0;
        const orderItemsData: Array<{
          ticketTierId: string;
          quantity: number;
          unitPriceInCents: number;
          subtotalInCents: number;
        }> = [];
        const reservationData: Array<{
          ticketTierId: string;
          quantity: number;
          expiresAt: Date;
          status: ReservationStatus;
        }> = [];

        for (const item of items) {
          const locked = lockedMap.get(item.ticketTierId);
          if (!locked) {
            throw new BadRequestError(`Ticket tier '${item.ticketTierId}' not found`);
          }

          if (isTicketTierHidden(locked)) {
            throw new BadRequestError(`Ticket tier '${locked.name}' is currently unavailable for purchase`);
          }

          if (isTicketTierSalesDisabled(locked)) {
            throw new BadRequestError(`Sales for '${locked.name}' are currently disabled`);
          }

          const isOfferItem = Boolean(verifiedOffer && verifiedOffer.ticketTierId === item.ticketTierId);
          if (locked.isManuallySoldOut && !isOfferItem) {
            throw new ConflictError(
              `Ticket tier '${locked.name}' is currently sold out.`,
              'TIER_SOLD_OUT'
            );
          }

          if (
            locked.status !== TicketTierStatus.ACTIVE &&
            !(isOfferItem && locked.status === TicketTierStatus.SOLD_OUT)
          ) {
            throw new BadRequestError(`Ticket tier '${locked.name}' is currently unavailable for purchase`);
          }

          if (locked.salesStartAt && locked.salesStartAt > txNow) {
            throw new BadRequestError(`Sales for '${locked.name}' have not started yet`);
          }

          if (locked.salesEndAt && locked.salesEndAt < txNow) {
            throw new BadRequestError(`Sales for '${locked.name}' have concluded`);
          }

          const effectiveAvailable = isOfferItem
            ? locked.totalCapacity - locked.soldQuantity - locked.reservedQuantity + verifiedOffer.quantity
            : locked.totalCapacity - locked.soldQuantity - locked.reservedQuantity;

          if (effectiveAvailable < item.quantity) {
            throw new ConflictError(
              `Insufficient ticket availability for '${locked.name}'. Requested ${item.quantity}, but only ${Math.max(0, effectiveAvailable)} remaining.`
            );
          }

          const subtotalInCents = locked.priceInCents * item.quantity;
          ticketSubtotalInCents += subtotalInCents;
          totalTicketQuantity += item.quantity;

          orderItemsData.push({
            ticketTierId: item.ticketTierId,
            quantity: item.quantity,
            unitPriceInCents: locked.priceInCents,
            subtotalInCents,
          });

          reservationData.push({
            ticketTierId: item.ticketTierId,
            quantity: item.quantity,
            expiresAt,
            status: ReservationStatus.ACTIVE,
          });
        }

        const feeBreakdown = calculateCheckoutFeeBreakdown(ticketSubtotalInCents, totalTicketQuantity);

        // Strictly verify the ENTIRE order qualifies as zero-payment free checkout from authoritative DB prices.
        // Mixed free/paid carts never enter the free path.
        const allItemsAreFree =
          orderItemsData.length > 0 && orderItemsData.every((item) => item.unitPriceInCents === 0);
        const isFreeOrder =
          allItemsAreFree &&
          ticketSubtotalInCents === 0 &&
          feeBreakdown.buyerTotalInCents === 0 &&
          feeBreakdown.organizerEarningsInCents === 0 &&
          feeBreakdown.platformRevenueInCents === 0;

        if (isFreeOrder) {
          // Terminal lock in canonical hierarchy: serialize free-order burst counting across
          // all tiers of this event (and across API instances) per normalized (eventId, email).
          const normalizedBurstEmail = normalizeCheckoutEmail(customerEmail);
          const [advisoryKey1, advisoryKey2] = deriveFreeOrderBurstAdvisoryKeys(
            event.id,
            normalizedBurstEmail
          );
          await tx.$executeRaw`
            SELECT pg_advisory_xact_lock(${advisoryKey1}::int4, ${advisoryKey2}::int4)
          `;

          const burstWindowStart = new Date(txNow.getTime() - FREE_ORDER_BURST_WINDOW_MS);
          const recentFreeOrdersCount = await tx.order.count({
            where: {
              eventId: event.id,
              customerEmail: { equals: normalizedBurstEmail, mode: 'insensitive' },
              paymentProvider: PaymentProvider.FREE,
              status: OrderStatus.COMPLETED,
              createdAt: { gte: burstWindowStart },
            },
          });

          if (recentFreeOrdersCount >= FREE_ORDER_BURST_MAX_ORDERS_PER_EMAIL) {
            throw new TooManyRequestsError(
              'Too many free ticket claims for this event from your email address. Please wait before submitting another registration.',
              'FREE_CHECKOUT_RATE_LIMIT'
            );
          }

          const releasedWaitlistTierIds: string[] = [];
          const sortedOrderItems = [...orderItemsData].sort((a, b) =>
            a.ticketTierId.localeCompare(b.ticketTierId)
          );

          for (const item of sortedOrderItems) {
            const locked = lockedMap.get(item.ticketTierId)!;
            const isOfferItem = verifiedOffer && verifiedOffer.ticketTierId === item.ticketTierId;

            if (isOfferItem) {
              const releaseReservedQty = verifiedOffer.quantity;
              if (locked.reservedQuantity < releaseReservedQty) {
                console.warn('[InventoryUnderflow]', {
                  context: 'createCheckoutSessionFreeWaitlist',
                  ticketTierId: item.ticketTierId,
                  expectedReleaseQty: releaseReservedQty,
                  observedReservedQty: locked.reservedQuantity,
                  clampedReservedQty: 0,
                });
              }

              const nextReserved = Math.max(0, locked.reservedQuantity - releaseReservedQty);
              const nextSold = locked.soldQuantity + item.quantity;
              const restoreActive =
                item.quantity < verifiedOffer.quantity &&
                locked.status === TicketTierStatus.SOLD_OUT &&
                !locked.isManuallySoldOut &&
                !isTicketTierHidden(locked) &&
                !isTicketTierSalesDisabled(locked) &&
                !(locked.salesStartAt && locked.salesStartAt > txNow) &&
                !(locked.salesEndAt && locked.salesEndAt < txNow) &&
                locked.totalCapacity - nextSold - nextReserved > 0;

              await tx.ticketTier.update({
                where: { id: item.ticketTierId },
                data: {
                  reservedQuantity: nextReserved,
                  soldQuantity: { increment: item.quantity },
                  ...(restoreActive ? { status: TicketTierStatus.ACTIVE } : {}),
                },
              });

              if (item.quantity < verifiedOffer.quantity) {
                releasedWaitlistTierIds.push(item.ticketTierId);
              }
            } else {
              await tx.ticketTier.update({
                where: { id: item.ticketTierId },
                data: {
                  soldQuantity: { increment: item.quantity },
                },
              });
            }
          }

          const freeOrder = await tx.order.create({
            data: {
              orderNumber,
              userId: authenticatedUserId || null,
              eventId: event.id,
              status: OrderStatus.COMPLETED,
              paymentProvider: PaymentProvider.FREE,
              paymentReference: null,
              customerEmail: customerEmail.trim(),
              customerName,
              customerPhone: customerPhone || null,
              marketingConsent: Boolean(marketingConsent),
              marketingConsentAt: marketingConsent ? txNow : null,
              totalInCents: 0,
              currency: currency.toUpperCase(),
              platformFeeInCents: 0,
              organizerNetInCents: 0,
              checkoutPlatformFeeInCents: 0,
              checkoutServiceFeeInCents: 0,
              checkoutProcessingFeeInCents: 0,
              checkoutServiceFeePerTicketInCents: 0,
              orderAccessToken,
              idempotencyKey: finalIdempotencyKey,
              expiresAt: txNow,
              items: {
                create: orderItemsData,
              },
            },
            include: {
              items: {
                include: { ticketTier: true },
              },
            },
          });

          if (verifiedOffer) {
            await tx.ticketWaitlistOffer.update({
              where: { id: verifiedOffer.id },
              data: { orderId: freeOrder.id },
            });
          }

          const fulfillment = await fulfillOrderCompletionInTx(tx, {
            order: {
              ...freeOrder,
              event,
            },
            existingTicketCount: 0,
            linkedOffers: verifiedOffer
              ? [{ id: verifiedOffer.id, entryId: verifiedOffer.entryId }]
              : [],
            now: txNow,
          });

          return {
            mode: 'FREE' as const,
            order: freeOrder,
            feeBreakdown,
            enqueuedEmail: fulfillment.enqueuedEmail,
            releasedWaitlistTierIds,
            pendingPaidPartialRelease: null,
          };
        }

        // Paid checkout reservation updates (in locked tier ID order)
        // Enforce Stripe's USD minimum payable amount before mutating inventory or calling Stripe.
        if (
          feeBreakdown.buyerTotalInCents <= 0 ||
          (currency === 'USD' && feeBreakdown.buyerTotalInCents < STRIPE_MIN_USD_CHARGE_CENTS)
        ) {
          throw new BadRequestError(
            `Paid checkout total must be at least $${(STRIPE_MIN_USD_CHARGE_CENTS / 100).toFixed(2)} USD to process payment.`,
            'PAYMENT_AMOUNT_BELOW_MINIMUM'
          );
        }

        let pendingPaidPartialItem: { ticketTierId: string; claimedQuantity: number } | null = null;
        for (const item of [...orderItemsData].sort((a, b) =>
          a.ticketTierId.localeCompare(b.ticketTierId)
        )) {
          const isOfferItem = Boolean(verifiedOffer && verifiedOffer.ticketTierId === item.ticketTierId);
          // Waitlist tickets are already held in reservedQuantity.
          // Preserve the full original offer reservation while Stripe PaymentIntent creation
          // and DB attachment are in progress; release any unused difference strictly after
          // PaymentIntent attachment succeeds so Stripe failure rollbacks can never over-reserve.
          if (isOfferItem) {
            if (item.quantity < verifiedOffer.quantity) {
              pendingPaidPartialItem = {
                ticketTierId: item.ticketTierId,
                claimedQuantity: item.quantity,
              };
            }
          } else {
            await tx.ticketTier.update({
              where: { id: item.ticketTierId },
              data: {
                reservedQuantity: {
                  increment: item.quantity,
                },
              },
            });
          }
        }

        const order = await tx.order.create({
          data: {
            orderNumber,
            userId: authenticatedUserId || null,
            eventId: event.id,
            status: OrderStatus.PENDING,
            customerEmail,
            customerName,
            customerPhone: customerPhone || null,
            marketingConsent: Boolean(marketingConsent),
            marketingConsentAt: marketingConsent ? new Date() : null,
            totalInCents: feeBreakdown.buyerTotalInCents,
            currency: currency.toUpperCase(),
            platformFeeInCents: feeBreakdown.buyerTotalInCents - feeBreakdown.organizerEarningsInCents,
            organizerNetInCents: feeBreakdown.organizerEarningsInCents,
            checkoutPlatformFeeInCents: feeBreakdown.platformFeeInCents,
            checkoutServiceFeeInCents: feeBreakdown.serviceFeeInCents,
            checkoutProcessingFeeInCents: feeBreakdown.processingFeeInCents,
            checkoutServiceFeePerTicketInCents:
              feeBreakdown.totalTicketQuantity > 0 ? SERVICE_FEE_CENTS : 0,
            orderAccessToken,
            idempotencyKey: finalIdempotencyKey,
            expiresAt,
            items: {
              create: orderItemsData,
            },
            reservations: {
              create: reservationData,
            },
          },
          include: {
            items: {
              include: { ticketTier: true },
            },
          },
        });

        if (verifiedOffer) {
          await tx.ticketWaitlistOffer.update({
            where: { id: verifiedOffer.id },
            data: { orderId: order.id },
          });
        }

        return {
          mode: 'STRIPE' as const,
          order,
          feeBreakdown,
          enqueuedEmail: false,
          releasedWaitlistTierIds: [] as string[],
          pendingPaidPartialRelease:
            pendingPaidPartialItem && verifiedOffer
              ? {
                  ticketTierId: pendingPaidPartialItem.ticketTierId,
                  offerId: verifiedOffer.id,
                  orderId: order.id,
                  claimedQuantity: pendingPaidPartialItem.claimedQuantity,
                }
              : null,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 10000,
      }
    );
  } catch (error) {
    if (isIdempotencyUniqueViolation(error) && clientIdempotency) {
      const concurrentOrder = await prisma.order.findUnique({
        where: { idempotencyKey: finalIdempotencyKey },
        include: { items: { include: { ticketTier: true } } },
      });

      if (concurrentOrder) {
        return resolveExistingOrderReplay(concurrentOrder, input, {
          now: new Date(),
          hasOfferToken: Boolean(offerToken),
          verifiedOfferId:
            verifiedOffer && verifiedOffer.orderId === concurrentOrder.id
              ? verifiedOffer.id
              : null,
        });
      }
    }

    if (
      error instanceof ConflictError ||
      error instanceof BadRequestError ||
      error instanceof TooManyRequestsError ||
      error instanceof ForbiddenError ||
      error instanceof NotFoundError ||
      error instanceof ServiceUnavailableError
    ) {
      throw error;
    }
    console.error('Reservation transaction failed:', summarizeSafeErrorForLog(error));
    throw new BadRequestError('Could not secure ticket reservation. Please try again.');
  }

  if (reservationResult.mode === 'FREE_REPLAY') {
    return buildFreeCheckoutResult(reservationResult.order, reservationResult.feeBreakdown);
  }

  if (reservationResult.mode === 'FREE') {
    if (reservationResult.enqueuedEmail) {
      triggerEmailOutboxDispatch();
    }
    const uniqueFreeWaitlistTiers = Array.from(
      new Set(reservationResult.releasedWaitlistTierIds)
    ).sort();
    for (const tierId of uniqueFreeWaitlistTiers) {
      await processWaitlistForTier(tierId).catch((err) => {
        console.error(`Error advancing waitlist after free waitlist partial claim for tier ${tierId}:`, summarizeSafeErrorForLog(err));
      });
    }
    return buildFreeCheckoutResult(reservationResult.order, reservationResult.feeBreakdown);
  }

  const createdOrder = reservationResult.order;
  const createdFeeBreakdown = reservationResult.feeBreakdown;
  let createdPaymentIntentId: string | null = null;
  let createdPaymentIntentClientSecret: string | null = null;

  try {
    const paymentIntent = await stripe.paymentIntents.create(
      {
        amount: createdOrder.totalInCents,
        currency: createdOrder.currency.toLowerCase(),
        description: `Outside.vip Passes - ${event.title} (${createdOrder.orderNumber})`,
        metadata: {
          orderId: createdOrder.id,
          orderNumber: createdOrder.orderNumber,
          eventId: event.id,
          orderAccessToken,
          ticketSubtotalInCents: createdFeeBreakdown?.ticketSubtotalInCents.toString() || '0',
          platformFeeInCents: createdFeeBreakdown?.platformFeeInCents.toString() || '0',
          serviceFeeInCents: createdFeeBreakdown?.serviceFeeInCents.toString() || '0',
          processingFeeInCents: createdFeeBreakdown?.processingFeeInCents.toString() || '0',
        },
        receipt_email: customerEmail,
        payment_method_types: ['card'],
      },
      {
        idempotencyKey: `stripe_pi_${finalIdempotencyKey}`,
      }
    );

    createdPaymentIntentId = paymentIntent.id;
    createdPaymentIntentClientSecret = paymentIntent.client_secret;

    if (!paymentIntent.client_secret) {
      throw new Error('Stripe PaymentIntent client secret missing in provider response');
    }

    let attachedRef: { count: number };
    try {
      attachedRef = await prisma.order.updateMany({
        where: {
          id: createdOrder.id,
          OR: [
            { paymentReference: null },
            { paymentReference: paymentIntent.id },
          ],
        },
        data: { paymentReference: paymentIntent.id },
      });
    } catch (attachError) {
      if (isPaymentReferenceUniqueViolation(attachError)) {
        console.error('[Checkout][PaymentReferenceConflict]', {
          orderId: createdOrder.id,
          orderNumber: createdOrder.orderNumber,
          reason: 'UNIQUE_CONSTRAINT_VIOLATION',
        });
        throw new ConflictError(
          'Order already has a conflicting payment reference.',
          'PAYMENT_REFERENCE_CONFLICT'
        );
      }
      throw attachError;
    }

    if (attachedRef.count !== 1) {
      const currentOrder = await prisma.order.findUnique({
        where: { id: createdOrder.id },
        select: { paymentReference: true },
      });
      console.error('[Checkout][PaymentReferenceConflict]', {
        orderId: createdOrder.id,
        orderNumber: createdOrder.orderNumber,
        existingPaymentReference: currentOrder?.paymentReference ?? null,
        attemptedPaymentReference: paymentIntent.id,
      });
      throw new ConflictError(
        'Order already has a conflicting payment reference.',
        'PAYMENT_REFERENCE_CONFLICT'
      );
    }
  } catch (stripeError) {
    console.error('Stripe PaymentIntent creation/attachment failed; initiating reservation rollback:', summarizeSafeErrorForLog(stripeError, [orderAccessToken]));

    // If Stripe already created a PaymentIntent but DB attachment failed, best-effort cancel
    // the unattached PaymentIntent so it cannot be orphaned or confirmed without a DB order.
    if (createdPaymentIntentId && typeof stripe?.paymentIntents?.cancel === 'function') {
      await stripe.paymentIntents.cancel(createdPaymentIntentId).catch((cancelErr) => {
        console.error(
          `[Checkout][OrphanedPaymentIntentCancelFailed] paymentIntentId=${createdPaymentIntentId} orderId=${createdOrder.id}:`,
          summarizeSafeErrorForLog(cancelErr)
        );
      });
    }

    // Roll back reservations on payment setup failure using canonical lock order:
    // Order (FOR UPDATE) -> TicketReservation (ACTIVE FOR UPDATE) -> TicketWaitlistOffer (FOR UPDATE) -> TicketTier (sorted id ASC FOR UPDATE)
    const rollbackResult = await prisma.$transaction(async (tx) => {
      const lockedOrders = await tx.$queryRaw<
        Array<{ id: string; status: OrderStatus }>
      >`
        SELECT id, status
        FROM "Order"
        WHERE id = ${createdOrder.id}
        FOR UPDATE
      `;
      const lockedOrder = lockedOrders[0];
      if (!lockedOrder || lockedOrder.status !== OrderStatus.PENDING) {
        return { cancelled: false, releasedTierIds: [] as string[] };
      }

      const activeReservations = await tx.$queryRaw<
        Array<{ id: string; ticketTierId: string; quantity: number }>
      >`
        SELECT id, "ticketTierId", quantity
        FROM "TicketReservation"
        WHERE "orderId" = ${createdOrder.id}
          AND status = 'ACTIVE'::"ReservationStatus"
        ORDER BY id ASC
        FOR UPDATE
      `;

      let restoredOfferToUnlinked = false;
      if (verifiedOffer) {
        const lockedOffers = await tx.$queryRaw<
          Array<{ id: string; status: WaitlistOfferStatus; orderId: string | null }>
        >`
          SELECT id, status, "orderId"
          FROM "TicketWaitlistOffer"
          WHERE id = ${verifiedOffer.id}
          FOR UPDATE
        `;
        const lockedOffer = lockedOffers[0];
        if (
          lockedOffer &&
          lockedOffer.status === WaitlistOfferStatus.PENDING &&
          lockedOffer.orderId === createdOrder.id
        ) {
          await tx.ticketWaitlistOffer.updateMany({
            where: {
              id: verifiedOffer.id,
              status: WaitlistOfferStatus.PENDING,
              orderId: createdOrder.id,
            },
            data: { orderId: null },
          });
          restoredOfferToUnlinked = true;
        }
      }

      // Because paid partial claims preserve the full offer hold until PaymentIntent attachment
      // succeeds, unlinking the offer requires delta = 0 (no re-addition that could over-reserve).
      const tierDeltaMap = new Map<string, number>();
      const releasedTierSet = new Set<string>();

      for (const res of activeReservations) {
        if (!verifiedOffer || verifiedOffer.ticketTierId !== res.ticketTierId) {
          tierDeltaMap.set(res.ticketTierId, (tierDeltaMap.get(res.ticketTierId) || 0) - res.quantity);
          releasedTierSet.add(res.ticketTierId);
        } else if (!restoredOfferToUnlinked) {
          tierDeltaMap.set(res.ticketTierId, (tierDeltaMap.get(res.ticketTierId) || 0) - res.quantity);
          releasedTierSet.add(res.ticketTierId);
        }
      }

      const sortedTierIds = Array.from(tierDeltaMap.keys()).sort();
      if (sortedTierIds.length > 0) {
        const lockedTiers = await tx.$queryRaw<
          Array<{
            id: string;
            totalCapacity: number;
            soldQuantity: number;
            reservedQuantity: number;
            status: TicketTierStatus;
            isHidden: boolean;
            salesDisabled: boolean;
            isManuallySoldOut: boolean;
            salesStartAt: Date | null;
            salesEndAt: Date | null;
          }>
        >`
          SELECT
            id,
            "totalCapacity",
            "soldQuantity",
            "reservedQuantity",
            status,
            "isHidden",
            "salesDisabled",
            "isManuallySoldOut",
            "salesStartAt",
            "salesEndAt"
          FROM "TicketTier"
          WHERE id = ANY(${sortedTierIds})
          ORDER BY id ASC
          FOR UPDATE
        `;
        const lockedTierMap = new Map(lockedTiers.map((t) => [t.id, t]));
        const rollbackNow = new Date();

        for (const tierId of sortedTierIds) {
          const delta = tierDeltaMap.get(tierId) || 0;
          const lockedTier = lockedTierMap.get(tierId);
          if (!lockedTier || delta === 0) continue;

          if (delta < 0 && lockedTier.reservedQuantity < Math.abs(delta)) {
            console.warn('[InventoryUnderflow]', {
              context: 'createCheckoutSessionRollback',
              ticketTierId: tierId,
              expectedReleaseQty: Math.abs(delta),
              observedReservedQty: lockedTier.reservedQuantity,
              clampedReservedQty: 0,
            });
          }

          const maxSafeReserved = Math.max(0, lockedTier.totalCapacity - lockedTier.soldQuantity);
          const nextReserved = Math.min(
            maxSafeReserved,
            Math.max(0, lockedTier.reservedQuantity + delta)
          );
          const restoreActive =
            delta < 0 &&
            lockedTier.status === TicketTierStatus.SOLD_OUT &&
            !lockedTier.isManuallySoldOut &&
            !isTicketTierHidden(lockedTier) &&
            !isTicketTierSalesDisabled(lockedTier) &&
            !(lockedTier.salesStartAt && lockedTier.salesStartAt > rollbackNow) &&
            !(lockedTier.salesEndAt && lockedTier.salesEndAt < rollbackNow) &&
            lockedTier.totalCapacity - lockedTier.soldQuantity - nextReserved > 0;

          await tx.ticketTier.update({
            where: { id: tierId },
            data: {
              reservedQuantity: nextReserved,
              ...(restoreActive ? { status: TicketTierStatus.ACTIVE } : {}),
            },
          });
        }
      }

      if (activeReservations.length > 0) {
        await tx.ticketReservation.updateMany({
          where: {
            id: { in: activeReservations.map((r) => r.id) },
            status: ReservationStatus.ACTIVE,
          },
          data: { status: ReservationStatus.RELEASED },
        });
      }

      await tx.order.updateMany({
        where: {
          id: createdOrder.id,
          status: OrderStatus.PENDING,
        },
        data: { status: OrderStatus.CANCELLED },
      });

      return { cancelled: true, releasedTierIds: Array.from(releasedTierSet).sort() };
    });

    if (rollbackResult.cancelled) {
      for (const tierId of rollbackResult.releasedTierIds) {
        processWaitlistForTier(tierId).catch(() => {});
      }
    }

    if (
      stripeError instanceof ConflictError &&
      stripeError.code === 'PAYMENT_REFERENCE_CONFLICT'
    ) {
      throw stripeError;
    }

    throw new BadRequestError('Payment provider session creation failed. Your reservation was safely released.');
  }

  // Strictly AFTER Stripe PaymentIntent creation AND DB attachment succeeded:
  // idempotently release the unused portion of a paid partial waitlist offer, restore
  // SOLD_OUT -> ACTIVE when genuine capacity remains, and advance the FIFO waitlist post-commit.
  // Never roll back the attached PaymentIntent if this post-attachment release encounters an error.
  if (reservationResult.pendingPaidPartialRelease && createdPaymentIntentId) {
    const partial = reservationResult.pendingPaidPartialRelease;
    try {
      const partialReleaseResult = await prisma.$transaction(
        async (tx) => {
          // Canonical lock order: Order -> TicketWaitlistOffer -> TicketTier
          const lockedOrders = await tx.$queryRaw<
            Array<{ id: string; status: OrderStatus; paymentReference: string | null }>
          >`
            SELECT id, status, "paymentReference"
            FROM "Order"
            WHERE id = ${partial.orderId}
            FOR UPDATE
          `;
          const lockedOrder = lockedOrders[0];
          if (
            !lockedOrder ||
            lockedOrder.status !== OrderStatus.PENDING ||
            lockedOrder.paymentReference !== createdPaymentIntentId
          ) {
            return { released: false };
          }

          const lockedOffers = await tx.$queryRaw<
            Array<{
              id: string;
              status: WaitlistOfferStatus;
              orderId: string | null;
              quantity: number;
            }>
          >`
            SELECT id, status, "orderId", quantity
            FROM "TicketWaitlistOffer"
            WHERE id = ${partial.offerId}
            FOR UPDATE
          `;
          const lockedOffer = lockedOffers[0];
          if (
            !lockedOffer ||
            lockedOffer.status !== WaitlistOfferStatus.PENDING ||
            lockedOffer.orderId !== partial.orderId ||
            lockedOffer.quantity <= partial.claimedQuantity
          ) {
            return { released: false };
          }

          const diff = lockedOffer.quantity - partial.claimedQuantity;
          const lockedTiers = await tx.$queryRaw<
            Array<{
              id: string;
              totalCapacity: number;
              soldQuantity: number;
              reservedQuantity: number;
              status: TicketTierStatus;
              isHidden: boolean;
              salesDisabled: boolean;
              isManuallySoldOut: boolean;
              salesStartAt: Date | null;
              salesEndAt: Date | null;
            }>
          >`
            SELECT
              id,
              "totalCapacity",
              "soldQuantity",
              "reservedQuantity",
              status,
              "isHidden",
              "salesDisabled",
              "isManuallySoldOut",
              "salesStartAt",
              "salesEndAt"
            FROM "TicketTier"
            WHERE id = ${partial.ticketTierId}
            FOR UPDATE
          `;
          const lockedTier = lockedTiers[0];
          if (!lockedTier) {
            return { released: false };
          }

          const releaseNow = new Date();
          const nextReserved = Math.max(0, lockedTier.reservedQuantity - diff);
          const restoreActive =
            lockedTier.status === TicketTierStatus.SOLD_OUT &&
            !lockedTier.isManuallySoldOut &&
            !isTicketTierHidden(lockedTier) &&
            !isTicketTierSalesDisabled(lockedTier) &&
            !(lockedTier.salesStartAt && lockedTier.salesStartAt > releaseNow) &&
            !(lockedTier.salesEndAt && lockedTier.salesEndAt < releaseNow) &&
            lockedTier.totalCapacity - lockedTier.soldQuantity - nextReserved > 0;

          await tx.ticketTier.update({
            where: { id: partial.ticketTierId },
            data: {
              reservedQuantity: nextReserved,
              ...(restoreActive ? { status: TicketTierStatus.ACTIVE } : {}),
            },
          });

          // Shrink offer.quantity to claimedQuantity inside the same lock so retries
          // can never double-release the unused difference.
          await tx.ticketWaitlistOffer.update({
            where: { id: partial.offerId },
            data: { quantity: partial.claimedQuantity },
          });

          return { released: true };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 10000,
        }
      );

      if (partialReleaseResult.released) {
        await processWaitlistForTier(partial.ticketTierId).catch((err) => {
          console.error(
            `Error advancing waitlist after paid waitlist partial claim for tier ${partial.ticketTierId}:`,
            summarizeSafeErrorForLog(err)
          );
        });
      }
    } catch (partialReleaseErr) {
      console.error(
        `[Checkout][PartialWaitlistReleaseDeferred] orderId=${partial.orderId} offerId=${partial.offerId}:`,
        summarizeSafeErrorForLog(partialReleaseErr)
      );
    }
  }

  return {
    orderNumber: createdOrder.orderNumber,
    orderAccessToken,
    status: createdOrder.status,
    paymentProvider: createdOrder.paymentProvider,
    isFreeOrder: false,
    clientSecret: createdPaymentIntentClientSecret,
    publishableKey: env.STRIPE_PUBLISHABLE_KEY,
    totalInCents: createdOrder.totalInCents,
    currency: createdOrder.currency,
    expiresAt: expiresAt.toISOString(),
    breakdown: createdFeeBreakdown || undefined,
  };
}
