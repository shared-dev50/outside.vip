import React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  Calendar,
  CheckCircle2,
  CreditCard,
  MailWarning,
  Receipt,
  RefreshCw,
  Ticket,
  Users,
} from 'lucide-react';
import { api } from '../../lib/api';
import {
  AdminEmptyState,
  AdminErrorState,
  AdminLoadingState,
  AdminPageHeader,
  AdminStatusBadge,
  formatAdminDate,
  formatAdminMoney,
} from '../../components/admin/AdminUi';
import { TREASURY_QUERY_KEY } from '../../components/admin/AdminStripePlatformTreasuryCard';
import type { AdminStripePlatformBalanceData } from '../../types/admin';

export const AdminOverviewPage: React.FC = () => {
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['admin', 'overview'],
    queryFn: () => api.admin.getOverview(),
    staleTime: 30_000,
  });

  const hasUsdOverview = Boolean(
    data?.financialsByCurrency.some((row) => row.currency.toUpperCase() === 'USD')
  );

  const { data: treasuryData, fetchStatus: treasuryFetchStatus } =
    useQuery<AdminStripePlatformBalanceData>({
      queryKey: TREASURY_QUERY_KEY,
      queryFn: () => api.admin.getStripePlatformBalance(),
      staleTime: 60_000,
      refetchOnWindowFocus: false,
      retry: false,
      enabled: hasUsdOverview,
    });

  const isTreasuryLoading = !treasuryData && treasuryFetchStatus === 'fetching';
  const hasPaidPayoutData = Boolean(
    treasuryData &&
      treasuryData.stripeStatus.available &&
      treasuryData.bankPayouts !== null
  );

  if (isLoading) {
    return (
      <div className="space-y-6">
        <AdminPageHeader
          title="Platform Overview"
          subtitle="High-level metrics, currency-separated volume, and operational alerts across Outside.vip."
        />
        <AdminLoadingState label="Loading platform overview..." />
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="space-y-6">
        <AdminPageHeader
          title="Platform Overview"
          subtitle="High-level metrics, currency-separated volume, and operational alerts across Outside.vip."
        />
        <AdminErrorState error={error} onRetry={() => refetch()} />
      </div>
    );
  }

  const totalAlerts =
    data.alerts.failedEmails +
    data.alerts.stuckSettlements +
    data.alerts.manualReviewRefunds +
    data.alerts.reconciliationRequiredTransfers +
    data.alerts.failedTransfers +
    data.alerts.failedPayouts;

  const alertCards = [
    {
      label: 'Failed Emails',
      count: data.alerts.failedEmails,
      detail: 'Permanent delivery failures in EmailOutbox',
      to: '/admin/activity?type=EMAIL&status=FAILED',
      icon: MailWarning,
    },
    {
      label: 'Stuck Settlements',
      count: data.alerts.stuckSettlements,
      detail: `${data.alerts.stuckSettlementsBreakdown.failedPermanent} permanent • ${data.alerts.stuckSettlementsBreakdown.overduePending} overdue pending`,
      to: '/admin/activity?type=SETTLEMENT&status=ISSUES',
      icon: CreditCard,
    },
    {
      label: 'Manual-Review Refunds',
      count: data.alerts.manualReviewRefunds,
      detail: 'Unresolved refund cases requiring review',
      to: '/admin/activity?type=REFUND&status=MANUAL_REVIEW',
      icon: AlertTriangle,
    },
    {
      label: 'Transfers Requiring Reconciliation',
      count: data.alerts.reconciliationRequiredTransfers,
      detail: 'Ambiguous transfers flagged for reconciliation',
      to: '/admin/activity?type=TRANSFER&status=RECONCILIATION_REQUIRED',
      icon: RefreshCw,
    },
    {
      label: 'Failed Transfers',
      count: data.alerts.failedTransfers,
      detail: 'Organizer transfers in FAILED status',
      to: '/admin/activity?type=TRANSFER&status=FAILED',
      icon: AlertTriangle,
    },
    {
      label: 'Failed Payouts',
      count: data.alerts.failedPayouts,
      detail: 'Connected bank payouts in FAILED status',
      to: '/admin/activity?type=PAYOUT&status=FAILED',
      icon: AlertTriangle,
    },
  ];

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Platform Overview"
        subtitle={`Snapshot generated ${formatAdminDate(data.generatedAt, { includeTime: true })}`}
        actions={
          <button
            type="button"
            onClick={() => refetch()}
            disabled={isFetching}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] text-xs font-semibold hover:bg-stone-50 dark:hover:bg-[#1F232D] disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isFetching ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        }
      />

      {/* Primary KPI Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
        <Link
          to="/admin/users"
          className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 hover:border-stone-400 dark:hover:border-[#444B5E] transition-colors"
        >
          <div className="flex items-center justify-between text-stone-500 dark:text-[#958F86]">
            <span className="text-xs font-mono uppercase tracking-wider">Total Users</span>
            <Users className="w-4 h-4" />
          </div>
          <div className="text-2xl font-bold mt-2">{data.users.total.toLocaleString()}</div>
          <div className="text-xs text-stone-500 dark:text-[#958F86] mt-1.5">
            {data.users.active.toLocaleString()} active • {data.users.suspended.toLocaleString()}{' '}
            suspended • {data.users.verified.toLocaleString()} email verified
          </div>
        </Link>

        <Link
          to="/admin/organizers"
          className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 hover:border-stone-400 dark:hover:border-[#444B5E] transition-colors"
        >
          <div className="flex items-center justify-between text-stone-500 dark:text-[#958F86]">
            <span className="text-xs font-mono uppercase tracking-wider">Organizers</span>
            <Building2 className="w-4 h-4" />
          </div>
          <div className="text-2xl font-bold mt-2">{data.users.organizers.toLocaleString()}</div>
          <div className="text-xs text-stone-500 dark:text-[#958F86] mt-1.5">
            {data.users.organizerProfiles.toLocaleString()} organizer profiles •{' '}
            {data.users.byRole.admin.toLocaleString()} platform admins
          </div>
        </Link>

        <Link
          to="/admin/events"
          className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 hover:border-stone-400 dark:hover:border-[#444B5E] transition-colors"
        >
          <div className="flex items-center justify-between text-stone-500 dark:text-[#958F86]">
            <span className="text-xs font-mono uppercase tracking-wider">Events</span>
            <Calendar className="w-4 h-4" />
          </div>
          <div className="text-2xl font-bold mt-2">{data.events.total.toLocaleString()}</div>
          <div className="text-xs text-stone-500 dark:text-[#958F86] mt-1.5">
            {data.events.upcomingPublished.toLocaleString()} upcoming published •{' '}
            {data.events.pastPublished.toLocaleString()} past •{' '}
            {data.events.byStatus.draft.toLocaleString()} draft
          </div>
        </Link>

        <Link
          to="/admin/events?status=PUBLISHED"
          className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 hover:border-stone-400 dark:hover:border-[#444B5E] transition-colors"
        >
          <div className="flex items-center justify-between text-stone-500 dark:text-[#958F86]">
            <span className="text-xs font-mono uppercase tracking-wider">
              Published Upcoming Events
            </span>
            <Calendar className="w-4 h-4" />
          </div>
          <div className="text-2xl font-bold mt-2">
            {data.events.upcomingPublished.toLocaleString()}
          </div>
          <div className="text-xs text-stone-500 dark:text-[#958F86] mt-1.5">
            {data.events.byStatus.published.toLocaleString()} total published •{' '}
            {data.events.byStatus.cancelled.toLocaleString()} cancelled •{' '}
            {data.events.byStatus.archived.toLocaleString()} archived
          </div>
        </Link>

        <Link
          to="/admin/orders"
          className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 hover:border-stone-400 dark:hover:border-[#444B5E] transition-colors"
        >
          <div className="flex items-center justify-between text-stone-500 dark:text-[#958F86]">
            <span className="text-xs font-mono uppercase tracking-wider">Paid Orders</span>
            <Receipt className="w-4 h-4" />
          </div>
          <div className="text-2xl font-bold mt-2">
            {(data.orders.paidCompleted + data.orders.paidRefunded).toLocaleString()}
          </div>
          <div className="text-xs text-stone-500 dark:text-[#958F86] mt-1.5">
            {data.orders.paidCompleted.toLocaleString()} completed •{' '}
            {data.orders.paidRefunded.toLocaleString()} refunded •{' '}
            {data.orders.freeCompleted.toLocaleString()} free
          </div>
        </Link>

        <Link
          to="/admin/orders"
          className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 hover:border-stone-400 dark:hover:border-[#444B5E] transition-colors"
        >
          <div className="flex items-center justify-between text-stone-500 dark:text-[#958F86]">
            <span className="text-xs font-mono uppercase tracking-wider">
              Tickets Issued &amp; Checked In
            </span>
            <Ticket className="w-4 h-4" />
          </div>
          <div className="text-2xl font-bold mt-2">{data.tickets.issued.toLocaleString()}</div>
          <div className="text-xs text-stone-500 dark:text-[#958F86] mt-1.5">
            {data.tickets.checkedIn.toLocaleString()} checked in •{' '}
            {data.tickets.byStatus.refundPending.toLocaleString()} refund pending •{' '}
            {data.tickets.byStatus.refunded.toLocaleString()} refunded
          </div>
        </Link>
      </div>

      {/* Financial Summaries Separated by Currency */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-display font-bold">
              Volume &amp; Outside.vip Fee Revenue by Currency
            </h2>
            <p className="text-xs text-stone-500 dark:text-[#958F86]">
              Currencies are reported independently. Gross buyer volume includes ticket face value
              plus fees; Outside.vip net fee revenue excludes Stripe pass-through fees.
            </p>
          </div>
          <Link
            to="/admin/finance"
            className="inline-flex items-center gap-1 text-xs font-semibold text-stone-800 dark:text-[#F3F1EC] hover:underline"
          >
            <span>Open Financial Reports</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>

        {data.financialsByCurrency.length === 0 ? (
          <AdminEmptyState
            title="No paid financial activity yet"
            description="Completed paid orders and ledger entries will appear here separated by currency."
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {data.financialsByCurrency.map((row) => {
              const isUsd = row.currency.toUpperCase() === 'USD';
              const allTimeUsdNetFeeRevenueInCents =
                treasuryData?.outsideVip.outsideVipNetFeeRevenueInCents ??
                row.outsideVipNetFeeRevenueInCents;
              const paidBankPayoutsInCents = hasPaidPayoutData
                ? treasuryData!.bankPayouts!.totalPaidOutInCents
                : null;
              const feeRevenueLessBankPayoutsInCents =
                isUsd && hasPaidPayoutData && paidBankPayoutsInCents !== null
                  ? allTimeUsdNetFeeRevenueInCents - paidBankPayoutsInCents
                  : null;
              const isPayoutHistoryPartial = Boolean(
                hasPaidPayoutData && treasuryData?.bankPayouts?.isPartialHistory
              );

              return (
                <div
                  key={row.currency}
                  className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-md bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-mono font-bold">
                      {row.currency}
                    </span>
                    <span className="text-xs text-stone-500 dark:text-[#958F86]">
                      {row.confirmedRefundCount.toLocaleString()} confirmed refund(s)
                    </span>
                  </div>
                  <dl className="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <dt className="text-xs text-stone-500 dark:text-[#958F86]">
                        Gross Buyer Volume
                      </dt>
                      <dd className="text-lg font-bold text-stone-900 dark:text-[#F3F1EC]">
                        {formatAdminMoney(row.grossBuyerVolumeInCents, row.currency)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-stone-500 dark:text-[#958F86]">
                        Outside.vip Net Fee Revenue
                      </dt>
                      <dd className="text-lg font-bold text-emerald-700 dark:text-emerald-300">
                        {formatAdminMoney(row.outsideVipNetFeeRevenueInCents, row.currency)}
                      </dd>
                    </div>

                    {isUsd && (
                      <div
                        data-testid="overview-unwithdrawn-fee-revenue"
                        className="col-span-2 rounded-lg border border-stone-200 dark:border-[#2A2F3D] bg-[#FAF8F5] dark:bg-[#101218] px-3 py-2.5 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <dt className="text-xs font-medium text-stone-600 dark:text-[#CBC6BC]">
                            Unwithdrawn Fee Revenue
                          </dt>
                          <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-stone-200/70 dark:bg-[#242834] text-stone-600 dark:text-[#CBC6BC]">
                            All-Time USD
                          </span>
                        </div>

                        {feeRevenueLessBankPayoutsInCents !== null &&
                        paidBankPayoutsInCents !== null ? (
                          <>
                            <dd
                              className={`text-lg font-bold ${
                                feeRevenueLessBankPayoutsInCents >= 0
                                  ? 'text-stone-900 dark:text-[#F3F1EC]'
                                  : 'text-rose-700 dark:text-rose-300'
                              }`}
                            >
                              {formatAdminMoney(feeRevenueLessBankPayoutsInCents, 'USD')}
                            </dd>
                            <p className="text-[11px] text-stone-500 dark:text-[#958F86]">
                              {formatAdminMoney(allTimeUsdNetFeeRevenueInCents, 'USD')} net fee
                              revenue − {formatAdminMoney(paidBankPayoutsInCents, 'USD')} paid to
                              bank (excludes internal Stripe transfers, pending, in-transit &amp;
                              failed payouts)
                            </p>
                            {isPayoutHistoryPartial && (
                              <p className="text-[11px] font-medium text-amber-800 dark:text-amber-300 flex items-start gap-1 pt-0.5">
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                <span>
                                  Incomplete: Stripe payout history capped at{' '}
                                  {treasuryData!.bankPayouts!.scannedPayoutCount.toLocaleString()}{' '}
                                  payouts; older withdrawals may be excluded.
                                </span>
                              </p>
                            )}
                          </>
                        ) : isTreasuryLoading ? (
                          <dd className="text-xs text-stone-500 dark:text-[#958F86]">
                            Loading paid Stripe payouts...
                          </dd>
                        ) : (
                          <div className="space-y-0.5">
                            <dd className="text-base font-semibold text-amber-800 dark:text-amber-300">
                              Unavailable
                            </dd>
                            <p className="text-[11px] text-stone-500 dark:text-[#958F86]">
                              Stripe paid payout data is unavailable (not treated as $0.00).
                            </p>
                          </div>
                        )}
                      </div>
                    )}

                    <div>
                      <dt className="text-xs text-stone-500 dark:text-[#958F86]">
                        Confirmed Refunds
                      </dt>
                      <dd className="font-semibold text-stone-800 dark:text-[#CBC6BC]">
                        {formatAdminMoney(row.refundTotalsInCents, row.currency)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-stone-500 dark:text-[#958F86]">
                        Refund Fee Reversals
                      </dt>
                      <dd className="font-semibold text-rose-700 dark:text-rose-300">
                        -{formatAdminMoney(row.refundFeeReversalsInCents, row.currency)}
                      </dd>
                    </div>
                  </dl>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Operational Alerts */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-display font-bold">Operational Alerts</h2>
            {totalAlerts === 0 ? (
              <AdminStatusBadge tone="success" label="All clear" />
            ) : (
              <AdminStatusBadge
                tone="warning"
                label={`${totalAlerts.toLocaleString()} attention item${totalAlerts === 1 ? '' : 's'}`}
              />
            )}
          </div>
          <Link
            to="/admin/activity"
            className="inline-flex items-center gap-1 text-xs font-semibold text-stone-800 dark:text-[#F3F1EC] hover:underline"
          >
            <span>Inspect System Activity</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {alertCards.map((alert) => {
            const Icon = alert.count > 0 ? alert.icon : CheckCircle2;
            const hasAlert = alert.count > 0;
            return (
              <Link
                key={alert.label}
                to={alert.to}
                className={`rounded-xl border p-4 transition-colors ${
                  hasAlert
                    ? 'border-amber-300 dark:border-amber-800/70 bg-amber-50/50 dark:bg-amber-950/20 hover:border-amber-400'
                    : 'border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] hover:border-stone-300 dark:hover:border-[#3A4154]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-stone-800 dark:text-[#F3F1EC]">
                    {alert.label}
                  </span>
                  <Icon
                    className={`w-4 h-4 shrink-0 ${
                      hasAlert
                        ? 'text-amber-600 dark:text-amber-300'
                        : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  />
                </div>
                <div className="text-2xl font-bold mt-1.5 text-stone-900 dark:text-[#F3F1EC]">
                  {alert.count.toLocaleString()}
                </div>
                <p className="text-xs text-stone-500 dark:text-[#958F86] mt-1">{alert.detail}</p>
              </Link>
            );
          })}
        </div>
      </section>
    </div>
  );
};
