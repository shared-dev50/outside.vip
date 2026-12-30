import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FinanceOrganizationPage } from '../src/pages/FinanceOrganizationPage';
import { AuthContext } from '../src/context/AuthContext';
import { api } from '../src/lib/api';
import {
  FinancialLedgerEntryItem,
  OrganizerEventFinancialBreakdownResponse,
  StripeBalanceResponse,
  StripeConnectedAccountStatus,
  User,
} from '../src/types';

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
  insertBefore(child: MiniNode, ref: MiniNode | null) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this as unknown as MiniElement;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: MiniNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  contains(other: MiniNode | null): boolean {
    if (!other) return false;
    if (other === this) return true;
    return this.childNodes.some((c) => c.contains(other));
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    this.childNodes = [];
    if (val) {
      this.appendChild(new MiniText(String(val), this.ownerDocument));
    }
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(text: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.data = text;
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(val: string) {
    this.data = String(val ?? '');
  }
  get textContent() {
    return this.data;
  }
  set textContent(val: string) {
    this.data = String(val ?? '');
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(evt: any) => void>>();
  style: Record<string, string> = {};
  value = '';
  disabled = false;
  className = '';
  classList: {
    add: (...classes: string[]) => void;
    remove: (...classes: string[]) => void;
    contains: (cls: string) => boolean;
  };

  constructor(tagName: string, ownerDocument: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
    this.classList = {
      add: (...cls: string[]) => {
        const next = new Set(this.className.split(/\s+/).filter(Boolean).concat(cls));
        this.className = Array.from(next).join(' ');
      },
      remove: (...cls: string[]) => {
        const removeSet = new Set(cls);
        this.className = this.className
          .split(/\s+/)
          .filter((c) => c && !removeSet.has(c))
          .join(' ');
      },
      contains: (c: string) => this.className.split(/\s+/).includes(c),
    };
  }

  get nodeName() {
    return this.tagName;
  }

  get options(): MiniElement[] {
    return this.findAll((el) => el.tagName === 'OPTION');
  }

  setAttribute(name: string, val: string) {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === 'class') this.className = str;
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = str;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
    if (name === 'class') this.className = '';
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || null;
    if (name === 'value') return this.attributes.get('value') ?? this.value;
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  hasAttribute(name: string) {
    return this.attributes.has(name);
  }

  addEventListener(type: string, fn: (evt: any) => void) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (evt: any) => void) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      list.filter((f) => f !== fn)
    );
  }

  dispatchEvent(evt: any): boolean {
    if (!evt.target) evt.target = this;
    let current: MiniElement | null = this;
    while (current) {
      evt.currentTarget = current;
      const handlers = current.listeners.get(evt.type) || [];
      for (const fn of handlers) {
        fn(evt);
      }
      if (evt.propagationStopped || !evt.bubbles) break;
      current = current.parentNode;
    }
    return !evt.defaultPrevented;
  }

  click() {
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }

  findAll(predicate: (el: MiniElement) => boolean, acc: MiniElement[] = []): MiniElement[] {
    if (predicate(this)) acc.push(this);
    for (const child of this.childNodes) {
      if (child instanceof MiniElement) {
        child.findAll(predicate, acc);
      }
    }
    return acc;
  }

  findByTestId(testId: string): MiniElement | undefined {
    return this.findAll((el) => el.getAttribute('data-testid') === testId)[0];
  }
}

class MiniDocument {
  nodeType = 9;
  defaultView: any = null;
  documentElement: MiniElement;
  body: MiniElement;
  head: MiniElement;

  constructor() {
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    return new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string) {
    return new MiniElement(tag, this, ns);
  }
  createTextNode(text: string) {
    return new MiniText(text, this);
  }
  createComment(text: string) {
    return new MiniText(text, this);
  }
  addEventListener() {}
  removeEventListener() {}
}

function installMiniDom() {
  const doc = new MiniDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const win: any = {
    document: doc,
    location: {
      origin: 'https://outside.vip',
      href: 'https://outside.vip/organizer/finance',
      pathname: '/organizer/finance',
      search: '',
      hash: '',
    },
    history: { replaceState: vi.fn(), pushState: vi.fn() },
    navigator: { userAgent: 'vitest', clipboard: { writeText: vi.fn() } },
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    CustomEvent: MiniEvent,
    KeyboardEvent: MiniEvent,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLTextAreaElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLIFrameElement: class {},
    ShadowRoot: class {},
    SVGElement: MiniElement,
    Element: MiniElement,
    Node: MiniNode,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    scrollTo: vi.fn(),
    getComputedStyle: () => ({}),
  };

  doc.defaultView = win;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLElement', { value: MiniElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLInputElement', { value: MiniElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLTextAreaElement', { value: MiniElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLSelectElement', { value: MiniElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLIFrameElement', { value: win.HTMLIFrameElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'ShadowRoot', { value: win.ShadowRoot, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'SVGElement', { value: MiniElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Element', { value: MiniElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Node', { value: MiniNode, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Event', { value: MiniEvent, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'MouseEvent', { value: MiniEvent, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'CustomEvent', { value: MiniEvent, configurable: true, writable: true });

  return { doc, win, container };
}

async function flushAsync(ms = 40) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe('Organizer Finance — Earnings by Event & Event-Filtered Ledger UI', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    const dom = installMiniDom();
    container = dom.container;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container = null;
  });

  const organizerUser: User = {
    id: 'org-fin-ui-1',
    email: 'owner@outside.vip',
    name: 'Finance Organizer',
    role: 'ORGANIZER',
    emailVerified: true,
    organizer: { id: 'prof-1', displayName: 'Sol Collective', slug: 'sol-collective' },
  };

  const mockAccountStatus: StripeConnectedAccountStatus = {
    connected: true,
    connectionStatus: 'connected',
    country: 'US',
    defaultCurrency: 'USD',
    supportedCountries: [{ code: 'US', name: 'United States' }],
    stripeAccountId: 'acct_test123',
    chargesEnabled: true,
    payoutsEnabled: true,
    detailsSubmitted: true,
    sellTickets: { enabled: true, status: 'enabled', message: 'Ready' },
    transferBalance: { enabled: true, status: 'enabled', message: 'Ready' },
    requirements: {
      currentlyDue: [],
      eventuallyDue: [],
      pastDue: [],
      disabledReason: null,
      pendingVerification: [],
      rawCurrentlyDue: [],
    },
    payoutSchedule: {
      interval: 'manual',
      delayDays: 2,
      weeklyAnchor: null,
      monthlyAnchor: null,
    },
    externalAccounts: [],
  };

  const mockBalance: StripeBalanceResponse = {
    currency: 'USD',
    pendingInCents: 5000,
    availableInCents: 13000,
    netAvailableInCents: 13000,
    transferredInCents: 5000,
    lifetimeEarningsInCents: 34000,
    recoverableInCents: 0,
    available: [{ amount: 13000, currency: 'usd' }],
    pending: [{ amount: 5000, currency: 'usd' }],
  };

  const mockBreakdown: OrganizerEventFinancialBreakdownResponse = {
    currency: 'USD',
    events: [
      {
        eventId: 'evt-a',
        title: 'Rooftop Sessions',
        slug: 'rooftop-sessions',
        status: 'PUBLISHED',
        startAt: '2026-06-15T20:00:00.000Z',
        currency: 'USD',
        paidOrderCount: 2,
        grossSalesInCents: 17127,
        grossOrganizerEarningsInCents: 15000,
        organizerRefundsInCents: 4000,
        disputeLossesInCents: 0,
        netOrganizerEarningsInCents: 11000,
        pendingInCents: 5000,
        clearedInCents: 6000,
        openDisputeHoldInCents: 0,
        buyerPlatformFeeInCents: 1500,
        buyerServiceFeeInCents: 100,
        platformFeeReversalsInCents: 420,
        estimatedStripeFeeInCents: 527,
        actualStripeFeeInCents: 355,
      },
      {
        eventId: 'evt-b',
        title: 'Warehouse Afterhours',
        slug: 'warehouse-afterhours',
        status: 'PUBLISHED',
        startAt: '2026-06-05T22:00:00.000Z',
        currency: 'USD',
        paidOrderCount: 3,
        grossSalesInCents: 21786,
        grossOrganizerEarningsInCents: 19000,
        organizerRefundsInCents: 7000,
        disputeLossesInCents: 2500,
        netOrganizerEarningsInCents: 9500,
        pendingInCents: 0,
        clearedInCents: 12000,
        openDisputeHoldInCents: 0,
        buyerPlatformFeeInCents: 1900,
        buyerServiceFeeInCents: 150,
        platformFeeReversalsInCents: 750,
        estimatedStripeFeeInCents: 736,
        actualStripeFeeInCents: 0,
      },
    ],
    totals: {
      paidOrderCount: 5,
      grossSalesInCents: 38913,
      grossOrganizerEarningsInCents: 34000,
      organizerRefundsInCents: 11000,
      disputeLossesInCents: 2500,
      netOrganizerEarningsInCents: 20500,
      pendingInCents: 5000,
      clearedInCents: 18000,
      openDisputeHoldInCents: 0,
      buyerPlatformFeeInCents: 3400,
      buyerServiceFeeInCents: 250,
      platformFeeReversalsInCents: 1170,
      estimatedStripeFeeInCents: 1263,
      actualStripeFeeInCents: 355,
    },
    reconciliation: {
      accountPendingInCents: 5000,
      eventsPendingTotalInCents: 5000,
      unattributedPendingInCents: 0,
      pendingReconciled: true,
      unattributedEntryCount: 0,
    },
  };

  const allLedgerEntries: FinancialLedgerEntryItem[] = [
    {
      id: 'le-1',
      entryType: 'TICKET_SALE_CLEARED',
      balanceType: 'AVAILABLE',
      amountInCents: 6000,
      currency: 'USD',
      description: 'Earnings cleared for order #OUT-1',
      createdAt: '2026-06-10T10:00:00.000Z',
      event: { id: 'evt-a', title: 'Rooftop Sessions', slug: 'rooftop-sessions' },
    },
    {
      id: 'le-2',
      entryType: 'TRANSFER_INITIATED',
      balanceType: 'AVAILABLE',
      amountInCents: -5000,
      currency: 'USD',
      description: 'Organizer withdrawal',
      createdAt: '2026-06-09T10:00:00.000Z',
      event: null,
    },
  ];

  const eventBLedgerEntries: FinancialLedgerEntryItem[] = [
    {
      id: 'le-b1',
      entryType: 'REFUND_CLEARED',
      balanceType: 'AVAILABLE',
      amountInCents: -3000,
      currency: 'USD',
      description: 'Refund deduction for order #OUT-B1',
      createdAt: '2026-06-08T10:00:00.000Z',
      event: { id: 'evt-b', title: 'Warehouse Afterhours', slug: 'warehouse-afterhours' },
    },
  ];

  it('1. Renders Earnings by Event between Organizer Balances and Financial Activity, with all required columns, withdrawal note, and Ledger event filter + pagination', async () => {
    vi.spyOn(api.finance, 'getSupportedCountries').mockResolvedValue({
      countries: [{ code: 'US', name: 'United States' }],
      defaultCountry: 'US',
    });
    vi.spyOn(api.finance, 'getStatus').mockResolvedValue(mockAccountStatus);
    vi.spyOn(api.finance, 'getBalance').mockResolvedValue(mockBalance);
    vi.spyOn(api.finance, 'getEventBreakdown').mockResolvedValue(mockBreakdown);
    vi.spyOn(api.finance, 'getTransfers').mockResolvedValue({
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      transfers: [],
    });
    vi.spyOn(api.finance, 'getPayouts').mockResolvedValue({ payouts: [] });
    vi.spyOn(api.finance, 'getDisputes').mockResolvedValue({ disputes: [] });
    const getLedgerSpy = vi.spyOn(api.finance, 'getLedger').mockImplementation(async (opts) => {
      if (opts?.eventId === 'evt-b') {
        return {
          total: 25,
          page: opts.page || 1,
          limit: 20,
          totalPages: 2,
          entries: eventBLedgerEntries,
        };
      }
      return {
        total: 2,
        page: opts?.page || 1,
        limit: 20,
        totalPages: 1,
        entries: allLedgerEntries,
      };
    });
    vi.spyOn(api.organizer, 'getPayoutDetails').mockResolvedValue({ payoutDetails: null });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <AuthContext.Provider
          value={{
            user: organizerUser,
            isLoading: false,
            login: vi.fn(),
            verifyEmail: vi.fn(),
            resendVerification: vi.fn(),
            register: vi.fn(),
            logout: vi.fn(),
            refreshUser: vi.fn(),
          }}
        >
          <MemoryRouter initialEntries={['/organizer/finance']}>
            <FinanceOrganizationPage />
          </MemoryRouter>
        </AuthContext.Provider>
      );
    });
    await flushAsync(60);

    const fullText = container!.textContent;
    const balancesIdx = fullText.indexOf('Organizer Balances');
    const earningsByEventIdx = fullText.indexOf('Earnings by Event');
    const historyIdx = fullText.indexOf('Financial Activity & History');

    // Placement: directly below Organizer Balances and above Financial Activity & History
    expect(balancesIdx).toBeGreaterThan(-1);
    expect(earningsByEventIdx).toBeGreaterThan(balancesIdx);
    expect(historyIdx).toBeGreaterThan(earningsByEventIdx);

    // Existing account-level Organizer Balances and Request Withdrawal remain intact
    expect(fullText).toContain('Available Balance');
    expect(fullText).toContain('$130.00');
    expect(fullText).toContain('Request Withdrawal');

    // Focused Earnings by Event section columns and explanatory withdrawal note
    const section = container!.findByTestId('earnings-by-event-section');
    expect(section).toBeDefined();
    const sectionText = section!.textContent;
    expect(sectionText).toContain('Gross Sales (Buyer Paid)');
    expect(sectionText).toContain('Organizer Refunds');
    expect(sectionText).toContain('Net Organizer Earnings');
    expect(sectionText).toContain('Pending');
    expect(sectionText).toContain('Cleared');
    expect(sectionText).toContain(
      'Withdrawals, transfers, and bank payouts are processed from your combined account-level Available Balance across all events.'
    );
    expect(sectionText).toContain('not a separate withdrawable balance');

    // Event A & Event B rows show distinct figures
    const rowA = container!.findByTestId('event-finance-row-evt-a');
    const rowB = container!.findByTestId('event-finance-row-evt-b');
    expect(rowA!.textContent).toContain('Rooftop Sessions');
    expect(rowA!.textContent).toContain('$171.27');
    expect(rowA!.textContent).toContain('-$40.00');
    expect(rowA!.textContent).toContain('$110.00');
    expect(rowA!.textContent).toContain('$50.00');
    expect(rowA!.textContent).toContain('$60.00');

    expect(rowB!.textContent).toContain('Warehouse Afterhours');
    expect(rowB!.textContent).toContain('$217.86');
    expect(rowB!.textContent).toContain('-$70.00');
    expect(rowB!.textContent).toContain('$95.00');
    expect(rowB!.textContent).toContain('-$25.00 dispute loss');
    expect(rowB!.textContent).toContain('$120.00');

    // Totals row rendered for multiple events
    const totalsRow = container!.findByTestId('event-finance-totals-row');
    expect(totalsRow).toBeDefined();
    expect(totalsRow!.textContent).toContain('$389.13');
    expect(totalsRow!.textContent).toContain('$205.00');

    // Switch to Ledger Activity tab: verify Event column & Account-level label
    const ledgerTabBtn = container!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Ledger Activity');
    expect(ledgerTabBtn).toBeDefined();
    await act(async () => {
      ledgerTabBtn!.click();
    });

    expect(container!.findByTestId('ledger-row-le-1')?.textContent).toContain('Rooftop Sessions');
    expect(container!.findByTestId('ledger-row-le-2')?.textContent).toContain('Account-level');

    // Clicking "View ledger" on Event B switches filter to evt-b, calls API with eventId, and exposes pagination
    const viewLedgerB = container!.findByTestId('view-event-ledger-evt-b');
    expect(viewLedgerB).toBeDefined();
    await act(async () => {
      viewLedgerB!.click();
    });
    await flushAsync(40);

    expect(getLedgerSpy).toHaveBeenCalledWith({
      page: 1,
      limit: 20,
      eventId: 'evt-b',
    });
    expect(container!.findByTestId('ledger-row-le-b1')?.textContent).toContain(
      'Warehouse Afterhours'
    );

    // Pagination Next button requests page 2 with preserved eventId filter
    const nextBtn = container!.findByTestId('ledger-next-page');
    expect(nextBtn).toBeDefined();
    await act(async () => {
      nextBtn!.click();
    });
    await flushAsync(40);

    expect(getLedgerSpy).toHaveBeenCalledWith({
      page: 2,
      limit: 20,
      eventId: 'evt-b',
    });
  });

  it('2. Displays unattributed pending reconciliation notice when present', async () => {
    vi.spyOn(api.finance, 'getSupportedCountries').mockResolvedValue({
      countries: [{ code: 'US', name: 'United States' }],
      defaultCountry: 'US',
    });
    vi.spyOn(api.finance, 'getStatus').mockResolvedValue(mockAccountStatus);
    vi.spyOn(api.finance, 'getBalance').mockResolvedValue({
      ...mockBalance,
      pendingInCents: 6250,
    });
    vi.spyOn(api.finance, 'getEventBreakdown').mockResolvedValue({
      ...mockBreakdown,
      reconciliation: {
        accountPendingInCents: 6250,
        eventsPendingTotalInCents: 5000,
        unattributedPendingInCents: 1250,
        pendingReconciled: true,
        unattributedEntryCount: 1,
      },
    });
    vi.spyOn(api.finance, 'getTransfers').mockResolvedValue({
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      transfers: [],
    });
    vi.spyOn(api.finance, 'getPayouts').mockResolvedValue({ payouts: [] });
    vi.spyOn(api.finance, 'getDisputes').mockResolvedValue({ disputes: [] });
    vi.spyOn(api.finance, 'getLedger').mockResolvedValue({
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      entries: [],
    });
    vi.spyOn(api.organizer, 'getPayoutDetails').mockResolvedValue({ payoutDetails: null });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <AuthContext.Provider
          value={{
            user: organizerUser,
            isLoading: false,
            login: vi.fn(),
            verifyEmail: vi.fn(),
            resendVerification: vi.fn(),
            register: vi.fn(),
            logout: vi.fn(),
            refreshUser: vi.fn(),
          }}
        >
          <MemoryRouter initialEntries={['/organizer/finance']}>
            <FinanceOrganizationPage />
          </MemoryRouter>
        </AuthContext.Provider>
      );
    });
    await flushAsync(60);

    const notice = container!.findByTestId('unattributed-pending-notice');
    expect(notice).toBeDefined();
    expect(notice!.textContent).toContain('$12.50');
  });

  it('3. Supports >10 events with server-side pagination, page-size changes, search, status filters, sorting, empty search state, and page-independent All Events Total', async () => {
    const triggerReactChange = (el: MiniElement, value: string) => {
      el.value = value;
      const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
      if (propsKey && typeof (el as any)[propsKey]?.onChange === 'function') {
        (el as any)[propsKey].onChange({ target: el, currentTarget: el });
      } else {
        el.dispatchEvent(new MiniEvent('change', { bubbles: true, cancelable: true }));
      }
    };

    const nowMs = Date.now();
    const dayMs = 86400_000;
    const allTwelveEvents = Array.from({ length: 12 }, (_, idx) => {
      const n = idx + 1;
      const isCancelled = n >= 10;
      const isPast = !isCancelled && n >= 6;
      const startAt = new Date(
        nowMs + (isPast ? -n * dayMs : (20 - n) * dayMs)
      ).toISOString();
      const endAt = new Date(Date.parse(startAt) + 3 * 3600_000).toISOString();
      const net = n * 1000; // $10, $20, ..., $120 => sum = $780.00 (78000 cents)
      const gross = net + 200; // sum = 78000 + 2400 = 80400 ($804.00)
      return {
        eventId: `evt-scale-${n}`,
        title: n % 3 === 0 ? `Sunset Party ${n}` : `Club Night ${n}`,
        slug: `scale-evt-${n}`,
        status: (isCancelled ? 'CANCELLED' : 'PUBLISHED') as any,
        startAt,
        endAt,
        currency: 'USD',
        paidOrderCount: 1,
        grossSalesInCents: gross,
        grossOrganizerEarningsInCents: net,
        organizerRefundsInCents: 0,
        disputeLossesInCents: 0,
        netOrganizerEarningsInCents: net,
        pendingInCents: isCancelled ? net : 0,
        clearedInCents: isCancelled ? 0 : net,
        openDisputeHoldInCents: 0,
        buyerPlatformFeeInCents: 100,
        buyerServiceFeeInCents: 50,
        platformFeeReversalsInCents: 0,
        estimatedStripeFeeInCents: 50,
        actualStripeFeeInCents: 0,
      };
    });

    const getBreakdownSpy = vi
      .spyOn(api.finance, 'getEventBreakdown')
      .mockImplementation(async (opts) => {
        const search = (opts?.search || '').trim().toLowerCase();
        const status = opts?.status || 'all';
        const sort = opts?.sort || 'newest';
        const pageSize = opts?.pageSize || 10;
        const page = opts?.page || 1;

        let filtered = allTwelveEvents.filter((ev) => {
          if (search && !ev.title.toLowerCase().includes(search)) return false;
          if (status === 'cancelled') return ev.status === 'CANCELLED';
          if (status === 'upcoming')
            return ev.status !== 'CANCELLED' && Date.parse(ev.endAt) >= nowMs;
          if (status === 'past')
            return ev.status !== 'CANCELLED' && Date.parse(ev.endAt) < nowMs;
          return true;
        });

        filtered = [...filtered].sort((a, b) => {
          if (sort === 'highest_net_earnings') {
            return b.netOrganizerEarningsInCents - a.netOrganizerEarningsInCents;
          }
          if (sort === 'oldest') {
            return Date.parse(a.startAt) - Date.parse(b.startAt);
          }
          return Date.parse(b.startAt) - Date.parse(a.startAt);
        });

        const totals = filtered.reduce(
          (acc, ev) => ({
            paidOrderCount: acc.paidOrderCount + ev.paidOrderCount,
            grossSalesInCents: acc.grossSalesInCents + ev.grossSalesInCents,
            grossOrganizerEarningsInCents:
              acc.grossOrganizerEarningsInCents + ev.grossOrganizerEarningsInCents,
            organizerRefundsInCents: acc.organizerRefundsInCents + ev.organizerRefundsInCents,
            disputeLossesInCents: acc.disputeLossesInCents + ev.disputeLossesInCents,
            netOrganizerEarningsInCents:
              acc.netOrganizerEarningsInCents + ev.netOrganizerEarningsInCents,
            pendingInCents: acc.pendingInCents + ev.pendingInCents,
            clearedInCents: acc.clearedInCents + ev.clearedInCents,
            openDisputeHoldInCents: acc.openDisputeHoldInCents + ev.openDisputeHoldInCents,
            buyerPlatformFeeInCents: acc.buyerPlatformFeeInCents + ev.buyerPlatformFeeInCents,
            buyerServiceFeeInCents: acc.buyerServiceFeeInCents + ev.buyerServiceFeeInCents,
            platformFeeReversalsInCents:
              acc.platformFeeReversalsInCents + ev.platformFeeReversalsInCents,
            estimatedStripeFeeInCents:
              acc.estimatedStripeFeeInCents + ev.estimatedStripeFeeInCents,
            actualStripeFeeInCents: acc.actualStripeFeeInCents + ev.actualStripeFeeInCents,
          }),
          {
            paidOrderCount: 0,
            grossSalesInCents: 0,
            grossOrganizerEarningsInCents: 0,
            organizerRefundsInCents: 0,
            disputeLossesInCents: 0,
            netOrganizerEarningsInCents: 0,
            pendingInCents: 0,
            clearedInCents: 0,
            openDisputeHoldInCents: 0,
            buyerPlatformFeeInCents: 0,
            buyerServiceFeeInCents: 0,
            platformFeeReversalsInCents: 0,
            estimatedStripeFeeInCents: 0,
            actualStripeFeeInCents: 0,
          }
        );

        const totalItems = filtered.length;
        const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
        const safePage = Math.min(page, totalPages);
        const startIdx = (safePage - 1) * pageSize;

        return {
          currency: 'USD',
          events: filtered.slice(startIdx, startIdx + pageSize),
          totals,
          pagination: {
            page: safePage,
            pageSize,
            totalItems,
            totalPages,
            hasPreviousPage: safePage > 1,
            hasNextPage: safePage < totalPages,
          },
          filters: { search, status, sort },
          reconciliation: {
            accountPendingInCents: 33000,
            eventsPendingTotalInCents: 33000,
            unattributedPendingInCents: 0,
            pendingReconciled: true,
            unattributedEntryCount: 0,
          },
        };
      });

    vi.spyOn(api.finance, 'getSupportedCountries').mockResolvedValue({
      countries: [{ code: 'US', name: 'United States' }],
      defaultCountry: 'US',
    });
    vi.spyOn(api.finance, 'getStatus').mockResolvedValue(mockAccountStatus);
    vi.spyOn(api.finance, 'getBalance').mockResolvedValue(mockBalance);
    vi.spyOn(api.finance, 'getTransfers').mockResolvedValue({
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      transfers: [],
    });
    vi.spyOn(api.finance, 'getPayouts').mockResolvedValue({ payouts: [] });
    vi.spyOn(api.finance, 'getDisputes').mockResolvedValue({ disputes: [] });
    vi.spyOn(api.finance, 'getLedger').mockResolvedValue({
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      entries: [],
    });
    vi.spyOn(api.organizer, 'getPayoutDetails').mockResolvedValue({ payoutDetails: null });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <AuthContext.Provider
          value={{
            user: organizerUser,
            isLoading: false,
            login: vi.fn(),
            verifyEmail: vi.fn(),
            resendVerification: vi.fn(),
            register: vi.fn(),
            logout: vi.fn(),
            refreshUser: vi.fn(),
          }}
        >
          <MemoryRouter initialEntries={['/organizer/finance']}>
            <FinanceOrganizationPage />
          </MemoryRouter>
        </AuthContext.Provider>
      );
    });
    await flushAsync(60);

    // Default page 1 shows 10 of 12 events, and All Events Total reflects ALL 12 ($780.00 net, $804.00 gross)
    const section = container!.findByTestId('earnings-by-event-section')!;
    expect(
      section.findAll((el) => (el.getAttribute('data-testid') || '').startsWith('event-finance-row-'))
    ).toHaveLength(10);
    expect(container!.findByTestId('event-finance-pagination')?.textContent).toContain(
      'Showing 1–10 of 12 events • Page 1 of 2'
    );
    expect(container!.findByTestId('event-finance-totals-row')?.textContent).toContain('$804.00');
    expect(container!.findByTestId('event-finance-totals-row')?.textContent).toContain('$780.00');
    expect(container!.findByTestId('event-finance-totals-row')?.textContent).toContain(
      'Across all 12 matching events'
    );

    // Click Next -> Page 2 shows 2 events, while All Events Total remains identical ($780.00 net)
    await act(async () => {
      container!.findByTestId('event-finance-next-page')!.click();
    });
    await flushAsync(40);

    expect(
      section.findAll((el) => (el.getAttribute('data-testid') || '').startsWith('event-finance-row-'))
    ).toHaveLength(2);
    expect(container!.findByTestId('event-finance-pagination')?.textContent).toContain(
      'Showing 11–12 of 12 events • Page 2 of 2'
    );
    expect(container!.findByTestId('event-finance-totals-row')?.textContent).toContain('$780.00');

    // Change page size to 25 -> resets to page 1 and displays all 12 rows
    await act(async () => {
      triggerReactChange(container!.findByTestId('event-finance-page-size')!, '25');
    });
    await flushAsync(40);

    expect(
      section.findAll((el) => (el.getAttribute('data-testid') || '').startsWith('event-finance-row-'))
    ).toHaveLength(12);
    expect(container!.findByTestId('event-finance-pagination')?.textContent).toContain(
      'Showing 1–12 of 12 events • Page 1 of 1'
    );

    // Sort by highest net earnings -> top row is Event 12 ($120.00 net)
    await act(async () => {
      triggerReactChange(container!.findByTestId('event-finance-sort')!, 'highest_net_earnings');
    });
    await flushAsync(40);
    const sortedRows = section.findAll((el) =>
      (el.getAttribute('data-testid') || '').startsWith('event-finance-row-')
    );
    expect(sortedRows[0].getAttribute('data-testid')).toBe('event-finance-row-evt-scale-12');

    // Status filter: Cancelled -> shows 3 cancelled events ($100 + $110 + $120 = $330.00 net)
    await act(async () => {
      container!.findByTestId('event-finance-status-cancelled')!.click();
    });
    await flushAsync(40);
    expect(
      section.findAll((el) => (el.getAttribute('data-testid') || '').startsWith('event-finance-row-'))
    ).toHaveLength(3);
    expect(container!.findByTestId('event-finance-totals-row')?.textContent).toContain('$330.00');

    // Status filter: Upcoming -> shows 5 upcoming events
    await act(async () => {
      container!.findByTestId('event-finance-status-upcoming')!.click();
    });
    await flushAsync(40);
    expect(
      section.findAll((el) => (el.getAttribute('data-testid') || '').startsWith('event-finance-row-'))
    ).toHaveLength(5);

    // Status filter: Past -> shows 4 past events
    await act(async () => {
      container!.findByTestId('event-finance-status-past')!.click();
    });
    await flushAsync(40);
    expect(
      section.findAll((el) => (el.getAttribute('data-testid') || '').startsWith('event-finance-row-'))
    ).toHaveLength(4);

    // Search with no matches -> displays empty search state + Reset filters restores all 12
    await act(async () => {
      container!.findByTestId('event-finance-status-all')!.click();
    });
    await flushAsync(40);
    await act(async () => {
      triggerReactChange(container!.findByTestId('event-finance-search')!, 'NoMatchXYZ');
    });
    await flushAsync(260);

    const emptyState = container!.findByTestId('event-finance-empty-state');
    expect(emptyState).toBeDefined();
    expect(emptyState!.textContent).toContain('No Matching Events');

    await act(async () => {
      container!.findByTestId('event-finance-reset-filters')!.click();
    });
    await flushAsync(40);
    expect(getBreakdownSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        search: '',
        status: 'all',
        sort: 'newest',
        page: 1,
      })
    );
    expect(
      section.findAll((el) => (el.getAttribute('data-testid') || '').startsWith('event-finance-row-'))
    ).toHaveLength(12);
  });
});
