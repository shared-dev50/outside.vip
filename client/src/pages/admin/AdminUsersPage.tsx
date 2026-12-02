import React, { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Info, Search, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { Role } from '../../types';
import type { AdminAccountStatus } from '../../types/admin';
import {
  AdminEmptyState,
  AdminErrorState,
  AdminLoadingState,
  AdminPageHeader,
  AdminPagination,
  AdminStatusBadge,
  formatAdminDate,
  toneForAccountStatus,
} from '../../components/admin/AdminUi';

export const AdminUsersPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();

  const search = searchParams.get('search') || '';
  const role = (searchParams.get('role') || '') as Role | '';
  const status = (searchParams.get('status') || '') as AdminAccountStatus | '';
  const emailVerifiedParam = searchParams.get('emailVerified') || '';
  const emailVerified =
    emailVerifiedParam === 'true'
      ? true
      : emailVerifiedParam === 'false'
        ? false
        : undefined;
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
    queryKey: ['admin', 'users', { search, role, status, emailVerifiedParam, page }],
    queryFn: () =>
      api.admin.listUsers({
        search: search || undefined,
        role: role || undefined,
        status: status || undefined,
        emailVerified,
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

  const hasFilters = Boolean(search || role || status || emailVerifiedParam);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Users"
        subtitle="Platform user directory with global roles, account status, email verification, and event-scoped team/staff counts."
      />

      <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#15171E] px-4 py-3 text-xs text-stone-600 dark:text-[#958F86] flex items-start gap-2">
        <Info className="w-4 h-4 shrink-0 mt-0.5 text-stone-500" />
        <span>
          Global platform roles are strictly <strong className="text-stone-800 dark:text-[#F3F1EC]">ATTENDEE</strong>,{' '}
          <strong className="text-stone-800 dark:text-[#F3F1EC]">ORGANIZER</strong>, and{' '}
          <strong className="text-stone-800 dark:text-[#F3F1EC]">ADMIN</strong>.{' '}
          <strong>HOST</strong> and <strong>STAFF</strong> are event-scoped assignments shown separately per user.
        </span>
      </div>

      <form
        onSubmit={handleSubmit}
        className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3"
      >
        <div className="relative sm:col-span-2">
          <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by user name or email..."
            className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
          />
        </div>

        <select
          aria-label="Filter by global platform role"
          value={role}
          onChange={(e) => updateParams({ role: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All platform roles</option>
          <option value="ATTENDEE">ATTENDEE</option>
          <option value="ORGANIZER">ORGANIZER</option>
          <option value="ADMIN">ADMIN</option>
        </select>

        <select
          aria-label="Filter by account status"
          value={status}
          onChange={(e) => updateParams({ status: e.target.value || undefined, page: '1' })}
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All account statuses</option>
          <option value="ACTIVE">ACTIVE</option>
          <option value="SUSPENDED">SUSPENDED</option>
          <option value="DISABLED">DISABLED</option>
        </select>

        <select
          aria-label="Filter by email verification"
          value={emailVerifiedParam}
          onChange={(e) =>
            updateParams({ emailVerified: e.target.value || undefined, page: '1' })
          }
          className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm"
        >
          <option value="">All verification states</option>
          <option value="true">Email verified</option>
          <option value="false">Email unverified</option>
        </select>

        <div className="sm:col-span-2 lg:col-span-5 flex flex-wrap items-center gap-2">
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
              <span>Reset</span>
            </button>
          )}
        </div>
      </form>

      {isLoading ? (
        <AdminLoadingState label="Loading users..." />
      ) : isError || !data ? (
        <AdminErrorState error={error} onRetry={() => refetch()} />
      ) : data.users.length === 0 ? (
        <AdminEmptyState
          title="No users matched your filters"
          description="Adjust your search query or filters to view matching platform users."
        />
      ) : (
        <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#1A1D26] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                  <th className="py-3 px-4">User</th>
                  <th className="py-3 px-4">Global Role</th>
                  <th className="py-3 px-4">Account &amp; Email</th>
                  <th className="py-3 px-4">Event-Scoped Roles</th>
                  <th className="py-3 px-4">Activity</th>
                  <th className="py-3 px-4">Joined</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                {data.users.map((u) => {
                  const isOrganizer =
                    u.role === 'ORGANIZER' || u.hasOrganizerProfile || u.counts.eventsOwned > 0;
                  return (
                    <tr key={u.id} className="hover:bg-stone-50/70 dark:hover:bg-[#1B1E28]">
                      <td className="py-3 px-4">
                        <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                          {u.name}
                        </div>
                        <div className="text-xs font-mono text-stone-500 dark:text-[#958F86]">
                          {u.email}
                        </div>
                        {isOrganizer && (
                          <Link
                            to={`/admin/organizers/${encodeURIComponent(u.id)}`}
                            className="inline-block text-[11px] font-semibold text-stone-700 dark:text-[#CBC6BC] hover:underline mt-0.5"
                          >
                            View Organizer 360° →
                          </Link>
                        )}
                      </td>

                      <td className="py-3 px-4">
                        <AdminStatusBadge
                          label={u.role}
                          tone={u.role === 'ADMIN' ? 'info' : u.role === 'ORGANIZER' ? 'neutral' : 'neutral'}
                        />
                      </td>

                      <td className="py-3 px-4 space-y-1">
                        <div className="flex flex-wrap gap-1">
                          <AdminStatusBadge
                            label={u.accountStatus}
                            tone={toneForAccountStatus(u.accountStatus)}
                          />
                          <AdminStatusBadge
                            label={u.emailVerified ? 'Verified' : 'Unverified'}
                            tone={u.emailVerified ? 'success' : 'warning'}
                          />
                        </div>
                      </td>

                      <td className="py-3 px-4 text-xs text-stone-600 dark:text-[#958F86]">
                        <div>
                          Team / Host assignments:{' '}
                          <strong className="text-stone-900 dark:text-[#F3F1EC]">
                            {u.counts.activeEventTeamMemberships}
                          </strong>
                        </div>
                        <div>
                          Door Staff assignments:{' '}
                          <strong className="text-stone-900 dark:text-[#F3F1EC]">
                            {u.counts.activeEventStaffAssignments}
                          </strong>
                        </div>
                      </td>

                      <td className="py-3 px-4 text-xs text-stone-600 dark:text-[#958F86]">
                        <div>{u.counts.eventsOwned} events owned</div>
                        <div>{u.counts.ordersPlaced} orders placed</div>
                      </td>

                      <td className="py-3 px-4 text-xs text-stone-500 dark:text-[#958F86] whitespace-nowrap">
                        {formatAdminDate(u.createdAt)}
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
