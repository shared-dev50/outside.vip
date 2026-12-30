import {
  LedgerBalanceType,
  LedgerEntryType,
  OrderRefundStatus,
  OrderStatus,
  PaymentProvider,
  PaymentStatus,
  PayoutStatus,
  Prisma,
  TransferStatus,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { redactSensitiveData } from '../finance/stripeError.js';
import { classifyOrderRefundCounterBucket } from '../refunds/refundAllocation.domain.js';
import type {
  AdminOrderStatusFilter,
  AdminPaymentStatusFilter,
  AdminRefundStatusFilter,
} from './admin.schemas.js';

export const OVERDUE_SETTLEMENT_GRACE_MS = 15 * 60 * 1000;

export function normalizeCurrency(currency: string | null | undefined): string {
  const normalized = (currency ?? 'USD').trim().toUpperCase();
  return normalized.length > 0 ? normalized : 'USD';
}

export function buildDateWhere(range?: {
  startDate?: Date;
  endDate?: Date;
}): Prisma.DateTimeFilter | undefined {
  if (!range?.startDate || !range?.endDate) {
    return undefined;
  }
  return {
    gte: range.startDate,
    lte: range.endDate,
  };
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export function buildPaginationMeta(page: number, limit: number, total: number): PaginationMeta {
  const totalPages = Math.ceil(total / limit);
  return {
    page,
    limit,
    total,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
}

export interface StatusAmountBucket {
  count: number;
  amountInCents: number;
}

export interface TransferStatusBucket extends StatusAmountBucket {
  reversedAmountInCents: number;
}

export interface AdminCurrencyFinanceReport {
  currency: string;
  orders: {
    paidOrderCount: number;
    completedPaidOrderCount: number;
    fullyRefundedOrderCount: number;
    freeOrderCount: number;
  };
  grossBuyerVolumeInCents: number;
  organizerTicketSalesInCents: number;
  ledgerOrganizerTicketSalesInCents: number;
  platformRevenue: {
    platformFeeInCents: number;
    serviceFeeInCents: number;
    grossOutsideVipFeeRevenueInCents: number;
    platformRevenueAdjustmentsInCents: number;
    refundFeeReversalsInCents: number;
    outsideVipNetFeeRevenueInCents: number;
    stripeProcessingFeesCollectedInCents: number;
    totalPlatformRevenueEntriesInCents: number;
  };
  platformExpenses: {
    actualStripeProcessingExpensesInCents: number;
    totalPlatformExpensesInCents: number;
  };
  stripeProcessingFeeNetVarianceInCents: number;
  netPlatformMarginInCents: number;
  refunds: {
    confirmed: {
      count: number;
      amountInCents: number;
      platformFeeReversedInCents: number;
      serviceFeeReversedInCents: number;
      organizerDebitInCents: number;
      platformExpenseInCents: number;
    };
    pending: StatusAmountBucket;
    manualReview: StatusAmountBucket;
    latePayment: StatusAmountBucket;
  };
  organizerBalances: {
    isSnapshot: true;
    organizerCount: number;
    pendingBalanceInCents: number;
    availableBalanceInCents: number;
    transferredBalanceInCents: number;
    recoverableLiabilityInCents: number;
  };
  transfers: {
    totalCount: number;
    reconciliationRequiredCount: number;
    byStatus: {
      pending: TransferStatusBucket;
      succeeded: TransferStatusBucket;
      failed: TransferStatusBucket;
      reversed: TransferStatusBucket;
    };
  };
  connectedPayouts: {
    totalCount: number;
    byStatus: {
      pending: StatusAmountBucket;
      paid: StatusAmountBucket;
      failed: StatusAmountBucket;
      cancelled: StatusAmountBucket;
    };
  };
  unrecordedActualStripeFeeOrders: {
    count: number;
    grossBuyerVolumeInCents: number;
  };
}

function emptyCurrencyFinanceReport(currency: string): AdminCurrencyFinanceReport {
  return {
    currency,
    orders: {
      paidOrderCount: 0,
      completedPaidOrderCount: 0,
      fullyRefundedOrderCount: 0,
      freeOrderCount: 0,
    },
    grossBuyerVolumeInCents: 0,
    organizerTicketSalesInCents: 0,
    ledgerOrganizerTicketSalesInCents: 0,
    platformRevenue: {
      platformFeeInCents: 0,
      serviceFeeInCents: 0,
      grossOutsideVipFeeRevenueInCents: 0,
      platformRevenueAdjustmentsInCents: 0,
      refundFeeReversalsInCents: 0,
      outsideVipNetFeeRevenueInCents: 0,
      stripeProcessingFeesCollectedInCents: 0,
      totalPlatformRevenueEntriesInCents: 0,
    },
    platformExpenses: {
      actualStripeProcessingExpensesInCents: 0,
      totalPlatformExpensesInCents: 0,
    },
    stripeProcessingFeeNetVarianceInCents: 0,
    netPlatformMarginInCents: 0,
    refunds: {
      confirmed: {
        count: 0,
        amountInCents: 0,
        platformFeeReversedInCents: 0,
        serviceFeeReversedInCents: 0,
        organizerDebitInCents: 0,
        platformExpenseInCents: 0,
      },
      pending: { count: 0, amountInCents: 0 },
      manualReview: { count: 0, amountInCents: 0 },
      latePayment: { count: 0, amountInCents: 0 },
    },
    organizerBalances: {
      isSnapshot: true,
      organizerCount: 0,
      pendingBalanceInCents: 0,
      availableBalanceInCents: 0,
      transferredBalanceInCents: 0,
      recoverableLiabilityInCents: 0,
    },
    transfers: {
      totalCount: 0,
      reconciliationRequiredCount: 0,
      byStatus: {
        pending: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
        succeeded: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
        failed: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
        reversed: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
      },
    },
    connectedPayouts: {
      totalCount: 0,
      byStatus: {
        pending: { count: 0, amountInCents: 0 },
        paid: { count: 0, amountInCents: 0 },
        failed: { count: 0, amountInCents: 0 },
        cancelled: { count: 0, amountInCents: 0 },
      },
    },
    unrecordedActualStripeFeeOrders: {
      count: 0,
      grossBuyerVolumeInCents: 0,
    },
  };
}

/**
 * Shared authoritative financial aggregation across Orders, FinancialLedgerEntry,
 * OrderRefund, OrganizerBalance, OrganizerTransfer, and ConnectedPayout.
 * When `organizerId` is provided, scopes every metric strictly to that organizer.
 * Never combines different currencies into a single total.
 */
export async function computeCurrencyFinanceBreakdown(params: {
  organizerId?: string;
  startDate?: Date;
  endDate?: Date;
}): Promise<AdminCurrencyFinanceReport[]> {
  const createdAtFilter = buildDateWhere(params);
  const organizerId = params.organizerId;

  const orderScopeWhere: Prisma.OrderWhereInput = {
    ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    ...(organizerId ? { event: { organizerId } } : {}),
  };
  const ledgerDateWhere: Prisma.FinancialLedgerEntryWhereInput = {
    ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    ...(organizerId ? { organizerId } : {}),
  };
  const refundWhere: Prisma.OrderRefundWhereInput = {
    ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    ...(organizerId ? { order: { event: { organizerId } } } : {}),
  };
  const balanceWhere: Prisma.OrganizerBalanceWhereInput = organizerId
    ? { userId: organizerId }
    : {};
  const recoverableWhere: Prisma.FinancialLedgerEntryWhereInput = {
    balanceType: LedgerBalanceType.RECOVERABLE,
    ...(organizerId ? { organizerId } : {}),
  };
  const transferWhere: Prisma.OrganizerTransferWhereInput = {
    ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    ...(organizerId ? { organizerId } : {}),
  };
  const payoutWhere: Prisma.ConnectedPayoutWhereInput = {
    ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    ...(organizerId ? { organizerId } : {}),
  };

  const [
    paidOrderGroups,
    freeOrderGroups,
    ledgerGroups,
    refundGroups,
    organizerBalanceGroups,
    recoverableLedgerGroups,
    transferGroups,
    reconciliationTransferGroups,
    payoutGroups,
    unrecordedStripeFeeOrderGroups,
  ] = await Promise.all([
    prisma.order.groupBy({
      by: ['currency', 'status'],
      where: {
        ...orderScopeWhere,
        status: { in: [OrderStatus.COMPLETED, OrderStatus.REFUNDED] },
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      },
      _count: { _all: true },
      _sum: {
        totalInCents: true,
        organizerNetInCents: true,
      },
    }),
    prisma.order.groupBy({
      by: ['currency'],
      where: {
        ...orderScopeWhere,
        status: OrderStatus.COMPLETED,
        OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
      },
      _count: { _all: true },
    }),
    prisma.financialLedgerEntry.groupBy({
      by: ['currency', 'balanceType', 'type'],
      where: {
        ...ledgerDateWhere,
        OR: [
          { balanceType: LedgerBalanceType.PLATFORM_REVENUE },
          { balanceType: LedgerBalanceType.PLATFORM_EXPENSE },
          {
            balanceType: LedgerBalanceType.PENDING,
            type: LedgerEntryType.TICKET_SALE_PENDING,
          },
        ],
      },
      _sum: { amountInCents: true },
    }),
    prisma.orderRefund.groupBy({
      by: ['currency', 'refundKind', 'status', 'resolutionAction'],
      where: refundWhere,
      _count: { _all: true },
      _sum: {
        amountInCents: true,
        platformFeeReversedInCents: true,
        serviceFeeReversedInCents: true,
        organizerDebitInCents: true,
        platformExpenseInCents: true,
      },
    }),
    prisma.organizerBalance.groupBy({
      by: ['currency'],
      where: balanceWhere,
      _count: { _all: true },
      _sum: {
        pendingBalanceInCents: true,
        availableBalanceInCents: true,
        transferredBalanceInCents: true,
      },
    }),
    prisma.financialLedgerEntry.groupBy({
      by: ['currency'],
      where: recoverableWhere,
      _sum: { amountInCents: true },
    }),
    prisma.organizerTransfer.groupBy({
      by: ['currency', 'status'],
      where: transferWhere,
      _count: { _all: true },
      _sum: {
        amountInCents: true,
        reversedAmountInCents: true,
      },
    }),
    prisma.organizerTransfer.groupBy({
      by: ['currency'],
      where: {
        ...transferWhere,
        reconciliationRequired: true,
      },
      _count: { _all: true },
    }),
    prisma.connectedPayout.groupBy({
      by: ['currency', 'status'],
      where: payoutWhere,
      _count: { _all: true },
      _sum: { amountInCents: true },
    }),
    prisma.order.groupBy({
      by: ['currency'],
      where: {
        ...orderScopeWhere,
        status: { in: [OrderStatus.COMPLETED, OrderStatus.REFUNDED] },
        paymentProvider: PaymentProvider.STRIPE,
        totalInCents: { gt: 0 },
        stripeActualFeeRecordedAt: null,
      },
      _count: { _all: true },
      _sum: { totalInCents: true },
    }),
  ]);

  const currencyMap = new Map<string, AdminCurrencyFinanceReport>();
  const getReport = (rawCurrency: string | null | undefined): AdminCurrencyFinanceReport => {
    const code = normalizeCurrency(rawCurrency);
    let existing = currencyMap.get(code);
    if (!existing) {
      existing = emptyCurrencyFinanceReport(code);
      currencyMap.set(code, existing);
    }
    return existing;
  };

  for (const row of paidOrderGroups) {
    const report = getReport(row.currency);
    const count = row._count._all;
    report.orders.paidOrderCount += count;
    if (row.status === OrderStatus.COMPLETED) {
      report.orders.completedPaidOrderCount += count;
    } else if (row.status === OrderStatus.REFUNDED) {
      report.orders.fullyRefundedOrderCount += count;
    }
    report.grossBuyerVolumeInCents += row._sum.totalInCents ?? 0;
    report.organizerTicketSalesInCents += row._sum.organizerNetInCents ?? 0;
  }

  for (const row of freeOrderGroups) {
    const report = getReport(row.currency);
    report.orders.freeOrderCount += row._count._all;
  }

  for (const row of ledgerGroups) {
    const report = getReport(row.currency);
    const amount = row._sum.amountInCents ?? 0;

    if (
      row.balanceType === LedgerBalanceType.PENDING &&
      row.type === LedgerEntryType.TICKET_SALE_PENDING
    ) {
      report.ledgerOrganizerTicketSalesInCents += amount;
      continue;
    }

    if (row.balanceType === LedgerBalanceType.PLATFORM_REVENUE) {
      report.platformRevenue.totalPlatformRevenueEntriesInCents += amount;
      if (row.type === LedgerEntryType.PLATFORM_FEE) {
        report.platformRevenue.platformFeeInCents += amount;
      } else if (row.type === LedgerEntryType.SERVICE_FEE) {
        report.platformRevenue.serviceFeeInCents += amount;
      } else if (row.type === LedgerEntryType.STRIPE_PROCESSING_FEE) {
        report.platformRevenue.stripeProcessingFeesCollectedInCents += amount;
      } else if (row.type === LedgerEntryType.ADJUSTMENT) {
        report.platformRevenue.platformRevenueAdjustmentsInCents += amount;
      }
      continue;
    }

    if (row.balanceType === LedgerBalanceType.PLATFORM_EXPENSE) {
      report.platformExpenses.totalPlatformExpensesInCents += amount;
      if (row.type === LedgerEntryType.STRIPE_PROCESSING_FEE) {
        report.platformExpenses.actualStripeProcessingExpensesInCents += amount;
      }
    }
  }

  for (const row of refundGroups) {
    const report = getReport(row.currency);
    const count = row._count._all;
    const amount = row._sum.amountInCents ?? 0;
    const bucket = classifyOrderRefundCounterBucket({
      refundKind: row.refundKind,
      status: row.status,
      resolutionAction: row.resolutionAction,
    });

    if (bucket === 'CONFIRMED') {
      report.refunds.confirmed.count += count;
      report.refunds.confirmed.amountInCents += amount;
      report.refunds.confirmed.platformFeeReversedInCents +=
        row._sum.platformFeeReversedInCents ?? 0;
      report.refunds.confirmed.serviceFeeReversedInCents +=
        row._sum.serviceFeeReversedInCents ?? 0;
      report.refunds.confirmed.organizerDebitInCents += row._sum.organizerDebitInCents ?? 0;
      report.refunds.confirmed.platformExpenseInCents += row._sum.platformExpenseInCents ?? 0;
    } else if (bucket === 'ACTIVE_PENDING') {
      if (row.status === OrderRefundStatus.MANUAL_REVIEW_REQUIRED) {
        report.refunds.manualReview.count += count;
        report.refunds.manualReview.amountInCents += amount;
      } else {
        report.refunds.pending.count += count;
        report.refunds.pending.amountInCents += amount;
      }
    } else if (bucket === 'LATE_PAYMENT') {
      if (row.status === OrderRefundStatus.SUCCEEDED) {
        report.refunds.latePayment.count += count;
        report.refunds.latePayment.amountInCents += amount;
      } else if (row.status === OrderRefundStatus.MANUAL_REVIEW_REQUIRED) {
        report.refunds.manualReview.count += count;
        report.refunds.manualReview.amountInCents += amount;
      }
    }
  }

  for (const row of organizerBalanceGroups) {
    const report = getReport(row.currency);
    report.organizerBalances.organizerCount += row._count._all;
    report.organizerBalances.pendingBalanceInCents += row._sum.pendingBalanceInCents ?? 0;
    report.organizerBalances.availableBalanceInCents += row._sum.availableBalanceInCents ?? 0;
    report.organizerBalances.transferredBalanceInCents += row._sum.transferredBalanceInCents ?? 0;
  }

  const signedRecoverableByCurrency = new Map<string, number>();
  for (const row of recoverableLedgerGroups) {
    const code = normalizeCurrency(row.currency);
    getReport(code);
    signedRecoverableByCurrency.set(
      code,
      (signedRecoverableByCurrency.get(code) ?? 0) + (row._sum.amountInCents ?? 0)
    );
  }
  for (const [code, signedRecoverable] of signedRecoverableByCurrency.entries()) {
    getReport(code).organizerBalances.recoverableLiabilityInCents = Math.max(0, -signedRecoverable);
  }

  for (const row of transferGroups) {
    const report = getReport(row.currency);
    const count = row._count._all;
    const amount = row._sum.amountInCents ?? 0;
    const reversed = row._sum.reversedAmountInCents ?? 0;

    report.transfers.totalCount += count;
    const statusMap: Record<
      TransferStatus,
      keyof AdminCurrencyFinanceReport['transfers']['byStatus']
    > = {
      [TransferStatus.PENDING]: 'pending',
      [TransferStatus.SUCCEEDED]: 'succeeded',
      [TransferStatus.FAILED]: 'failed',
      [TransferStatus.REVERSED]: 'reversed',
    };
    const key = statusMap[row.status];
    report.transfers.byStatus[key].count += count;
    report.transfers.byStatus[key].amountInCents += amount;
    report.transfers.byStatus[key].reversedAmountInCents += reversed;
  }

  for (const row of reconciliationTransferGroups) {
    const report = getReport(row.currency);
    report.transfers.reconciliationRequiredCount += row._count._all;
  }

  for (const row of payoutGroups) {
    const report = getReport(row.currency);
    const count = row._count._all;
    const amount = row._sum.amountInCents ?? 0;

    report.connectedPayouts.totalCount += count;
    const statusMap: Record<
      PayoutStatus,
      keyof AdminCurrencyFinanceReport['connectedPayouts']['byStatus']
    > = {
      [PayoutStatus.PENDING]: 'pending',
      [PayoutStatus.PAID]: 'paid',
      [PayoutStatus.FAILED]: 'failed',
      [PayoutStatus.CANCELLED]: 'cancelled',
    };
    const key = statusMap[row.status];
    report.connectedPayouts.byStatus[key].count += count;
    report.connectedPayouts.byStatus[key].amountInCents += amount;
  }

  for (const row of unrecordedStripeFeeOrderGroups) {
    const report = getReport(row.currency);
    report.unrecordedActualStripeFeeOrders.count += row._count._all;
    report.unrecordedActualStripeFeeOrders.grossBuyerVolumeInCents += row._sum.totalInCents ?? 0;
  }

  for (const report of currencyMap.values()) {
    report.platformRevenue.grossOutsideVipFeeRevenueInCents =
      report.platformRevenue.platformFeeInCents + report.platformRevenue.serviceFeeInCents;

    report.platformRevenue.refundFeeReversalsInCents = Math.max(
      0,
      -report.platformRevenue.platformRevenueAdjustmentsInCents
    );

    report.platformRevenue.outsideVipNetFeeRevenueInCents =
      report.platformRevenue.grossOutsideVipFeeRevenueInCents +
      report.platformRevenue.platformRevenueAdjustmentsInCents;

    report.stripeProcessingFeeNetVarianceInCents =
      report.platformRevenue.stripeProcessingFeesCollectedInCents -
      report.platformExpenses.actualStripeProcessingExpensesInCents;

    report.netPlatformMarginInCents =
      report.platformRevenue.totalPlatformRevenueEntriesInCents -
      report.platformExpenses.totalPlatformExpensesInCents;
  }

  return Array.from(currencyMap.values()).sort((a, b) =>
    a.currency.localeCompare(b.currency)
  );
}

const AUDIT_METADATA_BLOCKED_KEY_PATTERN =
  /pass|secret|token|hash|code|cookie|session|auth|stripeaccount|bank|routing|swift|iban|raw|payload|key|email|phone|ip/i;

const AUDIT_METADATA_ALLOWED_KEYS = new Set([
  'requestedRole',
  'previousRole',
  'newRole',
  'trigger',
  'path',
  'method',
  'scope',
  'orderNumber',
  'eventId',
  'resentTicketCount',
  'ticketCount',
  'amountInCents',
  'currency',
  'status',
  'reconciliationRequired',
  'reason',
  'country',
  'previousStatus',
  'newStatus',
  'actionTaken',
  'refundCount',
  'resolvedCount',
]);

export function sanitizeAuditMetadata(
  raw: Prisma.JsonValue | null | undefined
): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!AUDIT_METADATA_ALLOWED_KEYS.has(key) || AUDIT_METADATA_BLOCKED_KEY_PATTERN.test(key)) {
      continue;
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      sanitized[key] = value;
    } else if (typeof value === 'string') {
      sanitized[key] = redactSensitiveData(value).slice(0, 200);
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : null;
}

export function sanitizeOperationalErrorMessage(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const trimmed = redactSensitiveData(raw).trim();
  return trimmed.length > 0 ? trimmed.slice(0, 300) : null;
}

export type DerivedRefundStatus =
  | 'NONE'
  | 'PENDING'
  | 'PARTIAL'
  | 'FULL'
  | 'MANUAL_REVIEW_REQUIRED';

export function deriveOrderOperationalStatuses(params: {
  orderStatus: OrderStatus;
  paymentProvider: PaymentProvider;
  totalInCents: number;
  refundedAmountInCents: number;
  pendingRefundAmountInCents: number;
  latestTransactionStatus?: PaymentStatus | null;
  hasManualReviewRefund: boolean;
}): {
  paymentStatus: string;
  refundStatus: DerivedRefundStatus;
} {
  let paymentStatus: string;
  if (params.orderStatus === OrderStatus.EXPIRED) {
    paymentStatus = 'EXPIRED';
  } else if (params.orderStatus === OrderStatus.CANCELLED) {
    paymentStatus =
      params.latestTransactionStatus === PaymentStatus.FAILED ? 'FAILED' : 'CANCELLED';
  } else if (params.paymentProvider === PaymentProvider.FREE || params.totalInCents === 0) {
    paymentStatus = 'FREE';
  } else if (params.orderStatus === OrderStatus.REFUNDED) {
    paymentStatus = 'REFUNDED';
  } else if (params.orderStatus === OrderStatus.COMPLETED) {
    paymentStatus = 'PAID';
  } else if (params.latestTransactionStatus === PaymentStatus.FAILED) {
    paymentStatus = 'FAILED';
  } else if (params.orderStatus === OrderStatus.PENDING) {
    paymentStatus = 'PENDING';
  } else if (params.latestTransactionStatus) {
    paymentStatus = params.latestTransactionStatus;
  } else {
    paymentStatus = params.orderStatus;
  }

  let refundStatus: DerivedRefundStatus = 'NONE';
  if (params.hasManualReviewRefund) {
    refundStatus = 'MANUAL_REVIEW_REQUIRED';
  } else if (params.pendingRefundAmountInCents > 0) {
    refundStatus = 'PENDING';
  } else if (
    params.orderStatus === OrderStatus.REFUNDED ||
    (params.totalInCents > 0 && params.refundedAmountInCents >= params.totalInCents)
  ) {
    refundStatus = 'FULL';
  } else if (params.refundedAmountInCents > 0) {
    refundStatus = 'PARTIAL';
  }

  return { paymentStatus, refundStatus };
}

export function buildAdminOrderWhere(filters: {
  organizerId?: string;
  eventId?: string;
  search?: string;
  status?: AdminOrderStatusFilter[];
  paymentStatus?: AdminPaymentStatusFilter;
  refundStatus?: AdminRefundStatusFilter;
  startDate?: Date;
  endDate?: Date;
}): Prisma.OrderWhereInput {
  const andConditions: Prisma.OrderWhereInput[] = [];

  if (filters.organizerId) {
    andConditions.push({ event: { organizerId: filters.organizerId } });
  }

  if (filters.eventId) {
    andConditions.push({ eventId: filters.eventId });
  }

  if (filters.startDate && filters.endDate) {
    andConditions.push({
      createdAt: {
        gte: filters.startDate,
        lte: filters.endDate,
      },
    });
  }

  if (filters.status && filters.status.length > 0 && !filters.status.includes('ALL')) {
    const statusOrClauses: Prisma.OrderWhereInput[] = [];
    const standardOrderStatuses: OrderStatus[] = [];

    for (const s of filters.status) {
      if (s === 'PAID') {
        statusOrClauses.push({
          status: OrderStatus.COMPLETED,
          paymentProvider: { not: PaymentProvider.FREE },
          totalInCents: { gt: 0 },
        });
      } else if (s === 'FREE') {
        statusOrClauses.push({
          status: OrderStatus.COMPLETED,
          OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
        });
      } else if (s !== 'ALL') {
        standardOrderStatuses.push(s);
      }
    }

    if (standardOrderStatuses.length > 0) {
      statusOrClauses.push({ status: { in: standardOrderStatuses } });
    }

    if (statusOrClauses.length === 1) {
      andConditions.push(statusOrClauses[0]);
    } else if (statusOrClauses.length > 1) {
      andConditions.push({ OR: statusOrClauses });
    }
  }

  if (filters.paymentStatus) {
    if (filters.paymentStatus === 'FREE') {
      andConditions.push({
        status: OrderStatus.COMPLETED,
        OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
      });
    } else if (filters.paymentStatus === 'PAID') {
      andConditions.push({
        status: OrderStatus.COMPLETED,
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      });
    } else if (filters.paymentStatus === PaymentStatus.FAILED) {
      andConditions.push({
        transactions: { some: { status: PaymentStatus.FAILED } },
      });
    } else if (filters.paymentStatus === PaymentStatus.INITIATED) {
      andConditions.push({
        status: OrderStatus.PENDING,
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      });
    } else if (filters.paymentStatus === PaymentStatus.SUCCEEDED) {
      andConditions.push({
        OR: [
          { transactions: { some: { status: PaymentStatus.SUCCEEDED } } },
          {
            status: { in: [OrderStatus.COMPLETED, OrderStatus.REFUNDED] },
            paymentProvider: { not: PaymentProvider.FREE },
            totalInCents: { gt: 0 },
          },
        ],
      });
    } else if (filters.paymentStatus === PaymentStatus.REFUNDED) {
      andConditions.push({
        OR: [
          { status: OrderStatus.REFUNDED },
          { transactions: { some: { status: PaymentStatus.REFUNDED } } },
        ],
      });
    }
  }

  if (filters.refundStatus) {
    if (filters.refundStatus === 'MANUAL_REVIEW_REQUIRED') {
      andConditions.push({
        refunds: {
          some: {
            OR: [
              { status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED },
              { requiresManualResolution: true, resolvedAt: null },
            ],
          },
        },
      });
    } else if (filters.refundStatus === 'PENDING') {
      andConditions.push({ pendingRefundAmountInCents: { gt: 0 } });
    } else if (filters.refundStatus === 'FULL') {
      andConditions.push({ status: OrderStatus.REFUNDED });
    } else if (filters.refundStatus === 'PARTIAL') {
      andConditions.push({
        status: { not: OrderStatus.REFUNDED },
        refundedAmountInCents: { gt: 0 },
        pendingRefundAmountInCents: 0,
      });
    } else if (filters.refundStatus === 'NONE') {
      andConditions.push({
        status: { not: OrderStatus.REFUNDED },
        refundedAmountInCents: 0,
        pendingRefundAmountInCents: 0,
      });
    }
  }

  if (filters.search) {
    const normalizedOrderSearch = filters.search.startsWith('#')
      ? filters.search.slice(1).trim()
      : undefined;

    andConditions.push({
      OR: [
        { orderNumber: { contains: filters.search, mode: 'insensitive' } },
        ...(normalizedOrderSearch
          ? [{ orderNumber: { contains: normalizedOrderSearch, mode: 'insensitive' as const } }]
          : []),
        { event: { title: { contains: filters.search, mode: 'insensitive' } } },
      ],
    });
  }

  return andConditions.length > 0 ? { AND: andConditions } : {};
}

export async function queryPaginatedAdminOrders(filters: {
  organizerId?: string;
  eventId?: string;
  search?: string;
  status?: AdminOrderStatusFilter[];
  paymentStatus?: AdminPaymentStatusFilter;
  refundStatus?: AdminRefundStatusFilter;
  startDate?: Date;
  endDate?: Date;
  page: number;
  limit: number;
}) {
  const where = buildAdminOrderWhere(filters);
  const skip = (filters.page - 1) * filters.limit;

  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      skip,
      take: filters.limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        orderNumber: true,
        status: true,
        paymentProvider: true,
        currency: true,
        totalInCents: true,
        organizerNetInCents: true,
        refundedAmountInCents: true,
        pendingRefundAmountInCents: true,
        stripeSettlementStatus: true,
        createdAt: true,
        updatedAt: true,
        event: {
          select: {
            id: true,
            title: true,
            slug: true,
            startAt: true,
            organizer: {
              select: {
                id: true,
                name: true,
                organizer: {
                  select: {
                    displayName: true,
                    slug: true,
                  },
                },
              },
            },
          },
        },
        items: {
          select: {
            quantity: true,
          },
        },
        tickets: {
          select: {
            id: true,
            status: true,
            checkedInAt: true,
            ticketTier: {
              select: {
                name: true,
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        transactions: {
          select: {
            status: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        refunds: {
          where: {
            OR: [
              { status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED },
              { requiresManualResolution: true, resolvedAt: null },
            ],
          },
          select: { id: true },
          take: 1,
        },
      },
    }),
  ]);

  const items = orders.map((order) => {
    const ticketQuantityFromItems = order.items.reduce((sum, item) => sum + item.quantity, 0);
    const ticketQuantity =
      ticketQuantityFromItems > 0 ? ticketQuantityFromItems : order.tickets.length;

    const ticketStatusCounts = {
      total: order.tickets.length,
      issued: 0,
      checkedIn: 0,
      cancelled: 0,
      refundPending: 0,
      refunded: 0,
    };
    for (const t of order.tickets) {
      if (t.status === 'ISSUED') ticketStatusCounts.issued += 1;
      else if (t.status === 'CHECKED_IN') ticketStatusCounts.checkedIn += 1;
      else if (t.status === 'CANCELLED') ticketStatusCounts.cancelled += 1;
      else if (t.status === 'REFUND_PENDING') ticketStatusCounts.refundPending += 1;
      else if (t.status === 'REFUNDED') ticketStatusCounts.refunded += 1;
    }

    const { paymentStatus, refundStatus } = deriveOrderOperationalStatuses({
      orderStatus: order.status,
      paymentProvider: order.paymentProvider,
      totalInCents: order.totalInCents,
      refundedAmountInCents: order.refundedAmountInCents,
      pendingRefundAmountInCents: order.pendingRefundAmountInCents,
      latestTransactionStatus: order.transactions[0]?.status ?? null,
      hasManualReviewRefund: order.refunds.length > 0,
    });

    return {
      id: order.id,
      orderNumber: order.orderNumber,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
      event: {
        id: order.event.id,
        title: order.event.title,
        slug: order.event.slug,
        startAt: order.event.startAt.toISOString(),
      },
      organizer: {
        id: order.event.organizer.id,
        name: order.event.organizer.name,
        displayName: order.event.organizer.organizer?.displayName ?? order.event.organizer.name,
        slug: order.event.organizer.organizer?.slug ?? null,
      },
      ticketQuantity,
      ticketsSummary: ticketStatusCounts,
      tickets: order.tickets.map((ticket) => ({
        id: ticket.id,
        tierName: ticket.ticketTier.name,
        status: ticket.status,
        checkedInAt: ticket.checkedInAt ? ticket.checkedInAt.toISOString() : null,
      })),
      currency: normalizeCurrency(order.currency),
      totalInCents: order.totalInCents,
      organizerNetInCents: order.organizerNetInCents,
      orderStatus: order.status,
      paymentProvider: order.paymentProvider,
      paymentStatus,
      refundStatus,
      refundedAmountInCents: order.refundedAmountInCents,
      pendingRefundAmountInCents: order.pendingRefundAmountInCents,
      stripeSettlementStatus: order.stripeSettlementStatus,
    };
  });

  return {
    orders: items,
    pagination: buildPaginationMeta(filters.page, filters.limit, total),
  };
}
