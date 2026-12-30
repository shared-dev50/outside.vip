import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OrganizerDashboardPage } from '../src/pages/OrganizerDashboardPage';
import { EventDetailPage } from '../src/pages/EventDetailPage';
import { EventCard } from '../src/components/events/EventCard';
import { PosterCard } from '../src/components/home/PosterCard';
import { AuthContext } from '../src/context/AuthContext';
import { api } from '../src/lib/api';
import { Event, OrganizerDashboardStats, OrganizerEventItem, TicketTier, User } from '../src/types';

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
    return this.documentElement.findAll((el) => el.id === id)[0] || null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

function installMiniDom() {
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
    location: { origin: 'https://outside.vip', href: 'https://outside.vip/organizer/dashboard', pathname: '/organizer/dashboard', search: '', hash: '' },
    history: { pushState: vi.fn(), replaceState: vi.fn() },
    navigator: { userAgent: 'vitest-mini-dom', clipboard: { writeText: vi.fn() } },
    sessionStorage,
    localStorage,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    scrollTo: vi.fn(),
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    HTMLElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLTextAreaElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLIFrameElement: class {},
    ShadowRoot: class {},
    SVGElement: MiniElement,
    Element: MiniElement,
    Node: MiniNode,
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    CustomEvent: MiniEvent,
    KeyboardEvent: MiniEvent,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    open: vi.fn(),
    IS_REACT_ACT_ENVIRONMENT: true,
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
  return { doc, win, container };
}

describe('Organizer Per-Tier Manual Sold-Out UI & Event Cards', () => {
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

  const ownerUser: User = {
    id: 'org-tier-owner-1',
    email: 'owner@outside.vip',
    name: 'Tier Owner',
    role: 'ORGANIZER',
    emailVerified: true,
    organizer: { id: 'prof-1', displayName: 'Tier Studio', slug: 'tier-studio' },
  };

  const sampleStats: OrganizerDashboardStats = {
    totalEvents: 1,
    publishedEvents: 1,
    draftEvents: 0,
    ticketsSold: 12,
    grossRevenueInCents: 30000,
    grossRevenueFormatted: '$300.00',
    currency: 'USD',
  };

  const tierGa: TicketTier = {
    id: 'tier-ga',
    eventId: 'evt-tier-1',
    name: 'General Admission',
    priceInCents: 2500,
    currency: 'USD',
    totalCapacity: 50,
    reservedQuantity: 0,
    soldQuantity: 10,
    minPerOrder: 1,
    maxPerOrder: 4,
    status: 'ACTIVE',
    isHidden: false,
    salesDisabled: false,
    isManuallySoldOut: false,
  };

  const tierVip: TicketTier = {
    id: 'tier-vip',
    eventId: 'evt-tier-1',
    name: 'VIP Table',
    priceInCents: 7500,
    currency: 'USD',
    totalCapacity: 10,
    reservedQuantity: 0,
    soldQuantity: 2,
    minPerOrder: 1,
    maxPerOrder: 2,
    status: 'ACTIVE',
    isHidden: false,
    salesDisabled: false,
    isManuallySoldOut: true,
  };

  const tierExhausted: TicketTier = {
    id: 'tier-auto',
    eventId: 'evt-tier-1',
    name: 'Early Bird',
    priceInCents: 1500,
    currency: 'USD',
    totalCapacity: 20,
    reservedQuantity: 0,
    soldQuantity: 20,
    minPerOrder: 1,
    maxPerOrder: 4,
    status: 'SOLD_OUT',
    isHidden: false,
    salesDisabled: false,
    isManuallySoldOut: false,
  };

  const makeOrganizerEvent = (overrides: Partial<OrganizerEventItem> = {}): OrganizerEventItem => ({
    id: 'evt-tier-1',
    slug: 'rooftop-sessions',
    organizerId: ownerUser.id,
    organizer: { id: ownerUser.id, name: ownerUser.name, avatarUrl: null },
    title: 'Rooftop Sessions',
    tagline: 'Live vinyl & cocktails',
    description: 'Sunset showcase',
    category: 'MUSIC',
    status: 'PUBLISHED',
    coverImageUrl: 'https://example.com/poster.jpg',
    venueName: 'Skyline Deck',
    venueAddress: '100 Main St',
    city: 'Miami',
    country: 'United States',
    startAt: new Date(Date.now() + 86400000).toISOString(),
    endAt: new Date(Date.now() + 90000000).toISOString(),
    timezone: 'America/New_York',
    isFeatured: false,
    isSoldOut: false,
    isManuallySoldOut: false,
    ticketTiers: [tierGa, tierVip, tierExhausted],
    isOwner: true,
    accessRole: 'OWNER',
    permissions: null,
    totalCapacity: 80,
    ticketsSold: 32,
    revenueInCents: 30000,
    revenueFormatted: '$300.00',
    ...overrides,
  });

  it('1. Consolidates dashboard Sold Out button and manages both Entire Event and Individual Ticket Tiers independently', async () => {
    const mockEvent = makeOrganizerEvent();
    let currentEventState: OrganizerEventItem = {
      ...mockEvent,
      ticketTiers: mockEvent.ticketTiers.map((t) => ({ ...t })),
    };

    const setEventSoldOutSpy = vi
      .spyOn(api.organizer, 'setManualSoldOut')
      .mockImplementation(async (_eventId, nextEventManual) => {
        const allTiersSoldOut = currentEventState.ticketTiers.every(
          (t) => t.isManuallySoldOut || t.status === 'SOLD_OUT' || t.soldQuantity >= t.totalCapacity
        );
        currentEventState = {
          ...currentEventState,
          isManuallySoldOut: nextEventManual,
          isSoldOut: nextEventManual || allTiersSoldOut,
          // Preserves individual tier flags independently!
          ticketTiers: currentEventState.ticketTiers.map((t) => ({ ...t })),
        };
        return {
          event: currentEventState,
          message: nextEventManual
            ? 'Event manually marked as Sold Out.'
            : 'Ticket sales reopened successfully.',
        };
      });

    const setTierSoldOutSpy = vi
      .spyOn(api.organizer, 'setTierManualSoldOut')
      .mockImplementation(async (_eventId, tierId, nextManual) => {
        const updatedTiers = currentEventState.ticketTiers.map((t) =>
          t.id === tierId ? { ...t, isManuallySoldOut: nextManual } : t
        );
        const updatedTier = updatedTiers.find((t) => t.id === tierId)!;
        const allTiersSoldOut = updatedTiers.every(
          (t) => t.isManuallySoldOut || t.status === 'SOLD_OUT' || t.soldQuantity >= t.totalCapacity
        );
        currentEventState = {
          ...currentEventState,
          // Preserves event-wide manual flag independently!
          isSoldOut: Boolean(currentEventState.isManuallySoldOut) || allTiersSoldOut,
          ticketTiers: updatedTiers,
        };
        return {
          tier: updatedTier,
          event: currentEventState,
          message: nextManual
            ? `"${updatedTier.name}" marked as Sold Out.`
            : `Sales reopened for "${updatedTier.name}".`,
        };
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
                initialStats={sampleStats}
                initialEvents={[mockEvent]}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    // Single dashboard entry point labelled "Sold Out" (no separate "Mark as Sold Out" or "Tier Availability")
    const openBtn = container!.findByTestId(`manage-sold-out-${mockEvent.id}`);
    expect(openBtn).toBeDefined();
    expect(openBtn!.textContent.trim()).toBe('Sold Out');
    expect(
      container!.findAll(
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.textContent.trim() === 'Mark as Sold Out' ||
            el.textContent.trim() === 'Tier Availability' ||
            el.textContent.trim() === 'Reopen Ticket Sales')
      )
    ).toHaveLength(0);

    await act(async () => {
      openBtn!.click();
    });

    // Both Entire Event and Individual Ticket Tiers sections are present
    expect(container!.findByTestId('entire-event-sold-out-section')).toBeDefined();
    expect(container!.findByTestId('individual-tiers-sold-out-section')).toBeDefined();
    expect(container!.findByTestId('entire-event-status-badge')?.textContent.trim()).toBe('Available');

    // Verify accurate status badges for all 3 tiers
    expect(container!.findByTestId('tier-status-badge-tier-ga')?.textContent.trim()).toBe('Available');
    expect(container!.findByTestId('tier-status-badge-tier-vip')?.textContent.trim()).toBe('Manually Sold Out');
    expect(container!.findByTestId('tier-status-badge-tier-auto')?.textContent.trim()).toBe('Sold Out');

    // Auto-exhausted tier has neither Mark as Sold Out nor Reopen Sales
    expect(container!.findByTestId('tier-mark-sold-out-tier-auto')).toBeUndefined();
    expect(container!.findByTestId('tier-reopen-tier-auto')).toBeUndefined();

    // Mark Entire Event as Sold Out (requires confirmation)
    const markEventBtn = container!.findByTestId('event-mark-sold-out');
    expect(markEventBtn?.textContent.trim()).toBe('Mark Entire Event as Sold Out');
    await act(async () => {
      markEventBtn!.click();
    });
    expect(setEventSoldOutSpy).not.toHaveBeenCalled();

    await act(async () => {
      container!.findByTestId('event-confirm-sold-out')!.click();
    });
    expect(setEventSoldOutSpy).toHaveBeenCalledWith('evt-tier-1', true);
    expect(container!.findByTestId('entire-event-status-badge')?.textContent.trim()).toBe(
      'Manually Sold Out'
    );
    expect(container!.findByTestId('event-reopen-sold-out')?.textContent.trim()).toBe(
      'Reopen Entire Event'
    );

    // Individual tier change while entire event is sold out preserves Entire Event status
    await act(async () => {
      container!.findByTestId('tier-mark-sold-out-tier-ga')!.click();
    });
    expect(setTierSoldOutSpy).not.toHaveBeenCalled();
    expect(container!.findByTestId('tier-confirm-panel-tier-ga')).toBeDefined();

    await act(async () => {
      container!.findByTestId('tier-confirm-sold-out-tier-ga')!.click();
    });
    expect(setTierSoldOutSpy).toHaveBeenCalledWith('evt-tier-1', 'tier-ga', true);
    expect(invalidateSpy).toHaveBeenCalled();
    expect(container!.findByTestId('tier-status-badge-tier-ga')?.textContent.trim()).toBe(
      'Manually Sold Out'
    );
    // Entire Event remains Manually Sold Out
    expect(container!.findByTestId('entire-event-status-badge')?.textContent.trim()).toBe(
      'Manually Sold Out'
    );

    // Reopen Entire Event preserves individual tiers' manual sold-out flags!
    await act(async () => {
      container!.findByTestId('event-reopen-sold-out')!.click();
    });
    await act(async () => {
      container!.findByTestId('event-confirm-reopen')!.click();
    });
    expect(setEventSoldOutSpy).toHaveBeenCalledWith('evt-tier-1', false);
    expect(container!.findByTestId('tier-status-badge-tier-vip')?.textContent.trim()).toBe(
      'Manually Sold Out'
    );
    expect(container!.findByTestId('tier-status-badge-tier-ga')?.textContent.trim()).toBe(
      'Manually Sold Out'
    );

    // Reopen Sales on VIP tier calls setTierManualSoldOut(eventId, 'tier-vip', false)
    const reopenVipBtn = container!.findByTestId('tier-reopen-tier-vip');
    expect(reopenVipBtn).toBeDefined();
    await act(async () => {
      reopenVipBtn!.click();
    });
    expect(setTierSoldOutSpy).toHaveBeenCalledWith('evt-tier-1', 'tier-vip', false);
    expect(container!.findByTestId('tier-status-badge-tier-vip')?.textContent.trim()).toBe('Available');
    expect(container!.findByTestId('entire-event-status-badge')?.textContent.trim()).toBe('Available');
  });

  it('2. EventCard and PosterCard show Sold Out only when event.isSoldOut is true', () => {
    const basePublicEvent: Event = {
      id: 'evt-card-1',
      slug: 'rooftop-sessions',
      organizerId: ownerUser.id,
      organizer: { id: ownerUser.id, name: ownerUser.name, avatarUrl: null },
      title: 'Rooftop Sessions',
      description: 'Live set',
      category: 'MUSIC',
      status: 'PUBLISHED',
      coverImageUrl: 'https://example.com/poster.jpg',
      venueName: 'Skyline Deck',
      venueAddress: '100 Main St',
      city: 'Miami',
      country: 'United States',
      startAt: new Date(Date.now() + 86400000).toISOString(),
      endAt: new Date(Date.now() + 90000000).toISOString(),
      timezone: 'America/New_York',
      isFeatured: false,
      isSoldOut: true,
      minPriceInCents: 2500,
      currency: 'USD',
      ticketTiers: [],
    };

    const soldOutCardHtml = renderToStaticMarkup(
      <MemoryRouter>
        <EventCard event={basePublicEvent} />
      </MemoryRouter>
    );
    expect(soldOutCardHtml).toContain('Sold Out');

    const soldOutPosterHtml = renderToStaticMarkup(
      <MemoryRouter>
        <PosterCard event={basePublicEvent} />
      </MemoryRouter>
    );
    expect(soldOutPosterHtml).toContain('Sold Out');

    const availableEvent: Event = { ...basePublicEvent, isSoldOut: false };
    const availableCardHtml = renderToStaticMarkup(
      <MemoryRouter>
        <EventCard event={availableEvent} />
      </MemoryRouter>
    );
    expect(availableCardHtml).not.toContain('Sold Out');

    const availablePosterHtml = renderToStaticMarkup(
      <MemoryRouter>
        <PosterCard event={availableEvent} />
      </MemoryRouter>
    );
    expect(availablePosterHtml).not.toContain('Sold Out');
  });

  it('3. EventDetailPage renders one tier Sold Out while keeping another available tier purchasable', async () => {
    const publicEvent: Event = {
      id: 'evt-detail-1',
      slug: 'partial-sold-out-night',
      organizerId: ownerUser.id,
      organizer: { id: ownerUser.id, name: ownerUser.name, avatarUrl: null },
      title: 'Partial Sold Out Night',
      description: 'One tier sold out, one available',
      category: 'MUSIC',
      status: 'PUBLISHED',
      coverImageUrl: 'https://example.com/poster.jpg',
      venueName: 'Club Echo',
      venueAddress: '10 Echo Way',
      city: 'Brooklyn',
      country: 'United States',
      startAt: new Date(Date.now() + 86400000).toISOString(),
      endAt: new Date(Date.now() + 90000000).toISOString(),
      timezone: 'America/New_York',
      isFeatured: false,
      isSoldOut: false,
      minPriceInCents: 2500,
      currency: 'USD',
      ticketTiers: [
        {
          id: 't-sold',
          eventId: 'evt-detail-1',
          name: 'Early Bird',
          priceInCents: 2000,
          displayPriceInCents: 2300,
          currency: 'USD',
          totalCapacity: 50,
          reservedQuantity: 0,
          soldQuantity: 10,
          remainingCapacity: 0,
          isSoldOut: true,
          isAvailable: false,
          minPerOrder: 1,
          maxPerOrder: 4,
          status: 'ACTIVE',
          isHidden: false,
          salesDisabled: false,
          waitlistEnabled: false,
        },
        {
          id: 't-open',
          eventId: 'evt-detail-1',
          name: 'General Admission',
          priceInCents: 3000,
          displayPriceInCents: 3400,
          currency: 'USD',
          totalCapacity: 50,
          reservedQuantity: 0,
          soldQuantity: 5,
          remainingCapacity: 45,
          isSoldOut: false,
          isAvailable: true,
          minPerOrder: 1,
          maxPerOrder: 4,
          status: 'ACTIVE',
          isHidden: false,
          salesDisabled: false,
          waitlistEnabled: false,
        },
      ],
    };

    vi.spyOn(api.events, 'bySlug').mockResolvedValue({ event: publicEvent });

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
            <MemoryRouter initialEntries={['/events/partial-sold-out-night']}>
              <Routes>
                <Route path="/events/:slug" element={<EventDetailPage />} />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    // Wait a microtask tick for React Query mock resolution
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const soldTierCard = container!.findByTestId('public-ticket-tier-t-sold');
    const openTierCard = container!.findByTestId('public-ticket-tier-t-open');
    expect(soldTierCard).toBeDefined();
    expect(openTierCard).toBeDefined();

    expect(soldTierCard!.textContent).toContain('Sold out');
    expect(
      soldTierCard!.findAll((el) => el.getAttribute('aria-label') === 'Increase Early Bird')
    ).toHaveLength(0);

    expect(openTierCard!.textContent).not.toContain('Sold out');
    expect(
      openTierCard!.findAll((el) => el.getAttribute('aria-label') === 'Increase General Admission')
    ).toHaveLength(1);
  });

  it('4. EventDetailPage hides Join Waitlist for a manually sold-out tier while keeping it available for an eligible auto-sold-out tier', async () => {
    const publicEvent: Event = {
      id: 'evt-detail-wl-1',
      slug: 'waitlist-visibility-night',
      organizerId: ownerUser.id,
      organizer: { id: ownerUser.id, name: ownerUser.name, avatarUrl: null },
      title: 'Waitlist Visibility Night',
      description: 'Tests public waitlist button gating',
      category: 'MUSIC',
      status: 'PUBLISHED',
      coverImageUrl: 'https://example.com/poster.jpg',
      venueName: 'Club Echo',
      venueAddress: '10 Echo Way',
      city: 'Brooklyn',
      country: 'United States',
      startAt: new Date(Date.now() + 86400000).toISOString(),
      endAt: new Date(Date.now() + 90000000).toISOString(),
      timezone: 'America/New_York',
      isFeatured: false,
      isSoldOut: false,
      minPriceInCents: 2500,
      currency: 'USD',
      ticketTiers: [
        {
          // Represents a manually sold-out tier serialized by the public API:
          // internal isManuallySoldOut is omitted, and waitlist joining is disallowed.
          id: 't-manual-so-wl',
          eventId: 'evt-detail-wl-1',
          name: 'VIP Table',
          priceInCents: 7500,
          displayPriceInCents: 8200,
          currency: 'USD',
          totalCapacity: 20,
          reservedQuantity: 0,
          soldQuantity: 4,
          remainingCapacity: 0,
          isSoldOut: true,
          isAvailable: false,
          minPerOrder: 1,
          maxPerOrder: 2,
          status: 'ACTIVE',
          isHidden: false,
          salesDisabled: false,
          waitlistEnabled: true,
          canJoinWaitlist: false,
        },
        {
          // Represents a genuinely capacity-exhausted tier eligible for waitlist.
          id: 't-auto-so-wl',
          eventId: 'evt-detail-wl-1',
          name: 'Early Bird',
          priceInCents: 2000,
          displayPriceInCents: 2300,
          currency: 'USD',
          totalCapacity: 30,
          reservedQuantity: 0,
          soldQuantity: 30,
          remainingCapacity: 0,
          isSoldOut: true,
          isAvailable: false,
          minPerOrder: 1,
          maxPerOrder: 4,
          status: 'SOLD_OUT',
          isHidden: false,
          salesDisabled: false,
          waitlistEnabled: true,
          canJoinWaitlist: true,
        },
        {
          id: 't-open-ga',
          eventId: 'evt-detail-wl-1',
          name: 'General Admission',
          priceInCents: 3000,
          displayPriceInCents: 3400,
          currency: 'USD',
          totalCapacity: 50,
          reservedQuantity: 0,
          soldQuantity: 10,
          remainingCapacity: 40,
          isSoldOut: false,
          isAvailable: true,
          minPerOrder: 1,
          maxPerOrder: 4,
          status: 'ACTIVE',
          isHidden: false,
          salesDisabled: false,
          waitlistEnabled: true,
          canJoinWaitlist: false,
        },
      ],
    };

    vi.spyOn(api.events, 'bySlug').mockResolvedValue({ event: publicEvent });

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
            <MemoryRouter initialEntries={['/events/waitlist-visibility-night']}>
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

    const manualSoldOutCard = container!.findByTestId('public-ticket-tier-t-manual-so-wl');
    const autoSoldOutCard = container!.findByTestId('public-ticket-tier-t-auto-so-wl');
    expect(manualSoldOutCard).toBeDefined();
    expect(autoSoldOutCard).toBeDefined();

    // Manually sold-out tier shows Sold out, but NO Join waitlist button
    expect(manualSoldOutCard!.textContent).toContain('Sold out');
    expect(
      manualSoldOutCard!.findAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('Join waitlist')
      )
    ).toHaveLength(0);

    // Automatically sold-out eligible tier retains its usable Join waitlist button
    expect(autoSoldOutCard!.textContent).toContain('Sold out');
    expect(
      autoSoldOutCard!.findAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('Join waitlist')
      )
    ).toHaveLength(1);
  });

  it('5. OrganizerDashboardPage shows the Sold Out button for a DRAFT event with a manually sold-out tier and lets the organizer reopen it', async () => {
    const draftWithManualTier = makeOrganizerEvent({
      id: 'evt-draft-tier-so',
      slug: 'draft-manual-tier',
      title: 'Draft With Manual Tier',
      status: 'DRAFT',
      isSoldOut: false,
      isManuallySoldOut: false,
      ticketTiers: [
        { ...tierGa, eventId: 'evt-draft-tier-so', isManuallySoldOut: false },
        { ...tierVip, eventId: 'evt-draft-tier-so', isManuallySoldOut: true },
      ],
    });
    const plainDraftEvent = makeOrganizerEvent({
      id: 'evt-draft-plain',
      slug: 'plain-draft',
      title: 'Plain Draft Event',
      status: 'DRAFT',
      isSoldOut: false,
      isManuallySoldOut: false,
      ticketTiers: [{ ...tierGa, eventId: 'evt-draft-plain', isManuallySoldOut: false }],
    });

    const reopenTierSpy = vi
      .spyOn(api.organizer, 'setTierManualSoldOut')
      .mockResolvedValue({
        tier: { ...tierVip, eventId: 'evt-draft-tier-so', isManuallySoldOut: false },
        event: {
          ...draftWithManualTier,
          ticketTiers: draftWithManualTier.ticketTiers.map((t) =>
            t.id === tierVip.id ? { ...t, isManuallySoldOut: false } : t
          ),
        },
        message: 'Sales reopened for "VIP Table".',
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
                initialStats={{ ...sampleStats, totalEvents: 2, publishedEvents: 0, draftEvents: 2 }}
                initialEvents={[draftWithManualTier, plainDraftEvent]}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    // Plain DRAFT event without any manual sold-out override does NOT show the Sold Out button
    expect(container!.findByTestId(`manage-sold-out-${plainDraftEvent.id}`)).toBeUndefined();

    // DRAFT event with a manually sold-out individual tier DOES show the consolidated Sold Out button
    const openBtn = container!.findByTestId(`manage-sold-out-${draftWithManualTier.id}`);
    expect(openBtn).toBeDefined();
    expect(openBtn!.textContent.trim()).toBe('Sold Out');

    await act(async () => {
      openBtn!.click();
    });

    // Modal allows reopening the manually sold-out tier while keeping "Mark as Sold Out" hidden in DRAFT
    expect(container!.findByTestId(`tier-mark-sold-out-${tierGa.id}`)).toBeUndefined();
    const reopenBtn = container!.findByTestId(`tier-reopen-${tierVip.id}`);
    expect(reopenBtn).toBeDefined();

    await act(async () => {
      reopenBtn!.click();
    });

    expect(reopenTierSpy).toHaveBeenCalledWith(draftWithManualTier.id, tierVip.id, false);
    expect(container!.findByTestId(`tier-status-badge-${tierVip.id}`)?.textContent.trim()).toBe(
      'Available'
    );
  });
});
