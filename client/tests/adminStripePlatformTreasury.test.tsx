import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  AdminStripePlatformTreasuryCard,
  AdminStripePlatformTreasuryView,
  TREASURY_AUTO_REFRESH_INTERVAL_MS,
  TREASURY_QUERY_KEY,
} from '../src/components/admin/AdminStripePlatformTreasuryCard';
import { AdminFinancePage } from '../src/pages/admin/AdminFinancePage';
import { AdminOverviewPage } from '../src/pages/admin/AdminOverviewPage';
import { api } from '../src/lib/api';
import type {
  AdminFinanceReportData,
  AdminOverviewData,
  AdminStripePlatformBalanceData,
} from '../src/types/admin';

const sampleTreasuryData: AdminStripePlatformBalanceData = {
  currency: 'USD',
  lastUpdatedAt: '2026-06-15T14:30:00.000Z',
  cached: false,
  cacheTtlSeconds: 60,
  stripeStatus: {
    available: true,
    errorCode: null,
    errorMessage: null,
  },
  stripeBalance: {
    availableInCents: 250000, // $2,500.00
    pendingInCents: 68500, // $685.00
  },
  bankPayouts: {
    totalPaidOutInCents: 120000, // $1,200.00
    paidOutCount: 3,
    internalTransfersInCents: 8607, // $86.07
    internalTransferCount: 1,
    pendingInCents: 60000, // $600.00
    pendingCount: 2,
    failedInCents: 30000, // $300.00
    failedCount: 1,
    canceledInCents: 0,
    canceledCount: 0,
    scannedPayoutCount: 7,
    isPartialHistory: false,
    recentPayouts: [
      {
        id: 'po_live_paid_1',
        amountInCents: 120000,
        currency: 'USD',
        status: 'paid',
        payoutType: 'bank_account',
        category: 'external_withdrawal',
        description: 'STRIPE PAYOUT',
        createdAt: '2026-06-10T10:00:00.000Z',
        arrivalDate: '2026-06-12T10:00:00.000Z',
        method: 'standard',
        failureCode: null,
        failureMessage: null,
      },
      {
        id: 'po_live_internal_1',
        amountInCents: 8607,
        currency: 'USD',
        status: 'paid',
        payoutType: 'payout_method',
        category: 'internal_stripe_transfer',
        description: 'Automatic balance transfer',
        createdAt: '2026-06-08T00:06:05.000Z',
        arrivalDate: '2026-06-08T00:00:00.000Z',
        method: 'standard',
        failureCode: null,
        failureMessage: null,
      },
      {
        id: 'po_live_transit_1',
        amountInCents: 60000,
        currency: 'USD',
        status: 'in_transit',
        payoutType: 'bank_account',
        category: 'external_withdrawal',
        description: null,
        createdAt: '2026-06-14T10:00:00.000Z',
        arrivalDate: '2026-06-16T10:00:00.000Z',
        method: 'standard',
        failureCode: null,
        failureMessage: null,
      },
      {
        id: 'po_live_failed_1',
        amountInCents: 30000,
        currency: 'USD',
        status: 'failed',
        payoutType: 'bank_account',
        category: 'external_withdrawal',
        description: null,
        createdAt: '2026-06-05T10:00:00.000Z',
        arrivalDate: '2026-06-07T10:00:00.000Z',
        method: 'standard',
        failureCode: 'account_closed',
        failureMessage: 'Destination bank account closed',
      },
    ],
  },
  organizerFunds: {
    isSnapshot: true,
    organizerCount: 4,
    pendingTransferInCents: 65000, // $650.00
    availableForTransferInCents: 110000, // $1,100.00
    inFlightTransfersInCents: 30000, // $300.00
    inFlightTransferCount: 1,
    reconciliationRequiredTransferCount: 1,
    totalOwedInPlatformInCents: 205000, // $2,050.00
    alreadyTransferredInCents: 450000, // $4,500.00
    transferredNetByTransfersInCents: 450000,
    transferLedgerVarianceInCents: 0,
    succeededTransferCount: 8,
    reversedTransferCount: 0,
    failedTransferCount: 0,
    failedTransferAmountInCents: 0,
    recoverableLiabilityInCents: 1000, // $10.00
  },
  outsideVip: {
    isAllTimeUsdLedger: true,
    platformFeeInCents: 68015,
    serviceFeeInCents: 5000,
    grossOutsideVipFeeRevenueInCents: 73015,
    refundFeeReversalsInCents: 450,
    outsideVipNetFeeRevenueInCents: 72565, // $725.65
  },
};

const sampleFinanceReport: AdminFinanceReportData = {
  generatedAt: '2026-06-15T14:30:00.000Z',
  filter: {
    isFiltered: false,
    startDate: null,
    endDate: null,
    dateFilterBasis: {
      orders: 'createdAt',
      ledgerEntries: 'createdAt',
      refunds: 'createdAt',
      transfers: 'createdAt',
      connectedPayouts: 'createdAt',
      organizerBalances: 'current_snapshot',
    },
  },
  currencies: [
    {
      currency: 'USD',
      orders: {
        paidOrderCount: 50,
        completedPaidOrderCount: 49,
        fullyRefundedOrderCount: 1,
        freeOrderCount: 2,
      },
      grossBuyerVolumeInCents: 757859, // $7,578.59
      organizerTicketSalesInCents: 655000,
      ledgerOrganizerTicketSalesInCents: 655000,
      platformRevenue: {
        platformFeeInCents: 68015,
        serviceFeeInCents: 5000,
        grossOutsideVipFeeRevenueInCents: 73015,
        platformRevenueAdjustmentsInCents: -450,
        refundFeeReversalsInCents: 450,
        outsideVipNetFeeRevenueInCents: 72565, // $725.65
        stripeProcessingFeesCollectedInCents: 25000,
        totalPlatformRevenueEntriesInCents: 97565,
      },
      platformExpenses: {
        actualStripeProcessingExpensesInCents: 24500,
        totalPlatformExpensesInCents: 24500,
      },
      stripeProcessingFeeNetVarianceInCents: 500,
      netPlatformMarginInCents: 73065,
      refunds: {
        confirmed: {
          count: 1,
          amountInCents: 4614, // $46.14
          platformFeeReversedInCents: 400,
          serviceFeeReversedInCents: 50,
          organizerDebitInCents: 4164,
          platformExpenseInCents: 164,
        },
        pending: { count: 0, amountInCents: 0 },
        manualReview: { count: 0, amountInCents: 0 },
        latePayment: { count: 0, amountInCents: 0 },
      },
      organizerBalances: {
        isSnapshot: true,
        organizerCount: 4,
        pendingBalanceInCents: 65000,
        availableBalanceInCents: 110000,
        transferredBalanceInCents: 450000,
        recoverableLiabilityInCents: 1000,
      },
      transfers: {
        totalCount: 9,
        reconciliationRequiredCount: 1,
        byStatus: {
          pending: { count: 1, amountInCents: 30000, reversedAmountInCents: 0 },
          succeeded: { count: 8, amountInCents: 450000, reversedAmountInCents: 0 },
          failed: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
          reversed: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
        },
      },
      connectedPayouts: {
        totalCount: 2,
        byStatus: {
          pending: { count: 0, amountInCents: 0 },
          paid: { count: 2, amountInCents: 400000 },
          failed: { count: 0, amountInCents: 0 },
          cancelled: { count: 0, amountInCents: 0 },
        },
      },
      unrecordedActualStripeFeeOrders: {
        count: 0,
        grossBuyerVolumeInCents: 0,
      },
    },
  ],
};

describe('AdminStripePlatformTreasuryCard & AdminFinancePage Integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders all four distinct financial sections with exact labels, values, payout statuses, and failure reasons', () => {
    const html = renderToStaticMarkup(
      <AdminStripePlatformTreasuryView
        data={sampleTreasuryData}
        isLoading={false}
        isRefreshing={false}
        error={null}
        onRefresh={() => {}}
      />
    );

    // Section A: Stripe Platform Balance
    expect(html).toContain('Stripe Platform Balance');
    expect(html).toContain('Stripe Available Balance');
    expect(html).toContain('$2,500.00');
    expect(html).toContain('Stripe Pending Balance');
    expect(html).toContain('$685.00');
    expect(html).toContain('potentially including organizer money');
    expect(html).toContain('does not include any separate Stripe Business Account balance');

    // Section B: Organizer Funds
    expect(html).toContain('Organizer Funds');
    expect(html).toContain('Pending Transfer');
    expect(html).toContain('$650.00');
    expect(html).toContain('Available for Transfer');
    expect(html).toContain('$1,100.00');
    expect(html).toContain('In-Flight Transfers');
    expect(html).toContain('$300.00');
    expect(html).toContain('Total Owed in Platform Ledger');
    expect(html).toContain('$2,050.00');
    expect(html).toContain('Transferred to Organizers (Net)');
    expect(html).toContain('$4,500.00');
    expect(html).toContain('Recoverable Liabilities (Owed to Platform)');
    expect(html).toContain('$10.00');

    // Section C: Outside.vip
    expect(html).toContain('Outside.vip Net Fee Revenue');
    expect(html).toContain('$725.65');
    expect(html).toContain('Accounting fee revenue is distinct from cash held in Stripe');

    // Section D: Bank Payouts & Internal Stripe Transfers
    expect(html).toContain('Bank Payouts');
    expect(html).toContain('Withdrawn to Bank (3)');
    expect(html).toContain('$1,200.00');
    expect(html).toContain('Internal Stripe Transfers (1)');
    expect(html).toContain('$86.07');
    expect(html).toContain('Pending / In-Transit (2)');
    expect(html).toContain('$600.00');
    expect(html).toContain('Failed Payouts (1)');
    expect(html).toContain('po_live_paid_1');
    expect(html).toContain('External Bank Withdrawal');
    expect(html).toContain('po_live_internal_1');
    expect(html).toContain('Internal Stripe Transfer');
    expect(html).toContain('Automatic balance transfer');
    expect(html).toContain('po_live_transit_1');
    expect(html).toContain('po_live_failed_1');
    expect(html).toContain('In Transit');
    expect(html).toContain('Destination bank account closed');
    expect(html).toContain('account_closed');

    // Last updated & Refresh button
    expect(html).toContain('Last updated:');
    expect(html).toContain('Refresh');
  });

  it('displays explicit partial-history notice when pagination safety cap is reached', () => {
    const partialData: AdminStripePlatformBalanceData = {
      ...sampleTreasuryData,
      cached: true,
      bankPayouts: {
        ...sampleTreasuryData.bankPayouts!,
        scannedPayoutCount: 2000,
        isPartialHistory: true,
      },
    };

    const html = renderToStaticMarkup(
      <AdminStripePlatformTreasuryView
        data={partialData}
        isLoading={false}
        isRefreshing={false}
        error={null}
        onRefresh={() => {}}
      />
    );

    expect(html).toContain('Partial History');
    expect(html).toContain('Partial payout history: pagination safety limit reached');
    expect(html).toContain('2,000');
    expect(html).toContain('Cached (60s TTL)');
  });

  it('preserves Organizer Funds and Outside.vip Net Fee Revenue when Stripe API is unavailable', () => {
    const degradedData: AdminStripePlatformBalanceData = {
      ...sampleTreasuryData,
      stripeStatus: {
        available: false,
        errorCode: 'STRIPE_SERVICE_UNAVAILABLE',
        errorMessage: 'Stripe is temporarily unreachable.',
      },
      stripeBalance: null,
      bankPayouts: null,
    };

    const html = renderToStaticMarkup(
      <AdminStripePlatformTreasuryView
        data={degradedData}
        isLoading={false}
        isRefreshing={false}
        error={null}
        onRefresh={() => {}}
      />
    );

    expect(html).toContain('Stripe Unavailable');
    expect(html).toContain('Live Stripe API data temporarily unavailable');
    expect(html).toContain('STRIPE_SERVICE_UNAVAILABLE');
    // Internal ledger sections still render accurately!
    expect(html).toContain('$2,050.00');
    expect(html).toContain('$4,500.00');
    expect(html).toContain('$725.65');
  });

  it('isolates full treasury endpoint failures without breaking existing AdminFinancePage ledger figures', () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Populate existing finance report query, while treasury query is in error state
    queryClient.setQueryData(
      ['admin', 'finance', { startDate: '', endDate: '' }],
      sampleFinanceReport
    );
    queryClient.setQueryDefaults(['admin', 'finance', 'stripe-platform-balance'], {
      queryFn: () => Promise.reject(new Error('Stripe endpoint unreachable')),
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/admin/finance']}>
          <AdminFinancePage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    // Existing live finance figures must remain untouched and visible
    expect(html).toContain('$7,578.59');
    expect(html).toContain('$725.65');
    expect(html).toContain('$46.14');
    expect(html).toContain('Gross Buyer Volume (GMV)');
    expect(html).toContain('Stripe Platform Balance, Organizer Funds &amp; Bank Payouts');
  });

  it('calls GET /api/admin/finance/stripe-platform-balance with and without ?refresh=true', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: sampleTreasuryData }),
    } as Response);

    const resDefault = await api.admin.getStripePlatformBalance();
    expect(resDefault.stripeBalance?.availableInCents).toBe(250000);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toMatch(
      /\/admin\/finance\/stripe-platform-balance$/
    );

    const resRefresh = await api.admin.getStripePlatformBalance({ refresh: true });
    expect(resRefresh.outsideVip.outsideVipNetFeeRevenueInCents).toBe(72565);
    expect(String(fetchSpy.mock.calls[1]?.[0])).toMatch(
      /\/admin\/finance\/stripe-platform-balance\?refresh=true$/
    );

    // Ensure container component renders cleanly with seeded cache
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['admin', 'finance', 'stripe-platform-balance'], sampleTreasuryData);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <AdminStripePlatformTreasuryCard />
      </QueryClientProvider>
    );
    expect(html).toContain('$2,500.00');
    expect(html).toContain('$725.65');
  });

  const sampleOverviewData: AdminOverviewData = {
    generatedAt: '2026-06-15T14:30:00.000Z',
    users: {
      total: 120,
      organizers: 10,
      organizerProfiles: 8,
      active: 118,
      suspended: 1,
      disabled: 1,
      verified: 110,
      byRole: { attendee: 109, organizer: 10, admin: 1 },
    },
    events: {
      total: 25,
      byStatus: { draft: 3, published: 20, archived: 1, cancelled: 1 },
      upcomingPublished: 12,
      pastPublished: 8,
    },
    orders: {
      paidCompleted: 49,
      paidRefunded: 1,
      freeCompleted: 2,
      byStatus: { pending: 0, completed: 51, cancelled: 0, expired: 0, refunded: 1 },
    },
    tickets: {
      issued: 100,
      checkedIn: 40,
      byStatus: { issued: 58, checkedIn: 40, cancelled: 0, refundPending: 0, refunded: 2 },
    },
    financialsByCurrency: [
      {
        currency: 'USD',
        grossBuyerVolumeInCents: 757859, // $7,578.59
        outsideVipGrossFeeRevenueInCents: 73015,
        refundFeeReversalsInCents: 450, // -$4.50
        outsideVipNetFeeRevenueInCents: 72565, // $725.65
        refundTotalsInCents: 4614, // $46.14
        confirmedRefundCount: 1,
        pendingRefundTotalsInCents: 0,
        latePaymentRefundTotalsInCents: 0,
      },
      {
        currency: 'KES',
        grossBuyerVolumeInCents: 112000,
        outsideVipGrossFeeRevenueInCents: 10190,
        refundFeeReversalsInCents: 0,
        outsideVipNetFeeRevenueInCents: 10190,
        refundTotalsInCents: 0,
        confirmedRefundCount: 0,
        pendingRefundTotalsInCents: 0,
        latePaymentRefundTotalsInCents: 0,
      },
    ],
    alerts: {
      failedEmails: 0,
      stuckSettlements: 0,
      stuckSettlementsBreakdown: { failedPermanent: 0, overduePending: 0 },
      manualReviewRefunds: 0,
      reconciliationRequiredTransfers: 0,
      failedTransfers: 0,
      failedPayouts: 0,
    },
  };

  it('renders Unwithdrawn Fee Revenue inside Volume & Outside.vip Fee Revenue by Currency directly beneath Outside.vip Net Fee Revenue', () => {
    const treasuryWithPaid225: AdminStripePlatformBalanceData = {
      ...sampleTreasuryData,
      bankPayouts: {
        ...sampleTreasuryData.bankPayouts!,
        totalPaidOutInCents: 22500, // $225.00 paid
        paidOutCount: 1,
        pendingInCents: 60000, // excluded
        pendingCount: 2,
        failedInCents: 30000, // excluded
        failedCount: 1,
        isPartialHistory: false,
      },
      outsideVip: {
        ...sampleTreasuryData.outsideVip,
        outsideVipNetFeeRevenueInCents: 72565, // $725.65
      },
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['admin', 'overview'], sampleOverviewData);
    queryClient.setQueryData(TREASURY_QUERY_KEY, treasuryWithPaid225);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/admin']}>
          <AdminOverviewPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    // Existing overview figures unchanged
    expect(html).toContain('Volume &amp; Outside.vip Fee Revenue by Currency');
    expect(html).toContain('$7,578.59');
    expect(html).toContain('$725.65');
    expect(html).toContain('$46.14');
    expect(html).toContain('-$4.50');

    // Unwithdrawn Fee Revenue = $725.65 - $225.00 = $500.65 (pending/in-transit/failed excluded)
    expect(html).toContain('Unwithdrawn Fee Revenue');
    expect(html).not.toContain('Fee Revenue Less Bank Payouts');
    expect(html).toContain('$500.65');
    expect(html).toContain('$725.65 net fee revenue − $225.00 paid to bank');

    // Verify exact layout order inside the USD card:
    // Gross Buyer Volume -> Outside.vip Net Fee Revenue -> Unwithdrawn Fee Revenue -> Confirmed Refunds -> Refund Fee Reversals
    const idxGmv = html.indexOf('Gross Buyer Volume');
    const idxNetRev = html.indexOf('Outside.vip Net Fee Revenue');
    const idxUnwithdrawn = html.indexOf('Unwithdrawn Fee Revenue');
    const idxRefunds = html.indexOf('Confirmed Refunds');
    const idxReversals = html.indexOf('Refund Fee Reversals');

    expect(idxGmv).toBeGreaterThan(-1);
    expect(idxNetRev).toBeGreaterThan(idxGmv);
    expect(idxUnwithdrawn).toBeGreaterThan(idxNetRev);
    expect(idxRefunds).toBeGreaterThan(idxUnwithdrawn);
    expect(idxReversals).toBeGreaterThan(idxRefunds);

    // Unwithdrawn Fee Revenue must appear only once (for USD, not for KES)
    expect(html.split('Unwithdrawn Fee Revenue').length - 1).toBe(1);
  });

  it('does not reduce Unwithdrawn Fee Revenue for internal Stripe Business Account transfers', () => {
    const treasuryWithInternalOnly: AdminStripePlatformBalanceData = {
      ...sampleTreasuryData,
      bankPayouts: {
        ...sampleTreasuryData.bankPayouts!,
        totalPaidOutInCents: 0, // $0.00 genuine external bank withdrawals
        paidOutCount: 0,
        internalTransfersInCents: 8607, // $86.07 internal Stripe transfer
        internalTransferCount: 1,
        pendingInCents: 0,
        pendingCount: 0,
        failedInCents: 0,
        failedCount: 0,
        isPartialHistory: false,
      },
      outsideVip: {
        ...sampleTreasuryData.outsideVip,
        outsideVipNetFeeRevenueInCents: 72565, // $725.65
      },
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['admin', 'overview'], sampleOverviewData);
    queryClient.setQueryData(TREASURY_QUERY_KEY, treasuryWithInternalOnly);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/admin']}>
          <AdminOverviewPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    // $725.65 net fee revenue - $0.00 external bank withdrawals = $725.65 (not reduced by $86.07 internal transfer)
    expect(html).toContain('$725.65 net fee revenue − $0.00 paid to bank');
    expect(html).toContain('excludes internal Stripe transfers');
    expect(html).not.toContain('$639.58');
  });

  it('shows Incomplete warning when Stripe payout history is partial and Unavailable when Stripe data is unavailable on AdminOverviewPage', () => {
    const qcPartial = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qcPartial.setQueryData(['admin', 'overview'], sampleOverviewData);
    qcPartial.setQueryData(TREASURY_QUERY_KEY, {
      ...sampleTreasuryData,
      bankPayouts: {
        ...sampleTreasuryData.bankPayouts!,
        totalPaidOutInCents: 22500,
        scannedPayoutCount: 2000,
        isPartialHistory: true,
      },
    });

    const htmlPartial = renderToStaticMarkup(
      <QueryClientProvider client={qcPartial}>
        <MemoryRouter initialEntries={['/admin']}>
          <AdminOverviewPage />
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(htmlPartial).toContain('$500.65');
    expect(htmlPartial).toContain('Incomplete: Stripe payout history capped at 2,000 payouts');

    const qcUnavailable = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qcUnavailable.setQueryData(['admin', 'overview'], sampleOverviewData);
    qcUnavailable.setQueryData(TREASURY_QUERY_KEY, {
      ...sampleTreasuryData,
      stripeStatus: {
        available: false,
        errorCode: 'STRIPE_SERVICE_UNAVAILABLE',
        errorMessage: 'Stripe unavailable',
      },
      stripeBalance: null,
      bankPayouts: null,
    });

    const htmlUnavailable = renderToStaticMarkup(
      <QueryClientProvider client={qcUnavailable}>
        <MemoryRouter initialEntries={['/admin']}>
          <AdminOverviewPage />
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(htmlUnavailable).toContain('Unwithdrawn Fee Revenue');
    expect(htmlUnavailable).not.toContain('Fee Revenue Less Bank Payouts');
    expect(htmlUnavailable).toContain('Unavailable');
    expect(htmlUnavailable).toContain(
      'Stripe paid payout data is unavailable (not treated as $0.00).'
    );
    // Must not compute $725.65 as if payouts were $0
    expect(htmlUnavailable).not.toContain('$725.65 net fee revenue − $0.00');
  });

  it('reuses existing React Query Stripe treasury cache on AdminOverviewPage without creating a duplicate API request', () => {
    const getOverviewSpy = vi.spyOn(api.admin, 'getOverview').mockResolvedValue(sampleOverviewData);
    const getTreasurySpy = vi
      .spyOn(api.admin, 'getStripePlatformBalance')
      .mockResolvedValue(sampleTreasuryData);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['admin', 'overview'], sampleOverviewData);
    qc.setQueryData(TREASURY_QUERY_KEY, {
      ...sampleTreasuryData,
      bankPayouts: { ...sampleTreasuryData.bankPayouts!, totalPaidOutInCents: 22500 },
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/admin']}>
          <AdminOverviewPage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(html).toContain('$500.65');
    expect(getOverviewSpy).not.toHaveBeenCalled();
    expect(getTreasurySpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Mounted Refresh Behaviour Tests (Initial Fetch, 5m Auto-Refresh, Visibility,
// Manual Refresh, Failure Retention, Unmount Cleanup)
// ---------------------------------------------------------------------------
class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: any = null;
  currentTarget: any = null;
  propagationStopped = false;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
}

class MiniNode {
  nodeType: number;
  parentNode: MiniElement | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  constructor(nodeType: number, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx < this.parentNode.childNodes.length - 1
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }
  appendChild(child: MiniNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as MiniElement;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newChild: MiniNode, refChild: MiniNode | null) {
    if (!refChild) return this.appendChild(newChild);
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
    const idx = this.childNodes.indexOf(refChild);
    if (idx === -1) return this.appendChild(newChild);
    newChild.parentNode = this as unknown as MiniElement;
    this.childNodes.splice(idx, 0, newChild);
    return newChild;
  }
  removeChild(child: MiniNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
}

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.nodeValue = String(text);
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(val: string) {
    this.nodeValue = String(val);
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  nodeName: string;
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, Array<(e: any) => void>> = {};
  disabled = false;
  type = '';
  className = '';
  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
  }
  setAttribute(name: string, val: string) {
    const str = String(val);
    this.attributes[name] = str;
    if (name === 'class') this.className = str;
    if (name === 'type') this.type = str;
    if (name === 'disabled') this.disabled = true;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name === 'disabled') this.disabled = false;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
  }
  dispatchEvent(ev: MiniEvent) {
    ev.target = this;
    let curr: MiniElement | null = this;
    while (curr) {
      ev.currentTarget = curr;
      const list = curr.listeners[ev.type] || [];
      for (const fn of [...list]) fn(ev);
      if (ev.propagationStopped || !ev.bubbles) break;
      curr = curr.parentNode;
    }
    return !ev.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click'));
  }
  get textContent(): string {
    return this.childNodes.map((c: any) => c.textContent ?? '').join('');
  }
  set textContent(val: string) {
    this.childNodes = [];
    if (val) this.appendChild(new MiniText(val, this.ownerDocument));
  }
  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      if (node instanceof MiniElement) {
        if (predicate(node)) out.push(node);
        for (const c of node.childNodes) walk(c);
      }
    };
    walk(this);
    return out;
  }
}

class MiniDocument extends MiniNode {
  defaultView: any = null;
  activeElement: any = null;
  visibilityState: 'visible' | 'hidden' = 'visible';
  body: MiniElement;
  head: MiniElement;
  documentElement: MiniElement;
  listeners: Record<string, Array<(e: any) => void>> = {};
  constructor() {
    super(9, null as any);
    this.ownerDocument = this;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  addEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
  }
  setVisibility(state: 'visible' | 'hidden') {
    this.visibilityState = state;
    const ev = new MiniEvent('visibilitychange', { bubbles: false });
    const list = this.listeners['visibilitychange'] || [];
    for (const fn of [...list]) fn(ev);
  }
  createElement(tag: string) {
    return new MiniElement(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string) {
    return new MiniText(text, this);
  }
  createComment(text: string) {
    return new MiniText(text, this);
  }
  createDocumentFragment() {
    return new MiniNode(11, this);
  }
}

function makeTreasurySnapshot(
  overrides: Partial<AdminStripePlatformBalanceData> = {}
): AdminStripePlatformBalanceData {
  return {
    ...sampleTreasuryData,
    ...overrides,
  };
}

describe('AdminStripePlatformTreasuryCard — Automatic & Visibility-Aware Refresh Behaviour', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;
  let origWindow: any;
  let origDocument: any;
  let origHTMLElement: any;
  let origNode: any;
  let origActEnv: any;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T14:30:00.000Z'));

    origWindow = (globalThis as any).window;
    origDocument = (globalThis as any).document;
    origHTMLElement = (globalThis as any).HTMLElement;
    origNode = (globalThis as any).Node;
    origActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;

    doc = new MiniDocument();
    const fakeWindow: any = {
      document: doc,
      addEventListener: () => {},
      removeEventListener: () => {},
      navigator: { userAgent: 'vitest' },
      location: { href: 'http://localhost/admin/finance', pathname: '/admin/finance', search: '' },
      HTMLElement: MiniElement,
      HTMLInputElement: MiniElement,
      HTMLTextAreaElement: MiniElement,
      HTMLSelectElement: MiniElement,
      HTMLIFrameElement: MiniElement,
      SVGElement: MiniElement,
      Element: MiniElement,
      Node: MiniNode,
      Event: MiniEvent,
    };
    doc.defaultView = fakeWindow;

    (globalThis as any).window = fakeWindow;
    (globalThis as any).document = doc;
    (globalThis as any).HTMLElement = MiniElement;
    (globalThis as any).Node = MiniNode;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    container = doc.createElement('div');
    doc.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDocument;
    (globalThis as any).HTMLElement = origHTMLElement;
    (globalThis as any).Node = origNode;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = origActEnv;
  });

  const mountTreasuryCard = async (queryClient?: QueryClient) => {
    const qc =
      queryClient ??
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            refetchOnWindowFocus: false,
          },
        },
      });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <AdminStripePlatformTreasuryCard />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    return qc;
  };

  it('fetches immediately on mount (using cache) and auto-refreshes every 5 minutes without rerunning historical finance report', async () => {
    const getFinanceSpy = vi
      .spyOn(api.admin, 'getFinance')
      .mockResolvedValue(sampleFinanceReport);
    const getTreasurySpy = vi
      .spyOn(api.admin, 'getStripePlatformBalance')
      .mockResolvedValueOnce(
        makeTreasurySnapshot({
          lastUpdatedAt: '2026-06-15T14:30:00.000Z',
          stripeBalance: { availableInCents: 250000, pendingInCents: 68500 },
        })
      )
      .mockResolvedValueOnce(
        makeTreasurySnapshot({
          lastUpdatedAt: '2026-06-15T14:35:00.000Z',
          stripeBalance: { availableInCents: 275000, pendingInCents: 50000 },
        })
      );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/admin/finance']}>
            <AdminFinancePage />
          </MemoryRouter>
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // 1. Immediate fetch on mount without ?refresh=true
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);
    expect(getTreasurySpy).toHaveBeenNthCalledWith(1);
    expect(getFinanceSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('$2,500.00');

    // 2. No extra fetch before 5 minutes (4m 59s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TREASURY_AUTO_REFRESH_INTERVAL_MS - 1000);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);

    // 3. Automatic refresh fires at 5 minutes (300,000 ms), using cached endpoint (no ?refresh=true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(2);
    expect(getTreasurySpy).toHaveBeenNthCalledWith(2, undefined);
    // Historical finance report must NOT be rerun by treasury polling
    expect(getFinanceSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('$2,750.00');
  });

  it('pauses polling while hidden, skips immediate fetch on early return (<5m), and refreshes once on stale return (>=5m) without duplicates', async () => {
    const getTreasurySpy = vi
      .spyOn(api.admin, 'getStripePlatformBalance')
      .mockResolvedValue(makeTreasurySnapshot());

    await mountTreasuryCard();
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);

    // Hide tab for 10 minutes -> ZERO background calls while hidden
    await act(async () => {
      doc.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);

    // Return to visible after >= 5 minutes -> refreshes immediately ONCE
    await act(async () => {
      doc.setVisibility('visible');
      await Promise.resolve();
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(2);
    expect(getTreasurySpy).toHaveBeenNthCalledWith(2, undefined);

    // Advancing 1 second after return must NOT cause a duplicate timer fire
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(2);

    // Hide again for only 2 minutes (< 5 minutes), then return -> NO immediate fetch
    await act(async () => {
      doc.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      doc.setVisibility('visible');
      await Promise.resolve();
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(2);

    // Wait the remaining 3 minutes (minus 1s already elapsed) -> single scheduled refresh fires
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(3);
  });

  it('manual Refresh bypasses Redis cache (?refresh=true), shows loading feedback, prevents overlapping requests, and resets the 5-minute timer', async () => {
    let resolveManual: ((val: AdminStripePlatformBalanceData) => void) | null = null;
    const getTreasurySpy = vi
      .spyOn(api.admin, 'getStripePlatformBalance')
      .mockResolvedValueOnce(
        makeTreasurySnapshot({
          stripeBalance: { availableInCents: 250000, pendingInCents: 68500 },
        })
      )
      .mockImplementationOnce(
        () =>
          new Promise<AdminStripePlatformBalanceData>((resolve) => {
            resolveManual = resolve;
          })
      );

    await mountTreasuryCard();
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);

    // Advance 4m 50s (10s before auto-poll would have fired)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TREASURY_AUTO_REFRESH_INTERVAL_MS - 10_000);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);

    const findRefreshBtn = () =>
      container.findAll(
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.textContent.includes('Refresh') || el.textContent.includes('Refreshing...'))
      )[0];

    const btn = findRefreshBtn();
    expect(btn).toBeDefined();

    // Trigger manual refresh twice rapidly while first is in flight
    await act(async () => {
      btn.click();
      btn.click();
    });

    // Only one in-flight call, with { refresh: true }, and button disabled with loading label
    expect(getTreasurySpy).toHaveBeenCalledTimes(2);
    expect(getTreasurySpy).toHaveBeenNthCalledWith(2, { refresh: true });
    expect(findRefreshBtn().disabled).toBe(true);
    expect(findRefreshBtn().textContent).toContain('Refreshing...');

    // Even if visibility changes while in flight, no overlapping request is sent
    await act(async () => {
      doc.setVisibility('hidden');
      doc.setVisibility('visible');
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(2);

    // Complete manual refresh
    await act(async () => {
      resolveManual!(
        makeTreasurySnapshot({
          lastUpdatedAt: '2026-06-15T14:34:50.000Z',
          stripeBalance: { availableInCents: 310000, pendingInCents: 40000 },
        })
      );
      await Promise.resolve();
    });
    expect(container.textContent).toContain('$3,100.00');
    expect(findRefreshBtn().disabled).toBe(false);

    // Advancing 15s (past the original 5m mark) must NOT fire a duplicate auto-refresh
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(2);
  });

  it('retains last successful figures and lastUpdatedAt on both rejected and degraded background refreshes, showing a discreet error banner', async () => {
    const initialSnapshot = makeTreasurySnapshot({
      lastUpdatedAt: '2026-06-15T14:30:00.000Z',
      stripeBalance: { availableInCents: 250000, pendingInCents: 68500 },
    });

    const getTreasurySpy = vi
      .spyOn(api.admin, 'getStripePlatformBalance')
      .mockResolvedValueOnce(initialSnapshot)
      // 1st background refresh throws HTTP/network error
      .mockRejectedValueOnce(new Error('Upstream timeout'))
      // 2nd background refresh returns degraded HTTP 200 (stripeStatus.available = false)
      .mockResolvedValueOnce({
        ...initialSnapshot,
        lastUpdatedAt: '2026-06-15T14:40:00.000Z',
        stripeStatus: {
          available: false,
          errorCode: 'STRIPE_SERVICE_UNAVAILABLE',
          errorMessage: 'Stripe API temporarily unavailable',
        },
        stripeBalance: null,
        bankPayouts: null,
      });

    await mountTreasuryCard();
    const initialText = container.textContent;
    expect(initialText).toContain('$2,500.00');
    expect(initialText).toContain('$685.00');
    expect(initialText).toContain('$1,200.00');
    const initialTimestampMatch = initialText.match(/Last updated:[^R]+/);
    expect(initialTimestampMatch).not.toBeNull();

    // Trigger 1st background refresh (rejects)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TREASURY_AUTO_REFRESH_INTERVAL_MS);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(2);

    // Figures & timestamp retained; discreet error alert shown; never replaced with $0.00
    expect(container.textContent).toContain('$2,500.00');
    expect(container.textContent).toContain('$685.00');
    expect(container.textContent).toContain('$1,200.00');
    expect(container.textContent).toContain('Upstream timeout');
    expect(container.textContent).toContain(initialTimestampMatch![0]);

    // Trigger 2nd background refresh (degraded Stripe 200)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TREASURY_AUTO_REFRESH_INTERVAL_MS);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(3);

    // Prior live Stripe balance, payouts, and timestamp STILL retained!
    expect(container.textContent).toContain('$2,500.00');
    expect(container.textContent).toContain('$685.00');
    expect(container.textContent).toContain('$1,200.00');
    expect(container.textContent).toContain('Stripe API temporarily unavailable');
    expect(container.textContent).toContain(initialTimestampMatch![0]);
  });

  it('cleans up scheduled timers and visibilitychange listener completely on unmount', async () => {
    const getTreasurySpy = vi
      .spyOn(api.admin, 'getStripePlatformBalance')
      .mockResolvedValue(makeTreasurySnapshot());

    await mountTreasuryCard();
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);
    expect((doc.listeners['visibilitychange'] || []).length).toBe(1);

    // Unmount component
    await act(async () => {
      root!.unmount();
      root = null;
    });

    // Listener removed
    expect((doc.listeners['visibilitychange'] || []).length).toBe(0);

    // Advancing timers and firing visibility events after unmount must trigger ZERO calls
    await act(async () => {
      doc.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      doc.setVisibility('visible');
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    });
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);
  });
});
