import React, { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowRight, Search, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { AdminAccountStatus, AdminOrganizerVerificationFilter } from '../../types/admin';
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
} from '../../components/admin/AdminUi';

export const AdminOrganizersPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();

  const search = searchParams.get('search') || '';
  const status = (searchParams.get('status') || '') as AdminAccountStatus | '';
  const verificationStatus = (searchParams.get('verificationStatus') ||
    '') as AdminOrganizerVerificationFilter | '';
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

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['admin', 'organizers', { search, status, verificationStatus, page }],
    queryFn: () =>
      api.admin.listOrganizers({
        search: search || undefined,
        status: status || undefined,
        verificationStatus: verificationStatus || undefined,
        page,
        limit: 20,
      }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    updateParams({ search: searchInput.trim() || undefined, page: '1' });
  };

  const hasFilters = Boolean(search || status || verificationStatus);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Organizers"
        subtitle="Platform organizer accounts, Stripe Connect readiness, event counts, and currency-separated sales."
      />

      <form
        onSubmit={handleSearchSubmit}
        className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
      >
        <div className="relative sm:col-span-2 lg:col-span-2">
          <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by organizer name, email, slug, or user ID..."
            className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
          />
        </div>

        <select
          aria-label="Filter by account status"
          value={status}
          onChange={(e) => updateParams({ status: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All account statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="SUSPENDED">Suspended</option>
          <option value="DISABLED">Disabled</option>
        </select>

        <select
          aria-label="Filter by verification status"
          value={verificationStatus}
          onChange={(e) =>
            updateParams({ verificationStatus: e.target.value || undefined, page: '1' })
          }
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All verification states</option>
          <option value="EMAIL_VERIFIED">Email verified</option>
          <option value="EMAIL_UNVERIFIED">Email unverified</option>
          <option value="STRIPE_VERIFIED">Stripe Connect ready</option>
          <option value="STRIPE_INCOMPLETE">Stripe Connect incomplete</option>
          <option value="STRIPE_CONNECTED">Stripe connected</option>
          <option value="STRIPE_NOT_CONNECTED">Stripe not connected</option>
        </select>

        <div className="sm:col-span-2 lg:col-span-4 flex flex-wrap items-center gap-2">
          <button
            type="submit"
            className="px-4 py-1.5 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold"
          >
            Search
          </button>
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
              <span>Clear filters</span>
            </button>
          )}
        </div>
      </form>

      {isLoading ? (
        <AdminLoadingState label="Loading organizers..." />
      ) : isError || !data ? (
        <AdminErrorState error={error} onRetry={() => refetch()} />
      ) : data.organizers.length === 0 ? (
        <AdminEmptyState
          title="No organizers matched your filters"
          description="Try clearing search keywords or verification filters."
        />
      ) : (
        <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#1A1D26] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                  <th className="py-3 px-4">Organizer</th>
                  <th className="py-3 px-4">Account &amp; Email</th>
                  <th className="py-3 px-4">Stripe Connect</th>
                  <th className="py-3 px-4">Events</th>
                  <th className="py-3 px-4">Sales by Currency</th>
                  <th className="py-3 px-4 text-right">360° View</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                {data.organizers.map((org) => {
                  const stripeReady =
                    org.stripeConnect.isConnected &&
                    org.stripeConnect.detailsSubmitted &&
                    org.stripeConnect.chargesEnabled &&
                    org.stripeConnect.payoutsEnabled;

                  return (
                    <tr
                      key={org.id}
                      className="hover:bg-stone-50/80 dark:hover:bg-[#1B1E28] transition-colors"
                    >
                      <td className="py-3.5 px-4 align-top">
                        <Link
                          to={`/admin/organizers/${encodeURIComponent(org.id)}`}
                          className="font-semibold text-stone-900 dark:text-[#F3F1EC] hover:underline"
                        >
                          {org.displayName}
                        </Link>
                        <div className="text-xs text-stone-500 dark:text-[#958F86] mt-0.5">
                          {org.name !== org.displayName ? `${org.name} • ` : ''}
                          Joined {formatAdminDate(org.createdAt)}
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top space-y-1.5">
                        <div className="text-xs font-mono text-stone-700 dark:text-[#CBC6BC]">
                          {org.email}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <AdminStatusBadge
                            label={org.accountStatus}
                            tone={toneForAccountStatus(org.accountStatus)}
                          />
                          <AdminStatusBadge
                            label={org.emailVerified ? 'Email Verified' : 'Email Unverified'}
                            tone={org.emailVerified ? 'success' : 'warning'}
                          />
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top space-y-1">
                        {!org.stripeConnect.isConnected ? (
                          <AdminStatusBadge label="Not Connected" tone="neutral" />
                        ) : stripeReady ? (
                          <AdminStatusBadge label="Charges & Payouts Ready" tone="success" />
                        ) : (
                          <AdminStatusBadge label="Onboarding Incomplete" tone="warning" />
                        )}
                        {org.stripeConnect.country && (
                          <div className="text-[11px] text-stone-500 dark:text-[#958F86]">
                            {org.stripeConnect.country}
                            {org.stripeConnect.defaultCurrency
                              ? ` (${org.stripeConnect.defaultCurrency.toUpperCase()})`
                              : ''}
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-4 align-top text-xs">
                        <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                          {org.counts.totalEvents} total
                        </div>
                        <div className="text-stone-500 dark:text-[#958F86]">
                          {org.counts.publishedEvents} published • {org.counts.draftEvents} draft
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top text-xs">
                        {org.salesByCurrency.length === 0 ? (
                          <span className="text-stone-400 dark:text-[#746F68]">No paid sales</span>
                        ) : (
                          <div className="space-y-1">
                            {org.salesByCurrency.map((s) => (
                              <div key={s.currency} className="whitespace-nowrap">
                                <span className="font-mono font-semibold text-stone-900 dark:text-[#F3F1EC]">
                                  {formatAdminMoney(s.grossBuyerVolumeInCents, s.currency)}
                                </span>{' '}
                                <span className="text-stone-500 dark:text-[#958F86]">
                                  ({s.paidOrderCount} orders)
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-4 align-top text-right">
                        <Link
                          to={`/admin/organizers/${encodeURIComponent(org.id)}`}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-semibold hover:bg-stone-100 dark:hover:bg-[#242834]"
                        >
                          <span>Inspect</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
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
