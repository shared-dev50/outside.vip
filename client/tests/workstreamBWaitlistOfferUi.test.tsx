import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventDetailPage } from '../src/pages/EventDetailPage';
import { JoinWaitlistDialog } from '../src/components/events/JoinWaitlistDialog';
import { AuthContext } from '../src/context/AuthContext';
import { api } from '../src/lib/api';
import { Event, TicketTier } from '../src/types';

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
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, Array<(e: any) => void>> = {};
  value = '';
  checked = false;
  disabled = false;
  type = '';

  constructor(tagName: string, ownerDocument: MiniDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = namespaceURI;
  }
  get nodeName() {
    return this.tagName;
  }
  get className() {
    return this.attributes.class || '';
  }
  set className(val: string) {
    this.attributes.class = val;
  }
  setAttribute(name: string, value: string) {
    const str = String(value);
    this.attributes[name] = str;
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = str;
    if (name === 'type') this.type = str;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name === 'disabled') this.disabled = false;
  }
  getAttribute(name: string): string | null {
    return name in this.attributes ? this.attributes[name] : null;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((l) => l !== fn);
  }
  dispatchEvent(event: MiniEvent) {
    event.target = event.target || this;
    let current: MiniElement | null = this;
    while (current) {
      event.currentTarget = current;
      const list = current.listeners[event.type] || [];
      for (const fn of [...list]) {
        fn(event);
      }
      if (!event.bubbles || event.propagationStopped) break;
      current = current.parentNode;
    }
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
  focus() {}
  blur() {}
  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const matches: MiniElement[] = [];
    if (predicate(this)) matches.push(this);
    for (const child of this.childNodes) {
      if (child instanceof MiniElement) {
        matches.push(...child.findAll(predicate));
      }
    }
    return matches;
  }
  findByTestId(testId: string): MiniElement | undefined {
    return this.findAll((el) => el.getAttribute('data-testid') === testId)[0];
  }
}

class MiniDocument extends MiniNode {
  documentElement: MiniElement;
  head: MiniElement;
  body: MiniElement;
  title = '';
  defaultView: any = null;
  activeElement: any = null;
  listeners: Record<string, Array<(e: any) => void>> = {};

  constructor() {
    super(9, null as unknown as MiniDocument);
    this.ownerDocument = this;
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
    return new MiniNode(11, this);
  }
  getElementById(id: string) {
    return this.body.findAll((el) => el.getAttribute('id') === id)[0] || null;
  }
  querySelectorAll() {
    return [];
  }
  querySelector(selector: string) {
    const attrMatch = selector.match(/^meta\[(property|name)="([^"]+)"\]$/);
    if (attrMatch) {
      const [, attr, value] = attrMatch;
      return this.head.findAll((el) => el.tagName === 'META' && el.getAttribute(attr) === value)[0] || null;
    }
    return null;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((l) => l !== fn);
  }
}

function makeSoldOutEvent(): Event {
  return {
    id: 'evt-wsb-ui-1',
    slug: 'sold-out-showcase',
    organizerId: 'org-1',
    organizer: { id: 'org-1', name: 'Sol Collective' },
    title: 'Sold Out Showcase',
    tagline: 'Exclusive drop',
    description: 'Warehouse night',
    category: 'MUSIC',
    status: 'PUBLISHED',
    coverImageUrl: 'https://example.com/poster.jpg',
    venueName: 'Warehouse 9',
    venueAddress: '9 Bogart St',
    city: 'Brooklyn',
    country: 'United States',
    startAt: new Date(Date.now() + 86_400_000).toISOString(),
    endAt: new Date(Date.now() + 90_000_000).toISOString(),
    timezone: 'America/New_York',
    isFeatured: false,
    isSoldOut: true,
    minPriceInCents: 4000,
    currency: 'USD',
    hasAccess: true,
    isPasswordProtected: false,
    ticketTiers: [
      {
        id: 'tier-so-1',
        eventId: 'evt-wsb-ui-1',
        name: 'VIP Pass',
        priceInCents: 4000,
        displayPriceInCents: 4400,
        currency: 'USD',
        totalCapacity: 50,
        reservedQuantity: 1,
        soldQuantity: 49,
        remainingCapacity: 0,
        minPerOrder: 2,
        maxPerOrder: 4,
        status: 'SOLD_OUT',
        isHidden: false,
        salesDisabled: false,
        waitlistEnabled: true,
        isAvailable: false,
      },
    ],
  };
}

describe('Workstream B: Frontend Waitlist Offer Claimability & Safe Decline UI', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;
  const origGlobals: Record<string, any> = {};

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    doc = new MiniDocument();
    container = doc.createElement('div');
    doc.body.appendChild(container);

    const mockWindow: any = {
      document: doc,
      location: {
        href: 'http://localhost:5173/events/sold-out-showcase',
        origin: 'http://localhost:5173',
        pathname: '/events/sold-out-showcase',
        search: '',
      },
      history: { replaceState: vi.fn(), pushState: vi.fn() },
      navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) }, userAgent: 'vitest' },
      sessionStorage: { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() },
      localStorage: { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      scrollTo: vi.fn(),
      HTMLElement: MiniElement,
      HTMLInputElement: MiniElement,
      HTMLTextAreaElement: MiniElement,
      HTMLSelectElement: MiniElement,
      HTMLIFrameElement: class {},
      Element: MiniElement,
      Node: MiniNode,
      Event: MiniEvent,
      MouseEvent: MiniEvent,
      CustomEvent: MiniEvent,
    };
    doc.defaultView = mockWindow;

    for (const key of [
      'window',
      'document',
      'HTMLElement',
      'HTMLInputElement',
      'HTMLTextAreaElement',
      'HTMLSelectElement',
      'HTMLIFrameElement',
      'Element',
      'Node',
      'Event',
      'MouseEvent',
      'CustomEvent',
      'sessionStorage',
      'localStorage',
    ]) {
      origGlobals[key] = (globalThis as any)[key];
    }
    (globalThis as any).window = mockWindow;
    (globalThis as any).document = doc;
    (globalThis as any).HTMLElement = MiniElement;
    (globalThis as any).HTMLInputElement = MiniElement;
    (globalThis as any).HTMLTextAreaElement = MiniElement;
    (globalThis as any).HTMLSelectElement = MiniElement;
    (globalThis as any).HTMLIFrameElement = mockWindow.HTMLIFrameElement;
    (globalThis as any).Element = MiniElement;
    (globalThis as any).Node = MiniNode;
    (globalThis as any).Event = MiniEvent;
    (globalThis as any).MouseEvent = MiniEvent;
    (globalThis as any).CustomEvent = MiniEvent;
    (globalThis as any).sessionStorage = mockWindow.sessionStorage;
    (globalThis as any).localStorage = mockWindow.localStorage;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.restoreAllMocks();
    for (const [key, value] of Object.entries(origGlobals)) {
      if (value === undefined) delete (globalThis as any)[key];
      else (globalThis as any)[key] = value;
    }
  });

  async function renderEventDetail() {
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
            <MemoryRouter initialEntries={['/events/sold-out-showcase']}>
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
  }

  it('keeps offer banner and checkout form accessible when inventory is sold out and displays buyer total', async () => {
    const soldOutEvent = makeSoldOutEvent();
    (globalThis as any).window.location.search = '?offerToken=wlot_valid_claim_token';

    vi.spyOn(api.events, 'bySlug').mockResolvedValue({ event: soldOutEvent });
    vi.spyOn(api.waitlist, 'lookupOffer').mockResolvedValue({
      valid: true,
      expired: false,
      status: 'PENDING',
      offer: {
        token: 'wlot_valid_claim_token',
        ticketTierId: 'tier-so-1',
        tierName: 'VIP Pass',
        quantity: 2,
        unitPriceInCents: 4000,
        ticketSubtotalInCents: 8000,
        totalInCents: 8942,
        currency: 'USD',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 25 * 60 * 1000).toISOString(),
        event: {
          id: soldOutEvent.id,
          slug: soldOutEvent.slug,
          title: soldOutEvent.title,
          startAt: soldOutEvent.startAt,
          venueName: soldOutEvent.venueName,
        },
        customerName: 'Jane Waitlist',
        customerEmail: 'jane@example.com',
      },
    });

    await renderEventDetail();

    const banner = container.findByTestId('waitlist-offer-banner');
    expect(banner).toBeDefined();
    expect(banner!.textContent).toContain('Exclusive Waitlist Ticket Offer');
    expect(banner!.textContent).toContain('VIP Pass');
    expect(container.findByTestId('waitlist-offer-total')!.textContent).toContain('$89.42');
    expect(container.findByTestId('waitlist-offer-claim-btn')).toBeDefined();

    // Checkout form is mounted for the active offer holder even though event.isSoldOut === true
    const form = container.findAll((el) => el.tagName === 'FORM')[0];
    expect(form).toBeDefined();
  });

  it('shows explicit decline confirmation without mutating on GET for both action=decline and legacy declineOffer URLs', async () => {
    const soldOutEvent = makeSoldOutEvent();

    for (const queryString of [
      '?offerToken=wlot_decline_tok_1&action=decline',
      '?declineOffer=wlot_decline_tok_1',
    ]) {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
        root = null;
      }
      vi.restoreAllMocks();
      (globalThis as any).window.location.search = queryString;

      vi.spyOn(api.events, 'bySlug').mockResolvedValue({ event: soldOutEvent });
      const lookupSpy = vi.spyOn(api.waitlist, 'lookupOffer').mockResolvedValue({
        valid: true,
        expired: false,
        status: 'PENDING',
        offer: {
          token: 'wlot_decline_tok_1',
          ticketTierId: 'tier-so-1',
          tierName: 'VIP Pass',
          quantity: 1,
          unitPriceInCents: 4000,
          totalInCents: 4471,
          currency: 'USD',
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
          event: {
            id: soldOutEvent.id,
            slug: soldOutEvent.slug,
            title: soldOutEvent.title,
            startAt: soldOutEvent.startAt,
            venueName: soldOutEvent.venueName,
          },
          customerName: 'Decliner Guest',
          customerEmail: 'decliner@example.com',
        },
      });
      const declineSpy = vi.spyOn(api.waitlist, 'declineOffer').mockResolvedValue({
        success: true,
        message: 'Offer declined. Thank you for notifying us.',
      });

      await renderEventDetail();

      // GET page load must NEVER invoke declineOffer automatically (scanner-safe!)
      expect(lookupSpy).toHaveBeenCalledWith('wlot_decline_tok_1');
      expect(declineSpy).not.toHaveBeenCalled();

      const confirmBox = container.findByTestId('waitlist-offer-decline-confirm');
      expect(confirmBox).toBeDefined();
      expect(confirmBox!.textContent).toContain('Decline this waitlist offer?');

      const confirmBtn = container.findByTestId('waitlist-offer-confirm-decline-btn');
      expect(confirmBtn).toBeDefined();
      await act(async () => {
        confirmBtn!.click();
      });

      expect(declineSpy).toHaveBeenCalledTimes(1);
      expect(declineSpy).toHaveBeenCalledWith('wlot_decline_tok_1');
      expect(container.textContent).toContain('Offer Declined');
    }
  });

  it('JoinWaitlistDialog respects minPerOrder and renders Offer Sent (never #0) when immediately offered', async () => {
    const tier: TicketTier = makeSoldOutEvent().ticketTiers[0]; // minPerOrder: 2, maxPerOrder: 4
    const joinSpy = vi.spyOn(api.waitlist, 'join').mockResolvedValue({
      entry: {
        id: 'ent-1',
        ticketTierId: tier.id,
        customerName: 'Instant Guest',
        customerEmail: 'instant@example.com',
        quantity: 2,
        status: 'OFFERED',
        position: null,
      },
      position: null,
      message: 'A ticket offer is available for you now! Please check your email to claim your tickets.',
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <JoinWaitlistDialog
          isOpen
          onClose={vi.fn()}
          tier={tier}
          eventSlug="sold-out-showcase"
          initialName="Instant Guest"
          initialEmail="instant@example.com"
          formatPrice={(c) => `$${((c || 0) / 100).toFixed(2)}`}
        />
      );
    });

    // Starts at minPerOrder = 2
    expect(container.textContent).toContain('Min 2, Max 4 per order');

    const form = container.findAll((el) => el.tagName === 'FORM')[0];
    expect(form).toBeDefined();
    await act(async () => {
      form.dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }));
    });

    expect(joinSpy).toHaveBeenCalledWith(
      'sold-out-showcase',
      expect.objectContaining({ quantity: 2 })
    );
    expect(container.textContent).toContain('Ticket Offer Ready!');
    expect(container.textContent).toContain('Offer Sent');
    expect(container.textContent).not.toContain('#0');
    expect(container.textContent).not.toContain('#null');
  });
});
