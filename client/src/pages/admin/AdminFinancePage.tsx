import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Calendar, Info, RefreshCw, X } from 'lucide-react';
import { api } from '../../lib/api';
import {
  AdminEmptyState,
  AdminErrorState,
  AdminLoadingState,
  AdminPageHeader,
  formatAdminDate,
} from '../../components/admin/AdminUi';
import { AdminCurrencyFinanceSection } from '../../components/admin/AdminCurrencyFinanceSection';
import { AdminStripePlatformTreasuryCard } from '../../components/admin/AdminStripePlatformTreasuryCard';

export const AdminFinancePage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const appliedStart = searchParams.get('startDate') || '';
  const appliedEnd = searchParams.get('endDate') || '';

  const [draftStart, setDraftStart] = useState(appliedStart);
  const [draftEnd, setDraftEnd] = useState(appliedEnd);
  const [validationError, setValidationError] = useState<string | null>(null);

  const hasValidFilterPair = Boolean(appliedStart && appliedEnd);

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['admin', 'finance', { startDate: appliedStart, endDate: appliedEnd }],
    queryFn: () =>
      api.admin.getFinance(
        hasValidFilterPair ? { startDate: appliedStart, endDate: appliedEnd } : undefined
      ),
    staleTime: 30_000,
  });

  const handleApplyRange = (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    if (!draftStart && !draftEnd) {
      setSearchParams({});
      return;
    }

    if (!draftStart || !draftEnd) {
      setValidationError('Please select both a start date and an end date.');
      return;
    }

    if (draftStart > draftEnd) {
      setValidationError('Start date must be on or before end date.');
      return;
    }

    setSearchParams({ startDate: draftStart, endDate: draftEnd });
  };

  const handleClearRange = () => {
    setDraftStart('');
    setDraftEnd('');
    setValidationError(null);
    setSearchParams({});
  };

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Financial Reports"
        subtitle="Ledger-backed platform revenue, organizer sales, Stripe pass-through fees, refunds, transfers, and payouts."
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

      {/* Independent Live USD Stripe Platform Balance, Organizer Funds & Bank Payouts */}
      <AdminStripePlatformTreasuryCard />

      {/* Date Range Filter Bar */}
      <form
        onSubmit={handleApplyRange}
        className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-4 space-y-3"
      >
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label
              htmlFor="admin-finance-start"
              className="block text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86] mb-1"
            >
              Start Date
            </label>
            <input
              id="admin-finance-start"
              type="date"
              value={draftStart}
              onChange={(e) => setDraftStart(e.target.value)}
              className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
            />
          </div>

          <div>
            <label
              htmlFor="admin-finance-end"
              className="block text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86] mb-1"
            >
              End Date
            </label>
            <input
              id="admin-finance-end"
              type="date"
              value={draftEnd}
              onChange={(e) => setDraftEnd(e.target.value)}
              className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
            />
          </div>

          <button
            type="submit"
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold hover:opacity-90"
          >
            <Calendar className="w-3.5 h-3.5" />
            <span>Apply Period</span>
          </button>

          {(appliedStart || appliedEnd || draftStart || draftEnd) && (
            <button
              type="button"
              onClick={handleClearRange}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-medium text-stone-700 dark:text-[#CBC6BC] hover:bg-stone-50 dark:hover:bg-[#1F232D]"
            >
              <X className="w-3.5 h-3.5" />
              <span>All Time</span>
            </button>
          )}
        </div>

        {validationError && (
          <p className="text-xs text-rose-600 dark:text-rose-400 font-medium">{validationError}</p>
        )}

        <div className="flex items-start gap-2 text-xs text-stone-500 dark:text-[#958F86] pt-1">
          <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>
            {data?.filter.isFiltered
              ? `Reporting period: ${formatAdminDate(data.filter.startDate)} through ${formatAdminDate(data.filter.endDate)} (orders, ledger entries, refunds, transfers & payouts filtered by createdAt). Organizer balances always reflect current live snapshots.`
              : 'Showing all-time ledger and transaction totals. Organizer balances represent current live snapshots.'}
          </span>
        </div>
      </form>

      {isLoading ? (
        <AdminLoadingState label="Computing ledger financial report..." />
      ) : isError || !data ? (
        <AdminErrorState error={error} onRetry={() => refetch()} />
      ) : data.currencies.length === 0 ? (
        <AdminEmptyState
          title="No financial records found"
          description={
            data.filter.isFiltered
              ? 'No paid orders, ledger entries, transfers, or payouts exist in the selected period.'
              : 'No paid orders or financial ledger entries have been recorded yet.'
          }
          action={
            data.filter.isFiltered ? (
              <button
                type="button"
                onClick={handleClearRange}
                className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-semibold"
              >
                Reset to All Time
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-6">
          {data.currencies.map((report) => (
            <AdminCurrencyFinanceSection
              key={report.currency}
              report={report}
              isDateFiltered={data.filter.isFiltered}
            />
          ))}
        </div>
      )}
    </div>
  );
};
