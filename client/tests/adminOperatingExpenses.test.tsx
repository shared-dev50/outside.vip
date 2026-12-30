import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  AdminOperatingExpensesSection,
  AdminOperatingExpensesView,
  formatExpenseDateUtc,
  parseUsdAmountToCents,
} from '../src/components/admin/AdminOperatingExpensesSection';
import { AdminOperatingExpensesPage } from '../src/pages/admin/AdminOperatingExpensesPage';
import { AdminFinancePage } from '../src/pages/admin/AdminFinancePage';
import { AdminLayout } from '../src/components/admin/AdminLayout';
import { RequireRole } from '../src/components/auth/RequireRole';
import { AuthContext } from '../src/context/AuthContext';
import { api } from '../src/lib/api';
import type { User } from '../src/types';
import type {
  AdminFinanceReportData,
  AdminOperatingExpenseItem,
  AdminOperatingExpensesListData,
  AdminStripePlatformBalanceData,
} from '../src/types/admin';

const sampleExpenses: AdminOperatingExpenseItem[] = [
  {
    id: 'exp-render-1',
    name: 'Render Web Service',
    category: 'HOSTING',
    amountInCents: 2500, // $25.00/mo -> $300.00/yr
    currency: 'USD',
    frequency: 'MONTHLY',
    paymentDate: '2026-06-01T00:00:00.000Z',
    status: 'ACTIVE',
    description: 'Production web & Postgres host',
    annualEquivalentInCents: 30000,
    monthlyEquivalentInCents: 2500,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
  },
  {
    id: 'exp-resend-2',
    name: 'Resend Pro Email',
    category: 'EMAIL',
    amountInCents: 6000, // $60.00/quarter -> $240.00/yr ($20.00/mo)
    currency: 'USD',
    frequency: 'QUARTERLY',
    paymentDate: '2026-06-05T00:00:00.000Z',
    status: 'ACTIVE',
    description: 'Transactional email delivery',
    annualEquivalentInCents: 24000,
    monthlyEquivalentInCents: 2000,
    createdAt: '2026-06-05T10:00:00.000Z',
    updatedAt: '2026-06-05T10:00:00.000Z',
  },
  {
    id: 'exp-old-tool-3',
    name: 'Cancelled Analytics Tool',
    category: 'SOFTWARE',
    amountInCents: 4000, // Cancelled -> excluded from recurring projections, included in recorded total
    currency: 'USD',
    frequency: 'MONTHLY',
    paymentDate: '2026-05-15T00:00:00.000Z',
    status: 'CANCELLED',
    description: 'Ended after Q2',
    annualEquivalentInCents: 0,
    monthlyEquivalentInCents: 0,
    createdAt: '2026-05-15T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
  },
  {
    id: 'exp-domain-4',
    name: 'Initial Logo Design',
    category: 'MARKETING',
    amountInCents: 10000, // $100.00 one-time
    currency: 'USD',
    frequency: 'ONE_TIME',
    paymentDate: '2026-06-10T00:00:00.000Z',
    status: 'ACTIVE',
    description: null,
    annualEquivalentInCents: 0,
    monthlyEquivalentInCents: 0,
    createdAt: '2026-06-10T10:00:00.000Z',
    updatedAt: '2026-06-10T10:00:00.000Z',
  },
];

const sampleExpensesData: AdminOperatingExpensesListData = {
  currency: 'USD',
  generatedAt: '2026-06-15T14:30:00.000Z',
  filter: {
    category: null,
    status: null,
    startDate: null,
    endDate: null,
    isFiltered: false,
  },
  summary: {
    totalExpensesRecordedInCents: 22500, // $225.00 (25 + 60 + 40 + 100)
    totalRecordedCount: 4,
    oneTimeExpensesInCents: 10000, // $100.00
    oneTimeCount: 1,
    monthlyRecurringExpensesInCents: 4500, // $45.00/mo ($540 / 12)
    annualRecurringExpensesInCents: 54000, // $540.00/yr ($300 + $240; excludes cancelled $40/mo)
    activeRecurringCount: 2,
    cancelledRecurringCount: 1,
  },
  filteredSummary: {
    count: 4,
    totalExpensesRecordedInCents: 22500,
    oneTimeExpensesInCents: 10000,
    recurringRecordedInCents: 12500,
  },
  netOperatingResult: {
    outsideVipAllTimeNetFeeRevenueInCents: 72565, // $725.65
    totalExpensesRecordedInCents: 22500, // $225.00
    revenueAfterRecordedExpensesInCents: 50065, // $500.65
  },
  expenses: sampleExpenses,
};

const sampleTreasuryData: AdminStripePlatformBalanceData = {
  currency: 'USD',
  lastUpdatedAt: '2026-06-15T14:30:00.000Z',
  cached: false,
  cacheTtlSeconds: 60,
  stripeStatus: { available: true, errorCode: null, errorMessage: null },
  stripeBalance: { availableInCents: 250000, pendingInCents: 68500 },
  bankPayouts: {
    totalPaidOutInCents: 120000,
    paidOutCount: 2,
    internalTransfersInCents: 0,
    internalTransferCount: 0,
    pendingInCents: 0,
    pendingCount: 0,
    failedInCents: 0,
    failedCount: 0,
    canceledInCents: 0,
    canceledCount: 0,
    scannedPayoutCount: 2,
    isPartialHistory: false,
    recentPayouts: [],
  },
  organizerFunds: {
    isSnapshot: true,
    organizerCount: 2,
    pendingTransferInCents: 0,
    availableForTransferInCents: 50000,
    inFlightTransfersInCents: 0,
    inFlightTransferCount: 0,
    reconciliationRequiredTransferCount: 0,
    totalOwedInPlatformInCents: 50000,
    alreadyTransferredInCents: 200000,
    transferredNetByTransfersInCents: 200000,
    transferLedgerVarianceInCents: 0,
    succeededTransferCount: 2,
    reversedTransferCount: 0,
    failedTransferCount: 0,
    failedTransferAmountInCents: 0,
    recoverableLiabilityInCents: 0,
  },
  outsideVip: {
    isAllTimeUsdLedger: true,
    platformFeeInCents: 68015,
    serviceFeeInCents: 5000,
    grossOutsideVipFeeRevenueInCents: 73015,
    refundFeeReversalsInCents: 450,
    outsideVipNetFeeRevenueInCents: 72565,
  },
};

const sampleFinanceReport: AdminFinanceReportData = {
  generatedAt: '2026-06-15T14:30:00.000Z',
  filter: {
    isFiltered: false,
    startDate: null,
    endDate: null,
    dateFilterBasis: {
      orders: 'createdAt',
      ledgerEntries: 'createdAt',
      refunds: 'createdAt',
      transfers: 'createdAt',
      connectedPayouts: 'createdAt',
      organizerBalances: 'current_snapshot',
    },
  },
  currencies: [
    {
      currency: 'USD',
      orders: {
        paidOrderCount: 50,
        completedPaidOrderCount: 49,
        fullyRefundedOrderCount: 1,
        freeOrderCount: 2,
      },
      grossBuyerVolumeInCents: 757859,
      organizerTicketSalesInCents: 655000,
      ledgerOrganizerTicketSalesInCents: 655000,
      platformRevenue: {
        platformFeeInCents: 68015,
        serviceFeeInCents: 5000,
        grossOutsideVipFeeRevenueInCents: 73015,
        platformRevenueAdjustmentsInCents: -450,
        refundFeeReversalsInCents: 450,
        outsideVipNetFeeRevenueInCents: 72565,
        stripeProcessingFeesCollectedInCents: 25000,
        totalPlatformRevenueEntriesInCents: 97565,
      },
      platformExpenses: {
        actualStripeProcessingExpensesInCents: 24500,
        totalPlatformExpensesInCents: 24500,
      },
      stripeProcessingFeeNetVarianceInCents: 500,
      netPlatformMarginInCents: 73065,
      refunds: {
        confirmed: {
          count: 1,
          amountInCents: 4614,
          platformFeeReversedInCents: 400,
          serviceFeeReversedInCents: 50,
          organizerDebitInCents: 4164,
          platformExpenseInCents: 164,
        },
        pending: { count: 0, amountInCents: 0 },
        manualReview: { count: 0, amountInCents: 0 },
        latePayment: { count: 0, amountInCents: 0 },
      },
      organizerBalances: {
        isSnapshot: true,
        organizerCount: 2,
        pendingBalanceInCents: 0,
        availableBalanceInCents: 50000,
        transferredBalanceInCents: 200000,
        recoverableLiabilityInCents: 0,
      },
      transfers: {
        totalCount: 2,
        reconciliationRequiredCount: 0,
        byStatus: {
          pending: { count: 0, amountInCents: 0, reversedAmountInCents: 0 },
          succeeded: { count: 2, amountInCents: 200000, reversedAmountInCents: 0 },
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
      unrecordedActualStripeFeeOrders: { count: 0, grossBuyerVolumeInCents: 0 },
    },
  ],
};

describe('AdminOperatingExpensesSection — Decimal Parsing, Presentation & Page Coexistence', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses USD decimal strings cleanly into integer cents without floating-point errors', () => {
    expect(parseUsdAmountToCents('19.99')).toBe(1999);
    expect(parseUsdAmountToCents('25')).toBe(2500);
    expect(parseUsdAmountToCents('$1,250.50')).toBe(125050);
    expect(parseUsdAmountToCents('0.01')).toBe(1);
    expect(parseUsdAmountToCents('19.9')).toBe(1990);

    // Invalid inputs rejected
    expect(parseUsdAmountToCents('')).toBeNull();
    expect(parseUsdAmountToCents('0')).toBeNull();
    expect(parseUsdAmountToCents('0.00')).toBeNull();
    expect(parseUsdAmountToCents('-10.00')).toBeNull();
    expect(parseUsdAmountToCents('19.999')).toBeNull();
    expect(parseUsdAmountToCents('abc')).toBeNull();

    // UTC date formatting does not shift dates across timezones
    expect(formatExpenseDateUtc('2026-06-01T00:00:00.000Z')).toBe('Jun 1, 2026');
  });

  it('renders Net Operating Result, all 4 summaries with projected disclaimers, and recorded expenses table', () => {
    const html = renderToStaticMarkup(
      <AdminOperatingExpensesView
        data={sampleExpensesData}
        isLoading={false}
        isFetching={false}
        error={null}
        categoryFilter=""
        statusFilter=""
        draftStartDate=""
        draftEndDate=""
        appliedStartDate=""
        appliedEndDate=""
        dateFilterError={null}
        notice={null}
        pendingStatusExpenseId={null}
        onCategoryFilterChange={() => {}}
        onStatusFilterChange={() => {}}
        onDraftStartDateChange={() => {}}
        onDraftEndDateChange={() => {}}
        onApplyDateFilter={() => {}}
        onClearAllFilters={() => {}}
        onRetry={() => {}}
        onOpenAddModal={() => {}}
        onOpenEditModal={() => {}}
        onToggleRecurringStatus={() => {}}
        onOpenDeleteConfirm={() => {}}
        onDismissNotice={() => {}}
      />
    );

    // Net Operating Result
    expect(html).toContain('Revenue After Recorded Expenses');
    expect(html).toContain('$725.65');
    expect(html).toContain('-$225.00');
    expect(html).toContain('$500.65');
    expect(html).toContain('not a bank balance or Stripe withdrawable balance');

    // 4 Financial Summaries
    expect(html).toContain('Total Expenses Recorded');
    expect(html).toContain('$225.00');
    expect(html).toContain('Monthly Recurring Expenses');
    expect(html).toContain('$45.00');
    expect(html).toContain('Projected');
    expect(html).toContain('Annual Recurring Expenses');
    expect(html).toContain('$540.00');
    expect(html).toContain('One-Time Expenses');
    expect(html).toContain('$100.00');

    // Expenses & Actions
    expect(html).toContain('Render Web Service');
    expect(html).toContain('Resend Pro Email');
    expect(html).toContain('Cancelled Analytics Tool');
    expect(html).toContain('Initial Logo Design');
    expect(html).toContain('Reactivate');
    expect(html).toContain('Cancel');
    expect(html).toContain('Edit');
    expect(html).toContain('Delete');
  });

  it('keeps Financial Reports completely separate from Operating Expenses (no expense summaries, tabs, or fetches)', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(
      ['admin', 'finance', { startDate: '', endDate: '' }],
      sampleFinanceReport
    );
    queryClient.setQueryData(
      ['admin', 'finance', 'stripe-platform-balance'],
      sampleTreasuryData
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/admin/finance']}>
          <AdminFinancePage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    // Existing Financial Reports and Stripe Treasury figures intact
    expect(html).toContain('$7,578.59');
    expect(html).toContain('$725.65');
    expect(html).toContain('$46.14');
    expect(html).toContain('$2,500.00');
    expect(html).toContain('Stripe Platform Balance, Organizer Funds &amp; Bank Payouts');

    // Operating Expenses completely removed from Financial Reports
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain('Total Operating Expenses');
    expect(html).not.toContain('Total Expenses Recorded');
    expect(html).not.toContain('Revenue After Recorded Expenses');
    expect(html).not.toContain('Monthly Recurring Expenses');
    expect(html).not.toContain('Annual Recurring Expenses');
    expect(html).not.toContain('Add Expense');
  });

  it('renders dedicated AdminOperatingExpensesPage at /admin/operating-expenses inside AdminLayout for verified ADMIN', () => {
    const adminUser: User = {
      id: 'usr-adm-exp',
      email: 'admin@outside.vip',
      name: 'Platform Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
      emailVerified: true,
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(
      [
        'admin',
        'finance',
        'operating-expenses',
        { category: '', status: '', startDate: '', endDate: '' },
      ],
      sampleExpensesData
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider
          value={{
            user: adminUser,
            isLoading: false,
            login: vi.fn(),
            register: vi.fn(),
            verifyEmail: vi.fn(),
            resendVerification: vi.fn(),
            refreshUser: vi.fn(),
            logout: vi.fn(),
          }}
        >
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
                <Route path="operating-expenses" element={<AdminOperatingExpensesPage />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>
    );

    expect(html).toMatch(/aria-current="page"[^>]*href="\/admin\/operating-expenses"/);
    expect(html).toContain('Add Expense');
    expect(html).toContain('Total Expenses Recorded');
    expect(html).toContain('$225.00');
    expect(html).toContain('Monthly Recurring Expenses');
    expect(html).toContain('$45.00');
    expect(html).toContain('Annual Recurring Expenses');
    expect(html).toContain('$540.00');
    expect(html).toContain('Render Web Service');
    expect(html).toContain('All Categories');
    expect(html).not.toContain('Stripe Platform Balance, Organizer Funds &amp; Bank Payouts');
  });
});

// ---------------------------------------------------------------------------
// Mounted Interactive Tests (Cancel/Reactivate, Delete Confirmation, Filters)
// ---------------------------------------------------------------------------
class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: any = null;
  currentTarget: any = null;
  propagationStopped = false;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
}

class MiniNode {
  nodeType: number;
  parentNode: MiniElement | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  constructor(nodeType: number, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx < this.parentNode.childNodes.length - 1
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }
  appendChild(child: MiniNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as MiniElement;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newChild: MiniNode, refChild: MiniNode | null) {
    if (!refChild) return this.appendChild(newChild);
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
    const idx = this.childNodes.indexOf(refChild);
    if (idx === -1) return this.appendChild(newChild);
    newChild.parentNode = this as unknown as MiniElement;
    this.childNodes.splice(idx, 0, newChild);
    return newChild;
  }
  removeChild(child: MiniNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
}

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.nodeValue = String(text);
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(val: string) {
    this.nodeValue = String(val);
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  nodeName: string;
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, Array<(e: any) => void>> = {};
  value = '';
  disabled = false;
  type = '';
  className = '';
  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
  }
  setAttribute(name: string, val: string) {
    const str = String(val);
    this.attributes[name] = str;
    if (name === 'class') this.className = str;
    if (name === 'type') this.type = str;
    if (name === 'value') this.value = str;
    if (name === 'disabled') this.disabled = true;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name === 'disabled') this.disabled = false;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
  }
  dispatchEvent(ev: MiniEvent) {
    ev.target = this;
    let curr: MiniElement | null = this;
    while (curr) {
      ev.currentTarget = curr;
      const list = curr.listeners[ev.type] || [];
      for (const fn of [...list]) fn(ev);
      if (ev.propagationStopped || !ev.bubbles) break;
      curr = curr.parentNode;
    }
    return !ev.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click'));
  }
  get options() {
    return this.findAll((el) => el.tagName === 'OPTION');
  }
  get textContent(): string {
    return this.childNodes.map((c: any) => c.textContent ?? '').join('');
  }
  set textContent(val: string) {
    this.childNodes = [];
    if (val) this.appendChild(new MiniText(val, this.ownerDocument));
  }
  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      if (node instanceof MiniElement) {
        if (predicate(node)) out.push(node);
        for (const c of node.childNodes) walk(c);
      }
    };
    walk(this);
    return out;
  }
}

class MiniDocument extends MiniNode {
  defaultView: any = null;
  activeElement: any = null;
  body: MiniElement;
  head: MiniElement;
  documentElement: MiniElement;
  listeners: Record<string, Array<(e: any) => void>> = {};
  constructor() {
    super(9, null as any);
    this.ownerDocument = this;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  addEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
  }
  createElement(tag: string) {
    return new MiniElement(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string) {
    return new MiniText(text, this);
  }
  createComment(text: string) {
    return new MiniText(text, this);
  }
  createDocumentFragment() {
    return new MiniNode(11, this);
  }
}

describe('AdminOperatingExpensesSection — Interactive Flows', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;
  let origWindow: any;
  let origDocument: any;
  let origHTMLElement: any;
  let origNode: any;
  let origActEnv: any;

  beforeEach(() => {
    origWindow = (globalThis as any).window;
    origDocument = (globalThis as any).document;
    origHTMLElement = (globalThis as any).HTMLElement;
    origNode = (globalThis as any).Node;
    origActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;

    doc = new MiniDocument();
    const fakeWindow: any = {
      document: doc,
      addEventListener: () => {},
      removeEventListener: () => {},
      navigator: { userAgent: 'vitest' },
      location: { href: 'http://localhost/admin/finance', pathname: '/admin/finance', search: '' },
      HTMLElement: MiniElement,
      HTMLInputElement: MiniElement,
      HTMLTextAreaElement: MiniElement,
      HTMLSelectElement: MiniElement,
      HTMLIFrameElement: MiniElement,
      SVGElement: MiniElement,
      Element: MiniElement,
      Node: MiniNode,
      Event: MiniEvent,
    };
    doc.defaultView = fakeWindow;

    (globalThis as any).window = fakeWindow;
    (globalThis as any).document = doc;
    (globalThis as any).HTMLElement = MiniElement;
    (globalThis as any).Node = MiniNode;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    container = doc.createElement('div');
    doc.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.restoreAllMocks();
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDocument;
    (globalThis as any).HTMLElement = origHTMLElement;
    (globalThis as any).Node = origNode;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = origActEnv;
  });

  const mountExpenses = async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <AdminOperatingExpensesSection />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    return qc;
  };

  it('cancels an active recurring expense and requires explicit confirmation before deleting', async () => {
    vi.spyOn(api.admin, 'listOperatingExpenses').mockResolvedValue(sampleExpensesData);
    const updateSpy = vi.spyOn(api.admin, 'updateOperatingExpense').mockResolvedValue({
      ...sampleExpenses[0],
      status: 'CANCELLED',
      annualEquivalentInCents: 0,
      monthlyEquivalentInCents: 0,
    });
    const deleteSpy = vi
      .spyOn(api.admin, 'deleteOperatingExpense')
      .mockResolvedValue({ deleted: true, id: 'exp-render-1' });

    await mountExpenses();
    expect(container.textContent).toContain('Render Web Service');

    // Click Cancel on first active recurring expense (Render Web Service)
    const cancelBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Cancel'
    )[0];
    expect(cancelBtn).toBeDefined();

    await act(async () => {
      cancelBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(updateSpy).toHaveBeenCalledWith('exp-render-1', { status: 'CANCELLED' });

    // Click Delete -> must open confirmation dialog first without calling API yet
    const deleteBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Delete'
    )[0];
    expect(deleteBtn).toBeDefined();

    await act(async () => {
      deleteBtn.click();
    });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Delete Operating Expense?');
    expect(container.textContent).toContain('Confirm Delete');

    // Confirm deletion
    const confirmBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Confirm Delete'
    )[0];
    await act(async () => {
      confirmBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(deleteSpy).toHaveBeenCalledWith('exp-render-1');
  });

  it('Financial Reports never fetches operating expenses while standalone Operating Expenses page supports subscription cancellation and refresh', async () => {
    const getFinanceSpy = vi.spyOn(api.admin, 'getFinance').mockResolvedValue(sampleFinanceReport);
    const getTreasurySpy = vi
      .spyOn(api.admin, 'getStripePlatformBalance')
      .mockResolvedValue(sampleTreasuryData);
    const listExpensesSpy = vi
      .spyOn(api.admin, 'listOperatingExpenses')
      .mockResolvedValue(sampleExpensesData);
    const updateSpy = vi.spyOn(api.admin, 'updateOperatingExpense').mockResolvedValue({
      ...sampleExpenses[0],
      status: 'CANCELLED',
      annualEquivalentInCents: 0,
      monthlyEquivalentInCents: 0,
    });

    // 1. Mount AdminFinancePage -> must NOT call listOperatingExpenses
    const qcFinance = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qcFinance}>
          <MemoryRouter initialEntries={['/admin/finance']}>
            <AdminFinancePage />
          </MemoryRouter>
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(getFinanceSpy).toHaveBeenCalledTimes(1);
    expect(getTreasurySpy).toHaveBeenCalledTimes(1);
    expect(listExpensesSpy).not.toHaveBeenCalled();

    // Unmount Financial Reports and mount standalone AdminOperatingExpensesPage
    await act(async () => {
      root!.unmount();
    });

    const qcExpenses = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qcExpenses}>
          <AdminOperatingExpensesPage />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(listExpensesSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Render Web Service');
    expect(container.textContent).toContain('Add Expense');

    // Cancel Render Web Service ($25/mo)
    const cancelBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Cancel'
    )[0];
    expect(cancelBtn).toBeDefined();

    await act(async () => {
      cancelBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(updateSpy).toHaveBeenCalledWith('exp-render-1', { status: 'CANCELLED' });
    expect(listExpensesSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
