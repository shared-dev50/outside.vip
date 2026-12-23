import React, { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Calendar, ExternalLink, Search, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { EventStatus } from '../../types';
import {
  AdminEmptyState,
  AdminErrorState,
  AdminLoadingState,
  AdminPageHeader,
  AdminPagination,
  AdminStatusBadge,
  formatAdminDate,
  formatAdminMoney,
  toneForEventStatus,
} from '../../components/admin/AdminUi';

export const AdminEventsPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();

  const search = searchParams.get('search') || '';
  const status = (searchParams.get('status') || '') as EventStatus | '';
  const organizerId = searchParams.get('organizerId') || '';
  const startDate = searchParams.get('startDate') || '';
  const endDate = searchParams.get('endDate') || '';
  const dateBasis = (searchParams.get('dateBasis') === 'createdAt'
    ? 'createdAt'
    : 'startAt') as 'startAt' | 'createdAt';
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

  // Fetch organizer options so the admin can filter by organizer by name
  const organizersListQuery = useQuery({
    queryKey: ['admin', 'organizers', 'filterOptions'],
    queryFn: () => api.admin.listOrganizers({ page: 1, limit: 100 }),
    staleTime: 60_000,
  });

  const datePair = startDate && endDate ? { startDate, endDate } : {};
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: [
      'admin',
      'events',
      { search, status, organizerId, startDate, endDate, dateBasis, page },
    ],
    queryFn: () =>
      api.admin.listEvents({
        search: search || undefined,
        status: status || undefined,
        organizerId: organizerId || undefined,
        dateBasis,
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

  const hasFilters = Boolean(search || status || organizerId || startDate || endDate);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Events"
        subtitle="Platform-wide event directory with organizer attribution, capacities, and currency-separated ticket sales."
      />

      <form
        onSubmit={handleSubmit}
        className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3"
      >
        <div className="relative lg:col-span-2">
          <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search event title or slug..."
            className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
          />
        </div>

        <select
          aria-label="Filter by event status"
          value={status}
          onChange={(e) => updateParams({ status: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All statuses</option>
          <option value="PUBLISHED">PUBLISHED</option>
          <option value="PRE_LAUNCH">PRE_LAUNCH</option>
          <option value="DRAFT">DRAFT</option>
          <option value="CANCELLED">CANCELLED</option>
          <option value="ARCHIVED">ARCHIVED</option>
        </select>

        <select
          aria-label="Filter by organizer"
          value={organizerId}
          onChange={(e) => updateParams({ organizerId: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All organizers</option>
          {organizersListQuery.data?.organizers.map((org) => (
            <option key={org.id} value={org.id}>
              {org.displayName} ({org.email})
            </option>
          ))}
        </select>

        <input
          type="date"
          aria-label="Start date"
          value={startDate}
          onChange={(e) => updateParams({ startDate: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        />

        <input
          type="date"
          aria-label="End date"
          value={endDate}
          onChange={(e) => updateParams({ endDate: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        />

        <div className="sm:col-span-2 lg:col-span-6 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold"
            >
              <Calendar className="w-3.5 h-3.5" />
              <span>Apply Filters</span>
            </button>
            <select
              aria-label="Date filter basis"
              value={dateBasis}
              onChange={(e) =>
                updateParams({
                  dateBasis: e.target.value === 'createdAt' ? 'createdAt' : undefined,
                  page: '1',
                })
              }
              className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs"
            >
              <option value="startAt">Filter dates by Event Start</option>
              <option value="createdAt">Filter dates by Created Date</option>
            </select>
            {hasFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setSearchParams({});
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-medium"
              >
                <X className="w-3.5 h-3.5" />
                <span>Reset</span>
              </button>
            )}
          </div>
          {Boolean(startDate) !== Boolean(endDate) && (
            <span className="text-xs text-amber-700 dark:text-amber-300">
              Provide both start and end dates to filter by date range.
            </span>
          )}
        </div>
      </form>

      {isLoading ? (
        <AdminLoadingState label="Loading events..." />
      ) : isError || !data ? (
        <AdminErrorState error={error} onRetry={() => refetch()} />
      ) : data.events.length === 0 ? (
        <AdminEmptyState
          title="No events matched your filters"
          description="Try adjusting event status, organizer, or date range filters."
        />
      ) : (
        <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#1A1D26] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                  <th className="py-3 px-4">Event</th>
                  <th className="py-3 px-4">Organizer</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Start &amp; End</th>
                  <th className="py-3 px-4">Currency</th>
                  <th className="py-3 px-4">Tickets &amp; Sales</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                {data.events.map((ev) => (
                  <tr key={ev.id} className="hover:bg-stone-50/70 dark:hover:bg-[#1B1E28]">
                    <td className="py-3 px-4">
                      <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                        {ev.title}
                      </div>
                      <div className="text-xs text-stone-500 dark:text-[#958F86] flex flex-wrap items-center gap-2 mt-0.5">
                        <span>
                          {ev.city}, {ev.country}
                        </span>
                        {(ev.status === 'PUBLISHED' || ev.status === 'PRE_LAUNCH') && (
                          <Link
                            to={`/events/${encodeURIComponent(ev.slug)}`}
                            className="inline-flex items-center gap-0.5 text-[11px] font-medium hover:underline"
                          >
                            <span>Public Page</span>
                            <ExternalLink className="w-3 h-3" />
                          </Link>
                        )}
                        <Link
                          to={`/admin/orders?eventId=${encodeURIComponent(ev.id)}`}
                          className="text-[11px] font-medium hover:underline"
                        >
                          Orders
                        </Link>
                      </div>
                    </td>

                    <td className="py-3 px-4 text-xs">
                      {ev.organizer ? (
                        <Link
                          to={`/admin/organizers/${encodeURIComponent(ev.organizer.id)}`}
                          className="font-semibold text-stone-800 dark:text-[#F3F1EC] hover:underline"
                        >
                          {ev.organizer.displayName}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>

                    <td className="py-3 px-4">
                      <AdminStatusBadge label={ev.status} tone={toneForEventStatus(ev.status)} />
                    </td>

                    <td className="py-3 px-4 text-xs text-stone-600 dark:text-[#958F86] whitespace-nowrap">
                      <div>{formatAdminDate(ev.startAt, { includeTime: true })}</div>
                      <div>to {formatAdminDate(ev.endAt, { includeTime: true })}</div>
                    </td>

                    <td className="py-3 px-4 font-mono text-xs">
                      {ev.currencies.length > 0 ? ev.currencies.join(', ') : ev.primaryCurrency}
                    </td>

                    <td className="py-3 px-4 text-xs space-y-1">
                      <div>
                        Sold{' '}
                        <strong className="text-stone-900 dark:text-[#F3F1EC]">
                          {ev.ticketSummary.soldQuantity.toLocaleString()}
                        </strong>{' '}
                        / {ev.ticketSummary.totalCapacity.toLocaleString()}
                      </div>
                      {ev.salesByCurrency.length === 0 ? (
                        <div className="text-stone-400">
                          {ev.orderSummary.freeOrders > 0
                            ? `${ev.orderSummary.freeOrders} free order(s)`
                            : 'No paid orders'}
                        </div>
                      ) : (
                        ev.salesByCurrency.map((s) => (
                          <div key={s.currency} className="font-mono whitespace-nowrap">
                            {formatAdminMoney(s.grossBuyerVolumeInCents, s.currency)} (
                            {s.paidOrderCount} paid)
                          </div>
                        ))
                      )}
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
