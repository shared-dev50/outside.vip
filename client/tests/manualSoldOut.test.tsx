import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OrganizerDashboardPage } from '../src/pages/OrganizerDashboardPage';
import { EventDetailPage } from '../src/pages/EventDetailPage';
import { PosterCard } from '../src/components/home/PosterCard';
import { EventCard } from '../src/components/events/EventCard';
import { AuthContext } from '../src/context/AuthContext';
import { resolveOrganizerEventUiPermissions } from '../src/lib/eventPermissions';
import { api } from '../src/lib/api';
import { Event, OrganizerDashboardStats, OrganizerEventItem, User } from '../src/types';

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
  listeners = new Map<string, Set<(e: any) => void>>();
  style: Record<string, string> = {};
  value = '';
  checked = false;
  disabled = false;
  type = '';
  id = '';
  name = '';
  placeholder = '';

  constructor(tagName: string, ownerDocument: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  get nodeName() {
    return this.tagName;
  }
  get className() {
    return this.attributes.get('class') || '';
  }
  set className(val: string) {
    this.attributes.set('class', String(val || ''));
  }
  get classList() {
    return {
      add: (...cls: string[]) => {
        const next = new Set(this.className.split(/\s+/).filter(Boolean).concat(cls));
        this.className = Array.from(next).join(' ');
      },
      remove: (...cls: string[]) => {
        const drop = new Set(cls);
        this.className = this.className
          .split(/\s+/)
          .filter((c) => c && !drop.has(c))
          .join(' ');
      },
      contains: (c: string) => this.className.split(/\s+/).includes(c),
    };
  }
  setAttribute(name: string, value: string) {
    const strVal = String(value);
    this.attributes.set(name, strVal);
    if (name === 'id') this.id = strVal;
    if (name === 'type') this.type = strVal;
    if (name === 'name') this.name = strVal;
    if (name === 'value') this.value = strVal;
    if (name === 'placeholder') this.placeholder = strVal;
    if (name === 'disabled') this.disabled = true;
  }
  getAttribute(name: string): string | null {
    if (name === 'value') return this.value;
    if (name === 'placeholder') return this.placeholder || this.attributes.get('placeholder') || null;
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  addEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(evt: MiniEvent) {
    evt.target = this;
    let curr: any = this;
    while (curr) {
      evt.currentTarget = curr;
      const set = curr.listeners?.get(evt.type);
      if (set) {
        for (const fn of Array.from(set) as Array<(e: any) => void>) {
          fn(evt);
        }
      }
      if (!evt.bubbles || evt.propagationStopped) break;
      curr = curr.parentNode || (curr === this.ownerDocument.body ? this.ownerDocument : null);
    }
    return !evt.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
  focus() {}
  blur() {}
  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      if (node instanceof MiniElement && predicate(node)) out.push(node);
      for (const child of node.childNodes) walk(child);
    };
    walk(this);
    return out;
  }
  findByTestId(testId: string): MiniElement | undefined {
    return this.findAll((el) => el.getAttribute('data-testid') === testId)[0];
  }
}

class MiniDocument {
  nodeType = 9;
  defaultView: any = null;
  activeElement: any = null;
  visibilityState = 'visible';
  documentElement: MiniElement;
  head: MiniElement;
  body: MiniElement;
  listeners = new Map<string, Set<(e: any) => void>>();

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
  createDocumentFragment() {
    return new MiniNode(11, this as any);
  }
  addEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  getElementById(id: string) {
    return this.body.findAll((el) => el.id === id)[0] || null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

function setupDomGlobals() {
  const doc = new MiniDocument();
  const storageStub = () => {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      setItem: (k: string, v: string) => {
        map.set(k, String(v));
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
      clear: () => {
        map.clear();
      },
    };
  };
  const sessionStorage = storageStub();
  const localStorage = storageStub();
  const win: any = {
    document: doc,
    location: { href: 'http://localhost:5173/', pathname: '/', search: '', hash: '', origin: 'http://localhost:5173' },
    navigator: { userAgent: 'vitest' },
    sessionStorage,
    localStorage,
    history: { replaceState: vi.fn(), pushState: vi.fn() },
    scrollTo: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    CustomEvent: MiniEvent,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLTextAreaElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLIFrameElement: class {},
    ShadowRoot: class {},
    SVGElement: MiniElement,
    Node: MiniNode,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    open: vi.fn(),
  };
  doc.defaultView = win;
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: sessionStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true, writable: true });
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
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, container };
}

describe('Organizer-Controlled Manual Sold Out (Frontend)', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;

  beforeEach(() => {
    const dom = setupDomGlobals();
    container = dom.container;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.restoreAllMocks();
    container = null;
  });

  const ownerUser: User = {
    id: 'org-owner-1',
    email: 'owner@outside.vip',
    name: 'Owner User',
    role: 'ORGANIZER',
    emailVerified: true,
    organizer: {
      id: 'org-prof-1',
      displayName: 'Sol Collective',
      slug: 'sol-collective',
    },
  };

  const viewOnlyAdminUser: User = {
    id: 'admin-view-1',
    email: 'viewonly@outside.vip',
    name: 'View Only Admin',
    role: 'ORGANIZER',
    emailVerified: true,
  };

  const sampleDashboardStats: OrganizerDashboardStats = {
    totalEvents: 1,
    publishedEvents: 1,
    draftEvents: 0,
    ticketsSold: 10,
    grossRevenueInCents: 25000,
    grossRevenueFormatted: '$250.00',
    currency: 'USD',
  };

  const makeOrganizerEvent = (overrides: Partial<OrganizerEventItem> = {}): OrganizerEventItem => ({
    id: 'evt-org-1',
    slug: 'midnight-warehouse-session',
    organizerId: ownerUser.id,
    organizer: { id: ownerUser.id, name: ownerUser.name, avatarUrl: null },
    title: 'Midnight Warehouse Session',
    tagline: 'Late-night electronic showcase',
    description: 'Music till sunrise',
    category: 'MUSIC',
    status: 'PUBLISHED',
    coverImageUrl: 'https://example.com/poster.jpg',
    venueName: 'Warehouse 9',
    venueAddress: '9 Bogart St',
    city: 'Brooklyn',
    country: 'United States',
    startAt: new Date(Date.now() + 86400000).toISOString(),
    endAt: new Date(Date.now() + 90000000).toISOString(),
    timezone: 'America/New_York',
    isFeatured: false,
    isSoldOut: false,
    isManuallySoldOut: false,
    ticketTiers: [],
    isOwner: true,
    accessRole: 'OWNER',
    permissions: null,
    totalCapacity: 100,
    ticketsSold: 10,
    revenueInCents: 25000,
    revenueFormatted: '$250.00',
    ...overrides,
  });

  it('1. Gates canManageSoldOut accurately by owner / canManageTickets / non-cancelled status', () => {
    expect(
      resolveOrganizerEventUiPermissions(
        { id: 'e1', organizerId: ownerUser.id, status: 'PUBLISHED', isOwner: true },
        ownerUser
      ).canManageSoldOut
    ).toBe(true);

    expect(
      resolveOrganizerEventUiPermissions(
        {
          id: 'e1',
          organizerId: ownerUser.id,
          status: 'PUBLISHED',
          isOwner: false,
          permissions: { canManageTickets: true },
        },
        viewOnlyAdminUser
      ).canManageSoldOut
    ).toBe(true);

    expect(
      resolveOrganizerEventUiPermissions(
        {
          id: 'e1',
          organizerId: ownerUser.id,
          status: 'PUBLISHED',
          isOwner: false,
          permissions: { canViewOrders: true, canManageTickets: false },
        },
        viewOnlyAdminUser
      ).canManageSoldOut
    ).toBe(false);

    expect(
      resolveOrganizerEventUiPermissions(
        { id: 'e1', organizerId: ownerUser.id, status: 'CANCELLED', isOwner: true },
        ownerUser
      ).canManageSoldOut
    ).toBe(false);
  });

  it('2. OrganizerDashboardPage renders Mark as Sold Out, requires confirmation, and invalidates organizer & public queries', async () => {
    const mockEvent = makeOrganizerEvent();
    const setManualSoldOutSpy = vi
      .spyOn(api.organizer, 'setManualSoldOut')
      .mockResolvedValue({
        event: { ...mockEvent, isManuallySoldOut: true, isSoldOut: true },
        message: 'Event manually marked as Sold Out.',
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider
            value={{
              user: ownerUser,
              isLoading: false,
              login: vi.fn(),
              verifyEmail: vi.fn(),
              resendVerification: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              refreshUser: vi.fn(),
            }}
          >
            <MemoryRouter>
              <OrganizerDashboardPage
                initialUser={ownerUser}
                initialIsLoading={false}
                initialStats={sampleDashboardStats}
                initialEvents={[mockEvent]}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    // Dashboard exposes a single consolidated "Sold Out" entry point (no separate "Mark as Sold Out" or "Tier Availability" button)
    const soldOutBtn = container!.findByTestId(`manage-sold-out-${mockEvent.id}`);
    expect(soldOutBtn).toBeDefined();
    expect(soldOutBtn!.textContent.trim()).toBe('Sold Out');
    expect(
      container!.findAll(
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.textContent.trim() === 'Mark as Sold Out' ||
            el.textContent.trim() === 'Tier Availability')
      )
    ).toHaveLength(0);

    // Opening the modal reveals the Entire Event section without mutating yet
    await act(async () => {
      soldOutBtn!.click();
    });
    expect(setManualSoldOutSpy).not.toHaveBeenCalled();

    const modalTitle = container!.findAll((el) => el.id === 'sold-out-modal-title')[0];
    expect(modalTitle).toBeDefined();
    expect(modalTitle.textContent).toContain('Manage Sold Out Status');

    const markEntireEventBtn = container!.findByTestId('event-mark-sold-out');
    expect(markEntireEventBtn).toBeDefined();
    expect(markEntireEventBtn!.textContent.trim()).toBe('Mark Entire Event as Sold Out');

    // Clicking opens inline confirmation rather than calling mutation immediately
    await act(async () => {
      markEntireEventBtn!.click();
    });
    expect(setManualSoldOutSpy).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('New ticket checkouts will be stopped immediately');
    expect(container!.textContent).toContain('existing checkout hold can still complete payment before their hold expires');

    const confirmBtn = container!.findByTestId('event-confirm-sold-out');
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
    });

    expect(setManualSoldOutSpy).toHaveBeenCalledTimes(1);
    expect(setManualSoldOutSpy).toHaveBeenCalledWith(mockEvent.id, true);

    const invalidatedRoots = invalidateSpy.mock.calls.map((c) => c[0]?.queryKey?.[0]);
    expect(invalidatedRoots).toContain('organizer-events');
    expect(invalidatedRoots).toContain('organizer-dashboard');
    expect(invalidatedRoots).toContain('homepage-events');
    expect(invalidatedRoots).toContain('events-discover');
    expect(invalidatedRoots).toContain('event');
  });

  it('3. OrganizerDashboardPage shows Manually Sold Out badge & requires confirmation before reopening, while hiding control for unauthorized view-only admin', async () => {
    const soldOutEvent = makeOrganizerEvent({
      isSoldOut: true,
      isManuallySoldOut: true,
    });

    const setManualSoldOutSpy = vi
      .spyOn(api.organizer, 'setManualSoldOut')
      .mockResolvedValue({
        event: { ...soldOutEvent, isManuallySoldOut: false, isSoldOut: false },
        message: 'Ticket sales reopened successfully.',
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider
            value={{
              user: ownerUser,
              isLoading: false,
              login: vi.fn(),
              verifyEmail: vi.fn(),
              resendVerification: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              refreshUser: vi.fn(),
            }}
          >
            <MemoryRouter>
              <OrganizerDashboardPage
                initialUser={ownerUser}
                initialIsLoading={false}
                initialStats={sampleDashboardStats}
                initialEvents={[soldOutEvent]}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    expect(container!.textContent).toContain('Manually Sold Out');
    const soldOutBtn = container!.findByTestId(`manage-sold-out-${soldOutEvent.id}`);
    expect(soldOutBtn).toBeDefined();
    expect(soldOutBtn!.textContent.trim()).toBe('Sold Out');

    await act(async () => {
      soldOutBtn!.click();
    });

    const reopenBtn = container!.findByTestId('event-reopen-sold-out');
    expect(reopenBtn).toBeDefined();
    expect(reopenBtn!.textContent.trim()).toBe('Reopen Entire Event');

    await act(async () => {
      reopenBtn!.click();
    });
    expect(setManualSoldOutSpy).not.toHaveBeenCalled();

    const confirmReopenBtn = container!.findByTestId('event-confirm-reopen');
    expect(confirmReopenBtn).toBeDefined();
    await act(async () => {
      confirmReopenBtn!.click();
    });
    expect(setManualSoldOutSpy).toHaveBeenCalledWith(soldOutEvent.id, false);

    // View-only Event Admin (no canManageTickets) must NOT see the Sold Out action
    const restrictedEvent = makeOrganizerEvent({
      isOwner: false,
      accessRole: 'ADMIN',
      permissions: {
        canEditDetails: false,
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
      isManuallySoldOut: false,
      isSoldOut: false,
    });

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider
            value={{
              user: viewOnlyAdminUser,
              isLoading: false,
              login: vi.fn(),
              verifyEmail: vi.fn(),
              resendVerification: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              refreshUser: vi.fn(),
            }}
          >
            <MemoryRouter>
              <OrganizerDashboardPage
                initialUser={viewOnlyAdminUser}
                initialIsLoading={false}
                initialStats={sampleDashboardStats}
                initialEvents={[restrictedEvent]}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    expect(container!.findByTestId(`manage-sold-out-${restrictedEvent.id}`)).toBeUndefined();
    expect(container!.textContent).not.toContain('Mark as Sold Out');
    expect(container!.textContent).not.toContain('Reopen Ticket Sales');
  });

  it('4. Home (PosterCard), Discover (EventCard), and EventDetailPage present manual Sold Out identically to automatic Sold Out and disable purchasing', async () => {
    const publicSoldOutEvent: Event = {
      id: 'evt-pub-soldout',
      slug: 'midnight-warehouse-session',
      organizerId: ownerUser.id,
      organizer: { id: ownerUser.id, name: 'Sol Collective' },
      title: 'Midnight Warehouse Session',
      tagline: 'Late-night electronic showcase',
      description: 'Music till sunrise',
      category: 'MUSIC',
      status: 'PUBLISHED',
      coverImageUrl: 'https://example.com/poster.jpg',
      venueName: 'Warehouse 9',
      venueAddress: '9 Bogart St',
      city: 'Brooklyn',
      country: 'United States',
      startAt: new Date(Date.now() + 86400000).toISOString(),
      endAt: new Date(Date.now() + 90000000).toISOString(),
      timezone: 'America/New_York',
      isFeatured: true,
      isSoldOut: true,
      minPriceInCents: 3500,
      currency: 'USD',
      hasAccess: true,
      isPasswordProtected: false,
      ticketTiers: [
        {
          id: 'tier-pub-1',
          eventId: 'evt-pub-soldout',
          name: 'General Admission',
          priceInCents: 3500,
          displayPriceInCents: 3900,
          currency: 'USD',
          totalCapacity: 100,
          reservedQuantity: 0,
          soldQuantity: 10,
          remainingCapacity: 0,
          minPerOrder: 1,
          maxPerOrder: 4,
          status: 'ACTIVE',
          isHidden: false,
          salesDisabled: false,
          isAvailable: false,
        },
      ],
    };

    const homeHtml = renderToStaticMarkup(
      <MemoryRouter>
        <PosterCard event={publicSoldOutEvent} />
      </MemoryRouter>
    );
    expect(homeHtml).toContain('Sold Out');
    expect(homeHtml).toContain('SOLD OUT');
    expect(homeHtml).not.toContain('Manually Sold Out');

    const discoverHtml = renderToStaticMarkup(
      <MemoryRouter>
        <EventCard event={publicSoldOutEvent} aspectRatio="4/5" />
      </MemoryRouter>
    );
    expect(discoverHtml).toContain('Sold Out');
    expect(discoverHtml).toContain('SOLD OUT');
    expect(discoverHtml).not.toContain('Manually Sold Out');

    vi.spyOn(api.events, 'bySlug').mockResolvedValue({ event: publicSoldOutEvent });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider
            value={{
              user: null,
              isLoading: false,
              login: vi.fn(),
              verifyEmail: vi.fn(),
              resendVerification: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              refreshUser: vi.fn(),
            }}
          >
            <MemoryRouter initialEntries={[`/events/${publicSoldOutEvent.slug}`]}>
              <Routes>
                <Route path="/events/:slug" element={<EventDetailPage />} />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const soldOutBanner = container!.findByTestId('event-sold-out-banner');
    expect(soldOutBanner).toBeDefined();
    expect(soldOutBanner!.textContent).toContain('Sold Out');

    const tierCard = container!.findByTestId('public-ticket-tier-tier-pub-1');
    expect(tierCard).toBeDefined();
    expect(tierCard!.textContent).toContain('Sold out');
    expect(
      tierCard!.findAll((el) => el.getAttribute('aria-label') === 'Increase General Admission').length
    ).toBe(0);

    // Checkout purchase submit control must not be active
    expect(
      container!.findAll(
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.textContent.includes('Continue to payment') ||
            el.textContent.includes('Complete free registration'))
      ).length
    ).toBe(0);
    expect(container!.textContent).not.toContain('Manually Sold Out');
  });

  it('5. EventDetailPage hides Claim & Checkout and shows unavailable message when waitlist offer lookup returns valid: false during manual sold out', async () => {
    const soldOutWaitlistEvent: Event = {
      id: 'evt-pub-waitlist-so',
      slug: 'waitlist-soldout-session',
      organizerId: ownerUser.id,
      organizer: { id: ownerUser.id, name: 'Sol Collective' },
      title: 'Waitlist Sold Out Session',
      tagline: 'Closed showcase',
      description: 'Description',
      category: 'MUSIC',
      status: 'PUBLISHED',
      coverImageUrl: 'https://example.com/poster.jpg',
      venueName: 'Warehouse 9',
      venueAddress: '9 Bogart St',
      city: 'Brooklyn',
      country: 'United States',
      startAt: new Date(Date.now() + 86400000).toISOString(),
      endAt: new Date(Date.now() + 90000000).toISOString(),
      timezone: 'America/New_York',
      isFeatured: false,
      isSoldOut: true,
      minPriceInCents: 3500,
      currency: 'USD',
      hasAccess: true,
      isPasswordProtected: false,
      ticketTiers: [
        {
          id: 'tier-wl-1',
          eventId: 'evt-pub-waitlist-so',
          name: 'General Admission',
          priceInCents: 3500,
          displayPriceInCents: 3900,
          currency: 'USD',
          totalCapacity: 100,
          reservedQuantity: 2,
          soldQuantity: 10,
          remainingCapacity: 0,
          minPerOrder: 1,
          maxPerOrder: 4,
          status: 'ACTIVE',
          isHidden: false,
          salesDisabled: false,
          waitlistEnabled: true,
          isAvailable: false,
        },
      ],
    };

    (globalThis as any).window.location.search = '?offerToken=wlot_test_blocked';
    vi.spyOn(api.events, 'bySlug').mockResolvedValue({ event: soldOutWaitlistEvent });
    vi.spyOn(api.waitlist, 'lookupOffer').mockResolvedValue({
      valid: false,
      expired: false,
      status: 'PENDING',
      message: 'Tickets for this event are currently sold out.',
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider
            value={{
              user: null,
              isLoading: false,
              login: vi.fn(),
              verifyEmail: vi.fn(),
              resendVerification: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              refreshUser: vi.fn(),
            }}
          >
            <MemoryRouter initialEntries={[`/events/${soldOutWaitlistEvent.slug}?offerToken=wlot_test_blocked`]}>
              <Routes>
                <Route path="/events/:slug" element={<EventDetailPage />} />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(container!.textContent).toContain('Waitlist Offer Unavailable');
    expect(container!.textContent).toContain('Tickets for this event are currently sold out.');
    expect(container!.textContent).not.toContain('Claim & Checkout');
    expect(container!.textContent).not.toContain('Exclusive Waitlist Ticket Offer');
  });
});
