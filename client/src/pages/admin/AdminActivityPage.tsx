import React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Info, RefreshCw, X } from 'lucide-react';
import { api } from '../../lib/api';
import type {
  AdminActivityCategory,
  AdminActivityStatusFilter,
} from '../../types/admin';
import {
  AdminEmptyState,
  AdminErrorState,
  AdminLoadingState,
  AdminPageHeader,
  AdminPagination,
  AdminStatusBadge,
  formatAdminDate,
} from '../../components/admin/AdminUi';

const CATEGORY_OPTIONS: Array<{ value: '' | AdminActivityCategory; label: string }> = [
  { value: '', label: 'All categories' },
  { value: 'AUDIT', label: 'Admin Audit Logs' },
  { value: 'EMAIL', label: 'Email Outbox' },
  { value: 'PAYMENT', label: 'Payments' },
  { value: 'SETTLEMENT', label: 'Stripe Settlements' },
  { value: 'REFUND', label: 'Refunds' },
  { value: 'TRANSFER', label: 'Transfers' },
  { value: 'PAYOUT', label: 'Connected Payouts' },
];

const STATUS_OPTIONS: Array<{ value: AdminActivityStatusFilter; label: string }> = [
  { value: 'ISSUES', label: 'Operational Issues + Audit Logs' },
  { value: 'ALL', label: 'All Operational Records' },
  { value: 'FAILED', label: 'Failed Only' },
  { value: 'PENDING', label: 'Pending / In Progress' },
  { value: 'MANUAL_REVIEW', label: 'Manual Review Required' },
  { value: 'RECONCILIATION_REQUIRED', label: 'Reconciliation Required' },
  { value: 'SUCCEEDED', label: 'Succeeded / Recorded' },
];

function toneForSeverity(severity: 'INFO' | 'WARNING' | 'ERROR') {
  if (severity === 'ERROR') return 'danger' as const;
  if (severity === 'WARNING') return 'warning' as const;
  return 'info' as const;
}

export const AdminActivityPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();

  const type = (searchParams.get('type') || '') as AdminActivityCategory | '';
  const status = (searchParams.get('status') || 'ISSUES') as AdminActivityStatusFilter;
  const startDate = searchParams.get('startDate') || '';
  const endDate = searchParams.get('endDate') || '';
  const page = Math.max(1, Number(searchParams.get('page') || '1') || 1);

  const updateParams = (updates: Record<string, string | undefined>) => {
    const next = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(updates)) {
      if (!v) next.delete(k);
      else next.set(k, v);
    }
    setSearchParams(next);
  };

  const datePair = startDate && endDate ? { startDate, endDate } : {};
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['admin', 'activity', { type, status, startDate, endDate, page }],
    queryFn: () =>
      api.admin.listActivity({
        type: type || undefined,
        status,
        ...datePair,
        page,
        limit: 25,
      }),
    placeholderData: keepPreviousData,
    staleTime: 20_000,
  });

  const hasFilters = Boolean(type || status !== 'ISSUES' || startDate || endDate);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="System Activity & Operational Issues"
        subtitle="Audit logs, email delivery issues, failed payments, Stripe settlements, refunds, transfers, and connected payouts."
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

      {/* Explicit Webhook Persistence Limitation Banner */}
      <div className="rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/25 px-4 py-3 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
        <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300" />
        <div>
          <strong className="font-semibold">Stripe Webhook History Limitation: </strong>
          {data?.limitations.note ||
            'ProcessedWebhookEvent only stores successfully processed webhook event IDs; historical failed Stripe webhook delivery attempts are not persisted in the database.'}
        </div>
      </div>

      {/* Filters */}
      <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <select
          aria-label="Filter by activity category"
          value={type}
          onChange={(e) => updateParams({ type: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          {CATEGORY_OPTIONS.map((opt) => (
            <option key={opt.value || 'ALL'} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by activity status"
          value={status}
          onChange={(e) =>
            updateParams({
              status: e.target.value === 'ISSUES' ? undefined : e.target.value,
              page: '1',
            })
          }
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          {STATUS_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <input
          type="date"
          aria-label="Activity start date"
          value={startDate}
          onChange={(e) => updateParams({ startDate: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        />

        <input
          type="date"
          aria-label="Activity end date"
          value={endDate}
          onChange={(e) => updateParams({ endDate: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        />

        {(hasFilters || Boolean(startDate) !== Boolean(endDate)) && (
          <div className="sm:col-span-2 lg:col-span-4 flex flex-wrap items-center justify-between gap-2">
            {hasFilters && (
              <button
                type="button"
                onClick={() => setSearchParams({})}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-medium"
              >
                <X className="w-3.5 h-3.5" />
                <span>Reset Filters</span>
              </button>
            )}
            {Boolean(startDate) !== Boolean(endDate) && (
              <span className="text-xs text-amber-700 dark:text-amber-300">
                Select both start and end dates to apply a date filter.
              </span>
            )}
          </div>
        )}
      </div>

      {/* Category Counts Summary */}
      {data && (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5 text-xs">
          {(
            [
              { key: 'AUDIT', label: 'Audit Logs', count: data.countsByCategory.audit },
              { key: 'EMAIL', label: 'Emails', count: data.countsByCategory.email },
              { key: 'PAYMENT', label: 'Payments', count: data.countsByCategory.payment },
              { key: 'SETTLEMENT', label: 'Settlements', count: data.countsByCategory.settlement },
              { key: 'REFUND', label: 'Refunds', count: data.countsByCategory.refund },
              { key: 'TRANSFER', label: 'Transfers', count: data.countsByCategory.transfer },
              { key: 'PAYOUT', label: 'Payouts', count: data.countsByCategory.payout },
            ] as const
          ).map((bucket) => (
            <button
              key={bucket.key}
              type="button"
              onClick={() =>
                updateParams({
                  type: type === bucket.key ? undefined : bucket.key,
                  page: '1',
                })
              }
              className={`rounded-lg border p-2.5 text-left transition-colors ${
                type === bucket.key
                  ? 'border-stone-900 bg-stone-900 text-white dark:border-[#F3F1EC] dark:bg-[#F3F1EC] dark:text-[#121318]'
                  : 'border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] hover:border-stone-400'
              }`}
            >
              <div className="text-[10px] font-mono uppercase tracking-wider opacity-75">
                {bucket.label}
              </div>
              <div className="text-base font-bold mt-0.5">{bucket.count.toLocaleString()}</div>
            </button>
          ))}
        </div>
      )}

      {isLoading ? (
        <AdminLoadingState label="Loading system activity..." />
      ) : isError || !data ? (
        <AdminErrorState error={error} onRetry={() => refetch()} />
      ) : data.items.length === 0 ? (
        <AdminEmptyState
          title="No operational activity matched"
          description="No records found for the selected category, status, and date range."
        />
      ) : (
        <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] divide-y divide-stone-100 dark:divide-[#242834]">
          {data.items.map((item) => {
            const d = item.details;
            const orderNumber = typeof d.orderNumber === 'string' ? d.orderNumber : null;
            const eventTitle = typeof d.eventTitle === 'string' ? d.eventTitle : null;
            const organizerId = typeof d.organizerId === 'string' ? d.organizerId : null;
            const actorEmail = typeof d.actorEmail === 'string' ? d.actorEmail : null;
            const errCode =
              typeof d.lastErrorCode === 'string'
                ? d.lastErrorCode
                : typeof d.failureCode === 'string'
                  ? d.failureCode
                  : null;
            const errMsg =
              typeof d.lastErrorMessage === 'string'
                ? d.lastErrorMessage
                : typeof d.failureMessage === 'string'
                  ? d.failureMessage
                  : null;
            const sanitizedMeta =
              d.metadata && typeof d.metadata === 'object'
                ? (d.metadata as Record<string, unknown>)
                : null;

            return (
              <div key={item.id} className="p-4 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <AdminStatusBadge label={item.category} tone="neutral" />
                    <AdminStatusBadge label={item.status} tone={toneForSeverity(item.severity)} />
                    <span className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC]">
                      {item.title}
                    </span>
                  </div>
                  <span className="text-xs font-mono text-stone-500 dark:text-[#958F86]">
                    {formatAdminDate(item.timestamp, { includeTime: true })}
                  </span>
                </div>

                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-stone-600 dark:text-[#958F86]">
                  {actorEmail && (
                    <span>
                      Actor: <strong className="text-stone-800 dark:text-[#CBC6BC]">{actorEmail}</strong>
                    </span>
                  )}
                  {orderNumber && (
                    <Link
                      to={`/admin/orders?search=${encodeURIComponent(orderNumber)}`}
                      className="font-mono font-semibold text-stone-800 dark:text-[#CBC6BC] hover:underline"
                    >
                      Order #{orderNumber}
                    </Link>
                  )}
                  {eventTitle && (
                    <Link
                      to={`/admin/events?search=${encodeURIComponent(eventTitle)}`}
                      className="font-medium text-stone-800 dark:text-[#CBC6BC] hover:underline"
                    >
                      Event: {eventTitle}
                    </Link>
                  )}
                  {organizerId && (
                    <Link
                      to={`/admin/organizers/${encodeURIComponent(organizerId)}`}
                      className="font-medium text-stone-800 dark:text-[#CBC6BC] hover:underline"
                    >
                      Organizer 360° →
                    </Link>
                  )}
                  {typeof d.attempts === 'number' && (
                    <span>
                      Attempts: {d.attempts}
                      {typeof d.maxAttempts === 'number' ? `/${d.maxAttempts}` : ''}
                    </span>
                  )}
                </div>

                {(errCode || errMsg) && (
                  <div className="rounded-lg bg-rose-50/70 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800/50 px-3 py-2 text-xs text-rose-800 dark:text-rose-200">
                    {errCode && <span className="font-mono font-semibold mr-2">[{errCode}]</span>}
                    {errMsg && <span>{errMsg}</span>}
                  </div>
                )}

                {sanitizedMeta && Object.keys(sanitizedMeta).length > 0 && (
                  <div className="flex flex-wrap gap-2 text-[11px] font-mono text-stone-500 dark:text-[#958F86]">
                    {Object.entries(sanitizedMeta).map(([k, v]) => (
                      <span
                        key={k}
                        className="px-2 py-0.5 rounded bg-stone-100 dark:bg-[#202430] border border-stone-200 dark:border-[#2A2F3D]"
                      >
                        {k}: {String(v)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          <div className="px-4 pb-4">
            <AdminPagination
              pagination={data.pagination}
              onPageChange={(nextPage) => updateParams({ page: String(nextPage) })}
            />
          </div>
        </div>
      )}
    </div>
  );
};
