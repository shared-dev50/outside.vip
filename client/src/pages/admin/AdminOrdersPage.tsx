import React, { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { RefreshCw, Search, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { AdminOrderItem, AdminOrderStatusFilter } from '../../types/admin';
import {
  AdminEmptyState,
  AdminErrorState,
  AdminLoadingState,
  AdminPageHeader,
  AdminPagination,
  AdminStatusBadge,
  formatAdminDate,
  formatAdminMoney,
  toneForPaymentStatus,
  toneForRefundStatus,
} from '../../components/admin/AdminUi';

const ORDER_STATUS_OPTIONS: Array<{ value: AdminOrderStatusFilter; label: string }> = [
  { value: 'ALL', label: 'All' },
  { value: 'PAID', label: 'Paid' },
  { value: 'FREE', label: 'Free' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'EXPIRED', label: 'Expired' },
  { value: 'CANCELLED', label: 'Cancelled' },
  { value: 'REFUNDED', label: 'Refunded' },
];

const VALID_STATUS_VALUES = new Set<string>(ORDER_STATUS_OPTIONS.map((o) => o.value));

function parseOrderStatusParam(raw: string | null): AdminOrderStatusFilter {
  if (!raw) return 'PAID';
  const upper = raw.trim().toUpperCase();
  if (VALID_STATUS_VALUES.has(upper)) {
    return upper as AdminOrderStatusFilter;
  }
  return 'PAID';
}

export const AdminOrdersPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();

  const search = searchParams.get('search') || '';
  const organizerId = searchParams.get('organizerId') || '';
  const eventId = searchParams.get('eventId') || '';
  const status: AdminOrderStatusFilter = parseOrderStatusParam(searchParams.get('status'));
  const refundStatus = (searchParams.get('refundStatus') || '') as
    | AdminOrderItem['refundStatus']
    | '';
  const startDate = searchParams.get('startDate') || '';
  const endDate = searchParams.get('endDate') || '';
  const page = Math.max(1, Number(searchParams.get('page') || '1') || 1);

  const [searchInput, setSearchInput] = useState(search);

  useEffect(() => {
    setSearchInput(search);
  }, [search]);

  const updateParams = (updates: Record<string, string | undefined>) => {
    const next = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(updates)) {
      if (!v) next.delete(k);
      else next.set(k, v);
    }
    setSearchParams(next);
  };

  const organizersQuery = useQuery({
    queryKey: ['admin', 'organizers', 'filterOptions'],
    queryFn: () => api.admin.listOrganizers({ page: 1, limit: 100 }),
    staleTime: 60_000,
  });

  const eventsQuery = useQuery({
    queryKey: ['admin', 'events', 'filterOptions', organizerId],
    queryFn: () =>
      api.admin.listEvents({
        organizerId: organizerId || undefined,
        page: 1,
        limit: 100,
      }),
    staleTime: 60_000,
  });

  const datePair = startDate && endDate ? { startDate, endDate } : {};
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: [
      'admin',
      'orders',
      {
        search,
        organizerId,
        eventId,
        status,
        refundStatus,
        startDate,
        endDate,
        page,
      },
    ],
    queryFn: () =>
      api.admin.listOrders({
        search: search || undefined,
        organizerId: organizerId || undefined,
        eventId: eventId || undefined,
        status,
        refundStatus: refundStatus || undefined,
        ...datePair,
        page,
        limit: 20,
      }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    updateParams({ search: searchInput.trim() || undefined, page: '1' });
  };

  const hasNonDefaultFilters = Boolean(
    search ||
      organizerId ||
      eventId ||
      status !== 'PAID' ||
      refundStatus ||
      startDate ||
      endDate
  );

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Orders & Tickets"
        subtitle="Platform-wide read-only operational order view (QR tokens, access tokens, and personal buyer details excluded)."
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

      {/* Filters */}
      <form
        onSubmit={handleSubmit}
        className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
      >
        <div className="relative sm:col-span-2">
          <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search order number or event title..."
            className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
          />
        </div>

        <select
          aria-label="Filter by organizer"
          value={organizerId}
          onChange={(e) =>
            updateParams({
              organizerId: e.target.value || undefined,
              eventId: undefined,
              page: '1',
            })
          }
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All organizers</option>
          {organizersQuery.data?.organizers.map((org) => (
            <option key={org.id} value={org.id}>
              {org.displayName}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by event"
          value={eventId}
          onChange={(e) => updateParams({ eventId: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All events</option>
          {eventsQuery.data?.events.map((ev) => (
            <option key={ev.id} value={ev.id}>
              {ev.title}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by order status"
          value={status}
          onChange={(e) => {
            const nextStatus = e.target.value as AdminOrderStatusFilter;
            updateParams({
              status: nextStatus === 'PAID' ? undefined : nextStatus,
              page: '1',
            });
          }}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          {ORDER_STATUS_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by refund status"
          value={refundStatus}
          onChange={(e) =>
            updateParams({ refundStatus: e.target.value || undefined, page: '1' })
          }
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All refund statuses</option>
          <option value="NONE">NONE</option>
          <option value="PENDING">PENDING</option>
          <option value="PARTIAL">PARTIAL</option>
          <option value="FULL">FULL</option>
          <option value="MANUAL_REVIEW_REQUIRED">MANUAL_REVIEW_REQUIRED</option>
        </select>

        <div className="flex gap-2 sm:col-span-2">
          <input
            type="date"
            aria-label="Orders start date"
            value={startDate}
            onChange={(e) => updateParams({ startDate: e.target.value || undefined, page: '1' })}
            className="w-1/2 px-2 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs"
          />
          <input
            type="date"
            aria-label="Orders end date"
            value={endDate}
            onChange={(e) => updateParams({ endDate: e.target.value || undefined, page: '1' })}
            className="w-1/2 px-2 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs"
          />
        </div>

        <div className="sm:col-span-2 lg:col-span-4 flex flex-wrap items-center gap-2">
          <button
            type="submit"
            className="px-4 py-1.5 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold"
          >
            Search Orders
          </button>
          {hasNonDefaultFilters && (
            <button
              type="button"
              onClick={() => {
                setSearchInput('');
                setSearchParams({});
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-medium"
            >
              <X className="w-3.5 h-3.5" />
              <span>Reset to Paid</span>
            </button>
          )}
          {Boolean(startDate) !== Boolean(endDate) && (
            <span className="text-xs text-amber-700 dark:text-amber-300">
              Provide both start and end dates to filter by date range.
            </span>
          )}
        </div>
      </form>

      {isLoading ? (
        <AdminLoadingState label="Loading orders..." />
      ) : isError || !data ? (
        <AdminErrorState error={error} onRetry={() => refetch()} />
      ) : data.orders.length === 0 ? (
        <AdminEmptyState
          title="No orders matched your filters"
          description="Try switching the status filter to All or clearing search and date filters."
        />
      ) : (
        <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#1A1D26] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                  <th className="py-3 px-4">Order #</th>
                  <th className="py-3 px-4">Event</th>
                  <th className="py-3 px-4">Organizer</th>
                  <th className="py-3 px-4">Order Date</th>
                  <th className="py-3 px-4">Tickets</th>
                  <th className="py-3 px-4">Total</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Refund</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                {data.orders.map((ord) => (
                  <tr key={ord.id} className="hover:bg-stone-50/70 dark:hover:bg-[#1B1E28]">
                    <td className="py-3 px-4 font-mono text-xs font-semibold whitespace-nowrap">
                      {ord.orderNumber}
                    </td>

                    <td className="py-3 px-4 text-xs">
                      <Link
                        to={`/admin/events?search=${encodeURIComponent(ord.event.title)}`}
                        className="font-semibold text-stone-900 dark:text-[#F3F1EC] hover:underline"
                      >
                        {ord.event.title}
                      </Link>
                    </td>

                    <td className="py-3 px-4 text-xs">
                      <Link
                        to={`/admin/organizers/${encodeURIComponent(ord.organizer.id)}`}
                        className="font-medium text-stone-700 dark:text-[#CBC6BC] hover:underline"
                      >
                        {ord.organizer.displayName}
                      </Link>
                    </td>

                    <td className="py-3 px-4 text-xs text-stone-500 dark:text-[#958F86] whitespace-nowrap">
                      {formatAdminDate(ord.createdAt, { includeTime: true })}
                    </td>

                    <td className="py-3 px-4 text-xs whitespace-nowrap">
                      <div className="font-medium text-stone-900 dark:text-[#F3F1EC]">
                        {ord.ticketQuantity} ticket{ord.ticketQuantity === 1 ? '' : 's'}
                      </div>
                      <div className="text-[11px] text-stone-500 dark:text-[#958F86]">
                        {ord.ticketsSummary.checkedIn} checked in • {ord.ticketsSummary.issued}{' '}
                        issued
                      </div>
                    </td>

                    <td className="py-3 px-4 font-mono text-xs whitespace-nowrap">
                      <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                        {formatAdminMoney(ord.totalInCents, ord.currency)}
                      </div>
                      <div className="text-[11px] text-stone-500 dark:text-[#958F86]">
                        {ord.currency}
                      </div>
                    </td>

                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="flex flex-col items-start gap-0.5">
                        <AdminStatusBadge
                          label={ord.paymentStatus}
                          tone={toneForPaymentStatus(ord.paymentStatus)}
                        />
                        {ord.orderStatus !== ord.paymentStatus &&
                          !(
                            ord.orderStatus === 'COMPLETED' &&
                            (ord.paymentStatus === 'PAID' || ord.paymentStatus === 'FREE')
                          ) && (
                            <span className="text-[10px] font-mono text-stone-500 dark:text-[#958F86]">
                              Order: {ord.orderStatus}
                            </span>
                          )}
                      </div>
                    </td>

                    <td className="py-3 px-4">
                      <AdminStatusBadge
                        label={ord.refundStatus}
                        tone={toneForRefundStatus(ord.refundStatus)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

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
