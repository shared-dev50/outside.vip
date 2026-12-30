import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  Building2,
  Clock,
  Info,
  Landmark,
  RefreshCw,
  Users,
  Wallet,
} from 'lucide-react';
import { api } from '../../lib/api';
import type { AdminStripePlatformBalanceData } from '../../types/admin';
import { AdminStatusBadge, formatAdminDate, formatAdminMoney } from './AdminUi';

export const TREASURY_QUERY_KEY = ['admin', 'finance', 'stripe-platform-balance'] as const;
export const TREASURY_AUTO_REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes (300,000 ms)

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function mergeTreasuryRefreshResult(
  previous: AdminStripePlatformBalanceData | undefined,
  incoming: AdminStripePlatformBalanceData
): {
  merged: AdminStripePlatformBalanceData;
  stripeDegradedError: Error | null;
} {
  // If a refresh returns Stripe unavailable while we already hold a prior live Stripe snapshot,
  // retain the last successfully retrieved Stripe balance, payouts, and lastUpdatedAt timestamp.
  if (
    previous &&
    previous.stripeStatus.available &&
    previous.stripeBalance !== null &&
    previous.bankPayouts !== null &&
    !incoming.stripeStatus.available
  ) {
    return {
      merged: {
        ...previous,
        organizerFunds: incoming.organizerFunds,
        outsideVip: incoming.outsideVip,
      },
      stripeDegradedError: new Error(
        incoming.stripeStatus.errorMessage ||
          'Stripe is temporarily unreachable. Retaining last successful balance snapshot.'
      ),
    };
  }

  return {
    merged: incoming,
    stripeDegradedError: null,
  };
}

function toneForPlatformPayoutStatus(
  status: string
): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  const normalized = status.toLowerCase();
  if (normalized === 'paid') return 'success';
  if (normalized === 'in_transit') return 'info';
  if (normalized === 'pending') return 'warning';
  if (normalized === 'failed') return 'danger';
  return 'neutral';
}

function labelForPlatformPayoutStatus(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized === 'paid') return 'Paid';
  if (normalized === 'in_transit') return 'In Transit';
  if (normalized === 'pending') return 'Pending';
  if (normalized === 'failed') return 'Failed';
  if (normalized === 'canceled') return 'Canceled';
  return status;
}

function describePlatformPayoutCategory(payout: {
  category?: string;
  payoutType?: string | null;
}): {
  tone: 'info' | 'neutral' | 'success';
  label: string;
} {
  if (payout.category === 'internal_stripe_transfer') {
    return {
      tone: 'info',
      label: 'Internal Stripe Transfer',
    };
  }
  if (payout.payoutType === 'card') {
    return {
      tone: 'neutral',
      label: 'External Card Withdrawal',
    };
  }
  if (payout.category === 'external_withdrawal' || payout.payoutType === 'bank_account') {
    return {
      tone: 'neutral',
      label: 'External Bank Withdrawal',
    };
  }
  return {
    tone: 'neutral',
    label: 'Platform Payout',
  };
}

export interface AdminStripePlatformTreasuryViewProps {
  data?: AdminStripePlatformBalanceData;
  isLoading: boolean;
  isRefreshing: boolean;
  error: unknown;
  onRefresh: () => void;
}

export const AdminStripePlatformTreasuryView: React.FC<AdminStripePlatformTreasuryViewProps> = ({
  data,
  isLoading,
  isRefreshing,
  error,
  onRefresh,
}) => {
  const currency = data?.currency || 'USD';
  const errorMessage =
    error instanceof Error
      ? error.message
      : 'Unable to load Stripe platform balance and organizer reconciliation.';

  return (
    <section
      aria-label="Stripe Platform Balance, Organizer Funds and Bank Payouts"
      className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden"
    >
      {/* Header */}
      <div className="px-5 py-4 border-b border-stone-200 dark:border-[#2A2F3D] flex flex-wrap items-center justify-between gap-3 bg-stone-50/80 dark:bg-[#1A1D26]">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center px-2.5 py-0.5 rounded-md bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-mono font-bold">
              USD • LIVE SNAPSHOT
            </span>
            <h2 className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC]">
              Stripe Platform Balance, Organizer Funds &amp; Bank Payouts
            </h2>
            {data && (
              <AdminStatusBadge
                tone={data.stripeStatus.available ? (data.cached ? 'neutral' : 'info') : 'warning'}
                label={
                  !data.stripeStatus.available
                    ? 'Stripe Unavailable'
                    : data.cached
                      ? `Cached (${data.cacheTtlSeconds}s TTL)`
                      : 'Live from Stripe'
                }
              />
            )}
          </div>
          <p className="text-xs text-stone-500 dark:text-[#958F86] flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span>
              Independent of the date-range filter below. Transfers to organizer connected accounts
              and platform payouts to Outside.vip&apos;s bank are separate transactions.
            </span>
            {data?.lastUpdatedAt && (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-stone-600 dark:text-[#CBC6BC]">
                <Clock className="w-3 h-3" />
                Last updated: {formatAdminDate(data.lastUpdatedAt, { includeTime: true })}
              </span>
            )}
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={isRefreshing || isLoading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] text-xs font-semibold text-stone-800 dark:text-[#F3F1EC] hover:bg-stone-50 dark:hover:bg-[#1F232D] disabled:opacity-60 shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>

      {/* Body */}
      <div className="p-5 space-y-6">
        {isLoading ? (
          <div className="py-8 flex items-center justify-center gap-2 text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
            <RefreshCw className="w-4 h-4 animate-spin" />
            <span>Loading live Stripe balance &amp; organizer reconciliation...</span>
          </div>
        ) : error && !data ? (
          <div className="rounded-lg border border-rose-200 dark:border-rose-800/60 bg-rose-50/60 dark:bg-rose-950/20 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="text-xs space-y-0.5">
                <p className="font-semibold text-rose-900 dark:text-rose-200">
                  Live Stripe platform balance could not be loaded
                </p>
                <p className="text-rose-800 dark:text-rose-300">{errorMessage}</p>
                <p className="text-stone-600 dark:text-[#958F86]">
                  Existing ledger financial reports below remain unaffected.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-300 dark:border-rose-700 text-xs font-semibold text-rose-900 dark:text-rose-200 hover:bg-rose-100/60 dark:hover:bg-rose-900/30 shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Retry</span>
            </button>
          </div>
        ) : data ? (
          <>
            {/* Discreet refresh failure indication while retaining last successful figures */}
            {Boolean(error) && (
              <div
                role="alert"
                className="rounded-lg border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/25 px-3.5 py-2.5 flex items-start gap-2 text-xs text-amber-900 dark:text-amber-200"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300" />
                <span>
                  Unable to refresh live treasury data ({errorMessage}). Showing last successful
                  snapshot.
                </span>
              </div>
            )}

            {/* Stripe Degraded Warning (internal organizer & Outside.vip sections still shown) */}
            {!data.stripeStatus.available && (
              <div
                role="alert"
                className="rounded-lg border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 p-3.5 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300" />
                <div className="space-y-0.5">
                  <p className="font-semibold">
                    Live Stripe API data temporarily unavailable
                    {data.stripeStatus.errorCode ? ` (${data.stripeStatus.errorCode})` : ''}
                  </p>
                  <p className="text-amber-800 dark:text-amber-300">
                    {data.stripeStatus.errorMessage ||
                      'Stripe could not be reached. Internal organizer funds and Outside.vip ledger revenue are still shown below.'}
                  </p>
                </div>
              </div>
            )}

            {/* Top 3 Sections Grid: A. Stripe Platform Balance | B. Organizer Funds | C. Outside.vip */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              {/* SECTION A: STRIPE PLATFORM BALANCE */}
              <div
                data-section="stripe-platform-balance"
                className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 bg-[#FAF8F5]/60 dark:bg-[#101218] flex flex-col justify-between space-y-3"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-mono uppercase tracking-wider text-stone-600 dark:text-[#CBC6BC] flex items-center gap-1.5">
                      <Wallet className="w-3.5 h-3.5" />
                      <span>Stripe Platform Balance</span>
                    </h3>
                    <span className="text-[10px] font-mono uppercase text-stone-500 dark:text-[#958F86]">
                      USD
                    </span>
                  </div>

                  {data.stripeBalance ? (
                    <dl className="space-y-3">
                      <div>
                        <dt className="text-xs text-stone-500 dark:text-[#958F86]">
                          Stripe Available Balance
                        </dt>
                        <dd className="text-2xl font-bold text-stone-900 dark:text-[#F3F1EC] mt-0.5">
                          {formatAdminMoney(data.stripeBalance.availableInCents, currency)}
                        </dd>
                        <p className="text-[11px] text-stone-500 dark:text-[#958F86] mt-0.5">
                          Funds currently available in the platform Stripe account, potentially
                          including organizer money.
                        </p>
                      </div>

                      <div className="pt-2.5 border-t border-stone-200/80 dark:border-[#2A2F3D]">
                        <dt className="text-xs text-stone-500 dark:text-[#958F86]">
                          Stripe Pending Balance
                        </dt>
                        <dd className="text-lg font-semibold text-stone-900 dark:text-[#F3F1EC] mt-0.5">
                          {formatAdminMoney(data.stripeBalance.pendingInCents, currency)}
                        </dd>
                        <p className="text-[11px] text-stone-500 dark:text-[#958F86] mt-0.5">
                          Unsettled payments still clearing inside Stripe.
                        </p>
                      </div>
                    </dl>
                  ) : (
                    <p className="text-xs text-stone-500 dark:text-[#958F86] py-3">
                      Unavailable while Stripe cannot be reached. Click Refresh to retry.
                    </p>
                  )}
                </div>

                <div className="pt-2 border-t border-stone-200/70 dark:border-[#2A2F3D] text-[11px] text-stone-500 dark:text-[#958F86] flex items-start gap-1.5">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    Reflects the Stripe Payments Balance API only and does not include any separate
                    Stripe Business Account balance. Do not assume the entire platform Stripe
                    balance belongs to Outside.vip — separate charges and transfers hold organizer
                    funds here until transferred.
                  </span>
                </div>
              </div>

              {/* SECTION B: ORGANIZER FUNDS */}
              <div
                data-section="organizer-funds"
                className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 bg-[#FAF8F5]/60 dark:bg-[#101218] flex flex-col justify-between space-y-3"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-mono uppercase tracking-wider text-stone-600 dark:text-[#CBC6BC] flex items-center gap-1.5">
                      <Users className="w-3.5 h-3.5" />
                      <span>Organizer Funds</span>
                    </h3>
                    <span className="text-[10px] font-mono text-stone-500 dark:text-[#958F86]">
                      {data.organizerFunds.organizerCount} USD account
                      {data.organizerFunds.organizerCount === 1 ? '' : 's'}
                    </span>
                  </div>

                  <dl className="space-y-2 text-xs">
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="text-stone-600 dark:text-[#958F86]">Pending Transfer</dt>
                      <dd className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                        {formatAdminMoney(data.organizerFunds.pendingTransferInCents, currency)}
                      </dd>
                    </div>

                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="text-stone-600 dark:text-[#958F86]">Available for Transfer</dt>
                      <dd className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                        {formatAdminMoney(data.organizerFunds.availableForTransferInCents, currency)}
                      </dd>
                    </div>

                    {data.organizerFunds.inFlightTransferCount > 0 && (
                      <div className="flex items-baseline justify-between gap-2">
                        <dt className="text-amber-700 dark:text-amber-300">
                          In-Flight Transfers ({data.organizerFunds.inFlightTransferCount} pending
                          {data.organizerFunds.reconciliationRequiredTransferCount > 0
                            ? `, ${data.organizerFunds.reconciliationRequiredTransferCount} needs reconciliation`
                            : ''}
                          )
                        </dt>
                        <dd className="font-semibold text-amber-800 dark:text-amber-200">
                          {formatAdminMoney(data.organizerFunds.inFlightTransfersInCents, currency)}
                        </dd>
                      </div>
                    )}

                    <div className="flex items-baseline justify-between gap-2 pt-2 border-t border-stone-200/80 dark:border-[#2A2F3D]">
                      <dt className="font-semibold text-stone-800 dark:text-[#F3F1EC]">
                        Total Owed in Platform Ledger
                      </dt>
                      <dd className="font-bold text-stone-900 dark:text-[#F3F1EC]">
                        {formatAdminMoney(data.organizerFunds.totalOwedInPlatformInCents, currency)}
                      </dd>
                    </div>

                    <div className="flex items-baseline justify-between gap-2 pt-2 border-t border-stone-200/80 dark:border-[#2A2F3D]">
                      <dt className="text-stone-600 dark:text-[#958F86]">
                        Transferred to Organizers (Net)
                      </dt>
                      <dd className="font-semibold text-emerald-700 dark:text-emerald-300">
                        {formatAdminMoney(data.organizerFunds.alreadyTransferredInCents, currency)}
                      </dd>
                    </div>

                    {data.organizerFunds.recoverableLiabilityInCents > 0 && (
                      <div className="flex items-baseline justify-between gap-2">
                        <dt className="text-rose-700 dark:text-rose-300">
                          Recoverable Liabilities (Owed to Platform)
                        </dt>
                        <dd className="font-semibold text-rose-700 dark:text-rose-300">
                          {formatAdminMoney(
                            data.organizerFunds.recoverableLiabilityInCents,
                            currency
                          )}
                        </dd>
                      </div>
                    )}

                    {data.organizerFunds.transferLedgerVarianceInCents !== 0 && (
                      <div className="rounded-md bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 p-2 text-[11px] text-amber-800 dark:text-amber-300">
                        Balance vs. transfer log variance:{' '}
                        {formatAdminMoney(
                          data.organizerFunds.transferLedgerVarianceInCents,
                          currency
                        )}{' '}
                        (Transfers net:{' '}
                        {formatAdminMoney(
                          data.organizerFunds.transferredNetByTransfersInCents,
                          currency
                        )}
                        )
                      </div>
                    )}
                  </dl>
                </div>

                <p className="pt-2 border-t border-stone-200/70 dark:border-[#2A2F3D] text-[11px] text-stone-500 dark:text-[#958F86]">
                  Amounts owed to organizers per internal ledger (OrganizerBalance &amp;
                  OrganizerTransfer). Money already transferred to connected accounts is excluded
                  from platform-held obligations.
                </p>
              </div>

              {/* SECTION C: OUTSIDE.VIP */}
              <div
                data-section="outside-vip-revenue"
                className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 p-4 bg-emerald-50/40 dark:bg-emerald-950/20 flex flex-col justify-between space-y-3"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-mono uppercase tracking-wider text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
                      <Building2 className="w-3.5 h-3.5" />
                      <span>Outside.vip</span>
                    </h3>
                    <span className="text-[10px] font-mono text-emerald-700 dark:text-emerald-300">
                      ALL-TIME USD LEDGER
                    </span>
                  </div>

                  <div>
                    <div className="text-xs text-emerald-800/90 dark:text-emerald-300/90">
                      Outside.vip Net Fee Revenue
                    </div>
                    <div className="text-2xl font-bold text-emerald-900 dark:text-emerald-200 mt-0.5">
                      {formatAdminMoney(data.outsideVip.outsideVipNetFeeRevenueInCents, currency)}
                    </div>
                    <p className="text-[11px] text-emerald-800/80 dark:text-emerald-300/80 mt-0.5">
                      Recorded platform and service fee revenue after refund-related reversals.
                    </p>
                  </div>

                  <dl className="space-y-1 text-xs pt-2 border-t border-emerald-200/70 dark:border-emerald-900/60">
                    <div className="flex justify-between gap-2">
                      <dt className="text-emerald-900/80 dark:text-emerald-300/80">
                        Gross Fee Revenue
                      </dt>
                      <dd className="font-medium text-emerald-950 dark:text-emerald-200">
                        {formatAdminMoney(
                          data.outsideVip.grossOutsideVipFeeRevenueInCents,
                          currency
                        )}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-emerald-900/80 dark:text-emerald-300/80">
                        Refund Fee Reversals
                      </dt>
                      <dd className="font-medium text-rose-700 dark:text-rose-300">
                        -{formatAdminMoney(data.outsideVip.refundFeeReversalsInCents, currency)}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="pt-2 border-t border-emerald-200/70 dark:border-emerald-900/60 text-[11px] text-emerald-900/80 dark:text-emerald-300/80 flex items-start gap-1.5">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    Accounting fee revenue is distinct from cash held in Stripe. Stripe cash also
                    reflects Stripe processing fees, settlement timing, organizer balances, and
                    prior bank payouts.
                  </span>
                </div>
              </div>
            </div>

            {/* SECTION D: BANK PAYOUTS */}
            <div
              data-section="bank-payouts"
              className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Landmark className="w-4 h-4 text-stone-600 dark:text-[#CBC6BC]" />
                  <h3 className="text-xs font-mono uppercase tracking-wider text-stone-600 dark:text-[#CBC6BC]">
                    Bank Payouts (Platform Stripe Account → Outside.vip Bank)
                  </h3>
                </div>
                {data.bankPayouts?.isPartialHistory && (
                  <AdminStatusBadge
                    tone="warning"
                    label={`Partial History (Scanned ${data.bankPayouts.scannedPayoutCount.toLocaleString()} payouts)`}
                  />
                )}
              </div>

              {data.bankPayouts ? (
                <>
                  {data.bankPayouts.isPartialHistory && (
                    <div
                      role="note"
                      className="rounded-md border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 p-3 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
                    >
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300" />
                      <span>
                        Partial payout history: pagination safety limit reached after scanning{' '}
                        {data.bankPayouts.scannedPayoutCount.toLocaleString()} USD payouts. Totals
                        shown below do not include older payouts beyond this window.
                      </span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                    <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-3.5 bg-[#FAF8F5]/60 dark:bg-[#101218]">
                      <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                        Withdrawn to Bank ({data.bankPayouts.paidOutCount})
                      </div>
                      <div className="text-xl font-bold text-emerald-700 dark:text-emerald-300 mt-1">
                        {formatAdminMoney(data.bankPayouts.totalPaidOutInCents, currency)}
                      </div>
                      <p className="text-[11px] text-stone-500 dark:text-[#958F86] mt-0.5">
                        Completed external bank and card withdrawals from the platform Stripe
                        account.
                      </p>
                    </div>

                    <div className="rounded-lg border border-sky-200/80 dark:border-sky-900/60 p-3.5 bg-sky-50/40 dark:bg-sky-950/20">
                      <div className="text-[11px] font-mono uppercase tracking-wider text-sky-800 dark:text-sky-300">
                        Internal Stripe Transfers ({data.bankPayouts.internalTransferCount ?? 0})
                      </div>
                      <div className="text-xl font-bold text-sky-900 dark:text-sky-200 mt-1">
                        {formatAdminMoney(data.bankPayouts.internalTransfersInCents ?? 0, currency)}
                      </div>
                      <p className="text-[11px] text-sky-900/80 dark:text-sky-300/80 mt-0.5">
                        Internal transfers from Stripe Payments to a Stripe Business Account (funds
                        remain inside Stripe, not withdrawn to an external bank).
                      </p>
                    </div>

                    <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-3.5 bg-[#FAF8F5]/60 dark:bg-[#101218]">
                      <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                        Pending / In-Transit ({data.bankPayouts.pendingCount})
                      </div>
                      <div className="text-xl font-bold text-amber-700 dark:text-amber-300 mt-1">
                        {formatAdminMoney(data.bankPayouts.pendingInCents, currency)}
                      </div>
                      <p className="text-[11px] text-stone-500 dark:text-[#958F86] mt-0.5">
                        Initiated platform payouts currently en route to the bank.
                      </p>
                    </div>

                    <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-3.5 bg-[#FAF8F5]/60 dark:bg-[#101218]">
                      <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                        Failed Payouts ({data.bankPayouts.failedCount})
                      </div>
                      <div
                        className={`text-xl font-bold mt-1 ${
                          data.bankPayouts.failedCount > 0
                            ? 'text-rose-700 dark:text-rose-300'
                            : 'text-stone-900 dark:text-[#F3F1EC]'
                        }`}
                      >
                        {formatAdminMoney(data.bankPayouts.failedInCents, currency)}
                      </div>
                      <p className="text-[11px] text-stone-500 dark:text-[#958F86] mt-0.5">
                        Failed bank payouts returned to the platform Stripe balance.
                      </p>
                    </div>
                  </div>

                  {/* Recent Payout History Table */}
                  {data.bankPayouts.recentPayouts.length === 0 ? (
                    <p className="text-xs text-stone-500 dark:text-[#958F86] py-2">
                      No USD platform bank payouts have been recorded in Stripe yet.
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-stone-200 dark:border-[#2A2F3D] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                            <th className="py-2 pr-3 font-medium">Payout ID</th>
                            <th className="py-2 px-3 font-medium">Type</th>
                            <th className="py-2 px-3 font-medium">Created</th>
                            <th className="py-2 px-3 font-medium">Arrival Date</th>
                            <th className="py-2 px-3 font-medium">Status</th>
                            <th className="py-2 px-3 font-medium text-right">Amount</th>
                            <th className="py-2 pl-3 font-medium">Failure Reason</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                          {data.bankPayouts.recentPayouts.map((payout) => {
                            const categoryBadge = describePlatformPayoutCategory(payout);
                            return (
                              <tr
                                key={payout.id}
                                className="text-stone-800 dark:text-[#CBC6BC]"
                              >
                                <td className="py-2.5 pr-3 font-mono text-[11px] text-stone-600 dark:text-[#958F86] whitespace-nowrap">
                                  {payout.id}
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap">
                                  <div className="flex flex-col items-start gap-0.5">
                                    <AdminStatusBadge
                                      tone={categoryBadge.tone}
                                      label={categoryBadge.label}
                                    />
                                    {payout.category === 'internal_stripe_transfer' &&
                                      payout.description && (
                                        <span className="text-[11px] text-stone-500 dark:text-[#958F86]">
                                          {payout.description}
                                        </span>
                                      )}
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap">
                                  {formatAdminDate(payout.createdAt)}
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap">
                                  {formatAdminDate(payout.arrivalDate)}
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap">
                                  <AdminStatusBadge
                                    tone={toneForPlatformPayoutStatus(payout.status)}
                                    label={labelForPlatformPayoutStatus(payout.status)}
                                  />
                                </td>
                                <td className="py-2.5 px-3 text-right font-semibold text-stone-900 dark:text-[#F3F1EC] whitespace-nowrap">
                                  {formatAdminMoney(payout.amountInCents, payout.currency)}
                                </td>
                                <td className="py-2.5 pl-3 text-rose-700 dark:text-rose-300">
                                  {payout.failureMessage || payout.failureCode ? (
                                    <span>
                                      {payout.failureMessage || payout.failureCode}
                                      {payout.failureCode && payout.failureMessage
                                        ? ` (${payout.failureCode})`
                                        : ''}
                                    </span>
                                  ) : (
                                    <span className="text-stone-400 dark:text-[#666A78]">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              ) : (
                <p className="text-xs text-stone-500 dark:text-[#958F86]">
                  Bank payout history is unavailable while Stripe cannot be reached.
                </p>
              )}
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
};

export const AdminStripePlatformTreasuryCard: React.FC = () => {
  const queryClient = useQueryClient();
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<unknown>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const lastSuccessAtRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearScheduledTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const scheduleNextRefreshRef = useRef<(delayMs?: number) => void>(() => {});

  const performRefresh = useCallback(
    async (options: { bypassCache: boolean }) => {
      if (!mountedRef.current || inFlightRef.current) {
        return;
      }

      clearScheduledTimer();
      inFlightRef.current = true;
      setIsRefreshing(true);

      try {
        const incoming = await api.admin.getStripePlatformBalance(
          options.bypassCache ? { refresh: true } : undefined
        );
        if (!mountedRef.current) return;

        const previous =
          queryClient.getQueryData<AdminStripePlatformBalanceData>(TREASURY_QUERY_KEY);
        const { merged, stripeDegradedError } = mergeTreasuryRefreshResult(previous, incoming);

        queryClient.setQueryData(TREASURY_QUERY_KEY, merged);

        if (stripeDegradedError) {
          setRefreshError(stripeDegradedError);
        } else {
          setRefreshError(null);
          lastSuccessAtRef.current = Date.now();
        }
      } catch (err) {
        if (!mountedRef.current) return;
        // Retain last successfully retrieved figures & lastUpdatedAt in queryClient untouched
        setRefreshError(err);
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setIsRefreshing(false);
          if (!isDocumentHidden()) {
            scheduleNextRefreshRef.current(TREASURY_AUTO_REFRESH_INTERVAL_MS);
          }
        }
      }
    },
    [clearScheduledTimer, queryClient]
  );

  const scheduleNextRefresh = useCallback(
    (delayMs: number = TREASURY_AUTO_REFRESH_INTERVAL_MS) => {
      clearScheduledTimer();
      if (!mountedRef.current || isDocumentHidden()) {
        return;
      }
      const safeDelay = Math.max(0, Math.floor(delayMs));
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!mountedRef.current || isDocumentHidden()) {
          return;
        }
        void performRefresh({ bypassCache: false });
      }, safeDelay);
    },
    [clearScheduledTimer, performRefresh]
  );

  scheduleNextRefreshRef.current = scheduleNextRefresh;

  const { data, isLoading, isError, error, isFetching } = useQuery({
    queryKey: TREASURY_QUERY_KEY,
    queryFn: async () => {
      clearScheduledTimer();
      inFlightRef.current = true;
      try {
        const result = await api.admin.getStripePlatformBalance();
        if (mountedRef.current) {
          setRefreshError(null);
          if (result.stripeStatus.available) {
            lastSuccessAtRef.current = Date.now();
          }
        }
        return result;
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current && !isDocumentHidden()) {
          scheduleNextRefreshRef.current(TREASURY_AUTO_REFRESH_INTERVAL_MS);
        }
      }
    },
    staleTime: 60_000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  useEffect(() => {
    mountedRef.current = true;

    // If fresh data was already seeded in React Query cache on mount (queryFn did not run),
    // anchor the 5-minute countdown to its update timestamp and schedule the single timer.
    const existingState = queryClient.getQueryState<AdminStripePlatformBalanceData>(
      TREASURY_QUERY_KEY
    );
    if (
      existingState?.data &&
      existingState.dataUpdatedAt > 0 &&
      lastSuccessAtRef.current === null
    ) {
      lastSuccessAtRef.current = existingState.dataUpdatedAt;
      if (!isDocumentHidden() && !inFlightRef.current) {
        const elapsed = Date.now() - existingState.dataUpdatedAt;
        if (elapsed >= TREASURY_AUTO_REFRESH_INTERVAL_MS) {
          void performRefresh({ bypassCache: false });
        } else {
          scheduleNextRefresh(TREASURY_AUTO_REFRESH_INTERVAL_MS - elapsed);
        }
      }
    }

    const handleVisibilityChange = () => {
      if (!mountedRef.current) return;

      if (isDocumentHidden()) {
        clearScheduledTimer();
        return;
      }

      // Tab became visible again
      clearScheduledTimer();
      if (inFlightRef.current) {
        return;
      }

      const lastSuccessAt = lastSuccessAtRef.current;
      if (lastSuccessAt === null) {
        void performRefresh({ bypassCache: false });
        return;
      }

      const elapsedMs = Date.now() - lastSuccessAt;
      if (elapsedMs >= TREASURY_AUTO_REFRESH_INTERVAL_MS) {
        void performRefresh({ bypassCache: false });
      } else {
        scheduleNextRefresh(TREASURY_AUTO_REFRESH_INTERVAL_MS - elapsedMs);
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      mountedRef.current = false;
      clearScheduledTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [clearScheduledTimer, performRefresh, queryClient, scheduleNextRefresh]);

  const handleManualRefresh = useCallback(() => {
    void performRefresh({ bypassCache: true });
  }, [performRefresh]);

  return (
    <AdminStripePlatformTreasuryView
      data={data}
      isLoading={isLoading}
      isRefreshing={isRefreshing || isFetching}
      error={refreshError ?? (isError ? error : null)}
      onRefresh={handleManualRefresh}
    />
  );
};
