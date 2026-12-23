import {
  AccountStatus,
  EmailOutboxStatus,
  EventStatus,
  LedgerBalanceType,
  LedgerEntryType,
  OrderRefundStatus,
  OrderStatus,
  PaymentProvider,
  PayoutStatus,
  Role,
  StripeSettlementStatus,
  TicketStatus,
  TransferStatus,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { classifyOrderRefundCounterBucket } from '../refunds/refundAllocation.domain.js';
import {
  computeCurrencyFinanceBreakdown,
  normalizeCurrency,
  OVERDUE_SETTLEMENT_GRACE_MS,
  type AdminCurrencyFinanceReport,
} from './admin.helpers.js';
import type { AdminFinanceQuery } from './admin.schemas.js';

export type {
  AdminCurrencyFinanceReport,
  StatusAmountBucket,
  TransferStatusBucket,
} from './admin.helpers.js';

export interface AdminOverviewCurrencySummary {
  currency: string;
  grossBuyerVolumeInCents: number;
  outsideVipGrossFeeRevenueInCents: number;
  refundFeeReversalsInCents: number;
  outsideVipNetFeeRevenueInCents: number;
  refundTotalsInCents: number;
  confirmedRefundCount: number;
  pendingRefundTotalsInCents: number;
  latePaymentRefundTotalsInCents: number;
}

export interface AdminOverviewDto {
  generatedAt: string;
  users: {
    total: number;
    organizers: number;
    organizerProfiles: number;
    active: number;
    suspended: number;
    disabled: number;
    verified: number;
    byRole: {
      attendee: number;
      organizer: number;
      admin: number;
    };
  };
  events: {
    total: number;
    byStatus: {
      draft: number;
      published: number;
      archived: number;
      cancelled: number;
    };
    upcomingPublished: number;
    pastPublished: number;
  };
  orders: {
    paidCompleted: number;
    paidRefunded: number;
    freeCompleted: number;
    byStatus: {
      pending: number;
      completed: number;
      cancelled: number;
      expired: number;
      refunded: number;
    };
  };
  tickets: {
    issued: number;
    checkedIn: number;
    byStatus: {
      issued: number;
      checkedIn: number;
      cancelled: number;
      refundPending: number;
      refunded: number;
    };
  };
  financialsByCurrency: AdminOverviewCurrencySummary[];
  alerts: {
    failedEmails: number;
    stuckSettlements: number;
    stuckSettlementsBreakdown: {
      failedPermanent: number;
      overduePending: number;
    };
    manualReviewRefunds: number;
    reconciliationRequiredTransfers: number;
    failedTransfers: number;
    failedPayouts: number;
  };
}

export interface AdminFinanceReportDto {
  generatedAt: string;
  filter: {
    isFiltered: boolean;
    startDate: string | null;
    endDate: string | null;
    dateFilterBasis: {
      orders: 'createdAt';
      ledgerEntries: 'createdAt';
      refunds: 'createdAt';
      transfers: 'createdAt';
      connectedPayouts: 'createdAt';
      organizerBalances: 'current_snapshot';
    };
  };
  currencies: AdminCurrencyFinanceReport[];
}

function emptyOverviewCurrency(currency: string): AdminOverviewCurrencySummary {
  return {
    currency,
    grossBuyerVolumeInCents: 0,
    outsideVipGrossFeeRevenueInCents: 0,
    refundFeeReversalsInCents: 0,
    outsideVipNetFeeRevenueInCents: 0,
    refundTotalsInCents: 0,
    confirmedRefundCount: 0,
    pendingRefundTotalsInCents: 0,
    latePaymentRefundTotalsInCents: 0,
  };
}

export async function getAdminOverview(): Promise<AdminOverviewDto> {
  const now = new Date();
  const overdueCutoff = new Date(now.getTime() - OVERDUE_SETTLEMENT_GRACE_MS);

  const [
    userGroups,
    verifiedUserCount,
    organizerProfileCount,
    eventGroups,
    upcomingPublishedCount,
    pastPublishedCount,
    orderStatusGroups,
    paidCompletedOrderCount,
    paidRefundedOrderCount,
    freeCompletedOrderCount,
    ticketGroups,
    paidVolumeGroups,
    platformRevenueLedgerGroups,
    refundGroups,
    failedEmailCount,
    failedPermanentSettlementCount,
    overduePendingSettlementCount,
    manualReviewRefundCount,
    reconciliationTransferCount,
    failedTransferCount,
    failedPayoutCount,
  ] = await Promise.all([
    prisma.user.groupBy({
      by: ['role', 'status'],
      _count: { _all: true },
    }),
    prisma.user.count({
      where: { emailVerified: true },
    }),
    prisma.organizerProfile.count(),
    prisma.event.groupBy({
      by: ['status'],
      _count: { _all: true },
    }),
    prisma.event.count({
      where: {
        status: EventStatus.PUBLISHED,
        endAt: { gte: now },
      },
    }),
    prisma.event.count({
      where: {
        status: EventStatus.PUBLISHED,
        endAt: { lt: now },
      },
    }),
    prisma.order.groupBy({
      by: ['status'],
      _count: { _all: true },
    }),
    prisma.order.count({
      where: {
        status: OrderStatus.COMPLETED,
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      },
    }),
    prisma.order.count({
      where: {
        status: OrderStatus.REFUNDED,
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      },
    }),
    prisma.order.count({
      where: {
        status: OrderStatus.COMPLETED,
        OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
      },
    }),
    prisma.ticket.groupBy({
      by: ['status'],
      _count: { _all: true },
    }),
    // Gross buyer transaction volume on paid orders (each order counted once: COMPLETED or REFUNDED)
    prisma.order.groupBy({
      by: ['currency'],
      where: {
        status: { in: [OrderStatus.COMPLETED, OrderStatus.REFUNDED] },
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      },
      _sum: { totalInCents: true },
    }),
    // Ledger-backed Outside.vip platform/service fees & refund fee reversals (excluding Stripe fee pass-through)
    prisma.financialLedgerEntry.groupBy({
      by: ['currency', 'type'],
      where: {
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        type: {
          in: [
            LedgerEntryType.PLATFORM_FEE,
            LedgerEntryType.SERVICE_FEE,
            LedgerEntryType.ADJUSTMENT,
          ],
        },
      },
      _sum: { amountInCents: true },
    }),
    prisma.orderRefund.groupBy({
      by: ['currency', 'refundKind', 'status', 'resolutionAction'],
      _sum: { amountInCents: true },
      _count: { _all: true },
    }),
    prisma.emailOutbox.count({
      where: { status: EmailOutboxStatus.FAILED_PERMANENT },
    }),
    prisma.order.count({
      where: {
        status: OrderStatus.COMPLETED,
        paymentProvider: PaymentProvider.STRIPE,
        stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT,
      },
    }),
    prisma.order.count({
      where: {
        status: OrderStatus.COMPLETED,
        paymentProvider: PaymentProvider.STRIPE,
        stripeSettlementStatus: StripeSettlementStatus.PENDING,
        stripeSettlementNextAttemptAt: { lt: overdueCutoff },
      },
    }),
    prisma.orderRefund.count({
      where: {
        OR: [
          { status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED },
          { requiresManualResolution: true, resolvedAt: null },
        ],
      },
    }),
    prisma.organizerTransfer.count({
      where: { reconciliationRequired: true },
    }),
    prisma.organizerTransfer.count({
      where: { status: TransferStatus.FAILED },
    }),
    prisma.connectedPayout.count({
      where: { status: PayoutStatus.FAILED },
    }),
  ]);

  let totalUsers = 0;
  let activeUsers = 0;
  let suspendedUsers = 0;
  let disabledUsers = 0;
  let attendeeUsers = 0;
  let organizerUsers = 0;
  let adminUsers = 0;

  for (const row of userGroups) {
    const count = row._count._all;
    totalUsers += count;

    if (row.status === AccountStatus.ACTIVE) activeUsers += count;
    else if (row.status === AccountStatus.SUSPENDED) suspendedUsers += count;
    else if (row.status === AccountStatus.DISABLED) disabledUsers += count;

    if (row.role === Role.ATTENDEE) attendeeUsers += count;
    else if (row.role === Role.ORGANIZER) organizerUsers += count;
    else if (row.role === Role.ADMIN) adminUsers += count;
  }

  const eventsByStatus = {
    draft: 0,
    preLaunch: 0,
    published: 0,
    archived: 0,
    cancelled: 0,
  };
  let totalEvents = 0;
  for (const row of eventGroups) {
    const count = row._count._all;
    totalEvents += count;
    if (row.status === EventStatus.DRAFT) eventsByStatus.draft += count;
    else if (row.status === EventStatus.PRE_LAUNCH) eventsByStatus.preLaunch += count;
    else if (row.status === EventStatus.PUBLISHED) eventsByStatus.published += count;
    else if (row.status === EventStatus.ARCHIVED) eventsByStatus.archived += count;
    else if (row.status === EventStatus.CANCELLED) eventsByStatus.cancelled += count;
  }

  const ordersByStatus = {
    pending: 0,
    completed: 0,
    cancelled: 0,
    expired: 0,
    refunded: 0,
  };
  for (const row of orderStatusGroups) {
    const count = row._count._all;
    if (row.status === OrderStatus.PENDING) ordersByStatus.pending += count;
    else if (row.status === OrderStatus.COMPLETED) ordersByStatus.completed += count;
    else if (row.status === OrderStatus.CANCELLED) ordersByStatus.cancelled += count;
    else if (row.status === OrderStatus.EXPIRED) ordersByStatus.expired += count;
    else if (row.status === OrderStatus.REFUNDED) ordersByStatus.refunded += count;
  }

  const ticketsByStatus = {
    issued: 0,
    checkedIn: 0,
    cancelled: 0,
    refundPending: 0,
    refunded: 0,
  };
  for (const row of ticketGroups) {
    const count = row._count._all;
    if (row.status === TicketStatus.ISSUED) ticketsByStatus.issued += count;
    else if (row.status === TicketStatus.CHECKED_IN) ticketsByStatus.checkedIn += count;
    else if (row.status === TicketStatus.CANCELLED) ticketsByStatus.cancelled += count;
    else if (row.status === TicketStatus.REFUND_PENDING) ticketsByStatus.refundPending += count;
    else if (row.status === TicketStatus.REFUNDED) ticketsByStatus.refunded += count;
  }

  const currencyMap = new Map<string, AdminOverviewCurrencySummary>();
  const getCurrencyRow = (rawCurrency: string | null | undefined): AdminOverviewCurrencySummary => {
    const code = normalizeCurrency(rawCurrency);
    let existing = currencyMap.get(code);
    if (!existing) {
      existing = emptyOverviewCurrency(code);
      currencyMap.set(code, existing);
    }
    return existing;
  };

  for (const row of paidVolumeGroups) {
    const target = getCurrencyRow(row.currency);
    target.grossBuyerVolumeInCents += row._sum.totalInCents ?? 0;
  }

  const adjustmentsByCurrency = new Map<string, number>();
  for (const row of platformRevenueLedgerGroups) {
    const code = normalizeCurrency(row.currency);
    const target = getCurrencyRow(code);
    const amount = row._sum.amountInCents ?? 0;
    if (row.type === LedgerEntryType.PLATFORM_FEE || row.type === LedgerEntryType.SERVICE_FEE) {
      target.outsideVipGrossFeeRevenueInCents += amount;
    } else if (row.type === LedgerEntryType.ADJUSTMENT) {
      adjustmentsByCurrency.set(code, (adjustmentsByCurrency.get(code) ?? 0) + amount);
    }
  }

  for (const [code, target] of currencyMap.entries()) {
    const signedAdj = adjustmentsByCurrency.get(code) ?? 0;
    target.refundFeeReversalsInCents = Math.max(0, -signedAdj);
    target.outsideVipNetFeeRevenueInCents = target.outsideVipGrossFeeRevenueInCents + signedAdj;
  }

  for (const row of refundGroups) {
    const target = getCurrencyRow(row.currency);
    const amount = row._sum.amountInCents ?? 0;
    const count = row._count._all;
    const bucket = classifyOrderRefundCounterBucket({
      refundKind: row.refundKind,
      status: row.status,
      resolutionAction: row.resolutionAction,
    });

    if (bucket === 'CONFIRMED') {
      target.refundTotalsInCents += amount;
      target.confirmedRefundCount += count;
    } else if (bucket === 'ACTIVE_PENDING') {
      target.pendingRefundTotalsInCents += amount;
    } else if (bucket === 'LATE_PAYMENT') {
      if (row.status === OrderRefundStatus.SUCCEEDED) {
        target.latePaymentRefundTotalsInCents += amount;
      }
    }
  }

  const financialsByCurrency = Array.from(currencyMap.values()).sort((a, b) =>
    a.currency.localeCompare(b.currency)
  );

  return {
    generatedAt: now.toISOString(),
    users: {
      total: totalUsers,
      organizers: organizerUsers,
      organizerProfiles: organizerProfileCount,
      active: activeUsers,
      suspended: suspendedUsers,
      disabled: disabledUsers,
      verified: verifiedUserCount,
      byRole: {
        attendee: attendeeUsers,
        organizer: organizerUsers,
        admin: adminUsers,
      },
    },
    events: {
      total: totalEvents,
      byStatus: eventsByStatus,
      upcomingPublished: upcomingPublishedCount,
      pastPublished: pastPublishedCount,
    },
    orders: {
      paidCompleted: paidCompletedOrderCount,
      paidRefunded: paidRefundedOrderCount,
      freeCompleted: freeCompletedOrderCount,
      byStatus: ordersByStatus,
    },
    tickets: {
      // Active valid tickets issued (tickets start as ISSUED and transition to CHECKED_IN upon scan)
      issued: ticketsByStatus.issued + ticketsByStatus.checkedIn,
      checkedIn: ticketsByStatus.checkedIn,
      byStatus: ticketsByStatus,
    },
    financialsByCurrency,
    alerts: {
      failedEmails: failedEmailCount,
      stuckSettlements: failedPermanentSettlementCount + overduePendingSettlementCount,
      stuckSettlementsBreakdown: {
        failedPermanent: failedPermanentSettlementCount,
        overduePending: overduePendingSettlementCount,
      },
      manualReviewRefunds: manualReviewRefundCount,
      reconciliationRequiredTransfers: reconciliationTransferCount,
      failedTransfers: failedTransferCount,
      failedPayouts: failedPayoutCount,
    },
  };
}

export async function getAdminFinanceReport(
  query: AdminFinanceQuery
): Promise<AdminFinanceReportDto> {
  const now = new Date();
  const currencies = await computeCurrencyFinanceBreakdown({
    startDate: query.startDate,
    endDate: query.endDate,
  });

  return {
    generatedAt: now.toISOString(),
    filter: {
      isFiltered: Boolean(query.startDate && query.endDate),
      startDate: query.startDate ? query.startDate.toISOString() : null,
      endDate: query.endDate ? query.endDate.toISOString() : null,
      dateFilterBasis: {
        orders: 'createdAt',
        ledgerEntries: 'createdAt',
        refunds: 'createdAt',
        transfers: 'createdAt',
        connectedPayouts: 'createdAt',
        organizerBalances: 'current_snapshot',
      },
    },
    currencies,
  };
}
