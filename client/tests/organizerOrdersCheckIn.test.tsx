import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '../src/context/AuthContext';
import {
  ORGANIZER_ORDERS_POLL_INTERVAL_MS,
  ORGANIZER_ORDERS_VISIBILITY_COOLDOWN_MS,
  OrdersPage,
} from '../src/pages/OrdersPage';
import { AdminOrdersPage } from '../src/pages/admin/AdminOrdersPage';
import { getOrganizerOrderCheckInDisplay } from '../src/components/orders/OrganizerOrderCheckInDialog';
import { api } from '../src/lib/api';
import type {
  OrganizerManualCheckInResult,
  OrganizerOrderItem,
  OrganizerOrdersResponse,
  User,
} from '../src/types';
import type { AdminOrderItem, AdminOrdersListData } from '../src/types/admin';

function makeOrganizerOrder(
  overrides: Partial<OrganizerOrderItem> & { id: string; orderNumber: string }
): OrganizerOrderItem {
  const tickets = overrides.tickets ?? [
    {
      id: `${overrides.id}-t1`,
      ticketCode: 'AAAA1111',
      tierName: 'General Admission',
      status: 'ISSUED',
      checkedInAt: null,
    },
  ];
  const issued = tickets.filter((t) => t.status === 'ISSUED').length;
  const checkedIn = tickets.filter((t) => t.status === 'CHECKED_IN').length;
  const cancelled = tickets.filter((t) => t.status === 'CANCELLED').length;
  const refundPending = tickets.filter((t) => t.status === 'REFUND_PENDING').length;
  const refunded = tickets.filter((t) => t.status === 'REFUNDED').length;

  return {
    status: 'COMPLETED',
    paymentStatus: 'PAID',
    customerName: 'Secret Attendee',
    customerEmail: 'secret@example.com',
    totalInCents: 5500,
    ticketSubtotalInCents: 5000,
    refundedAmountInCents: 0,
    pendingRefundAmountInCents: 0,
    canManageRefunds: true,
    currency: 'USD',
    platformFeeInCents: 500,
    organizerNetInCents: 5000,
    paymentProvider: 'STRIPE',
    createdAt: '2026-06-15T14:00:00.000Z',
    updatedAt: '2026-06-15T14:00:00.000Z',
    eventId: 'evt-1',
    event: {
      id: 'evt-1',
      organizerId: 'org-1',
      title: 'Sunset Rooftop Party',
      slug: 'sunset-rooftop',
      startAt: '2026-06-20T20:00:00.000Z',
      endAt: '2026-06-21T02:00:00.000Z',
      venueName: 'Skyline',
      city: 'Nairobi',
      country: 'Kenya',
    },
    items: [
      {
        id: 'item-1',
        ticketTierId: 'tier-ga',
        tierName: 'General Admission',
        quantity: tickets.length,
        unitPriceInCents: 5000,
        subtotalInCents: 5000 * tickets.length,
      },
    ],
    ticketQuantity: tickets.length,
    ticketsCount: tickets.length,
    ticketsSummary: {
      total: tickets.length,
      issued,
      checkedIn,
      cancelled,
      refundPending,
      refunded,
    },
    tickets,
    ...overrides,
  };
}

function makeOrganizerOrdersResponse(
  orders: OrganizerOrderItem[],
  overrides?: Partial<OrganizerOrdersResponse>
): OrganizerOrdersResponse {
  return {
    filter: { status: 'PAID' },
    attendanceSummary: {
      ticketsSold: 14,
      ticketsCheckedIn: 6,
      ticketsUnscanned: 8,
    },
    orders,
    pagination: {
      page: 1,
      limit: 12,
      total: orders.length,
      totalPages: 1,
      hasNextPage: false,
      hasPreviousPage: false,
    },
    ...overrides,
  };
}

function makeAdminOrder(
  overrides: Partial<AdminOrderItem> & { id: string; orderNumber: string }
): AdminOrderItem {
  return {
    createdAt: '2026-06-15T14:00:00.000Z',
    updatedAt: '2026-06-15T14:00:00.000Z',
    orderStatus: 'COMPLETED',
    paymentProvider: 'STRIPE',
    paymentStatus: 'PAID',
    refundStatus: 'NONE',
    currency: 'USD',
    totalInCents: 5500,
    organizerNetInCents: 5000,
    refundedAmountInCents: 0,
    pendingRefundAmountInCents: 0,
    stripeSettlementStatus: 'SETTLED',
    event: {
      id: 'evt-1',
      title: 'Sunset Rooftop Party',
      slug: 'sunset-rooftop',
      startAt: '2026-06-20T20:00:00.000Z',
    },
    organizer: {
      id: 'org-1',
      name: 'Outside Collective',
      displayName: 'Outside Collective',
      slug: 'outside-collective',
    },
    ticketQuantity: 1,
    ticketsSummary: {
      total: 1,
      issued: 1,
      checkedIn: 0,
      cancelled: 0,
      refundPending: 0,
      refunded: 0,
    },
    tickets: [
      { id: 't-1', tierName: 'General Admission', status: 'ISSUED', checkedInAt: null },
    ],
    ...overrides,
  };
}

// Minimal DOM harness for React 18 interactive tests in Vitest Node env
class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  propagationStopped = false;
  target: any = null;
  currentTarget: any = null;
  constructor(type: string, opts?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = opts?.bubbles ?? true;
    this.cancelable = opts?.cancelable ?? true;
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
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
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
  _value = '';
  selected = false;
  disabled = false;
  type = '';
  className = '';
  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
  }
  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected);
      if (sel) return sel.value;
    }
    return this._value;
  }
  set value(val: string) {
    const str = String(val);
    this._value = str;
    if (this.tagName === 'SELECT') {
      for (const o of this.options) {
        o.selected = o._value === str;
      }
    }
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
  visibilityState: 'visible' | 'hidden' = 'visible';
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
  dispatchEvent(ev: MiniEvent) {
    ev.target = this;
    ev.currentTarget = this;
    const list = this.listeners[ev.type] || [];
    for (const fn of [...list]) fn(ev);
    return !ev.defaultPrevented;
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

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const organizerUser: User = {
  id: 'org-1',
  email: 'organizer@outside.vip',
  name: 'Event Organizer',
  role: 'ORGANIZER',
  status: 'ACTIVE',
  emailVerified: true,
};

function makeAuthCtx(user: User) {
  return {
    user,
    token: 'cookie-session',
    isAuthenticated: true,
    isLoading: false,
    login: vi.fn(),
    register: vi.fn(),
    refreshUser: vi.fn(),
    logout: vi.fn(),
    clearSessionState: vi.fn(),
    updateUser: vi.fn(),
    verifyEmail: vi.fn(),
    resendVerification: vi.fn(),
    completePasswordlessLogin: vi.fn(),
  };
}

describe('getOrganizerOrderCheckInDisplay — Organizer Check-in Column Formatting', () => {
  it('formats 1-ticket, multi-ticket, and non-eligible orders accurately', () => {
    expect(
      getOrganizerOrderCheckInDisplay(
        makeOrganizerOrder({
          id: 'o-1',
          orderNumber: 'OUT-1',
          tickets: [{ id: 't-1', ticketCode: 'T1', tierName: 'GA', status: 'ISSUED', checkedInAt: null }],
        })
      )
    ).toMatchObject({ label: 'Check in', canOpenDialog: true, allCheckedIn: false });

    expect(
      getOrganizerOrderCheckInDisplay(
        makeOrganizerOrder({
          id: 'o-2',
          orderNumber: 'OUT-2',
          tickets: [
            { id: 't-2', ticketCode: 'T2', tierName: 'GA', status: 'CHECKED_IN', checkedInAt: '2026-06-15T18:00:00.000Z' },
          ],
        })
      )
    ).toMatchObject({ label: 'CHECKED IN', canOpenDialog: true, allCheckedIn: true });

    expect(
      getOrganizerOrderCheckInDisplay(
        makeOrganizerOrder({
          id: 'o-3',
          orderNumber: 'OUT-3',
          tickets: [
            { id: 't-3a', ticketCode: 'T3A', tierName: 'GA', status: 'ISSUED', checkedInAt: null },
            { id: 't-3b', ticketCode: 'T3B', tierName: 'GA', status: 'ISSUED', checkedInAt: null },
          ],
        })
      )
    ).toMatchObject({ label: '0 of 2 checked in', canOpenDialog: true, allCheckedIn: false });

    expect(
      getOrganizerOrderCheckInDisplay(
        makeOrganizerOrder({
          id: 'o-4',
          orderNumber: 'OUT-4',
          tickets: [
            { id: 't-4a', ticketCode: 'T4A', tierName: 'GA', status: 'CHECKED_IN', checkedInAt: '2026-06-15T18:05:00.000Z' },
            { id: 't-4b', ticketCode: 'T4B', tierName: 'VIP', status: 'ISSUED', checkedInAt: null },
          ],
        })
      )
    ).toMatchObject({ label: '1 of 2 checked in', canOpenDialog: true, allCheckedIn: false });

    expect(
      getOrganizerOrderCheckInDisplay(
        makeOrganizerOrder({
          id: 'o-5',
          orderNumber: 'OUT-5',
          tickets: [
            { id: 't-5a', ticketCode: 'T5A', tierName: 'GA', status: 'CHECKED_IN', checkedInAt: '2026-06-15T18:05:00.000Z' },
            { id: 't-5b', ticketCode: 'T5B', tierName: 'VIP', status: 'CHECKED_IN', checkedInAt: '2026-06-15T18:10:00.000Z' },
          ],
        })
      )
    ).toMatchObject({ label: '2 of 2 checked in', canOpenDialog: true, allCheckedIn: true });

    expect(
      getOrganizerOrderCheckInDisplay(
        makeOrganizerOrder({
          id: 'o-6',
          orderNumber: 'OUT-6',
          status: 'EXPIRED',
          paymentStatus: 'EXPIRED',
          tickets: [],
        })
      )
    ).toMatchObject({ label: '—', canOpenDialog: false });
  });
});

describe('Organizer Dashboard Orders (/orders) & Platform Admin Orders (/admin/orders)', () => {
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
      location: { href: 'http://localhost/orders', pathname: '/orders', search: '' },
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
    (globalThis as any).HTMLIFrameElement = MiniElement;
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

  it('Organizer Orders defaults to Paid for a non-admin organizer, shows paid attendance totals, and switches filters accurately', async () => {
    vi.spyOn(api.organizer, 'listEvents').mockResolvedValue({ events: [] });
    const getOrdersSpy = vi
      .spyOn(api.organizer, 'getOrders')
      .mockResolvedValue(
        makeOrganizerOrdersResponse([
          makeOrganizerOrder({ id: 'ord-1', orderNumber: 'OUT-PAID-1' }),
        ])
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthCtx(organizerUser)}>
            <MemoryRouter initialEntries={['/orders']}>
              <Routes>
                <Route path="/orders" element={<OrdersPage />} />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await flush();

    // Defaults to Paid completed orders
    expect(getOrdersSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'PAID', category: 'PAID', page: 1, limit: 12 })
    );

    // Paid Attendance Totals cards render server-wide totals
    const pageText = container.textContent;
    expect(pageText).toContain('Tickets Sold');
    expect(pageText).toContain('14');
    expect(pageText).toContain('Tickets Checked In');
    expect(pageText).toContain('6');
    expect(pageText).toContain('Tickets Unscanned');
    expect(pageText).toContain('8');

    const statusSelect = container.findAll(
      (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Filter orders by status'
    )[0];
    expect(statusSelect.value).toBe('PAID');

    // Switch to All Statuses -> explicitly sends status='ALL', category=undefined
    await act(async () => {
      statusSelect.value = 'ALL';
      statusSelect.dispatchEvent(new MiniEvent('change'));
    });
    await flush();
    expect(getOrdersSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'ALL', category: undefined, page: 1 })
    );

    // Switch to Expired -> sends status='EXPIRED'
    await act(async () => {
      statusSelect.value = 'EXPIRED';
      statusSelect.dispatchEvent(new MiniEvent('change'));
    });
    await flush();
    expect(getOrdersSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'EXPIRED', category: undefined, page: 1 })
    );
  });

  it('Organizer Orders opens individual check-in dialog, checks in 1 of 2 tickets with no optimistic update, and refreshes the row after server confirmation', async () => {
    vi.spyOn(api.organizer, 'listEvents').mockResolvedValue({ events: [] });

    let multiOrder = makeOrganizerOrder({
      id: 'ord-multi',
      orderNumber: 'OUT-MULTI-2026',
      tickets: [
        { id: 'tkt-1', ticketCode: 'CODE0001', tierName: 'General Admission', status: 'ISSUED', checkedInAt: null },
        { id: 'tkt-2', ticketCode: 'CODE0002', tierName: 'VIP Balcony', status: 'ISSUED', checkedInAt: null },
      ],
    });
    let attendance = { ticketsSold: 2, ticketsCheckedIn: 0, ticketsUnscanned: 2 };

    const getOrdersSpy = vi.spyOn(api.organizer, 'getOrders').mockImplementation(async () =>
      makeOrganizerOrdersResponse([multiOrder], { attendanceSummary: { ...attendance } })
    );

    let resolveCheckIn!: (val: OrganizerManualCheckInResult) => void;
    const checkInSpy = vi.spyOn(api.organizer, 'checkInOrderTicket').mockReturnValue(
      new Promise<OrganizerManualCheckInResult>((resolve) => {
        resolveCheckIn = resolve;
      })
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthCtx(organizerUser)}>
            <MemoryRouter initialEntries={['/orders']}>
              <Routes>
                <Route path="/orders" element={<OrdersPage />} />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await flush();

    // Row displays "0 of 2 checked in"
    const indicatorBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '0 of 2 checked in'
    )[0];
    expect(indicatorBtn).toBeDefined();

    await act(async () => {
      indicatorBtn.click();
    });
    await flush();

    const dialog = container.findAll((el) => el.getAttribute('role') === 'dialog')[0];
    expect(dialog).toBeDefined();
    expect(dialog.textContent).toContain('#OUT-MULTI-2026');
    expect(dialog.textContent).toContain('Ticket #1 — General Admission');
    expect(dialog.textContent).toContain('Ticket #2 — VIP Balcony');
    // No buyer PII in check-in dialog
    expect(dialog.textContent).not.toContain('secret@example.com');

    const t1Row = dialog.findAll((el) => el.getAttribute('data-ticket-id') === 'tkt-1')[0];
    const t2Row = dialog.findAll((el) => el.getAttribute('data-ticket-id') === 'tkt-2')[0];
    const t1Btn = t1Row.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Check in'
    )[0];

    await act(async () => {
      t1Btn.click();
    });

    expect(checkInSpy).toHaveBeenCalledWith('ord-multi', 'tkt-1');

    // NO OPTIMISTIC SUCCESS while request is pending
    expect(t1Row.textContent).toContain('Checking in...');
    expect(t1Row.textContent).not.toContain('CHECKED IN');
    expect(t2Row.textContent).toContain('Not Checked In');

    // Server confirms Ticket #1
    const checkedInAt = '2026-06-15T19:30:00.000Z';
    multiOrder = makeOrganizerOrder({
      id: 'ord-multi',
      orderNumber: 'OUT-MULTI-2026',
      tickets: [
        { id: 'tkt-1', ticketCode: 'CODE0001', tierName: 'General Admission', status: 'CHECKED_IN', checkedInAt },
        { id: 'tkt-2', ticketCode: 'CODE0002', tierName: 'VIP Balcony', status: 'ISSUED', checkedInAt: null },
      ],
    });
    attendance = { ticketsSold: 2, ticketsCheckedIn: 1, ticketsUnscanned: 1 };

    const callsBefore = getOrdersSpy.mock.calls.length;
    await act(async () => {
      resolveCheckIn({
        result: 'SUCCESS',
        message: 'Ticket checked in successfully.',
        ticket: {
          id: 'tkt-1',
          ticketCode: 'CODE0001',
          orderId: 'ord-multi',
          orderNumber: 'OUT-MULTI-2026',
          tierName: 'General Admission',
          status: 'CHECKED_IN',
          checkedInAt,
        },
        ticketsSummary: {
          total: 2,
          issued: 1,
          checkedIn: 1,
          cancelled: 0,
          refundPending: 0,
          refunded: 0,
        },
      });
    });
    await flush();

    // Ticket #1 shows CHECKED IN with no button; Ticket #2 remains unscanned with its Check in button
    const updatedT1 = container.findAll((el) => el.getAttribute('data-ticket-id') === 'tkt-1')[0];
    const updatedT2 = container.findAll((el) => el.getAttribute('data-ticket-id') === 'tkt-2')[0];
    expect(updatedT1.textContent).toContain('CHECKED IN');
    expect(updatedT1.findAll((el) => el.tagName === 'BUTTON')).toHaveLength(0);
    expect(updatedT2.textContent).toContain('Not Checked In');
    expect(
      updatedT2.findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Check in')
    ).toHaveLength(1);

    // Table row refreshes to "1 of 2 checked in"
    expect(getOrdersSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(
      container.findAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '1 of 2 checked in'
      )
    ).toHaveLength(1);
  });

  it('automatically reflects Door Scanner check-ins and attendance totals via visibility-aware polling, pauses when hidden, and refreshes promptly when visible', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(api.organizer, 'listEvents').mockResolvedValue({ events: [] });

      let currentOrder = makeOrganizerOrder({
        id: 'ord-live-sync',
        orderNumber: 'OUT-LIVE-2026',
        tickets: [
          {
            id: 'tkt-live-1',
            ticketCode: 'LIVE0001',
            tierName: 'General Admission',
            status: 'ISSUED',
            checkedInAt: null,
          },
          {
            id: 'tkt-live-2',
            ticketCode: 'LIVE0002',
            tierName: 'VIP Pass',
            status: 'ISSUED',
            checkedInAt: null,
          },
        ],
      });
      let currentAttendance = { ticketsSold: 2, ticketsCheckedIn: 0, ticketsUnscanned: 2 };

      const getOrdersSpy = vi.spyOn(api.organizer, 'getOrders').mockImplementation(async () =>
        makeOrganizerOrdersResponse([currentOrder], {
          attendanceSummary: { ...currentAttendance },
        })
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      root = createRoot(container as unknown as Element);

      const flushFake = async () => {
        for (let i = 0; i < 4; i++) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(5);
            await Promise.resolve();
          });
        }
      };

      await act(async () => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <AuthContext.Provider value={makeAuthCtx(organizerUser)}>
              <MemoryRouter initialEntries={['/orders']}>
                <Routes>
                  <Route path="/orders" element={<OrdersPage />} />
                </Routes>
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        );
      });
      await flushFake();

      expect(getOrdersSpy).toHaveBeenCalledTimes(1);
      expect(
        container.findAll(
          (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '0 of 2 checked in'
        )
      ).toHaveLength(1);
      const summaryEl = container.findAll(
        (el) => el.getAttribute('aria-label') === 'Paid attendance summary'
      )[0];
      expect(summaryEl.textContent).toContain('Tickets Sold2');
      expect(summaryEl.textContent).toContain('Tickets Checked In0');
      expect(summaryEl.textContent).toContain('Tickets Unscanned2');

      // 1. Door Scanner scans Ticket #1 externally (no clicks on /orders)
      currentOrder = makeOrganizerOrder({
        id: 'ord-live-sync',
        orderNumber: 'OUT-LIVE-2026',
        tickets: [
          {
            id: 'tkt-live-1',
            ticketCode: 'LIVE0001',
            tierName: 'General Admission',
            status: 'CHECKED_IN',
            checkedInAt: '2026-06-15T20:01:00.000Z',
          },
          {
            id: 'tkt-live-2',
            ticketCode: 'LIVE0002',
            tierName: 'VIP Pass',
            status: 'ISSUED',
            checkedInAt: null,
          },
        ],
      });
      currentAttendance = { ticketsSold: 2, ticketsCheckedIn: 1, ticketsUnscanned: 1 };

      await act(async () => {
        await vi.advanceTimersByTimeAsync(ORGANIZER_ORDERS_POLL_INTERVAL_MS);
      });
      await flushFake();

      // Automatically updates both table check-in indicator AND attendance totals
      expect(getOrdersSpy).toHaveBeenCalledTimes(2);
      expect(
        container.findAll(
          (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '1 of 2 checked in'
        )
      ).toHaveLength(1);
      expect(summaryEl.textContent).toContain('Tickets Sold2');
      expect(summaryEl.textContent).toContain('Tickets Checked In1');
      expect(summaryEl.textContent).toContain('Tickets Unscanned1');

      // 2. Hide tab -> polling must pause completely (zero requests across multiple intervals)
      await act(async () => {
        doc.visibilityState = 'hidden';
        doc.dispatchEvent(new MiniEvent('visibilitychange'));
      });
      await flushFake();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(ORGANIZER_ORDERS_POLL_INTERVAL_MS * 3);
      });
      await flushFake();
      expect(getOrdersSpy).toHaveBeenCalledTimes(2);

      // 3. Door Scanner scans Ticket #2 while tab is hidden; return to tab -> immediate single refresh
      currentOrder = makeOrganizerOrder({
        id: 'ord-live-sync',
        orderNumber: 'OUT-LIVE-2026',
        tickets: [
          {
            id: 'tkt-live-1',
            ticketCode: 'LIVE0001',
            tierName: 'General Admission',
            status: 'CHECKED_IN',
            checkedInAt: '2026-06-15T20:01:00.000Z',
          },
          {
            id: 'tkt-live-2',
            ticketCode: 'LIVE0002',
            tierName: 'VIP Pass',
            status: 'CHECKED_IN',
            checkedInAt: '2026-06-15T20:05:00.000Z',
          },
        ],
      });
      currentAttendance = { ticketsSold: 2, ticketsCheckedIn: 2, ticketsUnscanned: 0 };

      await act(async () => {
        doc.visibilityState = 'visible';
        doc.dispatchEvent(new MiniEvent('visibilitychange'));
      });
      await flushFake();

      // Exactly 1 prompt refresh on return (no duplicate burst)
      expect(getOrdersSpy).toHaveBeenCalledTimes(3);
      expect(
        container.findAll(
          (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '2 of 2 checked in'
        )
      ).toHaveLength(1);
      expect(summaryEl.textContent).toContain('Tickets Sold2');
      expect(summaryEl.textContent).toContain('Tickets Checked In2');
      expect(summaryEl.textContent).toContain('Tickets Unscanned0');

      // 4. Polling resumes at normal cadence while visible again
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ORGANIZER_ORDERS_POLL_INTERVAL_MS);
      });
      await flushFake();
      expect(getOrdersSpy).toHaveBeenCalledTimes(4);
      expect(getOrdersSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ backgroundPoll: true })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents overlapping slow background polls, resets countdown after manual Refresh, suppresses Refresh spinner during silent polls, and guards against rapid hide/show cycles', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(api.organizer, 'listEvents').mockResolvedValue({ events: [] });

      const sampleRes = makeOrganizerOrdersResponse([
        makeOrganizerOrder({ id: 'ord-poll-opt', orderNumber: 'OUT-OPT-1' }),
      ]);

      let pendingSlowResolve: ((val: OrganizerOrdersResponse) => void) | null = null;
      let callIndex = 0;

      const getOrdersSpy = vi.spyOn(api.organizer, 'getOrders').mockImplementation(() => {
        callIndex += 1;
        // Call 2 is the first 8-second background poll -> make it slow (deferred)
        if (callIndex === 2) {
          return new Promise<OrganizerOrdersResponse>((resolve) => {
            pendingSlowResolve = resolve;
          });
        }
        return Promise.resolve(sampleRes);
      });

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      root = createRoot(container as unknown as Element);

      const flushFake = async () => {
        for (let i = 0; i < 4; i++) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(5);
            await Promise.resolve();
          });
        }
      };

      await act(async () => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <AuthContext.Provider value={makeAuthCtx(organizerUser)}>
              <MemoryRouter initialEntries={['/orders']}>
                <Routes>
                  <Route path="/orders" element={<OrdersPage />} />
                </Routes>
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        );
      });
      await flushFake();

      // Call 1 (initial user mount): NOT a backgroundPoll
      expect(getOrdersSpy).toHaveBeenCalledTimes(1);
      expect(getOrdersSpy.mock.calls[0][0]?.backgroundPoll).toBeUndefined();

      const getRefreshBtn = () =>
        container.findAll(
          (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Refresh'
        )[0];

      // Trigger first 8s background poll (slow request stays in flight)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ORGANIZER_ORDERS_POLL_INTERVAL_MS);
      });
      expect(getOrdersSpy).toHaveBeenCalledTimes(2);
      expect(getOrdersSpy.mock.calls[1][0]?.backgroundPoll).toBe(true);

      // Silent background poll MUST NOT disable or flash animate-spin on the manual Refresh button
      const refreshBtnDuringPoll = getRefreshBtn();
      expect(refreshBtnDuringPoll.disabled).toBe(false);
      expect(
        refreshBtnDuringPoll.findAll((el) => el.className.includes('animate-spin'))
      ).toHaveLength(0);

      // Advance 3x poll interval while slow request is still in flight -> ZERO overlapping polls!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ORGANIZER_ORDERS_POLL_INTERVAL_MS * 3);
      });
      expect(getOrdersSpy).toHaveBeenCalledTimes(2);

      // Resolve slow poll
      await act(async () => {
        pendingSlowResolve!(sampleRes);
      });
      await flushFake();

      // Advance to 7,500 ms (500 ms before the 8s poll would fire), then click manual Refresh
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ORGANIZER_ORDERS_POLL_INTERVAL_MS - 500);
      });
      expect(getOrdersSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        getRefreshBtn().click();
      });
      await flushFake();

      // Manual Refresh runs WITHOUT backgroundPoll (touches user session)
      expect(getOrdersSpy).toHaveBeenCalledTimes(3);
      expect(getOrdersSpy.mock.calls[2][0]?.backgroundPoll).toBeUndefined();

      // Advance 2,000 ms (past the old 8s boundary) -> NO immediate duplicate poll fires!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(getOrdersSpy).toHaveBeenCalledTimes(3);

      // Rapid hide/show within cooldown (< ORGANIZER_ORDERS_VISIBILITY_COOLDOWN_MS) does NOT duplicate
      await act(async () => {
        doc.visibilityState = 'hidden';
        doc.dispatchEvent(new MiniEvent('visibilitychange'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.floor(ORGANIZER_ORDERS_VISIBILITY_COOLDOWN_MS / 2));
      });
      // Advance total elapsed since manual refresh < cooldown? Actually 2000ms already elapsed above,
      // so test right after next manual refresh!
      await act(async () => {
        doc.visibilityState = 'visible';
        doc.dispatchEvent(new MiniEvent('visibilitychange'));
      });
      await flushFake();
      expect(getOrdersSpy).toHaveBeenCalledTimes(4);

      // Now immediately hide & show within 500ms (< 2000ms cooldown) -> MUST NOT fire duplicate refresh
      await act(async () => {
        doc.visibilityState = 'hidden';
        doc.dispatchEvent(new MiniEvent('visibilitychange'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await act(async () => {
        doc.visibilityState = 'visible';
        doc.dispatchEvent(new MiniEvent('visibilitychange'));
      });
      await flushFake();
      expect(getOrdersSpy).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Platform Admin Orders (/admin/orders) fixes status filtering (Paid default + All/Pending/Expired/Cancelled/Refunded) without check-in dialog or attendance cards', async () => {
    vi.spyOn(api.admin, 'listOrganizers').mockResolvedValue({
      pagination: {
        page: 1,
        limit: 100,
        total: 0,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
      organizers: [],
    });
    vi.spyOn(api.admin, 'listEvents').mockResolvedValue({
      pagination: {
        page: 1,
        limit: 100,
        total: 0,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
      filter: { dateBasis: 'createdAt', startDate: null, endDate: null },
      events: [],
    });

    const listOrdersSpy = vi.spyOn(api.admin, 'listOrders').mockResolvedValue({
      filter: { status: 'PAID', startDate: null, endDate: null },
      orders: [makeAdminOrder({ id: 'adm-1', orderNumber: 'OUT-ADM-1' })],
      pagination: {
        page: 1,
        limit: 20,
        total: 1,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    } as AdminOrdersListData);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/admin/orders']}>
            <Routes>
              <Route path="/admin/orders" element={<AdminOrdersPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });
    await flush();

    // Paid default on Platform Admin Orders
    expect(listOrdersSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'PAID', page: 1, limit: 20 })
    );

    // Must NOT include attendance summary cards or check-in column on Platform Admin Orders
    expect(container.textContent).not.toContain('Tickets Unscanned');
    const headers = container.findAll((el) => el.tagName === 'TH').map((el) => el.textContent.trim());
    expect(headers).not.toContain('Check-in');

    // Single working 7-option status filter
    const statusSelect = container.findAll(
      (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Filter by order status'
    )[0];
    expect(statusSelect.value).toBe('PAID');
    expect(statusSelect.options.map((o) => o.textContent)).toEqual([
      'All',
      'Paid',
      'Free',
      'Pending',
      'Expired',
      'Cancelled',
      'Refunded',
    ]);

    // Switching to All passes status='ALL'
    await act(async () => {
      statusSelect.value = 'ALL';
      statusSelect.dispatchEvent(new MiniEvent('change'));
    });
    await flush();
    expect(listOrdersSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'ALL', page: 1, limit: 20 })
    );
  });

  it('Organizer Orders attendance selector sorts events A-Z, defaults to most recently created event, updates only attendance cards without re-fetching orders, and reflects scanner polling & manual check-in updates', async () => {
    vi.useFakeTimers();
    const flushFake = async () => {
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
          await Promise.resolve();
        });
      }
    };

    try {
      vi.spyOn(api.organizer, 'listEvents').mockResolvedValue({
        events: [
          {
            id: 'evt-zebra',
            organizerId: organizerUser.id,
            isOwner: true,
            title: 'Zebra Rooftop Sunset Music & Arts Festival 2026',
            slug: 'zebra-festival',
            createdAt: '2026-06-18T12:00:00.000Z', // Most recently created!
            startAt: '2026-07-01T18:00:00.000Z',
            endAt: '2026-07-01T23:00:00.000Z',
            status: 'PUBLISHED',
            totalCapacity: 100,
            ticketsSold: 12,
            revenueInCents: 60000,
            revenueFormatted: '$600.00',
          } as any,
          {
            id: 'evt-alpha',
            organizerId: organizerUser.id,
            isOwner: true,
            title: 'Alpha Gala',
            slug: 'alpha-gala',
            createdAt: '2026-05-01T09:00:00.000Z',
            startAt: '2026-07-10T18:00:00.000Z',
            endAt: '2026-07-10T23:00:00.000Z',
            status: 'PUBLISHED',
            totalCapacity: 200,
            ticketsSold: 43,
            revenueInCents: 215000,
            revenueFormatted: '$2,150.00',
          } as any,
          {
            id: 'evt-midnight',
            organizerId: organizerUser.id,
            isOwner: true,
            title: 'Midnight Jazz',
            slug: 'midnight-jazz',
            createdAt: '2026-06-05T15:00:00.000Z',
            startAt: '2026-07-05T20:00:00.000Z',
            endAt: '2026-07-06T01:00:00.000Z',
            status: 'PUBLISHED',
            totalCapacity: 80,
            ticketsSold: 9,
            revenueInCents: 45000,
            revenueFormatted: '$450.00',
          } as any,
        ],
      });

      let alphaCheckedIn = 6;
      const allOrders = [
        makeOrganizerOrder({
          id: 'ord-z1',
          orderNumber: 'OUT-ZEBRA-1',
          eventId: 'evt-zebra',
          event: {
            id: 'evt-zebra',
            organizerId: organizerUser.id,
            title: 'Zebra Festival',
            slug: 'zebra-festival',
            startAt: '2026-07-01T18:00:00.000Z',
            endAt: '2026-07-01T23:00:00.000Z',
            venueName: 'Main',
            city: 'Nairobi',
            country: 'Kenya',
          },
        }),
        makeOrganizerOrder({
          id: 'ord-a1',
          orderNumber: 'OUT-ALPHA-1',
          eventId: 'evt-alpha',
          event: {
            id: 'evt-alpha',
            organizerId: organizerUser.id,
            title: 'Alpha Gala',
            slug: 'alpha-gala',
            startAt: '2026-07-10T18:00:00.000Z',
            endAt: '2026-07-10T23:00:00.000Z',
            venueName: 'Hall',
            city: 'Nairobi',
            country: 'Kenya',
          },
        }),
      ];

      const getOrdersSpy = vi.spyOn(api.organizer, 'getOrders').mockResolvedValue(
        makeOrganizerOrdersResponse(allOrders, {
          attendanceSummary: {
            ticketsSold: 64,
            ticketsCheckedIn: 10,
            ticketsUnscanned: 54,
          },
        })
      );

      const getAttendanceSpy = vi
        .spyOn(api.organizer, 'getOrderAttendance')
        .mockImplementation(async (params) => {
          const targetId = params?.eventId;
          if (!targetId) {
            return {
              eventId: null,
              attendanceSummary: {
                ticketsSold: 64,
                ticketsCheckedIn: 4 + alphaCheckedIn,
                ticketsUnscanned: 64 - (4 + alphaCheckedIn),
              },
            };
          }
          if (targetId === 'evt-alpha') {
            return {
              eventId: 'evt-alpha',
              attendanceSummary: {
                ticketsSold: 43,
                ticketsCheckedIn: alphaCheckedIn,
                ticketsUnscanned: 43 - alphaCheckedIn,
              },
            };
          }
          return {
            eventId: 'evt-zebra',
            attendanceSummary: {
              ticketsSold: 12,
              ticketsCheckedIn: 4,
              ticketsUnscanned: 8,
            },
          };
        });

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <AuthContext.Provider value={makeAuthCtx(organizerUser)}>
              <MemoryRouter initialEntries={['/orders']}>
                <Routes>
                  <Route path="/orders" element={<OrdersPage />} />
                </Routes>
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        );
      });
      await flushFake();

      const attendanceSelect = container.findAll(
        (el) =>
          el.tagName === 'SELECT' &&
          el.getAttribute('aria-label') === 'Select event for attendance summary'
      )[0];
      expect(attendanceSelect).toBeDefined();

      // Widened responsive sizing for longer event titles without overflow
      expect(attendanceSelect.className).toContain('w-full');
      expect(attendanceSelect.parentNode?.className).toContain('sm:min-w-[320px]');
      expect(attendanceSelect.parentNode?.className).toContain('sm:max-w-[520px]');

      // 1. "All Events" is first, followed by individual events sorted alphabetically A–Z
      expect(attendanceSelect.options.map((o) => o.textContent)).toEqual([
        'All Events',
        'Alpha Gala',
        'Midnight Jazz',
        'Zebra Rooftop Sunset Music & Arts Festival 2026',
      ]);

      // 2. Most recently created event (Zebra) is automatically selected by default — NOT "All Events"
      expect(attendanceSelect.value).toBe('evt-zebra');
      expect(getOrdersSpy).toHaveBeenCalledTimes(1);
      expect(getAttendanceSpy).toHaveBeenLastCalledWith({ eventId: 'evt-zebra' });

      // Attendance cards show Zebra figures (12 = 4 + 8), while BOTH events' orders remain in table
      expect(container.textContent).toContain('OUT-ZEBRA-1');
      expect(container.textContent).toContain('OUT-ALPHA-1');
      const summarySection = container.findAll(
        (el) => el.getAttribute('aria-label') === 'Paid attendance summary'
      )[0];
      expect(summarySection.textContent).toContain('12');
      expect(summarySection.textContent).toContain('4');
      expect(summarySection.textContent).toContain('8');

      // 3. Select "All Events" -> shows combined totals across all organizer events (64 = 10 + 54) without re-fetching orders
      await act(async () => {
        attendanceSelect.value = 'ALL';
        attendanceSelect.dispatchEvent(new MiniEvent('change'));
      });
      await flushFake();

      expect(getOrdersSpy).toHaveBeenCalledTimes(1);
      expect(getAttendanceSpy).toHaveBeenLastCalledWith({});
      expect(summarySection.textContent).toContain('64');
      expect(summarySection.textContent).toContain('10');
      expect(summarySection.textContent).toContain('54');
      expect(summarySection.textContent).toContain('Paid active tickets across all your events');

      // 4. Switch attendance selector to Alpha Gala -> shows ONLY Alpha Gala totals (43 = 6 + 37), does NOT filter orders list
      await act(async () => {
        attendanceSelect.value = 'evt-alpha';
        attendanceSelect.dispatchEvent(new MiniEvent('change'));
      });
      await flushFake();

      expect(getOrdersSpy).toHaveBeenCalledTimes(1);
      expect(getAttendanceSpy).toHaveBeenLastCalledWith({ eventId: 'evt-alpha' });
      expect(summarySection.textContent).toContain('43');
      expect(summarySection.textContent).toContain('6');
      expect(summarySection.textContent).toContain('37');
      expect(container.textContent).toContain('OUT-ZEBRA-1');
      expect(container.textContent).toContain('OUT-ALPHA-1');

      // 5. Door Scanner checks in another Alpha Gala ticket -> 8-second poll refreshes BOTH orders & attendance with poll=1 (43 = 7 + 36)
      alphaCheckedIn = 7;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ORGANIZER_ORDERS_POLL_INTERVAL_MS);
      });
      await flushFake();

      expect(getAttendanceSpy).toHaveBeenLastCalledWith({
        eventId: 'evt-alpha',
        backgroundPoll: true,
      });
      expect(summarySection.textContent).toContain('43');
      expect(summarySection.textContent).toContain('7');
      expect(summarySection.textContent).toContain('36');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Organizer Orders attendance selector handles an empty event list gracefully', async () => {
    vi.spyOn(api.organizer, 'listEvents').mockResolvedValue({ events: [] });
    vi.spyOn(api.organizer, 'getOrders').mockResolvedValue(
      makeOrganizerOrdersResponse([], {
        attendanceSummary: { ticketsSold: 0, ticketsCheckedIn: 0, ticketsUnscanned: 0 },
      })
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthCtx(organizerUser)}>
            <MemoryRouter initialEntries={['/orders']}>
              <Routes>
                <Route path="/orders" element={<OrdersPage />} />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await flush();

    const attendanceSelect = container.findAll(
      (el) =>
        el.tagName === 'SELECT' &&
        el.getAttribute('aria-label') === 'Select event for attendance summary'
    )[0];
    expect(attendanceSelect).toBeDefined();
    expect(attendanceSelect.disabled).toBe(true);
    expect(attendanceSelect.options.map((o) => o.textContent)).toEqual(['No events available']);
  });
});
