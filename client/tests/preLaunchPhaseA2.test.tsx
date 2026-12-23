import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventDetailPage } from '../src/pages/EventDetailPage';
import { PreLaunchUnsubscribePage } from '../src/pages/PreLaunchUnsubscribePage';
import { OrganizerPreLaunchWaitlistModal } from '../src/components/organizer/OrganizerPreLaunchWaitlistModal';
import { OrganizerDashboardPage } from '../src/pages/OrganizerDashboardPage';
import { AuthContext } from '../src/context/AuthContext';
import { api } from '../src/lib/api';
import {
  Event,
  OrganizerDashboardStats,
  OrganizerEventItem,
  OrganizerPreLaunchWaitlistResponse,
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
  selected = false;
  defaultSelected = false;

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

function setInputValue(el: MiniElement, value: string) {
  el.value = value;
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey ? (el as any)[propsKey] : null;
  if (reactProps?.onChange) {
    reactProps.onChange({ target: { value }, currentTarget: { value } });
  }
}

function submitForm(form: MiniElement) {
  const propsKey = Object.keys(form).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey ? (form as any)[propsKey] : null;
  if (reactProps?.onSubmit) {
    reactProps.onSubmit({ preventDefault: () => {} });
    return;
  }
  form.dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }));
}

function makeOwnerUser(): User {
  return {
    id: 'owner-a2',
    email: 'owner@outside.vip',
    name: 'Owner A2',
    role: 'ORGANIZER',
    emailVerified: true,
    organizer: {
      id: 'org-a2',
      displayName: 'Outside Studio',
      slug: 'outside-studio',
    },
  };
}

function makePreLaunchEvent(overrides: Partial<Event> = {}): Event {
  return {
    id: 'evt-pre-a2',
    slug: 'solstice-prelaunch',
    organizerId: 'owner-a2',
    organizer: { id: 'owner-a2', name: 'Owner A2', avatarUrl: null },
    title: 'Solstice Pre-launch',
    tagline: 'Preview event',
    description: 'Event description.',
    category: 'MUSIC',
    status: 'PRE_LAUNCH',
    isPreLaunch: true,
    showOnExplore: true,
    coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
    venueName: 'Grand Courtyard',
    venueAddress: '100 Main St',
    city: 'Austin',
    country: 'United States',
    startAt: '2026-12-20T20:00:00.000Z',
    endAt: '2026-12-21T02:00:00.000Z',
    timezone: 'America/Chicago',
    isSoldOut: false,
    isFeatured: false,
    minPriceInCents: 3500,
    currency: 'USD',
    ticketTiers: [
      {
        id: 'tier-1',
        eventId: 'evt-pre-a2',
        name: 'General Admission',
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
      },
    ],
    ...overrides,
  };
}

describe('Workstream A Phase A2: Frontend Registration, Unsubscribe & Organizer Broadcast UI', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;

  beforeEach(() => {
    const dom = setupDomGlobals();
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

  it('1. EventDetailPage renders event-wide name+email pre-launch form (no phone field) and submits cleanly', async () => {
    const evt = makePreLaunchEvent();
    vi.spyOn(api.events, 'bySlug').mockResolvedValue({ event: evt });
    const joinSpy = vi.spyOn(api.preLaunchWaitlist, 'join').mockResolvedValue({
      registered: true,
      alreadyRegistered: false,
      entry: {
        id: 'entry-1',
        status: 'ACTIVE',
        createdAt: new Date().toISOString(),
      },
      message: 'You are on the pre-launch notification list! Check your email for confirmation.',
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/events/solstice-prelaunch']}>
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

    const form = container!.findByTestId('pre-launch-registration-form');
    expect(form).toBeDefined();
    // Strictly NO phone input on pre-launch form
    expect(form!.findAll((el) => el.tagName === 'INPUT' && el.type === 'tel')).toHaveLength(0);
    expect(container!.textContent).toContain('does not reserve a ticket');

    const nameInput = container!.findByTestId('pre-launch-name-input')!;
    const emailInput = container!.findByTestId('pre-launch-email-input')!;
    await act(async () => {
      setInputValue(nameInput, 'Ada Lovelace');
      setInputValue(emailInput, 'ada@example.com');
    });

    await act(async () => {
      submitForm(form!);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(joinSpy).toHaveBeenCalledTimes(1);
    expect(joinSpy).toHaveBeenCalledWith(
      'solstice-prelaunch',
      { fullName: 'Ada Lovelace', email: 'ada@example.com' },
      undefined
    );
    expect(container!.findByTestId('pre-launch-registration-success')).toBeDefined();
  });

  it('2. PreLaunchUnsubscribePage inspects token read-only on load and confirms via POST on button click', async () => {
    const inspectSpy = vi.spyOn(api.preLaunchWaitlist, 'inspectUnsubscribe').mockResolvedValue({
      valid: true,
      status: 'ACTIVE',
      alreadyUnsubscribed: false,
      eventTitle: 'Solstice Pre-launch',
      eventSlug: 'solstice-prelaunch',
    });
    const confirmSpy = vi.spyOn(api.preLaunchWaitlist, 'confirmUnsubscribe').mockResolvedValue({
      unsubscribed: true,
      alreadyUnsubscribed: false,
      status: 'UNSUBSCRIBED',
      eventTitle: 'Solstice Pre-launch',
      eventSlug: 'solstice-prelaunch',
      message: 'You have been unsubscribed from pre-launch notifications for this event.',
    });

    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <MemoryRouter initialEntries={['/pre-launch/unsubscribe?token=abc.123']}>
          <Routes>
            <Route path="/pre-launch/unsubscribe" element={<PreLaunchUnsubscribePage />} />
          </Routes>
        </MemoryRouter>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(inspectSpy).toHaveBeenCalledWith('abc.123');
    expect(confirmSpy).not.toHaveBeenCalled();

    const confirmBtn = container!.findByTestId('confirm-pre-launch-unsubscribe-btn');
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(confirmSpy).toHaveBeenCalledWith('abc.123');
    expect(container!.findByTestId('unsubscribe-confirmed-msg')).toBeDefined();
  });

  it('3. OrganizerPreLaunchWaitlistModal separates registration vs EmailOutbox delivery status and triggers one-time broadcast', async () => {
    const response: OrganizerPreLaunchWaitlistResponse = {
      event: {
        id: 'evt-pre-a2',
        title: 'Solstice Pre-launch',
        slug: 'solstice-prelaunch',
        status: 'PUBLISHED',
      },
      summary: {
        totalEntries: 3,
        activeCount: 2,
        unsubscribedCount: 1,
        cancelledCount: 0,
      },
      broadcast: {
        status: 'NOT_STARTED',
        initiatedAt: null,
        initiatedByUserId: null,
        enqueuedAt: null,
        recipientCount: null,
        error: null,
        canTrigger: true,
      },
      delivery: {
        totalQueuedRecords: 0,
        queuedCount: 0,
        sentCount: 0,
        failedCount: 0,
        cancelledCount: 0,
      },
      entries: [
        {
          id: 'e1',
          fullName: 'Alice Fan',
          email: 'alice@example.com',
          status: 'ACTIVE',
          createdAt: '2026-12-01T12:00:00.000Z',
          launchEmailStatus: 'NOT_QUEUED',
          launchEmailAttempts: 0,
        },
        {
          id: 'e2',
          fullName: 'Carol OptOut',
          email: 'carol@example.com',
          status: 'UNSUBSCRIBED',
          createdAt: '2026-12-01T11:00:00.000Z',
          launchEmailStatus: 'NOT_QUEUED',
          launchEmailAttempts: 0,
        },
      ],
    };

    vi.spyOn(api.organizer, 'getPreLaunchWaitlist').mockResolvedValue(response);
    const notifySpy = vi.spyOn(api.organizer, 'notifyPreLaunchWaitlist').mockResolvedValue({
      broadcast: {
        status: 'ENQUEUED',
        initiatedAt: '2026-12-02T12:00:00.000Z',
        enqueuedAt: '2026-12-02T12:00:01.000Z',
        recipientCount: 2,
        enqueuedCount: 2,
      },
      message: 'Queued launch notification emails for 2 active registrant(s).',
    });

    const dashEvent: OrganizerEventItem = {
      ...makePreLaunchEvent({ status: 'PUBLISHED', isPreLaunch: false }),
      isSoldOut: false,
      ticketsSold: 0,
      totalCapacity: 100,
      revenueInCents: 0,
      revenueFormatted: '$0',
      isOwner: true,
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc}>
          <OrganizerPreLaunchWaitlistModal isOpen={true} onClose={() => {}} event={dashEvent} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(container!.findByTestId('pre-launch-active-count')?.textContent).toBe('2');
    expect(container!.findByTestId('pre-launch-sent-count')?.textContent).toBe('0');
    expect(container!.findByTestId('pre-launch-broadcast-status')?.textContent).toBe('Not Started');

    const triggerBtn = container!.findByTestId('trigger-notify-pre-launch-btn');
    expect(triggerBtn).toBeDefined();
    await act(async () => {
      triggerBtn!.click();
    });

    const confirmBtn = container!.findByTestId('confirm-notify-pre-launch-btn');
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith('evt-pre-a2');
  });

  it('4. OrganizerDashboardPage shows owner-only Pre-launch List button with active count badge and hides it from non-owner Event Admin', async () => {
    const owner = makeOwnerUser();
    const ownerEvt: OrganizerEventItem = {
      ...makePreLaunchEvent(),
      isSoldOut: false,
      ticketsSold: 0,
      totalCapacity: 100,
      revenueInCents: 0,
      revenueFormatted: '$0',
      isOwner: true,
      preLaunchWaitlistActiveCount: 7,
      preLaunchWaitlistTotalCount: 9,
      preLaunchBroadcastStatus: 'NOT_STARTED',
    };
    const assignedEvt: OrganizerEventItem = {
      ...makePreLaunchEvent({ id: 'evt-assigned-a2', organizerId: 'someone-else' }),
      isSoldOut: false,
      ticketsSold: 0,
      totalCapacity: 100,
      revenueInCents: 0,
      revenueFormatted: '$0',
      isOwner: false,
      accessRole: 'ADMIN',
    };

    const stats: OrganizerDashboardStats = {
      totalEvents: 2,
      publishedEvents: 0,
      preLaunchEvents: 2,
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
                initialEvents={[ownerEvt, assignedEvt]}
                initialStats={stats}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    const ownerBtn = container!.findByTestId('open-pre-launch-waitlist-evt-pre-a2');
    expect(ownerBtn).toBeDefined();
    expect(ownerBtn!.textContent).toContain('7');

    // Non-owner Event Admin row must NOT render owner-only Pre-launch List button
    expect(container!.findByTestId('open-pre-launch-waitlist-evt-assigned-a2')).toBeUndefined();
  });

  it('5. OrganizerPreLaunchWaitlistModal exposes Resume Failed Enqueue recovery button when ENQUEUE_FAILED', async () => {
    const failedResponse: OrganizerPreLaunchWaitlistResponse = {
      event: {
        id: 'evt-pre-a2',
        title: 'Solstice Pre-launch',
        slug: 'solstice-prelaunch',
        status: 'PUBLISHED',
      },
      summary: {
        totalEntries: 2,
        activeCount: 2,
        unsubscribedCount: 0,
        cancelledCount: 0,
      },
      broadcast: {
        status: 'ENQUEUE_FAILED',
        initiatedAt: '2026-12-02T12:00:00.000Z',
        initiatedByUserId: 'owner-a2',
        enqueuedAt: null,
        recipientCount: 2,
        error: 'Simulated DB timeout',
        canTrigger: false,
        canRecover: true,
      },
      delivery: {
        totalQueuedRecords: 1,
        queuedCount: 1,
        sentCount: 0,
        failedCount: 0,
        cancelledCount: 0,
      },
      entries: [],
    };

    vi.spyOn(api.organizer, 'getPreLaunchWaitlist').mockResolvedValue(failedResponse);
    const recoverSpy = vi.spyOn(api.organizer, 'recoverPreLaunchWaitlist').mockResolvedValue({
      broadcast: {
        status: 'ENQUEUED',
        initiatedAt: '2026-12-02T12:00:00.000Z',
        enqueuedAt: '2026-12-02T12:05:00.000Z',
        recipientCount: 2,
        enqueuedCount: 1,
        alreadyExistedCount: 1,
      },
      message: 'Resumed broadcast enqueueing and queued 1 remaining email(s).',
    });

    const dashEvent: OrganizerEventItem = {
      ...makePreLaunchEvent({ status: 'PUBLISHED', isPreLaunch: false }),
      isSoldOut: false,
      ticketsSold: 0,
      totalCapacity: 100,
      revenueInCents: 0,
      revenueFormatted: '$0',
      isOwner: true,
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc}>
          <OrganizerPreLaunchWaitlistModal isOpen={true} onClose={() => {}} event={dashEvent} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(container!.findByTestId('trigger-notify-pre-launch-btn')).toBeUndefined();
    const recoverBtn = container!.findByTestId('recover-notify-pre-launch-btn');
    expect(recoverBtn).toBeDefined();

    await act(async () => {
      recoverBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(recoverSpy).toHaveBeenCalledTimes(1);
    expect(recoverSpy).toHaveBeenCalledWith('evt-pre-a2');
  });
});
