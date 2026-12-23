import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CreateEventPage } from '../src/pages/CreateEventPage';
import { PreLaunchUnsubscribePage } from '../src/pages/PreLaunchUnsubscribePage';
import { OrganizerPreLaunchWaitlistModal } from '../src/components/organizer/OrganizerPreLaunchWaitlistModal';
import { AuthContext } from '../src/context/AuthContext';
import { api, getActiveCsrfToken, setActiveCsrfToken } from '../src/lib/api';
import { OrganizerEventItem, User } from '../src/types';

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
  checked = false;
  disabled = false;
  type = '';
  href = '';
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
    if (name === 'value') this.value = str;
    if (name === 'type') this.type = str;
    if (name === 'disabled') this.disabled = true;
    if (name === 'checked') this.checked = true;
    if (name === 'href') this.href = str;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name === 'disabled') this.disabled = false;
    if (name === 'checked') this.checked = false;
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
    const ev = new MiniEvent('click');
    this.dispatchEvent(ev);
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
  findByTestId(id: string): MiniElement | undefined {
    return this.findAll((el) => el.getAttribute('data-testid') === id)[0];
  }
}

class MiniDocument extends MiniNode {
  defaultView: any = null;
  activeElement: any = null;
  visibilityState = 'visible';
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
  getElementById(id: string) {
    return this.body.findAll((el) => el.getAttribute('id') === id)[0] || null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

function makeOwnerUser(): User {
  return {
    id: 'owner-a4',
    email: 'owner-a4@outside.vip',
    name: 'Phase A4 Owner',
    role: 'ORGANIZER',
    emailVerified: true,
  };
}

function makeDraftEvent(overrides: Partial<OrganizerEventItem> = {}): OrganizerEventItem {
  return {
    id: 'evt-draft-a4',
    organizerId: 'owner-a4',
    organizer: { id: 'owner-a4', name: 'Phase A4 Owner' },
    slug: 'draft-a4-event',
    title: 'Draft A4 Event',
    description: 'Draft description',
    category: 'MUSIC',
    coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
    venueName: 'Studio Hall',
    venueAddress: '100 Studio Ave',
    city: 'Miami',
    country: 'United States',
    startAt: new Date(Date.now() + 86_400_000 * 14).toISOString(),
    endAt: new Date(Date.now() + 86_400_000 * 14 + 14_400_000).toISOString(),
    timezone: 'America/New_York',
    status: 'DRAFT',
    isPreLaunch: false,
    showOnExplore: true, // Even if a legacy Draft had true in DB, UI must stay consistent (OFF -> false)
    hideGuestCount: false,
    isPasswordProtected: false,
    isFeatured: false,
    isOwner: true,
    accessRole: 'OWNER',
    permissions: null,
    totalCapacity: 100,
    ticketsSold: 0,
    revenueInCents: 0,
    revenueFormatted: '$0.00',
    ticketTiers: [
      {
        id: 'tier-a4-1',
        eventId: 'evt-draft-a4',
        name: 'General Admission',
        priceInCents: 2500,
        currency: 'USD',
        totalCapacity: 100,
        soldQuantity: 0,
        reservedQuantity: 0,
        minPerOrder: 1,
        maxPerOrder: 4,
        status: 'ACTIVE',
        isHidden: false,
        salesDisabled: false,
      },
    ],
    ...overrides,
  };
}

describe('Workstream A Phase A4: Frontend Hardening (C-3 CSRF, C-4 Show on Explore, C-1 Stale Lease UI)', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    doc = new MiniDocument();
    container = doc.createElement('div');
    doc.body.appendChild(container);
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
      navigator: { userAgent: 'vitest', clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
      location: { origin: 'https://outside.vip', href: 'https://outside.vip/' },
      sessionStorage: makeStorage(),
      localStorage: makeStorage(),
      history: { replaceState: vi.fn(), pushState: vi.fn() },
      HTMLElement: MiniElement,
      HTMLInputElement: MiniElement,
      HTMLTextAreaElement: MiniElement,
      HTMLSelectElement: MiniElement,
      HTMLIFrameElement: MiniElement,
      Element: MiniElement,
      Node: MiniNode,
      Event: MiniEvent,
      MouseEvent: MiniEvent,
      CustomEvent: MiniEvent,
      getComputedStyle: () => ({}),
      requestAnimationFrame: (cb: any) => setTimeout(cb, 0),
      cancelAnimationFrame: (id: any) => clearTimeout(id),
      scrollTo: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    doc.defaultView = win;
    (globalThis as any).window = win;
    (globalThis as any).document = doc;
    (globalThis as any).HTMLElement = MiniElement;
    (globalThis as any).HTMLInputElement = MiniElement;
    (globalThis as any).HTMLTextAreaElement = MiniElement;
    (globalThis as any).HTMLSelectElement = MiniElement;
    (globalThis as any).HTMLIFrameElement = MiniElement;
    (globalThis as any).Element = MiniElement;
    (globalThis as any).Node = MiniNode;
    (globalThis as any).Event = MiniEvent;
    (globalThis as any).sessionStorage = win.sessionStorage;
    (globalThis as any).localStorage = win.localStorage;
    originalFetch = globalThis.fetch;
    setActiveCsrfToken(null);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    globalThis.fetch = originalFetch;
    setActiveCsrfToken(null);
    vi.restoreAllMocks();
  });

  it('1. C-4 + UX Refinement: CreateEventPage Show on Explore toggle matches Announce submission (default true, keeps Save Draft private)', async () => {
    const owner = makeOwnerUser();
    const draft = makeDraftEvent({ showOnExplore: false });
    vi.spyOn(api.organizer, 'getEvent').mockResolvedValue({ event: draft });
    const updateSpy = vi.spyOn(api.organizer, 'updateEvent').mockResolvedValue({
      event: { ...draft, status: 'PRE_LAUNCH', isPreLaunch: true, showOnExplore: true },
    } as any);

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
            <MemoryRouter initialEntries={['/organizer/events/evt-draft-a4/edit']}>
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

    // Navigate to Step 4 to inspect Show on Explore toggle (defaults ON for Announce)
    const step4Btn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Discovery Preview')
    )[0];
    await act(async () => {
      step4Btn.click();
    });

    const toggle = container.findByTestId('show-on-explore-toggle')!;
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(true);

    // Click Announce Event -> submitted showOnExplore MUST match toggle (true)!
    const announceBtn = container.findByTestId('header-pre-launch-btn')!;
    expect(announceBtn.textContent).toContain('Announce Event');
    await act(async () => {
      announceBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const submittedPayload = updateSpy.mock.calls[0][1] as any;
    expect(submittedPayload.status).toBe('PRE_LAUNCH');
    expect(submittedPayload.showOnExplore).toBe(true);
  });

  it('2. C-3: Direct-link PreLaunchUnsubscribePage auto-hydrates CSRF on 403 CSRF_TOKEN_MISSING and retries once cleanly', async () => {
    const fetchCalls: Array<{ url: string; method: string; csrfHeader: string | null }> = [];
    let postAttempt = 0;

    globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      const headers = (init?.headers || {}) as Record<string, string>;
      const csrfHeader = headers['X-CSRF-Token'] || headers['x-csrf-token'] || null;
      fetchCalls.push({ url, method, csrfHeader });

      // 1. Initial GET inspect without X-CSRF-Token header (simulating edge race)
      if (url.includes('/pre-launch-waitlist/unsubscribe?token=') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            success: true,
            data: {
              valid: true,
              status: 'ACTIVE',
              alreadyUnsubscribed: false,
              eventTitle: 'Direct Link Event',
              eventSlug: 'direct-link-event',
            },
          }),
        } as any;
      }

      // 2. First POST fails with 403 CSRF_TOKEN_MISSING; retry with hydrated token succeeds
      if (url.includes('/pre-launch-waitlist/unsubscribe') && method === 'POST') {
        postAttempt += 1;
        if (postAttempt === 1) {
          expect(csrfHeader).toBeNull();
          return {
            ok: false,
            status: 403,
            headers: new Headers(),
            json: async () => ({
              success: false,
              error: {
                statusCode: 403,
                code: 'CSRF_TOKEN_MISSING',
                message: 'Missing CSRF token header',
              },
            }),
          } as any;
        }
        expect(csrfHeader).toBe('hydrated_csrf_token_123');
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            success: true,
            data: {
              unsubscribed: true,
              alreadyUnsubscribed: false,
              status: 'UNSUBSCRIBED',
              eventTitle: 'Direct Link Event',
              eventSlug: 'direct-link-event',
              message: 'You have been unsubscribed from pre-launch notifications for this event.',
            },
          }),
        } as any;
      }

      // 3. Automatic CSRF hydration via /auth/me
      if (url.includes('/auth/me') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-csrf-token': 'hydrated_csrf_token_123' }),
          json: async () => ({
            success: true,
            data: { user: makeOwnerUser(), csrfToken: 'hydrated_csrf_token_123' },
          }),
        } as any;
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as any;

    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <MemoryRouter initialEntries={['/pre-launch/unsubscribe?token=abc.def']}>
          <Routes>
            <Route path="/pre-launch/unsubscribe" element={<PreLaunchUnsubscribePage />} />
          </Routes>
        </MemoryRouter>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const confirmBtn = container.findByTestId('confirm-pre-launch-unsubscribe-btn')!;
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(postAttempt).toBe(2);
    expect(getActiveCsrfToken()).toBe('hydrated_csrf_token_123');
    expect(container.findByTestId('unsubscribe-confirmed-msg')).toBeDefined();
  });

  it('3. C-1: OrganizerPreLaunchWaitlistModal surfaces stale ENQUEUEING recovery button and messaging', async () => {
    const ev = makeDraftEvent({ status: 'PUBLISHED', isPreLaunch: false });
    vi.spyOn(api.organizer, 'getPreLaunchWaitlist').mockResolvedValue({
      event: { id: ev.id, title: ev.title, slug: ev.slug, status: 'PUBLISHED' },
      summary: { totalEntries: 5, activeCount: 5, unsubscribedCount: 0, cancelledCount: 0 },
      broadcast: {
        status: 'ENQUEUEING',
        initiatedAt: new Date(Date.now() - 300_000).toISOString(),
        initiatedByUserId: 'owner-a4',
        enqueuedAt: null,
        leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        isStaleEnqueueing: true,
        recipientCount: 5,
        error: null,
        canTrigger: false,
        canRecover: true,
      },
      delivery: {
        totalQueuedRecords: 2,
        queuedCount: 2,
        sentCount: 0,
        failedCount: 0,
        cancelledCount: 0,
      },
      pagination: { total: 5, limit: 100, offset: 0, hasMore: false },
      entries: [],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc}>
          <OrganizerPreLaunchWaitlistModal isOpen={true} onClose={vi.fn()} event={ev} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(container.textContent).toContain('stalled after its lease expired');
    expect(container.findByTestId('recover-notify-pre-launch-btn')).toBeDefined();
  });
});
