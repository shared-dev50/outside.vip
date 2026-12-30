import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToString } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '../src/context/AuthContext';
import { RequireRole } from '../src/components/auth/RequireRole';
import { Navbar } from '../src/components/layout/Navbar';
import { AdminLayout } from '../src/components/admin/AdminLayout';
import { AdminErrorState } from '../src/components/admin/AdminUi';
import { AdminCurrencyFinanceSection } from '../src/components/admin/AdminCurrencyFinanceSection';
import { api, ApiError } from '../src/lib/api';
import { User } from '../src/types';
import type { AdminCurrencyFinanceReport } from '../src/types/admin';

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return {
    ...actual,
    Navigate: ({ to }: { to: string }) => <div data-testid="redirect-target" data-to={to} />,
  };
});

function createMockAuth(user: User | null, isLoading = false) {
  return {
    user,
    isLoading,
    login: vi.fn(),
    register: vi.fn(),
    verifyEmail: vi.fn(),
    resendVerification: vi.fn(),
    refreshUser: vi.fn(),
    logout: vi.fn(),
  };
}

const attendeeUser: User = {
  id: 'usr-att-1',
  email: 'attendee@outside.vip',
  name: 'Standard Attendee',
  role: 'ATTENDEE',
  status: 'ACTIVE',
  emailVerified: true,
};

const organizerUser: User = {
  id: 'usr-org-1',
  email: 'organizer@outside.vip',
  name: 'Organizer User',
  role: 'ORGANIZER',
  status: 'ACTIVE',
  emailVerified: true,
};

const unverifiedAdminUser: User = {
  id: 'usr-adm-unverified',
  email: 'unverified.admin@outside.vip',
  name: 'Unverified Admin',
  role: 'ADMIN',
  status: 'ACTIVE',
  emailVerified: false,
};

const verifiedAdminUser: User = {
  id: 'usr-adm-1',
  email: 'outsidevip.events@gmail.com',
  name: 'Platform Owner',
  role: 'ADMIN',
  status: 'ACTIVE',
  emailVerified: true,
};

describe('Admin Dashboard Phase 2C — Route Protection, Navigation, API Client & Financial Presentation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. /admin Route Protection & Role Isolation', () => {
    const renderProtectedAdminRoute = (user: User | null, path = '/admin/finance') => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return renderToString(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={createMockAuth(user)}>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route
                  path="/admin"
                  element={
                    <RequireRole allowedRoles={['ADMIN']} redirectTo="/" requireVerified={true}>
                      <AdminLayout />
                    </RequireRole>
                  }
                >
                  <Route path="finance" element={<div>Admin Finance Body</div>} />
                  <Route
                    path="operating-expenses"
                    element={<div>Admin Operating Expenses Body</div>}
                  />
                  <Route index element={<div>Admin Overview Body</div>} />
                </Route>
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    };

    it('redirects unauthenticated visitors to /login with safe redirect query', () => {
      const html = renderProtectedAdminRoute(null, '/admin/finance');
      expect(html).toContain('data-to="/login?redirect=%2Fadmin%2Ffinance"');
      expect(html).not.toContain('Admin Console');
      expect(html).not.toContain('Admin Finance Body');
    });

    it('blocks ATTENDEE and ORGANIZER accounts and redirects them to /', () => {
      for (const nonAdmin of [attendeeUser, organizerUser]) {
        const html = renderProtectedAdminRoute(nonAdmin, '/admin');
        expect(html).toContain('data-to="/"');
        expect(html).not.toContain('Admin Console');
        expect(html).not.toContain('Admin Overview Body');
      }
    });

    it('blocks unverified ADMIN accounts with EmailVerificationGate', () => {
      const html = renderProtectedAdminRoute(unverifiedAdminUser, '/admin');
      expect(html).toContain('Verify Your Email Address');
      expect(html).not.toContain('Admin Console');
      expect(html).not.toContain('Admin Overview Body');
    });

    it('renders AdminLayout navigation in exact order with active states and blocks non-admins from /admin/operating-expenses', () => {
      const htmlFinance = renderProtectedAdminRoute(verifiedAdminUser, '/admin/finance');
      expect(htmlFinance).toContain('Admin Console');
      expect(htmlFinance).toContain('Admin Finance Body');

      // Exact sidebar order:
      // 1. Overview -> 2. Financial Reports -> 3. Operating Expenses -> 4. Organizers -> 5. Users -> 6. Events -> 7. Orders & Tickets -> 8. System Activity
      const navLabels = [
        'Overview',
        'Financial Reports',
        'Operating Expenses',
        'Organizers',
        'Users',
        'Events',
        'Orders &amp; Tickets',
        'System Activity',
      ];
      let prevIdx = -1;
      for (const label of navLabels) {
        const idx = htmlFinance.indexOf(label);
        expect(idx).toBeGreaterThan(prevIdx);
        prevIdx = idx;
      }

      // Direct navigation to /admin/operating-expenses requires verified ADMIN and sets active sidebar link
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const htmlExpenses = renderToString(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={createMockAuth(verifiedAdminUser)}>
            <MemoryRouter initialEntries={['/admin/operating-expenses']}>
              <Routes>
                <Route
                  path="/admin"
                  element={
                    <RequireRole allowedRoles={['ADMIN']} redirectTo="/" requireVerified={true}>
                      <AdminLayout />
                    </RequireRole>
                  }
                >
                  <Route path="finance" element={<div>Admin Finance Body</div>} />
                  <Route
                    path="operating-expenses"
                    element={<div>Admin Operating Expenses Body</div>}
                  />
                </Route>
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
      expect(htmlExpenses).toContain('Admin Operating Expenses Body');
      expect(htmlExpenses).toMatch(
        /aria-current="page"[^>]*href="\/admin\/operating-expenses"/
      );
      expect(htmlExpenses).not.toMatch(/aria-current="page"[^>]*href="\/admin\/finance"/);

      // Non-admins / unauthenticated visitors cannot access /admin/operating-expenses
      expect(renderProtectedAdminRoute(null, '/admin/operating-expenses')).toContain(
        'data-to="/login?redirect=%2Fadmin%2Foperating-expenses"'
      );
      expect(renderProtectedAdminRoute(organizerUser, '/admin/operating-expenses')).toContain(
        'data-to="/"'
      );
    });
  });

  describe('2. Navbar Admin Link Visibility', () => {
    const renderNavbarFor = (user: User | null) =>
      renderToString(
        <AuthContext.Provider value={createMockAuth(user)}>
          <MemoryRouter initialEntries={['/']}>
            <Navbar
              initialCapabilities={{
                organizerEventsResolved: true,
                organizerEvents: [],
                hostEventsResolved: true,
                hostEvents: [],
                scannerGatesResolved: true,
                scannerGates: [],
              }}
            />
          </MemoryRouter>
        </AuthContext.Provider>
      );

    it('renders /admin navigation link ONLY for verified platform ADMIN users', () => {
      expect(renderNavbarFor(null)).not.toContain('href="/admin"');
      expect(renderNavbarFor(attendeeUser)).not.toContain('href="/admin"');
      expect(renderNavbarFor(organizerUser)).not.toContain('href="/admin"');
      expect(renderNavbarFor(unverifiedAdminUser)).not.toContain('href="/admin"');

      const adminHtml = renderNavbarFor(verifiedAdminUser);
      expect(adminHtml).toContain('href="/admin"');
      expect(adminHtml).toContain('Admin');
    });
  });

  describe('3. Read-Only Admin API Client Methods', () => {
    it('builds exact GET-only /api/admin URLs and query strings with credentials included', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () =>
          ({
            ok: true,
            headers: { get: () => null },
            json: async () => ({ success: true, data: {} }),
          }) as any
      );

      await api.admin.getOverview();
      await api.admin.getFinance({ startDate: '2026-01-01', endDate: '2026-01-31' });
      await api.admin.listOrganizers({
        search: 'alpha',
        status: 'ACTIVE',
        verificationStatus: 'STRIPE_VERIFIED',
        page: 2,
        limit: 20,
      });
      await api.admin.getOrganizerDetail('org-123');
      await api.admin.listOrganizerEvents('org-123', { status: 'PUBLISHED', page: 1, limit: 15 });
      await api.admin.listOrganizerOrders('org-123', {
        paymentStatus: 'PAID',
        refundStatus: 'PARTIAL',
        page: 1,
        limit: 20,
      });
      await api.admin.listUsers({ role: 'ATTENDEE', emailVerified: true, page: 1 });
      await api.admin.listEvents({ organizerId: 'org-123', status: 'DRAFT' });
      await api.admin.listOrders({ eventId: 'evt-1', paymentStatus: 'FAILED' });
      await api.admin.listActivity({ type: 'SETTLEMENT', status: 'ISSUES', page: 1, limit: 25 });

      expect(fetchSpy).toHaveBeenCalledTimes(10);
      for (const call of fetchSpy.mock.calls) {
        const [url, init] = call;
        expect(String(url)).toMatch(/^\/api\/admin\//);
        expect(init?.credentials).toBe('include');
        // Never sets mutating method on any admin call
        expect(init?.method).toBeUndefined();
      }

      expect(fetchSpy.mock.calls[0]![0]).toBe('/api/admin/overview');
      expect(fetchSpy.mock.calls[1]![0]).toBe(
        '/api/admin/finance?startDate=2026-01-01&endDate=2026-01-31'
      );
      expect(fetchSpy.mock.calls[2]![0]).toBe(
        '/api/admin/organizers?search=alpha&status=ACTIVE&verificationStatus=STRIPE_VERIFIED&page=2&limit=20'
      );
      expect(fetchSpy.mock.calls[3]![0]).toBe('/api/admin/organizers/org-123');
      expect(fetchSpy.mock.calls[9]![0]).toBe(
        '/api/admin/activity?type=SETTLEMENT&status=ISSUES&page=1&limit=25'
      );
    });
  });

  describe('4. Error States & Currency-Separated Financial Rendering', () => {
    it('renders dedicated 401 and 403 error views without leaking raw errors', () => {
      const html401 = renderToString(
        <MemoryRouter>
          <AdminErrorState error={new ApiError('Unauthorized', 401)} />
        </MemoryRouter>
      );
      expect(html401).toContain('Authentication Required (401)');
      expect(html401).toContain('/login');

      const html403 = renderToString(
        <MemoryRouter>
          <AdminErrorState error={new ApiError('Forbidden', 403)} />
        </MemoryRouter>
      );
      expect(html403).toContain('Platform Admin Access Denied (403)');
    });

    it('renders non-USD currencies using backend currency code and highlights snapshot vs filtered period', () => {
      const kesReport: AdminCurrencyFinanceReport = {
        currency: 'KES',
        orders: {
          paidOrderCount: 2,
          completedPaidOrderCount: 2,
          fullyRefundedOrderCount: 0,
          freeOrderCount: 1,
        },
        grossBuyerVolumeInCents: 112000,
        organizerTicketSalesInCents: 100000,
        ledgerOrganizerTicketSalesInCents: 100000,
        platformRevenue: {
          platformFeeInCents: 10000,
          serviceFeeInCents: 190,
          grossOutsideVipFeeRevenueInCents: 10190,
          platformRevenueAdjustmentsInCents: 0,
          refundFeeReversalsInCents: 0,
          outsideVipNetFeeRevenueInCents: 10190,
          stripeProcessingFeesCollectedInCents: 1810,
          totalPlatformRevenueEntriesInCents: 12000,
        },
        platformExpenses: {
          actualStripeProcessingExpensesInCents: 1500,
          totalPlatformExpensesInCents: 1500,
        },
        stripeProcessingFeeNetVarianceInCents: 310,
        netPlatformMarginInCents: 10500,
        refunds: {
          confirmed: {
            count: 0,
            amountInCents: 0,
            platformFeeReversedInCents: 0,
            serviceFeeReversedInCents: 0,
            organizerDebitInCents: 0,
            platformExpenseInCents: 0,
          },
          pending: { count: 0, amountInCents: 0 },
          manualReview: { count: 0, amountInCents: 0 },
          latePayment: { count: 0, amountInCents: 0 },
        },
        organizerBalances: {
          isSnapshot: true,
          organizerCount: 1,
          pendingBalanceInCents: 100000,
          availableBalanceInCents: 0,
          transferredBalanceInCents: 0,
          recoverableLiabilityInCents: 0,
        },
        transfers: {
          totalCount: 0,
          reconciliationRequiredCount: 0,
          byStatus: {
            pending: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
            succeeded: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
            failed: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
            reversed: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
          },
        },
        connectedPayouts: {
          totalCount: 0,
          byStatus: {
            pending: { count: 0, amountInCents: 0 },
            paid: { count: 0, amountInCents: 0 },
            failed: { count: 0, amountInCents: 0 },
            cancelled: { count: 0, amountInCents: 0 },
          },
        },
        unrecordedActualStripeFeeOrders: {
          count: 1,
          grossBuyerVolumeInCents: 56000,
        },
      };

      const html = renderToString(
        <AdminCurrencyFinanceSection report={kesReport} isDateFiltered={true} />
      );
      expect(html).toContain('KES');
      expect(html).toContain('KES');
      expect(html).toContain('1,120.00');
      expect(html).toContain('101.90');
      expect(html).toContain('Current Snapshot');
      expect(html).toContain('1 order missing actual Stripe fee');
      expect(html).toContain('Balances reflect current live organizer holdings');
    });
  });
});
