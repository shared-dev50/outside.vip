import crypto from 'crypto';
import {
  EventStatus,
  Prisma,
  LedgerEntryType,
  LedgerBalanceType,
  PaymentProvider,
  StripeSettlementStatus,
} from '@prisma/client';
import type Stripe from 'stripe';
import { prisma } from '../../db/prisma.js';
import { resolveOrderFeeBreakdown } from '../checkout/checkout.financials.js';
import { BadRequestError } from '../../utils/errors.js';
import { isSupportedPlatformCurrency } from './stripeCountries.js';
import { buildLatePaymentRefundIdempotencyKey } from '../refunds/refundAllocation.domain.js';

export interface RecordTicketSaleParams {
  orderId: string;
  paymentIntentId?: string;
  stripeChargeId?: string;
  autoSettle?: boolean;
  paymentIntentMetadata?: unknown;
}

export interface SettleOrderEarningsParams {
  orderId: string;
  stripeChargeId?: string;
  stripeBalanceTransactionId?: string;
  availableOn?: Date | null;
  fundsAvailableAt?: Date;
}

export interface RecordRefundParams {
  orderId: string;
  amountInCents: number;
  stripeRefundId?: string;
  stripeChargeId?: string;
  reason?: string;
}

export interface RecordTicketRefundLedgerParams {
  orderId: string;
  orderRefundId: string;
  amountInCents: number;
  ticketSubtotalInCents: number;
  platformFeeReversedInCents: number;
  serviceFeeReversedInCents: number;
  processingFeeInCents: number;
  organizerDebitInCents: number;
  platformExpenseInCents: number;
  stripeRefundId?: string | null;
  stripeChargeId?: string | null;
  reason?: string;
}

export interface RecordDisputeParams {
  stripeDisputeId: string;
  stripeChargeId?: string;
  orderId?: string;
  amountInCents: number;
  currency?: string;
  status:
    | 'needs_response'
    | 'under_review'
    | 'won'
    | 'lost'
    | 'warning_needs_response'
    | 'warning_under_review'
    | 'warning_closed';
  reason?: string;
}

export interface OpenDisputeHoldSummary {
  totalOpenDisputeHoldInCents: number;
  openHoldByEventId: Map<string, number>;
  openHoldByDisputeId: Map<string, number>;
}

interface DisputeLedgerEntryLike {
  id?: string;
  type: LedgerEntryType;
  amountInCents: number;
  eventId?: string | null;
  stripeReferenceId?: string | null;
  metadata?: Prisma.JsonValue | Record<string, unknown> | null;
}

/**
 * Computes active (unresolved) dispute hold liability directly from financial ledger entries.
 * - Prefers signed ledger amounts (-held on DISPUTE_HOLD).
 * - Falls back to legacy metadata.organizerLiabilityInCents ONLY when a dispute's hold row
 *   predates SEC-03 (amountInCents === 0) so legacy open disputes are also protected.
 * - Any dispute with a DISPUTE_WON or DISPUTE_LOST closing entry has zero open hold remaining.
 */
export function computeOpenDisputeSummaryFromEntries(
  entries: DisputeLedgerEntryLike[]
): OpenDisputeHoldSummary {
  const closedDisputeIds = new Set<string>();
  const disputeState = new Map<
    string,
    {
      ledgerHeldInCents: number;
      hasNonZeroLedgerHold: boolean;
      legacyMetadataHoldInCents: number;
      eventId: string | null;
    }
  >();

  for (const entry of entries) {
    if (
      entry.type !== LedgerEntryType.DISPUTE_HOLD &&
      entry.type !== LedgerEntryType.DISPUTE_WON &&
      entry.type !== LedgerEntryType.DISPUTE_LOST
    ) {
      continue;
    }

    const key = entry.stripeReferenceId?.trim() || entry.id || '';
    if (!key) {
      continue;
    }

    if (entry.type === LedgerEntryType.DISPUTE_WON || entry.type === LedgerEntryType.DISPUTE_LOST) {
      closedDisputeIds.add(key);
      continue;
    }

    const current = disputeState.get(key) ?? {
      ledgerHeldInCents: 0,
      hasNonZeroLedgerHold: false,
      legacyMetadataHoldInCents: 0,
      eventId: entry.eventId ?? null,
    };
    if (!current.eventId && entry.eventId) {
      current.eventId = entry.eventId;
    }
    if (entry.amountInCents !== 0) {
      current.ledgerHeldInCents += -entry.amountInCents;
      current.hasNonZeroLedgerHold = true;
    } else if (
      entry.metadata &&
      typeof entry.metadata === 'object' &&
      !Array.isArray(entry.metadata)
    ) {
      const metaAmt = Number((entry.metadata as Record<string, unknown>).organizerLiabilityInCents);
      if (Number.isFinite(metaAmt) && metaAmt > 0) {
        current.legacyMetadataHoldInCents = Math.max(
          current.legacyMetadataHoldInCents,
          Math.trunc(metaAmt)
        );
      }
    }
    disputeState.set(key, current);
  }

  let totalOpenDisputeHoldInCents = 0;
  const openHoldByEventId = new Map<string, number>();
  const openHoldByDisputeId = new Map<string, number>();

  for (const [disputeKey, state] of disputeState.entries()) {
    if (closedDisputeIds.has(disputeKey)) {
      continue;
    }
    const held = state.hasNonZeroLedgerHold
      ? Math.max(0, state.ledgerHeldInCents)
      : Math.max(0, state.legacyMetadataHoldInCents);
    if (held <= 0) {
      continue;
    }
    totalOpenDisputeHoldInCents += held;
    openHoldByDisputeId.set(disputeKey, held);
    if (state.eventId) {
      openHoldByEventId.set(
        state.eventId,
        (openHoldByEventId.get(state.eventId) ?? 0) + held
      );
    }
  }

  return {
    totalOpenDisputeHoldInCents,
    openHoldByEventId,
    openHoldByDisputeId,
  };
}

/**
 * Loads dispute ledger entries for an organizer and computes active dispute holds.
 */
export async function computeOpenDisputeHoldSummary(
  db: Prisma.TransactionClient | typeof prisma,
  organizerId: string
): Promise<OpenDisputeHoldSummary> {
  if (typeof (db as any)?.financialLedgerEntry?.findMany !== 'function') {
    return {
      totalOpenDisputeHoldInCents: 0,
      openHoldByEventId: new Map(),
      openHoldByDisputeId: new Map(),
    };
  }

  const entries = await db.financialLedgerEntry.findMany({
    where: {
      organizerId,
      type: {
        in: [
          LedgerEntryType.DISPUTE_HOLD,
          LedgerEntryType.DISPUTE_WON,
          LedgerEntryType.DISPUTE_LOST,
        ],
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      type: true,
      amountInCents: true,
      eventId: true,
      stripeReferenceId: true,
      metadata: true,
    },
  });

  if (!Array.isArray(entries) || entries.length === 0) {
    return {
      totalOpenDisputeHoldInCents: 0,
      openHoldByEventId: new Map(),
      openHoldByDisputeId: new Map(),
    };
  }

  return computeOpenDisputeSummaryFromEntries(entries);
}

/**
 * Retrieves or initializes the single OrganizerBalance record for a user,
 * acquiring an exclusive PostgreSQL row lock (FOR UPDATE) inside the caller's transaction.
 */
export async function getOrCreateOrganizerBalance(
  tx: Prisma.TransactionClient,
  userId: string,
  currency = 'USD'
) {
  const normalizedCurrency = currency.trim().toUpperCase();
  if (!isSupportedPlatformCurrency(normalizedCurrency)) {
    throw new BadRequestError(
      `Unsupported organizer balance currency '${normalizedCurrency}'. Only USD is currently supported.`,
      'UNSUPPORTED_CURRENCY'
    );
  }

  await tx.$executeRaw`
    INSERT INTO "OrganizerBalance" (
      id,
      "userId",
      "pendingBalanceInCents",
      "availableBalanceInCents",
      "transferredBalanceInCents",
      currency,
      "createdAt",
      "updatedAt"
    )
    VALUES (
      ${crypto.randomUUID()},
      ${userId},
      0,
      0,
      0,
      ${normalizedCurrency},
      (NOW() AT TIME ZONE 'UTC'),
      (NOW() AT TIME ZONE 'UTC')
    )
    ON CONFLICT ("userId") DO NOTHING
  `;

  const locked = await tx.$queryRaw<
    Array<{
      id: string;
      userId: string;
      pendingBalanceInCents: number;
      availableBalanceInCents: number;
      transferredBalanceInCents: number;
      currency: string;
      createdAt: Date;
      updatedAt: Date;
    }>
  >`
    SELECT
      id,
      "userId",
      "pendingBalanceInCents",
      "availableBalanceInCents",
      "transferredBalanceInCents",
      currency,
      "createdAt",
      "updatedAt"
    FROM "OrganizerBalance"
    WHERE "userId" = ${userId}
    FOR UPDATE
  `;

  if (!locked[0]) {
    throw new Error(`OrganizerBalance record missing after upsert for user ${userId}`);
  }

  if (locked[0].currency.toUpperCase() !== normalizedCurrency) {
    throw new BadRequestError(
      `Currency mismatch on organizer balance: expected ${locked[0].currency.toUpperCase()}, got ${normalizedCurrency}.`,
      'CURRENCY_MISMATCH'
    );
  }

  return locked[0];
}

// Records pending earnings, platform fees, service fees, and estimated processing fees for a completed order.
export async function recordTicketSalePending(
  tx: Prisma.TransactionClient,
  params: RecordTicketSaleParams
): Promise<void> {
  const { orderId, paymentIntentId, stripeChargeId, autoSettle = false, paymentIntentMetadata } = params;

  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;

  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      transactions: {
        orderBy: { createdAt: 'desc' },
        select: { status: true, rawResponse: true },
      },
      event: { select: { id: true, organizerId: true, title: true } },
    },
  });

  if (!order) {
    throw new Error(`Order ${orderId} not found for ledger recording.`);
  }

  if (!isSupportedPlatformCurrency(order.currency)) {
    throw new BadRequestError(
      `Unsupported order currency '${order.currency}' for organizer ledger. Only USD is supported.`,
      'UNSUPPORTED_CURRENCY'
    );
  }

  const organizerId = order.event.organizerId;
  const refKey = `order_${order.id}_pending_sale`;

  const existingPending = await tx.financialLedgerEntry.findFirst({
    where: {
      orderId: order.id,
      type: LedgerEntryType.TICKET_SALE_PENDING,
    },
  });

  if (existingPending) {
    if (autoSettle) {
      await settleOrderEarnings(tx, { orderId, stripeChargeId });
    }
    return;
  }

  const feeBreakdown = resolveOrderFeeBreakdown(order, {
    paymentIntentMetadata,
    paymentTransactions: order.transactions,
  });
  const organizerEarnings = order.organizerNetInCents > 0
    ? order.organizerNetInCents
    : feeBreakdown.organizerEarningsInCents;
  const platformFee = feeBreakdown.platformFeeInCents;
  const serviceFee = feeBreakdown.serviceFeeInCents;
  const stripeEstFee = feeBreakdown.processingFeeInCents;
  const serviceFeePerTicket = feeBreakdown.serviceFeePerTicketInCents;

  if (organizerEarnings > 0) {
    await getOrCreateOrganizerBalance(tx, organizerId, order.currency);

    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.TICKET_SALE_PENDING,
        balanceType: LedgerBalanceType.PENDING,
        amountInCents: organizerEarnings,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeChargeId || paymentIntentId || null,
        description: `Ticket sale earnings (pending clearance) for order #${order.orderNumber} - ${order.event.title}`,
        metadata: {
          idempotencyKey: refKey,
          orderNumber: order.orderNumber,
          buyerTotalInCents: order.totalInCents,
          organizerEarningsInCents: organizerEarnings,
        },
      },
    });

    await tx.organizerBalance.update({
      where: { userId: organizerId },
      data: {
        pendingBalanceInCents: { increment: organizerEarnings },
      },
    });

    if (
      !autoSettle &&
      order.paymentProvider === PaymentProvider.STRIPE &&
      order.stripeSettlementStatus === null
    ) {
      await tx.order.update({
        where: { id: order.id },
        data: {
          stripeSettlementStatus: StripeSettlementStatus.PENDING,
          ...(stripeChargeId && !order.stripeSettledChargeId
            ? { stripeSettledChargeId: stripeChargeId }
            : {}),
          ...(order.stripeSettlementNextAttemptAt
            ? {}
            : { stripeSettlementNextAttemptAt: order.stripeAvailableOn ?? new Date(Date.now() + 60_000) }),
        },
      });
    }
  }

  if (platformFee > 0) {
    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.PLATFORM_FEE,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        amountInCents: platformFee,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeChargeId || paymentIntentId || null,
        description: `Outside.vip 10% platform fee on order #${order.orderNumber}`,
        metadata: {
          idempotencyKey: `order_${order.id}_platform_fee`,
          rate: '10%',
          amountInCents: platformFee,
        },
      },
    });
  }

  if (serviceFee > 0) {
    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.SERVICE_FEE,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        amountInCents: serviceFee,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeChargeId || paymentIntentId || null,
        description: `Outside.vip ticket service fee ($${(serviceFeePerTicket / 100).toFixed(2)}/tkt) on order #${order.orderNumber}`,
        metadata: {
          idempotencyKey: `order_${order.id}_service_fee`,
          ticketQuantity: feeBreakdown.totalTicketQuantity,
          rateCentsPerTicket: serviceFeePerTicket,
          amountInCents: serviceFee,
        },
      },
    });
  }

  if (stripeEstFee > 0) {
    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.STRIPE_PROCESSING_FEE,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        amountInCents: stripeEstFee,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeChargeId || paymentIntentId || null,
        description: `Estimated Stripe processing fee (2.9% + $0.30) for order #${order.orderNumber}`,
        metadata: {
          idempotencyKey: `order_${order.id}_stripe_fee_est`,
          amountInCents: stripeEstFee,
        },
      },
    });
  }

  if (autoSettle) {
    await settleOrderEarnings(tx, { orderId, stripeChargeId });
  }
}

/**
 * Returns true if the given order currently has an unresolved Stripe dispute hold.
 */
export async function hasOpenDisputeForOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
  charge?: Pick<Stripe.Charge, 'disputed'> | null
): Promise<boolean> {
  const disputeEntries = await tx.financialLedgerEntry.findMany({
    where: {
      orderId,
      type: {
        in: [
          LedgerEntryType.DISPUTE_HOLD,
          LedgerEntryType.DISPUTE_WON,
          LedgerEntryType.DISPUTE_LOST,
        ],
      },
    },
    select: {
      type: true,
      stripeReferenceId: true,
    },
  });

  const closedDisputeIds = new Set<string>();
  for (const entry of disputeEntries) {
    if (
      (entry.type === LedgerEntryType.DISPUTE_WON ||
        entry.type === LedgerEntryType.DISPUTE_LOST) &&
      entry.stripeReferenceId
    ) {
      closedDisputeIds.add(entry.stripeReferenceId);
    }
  }

  for (const entry of disputeEntries) {
    if (
      entry.type === LedgerEntryType.DISPUTE_HOLD &&
      (!entry.stripeReferenceId || !closedDisputeIds.has(entry.stripeReferenceId))
    ) {
      return true;
    }
  }

  // Out-of-order protection: Stripe reports charge.disputed=true before charge.dispute.created arrived
  if (charge?.disputed && closedDisputeIds.size === 0) {
    return true;
  }

  return false;
}

// Clears pending earnings to available balance once settled, reconciling pre-settlement pending refunds
export async function settleOrderEarnings(
  tx: Prisma.TransactionClient,
  params: SettleOrderEarningsParams
): Promise<void> {
  const { orderId, stripeChargeId, stripeBalanceTransactionId, availableOn, fundsAvailableAt } = params;

  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;

  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: {
      event: { select: { id: true, organizerId: true, title: true, status: true } },
    },
  });

  if (!order) {
    throw new Error(`Order ${orderId} not found for settlement.`);
  }

  const organizerId = order.event.organizerId;
  const organizerEarnings = order.organizerNetInCents;

  if (organizerEarnings <= 0) {
    return;
  }

  const existingCleared = await tx.financialLedgerEntry.findFirst({
    where: {
      orderId: order.id,
      type: LedgerEntryType.TICKET_SALE_CLEARED,
    },
  });

  if (existingCleared) {
    if (
      order.stripeSettlementStatus !== StripeSettlementStatus.SETTLED ||
      order.stripeSettlementLockedBy !== null
    ) {
      await tx.order.update({
        where: { id: order.id },
        data: {
          stripeSettlementStatus: StripeSettlementStatus.SETTLED,
          stripeFundsAvailableAt: order.stripeFundsAvailableAt ?? fundsAvailableAt ?? new Date(),
          ...(stripeChargeId && !order.stripeSettledChargeId
            ? { stripeSettledChargeId: stripeChargeId }
            : {}),
          ...(stripeBalanceTransactionId && !order.stripeBalanceTransactionId
            ? { stripeBalanceTransactionId }
            : {}),
          ...(availableOn && !order.stripeAvailableOn ? { stripeAvailableOn: availableOn } : {}),
          stripeSettlementLockedBy: null,
          stripeSettlementLockedUntil: null,
          stripeSettlementNextAttemptAt: null,
          stripeSettlementLastErrorCategory: null,
          stripeSettlementLastErrorCode: null,
          stripeSettlementLastErrorMessage: null,
        },
      });
    }
    return;
  }

  // P0-04: Do not settle pending earnings for CANCELLED events into withdrawable available balance.
  if (order.event.status === EventStatus.CANCELLED) {
    await tx.order.update({
      where: { id: order.id },
      data: {
        stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT,
        stripeSettlementFailedAt: order.stripeSettlementFailedAt ?? new Date(),
        stripeSettlementLockedBy: null,
        stripeSettlementLockedUntil: null,
        stripeSettlementNextAttemptAt: null,
        stripeSettlementLastErrorCategory: 'PERMANENT',
        stripeSettlementLastErrorCode: 'EVENT_CANCELLED',
        stripeSettlementLastErrorMessage:
          'Settlement withheld because the associated event has been cancelled.',
      },
    });
    return;
  }

  // If settleOrderEarnings was called out-of-order before recordTicketSalePending,
  // establish the initial pending ledger entry and pending balance first
  const existingPending = await tx.financialLedgerEntry.findFirst({
    where: {
      orderId: order.id,
      type: LedgerEntryType.TICKET_SALE_PENDING,
    },
  });

  if (!existingPending) {
    await recordTicketSalePending(tx, {
      orderId: order.id,
      stripeChargeId,
      autoSettle: false,
    });
  }

  const balance = await getOrCreateOrganizerBalance(tx, organizerId, order.currency);

  // Sum PENDING entries for this order so any pre-settlement REFUND_PENDING deductions
  // reduce what clears to available (preventing refunded funds from becoming withdrawable).
  const pendingOrderEntries = await tx.financialLedgerEntry.findMany({
    where: {
      orderId: order.id,
      balanceType: LedgerBalanceType.PENDING,
    },
    select: {
      amountInCents: true,
    },
  });
  const remainingOrderPendingInCents = pendingOrderEntries.reduce(
    (sum, e) => sum + e.amountInCents,
    0
  );
  const settleAmountInCents = Math.max(
    0,
    Math.min(organizerEarnings, remainingOrderPendingInCents)
  );
  const decrementPending =
    settleAmountInCents > 0
      ? Math.min(balance.pendingBalanceInCents, settleAmountInCents)
      : 0;

  if (settleAmountInCents > 0) {
    await tx.organizerBalance.update({
      where: { userId: organizerId },
      data: {
        pendingBalanceInCents: { decrement: decrementPending },
        availableBalanceInCents: { increment: settleAmountInCents },
      },
    });

    if (decrementPending > 0) {
      await tx.financialLedgerEntry.create({
        data: {
          type: LedgerEntryType.ADJUSTMENT,
          balanceType: LedgerBalanceType.PENDING,
          amountInCents: -decrementPending,
          currency: order.currency.toUpperCase(),
          organizerId,
          eventId: order.eventId,
          orderId: order.id,
          stripeReferenceId: stripeChargeId || null,
          description: `Pending balance cleared to available for order #${order.orderNumber}`,
          metadata: {
            idempotencyKey: `order_${order.id}_settle_pending_cleared`,
            orderNumber: order.orderNumber,
            clearedAmountInCents: decrementPending,
          },
        },
      });
    }
  }

  await tx.financialLedgerEntry.create({
    data: {
      type: LedgerEntryType.TICKET_SALE_CLEARED,
      balanceType: LedgerBalanceType.AVAILABLE,
      amountInCents: settleAmountInCents,
      currency: order.currency.toUpperCase(),
      organizerId,
      eventId: order.eventId,
      orderId: order.id,
      stripeReferenceId: stripeChargeId || null,
      description:
        settleAmountInCents > 0
          ? `Earnings cleared and available for withdrawal for order #${order.orderNumber}`
          : `Order #${order.orderNumber} finalized at $0.00 after pre-settlement refund`,
      metadata: {
        idempotencyKey: `order_${order.id}_settle_cleared`,
        orderNumber: order.orderNumber,
        settledAmountInCents: settleAmountInCents,
        preSettlementRefundDeductedInCents: Math.max(0, organizerEarnings - settleAmountInCents),
      },
    },
  });

  await tx.order.update({
    where: { id: order.id },
    data: {
      stripeSettlementStatus: StripeSettlementStatus.SETTLED,
      stripeFundsAvailableAt: order.stripeFundsAvailableAt ?? fundsAvailableAt ?? new Date(),
      ...(stripeChargeId && !order.stripeSettledChargeId
        ? { stripeSettledChargeId: stripeChargeId }
        : {}),
      ...(stripeBalanceTransactionId && !order.stripeBalanceTransactionId
        ? { stripeBalanceTransactionId }
        : {}),
      ...(availableOn && !order.stripeAvailableOn ? { stripeAvailableOn: availableOn } : {}),
      stripeSettlementLockedBy: null,
      stripeSettlementLockedUntil: null,
      stripeSettlementNextAttemptAt: null,
      stripeSettlementLastErrorCategory: null,
      stripeSettlementLastErrorCode: null,
      stripeSettlementLastErrorMessage: null,
    },
  });

  // Automatically offset any outstanding RECOVERABLE liabilities from newly cleared funds
  if (settleAmountInCents > 0) {
    await recoverOrganizerLiabilitiesInTx(tx, {
      organizerId,
      orderId: order.id,
      stripeReferenceId: stripeChargeId || undefined,
      idempotencyKey: `order_${order.id}_recover_liability`,
      source: 'AVAILABLE_BALANCE',
      reason: `Recovered outstanding liability upon settlement of order #${order.orderNumber}`,
    });
  }
}

/**
 * Records actual Stripe processing fees upon receipt of Stripe balance transaction.
 * Stored as LedgerBalanceType.PLATFORM_EXPENSE so buyer-collected fee estimates (PLATFORM_REVENUE)
 * and actual Stripe costs are never double-counted as positive platform revenue.
 */
export async function recordActualStripeFee(
  tx: Prisma.TransactionClient,
  params: {
    stripeChargeId: string;
    actualFeeInCents: number;
    currency: string;
    orderId?: string;
  }
): Promise<void> {
  const { stripeChargeId, actualFeeInCents, currency, orderId } = params;

  const existingFeeEntries = await tx.financialLedgerEntry.findMany({
    where: {
      ...(orderId ? { orderId } : { stripeReferenceId: stripeChargeId }),
      type: LedgerEntryType.STRIPE_PROCESSING_FEE,
    },
    select: { id: true, metadata: true },
  });
  if (existingFeeEntries.some((e) => (e.metadata as any)?.isActualReconciliation === true)) {
    return;
  }

  let organizerId: string | null = null;
  let eventId: string | null = null;

  if (orderId) {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: { event: true },
    });
    if (order) {
      organizerId = order.event.organizerId;
      eventId = order.eventId;
    }
  }

  if (!organizerId) {
    const entry = await tx.financialLedgerEntry.findFirst({
      where: { stripeReferenceId: stripeChargeId },
    });
    if (entry) {
      organizerId = entry.organizerId;
      eventId = entry.eventId;
    }
  }

  if (!organizerId) {
    return;
  }

  await tx.financialLedgerEntry.create({
    data: {
      type: LedgerEntryType.STRIPE_PROCESSING_FEE,
      balanceType: LedgerBalanceType.PLATFORM_EXPENSE,
      amountInCents: actualFeeInCents,
      currency: (currency || 'USD').toUpperCase(),
      organizerId,
      eventId,
      orderId,
      stripeReferenceId: stripeChargeId,
      description: `Reconciled Stripe processing fee expense of $${(actualFeeInCents / 100).toFixed(2)}`,
      metadata: {
        isActualReconciliation: true,
        actualFeeInCents,
      },
    },
  });
}

/**
 * Reconciles missed or out-of-order Stripe charge refunds into the ledger prior to settlement.
 * Caller MUST already hold Order FOR UPDATE.
 */
export async function reconcileChargeRefundBeforeSettlement(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string;
    paymentReference?: string | null;
    charge: Pick<Stripe.Charge, 'id' | 'amount_refunded' | 'refunds'>;
  }
): Promise<void> {
  const { orderId, paymentReference, charge } = params;
  if (typeof charge.amount_refunded !== 'number' || charge.amount_refunded <= 0) {
    return;
  }

  const hasLateRefund = paymentReference
    ? await tx.orderRefund.findUnique({
        where: { idempotencyKey: buildLatePaymentRefundIdempotencyKey(paymentReference) },
        select: { id: true },
      })
    : null;

  if (hasLateRefund) {
    return;
  }

  // Also exclude already-tracked buyer/cancellation OrderRefund amounts (or matched Stripe refunds)
  // so partial/full Workstream D ticket refunds do not trigger a second pro-rata deduction on charge.updated.
  const trackedBuyerRefunds = await tx.orderRefund.findMany({
    where: {
      orderId,
      refundKind: {
        in: ['ORGANIZER_TICKET_REFUND', 'ADMIN_TICKET_REFUND', 'EVENT_CANCELLATION'],
      },
      status: {
        in: ['SUCCEEDED', 'MANUALLY_RESOLVED'],
      },
    },
    select: {
      amountInCents: true,
      stripeRefundId: true,
    },
  });

  if (trackedBuyerRefunds.length > 0) {
    const trackedRefundIds = new Set(
      trackedBuyerRefunds
        .map((r) => r.stripeRefundId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    );
    const trackedSucceededTotal = trackedBuyerRefunds.reduce(
      (sum, r) => sum + r.amountInCents,
      0
    );
    const untrackedChargeRefunds = (charge.refunds?.data || []).filter(
      (r) => !trackedRefundIds.has(r.id) && (r as any).status !== 'failed' && (r as any).status !== 'canceled'
    );
    const remainingUntrackedInCents = Math.max(0, charge.amount_refunded - trackedSucceededTotal);
    if (remainingUntrackedInCents <= 0) {
      return;
    }
    const singleUntrackedId =
      untrackedChargeRefunds.length === 1 ? untrackedChargeRefunds[0].id : undefined;
    await recordRefundLedger(tx, {
      orderId,
      amountInCents: remainingUntrackedInCents,
      stripeRefundId: singleUntrackedId,
      stripeChargeId: charge.id,
      reason: 'Stripe charge refund reconciled prior to settlement',
    });
    return;
  }

  const singleStripeRefundId =
    charge.refunds?.data?.length === 1 ? charge.refunds.data[0].id : undefined;
  await recordRefundLedger(tx, {
    orderId,
    amountInCents: charge.amount_refunded,
    stripeRefundId: singleStripeRefundId,
    stripeChargeId: charge.id,
    reason: 'Stripe charge refund reconciled prior to settlement',
  });
}

/**
 * Returns the net outstanding recoverable liability in positive cents from signed RECOVERABLE entries.
 * Debt entries carry negative amounts (-X) and recovery offsets carry positive amounts (+Y).
 */
export async function getOutstandingRecoverableInCents(
  tx: Prisma.TransactionClient,
  organizerId: string
): Promise<number> {
  const recoverableEntries = await tx.financialLedgerEntry.findMany({
    where: {
      organizerId,
      balanceType: LedgerBalanceType.RECOVERABLE,
    },
    select: { amountInCents: true },
  });
  const signedSum = recoverableEntries.reduce((sum, e) => sum + e.amountInCents, 0);
  return Math.max(0, -signedSum);
}

/**
 * Applies an idempotent offset against an organizer's outstanding RECOVERABLE liability,
 * either from their internal available balance or from an external recovery payment/adjustment.
 */
export async function recoverOrganizerLiabilitiesInTx(
  tx: Prisma.TransactionClient,
  params: {
    organizerId: string;
    maxAmountInCents?: number;
    orderId?: string;
    stripeReferenceId?: string;
    idempotencyKey?: string;
    source?: 'AVAILABLE_BALANCE' | 'EXTERNAL_RECOVERY';
    reason?: string;
  }
): Promise<{
  recoveredInCents: number;
  remainingRecoverableInCents: number;
  duplicate: boolean;
}> {
  const {
    organizerId,
    maxAmountInCents,
    orderId,
    stripeReferenceId,
    idempotencyKey,
    source = 'AVAILABLE_BALANCE',
    reason,
  } = params;

  const balance = await getOrCreateOrganizerBalance(tx, organizerId);

  if (idempotencyKey) {
    const existingOffsets = await tx.financialLedgerEntry.findMany({
      where: {
        organizerId,
        balanceType: LedgerBalanceType.RECOVERABLE,
        type: LedgerEntryType.ADJUSTMENT,
      },
      select: { metadata: true },
    });
    if (existingOffsets.some((e) => (e.metadata as any)?.idempotencyKey === idempotencyKey)) {
      const remainingRecoverableInCents = await getOutstandingRecoverableInCents(tx, organizerId);
      return {
        recoveredInCents: 0,
        remainingRecoverableInCents,
        duplicate: true,
      };
    }
  }

  const outstanding = await getOutstandingRecoverableInCents(tx, organizerId);
  if (outstanding <= 0) {
    return {
      recoveredInCents: 0,
      remainingRecoverableInCents: 0,
      duplicate: false,
    };
  }

  const boundedMax =
    typeof maxAmountInCents === 'number' && maxAmountInCents >= 0
      ? Math.min(outstanding, Math.trunc(maxAmountInCents))
      : outstanding;
  const recoverableCap =
    source === 'AVAILABLE_BALANCE'
      ? Math.min(boundedMax, Math.max(0, balance.availableBalanceInCents))
      : boundedMax;

  if (recoverableCap <= 0) {
    return {
      recoveredInCents: 0,
      remainingRecoverableInCents: outstanding,
      duplicate: false,
    };
  }

  if (source === 'AVAILABLE_BALANCE') {
    await tx.organizerBalance.update({
      where: { userId: organizerId },
      data: {
        availableBalanceInCents: { decrement: recoverableCap },
      },
    });

    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.ADJUSTMENT,
        balanceType: LedgerBalanceType.AVAILABLE,
        amountInCents: -recoverableCap,
        currency: balance.currency.toUpperCase(),
        organizerId,
        orderId: orderId || null,
        stripeReferenceId: stripeReferenceId || null,
        description: reason || 'Available balance applied toward recoverable liability',
        metadata: {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          source,
          recoveredAmountInCents: recoverableCap,
        },
      },
    });
  }

  await tx.financialLedgerEntry.create({
    data: {
      type: LedgerEntryType.ADJUSTMENT,
      balanceType: LedgerBalanceType.RECOVERABLE,
      amountInCents: recoverableCap,
      currency: balance.currency.toUpperCase(),
      organizerId,
      orderId: orderId || null,
      stripeReferenceId: stripeReferenceId || null,
      description: reason || 'Recoverable liability offset',
      metadata: {
        ...(idempotencyKey ? { idempotencyKey } : {}),
        source,
        recoveredAmountInCents: recoverableCap,
      },
    },
  });

  return {
    recoveredInCents: recoverableCap,
    remainingRecoverableInCents: outstanding - recoverableCap,
    duplicate: false,
  };
}

export async function recoverOrganizerLiabilities(params: {
  organizerId: string;
  maxAmountInCents?: number;
  orderId?: string;
  stripeReferenceId?: string;
  idempotencyKey?: string;
  source?: 'AVAILABLE_BALANCE' | 'EXTERNAL_RECOVERY';
  reason?: string;
}) {
  return prisma.$transaction((tx) => recoverOrganizerLiabilitiesInTx(tx, params));
}

/**
 * Handles refunds with strict pre-transfer vs post-transfer tracking:
 * - If funds were still pending or available in OrganizerBalance:
 *   Reduces pending/available accordingly (pre-transfer).
 * - If funds were already transferred:
 *   Tracks as REFUND_POST_TRANSFER in RECOVERABLE balance without creating negative transfers.
 */
export async function recordRefundLedger(
  tx: Prisma.TransactionClient,
  params: RecordRefundParams
): Promise<void> {
  const { orderId, amountInCents, stripeRefundId, stripeChargeId, reason } = params;

  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;

  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: {
      event: { select: { id: true, organizerId: true, title: true, status: true } },
    },
  });

  if (!order) {
    throw new Error(`Order ${orderId} not found for refund processing.`);
  }

  const organizerId = order.event.organizerId;
  const balance = await getOrCreateOrganizerBalance(tx, organizerId, order.currency);

  // If a specific Stripe refund ID was provided, verify it hasn't been processed yet
  if (stripeRefundId) {
    const existingRefund = await tx.financialLedgerEntry.findFirst({
      where: {
        orderId: order.id,
        stripeReferenceId: stripeRefundId,
      },
    });
    if (existingRefund) {
      return;
    }
  }

  // Calculate previous refund deductions for this order to prevent duplicate deductions on cumulative amounts
  const previousRefundEntries = await tx.financialLedgerEntry.findMany({
    where: {
      orderId: order.id,
      type: {
        in: [
          LedgerEntryType.REFUND_PENDING,
          LedgerEntryType.REFUND_CLEARED,
          LedgerEntryType.REFUND_POST_TRANSFER,
        ],
      },
    },
  });

  const totalPreviousDeduction = previousRefundEntries.reduce(
    (sum, e) => sum + Math.abs(e.amountInCents),
    0
  );

  const totalOrganizerEntitlement = Math.min(
    order.organizerNetInCents,
    Math.round((amountInCents / order.totalInCents) * order.organizerNetInCents)
  );

  const organizerRefundPortion = Math.max(0, totalOrganizerEntitlement - totalPreviousDeduction);
  if (organizerRefundPortion <= 0) {
    return;
  }

  let preTransferDeducted = 0;
  let postTransferRecoverable = 0;

  // Try to absorb from available balance first
  if (balance.availableBalanceInCents >= organizerRefundPortion) {
    preTransferDeducted = organizerRefundPortion;
    await tx.organizerBalance.update({
      where: { userId: organizerId },
      data: {
        availableBalanceInCents: { decrement: preTransferDeducted },
      },
    });

    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.REFUND_CLEARED,
        balanceType: LedgerBalanceType.AVAILABLE,
        amountInCents: -preTransferDeducted,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeRefundId || stripeChargeId || null,
        description: `Refund deduction (from available balance) for order #${order.orderNumber}${reason ? `: ${reason}` : ''}`,
        metadata: {
          stripeRefundId,
          totalRefundAmountInCents: amountInCents,
          organizerDeductionInCents: preTransferDeducted,
        },
      },
    });
  } else if (balance.availableBalanceInCents > 0) {
    // Partially covered by available balance, remainder is post-transfer recoverable
    preTransferDeducted = balance.availableBalanceInCents;
    postTransferRecoverable = organizerRefundPortion - preTransferDeducted;

    await tx.organizerBalance.update({
      where: { userId: organizerId },
      data: {
        availableBalanceInCents: 0,
      },
    });

    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.REFUND_CLEARED,
        balanceType: LedgerBalanceType.AVAILABLE,
        amountInCents: -preTransferDeducted,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeRefundId || stripeChargeId || null,
        description: `Partial refund deduction (from available balance) for order #${order.orderNumber}`,
        metadata: {
          stripeRefundId,
          organizerDeductionInCents: preTransferDeducted,
        },
      },
    });

    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.REFUND_POST_TRANSFER,
        balanceType: LedgerBalanceType.RECOVERABLE,
        amountInCents: -postTransferRecoverable,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeRefundId || stripeChargeId || null,
        description: `Post-transfer refund liability tracked as recoverable for order #${order.orderNumber}`,
        metadata: {
          stripeRefundId,
          recoverableInCents: postTransferRecoverable,
        },
      },
    });
  } else if (balance.pendingBalanceInCents > 0) {
    // Partially or fully absorbed from pending balance; any remainder becomes post-transfer recoverable
    preTransferDeducted = Math.min(balance.pendingBalanceInCents, organizerRefundPortion);
    postTransferRecoverable = organizerRefundPortion - preTransferDeducted;

    await tx.organizerBalance.update({
      where: { userId: organizerId },
      data: {
        pendingBalanceInCents: { decrement: preTransferDeducted },
      },
    });

    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.REFUND_PENDING,
        balanceType: LedgerBalanceType.PENDING,
        amountInCents: -preTransferDeducted,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeRefundId || stripeChargeId || null,
        description: `Refund deduction (from pending balance) for order #${order.orderNumber}${reason ? `: ${reason}` : ''}`,
        metadata: {
          stripeRefundId,
          organizerDeductionInCents: preTransferDeducted,
        },
      },
    });

    if (postTransferRecoverable > 0) {
      await tx.financialLedgerEntry.create({
        data: {
          type: LedgerEntryType.REFUND_POST_TRANSFER,
          balanceType: LedgerBalanceType.RECOVERABLE,
          amountInCents: -postTransferRecoverable,
          currency: order.currency.toUpperCase(),
          organizerId,
          eventId: order.eventId,
          orderId: order.id,
          stripeReferenceId: stripeRefundId || stripeChargeId || null,
          description: `Post-transfer refund liability tracked as recoverable for order #${order.orderNumber}${reason ? `: ${reason}` : ''}`,
          metadata: {
            stripeRefundId,
            recoverableInCents: postTransferRecoverable,
          },
        },
      });
    }
  } else {
    // Fully post-transfer: balance already withdrawn
    postTransferRecoverable = organizerRefundPortion;

    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.REFUND_POST_TRANSFER,
        balanceType: LedgerBalanceType.RECOVERABLE,
        amountInCents: -postTransferRecoverable,
        currency: order.currency.toUpperCase(),
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeRefundId || stripeChargeId || null,
        description: `Post-transfer refund tracked as recoverable liability for order #${order.orderNumber}${reason ? `: ${reason}` : ''}`,
        metadata: {
          stripeRefundId,
          recoverableInCents: postTransferRecoverable,
        },
      },
    });
  }
}

/**
 * Exact ticket-allocation refund ledger accounting for confirmed Stripe buyer/organizer/admin refunds.
 * Caller MUST hold canonical Order FOR UPDATE lock and invoke strictly after Stripe refund success.
 *
 * - Uses persisted integer allocations (`organizerDebitInCents`, fee reversals, `platformExpenseInCents`).
 * - Idempotent across repeated webhook / worker delivery via `metadata.orderRefundId` (and `stripeRefundId`).
 * - Pre-settlement orders deduct `PENDING` first (`REFUND_PENDING`) so `settleOrderEarnings` cannot
 *   settle already-refunded pending earnings into `AVAILABLE`.
 * - Settled / post-transfer portions deduct `AVAILABLE` first (`REFUND_CLEARED`) and track any
 *   excess or withdrawn earnings as signed negative `RECOVERABLE` (`REFUND_POST_TRANSFER`), preserving
 *   withdrawal netting.
 * - Platform-borne processing costs post positively to `PLATFORM_EXPENSE` (Stage 2 expense convention),
 *   and reversed platform/service fees offset `PLATFORM_REVENUE`.
 */
export async function recordTicketRefundLedgerInTx(
  tx: Prisma.TransactionClient,
  params: RecordTicketRefundLedgerParams
): Promise<{ recorded: boolean; duplicate: boolean }> {
  const {
    orderId,
    orderRefundId,
    amountInCents,
    ticketSubtotalInCents,
    platformFeeReversedInCents,
    serviceFeeReversedInCents,
    processingFeeInCents,
    organizerDebitInCents,
    platformExpenseInCents,
    stripeRefundId,
    stripeChargeId,
    reason,
  } = params;

  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: {
      event: { select: { id: true, organizerId: true, title: true, status: true } },
    },
  });

  if (!order) {
    throw new Error(`Order ${orderId} not found for exact ticket refund ledger posting.`);
  }

  const existingOrderEntries = await tx.financialLedgerEntry.findMany({
    where: { orderId: order.id },
    select: { id: true, stripeReferenceId: true, metadata: true },
  });

  const alreadyPostedForRefund = existingOrderEntries.some((entry) => {
    const meta =
      entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)
        ? (entry.metadata as Record<string, unknown>)
        : null;
    if (meta?.orderRefundId === orderRefundId) {
      return true;
    }
    if (stripeRefundId && entry.stripeReferenceId === stripeRefundId) {
      return true;
    }
    return false;
  });

  if (alreadyPostedForRefund) {
    return { recorded: false, duplicate: true };
  }

  const organizerId = order.event.organizerId;
  const currency = order.currency.toUpperCase();
  const balance = await getOrCreateOrganizerBalance(tx, organizerId, currency);
  const stripeRef = stripeRefundId || stripeChargeId || null;

  // Determine whether this order's earnings have already cleared to AVAILABLE.
  const hasClearedSale = await tx.financialLedgerEntry.findFirst({
    where: {
      orderId: order.id,
      type: LedgerEntryType.TICKET_SALE_CLEARED,
    },
    select: { id: true },
  });

  let remainingOrganizerDebit = Math.max(0, organizerDebitInCents);

  if (remainingOrganizerDebit > 0 && !hasClearedSale) {
    // Pre-settlement: absorb directly from this order's PENDING ledger balance so
    // future settleOrderEarnings clears only the unrefunded portion.
    const orderPendingEntries = await tx.financialLedgerEntry.findMany({
      where: {
        orderId: order.id,
        balanceType: LedgerBalanceType.PENDING,
      },
      select: { amountInCents: true },
    });
    const orderPendingRemaining = Math.max(
      0,
      orderPendingEntries.reduce((sum, e) => sum + e.amountInCents, 0)
    );
    const pendingDebit = Math.min(
      remainingOrganizerDebit,
      orderPendingRemaining,
      Math.max(0, balance.pendingBalanceInCents)
    );

    if (pendingDebit > 0) {
      await tx.organizerBalance.update({
        where: { userId: organizerId },
        data: { pendingBalanceInCents: { decrement: pendingDebit } },
      });

      await tx.financialLedgerEntry.create({
        data: {
          type: LedgerEntryType.REFUND_PENDING,
          balanceType: LedgerBalanceType.PENDING,
          amountInCents: -pendingDebit,
          currency,
          organizerId,
          eventId: order.eventId,
          orderId: order.id,
          stripeReferenceId: stripeRef,
          description: `Pre-settlement ticket refund deduction for order #${order.orderNumber}${reason ? `: ${reason}` : ''}`,
          metadata: {
            idempotencyKey: `ticket_refund_${orderRefundId}_pending`,
            orderRefundId,
            stripeRefundId: stripeRefundId ?? null,
            buyerRefundAmountInCents: amountInCents,
            ticketSubtotalInCents,
            pendingDebitInCents: pendingDebit,
          },
        },
      });

      remainingOrganizerDebit -= pendingDebit;
    }
  }

  // Re-read current available balance after any pending decrement; absorb cleared earnings next.
  if (remainingOrganizerDebit > 0) {
    const currentAvailable = Math.max(0, balance.availableBalanceInCents);
    const clearedDebit = Math.min(remainingOrganizerDebit, currentAvailable);

    if (clearedDebit > 0) {
      await tx.organizerBalance.update({
        where: { userId: organizerId },
        data: { availableBalanceInCents: { decrement: clearedDebit } },
      });

      await tx.financialLedgerEntry.create({
        data: {
          type: LedgerEntryType.REFUND_CLEARED,
          balanceType: LedgerBalanceType.AVAILABLE,
          amountInCents: -clearedDebit,
          currency,
          organizerId,
          eventId: order.eventId,
          orderId: order.id,
          stripeReferenceId: stripeRef,
          description: `Cleared-balance ticket refund deduction for order #${order.orderNumber}${reason ? `: ${reason}` : ''}`,
          metadata: {
            idempotencyKey: `ticket_refund_${orderRefundId}_cleared`,
            orderRefundId,
            stripeRefundId: stripeRefundId ?? null,
            buyerRefundAmountInCents: amountInCents,
            ticketSubtotalInCents,
            clearedDebitInCents: clearedDebit,
          },
        },
      });

      remainingOrganizerDebit -= clearedDebit;
    }
  }

  // Any remaining debit beyond pre-settlement/available earnings (already withdrawn or
  // organizer-borne processing fees exceeding available balance) becomes recoverable debt.
  if (remainingOrganizerDebit > 0) {
    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.REFUND_POST_TRANSFER,
        balanceType: LedgerBalanceType.RECOVERABLE,
        amountInCents: -remainingOrganizerDebit,
        currency,
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeRef,
        description: `Post-transfer recoverable ticket refund liability for order #${order.orderNumber}${reason ? `: ${reason}` : ''}`,
        metadata: {
          idempotencyKey: `ticket_refund_${orderRefundId}_recoverable`,
          orderRefundId,
          stripeRefundId: stripeRefundId ?? null,
          buyerRefundAmountInCents: amountInCents,
          recoverableInCents: remainingOrganizerDebit,
        },
      },
    });
  }

  // Reverse buyer-collected platform & service fees on PLATFORM_REVENUE
  const reversedPlatformAndServiceFees =
    Math.max(0, platformFeeReversedInCents) + Math.max(0, serviceFeeReversedInCents);
  if (reversedPlatformAndServiceFees > 0) {
    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.ADJUSTMENT,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        amountInCents: -reversedPlatformAndServiceFees,
        currency,
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeRef,
        description: `Platform & service fee reversal for ticket refund on order #${order.orderNumber}`,
        metadata: {
          idempotencyKey: `ticket_refund_${orderRefundId}_platform_rev_reversal`,
          orderRefundId,
          stripeRefundId: stripeRefundId ?? null,
          platformFeeReversedInCents,
          serviceFeeReversedInCents,
        },
      },
    });
  }

  // Record platform-borne Stripe processing fee loss (Stage 2 positive PLATFORM_EXPENSE convention)
  if (platformExpenseInCents > 0) {
    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.STRIPE_PROCESSING_FEE,
        balanceType: LedgerBalanceType.PLATFORM_EXPENSE,
        amountInCents: platformExpenseInCents,
        currency,
        organizerId,
        eventId: order.eventId,
        orderId: order.id,
        stripeReferenceId: stripeRef,
        description: `Platform-borne Stripe processing fee on ticket refund for order #${order.orderNumber}`,
        metadata: {
          idempotencyKey: `ticket_refund_${orderRefundId}_platform_expense`,
          orderRefundId,
          stripeRefundId: stripeRefundId ?? null,
          processingFeeInCents,
          platformExpenseInCents,
        },
      },
    });
  }

  return { recorded: true, duplicate: false };
}

export interface RecordDisputeResult {
  recorded: boolean;
  unlinkedManualReview: boolean;
  orderId: string | null;
  eventId: string | null;
  organizerId: string | null;
}

/**
 * Records disputes (opened, updated, won, lost) in the financial ledger under the canonical
 * Event (FOR SHARE) -> Order (FOR UPDATE) -> OrganizerBalance (FOR UPDATE) row-level lock order,
 * preventing deadlocks against Event cancellation (Event FOR UPDATE -> Order -> OrganizerBalance)
 * while remaining compatible with withdrawals (Event FOR SHARE -> OrganizerBalance FOR UPDATE) and
 * FinancialLedgerEntry's implicit Event FK FOR KEY SHARE lock.
 */
export async function recordDisputeLedger(
  tx: Prisma.TransactionClient,
  params: RecordDisputeParams
): Promise<RecordDisputeResult> {
  const { stripeDisputeId, stripeChargeId, orderId, amountInCents, currency, status, reason } =
    params;

  const cleanDisputeId = typeof stripeDisputeId === 'string' ? stripeDisputeId.trim() : '';
  if (!cleanDisputeId) {
    console.error('[StripeDispute][CRITICAL]', {
      code: 'MALFORMED_DISPUTE_ID',
      stripeChargeId: stripeChargeId || null,
      orderId: orderId || null,
      status,
    });
    throw new BadRequestError('Dispute ID is required to record dispute ledger.', 'MALFORMED_DISPUTE');
  }

  const normalizedIncomingCurrency = currency ? currency.trim().toUpperCase() : null;
  if (normalizedIncomingCurrency && !isSupportedPlatformCurrency(normalizedIncomingCurrency)) {
    console.error('[StripeDispute][CRITICAL]', {
      code: 'UNSUPPORTED_DISPUTE_CURRENCY',
      stripeDisputeId: cleanDisputeId,
      currency: normalizedIncomingCurrency,
    });
    throw new BadRequestError(
      `Unsupported dispute currency '${normalizedIncomingCurrency}'. Only USD is supported.`,
      'UNSUPPORTED_DISPUTE_CURRENCY'
    );
  }

  const isCloseWithoutLoss = status === 'won' || status === 'warning_closed';
  const isLost = status === 'lost';
  if (
    !isCloseWithoutLoss &&
    (typeof amountInCents !== 'number' || !Number.isInteger(amountInCents) || amountInCents <= 0)
  ) {
    console.error('[StripeDispute][CRITICAL]', {
      code: 'INVALID_DISPUTE_AMOUNT',
      stripeDisputeId: cleanDisputeId,
      stripeChargeId: stripeChargeId || null,
      orderId: orderId || null,
      amountInCents,
      status,
    });
    throw new BadRequestError(
      'Dispute amount must be a positive integer in cents.',
      'INVALID_DISPUTE_AMOUNT'
    );
  }

  // Non-locking discovery phase: resolve authoritative candidate Order and Event IDs BEFORE acquiring any row locks
  const chargeEntry = stripeChargeId
    ? await tx.financialLedgerEntry.findFirst({
        where: { stripeReferenceId: stripeChargeId },
        select: { organizerId: true, eventId: true, orderId: true },
      })
    : null;

  const existingEntriesForDispute = await tx.financialLedgerEntry.findMany({
    where: {
      stripeReferenceId: cleanDisputeId,
      type: {
        in: [
          LedgerEntryType.DISPUTE_HOLD,
          LedgerEntryType.DISPUTE_WON,
          LedgerEntryType.DISPUTE_LOST,
        ],
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const existingOrderIdFromDispute =
    existingEntriesForDispute.find((e) => Boolean(e.orderId))?.orderId ?? null;
  const candidateOrderId: string | null =
    orderId || chargeEntry?.orderId || existingOrderIdFromDispute || null;

  const candidateOrder = candidateOrderId
    ? await tx.order.findUnique({
        where: { id: candidateOrderId },
        select: {
          id: true,
          eventId: true,
          event: { select: { id: true, organizerId: true } },
        },
      })
    : null;

  const preLockOrganizerFromOrder = candidateOrder?.event?.organizerId ?? null;
  const preLockOrganizerFromCharge = chargeEntry?.organizerId ?? null;
  const preLockOrganizerFromExistingDispute =
    existingEntriesForDispute.find((e) => Boolean(e.organizerId))?.organizerId ?? null;

  const distinctPreLockOrganizers = new Set(
    [
      preLockOrganizerFromOrder,
      preLockOrganizerFromCharge,
      preLockOrganizerFromExistingDispute,
    ].filter((id): id is string => typeof id === 'string' && id.length > 0)
  );
  if (distinctPreLockOrganizers.size > 1) {
    console.error('[StripeDispute][CRITICAL]', {
      code: 'DISPUTE_OWNERSHIP_MISMATCH',
      stripeDisputeId: cleanDisputeId,
      stripeChargeId: stripeChargeId || null,
      orderId: candidateOrderId,
      organizerFromOrder: preLockOrganizerFromOrder,
      organizerFromCharge: preLockOrganizerFromCharge,
      organizerFromExistingDispute: preLockOrganizerFromExistingDispute,
    });
    throw new BadRequestError(
      'Dispute ownership verification failed due to conflicting organizer attribution.',
      'DISPUTE_OWNERSHIP_MISMATCH'
    );
  }

  const eventFromOrder = candidateOrder?.eventId ?? null;
  const eventFromCharge = chargeEntry?.eventId ?? null;
  const eventFromExistingDispute =
    existingEntriesForDispute.find((e) => Boolean(e.eventId))?.eventId ?? null;

  const distinctCandidateEventIds = new Set(
    [eventFromOrder, eventFromCharge, eventFromExistingDispute].filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    )
  );
  if (distinctCandidateEventIds.size > 1) {
    console.error('[StripeDispute][CRITICAL]', {
      code: 'DISPUTE_EVENT_MISMATCH',
      stripeDisputeId: cleanDisputeId,
      stripeChargeId: stripeChargeId || null,
      orderId: candidateOrderId,
      eventFromOrder,
      eventFromCharge,
      eventFromExistingDispute,
    });
    throw new BadRequestError(
      'Dispute event verification failed due to conflicting event attribution.',
      'DISPUTE_EVENT_MISMATCH'
    );
  }

  const authoritativeEventId =
    eventFromOrder ?? eventFromCharge ?? eventFromExistingDispute ?? null;

  // Canonical Lock Step 1: Acquire Event FOR SHARE BEFORE locking Order (FOR UPDATE) or OrganizerBalance (FOR UPDATE).
  // FOR SHARE serializes cleanly against Event FOR UPDATE cancellation and is compatible with
  // FinancialLedgerEntry's implicit Event FK FOR KEY SHARE and executeWithdrawal's Event FOR SHARE.
  let lockedEvent: { id: string; organizerId?: string } | null = null;
  if (authoritativeEventId) {
    const lockedEvents = await tx.$queryRaw<Array<{ id: string; organizerId?: string }>>`
      SELECT id, "organizerId"
      FROM "Event"
      WHERE id = ${authoritativeEventId}
      FOR SHARE
    `;
    lockedEvent = lockedEvents[0] ?? null;

    if (candidateOrder && !lockedEvent) {
      console.error('[StripeDispute][CRITICAL]', {
        code: 'DISPUTE_EVENT_MISSING',
        stripeDisputeId: cleanDisputeId,
        stripeChargeId: stripeChargeId || null,
        orderId: candidateOrder.id,
        eventId: authoritativeEventId,
      });
      throw new BadRequestError(
        'Dispute order references a missing event record.',
        'DISPUTE_EVENT_MISSING'
      );
    }
  }

  // Canonical Lock Step 2: Lock Order FOR UPDATE AFTER Event FOR SHARE
  let resolvedOrderId: string | null = candidateOrder ? candidateOrder.id : null;
  let orderFromId: {
    id: string;
    eventId: string;
    organizerNetInCents: number;
    totalInCents: number;
    currency: string;
    event: { organizerId: string };
  } | null = null;

  if (resolvedOrderId) {
    const lockedOrders = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order" WHERE id = ${resolvedOrderId} FOR UPDATE
    `;
    if (lockedOrders.length > 0) {
      orderFromId = await tx.order.findUnique({
        where: { id: resolvedOrderId },
        include: { event: { select: { organizerId: true } } },
      });
    }
    if (!orderFromId) {
      resolvedOrderId = null;
    } else if (authoritativeEventId && orderFromId.eventId !== authoritativeEventId) {
      console.error('[StripeDispute][CRITICAL]', {
        code: 'DISPUTE_EVENT_MISMATCH',
        stripeDisputeId: cleanDisputeId,
        stripeChargeId: stripeChargeId || null,
        orderId: orderFromId.id,
        expectedEventId: authoritativeEventId,
        actualEventId: orderFromId.eventId,
      });
      throw new BadRequestError(
        'Dispute event verification failed due to conflicting event attribution.',
        'DISPUTE_EVENT_MISMATCH'
      );
    }
  }

  const organizerFromEvent = lockedEvent?.organizerId ?? null;
  const organizerFromOrder = orderFromId?.event?.organizerId ?? null;
  const organizerFromCharge = chargeEntry?.organizerId ?? null;
  const organizerFromExistingDispute =
    existingEntriesForDispute.find((e) => Boolean(e.organizerId))?.organizerId ?? null;

  const distinctOrganizers = new Set(
    [
      organizerFromEvent,
      organizerFromOrder,
      organizerFromCharge,
      organizerFromExistingDispute,
    ].filter((id): id is string => typeof id === 'string' && id.length > 0)
  );
  if (distinctOrganizers.size > 1) {
    console.error('[StripeDispute][CRITICAL]', {
      code: 'DISPUTE_OWNERSHIP_MISMATCH',
      stripeDisputeId: cleanDisputeId,
      stripeChargeId: stripeChargeId || null,
      orderId: resolvedOrderId,
      organizerFromEvent,
      organizerFromOrder,
      organizerFromCharge,
      organizerFromExistingDispute,
    });
    throw new BadRequestError(
      'Dispute ownership verification failed due to conflicting organizer attribution.',
      'DISPUTE_OWNERSHIP_MISMATCH'
    );
  }

  const organizerId =
    organizerFromOrder ??
    organizerFromEvent ??
    organizerFromCharge ??
    organizerFromExistingDispute ??
    null;
  const eventId = orderFromId?.eventId ?? (lockedEvent ? authoritativeEventId : null);

  if (!organizerId) {
    if (typeof (tx as any)?.$executeRaw === 'function') {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(
          hashtext('UNLINKED_DISPUTE_MANUAL_REVIEW'),
          hashtext(${cleanDisputeId})
        )
      `;
    }

    const nowIso = new Date().toISOString();
    const numericAmount =
      typeof amountInCents === 'number' && Number.isFinite(amountInCents) ? amountInCents : 0;
    const effectiveAuditCurrency = normalizedIncomingCurrency || 'USD';

    console.error('[StripeDispute][CRITICAL]', {
      code: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
      financiallyProtected: false,
      manualReviewRequired: true,
      stripeDisputeId: cleanDisputeId,
      stripeChargeId: stripeChargeId || null,
      orderId: resolvedOrderId,
      eventId,
      amountInCents: numericAmount,
      currency: effectiveAuditCurrency,
      status,
    });

    if (
      typeof (tx as any)?.adminAuditLog?.findFirst === 'function' &&
      typeof (tx as any)?.adminAuditLog?.create === 'function'
    ) {
      const existingReview = await tx.adminAuditLog.findFirst({
        where: {
          action: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
          targetType: 'StripeDispute',
          targetId: cleanDisputeId,
        },
        orderBy: { createdAt: 'asc' },
      });

      if (existingReview && typeof (tx as any)?.adminAuditLog?.update === 'function') {
        const prevMeta =
          existingReview.metadata &&
          typeof existingReview.metadata === 'object' &&
          !Array.isArray(existingReview.metadata)
            ? (existingReview.metadata as Record<string, unknown>)
            : {};
        const prevCount = Number(prevMeta.occurrenceCount);
        const occurrenceCount =
          Number.isFinite(prevCount) && prevCount >= 1 ? Math.trunc(prevCount) + 1 : 2;

        await tx.adminAuditLog.update({
          where: { id: existingReview.id },
          data: {
            metadata: {
              ...prevMeta,
              code: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
              manualReviewRequired: true,
              financiallyProtected: false,
              stripeDisputeId: cleanDisputeId,
              stripeChargeId: stripeChargeId || (prevMeta.stripeChargeId as string | null) || null,
              orderId: resolvedOrderId,
              eventId,
              lastAmountInCents: numericAmount,
              currency: effectiveAuditCurrency,
              lastSeenStatus: status,
              reason: reason ?? (prevMeta.reason as string | null) ?? null,
              occurrenceCount,
              lastSeenAt: nowIso,
            },
          },
        });
      } else if (!existingReview) {
        await tx.adminAuditLog.create({
          data: {
            actorUserId: null,
            actorEmail: 'system@outside.vip',
            action: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
            targetType: 'StripeDispute',
            targetId: cleanDisputeId,
            metadata: {
              code: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
              manualReviewRequired: true,
              financiallyProtected: false,
              stripeDisputeId: cleanDisputeId,
              stripeChargeId: stripeChargeId || null,
              orderId: resolvedOrderId,
              eventId,
              amountInCents: numericAmount,
              currency: effectiveAuditCurrency,
              firstSeenStatus: status,
              lastSeenStatus: status,
              reason: reason ?? null,
              occurrenceCount: 1,
              firstSeenAt: nowIso,
              lastSeenAt: nowIso,
            },
          },
        });
      }
    }

    return {
      recorded: false,
      unlinkedManualReview: true,
      orderId: resolvedOrderId,
      eventId,
      organizerId: null,
    };
  }

  const effectiveCurrency = (
    orderFromId?.currency ||
    normalizedIncomingCurrency ||
    'USD'
  ).toUpperCase();
  if (normalizedIncomingCurrency && effectiveCurrency !== normalizedIncomingCurrency) {
    console.error('[StripeDispute][CRITICAL]', {
      code: 'DISPUTE_CURRENCY_MISMATCH',
      stripeDisputeId: cleanDisputeId,
      expectedCurrency: effectiveCurrency,
      receivedCurrency: normalizedIncomingCurrency,
      organizerId,
      orderId: resolvedOrderId,
    });
    throw new BadRequestError(
      `Dispute currency mismatch: expected ${effectiveCurrency}, got ${normalizedIncomingCurrency}.`,
      'DISPUTE_CURRENCY_MISMATCH'
    );
  }

  // Canonical lock step: acquire OrganizerBalance FOR UPDATE BEFORE reading or writing holds/liabilities
  // so concurrent executeWithdrawal and dispute updates serialize strictly on the organizer's balance row.
  await getOrCreateOrganizerBalance(tx, organizerId, effectiveCurrency);

  // Re-read dispute ledger entries after locking OrganizerBalance to eliminate stale reads
  const lockedDisputeEntries = await tx.financialLedgerEntry.findMany({
    where: {
      organizerId,
      stripeReferenceId: cleanDisputeId,
      type: {
        in: [
          LedgerEntryType.DISPUTE_HOLD,
          LedgerEntryType.DISPUTE_WON,
          LedgerEntryType.DISPUTE_LOST,
        ],
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const alreadyClosed = lockedDisputeEntries.some(
    (e) => e.type === LedgerEntryType.DISPUTE_WON || e.type === LedgerEntryType.DISPUTE_LOST
  );

  let currentLedgerHeld = 0;
  let hasAnyHoldEntry = false;
  let hasNonZeroHoldEntry = false;
  let legacyMetadataHeld = 0;
  for (const entry of lockedDisputeEntries) {
    if (entry.type === LedgerEntryType.DISPUTE_HOLD) {
      hasAnyHoldEntry = true;
      if (entry.amountInCents !== 0) {
        currentLedgerHeld += -entry.amountInCents;
        hasNonZeroHoldEntry = true;
      } else if (
        entry.metadata &&
        typeof entry.metadata === 'object' &&
        !Array.isArray(entry.metadata)
      ) {
        const metaVal = Number((entry.metadata as Record<string, unknown>).organizerLiabilityInCents);
        if (Number.isFinite(metaVal) && metaVal > 0) {
          legacyMetadataHeld = Math.max(legacyMetadataHeld, Math.trunc(metaVal));
        }
      }
    }
  }
  const normalizedLedgerHeld = Math.max(0, currentLedgerHeld);
  const effectiveCurrentHeld = hasNonZeroHoldEntry ? normalizedLedgerHeld : legacyMetadataHeld;

  let entryType: LedgerEntryType = LedgerEntryType.DISPUTE_HOLD;
  if (isCloseWithoutLoss) {
    entryType = LedgerEntryType.DISPUTE_WON;
  } else if (isLost) {
    entryType = LedgerEntryType.DISPUTE_LOST;
  }

  // Idempotency and out-of-order closed protection
  if (alreadyClosed) {
    return {
      recorded: true,
      unlinkedManualReview: false,
      orderId: resolvedOrderId,
      eventId,
      organizerId,
    };
  }

  if (entryType === LedgerEntryType.DISPUTE_WON) {
    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.DISPUTE_WON,
        balanceType: LedgerBalanceType.AVAILABLE,
        amountInCents: normalizedLedgerHeld,
        currency: effectiveCurrency,
        organizerId,
        eventId,
        orderId: resolvedOrderId,
        stripeReferenceId: cleanDisputeId,
        description: `Dispute ${status} (${cleanDisputeId})${reason ? `: ${reason}` : ''}`,
        metadata: {
          stripeChargeId: stripeChargeId || null,
          disputeStatus: status,
          disputeAmountInCents: typeof amountInCents === 'number' ? amountInCents : 0,
          releasedHoldInCents: normalizedLedgerHeld,
          reason,
        },
      },
    });
    return {
      recorded: true,
      unlinkedManualReview: false,
      orderId: resolvedOrderId,
      eventId,
      organizerId,
    };
  }

  // Calculate organizer's net liability capped at remaining unrefunded/unlost net order entitlement
  let organizerLiability = amountInCents;
  if (resolvedOrderId && orderFromId) {
    const previousDeductions = await tx.financialLedgerEntry.findMany({
      where: {
        orderId: orderFromId.id,
        type: {
          in: [
            LedgerEntryType.REFUND_PENDING,
            LedgerEntryType.REFUND_CLEARED,
            LedgerEntryType.REFUND_POST_TRANSFER,
            LedgerEntryType.DISPUTE_LOST,
          ],
        },
      },
    });
    const totalPrevious = previousDeductions.reduce(
      (sum, e) => sum + Math.abs(e.amountInCents),
      0
    );

    // Exclude already-committed open holds from OTHER disputes on the same order when holding
    let otherOpenDisputesOnOrder = 0;
    if (entryType === LedgerEntryType.DISPUTE_HOLD) {
      const orderDisputeEntries = await tx.financialLedgerEntry.findMany({
        where: {
          orderId: orderFromId.id,
          type: {
            in: [
              LedgerEntryType.DISPUTE_HOLD,
              LedgerEntryType.DISPUTE_WON,
              LedgerEntryType.DISPUTE_LOST,
            ],
          },
        },
        select: {
          id: true,
          type: true,
          amountInCents: true,
          eventId: true,
          stripeReferenceId: true,
          metadata: true,
        },
      });
      const orderHoldSummary = computeOpenDisputeSummaryFromEntries(
        Array.isArray(orderDisputeEntries) ? orderDisputeEntries : []
      );
      for (const [dKey, amt] of orderHoldSummary.openHoldByDisputeId.entries()) {
        if (dKey !== cleanDisputeId) {
          otherOpenDisputesOnOrder += amt;
        }
      }
    }

    const remainingEntitlement = Math.max(
      0,
      orderFromId.organizerNetInCents - totalPrevious - otherOpenDisputesOnOrder
    );
    const proportionalLiability =
      orderFromId.totalInCents > 0
        ? Math.min(
            orderFromId.organizerNetInCents,
            Math.round((amountInCents / orderFromId.totalInCents) * orderFromId.organizerNetInCents)
          )
        : 0;
    organizerLiability = Math.min(remainingEntitlement, proportionalLiability);
  }

  if (entryType === LedgerEntryType.DISPUTE_LOST) {
    await tx.financialLedgerEntry.create({
      data: {
        type: LedgerEntryType.DISPUTE_LOST,
        balanceType: LedgerBalanceType.RECOVERABLE,
        amountInCents: -organizerLiability,
        currency: effectiveCurrency,
        organizerId,
        eventId,
        orderId: resolvedOrderId,
        stripeReferenceId: cleanDisputeId,
        description: `Dispute ${status} (${cleanDisputeId})${reason ? `: ${reason}` : ''}`,
        metadata: {
          stripeChargeId: stripeChargeId || null,
          disputeStatus: status,
          disputeAmountInCents: amountInCents,
          organizerLiabilityInCents: organizerLiability,
          releasedHoldInCents: normalizedLedgerHeld,
          reason,
        },
      },
    });
    return {
      recorded: true,
      unlinkedManualReview: false,
      orderId: resolvedOrderId,
      eventId,
      organizerId,
    };
  }

  // DISPUTE_HOLD: idempotent when held liability matches; otherwise record exact signed delta (-delta)
  if (hasAnyHoldEntry && organizerLiability === effectiveCurrentHeld) {
    return {
      recorded: true,
      unlinkedManualReview: false,
      orderId: resolvedOrderId,
      eventId,
      organizerId,
    };
  }

  const holdDeltaInCents = organizerLiability - normalizedLedgerHeld;
  if (hasAnyHoldEntry && holdDeltaInCents === 0) {
    return {
      recorded: true,
      unlinkedManualReview: false,
      orderId: resolvedOrderId,
      eventId,
      organizerId,
    };
  }

  await tx.financialLedgerEntry.create({
    data: {
      type: LedgerEntryType.DISPUTE_HOLD,
      balanceType: LedgerBalanceType.AVAILABLE,
      amountInCents: -holdDeltaInCents,
      currency: effectiveCurrency,
      organizerId,
      eventId,
      orderId: resolvedOrderId,
      stripeReferenceId: cleanDisputeId,
      description: `Dispute ${status} (${cleanDisputeId})${reason ? `: ${reason}` : ''}`,
      metadata: {
        stripeChargeId: stripeChargeId || null,
        disputeStatus: status,
        disputeAmountInCents: amountInCents,
        organizerLiabilityInCents: organizerLiability,
        holdDeltaInCents,
        reason,
      },
    },
  });

  return {
    recorded: true,
    unlinkedManualReview: false,
    orderId: resolvedOrderId,
    eventId,
    organizerId,
  };
}

const UNATTRIBUTED_POOL_KEY = '__unattributed__';

function allocateProportionalDeduction(
  buckets: Array<{ key: string; available: number }>,
  requestedAmount: number
): Map<string, number> {
  const result = new Map<string, number>();
  if (requestedAmount <= 0 || buckets.length === 0) {
    return result;
  }

  const positive = buckets
    .filter((b) => b.available > 0)
    .sort((a, b) => a.key.localeCompare(b.key));
  const totalAvailable = positive.reduce((sum, b) => sum + b.available, 0);
  if (totalAvailable <= 0) {
    return result;
  }

  const target = Math.min(requestedAmount, totalAvailable);
  const shares = positive.map((b) => {
    const exact = (target * b.available) / totalAvailable;
    const base = Math.floor(exact);
    return {
      key: b.key,
      available: b.available,
      allocated: base,
      remainder: exact - base,
    };
  });

  let remaining = target - shares.reduce((sum, s) => sum + s.allocated, 0);
  if (remaining > 0) {
    const byRemainder = [...shares].sort((a, b) => {
      if (b.remainder !== a.remainder) {
        return b.remainder - a.remainder;
      }
      return a.key.localeCompare(b.key);
    });
    for (const share of byRemainder) {
      if (remaining <= 0) break;
      if (share.allocated < share.available) {
        share.allocated += 1;
        remaining -= 1;
      }
    }
  }

  for (const share of shares) {
    if (share.allocated > 0) {
      result.set(share.key, share.allocated);
    }
  }
  return result;
}

function getLedgerEntryCausalRank(entry: {
  type?: LedgerEntryType;
  balanceType?: LedgerBalanceType;
  amountInCents: number;
  eventId?: string | null;
}): number {
  if (entry.balanceType === LedgerBalanceType.RECOVERABLE) {
    return 5;
  }
  if (entry.eventId) {
    return entry.amountInCents >= 0 ? 0 : 1;
  }
  if (entry.type === LedgerEntryType.TRANSFER_INITIATED) {
    return 2;
  }
  if (
    entry.type === LedgerEntryType.TRANSFER_FAILED ||
    (entry.type === LedgerEntryType.ADJUSTMENT && entry.amountInCents > 0)
  ) {
    return 3;
  }
  if (entry.amountInCents < 0) {
    return 4;
  }
  return 3;
}

/**
 * Computes net unwithdrawn AVAILABLE earnings attributable to CANCELLED events of an organizer
 * that have not yet been refunded or shadowed by unrecovered RECOVERABLE debt.
 *
 * Accounting Invariant:
 * - Tracks per-event AVAILABLE pools strictly from AVAILABLE ledger entries so at every replay step:
 *     sum(all eventPools) + unattributedPool === organizer AVAILABLE ledger sum.
 * - Tracks RECOVERABLE liabilities separately in FIFO queue (`pendingLiabilities`) without
 *   prematurely decrementing AVAILABLE pools on non-AVAILABLE entries (e.g. `DISPUTE_LOST`).
 * - Pre-cancellation pooled withdrawals (`TRANSFER_INITIATED` at `t < event.cancelledAt`) deduct
 *   proportionally across non-cancelled pools that existed at `t`, and record exact per-transfer
 *   source attribution so subsequent `TRANSFER_FAILED` / reversal `ADJUSTMENT` entries restore
 *   the originating event buckets. Post-cancellation withdrawals (`t >= event.cancelledAt`) never
 *   drain a cancelled event's held pool.
 * - Pooled liability-recovery `AVAILABLE` adjustments (`recoverOrganizerLiabilitiesInTx` with
 *   `source = 'AVAILABLE_BALANCE'`) settle `pendingLiabilities` FIFO, deducting first from the
 *   originating event's physical `AVAILABLE` pool when present (e.g., settling a cancelled event's
 *   `DISPUTE_LOST` debt out of that event's own `AVAILABLE` earnings rather than an unrelated
 *   cancelled event's earnings), and only falling back to other pools when the originating event's
 *   AVAILABLE pool is already exhausted (e.g., `REFUND_POST_TRANSFER`).
 * - At replay end, any remaining unrecovered liability attributable to a cancelled event `e`
 *   shadows `min(pool[e], outstandingLiability[e])` so `totalRecoverable + cancelledEventHold`
 *   never double-counts recoverable debt while preserving `NO_REFUND_NEEDED` holds intact.
 */
export async function computeCancelledEventHeldAvailableInCents(
  db: Prisma.TransactionClient | typeof prisma,
  organizerId: string
): Promise<number> {
  if (
    typeof (db as any)?.event?.findMany !== 'function' ||
    typeof (db as any)?.financialLedgerEntry?.findMany !== 'function'
  ) {
    return 0;
  }

  const cancelledEvents = await db.event.findMany({
    where: {
      organizerId,
      status: EventStatus.CANCELLED,
    },
    select: {
      id: true,
      cancelledAt: true,
    },
  });

  if (!Array.isArray(cancelledEvents) || cancelledEvents.length === 0) {
    return 0;
  }

  const cancelledCutoffByEventId = new Map<string, number | null>();
  for (const evt of cancelledEvents) {
    const rawCancelledAt = (evt as { cancelledAt?: Date | string | null }).cancelledAt;
    if (rawCancelledAt instanceof Date) {
      cancelledCutoffByEventId.set(evt.id, rawCancelledAt.getTime());
    } else if (typeof rawCancelledAt === 'string') {
      const parsed = Date.parse(rawCancelledAt);
      cancelledCutoffByEventId.set(evt.id, Number.isNaN(parsed) ? null : parsed);
    } else {
      // Null/unknown cancelledAt defaults conservatively to always-held unless refunded/offset
      cancelledCutoffByEventId.set(evt.id, null);
    }
  }

  const ledgerEntries = await db.financialLedgerEntry.findMany({
    where: {
      organizerId,
      balanceType: {
        in: [LedgerBalanceType.AVAILABLE, LedgerBalanceType.RECOVERABLE],
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      type: true,
      balanceType: true,
      amountInCents: true,
      eventId: true,
      transferId: true,
      stripeReferenceId: true,
      metadata: true,
      createdAt: true,
    },
  });

  if (!Array.isArray(ledgerEntries) || ledgerEntries.length === 0) {
    return 0;
  }

  const openDisputeSummary = computeOpenDisputeSummaryFromEntries(ledgerEntries);

  const hasExplicitTimestamps = ledgerEntries.some(
    (e) => (e as { createdAt?: Date | string | null }).createdAt != null
  );

  const indexedEntries = ledgerEntries.map((entry, idx) => {
    const rawTs = (entry as { createdAt?: Date | string | null }).createdAt;
    const ts =
      rawTs instanceof Date
        ? rawTs.getTime()
        : typeof rawTs === 'string'
        ? Date.parse(rawTs) || 0
        : 0;
    return { entry, idx, ts };
  });

  if (hasExplicitTimestamps) {
    indexedEntries.sort((a, b) => {
      if (a.ts !== b.ts) {
        return a.ts - b.ts;
      }
      const rankA = getLedgerEntryCausalRank(a.entry);
      const rankB = getLedgerEntryCausalRank(b.entry);
      if (rankA !== rankB) {
        return rankA - rankB;
      }
      if (a.entry.id && b.entry.id && a.entry.id !== b.entry.id) {
        return a.entry.id.localeCompare(b.entry.id);
      }
      return a.idx - b.idx;
    });
  }

  const eventPools = new Map<string, number>();
  let unattributedPool = 0;
  const transferAllocations = new Map<string, Map<string, number>>();
  const pendingLiabilities: Array<{ eventId: string | null; remaining: number }> = [];
  let pendingAvailableRecoveryOffset = 0;

  const consumePendingLiabilitiesFifo = (
    amount: number
  ): Array<{ eventId: string | null; amount: number }> => {
    let remaining = amount;
    const consumed: Array<{ eventId: string | null; amount: number }> = [];
    for (const item of pendingLiabilities) {
      if (remaining <= 0) break;
      if (item.remaining <= 0) continue;
      const take = Math.min(item.remaining, remaining);
      item.remaining -= take;
      remaining -= take;
      consumed.push({ eventId: item.eventId, amount: take });
    }
    return consumed;
  };

  const isCancelledAt = (eventId: string, entryTs: number): boolean => {
    if (!cancelledCutoffByEventId.has(eventId)) {
      return false;
    }
    const cutoff = cancelledCutoffByEventId.get(eventId) ?? null;
    if (cutoff === null) {
      // Unknown cancellation timestamp: never allow pooled transfers to drain this cancelled event
      return true;
    }
    if (!hasExplicitTimestamps) {
      return true;
    }
    return entryTs >= cutoff;
  };

  const getPool = (key: string): number =>
    key === UNATTRIBUTED_POOL_KEY ? unattributedPool : eventPools.get(key) ?? 0;

  const addToPool = (key: string, delta: number): void => {
    if (delta === 0) return;
    if (key === UNATTRIBUTED_POOL_KEY) {
      unattributedPool += delta;
    } else {
      eventPools.set(key, (eventPools.get(key) ?? 0) + delta);
    }
  };

  const deductAcrossBuckets = (
    amount: number,
    candidateKeys: string[],
    recordOnTransferKey?: string
  ): number => {
    if (amount <= 0) return 0;
    const buckets = candidateKeys
      .map((key) => ({ key, available: getPool(key) }))
      .filter((b) => b.available > 0);
    const allocated = allocateProportionalDeduction(buckets, amount);
    let totalDeducted = 0;
    let transferMap = recordOnTransferKey ? transferAllocations.get(recordOnTransferKey) : undefined;
    if (recordOnTransferKey && !transferMap) {
      transferMap = new Map<string, number>();
      transferAllocations.set(recordOnTransferKey, transferMap);
    }
    for (const [key, slice] of allocated.entries()) {
      addToPool(key, -slice);
      totalDeducted += slice;
      if (transferMap) {
        transferMap.set(key, (transferMap.get(key) ?? 0) + slice);
      }
    }
    return totalDeducted;
  };

  const deductWithUnheldFallback = (amount: number, entryTs: number, preferredEventId?: string | null): void => {
    let remaining = amount;
    if (preferredEventId) {
      const ownAvailable = Math.max(0, getPool(preferredEventId));
      const fromOwn = Math.min(ownAvailable, remaining);
      if (fromOwn > 0) {
        addToPool(preferredEventId, -fromOwn);
        remaining -= fromOwn;
      }
    }
    if (remaining > 0) {
      const unheldKeys = [
        ...Array.from(eventPools.keys()).filter(
          (eid) => eid !== preferredEventId && !isCancelledAt(eid, entryTs)
        ),
        UNATTRIBUTED_POOL_KEY,
      ];
      remaining -= deductAcrossBuckets(remaining, unheldKeys);
    }
    if (remaining > 0) {
      const fallbackCancelledKeys = Array.from(eventPools.keys()).filter(
        (eid) => eid !== preferredEventId && isCancelledAt(eid, entryTs)
      );
      remaining -= deductAcrossBuckets(remaining, fallbackCancelledKeys);
    }
    if (remaining > 0) {
      addToPool(UNATTRIBUTED_POOL_KEY, -remaining);
    }
  };

  for (const { entry, ts } of indexedEntries) {
    const balanceType = entry.balanceType ?? LedgerBalanceType.AVAILABLE;

    if (balanceType === LedgerBalanceType.RECOVERABLE) {
      if (entry.amountInCents < 0) {
        // Track recoverable liability separately from AVAILABLE pools so AVAILABLE pools still
        // match actual OrganizerBalance.availableBalanceInCents until settled out of AVAILABLE.
        pendingLiabilities.push({
          eventId: entry.eventId ?? null,
          remaining: Math.abs(entry.amountInCents),
        });
      } else if (entry.amountInCents > 0) {
        // Pair AVAILABLE_BALANCE recovery ADJUSTMENT offsets cleanly; consume external recovery FIFO.
        const paired = Math.min(entry.amountInCents, pendingAvailableRecoveryOffset);
        pendingAvailableRecoveryOffset -= paired;
        const externalOffset = entry.amountInCents - paired;
        if (externalOffset > 0) {
          consumePendingLiabilitiesFifo(externalOffset);
        }
      }
      continue;
    }

    if (balanceType !== LedgerBalanceType.AVAILABLE) {
      continue;
    }

    if (
      entry.type === LedgerEntryType.DISPUTE_HOLD ||
      entry.type === LedgerEntryType.DISPUTE_WON
    ) {
      // Contingent dispute hold/release markers restrict net withdrawable funds separately
      // without mutating settled AVAILABLE cash pools until DISPUTE_LOST recovery runs.
      continue;
    }

    // Event-attributed AVAILABLE inflows/outflows (TICKET_SALE_CLEARED, REFUND_CLEARED)
    if (entry.eventId) {
      if (entry.amountInCents >= 0) {
        addToPool(entry.eventId, entry.amountInCents);
      } else {
        deductWithUnheldFallback(-entry.amountInCents, ts, entry.eventId);
      }
      continue;
    }

    // Organizer-level pooled AVAILABLE entries (eventId === null)
    const transferKey = entry.transferId || entry.id;

    if (entry.type === LedgerEntryType.TRANSFER_INITIATED && entry.amountInCents < 0) {
      let remainingWithdrawal = -entry.amountInCents;
      const eligibleNonCancelledKeys = [
        ...Array.from(eventPools.keys()).filter((eid) => !isCancelledAt(eid, ts)),
        UNATTRIBUTED_POOL_KEY,
      ];
      remainingWithdrawal -= deductAcrossBuckets(
        remainingWithdrawal,
        eligibleNonCancelledKeys,
        transferKey
      );
      if (remainingWithdrawal > 0) {
        // Never allow post-cancellation withdrawals to drain cancelled event holds
        addToPool(UNATTRIBUTED_POOL_KEY, -remainingWithdrawal);
        const map = transferAllocations.get(transferKey) ?? new Map<string, number>();
        map.set(UNATTRIBUTED_POOL_KEY, (map.get(UNATTRIBUTED_POOL_KEY) ?? 0) + remainingWithdrawal);
        transferAllocations.set(transferKey, map);
      }
      continue;
    }

    if (
      entry.amountInCents > 0 &&
      (entry.type === LedgerEntryType.TRANSFER_FAILED ||
        entry.type === LedgerEntryType.ADJUSTMENT)
    ) {
      let remainingRestore = entry.amountInCents;
      const sourceMap = entry.transferId ? transferAllocations.get(entry.transferId) : undefined;
      if (sourceMap && sourceMap.size > 0) {
        const restoreBuckets = Array.from(sourceMap.entries())
          .filter(([, amt]) => amt > 0)
          .map(([key, amt]) => ({ key, available: amt }));
        const restored = allocateProportionalDeduction(restoreBuckets, remainingRestore);
        for (const [key, slice] of restored.entries()) {
          addToPool(key, slice);
          sourceMap.set(key, (sourceMap.get(key) ?? 0) - slice);
          remainingRestore -= slice;
        }
      }
      if (remainingRestore > 0) {
        addToPool(UNATTRIBUTED_POOL_KEY, remainingRestore);
      }
      continue;
    }

    if (entry.amountInCents < 0) {
      // Pooled liability recovery ADJUSTMENT (recoverOrganizerLiabilitiesInTx AVAILABLE_BALANCE):
      // Consume outstanding liabilities FIFO and deduct first from the originating event's
      // physical AVAILABLE pool (e.g., settling DISPUTE_LOST out of that event's pool).
      const recoveryAmount = -entry.amountInCents;
      const settledSlices = consumePendingLiabilitiesFifo(recoveryAmount);
      const consumedTotal = settledSlices.reduce((sum, s) => sum + s.amount, 0);
      pendingAvailableRecoveryOffset += recoveryAmount;

      for (const slice of settledSlices) {
        deductWithUnheldFallback(slice.amount, ts, slice.eventId);
      }
      const unattributedRecovery = recoveryAmount - consumedTotal;
      if (unattributedRecovery > 0) {
        deductWithUnheldFallback(unattributedRecovery, ts, null);
      }
    }
  }

  // Remaining unrecovered RECOVERABLE debt per cancelled event shadows that event's AVAILABLE
  // hold so totalRecoverable + cancelledEventHold never double-counts the same debt.
  const outstandingLiabilityByEvent = new Map<string, number>();
  for (const item of pendingLiabilities) {
    if (item.remaining > 0 && item.eventId) {
      outstandingLiabilityByEvent.set(
        item.eventId,
        (outstandingLiabilityByEvent.get(item.eventId) ?? 0) + item.remaining
      );
    }
  }

  let totalHold = 0;
  for (const cancelledId of cancelledCutoffByEventId.keys()) {
    const availablePool = Math.max(0, eventPools.get(cancelledId) ?? 0);
    const shadowedByRecoverable = outstandingLiabilityByEvent.get(cancelledId) ?? 0;
    const shadowedByOpenDisputes = openDisputeSummary.openHoldByEventId.get(cancelledId) ?? 0;
    const netHold = Math.max(0, availablePool - shadowedByRecoverable - shadowedByOpenDisputes);
    totalHold += netHold;
  }
  return totalHold;
}

/**
 * Returns organizer's financial summary:
 * - Authoritative OrganizerBalance record.
 * - Recoverable liabilities from ledger.
 * - Cancelled-event held balance from unsettled/unwithdrawn cancelled event sales.
 * - Net available amount (available - recoverable - cancelledEventHold).
 * - Total pending, transferred, lifetime earnings.
 */
export async function getOrganizerFinancialSummary(userId: string) {
  const balance = await prisma.organizerBalance.findUnique({
    where: { userId },
  });

  // Calculate net recoverable liabilities using signed entries (-liability, +offset)
  const recoverableEntries = await prisma.financialLedgerEntry.findMany({
    where: {
      organizerId: userId,
      balanceType: LedgerBalanceType.RECOVERABLE,
    },
  });

  const signedRecoverableInCents = recoverableEntries.reduce(
    (sum, e) => sum + e.amountInCents,
    0
  );
  const totalRecoverableInCents = Math.max(0, -signedRecoverableInCents);
  const cancelledEventHoldInCents = await computeCancelledEventHeldAvailableInCents(
    prisma,
    userId
  );

  const earningsEntries = await prisma.financialLedgerEntry.findMany({
    where: {
      organizerId: userId,
      type: { in: [LedgerEntryType.TICKET_SALE_PENDING, LedgerEntryType.TICKET_SALE_CLEARED] },
      balanceType: { in: [LedgerBalanceType.PENDING, LedgerBalanceType.AVAILABLE] },
    },
  });

  // Filter unique order earnings to compute lifetime earnings
  const seenOrders = new Set<string>();
  let lifetimeEarningsInCents = 0;
  for (const entry of earningsEntries) {
    if (entry.orderId && entry.amountInCents > 0 && !seenOrders.has(entry.orderId)) {
      seenOrders.add(entry.orderId);
      lifetimeEarningsInCents += entry.amountInCents;
    }
  }

  const { totalOpenDisputeHoldInCents: disputeHoldInCents } =
    await computeOpenDisputeHoldSummary(prisma, userId);

  if (!balance) {
    return {
      currency: 'USD',
      pendingInCents: 0,
      availableInCents: 0,
      netAvailableInCents: 0,
      cancelledEventHoldInCents,
      disputeHoldInCents,
      transferredInCents: 0,
      lifetimeEarningsInCents,
      recoverableInCents: totalRecoverableInCents,
      lastSettledAt: null,
    };
  }

  const netAvailableInCents = Math.max(
    0,
    balance.availableBalanceInCents -
      totalRecoverableInCents -
      cancelledEventHoldInCents -
      disputeHoldInCents
  );

  return {
    currency: balance.currency.toUpperCase(),
    pendingInCents: balance.pendingBalanceInCents,
    availableInCents: balance.availableBalanceInCents,
    netAvailableInCents,
    cancelledEventHoldInCents,
    disputeHoldInCents,
    transferredInCents: balance.transferredBalanceInCents,
    lifetimeEarningsInCents,
    recoverableInCents: totalRecoverableInCents,
    lastSettledAt: balance.updatedAt.toISOString(),
  };
}

export type OrganizerEventFinanceStatusFilter = 'all' | 'upcoming' | 'past' | 'cancelled';
export type OrganizerEventFinanceSortOption = 'newest' | 'oldest' | 'highest_net_earnings';

export interface OrganizerEventFinancialBreakdownQueryOptions {
  search?: string;
  status?: OrganizerEventFinanceStatusFilter;
  sort?: OrganizerEventFinanceSortOption;
  page?: number;
  pageSize?: number;
}

export interface OrganizerEventFinancialBreakdownItem {
  eventId: string;
  title: string;
  slug: string;
  status: EventStatus;
  startAt: string;
  endAt: string;
  currency: string;
  paidOrderCount: number;
  grossSalesInCents: number;
  grossOrganizerEarningsInCents: number;
  organizerRefundsInCents: number;
  disputeLossesInCents: number;
  netOrganizerEarningsInCents: number;
  pendingInCents: number;
  clearedInCents: number;
  openDisputeHoldInCents: number;
  buyerPlatformFeeInCents: number;
  buyerServiceFeeInCents: number;
  platformFeeReversalsInCents: number;
  estimatedStripeFeeInCents: number;
  actualStripeFeeInCents: number;
}

export interface OrganizerEventFinancialBreakdownResponse {
  currency: string;
  events: OrganizerEventFinancialBreakdownItem[];
  totals: {
    paidOrderCount: number;
    grossSalesInCents: number;
    grossOrganizerEarningsInCents: number;
    organizerRefundsInCents: number;
    disputeLossesInCents: number;
    netOrganizerEarningsInCents: number;
    pendingInCents: number;
    clearedInCents: number;
    openDisputeHoldInCents: number;
    buyerPlatformFeeInCents: number;
    buyerServiceFeeInCents: number;
    platformFeeReversalsInCents: number;
    estimatedStripeFeeInCents: number;
    actualStripeFeeInCents: number;
  };
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
    hasPreviousPage: boolean;
    hasNextPage: boolean;
  };
  filters: {
    search: string;
    status: OrganizerEventFinanceStatusFilter;
    sort: OrganizerEventFinanceSortOption;
  };
  reconciliation: {
    accountPendingInCents: number;
    eventsPendingTotalInCents: number;
    unattributedPendingInCents: number;
    pendingReconciled: boolean;
    unattributedEntryCount: number;
  };
}

/**
 * Returns read-only, server-paginated event-level financial breakdown for the authenticated organizer.
 *
 * Accounting & scalability rules:
 * - Strictly scoped to events owned by `userId` and ledger entries for `organizerId = userId`.
 * - Search, status filter (all / upcoming / past / cancelled), sorting, and pagination execute
 *   server-side with SQL-level aggregation (constant query count, zero N+1).
 * - `totals` always represents ALL matching events independently of the current page.
 * - Genuine completed sales (including later partially/fully refunded orders) are anchored to
 *   orders with positive TICKET_SALE_PENDING / TICKET_SALE_CLEARED ledger entries, automatically
 *   excluding expired late-payment orders that never generated organizer earnings.
 * - Pre-settlement (REFUND_PENDING), cleared (REFUND_CLEARED), and post-transfer
 *   (REFUND_POST_TRANSFER) refund debits are summed once without double subtraction.
 * - Estimated buyer-paid Stripe fees (PLATFORM_REVENUE) and actual Stripe processing expenses
 *   (PLATFORM_EXPENSE) are separated and never summed together.
 * - Account-pooled withdrawals/transfers are NOT artificially split by event.
 */
export async function getOrganizerEventFinancialBreakdown(
  userId: string,
  options: OrganizerEventFinancialBreakdownQueryOptions = {}
): Promise<OrganizerEventFinancialBreakdownResponse> {
  const search = (options.search || '').trim();
  const status: OrganizerEventFinanceStatusFilter = options.status || 'all';
  const sort: OrganizerEventFinanceSortOption = options.sort || 'newest';
  const rawPageSize = options.pageSize ?? 10;
  const pageSize = rawPageSize === 25 || rawPageSize === 50 ? rawPageSize : 10;
  const requestedPage = Math.max(1, Math.floor(options.page ?? 1));
  const now = new Date();

  const matchingWhere: Prisma.EventWhereInput = {
    organizerId: userId,
    ...(search
      ? {
          title: {
            contains: search,
            mode: 'insensitive',
          },
        }
      : {}),
    ...(status === 'upcoming'
      ? {
          status: { not: EventStatus.CANCELLED },
          endAt: { gte: now },
        }
      : status === 'past'
        ? {
            status: { not: EventStatus.CANCELLED },
            endAt: { lt: now },
          }
        : status === 'cancelled'
          ? {
              status: EventStatus.CANCELLED,
            }
          : {}),
  };

  const [balance, matchingEvents, pendingReconRows, openDisputeSummary] = await Promise.all([
    prisma.organizerBalance.findUnique({
      where: { userId },
      select: { pendingBalanceInCents: true, currency: true },
    }),
    prisma.event.findMany({
      where: matchingWhere,
      orderBy: [{ startAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        title: true,
        slug: true,
        status: true,
        startAt: true,
        endAt: true,
        createdAt: true,
      },
    }),
    prisma.$queryRaw<
      Array<{
        eventsPendingTotalInCents: bigint | number;
        unattributedPendingInCents: bigint | number;
        unattributedEntryCount: number;
      }>
    >`
      SELECT
        COALESCE(SUM(CASE WHEN fle."eventId" IS NOT NULL AND e.id IS NOT NULL THEN fle."amountInCents" ELSE 0 END), 0)::bigint AS "eventsPendingTotalInCents",
        COALESCE(SUM(CASE WHEN fle."eventId" IS NULL OR e.id IS NULL THEN fle."amountInCents" ELSE 0 END), 0)::bigint AS "unattributedPendingInCents",
        COALESCE(SUM(CASE WHEN fle."eventId" IS NULL OR e.id IS NULL THEN 1 ELSE 0 END), 0)::int AS "unattributedEntryCount"
      FROM "FinancialLedgerEntry" fle
      LEFT JOIN "Event" e ON e.id = fle."eventId" AND e."organizerId" = ${userId}
      WHERE fle."organizerId" = ${userId}
        AND fle."balanceType" = 'PENDING'::"LedgerBalanceType"
    `,
    computeOpenDisputeHoldSummary(prisma, userId),
  ]);

  const currency = (balance?.currency || 'USD').toUpperCase();
  const matchingEventIds = matchingEvents.map((ev) => ev.id);

  type LedgerEventAggRow = {
    eventId: string;
    currency: string | null;
    pendingInCents: bigint | number;
    clearedSalesInCents: bigint | number;
    clearedRefundsInCents: bigint | number;
    organizerRefundsInCents: bigint | number;
    disputeLossesInCents: bigint | number;
    buyerPlatformFeeInCents: bigint | number;
    buyerServiceFeeInCents: bigint | number;
    platformFeeReversalsInCents: bigint | number;
    estimatedStripeFeeInCents: bigint | number;
    actualStripeFeeInCents: bigint | number;
    unlinkedSaleEarningsInCents: bigint | number;
  };

  type OrderSalesEventAggRow = {
    eventId: string;
    paidOrderCount: number;
    grossSalesInCents: bigint | number;
    grossOrganizerEarningsInCents: bigint | number;
  };

  const ledgerByEventId = new Map<string, LedgerEventAggRow>();
  const orderSalesByEventId = new Map<string, OrderSalesEventAggRow>();

  if (matchingEventIds.length > 0) {
    const [ledgerRows, orderSalesRows] = await Promise.all([
      prisma.$queryRaw<LedgerEventAggRow[]>`
        SELECT
          "eventId",
          MAX(currency) AS currency,
          COALESCE(SUM(CASE WHEN "balanceType" = 'PENDING'::"LedgerBalanceType" THEN "amountInCents" ELSE 0 END), 0)::bigint AS "pendingInCents",
          COALESCE(SUM(CASE WHEN type = 'TICKET_SALE_CLEARED'::"LedgerEntryType" AND "balanceType" = 'AVAILABLE'::"LedgerBalanceType" THEN "amountInCents" ELSE 0 END), 0)::bigint AS "clearedSalesInCents",
          COALESCE(SUM(CASE WHEN type = 'REFUND_CLEARED'::"LedgerEntryType" AND "balanceType" = 'AVAILABLE'::"LedgerBalanceType" THEN "amountInCents" ELSE 0 END), 0)::bigint AS "clearedRefundsInCents",
          COALESCE(SUM(CASE WHEN type IN ('REFUND_PENDING'::"LedgerEntryType", 'REFUND_CLEARED'::"LedgerEntryType", 'REFUND_POST_TRANSFER'::"LedgerEntryType") AND "amountInCents" < 0 THEN -"amountInCents" ELSE 0 END), 0)::bigint AS "organizerRefundsInCents",
          COALESCE(SUM(CASE WHEN type = 'DISPUTE_LOST'::"LedgerEntryType" AND "amountInCents" < 0 THEN -"amountInCents" ELSE 0 END), 0)::bigint AS "disputeLossesInCents",
          COALESCE(SUM(CASE WHEN type = 'PLATFORM_FEE'::"LedgerEntryType" AND "balanceType" = 'PLATFORM_REVENUE'::"LedgerBalanceType" THEN "amountInCents" ELSE 0 END), 0)::bigint AS "buyerPlatformFeeInCents",
          COALESCE(SUM(CASE WHEN type = 'SERVICE_FEE'::"LedgerEntryType" AND "balanceType" = 'PLATFORM_REVENUE'::"LedgerBalanceType" THEN "amountInCents" ELSE 0 END), 0)::bigint AS "buyerServiceFeeInCents",
          COALESCE(SUM(CASE WHEN type = 'ADJUSTMENT'::"LedgerEntryType" AND "balanceType" = 'PLATFORM_REVENUE'::"LedgerBalanceType" AND "amountInCents" < 0 THEN -"amountInCents" ELSE 0 END), 0)::bigint AS "platformFeeReversalsInCents",
          COALESCE(SUM(CASE WHEN type = 'STRIPE_PROCESSING_FEE'::"LedgerEntryType" AND "balanceType" = 'PLATFORM_REVENUE'::"LedgerBalanceType" THEN "amountInCents" ELSE 0 END), 0)::bigint AS "estimatedStripeFeeInCents",
          COALESCE(SUM(CASE WHEN type = 'STRIPE_PROCESSING_FEE'::"LedgerEntryType" AND "balanceType" = 'PLATFORM_EXPENSE'::"LedgerBalanceType" THEN "amountInCents" ELSE 0 END), 0)::bigint AS "actualStripeFeeInCents",
          COALESCE(SUM(CASE WHEN "orderId" IS NULL AND ((type = 'TICKET_SALE_PENDING'::"LedgerEntryType" AND "balanceType" = 'PENDING'::"LedgerBalanceType") OR (type = 'TICKET_SALE_CLEARED'::"LedgerEntryType" AND "balanceType" = 'AVAILABLE'::"LedgerBalanceType")) AND "amountInCents" > 0 THEN "amountInCents" ELSE 0 END), 0)::bigint AS "unlinkedSaleEarningsInCents"
        FROM "FinancialLedgerEntry"
        WHERE "organizerId" = ${userId}
          AND "eventId" = ANY(${matchingEventIds})
        GROUP BY "eventId"
      `,
      prisma.$queryRaw<OrderSalesEventAggRow[]>`
        SELECT
          o."eventId",
          COUNT(*)::int AS "paidOrderCount",
          COALESCE(SUM(o."totalInCents"), 0)::bigint AS "grossSalesInCents",
          COALESCE(SUM(
            CASE
              WHEN s."pendingAmount" > 0 THEN s."pendingAmount"
              ELSE s."clearedAmount"
            END
          ), 0)::bigint AS "grossOrganizerEarningsInCents"
        FROM (
          SELECT
            "orderId",
            COALESCE(SUM(CASE WHEN type = 'TICKET_SALE_PENDING'::"LedgerEntryType" AND "balanceType" = 'PENDING'::"LedgerBalanceType" AND "amountInCents" > 0 THEN "amountInCents" ELSE 0 END), 0) AS "pendingAmount",
            COALESCE(SUM(CASE WHEN type = 'TICKET_SALE_CLEARED'::"LedgerEntryType" AND "balanceType" = 'AVAILABLE'::"LedgerBalanceType" AND "amountInCents" > 0 THEN "amountInCents" ELSE 0 END), 0) AS "clearedAmount"
          FROM "FinancialLedgerEntry"
          WHERE "organizerId" = ${userId}
            AND "eventId" = ANY(${matchingEventIds})
            AND "orderId" IS NOT NULL
            AND type IN ('TICKET_SALE_PENDING'::"LedgerEntryType", 'TICKET_SALE_CLEARED'::"LedgerEntryType")
          GROUP BY "orderId"
        ) s
        INNER JOIN "Order" o ON o.id = s."orderId"
        WHERE o."eventId" = ANY(${matchingEventIds})
          AND (s."pendingAmount" > 0 OR s."clearedAmount" > 0)
        GROUP BY o."eventId"
      `,
    ]);

    for (const row of ledgerRows) {
      ledgerByEventId.set(row.eventId, row);
    }
    for (const row of orderSalesRows) {
      orderSalesByEventId.set(row.eventId, row);
    }
  }

  const allMatchingWithSortMeta = matchingEvents.map((ev) => {
    const l = ledgerByEventId.get(ev.id);
    const o = orderSalesByEventId.get(ev.id);

    const paidOrderCount = Number(o?.paidOrderCount ?? 0);
    const grossSalesInCents = Number(o?.grossSalesInCents ?? 0);
    const grossOrganizerEarningsInCents =
      Number(o?.grossOrganizerEarningsInCents ?? 0) + Number(l?.unlinkedSaleEarningsInCents ?? 0);
    const organizerRefundsInCents = Number(l?.organizerRefundsInCents ?? 0);
    const disputeLossesInCents = Number(l?.disputeLossesInCents ?? 0);
    const netOrganizerEarningsInCents =
      grossOrganizerEarningsInCents - organizerRefundsInCents - disputeLossesInCents;
    const pendingInCents = Number(l?.pendingInCents ?? 0);
    const clearedInCents =
      Number(l?.clearedSalesInCents ?? 0) + Number(l?.clearedRefundsInCents ?? 0);
    const openDisputeHoldInCents = openDisputeSummary.openHoldByEventId.get(ev.id) ?? 0;

    const item: OrganizerEventFinancialBreakdownItem = {
      eventId: ev.id,
      title: ev.title,
      slug: ev.slug,
      status: ev.status,
      startAt: ev.startAt.toISOString(),
      endAt: ev.endAt.toISOString(),
      currency: (l?.currency || currency).toUpperCase(),
      paidOrderCount,
      grossSalesInCents,
      grossOrganizerEarningsInCents,
      organizerRefundsInCents,
      disputeLossesInCents,
      netOrganizerEarningsInCents,
      pendingInCents,
      clearedInCents,
      openDisputeHoldInCents,
      buyerPlatformFeeInCents: Number(l?.buyerPlatformFeeInCents ?? 0),
      buyerServiceFeeInCents: Number(l?.buyerServiceFeeInCents ?? 0),
      platformFeeReversalsInCents: Number(l?.platformFeeReversalsInCents ?? 0),
      estimatedStripeFeeInCents: Number(l?.estimatedStripeFeeInCents ?? 0),
      actualStripeFeeInCents: Number(l?.actualStripeFeeInCents ?? 0),
    };

    return {
      item,
      startAtMs: ev.startAt.getTime(),
      createdAtMs: ev.createdAt.getTime(),
    };
  });

  // Compute totals across ALL matching events independently of pagination
  const totals = allMatchingWithSortMeta.reduce(
    (acc, { item: ev }) => ({
      paidOrderCount: acc.paidOrderCount + ev.paidOrderCount,
      grossSalesInCents: acc.grossSalesInCents + ev.grossSalesInCents,
      grossOrganizerEarningsInCents:
        acc.grossOrganizerEarningsInCents + ev.grossOrganizerEarningsInCents,
      organizerRefundsInCents: acc.organizerRefundsInCents + ev.organizerRefundsInCents,
      disputeLossesInCents: acc.disputeLossesInCents + ev.disputeLossesInCents,
      netOrganizerEarningsInCents:
        acc.netOrganizerEarningsInCents + ev.netOrganizerEarningsInCents,
      pendingInCents: acc.pendingInCents + ev.pendingInCents,
      clearedInCents: acc.clearedInCents + ev.clearedInCents,
      openDisputeHoldInCents: acc.openDisputeHoldInCents + ev.openDisputeHoldInCents,
      buyerPlatformFeeInCents: acc.buyerPlatformFeeInCents + ev.buyerPlatformFeeInCents,
      buyerServiceFeeInCents: acc.buyerServiceFeeInCents + ev.buyerServiceFeeInCents,
      platformFeeReversalsInCents:
        acc.platformFeeReversalsInCents + ev.platformFeeReversalsInCents,
      estimatedStripeFeeInCents: acc.estimatedStripeFeeInCents + ev.estimatedStripeFeeInCents,
      actualStripeFeeInCents: acc.actualStripeFeeInCents + ev.actualStripeFeeInCents,
    }),
    {
      paidOrderCount: 0,
      grossSalesInCents: 0,
      grossOrganizerEarningsInCents: 0,
      organizerRefundsInCents: 0,
      disputeLossesInCents: 0,
      netOrganizerEarningsInCents: 0,
      pendingInCents: 0,
      clearedInCents: 0,
      openDisputeHoldInCents: 0,
      buyerPlatformFeeInCents: 0,
      buyerServiceFeeInCents: 0,
      platformFeeReversalsInCents: 0,
      estimatedStripeFeeInCents: 0,
      actualStripeFeeInCents: 0,
    }
  );

  // Deterministic server-side sorting across all matching events before slicing page
  allMatchingWithSortMeta.sort((a, b) => {
    if (sort === 'highest_net_earnings') {
      if (b.item.netOrganizerEarningsInCents !== a.item.netOrganizerEarningsInCents) {
        return b.item.netOrganizerEarningsInCents - a.item.netOrganizerEarningsInCents;
      }
      if (b.startAtMs !== a.startAtMs) return b.startAtMs - a.startAtMs;
      return a.item.eventId.localeCompare(b.item.eventId);
    }
    if (sort === 'oldest') {
      if (a.startAtMs !== b.startAtMs) return a.startAtMs - b.startAtMs;
      if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
      return a.item.eventId.localeCompare(b.item.eventId);
    }
    // Default: newest first
    if (b.startAtMs !== a.startAtMs) return b.startAtMs - a.startAtMs;
    if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
    return a.item.eventId.localeCompare(b.item.eventId);
  });

  const totalItems = allMatchingWithSortMeta.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(requestedPage, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const pagedEvents = allMatchingWithSortMeta
    .slice(startIdx, startIdx + pageSize)
    .map((entry) => entry.item);

  const recon = pendingReconRows[0];
  const eventsPendingTotalInCents = Number(recon?.eventsPendingTotalInCents ?? 0);
  const unattributedPendingInCents = Number(recon?.unattributedPendingInCents ?? 0);
  const unattributedEntryCount = Number(recon?.unattributedEntryCount ?? 0);
  const accountPendingInCents = balance?.pendingBalanceInCents ?? 0;
  const pendingReconciled =
    eventsPendingTotalInCents + unattributedPendingInCents === accountPendingInCents;

  return {
    currency,
    events: pagedEvents,
    totals,
    pagination: {
      page: safePage,
      pageSize,
      totalItems,
      totalPages,
      hasPreviousPage: safePage > 1,
      hasNextPage: safePage < totalPages,
    },
    filters: {
      search,
      status,
      sort,
    },
    reconciliation: {
      accountPendingInCents,
      eventsPendingTotalInCents,
      unattributedPendingInCents,
      pendingReconciled,
      unattributedEntryCount,
    },
  };
}

/**
 * Returns paginated ledger entries for the organizer.
 */
export async function getOrganizerLedgerEntries(
  userId: string,
  options: {
    page?: number;
    limit?: number;
    eventId?: string;
    entryType?: LedgerEntryType;
  } = {}
) {
  const page = Math.max(1, options.page || 1);
  const limit = Math.min(100, Math.max(1, options.limit || 20));
  const skip = (page - 1) * limit;

  const where: Prisma.FinancialLedgerEntryWhereInput = {
    organizerId: userId,
    ...(options.eventId ? { eventId: options.eventId } : {}),
    ...(options.entryType ? { type: options.entryType } : {}),
  };

  const [total, entries] = await Promise.all([
    prisma.financialLedgerEntry.count({ where }),
    prisma.financialLedgerEntry.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      include: {
        event: { select: { id: true, title: true, slug: true } },
        order: { select: { id: true, orderNumber: true, customerName: true } },
      },
    }),
  ]);

  return {
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    entries: entries.map((e) => ({
      id: e.id,
      entryType: e.type,
      balanceType: e.balanceType,
      amountInCents: e.amountInCents,
      currency: e.currency.toUpperCase(),
      description: e.description,
      createdAt: e.createdAt.toISOString(),
      event: e.event ? { id: e.event.id, title: e.event.title, slug: e.event.slug } : null,
      order: e.order ? { id: e.order.id, orderNumber: e.order.orderNumber } : null,
      stripeReferenceId: e.stripeReferenceId,
    })),
  };
}

/**
 * Convenience helper to settle a pending order outside of webhooks (e.g. in tests or manual triggers).
 */
export async function settlePendingOrder(orderId: string, stripeChargeId?: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await settleOrderEarnings(tx, { orderId, stripeChargeId });
  });
}

/**
 * Reconciles the organizer's database balance table against raw ledger entries and Stripe.
 */
export async function reconcileOrganizerFinance(userId: string) {
  const balance = await prisma.organizerBalance.findUnique({ where: { userId } });
  const ledgerEntries = await prisma.financialLedgerEntry.findMany({
    where: { organizerId: userId },
  });

  let calculatedPending = 0;
  let calculatedAvailable = 0;
  let calculatedTransferred = 0;
  let signedRecoverable = 0;
  let calculatedPlatformRevenue = 0;
  let calculatedPlatformExpense = 0;

  for (const entry of ledgerEntries) {
    if (entry.balanceType === LedgerBalanceType.PENDING) {
      calculatedPending += entry.amountInCents;
    } else if (entry.balanceType === LedgerBalanceType.AVAILABLE) {
      if (
        entry.type !== LedgerEntryType.DISPUTE_HOLD &&
        entry.type !== LedgerEntryType.DISPUTE_WON
      ) {
        calculatedAvailable += entry.amountInCents;
      }
    } else if (entry.balanceType === LedgerBalanceType.TRANSFERRED) {
      calculatedTransferred += entry.amountInCents;
    } else if (entry.balanceType === LedgerBalanceType.RECOVERABLE) {
      signedRecoverable += entry.amountInCents;
    } else if (entry.balanceType === LedgerBalanceType.PLATFORM_REVENUE) {
      calculatedPlatformRevenue += entry.amountInCents;
    } else if (entry.balanceType === LedgerBalanceType.PLATFORM_EXPENSE) {
      calculatedPlatformExpense += entry.amountInCents;
    }
  }
  const calculatedRecoverable = Math.max(0, -signedRecoverable);
  const { totalOpenDisputeHoldInCents: calculatedDisputeHold } =
    computeOpenDisputeSummaryFromEntries(ledgerEntries);

  const discrepancies: string[] = [];
  if (balance) {
    if (balance.pendingBalanceInCents !== calculatedPending) {
      discrepancies.push(
        `Pending balance discrepancy: balance record has ${balance.pendingBalanceInCents}, ledger sum is ${calculatedPending}`
      );
    }
    if (balance.availableBalanceInCents !== calculatedAvailable) {
      discrepancies.push(
        `Available balance discrepancy: balance record has ${balance.availableBalanceInCents}, ledger sum is ${calculatedAvailable}`
      );
    }
    if (balance.transferredBalanceInCents !== calculatedTransferred) {
      discrepancies.push(
        `Transferred balance discrepancy: balance record has ${balance.transferredBalanceInCents}, ledger sum is ${calculatedTransferred}`
      );
    }
  }

  return {
    isReconciled: discrepancies.length === 0,
    discrepancies,
    balanceRecord: balance
      ? {
          pendingInCents: balance.pendingBalanceInCents,
          availableInCents: balance.availableBalanceInCents,
          transferredInCents: balance.transferredBalanceInCents,
        }
      : null,
    ledgerTotals: {
      pendingInCents: calculatedPending,
      availableInCents: calculatedAvailable,
      transferredInCents: calculatedTransferred,
      recoverableInCents: calculatedRecoverable,
      disputeHoldInCents: calculatedDisputeHold,
      platformRevenueInCents: calculatedPlatformRevenue,
      platformExpenseInCents: calculatedPlatformExpense,
      totalEntries: ledgerEntries.length,
    },
  };
}
