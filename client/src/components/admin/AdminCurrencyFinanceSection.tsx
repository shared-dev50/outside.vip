import React from 'react';
import { AlertTriangle, Clock } from 'lucide-react';
import type { AdminCurrencyFinanceReport } from '../../types/admin';
import { AdminStatusBadge, formatAdminMoney } from './AdminUi';

export const AdminCurrencyFinanceSection: React.FC<{
  report: AdminCurrencyFinanceReport;
  isDateFiltered: boolean;
}> = ({ report, isDateFiltered }) => {
  const { currency } = report;

  const grossGmv = Math.max(report.grossBuyerVolumeInCents, 0);
  const feeSharePct =
    grossGmv > 0
      ? Math.min(100, Math.round((report.platformRevenue.grossOutsideVipFeeRevenueInCents / grossGmv) * 1000) / 10)
      : 0;
  const organizerSharePct =
    grossGmv > 0
      ? Math.min(100, Math.round((report.organizerTicketSalesInCents / grossGmv) * 1000) / 10)
      : 0;

  return (
    <section
      aria-label={`${currency} financial breakdown`}
      className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden"
    >
      <div className="px-5 py-4 border-b border-stone-200 dark:border-[#2A2F3D] flex flex-wrap items-center justify-between gap-3 bg-stone-50/70 dark:bg-[#1A1D26]">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex items-center px-2.5 py-1 rounded-md bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-mono font-bold">
            {currency}
          </span>
          <div className="text-xs text-stone-600 dark:text-[#958F86]">
            {report.orders.paidOrderCount.toLocaleString()} paid orders (
            {report.orders.completedPaidOrderCount.toLocaleString()} completed,{' '}
            {report.orders.fullyRefundedOrderCount.toLocaleString()} fully refunded) •{' '}
            {report.orders.freeOrderCount.toLocaleString()} free orders
          </div>
        </div>
        {report.unrecordedActualStripeFeeOrders.count > 0 && (
          <AdminStatusBadge
            tone="warning"
            label={`${report.unrecordedActualStripeFeeOrders.count} order${report.unrecordedActualStripeFeeOrders.count === 1 ? '' : 's'} missing actual Stripe fee`}
          />
        )}
      </div>

      <div className="p-5 space-y-6">
        {/* Top headline comparison: GMV vs Organizer Ticket Sales vs Outside.vip Net Fee Revenue vs Net Platform Margin */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 bg-[#FAF8F5]/60 dark:bg-[#101218]">
            <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
              Gross Buyer Volume (GMV)
            </div>
            <div className="text-xl font-bold text-stone-900 dark:text-[#F3F1EC] mt-1">
              {formatAdminMoney(report.grossBuyerVolumeInCents, currency)}
            </div>
            <p className="text-xs text-stone-500 dark:text-[#958F86] mt-1">
              Total paid checkout volume (excludes free/pending orders)
            </p>
          </div>

          <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 bg-[#FAF8F5]/60 dark:bg-[#101218]">
            <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
              Organizer Ticket Sales
            </div>
            <div className="text-xl font-bold text-stone-900 dark:text-[#F3F1EC] mt-1">
              {formatAdminMoney(report.organizerTicketSalesInCents, currency)}
            </div>
            <p className="text-xs text-stone-500 dark:text-[#958F86] mt-1">
              Face value due to organizers (ledger:{' '}
              {formatAdminMoney(report.ledgerOrganizerTicketSalesInCents, currency)})
            </p>
          </div>

          <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 p-4 bg-emerald-50/40 dark:bg-emerald-950/20">
            <div className="text-[11px] font-mono uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
              Outside.vip Net Fee Revenue
            </div>
            <div className="text-xl font-bold text-emerald-900 dark:text-emerald-200 mt-1">
              {formatAdminMoney(report.platformRevenue.outsideVipNetFeeRevenueInCents, currency)}
            </div>
            <p className="text-xs text-emerald-800/80 dark:text-emerald-300/80 mt-1">
              10% Platform + Ticket Service Fees minus refund fee reversals
            </p>
          </div>

          <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 bg-[#FAF8F5]/60 dark:bg-[#101218]">
            <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
              Net Platform Margin
            </div>
            <div className="text-xl font-bold text-stone-900 dark:text-[#F3F1EC] mt-1">
              {formatAdminMoney(report.netPlatformMarginInCents, currency)}
            </div>
            <p className="text-xs text-stone-500 dark:text-[#958F86] mt-1">
              All PLATFORM_REVENUE entries minus PLATFORM_EXPENSE entries
            </p>
          </div>
        </div>

        {/* Simple visual volume split bar (no charting dependency) */}
        {grossGmv > 0 && (
          <div className="rounded-lg border border-stone-200/80 dark:border-[#2A2F3D] p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-stone-600 dark:text-[#958F86]">
              <span className="font-medium text-stone-800 dark:text-[#F3F1EC]">
                Buyer Volume Composition ({currency})
              </span>
              <span>
                Organizer share: {organizerSharePct}% • Outside.vip gross fee share: {feeSharePct}%
              </span>
            </div>
            <div className="w-full h-2.5 rounded-full bg-stone-200 dark:bg-[#242834] overflow-hidden flex">
              <div
                className="bg-stone-700 dark:bg-stone-400 h-full"
                style={{ width: `${organizerSharePct}%` }}
                title={`Organizer Ticket Sales: ${formatAdminMoney(report.organizerTicketSalesInCents, currency)}`}
              />
              <div
                className="bg-emerald-600 dark:bg-emerald-400 h-full"
                style={{ width: `${feeSharePct}%` }}
                title={`Outside.vip Gross Fees: ${formatAdminMoney(report.platformRevenue.grossOutsideVipFeeRevenueInCents, currency)}`}
              />
            </div>
          </div>
        )}

        {/* Ledger Platform Revenue vs Stripe Fee Pass-Through & Expenses */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 space-y-2.5">
            <h3 className="text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
              Platform Fee Revenue vs. Stripe Fee Pass-Through
            </h3>
            <dl className="space-y-1.5 text-sm">
              <div className="flex justify-between gap-2">
                <dt className="text-stone-600 dark:text-[#958F86]">10% Platform Fee Earned</dt>
                <dd className="font-medium text-stone-900 dark:text-[#F3F1EC]">
                  {formatAdminMoney(report.platformRevenue.platformFeeInCents, currency)}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-stone-600 dark:text-[#958F86]">Ticket Service Fee Earned</dt>
                <dd className="font-medium text-stone-900 dark:text-[#F3F1EC]">
                  {formatAdminMoney(report.platformRevenue.serviceFeeInCents, currency)}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-stone-600 dark:text-[#958F86]">Refund Fee Reversals</dt>
                <dd className="font-medium text-rose-700 dark:text-rose-300">
                  -{formatAdminMoney(report.platformRevenue.refundFeeReversalsInCents, currency)}
                </dd>
              </div>
              <div className="flex justify-between gap-2 pt-1.5 border-t border-stone-100 dark:border-[#2A2F3D]">
                <dt className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                  Outside.vip Net Fee Revenue
                </dt>
                <dd className="font-bold text-emerald-700 dark:text-emerald-300">
                  {formatAdminMoney(report.platformRevenue.outsideVipNetFeeRevenueInCents, currency)}
                </dd>
              </div>
              <div className="flex justify-between gap-2 pt-2 border-t border-stone-100 dark:border-[#2A2F3D]">
                <dt className="text-stone-600 dark:text-[#958F86]">
                  Stripe Fees Collected (Pass-Through Estimate)
                </dt>
                <dd className="font-medium text-stone-900 dark:text-[#F3F1EC]">
                  {formatAdminMoney(report.platformRevenue.stripeProcessingFeesCollectedInCents, currency)}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-stone-600 dark:text-[#958F86]">
                  Actual Stripe Processing Expenses (Settled &amp; Refund Losses)
                </dt>
                <dd className="font-medium text-rose-700 dark:text-rose-300">
                  -{formatAdminMoney(report.platformExpenses.actualStripeProcessingExpensesInCents, currency)}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-stone-600 dark:text-[#958F86]">
                  Stripe Fee Pass-Through Variance
                </dt>
                <dd className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                  {formatAdminMoney(report.stripeProcessingFeeNetVarianceInCents, currency)}
                </dd>
              </div>
            </dl>
            {report.unrecordedActualStripeFeeOrders.count > 0 && (
              <div className="mt-2 rounded-md bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 p-2.5 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>
                  {report.unrecordedActualStripeFeeOrders.count} paid Stripe order(s) (
                  {formatAdminMoney(report.unrecordedActualStripeFeeOrders.grossBuyerVolumeInCents, currency)}
                  ) have not yet settled their actual Stripe balance-transaction fee.
                </span>
              </div>
            )}
          </div>

          {/* Refunds & Organizer Balances / Transfers / Payouts */}
          <div className="space-y-4">
            <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 space-y-2">
              <h3 className="text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                Refunds ({currency})
              </h3>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">
                    Confirmed ({report.refunds.confirmed.count})
                  </dt>
                  <dd className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                    {formatAdminMoney(report.refunds.confirmed.amountInCents, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">
                    Pending ({report.refunds.pending.count})
                  </dt>
                  <dd className="font-semibold text-amber-700 dark:text-amber-300">
                    {formatAdminMoney(report.refunds.pending.amountInCents, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">
                    Manual Review ({report.refunds.manualReview.count})
                  </dt>
                  <dd className="font-semibold text-rose-700 dark:text-rose-300">
                    {formatAdminMoney(report.refunds.manualReview.amountInCents, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">
                    Late Payment ({report.refunds.latePayment.count})
                  </dt>
                  <dd className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                    {formatAdminMoney(report.refunds.latePayment.amountInCents, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Organizer Debit</dt>
                  <dd className="font-medium text-stone-800 dark:text-[#CBC6BC]">
                    {formatAdminMoney(report.refunds.confirmed.organizerDebitInCents, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Platform Refund Loss</dt>
                  <dd className="font-medium text-stone-800 dark:text-[#CBC6BC]">
                    {formatAdminMoney(report.refunds.confirmed.platformExpenseInCents, currency)}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                  Organizer Balances (Not Platform Revenue)
                </h3>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-stone-100 dark:bg-[#242834] text-[10px] font-mono text-stone-700 dark:text-[#CBC6BC]">
                  <Clock className="w-3 h-3" />
                  Current Snapshot
                </span>
              </div>
              {isDateFiltered && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  Note: Balances reflect current live organizer holdings, whereas orders, ledger
                  entries, refunds, transfers, and payouts above are filtered by the selected dates.
                </p>
              )}
              <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs pt-1">
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Pending</dt>
                  <dd className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                    {formatAdminMoney(report.organizerBalances.pendingBalanceInCents, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Available</dt>
                  <dd className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                    {formatAdminMoney(report.organizerBalances.availableBalanceInCents, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Transferred</dt>
                  <dd className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                    {formatAdminMoney(report.organizerBalances.transferredBalanceInCents, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Recoverable Debt</dt>
                  <dd className="font-semibold text-rose-700 dark:text-rose-300">
                    {formatAdminMoney(report.organizerBalances.recoverableLiabilityInCents, currency)}
                  </dd>
                </div>
              </dl>
            </div>
          </div>
        </div>

        {/* Transfers & Connected Payouts */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                Organizer Transfers ({report.transfers.totalCount})
              </h3>
              {report.transfers.reconciliationRequiredCount > 0 && (
                <AdminStatusBadge
                  tone="warning"
                  label={`${report.transfers.reconciliationRequiredCount} reconciliation required`}
                />
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div>
                <div className="text-stone-500 dark:text-[#958F86]">
                  Succeeded ({report.transfers.byStatus.succeeded.count})
                </div>
                <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                  {formatAdminMoney(report.transfers.byStatus.succeeded.amountInCents, currency)}
                </div>
              </div>
              <div>
                <div className="text-stone-500 dark:text-[#958F86]">
                  Pending ({report.transfers.byStatus.pending.count})
                </div>
                <div className="font-semibold text-amber-700 dark:text-amber-300">
                  {formatAdminMoney(report.transfers.byStatus.pending.amountInCents, currency)}
                </div>
              </div>
              <div>
                <div className="text-stone-500 dark:text-[#958F86]">
                  Failed ({report.transfers.byStatus.failed.count})
                </div>
                <div className="font-semibold text-rose-700 dark:text-rose-300">
                  {formatAdminMoney(report.transfers.byStatus.failed.amountInCents, currency)}
                </div>
              </div>
              <div>
                <div className="text-stone-500 dark:text-[#958F86]">
                  Reversed ({report.transfers.byStatus.reversed.count})
                </div>
                <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                  {formatAdminMoney(report.transfers.byStatus.reversed.reversedAmountInCents, currency)}
                </div>
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 space-y-2">
            <h3 className="text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
              Connected Payouts ({report.connectedPayouts.totalCount})
            </h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div>
                <div className="text-stone-500 dark:text-[#958F86]">
                  Paid ({report.connectedPayouts.byStatus.paid.count})
                </div>
                <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                  {formatAdminMoney(report.connectedPayouts.byStatus.paid.amountInCents, currency)}
                </div>
              </div>
              <div>
                <div className="text-stone-500 dark:text-[#958F86]">
                  Pending ({report.connectedPayouts.byStatus.pending.count})
                </div>
                <div className="font-semibold text-amber-700 dark:text-amber-300">
                  {formatAdminMoney(report.connectedPayouts.byStatus.pending.amountInCents, currency)}
                </div>
              </div>
              <div>
                <div className="text-stone-500 dark:text-[#958F86]">
                  Failed ({report.connectedPayouts.byStatus.failed.count})
                </div>
                <div className="font-semibold text-rose-700 dark:text-rose-300">
                  {formatAdminMoney(report.connectedPayouts.byStatus.failed.amountInCents, currency)}
                </div>
              </div>
              <div>
                <div className="text-stone-500 dark:text-[#958F86]">
                  Cancelled ({report.connectedPayouts.byStatus.cancelled.count})
                </div>
                <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                  {formatAdminMoney(report.connectedPayouts.byStatus.cancelled.amountInCents, currency)}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
