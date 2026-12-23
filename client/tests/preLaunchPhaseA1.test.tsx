import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventCard } from '../src/components/events/EventCard';
import { PosterCard } from '../src/components/home/PosterCard';
import { TicketTierEditorSection } from '../src/components/events/TicketTierEditorSection';
import { EventDetailPage } from '../src/pages/EventDetailPage';
import { CreateEventPage } from '../src/pages/CreateEventPage';
import { OrganizerDashboardPage } from '../src/pages/OrganizerDashboardPage';
import { AuthContext } from '../src/context/AuthContext';
import { api } from '../src/lib/api';
import { formatDiscoveryPriceLabel } from '../src/lib/fees';
import { resolveOrganizerEventUiPermissions } from '../src/lib/eventPermissions';
import { createEmptyTicketTier } from '../src/lib/ticketCreation';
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
    if (val) this.appendChild(new MiniText(String(val), this.ownerDocument));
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
  get options() {
    return this.findAll((el) => el.tagName === 'OPTION');
  }
  selected = false;
  defaultSelected = false;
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
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.delete(c));
        this.className = Array.from(set).join(' ');
      },
      contains: (c: string) => this.className.split(/\s+/).includes(c),
    };
  }
  setAttribute(name: string, val: string) {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === 'id') this.id = str;
    if (name === 'type') this.type = str;
    if (name === 'name') this.name = str;
    if (name === 'value') this.value = str;
    if (name === 'disabled') this.disabled = true;
    if (name === 'checked') this.checked = true;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
    if (name === 'checked') this.checked = false;
  }
  getAttribute(name: string) {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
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
      const set = curr.listeners?.get(evt.type) as Set<(e: any) => void> | undefined;
      if (set) {
        for (const fn of Array.from(set)) fn(evt);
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
  const makeStorage = () => {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      setItem: (k: string, v: string) => map.set(k, String(v)),
      removeItem: (k: string) => map.delete(k),
      clear: () => map.clear(),
    };
  };
  const win: any = {
    document: doc,
    location: { href: 'http://localhost:5173/', pathname: '/', search: '', hash: '', origin: 'http://localhost:5173' },
    navigator: { userAgent: 'vitest', clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    sessionStorage: makeStorage(),
    localStorage: makeStorage(),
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
    HTMLIFrameElement: MiniElement,
    Node: MiniNode,
    getComputedStyle: () => ({}),
    requestAnimationFrame: (cb: any) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: any) => clearTimeout(id),
  };
  doc.defaultView = win;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  Object.defineProperty(globalThis, 'navigator', {
    value: win.navigator,
    configurable: true,
  });
  (globalThis as any).sessionStorage = win.sessionStorage;
  (globalThis as any).localStorage = win.localStorage;
  (globalThis as any).HTMLElement = MiniElement;
  (globalThis as any).HTMLInputElement = MiniElement;
  (globalThis as any).HTMLTextAreaElement = MiniElement;
  (globalThis as any).HTMLSelectElement = MiniElement;
  (globalThis as any).HTMLIFrameElement = MiniElement;
  (globalThis as any).Element = MiniElement;
  (globalThis as any).Node = MiniNode;
  (globalThis as any).Event = MiniEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  return { doc, win };
}

function makeOwnerUser(): User {
  return {
    id: 'user-owner-1',
    email: 'owner@outside.vip',
    name: 'Owner User',
    role: 'ORGANIZER',
    emailVerified: true,
    organizer: {
      id: 'org-1',
      displayName: 'Outside Studio',
      slug: 'outside-studio',
    },
  };
}

function makePreLaunchEvent(overrides: Partial<Event> = {}): Event {
  return {
    id: 'evt-pre-1',
    slug: 'midnight-rooftop-preview',
    organizerId: 'user-owner-1',
    organizer: {
      id: 'user-owner-1',
      name: 'Owner User',
      avatarUrl: null,
    },
    title: 'Midnight Rooftop Preview',
    tagline: 'Exclusive preview night',
    description: 'Event details visible during Pre-launch.',
    category: 'MUSIC',
    status: 'PRE_LAUNCH',
    isPreLaunch: true,
    showOnExplore: true,
    coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
    venueName: 'Skyline Terrace',
    venueAddress: '100 Cloud Ave',
    city: 'Los Angeles',
    country: 'United States',
    startAt: '2026-12-20T20:00:00.000Z',
    endAt: '2026-12-21T02:00:00.000Z',
    timezone: 'America/Los_Angeles',
    isSoldOut: false,
    isFeatured: false,
    minPriceInCents: 3500,
    currency: 'USD',
    ticketTiers: [
      {
        id: 'tier-ga',
        eventId: 'evt-pre-1',
        name: 'General Admission',
        description: 'Standing access',
        priceInCents: 3500,
        displayPriceInCents: 3850,
        currency: 'USD',
        totalCapacity: 100,
        soldQuantity: 0,
        reservedQuantity: 0,
        remainingCapacity: 100,
        minPerOrder: 1,
        maxPerOrder: 4,
        status: 'ACTIVE',
        isAvailable: false,
        isSoldOut: false,
        waitlistEnabled: true,
      },
    ],
    ...overrides,
  };
}

describe('Workstream A Phase A1: Frontend Pre-launch UI & Controls', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;
  let dom: { doc: MiniDocument; win: any } | null = null;

  beforeEach(() => {
    dom = setupDomGlobals();
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.restoreAllMocks();
  });

  it('1. Discovery helpers, EventCard, and PosterCard render Pre-launch badge and Coming Soon (never Sold Out)', () => {
    const preLaunchEvt = makePreLaunchEvent();

    expect(formatDiscoveryPriceLabel(preLaunchEvt)).toBe('Coming Soon');

    const cardHtml = renderToStaticMarkup(
      <MemoryRouter>
        <EventCard event={preLaunchEvt} />
      </MemoryRouter>
    );
    expect(cardHtml).toContain('Pre-launch');
    expect(cardHtml).toContain('Coming Soon');
    expect(cardHtml).toContain('Preview Event');
    expect(cardHtml).not.toContain('Sold Out');

    const posterHtml = renderToStaticMarkup(
      <MemoryRouter>
        <PosterCard event={preLaunchEvt} />
      </MemoryRouter>
    );
    expect(posterHtml).toContain('Pre-launch');
    expect(posterHtml).toContain('Coming Soon');
    expect(posterHtml).not.toContain('Sold Out');

    // Manual sold-out permission must be disabled for PRE_LAUNCH
    const perms = resolveOrganizerEventUiPermissions(
      { id: 'evt-pre-1', organizerId: 'user-owner-1', isOwner: true, status: 'PRE_LAUNCH' },
      makeOwnerUser()
    );
    expect(perms.canManageSoldOut).toBe(false);
  });

  it('2. TicketTierEditorSection displays current maximum sellable capacity helper copy', () => {
    const tier = createEmptyTicketTier();
    const html = renderToStaticMarkup(
      <TicketTierEditorSection
        ticketTiers={[tier]}
        tierErrors={{}}
        timezone="America/Los_Angeles"
        onAddTier={() => {}}
        onRemoveTier={() => {}}
        onUpdateTier={() => {}}
      />
    );
    expect(html).toContain('Current maximum sellable capacity for this tier');
  });

  it('3. EventDetailPage renders read-only tier preview, disclaimer banner, and hides checkout & waitlist for PRE_LAUNCH', async () => {
    const preLaunchEvt = makePreLaunchEvent();
    vi.spyOn(api.events, 'bySlug').mockResolvedValue({ event: preLaunchEvt });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/events/midnight-rooftop-preview']}>
            <Routes>
              <Route path="/events/:slug" element={<EventDetailPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const banner = container!.findByTestId('event-pre-launch-banner');
    expect(banner).toBeDefined();
    expect(banner!.textContent).toContain('Tickets Coming Soon');
    expect(banner!.textContent).toContain('may change before sales open');

    const tierCard = container!.findByTestId('public-ticket-tier-tier-ga');
    expect(tierCard).toBeDefined();
    expect(tierCard!.textContent).toContain('General Admission');
    expect(tierCard!.textContent).toContain('Preview');

    // No Sold Out banner, no checkout form, no Join waitlist button
    expect(container!.findByTestId('event-sold-out-banner')).toBeUndefined();
    const fullText = container!.textContent;
    expect(fullText).not.toContain('Join waitlist');
    expect(fullText).not.toContain('Continue to payment');
  });

  it('4. OrganizerDashboardPage shows Pre-launch filter/badge and Open Ticket Sales modal submits tierOverrides', async () => {
    const owner = makeOwnerUser();
    const publishSpy = vi.spyOn(api.organizer, 'publishEvent').mockResolvedValue({
      event: makePreLaunchEvent({ status: 'PUBLISHED', isPreLaunch: false }),
      message: 'Event published!',
    });

    const dashboardEvent: OrganizerEventItem = {
      ...makePreLaunchEvent(),
      isSoldOut: false,
      ticketsSold: 0,
      totalCapacity: 100,
      revenueInCents: 0,
      revenueFormatted: '$0',
      organizerId: owner.id,
      isOwner: true,
      ticketTiers: [
        {
          id: 'tier-ga',
          eventId: 'evt-pre-1',
          name: 'General Admission',
          priceInCents: 3500,
          currency: 'USD',
          totalCapacity: 100,
          soldQuantity: 0,
          reservedQuantity: 0,
          minPerOrder: 1,
          maxPerOrder: 4,
          status: 'ACTIVE',
          salesDisabled: false,
        },
      ],
    };

    const stats: OrganizerDashboardStats = {
      totalEvents: 1,
      publishedEvents: 0,
      preLaunchEvents: 1,
      draftEvents: 0,
      ticketsSold: 0,
      grossRevenueInCents: 0,
      grossRevenueFormatted: '$0',
      currency: 'USD',
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc}>
          <AuthContext.Provider
            value={{
              user: owner,
              isLoading: false,
              login: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              refreshUser: vi.fn(),
              clearSessionState: vi.fn(),
            } as any}
          >
            <MemoryRouter>
              <OrganizerDashboardPage
                initialUser={owner}
                initialIsLoading={false}
                initialEvents={[dashboardEvent]}
                initialStats={stats}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    expect(container!.textContent).toContain('Pre-launch (1)');
    expect(container!.textContent).toContain('Open Sales');

    // Click "Open Sales" button to open the Open Ticket Sales modal
    const openSalesBtn = container!.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open Sales'
    )[0];
    expect(openSalesBtn).toBeDefined();

    await act(async () => {
      openSalesBtn.click();
    });

    const modal = container!.findByTestId('open-ticket-sales-modal');
    expect(modal).toBeDefined();
    expect(modal!.textContent).toContain('current total maximum sellable capacity');

    // Confirm Publish & Open Sales
    const confirmBtn = container!.findByTestId('confirm-open-sales-btn');
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledWith('evt-pre-1', {
      tierOverrides: [
        {
          tierId: 'tier-ga',
          totalCapacity: 100,
          salesDisabled: false,
        },
      ],
    });
  });

  it('5. CreateEventPage exposes Announce Event for DRAFT, defaults Show on Explore ON for announcement while keeping drafts private, and preserves PRE_LAUNCH visibility', async () => {
    const owner = makeOwnerUser();
    const draftEvent = makePreLaunchEvent({
      id: 'evt-draft-1',
      status: 'DRAFT',
      isPreLaunch: false,
      showOnExplore: false,
    });
    vi.spyOn(api.organizer, 'getEvent').mockResolvedValue({ event: draftEvent });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc}>
          <AuthContext.Provider
            value={{
              user: owner,
              isLoading: false,
              login: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              refreshUser: vi.fn(),
              clearSessionState: vi.fn(),
            } as any}
          >
            <MemoryRouter initialEntries={['/organizer/events/evt-draft-1/edit']}>
              <Routes>
                <Route
                  path="/organizer/events/:id/edit"
                  element={<CreateEventPage initialUser={owner} initialIsLoading={false} />}
                />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Header should expose Announce Event button for DRAFT
    const announceHeaderBtn = container!.findByTestId('header-pre-launch-btn');
    expect(announceHeaderBtn).toBeDefined();
    expect(announceHeaderBtn!.textContent).toContain('Announce Event');

    // Navigate to Step 4 (Discovery Preview) via wizard step button
    const step4Btn = container!.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Discovery Preview')
    )[0];
    expect(step4Btn).toBeDefined();
    await act(async () => {
      step4Btn.click();
    });

    const toggleInDraft = container!.findByTestId('show-on-explore-toggle');
    expect(toggleInDraft).toBeDefined();
    expect(toggleInDraft!.disabled).toBe(false);
    expect(toggleInDraft!.checked).toBe(true);
    expect(container!.textContent).toContain('Draft events always remain private');

    // Now render an existing PRE_LAUNCH event -> toggle preserves persisted false/true & public link banner is visible
    await act(async () => {
      root!.unmount();
      root = null;
    });
    vi.spyOn(api.organizer, 'getEvent').mockResolvedValue({ event: makePreLaunchEvent() });
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc2}>
          <AuthContext.Provider
            value={{
              user: owner,
              isLoading: false,
              login: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
              refreshUser: vi.fn(),
              clearSessionState: vi.fn(),
            } as any}
          >
            <MemoryRouter initialEntries={['/organizer/events/evt-pre-1/edit']}>
              <Routes>
                <Route
                  path="/organizer/events/:id/edit"
                  element={<CreateEventPage initialUser={owner} initialIsLoading={false} />}
                />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const step4Btn2 = container!.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Discovery Preview')
    )[0];
    await act(async () => {
      step4Btn2.click();
    });

    const toggleInPreLaunch = container!.findByTestId('show-on-explore-toggle');
    expect(toggleInPreLaunch).toBeDefined();
    expect(toggleInPreLaunch!.disabled).toBe(false);
    expect(container!.findByTestId('pre-launch-public-link-banner')).toBeDefined();
  });
});
