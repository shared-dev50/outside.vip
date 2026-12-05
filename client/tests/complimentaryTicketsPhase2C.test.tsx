import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AuthContext } from '../src/context/AuthContext';
import { OrganizerDashboardPage } from '../src/pages/OrganizerDashboardPage';
import { OrdersPage } from '../src/pages/OrdersPage';
import { computeTierRemainingCapacity } from '../src/components/organizer/IssueComplimentaryTicketModal';
import { api } from '../src/lib/api';
import {
  OrderRefundSummary,
  OrganizerDashboardStats,
  OrganizerEventItem,
  OrganizerOrderItem,
  OrganizerOrderTicketsResponse,
  RefundQuotePreview,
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
  stopImmediatePropagation() {
    this.propagationStopped = true;
  }
}

class MiniNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: MiniDocument | null = null;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  private listeners = new Map<string, Array<(e: any) => void>>();

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] ?? null : null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (val && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(val));
    }
  }
  appendChild(child: MiniNode): MiniNode {
    if (child.nodeType === 11) {
      const items = [...child.childNodes];
      for (const item of items) this.appendChild(item);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newNode: MiniNode, refNode: MiniNode | null): MiniNode {
    if (!refNode) return this.appendChild(newNode);
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(newNode);
    newNode.parentNode = this;
    this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }
  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(evt: MiniEvent): boolean {
    evt.target = evt.target ?? this;
    let current: MiniNode | null = this;
    while (current && !evt.propagationStopped) {
      evt.currentTarget = current;
      const list = [...(current.listeners.get(evt.type) ?? [])];
      for (const fn of list) {
        fn.call(current, evt);
      }
      if (!evt.bubbles) break;
      current = current.parentNode;
    }
    return !evt.defaultPrevented;
  }
}

class MiniTextNode extends MiniNode {
  data: string;
  constructor(data: string, doc: MiniDocument) {
    super(3, '#text', doc);
    this.data = data;
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(val: string) {
    this.data = String(val ?? '');
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(val: string) {
    this.data = String(val ?? '');
  }
}

class MiniCommentNode extends MiniNode {
  data: string;
  constructor(data: string, doc: MiniDocument) {
    super(8, '#comment', doc);
    this.data = data;
  }
  get textContent(): string {
    return '';
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  checked = false;
  disabled = false;
  selected = false;
  type = '';
  classList = {
    add: () => { },
    remove: () => { },
    contains: () => false,
  };

  get options(): MiniElement[] {
    return this.findAll((el) => el.tagName === 'OPTION');
  }

  constructor(tag: string, doc: MiniDocument) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(val: string) {
    this.attributes.set('class', val);
  }
  get id(): string {
    return this.attributes.get('id') ?? '';
  }
  set id(val: string) {
    this.attributes.set('id', val);
  }
  get innerHTML(): string {
    return this.textContent;
  }
  set innerHTML(val: string) {
    this.textContent = val;
  }
  setAttribute(name: string, value: string) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'disabled') this.disabled = true;
    if (name === 'type') this.type = str;
    if (name === 'value') this.value = str;
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  focus() { }
  blur() { }
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  }
  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      if (node instanceof MiniElement && predicate(node)) out.push(node);
      for (const child of node.childNodes) walk(child);
    };
    walk(this);
    return out;
  }
}

class MiniDocument extends MiniNode {
  body: MiniElement;
  documentElement: MiniElement;
  defaultView: any = null;
  activeElement: any = null;
  visibilityState = 'visible';
  constructor() {
    super(9, '#document', null);
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) {
    return new MiniElement(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string) {
    return new MiniTextNode(String(text), this);
  }
  createComment(text: string) {
    return new MiniCommentNode(String(text), this);
  }
  createDocumentFragment() {
    return new MiniNode(11, '#document-fragment', this);
  }
  querySelectorAll() {
    return [];
  }
  querySelector() {
    return null;
  }
}

function setupMiniDom() {
  const doc = new MiniDocument();
  const win: any = {
    document: doc,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLTextAreaElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLIFrameElement: class { },
    ShadowRoot: class { },
    SVGElement: MiniElement,
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    CustomEvent: MiniEvent,
    location: { origin: 'https://outside.vip', href: 'https://outside.vip/', pathname: '/orders', search: '', hash: '' },
    history: { state: {}, replaceState: vi.fn(), pushState: vi.fn() },
    navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    open: vi.fn(),
  };
  doc.defaultView = win;

  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).Node = MiniNode;
  (globalThis as any).Element = MiniElement;
  (globalThis as any).HTMLElement = MiniElement;
  (globalThis as any).HTMLInputElement = MiniElement;
  (globalThis as any).HTMLTextAreaElement = MiniElement;
  (globalThis as any).HTMLSelectElement = MiniElement;
  (globalThis as any).Event = MiniEvent;
  (globalThis as any).MouseEvent = MiniEvent;

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { container };
}

async function flushMicrotasks(ticks = 8) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function triggerReactChange(el: MiniElement, nextVal: string | boolean) {
  const reactPropsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  if (!reactPropsKey) throw new Error(`Missing React props on ${el.tagName}`);
  const props = (el as any)[reactPropsKey];
  if (typeof nextVal === 'boolean') {
    el.checked = nextVal;
    props.onChange?.({ target: { checked: nextVal } });
  } else {
    el.value = nextVal;
    props.onChange?.({ target: { value: nextVal } });
  }
}

describe('Phase 2C — Organizer Complimentary Tickets UI, Orders, Recovery & Cancellation', () => {
  let container: MiniElement;
  let root: Root | null = null;
  let queryClient: QueryClient;

  const ownerUser: User = {
    id: 'org-owner-1',
    email: 'owner@outside.vip',
    name: 'Event Owner',
    role: 'ORGANIZER',
    status: 'ACTIVE',
    emailVerified: true,
  };

  const baseEvent: OrganizerEventItem = {
    id: 'evt-sun-1',
    title: 'Sunset Rooftop Concert',
    slug: 'sunset-rooftop-concert',
    description: 'Music event',
    category: 'MUSIC',
    startAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    endAt: new Date(Date.now() + 7 * 86_400_000 + 14_400_000).toISOString(),
    venueName: 'Skyline',
    venueAddress: '100 Main St',
    city: 'Austin',
    country: 'US',
    coverImageUrl: 'https://example.com/cover.jpg',
    status: 'PUBLISHED',
    organizerId: 'org-owner-1',
    organizer: {
      id: 'org-owner-1',
      name: 'Org Owner',
    },
    timezone: 'America/Chicago',
    isFeatured: false,
    isOwner: true,
    totalCapacity: 100,
    ticketsSold: 25,
    revenueInCents: 125000,
    revenueFormatted: '$1,250.00',
    ticketTiers: [
      {
        id: 'tier-active',
        eventId: 'evt-sun-1',
        name: 'General Admission',
        priceInCents: 2500,
        currency: 'USD',
        totalCapacity: 50,
        soldQuantity: 40,
        reservedQuantity: 5, // 5 remaining
        minPerOrder: 1,
        maxPerOrder: 10,
        status: 'ACTIVE',
      },
      {
        id: 'tier-hidden',
        eventId: 'evt-sun-1',
        name: 'Hidden VIP Comp',
        priceInCents: 10000,
        currency: 'USD',
        totalCapacity: 20,
        soldQuantity: 2,
        reservedQuantity: 0, // 18 remaining
        minPerOrder: 1,
        maxPerOrder: 10,
        status: 'HIDDEN',
        isHidden: true,
      },
      {
        id: 'tier-paused',
        eventId: 'evt-sun-1',
        name: 'Paused Partner Tier',
        priceInCents: 5000,
        currency: 'USD',
        totalCapacity: 10,
        soldQuantity: 8,
        reservedQuantity: 3, // Negative raw clamped to 0!
        minPerOrder: 1,
        maxPerOrder: 10,
        status: 'PAUSED',
        salesDisabled: true,
      },
      {
        id: 'tier-cancelled',
        eventId: 'evt-sun-1',
        name: 'Cancelled Legacy Tier',
        priceInCents: 3000,
        currency: 'USD',
        totalCapacity: 20,
        soldQuantity: 0,
        reservedQuantity: 0,
        minPerOrder: 1,
        maxPerOrder: 10,
        status: 'CANCELLED' as any,
      },
    ],
  };

  const sampleStats: OrganizerDashboardStats = {
    totalEvents: 1,
    publishedEvents: 1,
    draftEvents: 0,
    ticketsSold: 25,
    grossRevenueInCents: 125000,
    grossRevenueFormatted: '$1,250.00',
    currency: 'USD',
  };

  const compOrder: OrganizerOrderItem = {
    id: 'ord-comp-1',
    orderNumber: 'OUT-2026-COMP1',
    status: 'COMPLETED',
    paymentStatus: 'COMPLIMENTARY',
    isComplimentary: true,
    issuedByUserId: 'org-owner-1',
    complimentaryNote: 'Sponsor',
    customerName: 'Jordan Sponsor',
    customerEmail: 'jordan@sponsor.io',
    totalInCents: 0,
    ticketSubtotalInCents: 0,
    refundedAmountInCents: 0,
    pendingRefundAmountInCents: 0,
    canManageRefunds: true,
    currency: 'USD',
    platformFeeInCents: 0,
    organizerNetInCents: 0,
    paymentProvider: 'FREE',
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    eventId: 'evt-sun-1',
    event: {
      id: 'evt-sun-1',
      organizerId: 'org-owner-1',
      title: 'Sunset Rooftop Concert',
      slug: 'sunset-rooftop-concert',
      startAt: '2026-12-20T20:00:00Z',
      endAt: '2026-12-20T23:59:00Z',
      venueName: 'Skyline',
      city: 'Austin',
      country: 'US',
    },
    items: [
      {
        id: 'item-comp-1',
        ticketTierId: 'tier-active',
        tierName: 'General Admission',
        quantity: 2,
        unitPriceInCents: 0,
        subtotalInCents: 0,
      },
    ],
    ticketQuantity: 2,
    ticketsCount: 2,
  };

  const publicFreeOrder: OrganizerOrderItem = {
    ...compOrder,
    id: 'ord-free-1',
    orderNumber: 'OUT-2026-FREE1',
    paymentStatus: 'FREE',
    isComplimentary: false,
    issuedByUserId: null,
    complimentaryNote: null,
    customerName: 'Maya PublicFree',
    customerEmail: 'maya@example.com',
  };

  const paidOrder: OrganizerOrderItem = {
    ...compOrder,
    id: 'ord-paid-1',
    orderNumber: 'OUT-2026-PAID1',
    paymentStatus: 'PAID',
    isComplimentary: false,
    issuedByUserId: null,
    complimentaryNote: null,
    customerName: 'Sam PaidBuyer',
    customerEmail: 'sam@example.com',
    totalInCents: 5800,
    ticketSubtotalInCents: 5000,
    platformFeeInCents: 500,
    organizerNetInCents: 4500,
    paymentProvider: 'STRIPE',
    items: [
      {
        id: 'item-paid-1',
        ticketTierId: 'tier-active',
        tierName: 'General Admission',
        quantity: 2,
        unitPriceInCents: 2500,
        subtotalInCents: 5000,
      },
    ],
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    const dom = setupMiniDom();
    container = dom.container;
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    queryClient.clear();
  });

  function makeAuthCtx(user: User | null) {
    return {
      user,
      isAuthenticated: Boolean(user),
      isLoading: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      updateUser: vi.fn(),
      refreshUser: vi.fn(),
      clearSessionState: vi.fn(),
      sessionNotice: null,
      clearSessionNotice: vi.fn(),
    } as any;
  }

  it('1. OrganizerDashboardPage shows Issue Complimentary Ticket only for authorized users & eligible events, and IssueComplimentaryTicketModal validates capacity, tiers, idempotency retries, and success invalidation', async () => {
    expect(
      computeTierRemainingCapacity({ totalCapacity: 10, soldQuantity: 8, reservedQuantity: 3 })
    ).toBe(0);

    const unauthorizedAdminEvent: OrganizerEventItem = {
      ...baseEvent,
      id: 'evt-no-tickets',
      organizerId: 'someone-else',
      isOwner: false,
      permissions: {
        canEditDetails: true,
        canManageTickets: false,
        canViewOrders: true,
        canManageTeam: false,
        canManagePromotions: false,
        canViewAnalytics: false,
        canManageRefunds: false,
        canManagePayouts: false,
        canCancelEvent: false,
        canDeleteEvent: false,
      },
    };

    const draftOwnedEvent: OrganizerEventItem = {
      ...baseEvent,
      id: 'evt-draft',
      status: 'DRAFT',
    };

    const nonTicketUser: User = { ...ownerUser, id: 'team-admin-notickets', role: 'ATTENDEE' };
    vi.spyOn(api.organizer, 'getEvent').mockResolvedValue({ event: baseEvent as any });

    // Unauthorized team admin & draft events do NOT see Issue Complimentary Ticket button
    await act(async () => {
      root = createRoot(container as any);
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthCtx(nonTicketUser)}>
            <MemoryRouter>
              <OrganizerDashboardPage
                initialUser={nonTicketUser}
                initialEvents={[unauthorizedAdminEvent, draftOwnedEvent]}
                initialStats={sampleStats}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await flushMicrotasks();
    expect(
      container
        .findAll((el) => el.tagName === 'BUTTON')
        .some((b) => b.getAttribute('aria-label') === 'Issue Complimentary Ticket')
    ).toBe(false);

    // Owner on PUBLISHED event sees the button and can open modal
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthCtx(ownerUser)}>
            <MemoryRouter>
              <OrganizerDashboardPage
                initialUser={ownerUser}
                initialEvents={[baseEvent]}
                initialStats={sampleStats}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await flushMicrotasks();

    const issueOpenBtn = container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.getAttribute('aria-label') === 'Issue Complimentary Ticket');
    expect(issueOpenBtn).toBeDefined();

    await act(async () => {
      issueOpenBtn!.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();

    const modal = container.findAll((el) => el.getAttribute('role') === 'dialog')[0];
    expect(modal).toBeDefined();
    expect(modal.textContent).toContain('Issue Complimentary Ticket');
    expect(modal.textContent).toContain('Sunset Rooftop Concert');
    expect(modal.textContent).toContain('recipient pays $0.00');

    // Eligible tiers include ACTIVE, HIDDEN, PAUSED (with clamped 0 left), and exclude CANCELLED
    const tierSelect = modal.findAll((el) => el.id === 'comp-ticket-tier')[0];
    const optionTexts = tierSelect.options.map((o) => o.textContent);
    expect(optionTexts.some((t) => t.includes('General Admission') && t.includes('5 left'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Hidden VIP Comp') && t.includes('18 left'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Paused Partner Tier') && t.includes('0 left'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Cancelled Legacy Tier'))).toBe(false);

    // Selecting "Other" custom reason & filling recipient + quantity
    const nameInput = modal.findAll((el) => el.id === 'comp-recipient-name')[0];
    const emailInput = modal.findAll((el) => el.id === 'comp-recipient-email')[0];
    const reasonSelect = modal.findAll((el) => el.id === 'comp-reason-preset')[0];
    const qtyInput = modal.findAll((el) => el.id === 'comp-quantity')[0];

    await act(async () => {
      triggerReactChange(tierSelect, 'tier-hidden');
      triggerReactChange(nameInput, 'Alex Guest');
      triggerReactChange(emailInput, 'ALEX@OUTSIDE.VIP');
      triggerReactChange(reasonSelect, 'Other');
      triggerReactChange(qtyInput, '2');
    });
    await flushMicrotasks();

    const customReasonInput = modal.findAll((el) => el.id === 'comp-custom-reason')[0];
    expect(customReasonInput).toBeDefined();
    await act(async () => {
      triggerReactChange(customReasonInput, 'Festival Photographer');
    });
    await flushMicrotasks();

    expect(modal.textContent).toContain('Amount charged: $0.00');

    // First attempt fails with network/uncertain error -> retry MUST reuse exact same idempotencyKey!
    const issueSpy = vi
      .spyOn(api.organizer, 'issueComplimentaryTickets')
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce({
        replayed: false,
        order: {
          id: 'ord-new-comp',
          orderNumber: 'OUT-2026-NEWCOMP',
          eventId: 'evt-sun-1',
          status: 'COMPLETED',
          paymentProvider: 'FREE',
          isComplimentary: true,
          issuedByUserId: ownerUser.id,
          complimentaryNote: 'Festival Photographer',
          recipientName: 'Alex Guest',
          recipientEmail: 'alex@outside.vip',
          totalInCents: 0,
          platformFeeInCents: 0,
          organizerNetInCents: 0,
          currency: 'USD',
          quantity: 2,
          ticketTierId: 'tier-hidden',
          ticketTierName: 'Hidden VIP Comp',
          createdAt: '2026-12-03T12:00:00Z',
        },
        tickets: [
          {
            id: 't1',
            ticketCode: 'T1ABCDEF',
            ticketTierId: 'tier-hidden',
            status: 'ISSUED',
            attendeeName: 'Alex Guest',
            attendeeEmail: 'alex@outside.vip',
            ticketToken: 'tkt_sec_1',
          },
          {
            id: 't2',
            ticketCode: 'T2ABCDEF',
            ticketTierId: 'tier-hidden',
            status: 'ISSUED',
            attendeeName: 'Alex Guest',
            attendeeEmail: 'alex@outside.vip',
            ticketToken: 'tkt_sec_2',
          },
        ],
        enqueuedEmail: true,
      });

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const form = modal.findAll((el) => el.tagName === 'FORM')[0];
    const formPropsKey = Object.keys(form).find((k) => k.startsWith('__reactProps$'))!;

    await act(async () => {
      (form as any)[formPropsKey].onSubmit({ preventDefault: () => { } });
    });
    await flushMicrotasks();

    expect(issueSpy).toHaveBeenCalledTimes(1);
    const firstCallPayload = issueSpy.mock.calls[0][1];
    expect(firstCallPayload).toMatchObject({
      ticketTierId: 'tier-hidden',
      recipientName: 'Alex Guest',
      recipientEmail: 'alex@outside.vip',
      complimentaryNote: 'Festival Photographer',
      quantity: 2,
    });
    expect(firstCallPayload.idempotencyKey).toMatch(/^comp-ui-evt-sun-1-/);
    expect(modal.textContent).toContain('Network timeout');
    expect(modal.textContent).not.toContain('Issued 2 complimentary');

    // Retry uncertain request -> reuses identical idempotencyKey and succeeds!
    await act(async () => {
      (form as any)[formPropsKey].onSubmit({ preventDefault: () => { } });
    });
    await flushMicrotasks();

    expect(issueSpy).toHaveBeenCalledTimes(2);
    expect(issueSpy.mock.calls[1][1].idempotencyKey).toBe(firstCallPayload.idempotencyKey);
    expect(modal.textContent).toContain('Issued 2 complimentary tickets');
    expect(modal.textContent).toContain('#OUT-2026-NEWCOMP');
    expect(modal.textContent).toContain('alex@outside.vip');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['organizer-orders'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['organizer-events'] });
  });

  it('2. OrdersPage supports All / Paid / Free / Complimentary filters and displays distinct badges and $0.00 totals without PII leakage', async () => {
    vi.spyOn(api.organizer, 'listEvents').mockResolvedValue({ events: [baseEvent] });
    const getOrdersSpy = vi
      .spyOn(api.organizer, 'getOrders')
      .mockResolvedValueOnce({
        orders: [compOrder, publicFreeOrder, paidOrder],
        pagination: {
          page: 1,
          limit: 12,
          total: 3,
          totalPages: 1,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      })
      .mockResolvedValue({
        orders: [compOrder],
        pagination: {
          page: 1,
          limit: 12,
          total: 1,
          totalPages: 1,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      });

    await act(async () => {
      root = createRoot(container as any);
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthCtx(ownerUser)}>
            <MemoryRouter>
              <OrdersPage />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await flushMicrotasks();

    const tbody = container.findAll((el) => el.tagName === 'TBODY')[0];
    expect(tbody.textContent).toContain('Complimentary');
    expect(tbody.textContent).toContain('Free');
    expect(tbody.textContent).toContain('Paid');
    expect(tbody.textContent).toContain('$0.00');
    expect(tbody.textContent).toContain('Sponsor');
    // Organizer privacy convention: recipient PII stays inside OrderDetailsModal
    expect(tbody.textContent).not.toContain('Jordan Sponsor');
    expect(tbody.textContent).not.toContain('jordan@sponsor.io');

    // Click Complimentary category filter button -> queries backend category=COMPLIMENTARY & resets page
    const filterGroup = container.findAll(
      (el) => el.getAttribute('aria-label') === 'Filter orders by type'
    )[0];
    const compFilterBtn = filterGroup
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Complimentary')!;
    const freeFilterBtn = filterGroup
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Free')!;
    const paidFilterBtn = filterGroup
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Paid')!;

    await act(async () => {
      compFilterBtn.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();
    expect(getOrdersSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: 'COMPLIMENTARY', page: 1 })
    );

    await act(async () => {
      freeFilterBtn.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();
    expect(getOrdersSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: 'FREE', page: 1 })
    );

    await act(async () => {
      paidFilterBtn.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();
    expect(getOrdersSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: 'PAID', page: 1 })
    );
  });

  it('3. OrderDetailsModal & cancellation modal render complimentary metadata, PDF/resend actions, and Cancel Complimentary Ticket(s) flow without monetary refund wording', async () => {
    vi.spyOn(api.organizer, 'listEvents').mockResolvedValue({ events: [baseEvent] });
    vi.spyOn(api.organizer, 'getOrders').mockResolvedValue({
      orders: [compOrder],
      pagination: {
        page: 1,
        limit: 12,
        total: 1,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    });

    const compRecovery: OrganizerOrderTicketsResponse = {
      order: {
        id: compOrder.id,
        orderNumber: compOrder.orderNumber,
        status: 'COMPLETED',
        isComplimentary: true,
        issuedByUserId: ownerUser.id,
        complimentaryNote: 'Sponsor',
        customerName: compOrder.customerName,
        customerEmail: compOrder.customerEmail,
        currency: 'USD',
        eventId: compOrder.eventId,
        eventTitle: compOrder.event.title,
        eventStatus: 'PUBLISHED',
      },
      canManageRecovery: true,
      eligibleTicketsCount: 2,
      tickets: [
        {
          id: 't-comp-1',
          ticketCode: 'COMP0001',
          ticketTierId: 'tier-active',
          tierName: 'General Admission',
          status: 'ISSUED',
          attendeeName: 'Jordan Sponsor',
          attendeeEmail: 'jordan@sponsor.io',
          checkedInAt: null,
          refundedAt: null,
          cancelledAt: null,
          admissionEligible: true,
          resendEligible: true,
          resendIneligibleReason: null,
          qrToken: 'tkt_sec_comp_1',
        },
        {
          id: 't-comp-2',
          ticketCode: 'COMP0002',
          ticketTierId: 'tier-active',
          tierName: 'General Admission',
          status: 'CHECKED_IN',
          attendeeName: 'Jordan Sponsor',
          attendeeEmail: 'jordan@sponsor.io',
          checkedInAt: '2026-12-02T19:00:00Z',
          refundedAt: null,
          cancelledAt: null,
          admissionEligible: true,
          resendEligible: true,
          resendIneligibleReason: null,
          qrToken: 'tkt_sec_comp_2',
        },
      ],
    };

    const compSummary: OrderRefundSummary = {
      order: {
        id: compOrder.id,
        orderNumber: compOrder.orderNumber,
        status: 'COMPLETED',
        currency: 'USD',
        totalInCents: 0,
        refundedAmountInCents: 0,
        pendingRefundAmountInCents: 0,
        remainingRefundableInCents: 0,
        platformFeeInCents: 0,
        organizerNetInCents: 0,
        paymentProvider: 'FREE',
        isFreeOrder: true,
        isComplimentary: true,
        issuedByUserId: ownerUser.id,
        complimentaryNote: 'Sponsor',
        customerName: compOrder.customerName,
        customerEmail: compOrder.customerEmail,
        eventId: compOrder.eventId,
        eventTitle: compOrder.event.title,
      },
      capabilities: {
        initiatorRole: 'ORGANIZER',
        canOverrideCheckedIn: false,
        canShiftFeeToPlatform: false,
      },
      tickets: [
        {
          id: 't-comp-1',
          ticketCode: 'COMP0001',
          ticketTierId: 'tier-active',
          tierName: 'General Admission',
          status: 'ISSUED',
          attendeeName: 'Jordan Sponsor',
          attendeeEmail: 'jordan@sponsor.io',
          checkedInAt: null,
          refundedAt: null,
          cancelledAt: null,
          cancellationReason: null,
          allocatedGrossInCents: 0,
          allocatedPlatformFeeInCents: 0,
          allocatedServiceFeeInCents: 0,
          allocatedProcessingFeeInCents: 0,
          allocatedBuyerTotalInCents: 0,
          activeRefundLock: false,
          refundEligibleForOrganizer: true,
          refundEligibleForAdmin: true,
        },
        {
          id: 't-comp-2',
          ticketCode: 'COMP0002',
          ticketTierId: 'tier-active',
          tierName: 'General Admission',
          status: 'CHECKED_IN',
          attendeeName: 'Jordan Sponsor',
          attendeeEmail: 'jordan@sponsor.io',
          checkedInAt: '2026-12-02T19:00:00Z',
          refundedAt: null,
          cancelledAt: null,
          cancellationReason: null,
          allocatedGrossInCents: 0,
          allocatedPlatformFeeInCents: 0,
          allocatedServiceFeeInCents: 0,
          allocatedProcessingFeeInCents: 0,
          allocatedBuyerTotalInCents: 0,
          activeRefundLock: false,
          refundEligibleForOrganizer: false,
          refundEligibleForAdmin: true,
        },
      ],
      refunds: [],
    };

    vi.spyOn(api.organizer, 'getOrderTickets').mockResolvedValue(compRecovery);
    vi.spyOn(api.organizer, 'getOrderRefunds').mockResolvedValue(compSummary);
    vi.spyOn(api.organizer, 'previewOrderRefund').mockResolvedValue({
      orderId: compOrder.id,
      orderNumber: compOrder.orderNumber,
      currency: 'USD',
      isFreeCancellation: true,
      initiatorRole: 'ORGANIZER',
      checkedInOverrideApplied: false,
      buyerRefundAmountInCents: 0,
      ticketSubtotalInCents: 0,
      platformFeeReversedInCents: 0,
      serviceFeeReversedInCents: 0,
      stripeProcessingFeeInCents: 0,
      refundStripeProcessingFee: false,
      feeBearer: 'NOT_APPLICABLE',
      organizerDebitInCents: 0,
      platformExpenseInCents: 0,
      remainingOrderRefundableAfterInCents: 0,
      restoreInventory: true,
      selectedTicketIds: ['t-comp-1'],
      lineItems: [],
    } as RefundQuotePreview);

    const initiateCancelSpy = vi.spyOn(api.organizer, 'initiateOrderRefund').mockResolvedValue({
      mode: 'FREE_LOCAL_CANCELLED',
      replayed: false,
      orderRefundId: null,
      status: 'CANCELLED',
      currency: 'USD',
      refundAmountInCents: 0,
      organizerDebitInCents: 0,
      platformExpenseInCents: 0,
      checkedInOverrideAudited: false,
      cancelledTicketIds: ['t-comp-1'],
      inventoryRestoredCount: 1,
    });

    await act(async () => {
      root = createRoot(container as any);
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthCtx(ownerUser)}>
            <MemoryRouter>
              <OrdersPage />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await flushMicrotasks();

    const viewBtn = container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('View Order'))!;
    await act(async () => {
      viewBtn.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();

    const detailsModal = container.findAll((el) => el.getAttribute('role') === 'dialog')[0];
    expect(detailsModal.textContent).toContain('Complimentary');
    expect(detailsModal.textContent).toContain('Jordan Sponsor');
    expect(detailsModal.textContent).toContain('jordan@sponsor.io');
    expect(detailsModal.textContent).toContain('Sponsor');
    expect(detailsModal.textContent).toContain('You (Organizer)');
    expect(detailsModal.textContent).toContain('$0.00 (Complimentary)');
    expect(detailsModal.textContent).toContain('Resend all tickets');
    expect(detailsModal.textContent).toContain('Resend this ticket');
    expect(detailsModal.textContent).toContain('PDF');
    expect(detailsModal.textContent).not.toContain('Already Refunded');
    expect(detailsModal.textContent).not.toContain('Original Payment Total');

    const cancelComplimentaryBtn = detailsModal
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('Cancel Complimentary Ticket'))!;
    expect(cancelComplimentaryBtn).toBeDefined();

    await act(async () => {
      cancelComplimentaryBtn.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();

    const cancelModal = container.findAll((el) => el.getAttribute('role') === 'dialog')[0];
    expect(cancelModal.textContent).toContain('Cancel Complimentary Tickets · Order #OUT-2026-COMP1');
    expect(cancelModal.textContent).toContain('Checked-in complimentary tickets cannot be cancelled by organizers');
    expect(cancelModal.textContent).not.toContain('Remaining Refundable');

    // Checked-in ticket checkbox is disabled, issued ticket checkbox is enabled
    const checkboxes = cancelModal.findAll(
      (el) => el.tagName === 'INPUT' && el.type === 'checkbox'
    );
    expect(checkboxes[0].disabled).toBe(false);
    expect(checkboxes[1].disabled).toBe(true);

    await act(async () => {
      triggerReactChange(checkboxes[0], true);
    });
    await flushMicrotasks();

    const reasonInput = cancelModal.findAll((el) => el.id === 'refund-reason-input')[0];
    await act(async () => {
      triggerReactChange(reasonInput, 'Sponsor replaced guest');
    });
    await flushMicrotasks();

    expect(cancelModal.textContent).toContain('Complimentary Ticket Cancellation Preview');
    expect(cancelModal.textContent).toContain('No payment or monetary refund is processed');

    const confirmCheckbox = cancelModal
      .findAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')
      .slice(-1)[0];
    await act(async () => {
      triggerReactChange(confirmCheckbox, true);
    });
    await flushMicrotasks();

    const submitCancelBtn = cancelModal
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Cancel Complimentary Ticket')!;
    expect(submitCancelBtn.disabled).toBe(false);

    await act(async () => {
      submitCancelBtn.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();

    expect(initiateCancelSpy).toHaveBeenCalledWith(
      compOrder.id,
      expect.objectContaining({
        ticketIds: ['t-comp-1'],
        reason: 'Sponsor replaced guest',
        confirm: true,
      })
    );
    expect(cancelModal.textContent).toContain('Cancelled 1 complimentary ticket(s)');
  });
});
