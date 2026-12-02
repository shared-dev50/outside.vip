import React, { useState, useEffect } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowLeft, Calendar, Search, ShieldCheck, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { EventStatus, OrderStatus } from '../../types';
import type { AdminOrderItem } from '../../types/admin';
import {
  AdminEmptyState,
  AdminErrorState,
  AdminLoadingState,
  AdminPageHeader,
  AdminPagination,
  AdminStatusBadge,
  formatAdminDate,
  formatAdminMoney,
  toneForAccountStatus,
  toneForEventStatus,
  toneForPaymentStatus,
  toneForRefundStatus,
} from '../../components/admin/AdminUi';
import { AdminCurrencyFinanceSection } from '../../components/admin/AdminCurrencyFinanceSection';

type OrganizerTab = 'overview' | 'events' | 'orders';

export const AdminOrganizerDetailPage: React.FC = () => {
  const { organizerId = '' } = useParams<{ organizerId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();

  const rawTab = searchParams.get('tab');
  const activeTab: OrganizerTab =
    rawTab === 'events' || rawTab === 'orders' ? rawTab : 'overview';

  // Scoped tab filters stored cleanly in URL search params
  const evSearch = searchParams.get('evSearch') || '';
  const evStatus = (searchParams.get('evStatus') || '') as EventStatus | '';
  const evStart = searchParams.get('evStart') || '';
  const evEnd = searchParams.get('evEnd') || '';
  const evPage = Math.max(1, Number(searchParams.get('evPage') || '1') || 1);

  const ordSearch = searchParams.get('ordSearch') || '';
  const ordStatus = (searchParams.get('ordStatus') || '') as OrderStatus | 'PAID' | '';
  const ordPayStatus = searchParams.get('ordPayStatus') || '';
  const ordRefundStatus = (searchParams.get('ordRefundStatus') || '') as
    | AdminOrderItem['refundStatus']
    | '';
  const ordStart = searchParams.get('ordStart') || '';
  const ordEnd = searchParams.get('ordEnd') || '';
  const ordPage = Math.max(1, Number(searchParams.get('ordPage') || '1') || 1);

  const [evSearchInput, setEvSearchInput] = useState(evSearch);
  const [ordSearchInput, setOrdSearchInput] = useState(ordSearch);

  // Reset draft search inputs when switching organizer or params
  useEffect(() => {
    setEvSearchInput(evSearch);
  }, [organizerId, evSearch]);

  useEffect(() => {
    setOrdSearchInput(ordSearch);
  }, [organizerId, ordSearch]);

  const updateParams = (updates: Record<string, string | undefined>) => {
    const next = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(updates)) {
      if (!v) next.delete(k);
      else next.set(k, v);
    }
    setSearchParams(next);
  };

  // Every query key explicitly embeds organizerId so navigating between organizers never shows stale data
  const detailQuery = useQuery({
    queryKey: ['admin', 'organizer', organizerId, 'detail'],
    queryFn: () => api.admin.getOrganizerDetail(organizerId),
    enabled: Boolean(organizerId),
    staleTime: 30_000,
  });

  const eventsDatePair = evStart && evEnd ? { startDate: evStart, endDate: evEnd } : {};
  const eventsQuery = useQuery({
    queryKey: [
      'admin',
      'organizer',
      organizerId,
      'events',
      { evSearch, evStatus, evStart, evEnd, evPage },
    ],
    queryFn: () =>
      api.admin.listOrganizerEvents(organizerId, {
        search: evSearch || undefined,
        status: evStatus || undefined,
        ...eventsDatePair,
        page: evPage,
        limit: 15,
      }),
    enabled: Boolean(organizerId) && activeTab === 'events',
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const ordersDatePair = ordStart && ordEnd ? { startDate: ordStart, endDate: ordEnd } : {};
  const ordersQuery = useQuery({
    queryKey: [
      'admin',
      'organizer',
      organizerId,
      'orders',
      { ordSearch, ordStatus, ordPayStatus, ordRefundStatus, ordStart, ordEnd, ordPage },
    ],
    queryFn: () =>
      api.admin.listOrganizerOrders(organizerId, {
        search: ordSearch || undefined,
        status: ordStatus || undefined,
        paymentStatus: ordPayStatus || undefined,
        refundStatus: ordRefundStatus || undefined,
        ...ordersDatePair,
        page: ordPage,
        limit: 20,
      }),
    enabled: Boolean(organizerId) && activeTab === 'orders',
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  if (detailQuery.isLoading) {
    return (
      <div className="space-y-6">
        <Link
          to="/admin/organizers"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-stone-600 dark:text-[#958F86] hover:text-stone-900 dark:hover:text-[#F3F1EC]"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Organizers</span>
        </Link>
        <AdminLoadingState label="Loading Organizer 360° profile..." />
      </div>
    );
  }

  if (detailQuery.isError || !detailQuery.data) {
    return (
      <div className="space-y-6">
        <Link
          to="/admin/organizers"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-stone-600 dark:text-[#958F86] hover:text-stone-900 dark:hover:text-[#F3F1EC]"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Organizers</span>
        </Link>
        <AdminErrorState error={detailQuery.error} onRetry={() => detailQuery.refetch()} />
      </div>
    );
  }

  const detail = detailQuery.data;
  const { account, events, orders, financialsByCurrency } = detail;
  const stripeReady =
    account.verification.stripeConnected &&
    account.verification.stripeDetailsSubmitted &&
    account.verification.stripeChargesEnabled &&
    account.verification.stripePayoutsEnabled;

  return (
    <div className="space-y-6">
      <div>
        <Link
          to="/admin/organizers"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-stone-600 dark:text-[#958F86] hover:text-stone-900 dark:hover:text-[#F3F1EC] mb-3"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Organizers Directory</span>
        </Link>

        <AdminPageHeader
          title={account.displayName}
          subtitle={`${account.email} • Joined ${formatAdminDate(account.createdAt)}`}
          actions={
            <div className="flex flex-wrap items-center gap-1.5">
              <AdminStatusBadge
                label={account.accountStatus}
                tone={toneForAccountStatus(account.accountStatus)}
              />
              <AdminStatusBadge
                label={account.emailVerified ? 'Email Verified' : 'Email Unverified'}
                tone={account.emailVerified ? 'success' : 'warning'}
              />
              <AdminStatusBadge
                label={
                  !account.verification.stripeConnected
                    ? 'Stripe Not Connected'
                    : stripeReady
                      ? 'Stripe Connect Ready'
                      : 'Stripe Incomplete'
                }
                tone={
                  !account.verification.stripeConnected
                    ? 'neutral'
                    : stripeReady
                      ? 'success'
                      : 'warning'
                }
              />
            </div>
          }
        />
      </div>

      {/* 360° Tabs */}
      <div
        role="tablist"
        aria-label="Organizer 360 sections"
        className="flex flex-wrap gap-2 border-b border-stone-200 dark:border-[#2A2F3D] pb-3"
      >
        {(
          [
            { key: 'overview', label: 'Overview & Financials' },
            { key: 'events', label: `Events (${events.total})` },
            { key: 'orders', label: `Orders (${orders.total})` },
          ] as const
        ).map((tab) => {
          const isSelected = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              role="tab"
              aria-selected={isSelected}
              type="button"
              onClick={() => updateParams({ tab: tab.key === 'overview' ? undefined : tab.key })}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                isSelected
                  ? 'bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318]'
                  : 'bg-white dark:bg-[#15171E] border border-stone-200 dark:border-[#2A2F3D] text-stone-700 dark:text-[#CBC6BC] hover:bg-stone-50 dark:hover:bg-[#1F232D]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: OVERVIEW */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Account & Verification */}
            <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 space-y-3">
              <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                <ShieldCheck className="w-4 h-4" />
                <span>Account &amp; Verification</span>
              </div>
              <dl className="space-y-1.5 text-sm">
                <div className="flex justify-between gap-2">
                  <dt className="text-stone-500 dark:text-[#958F86]">User Name</dt>
                  <dd className="font-medium">{account.name}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-stone-500 dark:text-[#958F86]">Platform Role</dt>
                  <dd className="font-mono text-xs">{account.role}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-stone-500 dark:text-[#958F86]">Profile Slug</dt>
                  <dd className="font-mono text-xs">{account.profile?.slug ?? '—'}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-stone-500 dark:text-[#958F86]">Charges / Payouts</dt>
                  <dd className="text-xs font-medium">
                    {account.verification.stripeChargesEnabled ? 'Charges ON' : 'Charges OFF'} •{' '}
                    {account.verification.stripePayoutsEnabled ? 'Payouts ON' : 'Payouts OFF'}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-stone-500 dark:text-[#958F86]">Bank Payout Form</dt>
                  <dd className="text-xs font-medium">
                    {account.verification.hasPayoutDetails
                      ? `On file (${account.verification.payoutDetailsCountry || '—'})`
                      : 'Not submitted'}
                  </dd>
                </div>
              </dl>
            </div>

            {/* Events Summary */}
            <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 space-y-3">
              <div className="text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                Events Breakdown
              </div>
              <div className="text-2xl font-bold">{events.total.toLocaleString()} total events</div>
              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Published</dt>
                  <dd className="font-semibold">
                    {events.byStatus.published} ({events.upcomingPublished} upcoming)
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Draft</dt>
                  <dd className="font-semibold">{events.byStatus.draft}</dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Cancelled</dt>
                  <dd className="font-semibold">{events.byStatus.cancelled}</dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Archived</dt>
                  <dd className="font-semibold">{events.byStatus.archived}</dd>
                </div>
              </dl>
            </div>

            {/* Orders Summary */}
            <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-5 space-y-3">
              <div className="text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                Orders Summary
              </div>
              <div className="text-2xl font-bold">{orders.total.toLocaleString()} total orders</div>
              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Paid Completed</dt>
                  <dd className="font-semibold">{orders.paidCompleted}</dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Paid Refunded</dt>
                  <dd className="font-semibold">{orders.paidRefunded}</dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Free Orders</dt>
                  <dd className="font-semibold">{orders.freeCompleted}</dd>
                </div>
                <div>
                  <dt className="text-stone-500 dark:text-[#958F86]">Pending / Expired</dt>
                  <dd className="font-semibold">
                    {orders.byStatus.pending + orders.byStatus.expired}
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          {/* Organizer Financial Overview by Currency */}
          <div className="space-y-3">
            <h2 className="text-base font-display font-bold">
              Financial Overview by Currency (Ledger-Backed)
            </h2>
            {financialsByCurrency.length === 0 ? (
              <AdminEmptyState
                title="No financial activity for this organizer"
                description="No paid orders, balances, transfers, or payouts exist for this organizer yet."
              />
            ) : (
              <div className="space-y-5">
                {financialsByCurrency.map((report) => (
                  <AdminCurrencyFinanceSection
                    key={report.currency}
                    report={report}
                    isDateFiltered={detail.filter.isFiltered}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Recent Events Quick Table */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-display font-bold">Recent Events</h2>
              <button
                type="button"
                onClick={() => updateParams({ tab: 'events' })}
                className="text-xs font-semibold hover:underline"
              >
                View all organizer events
              </button>
            </div>
            {events.recentEvents.length === 0 ? (
              <AdminEmptyState
                title="No events created"
                description="This organizer has not created any events yet."
              />
            ) : (
              <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#1A1D26] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                      <th className="py-2.5 px-4">Event</th>
                      <th className="py-2.5 px-4">Status</th>
                      <th className="py-2.5 px-4">Schedule</th>
                      <th className="py-2.5 px-4">Currencies</th>
                      <th className="py-2.5 px-4">Tickets Sold</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                    {events.recentEvents.map((ev) => (
                      <tr key={ev.id}>
                        <td className="py-2.5 px-4 font-medium">{ev.title}</td>
                        <td className="py-2.5 px-4">
                          <AdminStatusBadge label={ev.status} tone={toneForEventStatus(ev.status)} />
                        </td>
                        <td className="py-2.5 px-4 text-xs text-stone-600 dark:text-[#958F86]">
                          {formatAdminDate(ev.startAt)}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-xs">
                          {ev.currencies.length > 0 ? ev.currencies.join(', ') : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-xs">
                          {ev.soldQuantity.toLocaleString()} / {ev.totalCapacity.toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: ORGANIZER EVENTS */}
      {activeTab === 'events' && (
        <div className="space-y-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateParams({ evSearch: evSearchInput.trim() || undefined, evPage: '1' });
            }}
            className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3"
          >
            <div className="relative lg:col-span-2">
              <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={evSearchInput}
                onChange={(e) => setEvSearchInput(e.target.value)}
                placeholder="Search organizer event title, slug, venue..."
                className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
              />
            </div>

            <select
              aria-label="Filter organizer events by status"
              value={evStatus}
              onChange={(e) => updateParams({ evStatus: e.target.value || undefined, evPage: '1' })}
              className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
            >
              <option value="">All statuses</option>
              <option value="PUBLISHED">Published</option>
              <option value="DRAFT">Draft</option>
              <option value="CANCELLED">Cancelled</option>
              <option value="ARCHIVED">Archived</option>
            </select>

            <input
              type="date"
              aria-label="Events start date"
              value={evStart}
              onChange={(e) => updateParams({ evStart: e.target.value || undefined, evPage: '1' })}
              className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
            />
            <input
              type="date"
              aria-label="Events end date"
              value={evEnd}
              onChange={(e) => updateParams({ evEnd: e.target.value || undefined, evPage: '1' })}
              className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
            />

            <div className="sm:col-span-2 lg:col-span-5 flex flex-wrap items-center gap-2">
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold"
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>Apply Filters</span>
              </button>
              {(evSearch || evStatus || evStart || evEnd) && (
                <button
                  type="button"
                  onClick={() => {
                    setEvSearchInput('');
                    updateParams({
                      evSearch: undefined,
                      evStatus: undefined,
                      evStart: undefined,
                      evEnd: undefined,
                      evPage: undefined,
                    });
                  }}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-medium"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Reset</span>
                </button>
              )}
              {(Boolean(evStart) !== Boolean(evEnd)) && (
                <span className="text-xs text-amber-700 dark:text-amber-300">
                  Select both start and end dates to apply a date filter.
                </span>
              )}
            </div>
          </form>

          {eventsQuery.isLoading ? (
            <AdminLoadingState label="Loading organizer events..." />
          ) : eventsQuery.isError || !eventsQuery.data ? (
            <AdminErrorState error={eventsQuery.error} onRetry={() => eventsQuery.refetch()} />
          ) : eventsQuery.data.events.length === 0 ? (
            <AdminEmptyState
              title="No events matched"
              description="No events belonging to this organizer match the current filters."
            />
          ) : (
            <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#1A1D26] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                      <th className="py-3 px-4">Event</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4">Dates</th>
                      <th className="py-3 px-4">Currency</th>
                      <th className="py-3 px-4">Sold / Capacity</th>
                      <th className="py-3 px-4">Sales by Currency</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                    {eventsQuery.data.events.map((ev) => (
                      <tr key={ev.id}>
                        <td className="py-3 px-4">
                          <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                            {ev.title}
                          </div>
                          <div className="text-xs text-stone-500 dark:text-[#958F86]">
                            {ev.city}, {ev.country}
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          <AdminStatusBadge
                            label={ev.status}
                            tone={toneForEventStatus(ev.status)}
                          />
                        </td>
                        <td className="py-3 px-4 text-xs text-stone-600 dark:text-[#958F86] whitespace-nowrap">
                          <div>{formatAdminDate(ev.startAt)}</div>
                          <div>to {formatAdminDate(ev.endAt)}</div>
                        </td>
                        <td className="py-3 px-4 font-mono text-xs">
                          {ev.currencies.length > 0 ? ev.currencies.join(', ') : ev.primaryCurrency}
                        </td>
                        <td className="py-3 px-4 text-xs">
                          {ev.ticketSummary.soldQuantity.toLocaleString()} /{' '}
                          {ev.ticketSummary.totalCapacity.toLocaleString()}
                        </td>
                        <td className="py-3 px-4 text-xs">
                          {ev.salesByCurrency.length === 0 ? (
                            <span className="text-stone-400">
                              {ev.orderSummary.freeOrders > 0
                                ? `${ev.orderSummary.freeOrders} free orders`
                                : 'No paid sales'}
                            </span>
                          ) : (
                            <div className="space-y-0.5">
                              {ev.salesByCurrency.map((s) => (
                                <div key={s.currency} className="whitespace-nowrap font-mono">
                                  {formatAdminMoney(s.grossBuyerVolumeInCents, s.currency)} (
                                  {s.paidOrderCount})
                                </div>
                              ))}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="px-4 pb-4">
                <AdminPagination
                  pagination={eventsQuery.data.pagination}
                  onPageChange={(nextPage) => updateParams({ evPage: String(nextPage) })}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: ORGANIZER ORDERS */}
      {activeTab === 'orders' && (
        <div className="space-y-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateParams({ ordSearch: ordSearchInput.trim() || undefined, ordPage: '1' });
            }}
            className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3"
          >
            <div className="relative lg:col-span-2">
              <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={ordSearchInput}
                onChange={(e) => setOrdSearchInput(e.target.value)}
                placeholder="Search order # or event title..."
                className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
              />
            </div>

            <select
              aria-label="Filter organizer orders by status"
              value={ordStatus}
              onChange={(e) =>
                updateParams({ ordStatus: e.target.value || undefined, ordPage: '1' })
              }
              className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
            >
              <option value="">All order statuses</option>
              <option value="COMPLETED">Completed</option>
              <option value="PENDING">Pending</option>
              <option value="REFUNDED">Refunded</option>
              <option value="CANCELLED">Cancelled</option>
              <option value="EXPIRED">Expired</option>
            </select>

            <select
              aria-label="Filter organizer orders by payment status"
              value={ordPayStatus}
              onChange={(e) =>
                updateParams({ ordPayStatus: e.target.value || undefined, ordPage: '1' })
              }
              className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
            >
              <option value="">All payment statuses</option>
              <option value="PAID">Paid</option>
              <option value="FREE">Free</option>
              <option value="FAILED">Failed</option>
              <option value="INITIATED">Initiated</option>
              <option value="REFUNDED">Refunded</option>
            </select>

            <select
              aria-label="Filter organizer orders by refund status"
              value={ordRefundStatus}
              onChange={(e) =>
                updateParams({ ordRefundStatus: e.target.value || undefined, ordPage: '1' })
              }
              className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
            >
              <option value="">All refund statuses</option>
              <option value="NONE">No refund</option>
              <option value="PENDING">Refund pending</option>
              <option value="PARTIAL">Partially refunded</option>
              <option value="FULL">Fully refunded</option>
              <option value="MANUAL_REVIEW_REQUIRED">Manual review</option>
            </select>

            <div className="flex gap-2">
              <input
                type="date"
                aria-label="Orders start date"
                value={ordStart}
                onChange={(e) =>
                  updateParams({ ordStart: e.target.value || undefined, ordPage: '1' })
                }
                className="w-1/2 px-2 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs"
              />
              <input
                type="date"
                aria-label="Orders end date"
                value={ordEnd}
                onChange={(e) =>
                  updateParams({ ordEnd: e.target.value || undefined, ordPage: '1' })
                }
                className="w-1/2 px-2 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs"
              />
            </div>

            <div className="sm:col-span-2 lg:col-span-6 flex flex-wrap items-center gap-2">
              <button
                type="submit"
                className="px-4 py-1.5 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold"
              >
                Search Orders
              </button>
              {(ordSearch ||
                ordStatus ||
                ordPayStatus ||
                ordRefundStatus ||
                ordStart ||
                ordEnd) && (
                <button
                  type="button"
                  onClick={() => {
                    setOrdSearchInput('');
                    updateParams({
                      ordSearch: undefined,
                      ordStatus: undefined,
                      ordPayStatus: undefined,
                      ordRefundStatus: undefined,
                      ordStart: undefined,
                      ordEnd: undefined,
                      ordPage: undefined,
                    });
                  }}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-medium"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Reset</span>
                </button>
              )}
              {(Boolean(ordStart) !== Boolean(ordEnd)) && (
                <span className="text-xs text-amber-700 dark:text-amber-300">
                  Select both start and end dates to apply a date filter.
                </span>
              )}
            </div>
          </form>

          {ordersQuery.isLoading ? (
            <AdminLoadingState label="Loading organizer orders..." />
          ) : ordersQuery.isError || !ordersQuery.data ? (
            <AdminErrorState error={ordersQuery.error} onRetry={() => ordersQuery.refetch()} />
          ) : ordersQuery.data.orders.length === 0 ? (
            <AdminEmptyState
              title="No orders matched"
              description="No orders across this organizer's events match your filters."
            />
          ) : (
            <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#1A1D26] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                      <th className="py-3 px-4">Order #</th>
                      <th className="py-3 px-4">Event</th>
                      <th className="py-3 px-4">Date</th>
                      <th className="py-3 px-4">Tickets</th>
                      <th className="py-3 px-4">Total</th>
                      <th className="py-3 px-4">Payment</th>
                      <th className="py-3 px-4">Refund</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                    {ordersQuery.data.orders.map((ord) => (
                      <tr key={ord.id}>
                        <td className="py-3 px-4 font-mono text-xs font-semibold">
                          {ord.orderNumber}
                        </td>
                        <td className="py-3 px-4 text-xs font-medium">{ord.event.title}</td>
                        <td className="py-3 px-4 text-xs text-stone-500 dark:text-[#958F86] whitespace-nowrap">
                          {formatAdminDate(ord.createdAt, { includeTime: true })}
                        </td>
                        <td className="py-3 px-4 text-xs">
                          {ord.ticketQuantity} ({ord.ticketsSummary.checkedIn} checked in)
                        </td>
                        <td className="py-3 px-4 font-mono text-xs font-semibold whitespace-nowrap">
                          {formatAdminMoney(ord.totalInCents, ord.currency)}
                        </td>
                        <td className="py-3 px-4">
                          <AdminStatusBadge
                            label={ord.paymentStatus}
                            tone={toneForPaymentStatus(ord.paymentStatus)}
                          />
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
                  pagination={ordersQuery.data.pagination}
                  onPageChange={(nextPage) => updateParams({ ordPage: String(nextPage) })}
                />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
