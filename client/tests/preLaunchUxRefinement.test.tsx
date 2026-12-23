import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CreateEventPage } from '../src/pages/CreateEventPage';
import { EventPreviewPage } from '../src/pages/EventPreviewPage';
import { OrganizerDashboardPage } from '../src/pages/OrganizerDashboardPage';
import { AuthContext } from '../src/context/AuthContext';
import { api } from '../src/lib/api';
import { OrganizerDashboardStats, OrganizerEventItem, User } from '../src/types';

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
    if (this.tagName === 'INPUT' && this.type === 'checkbox') {
      this.checked = !this.checked;
    }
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
}

function setInputValue(el: MiniElement, value: string) {
  el.value = value;
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey ? (el as any)[propsKey] : null;
  if (reactProps?.onChange) {
    reactProps.onChange({ target: { value }, currentTarget: { value } });
  } else {
    el.dispatchEvent(new MiniEvent('input'));
    el.dispatchEvent(new MiniEvent('change'));
  }
}

function makeOwnerUser(): User {
  return {
    id: 'owner-ux',
    email: 'owner-ux@outside.vip',
    name: 'UX Owner',
    role: 'ORGANIZER',
    emailVerified: true,
  };
}

function makeBaseEvent(overrides: Partial<OrganizerEventItem> = {}): OrganizerEventItem {
  return {
    id: 'evt-ux-1',
    organizerId: 'owner-ux',
    organizer: { id: 'owner-ux', name: 'UX Owner' },
    slug: 'ux-event-1',
    title: 'UX Refinement Showcase',
    description: 'Showcase description',
    category: 'MUSIC',
    coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
    venueName: 'Grand Hall',
    venueAddress: '100 Main St',
    city: 'Miami',
    country: 'United States',
    startAt: new Date(Date.now() + 86_400_000 * 14).toISOString(),
    endAt: new Date(Date.now() + 86_400_000 * 14 + 14_400_000).toISOString(),
    timezone: 'America/New_York',
    status: 'PRE_LAUNCH',
    isPreLaunch: true,
    showOnExplore: true,
    hideGuestCount: false,
    isPasswordProtected: false,
    isFeatured: false,
    isOwner: true,
    accessRole: 'OWNER',
    permissions: null,
    totalCapacity: 150,
    ticketsSold: 0,
    revenueInCents: 0,
    revenueFormatted: '$0.00',
    preLaunchBroadcastStatus: 'NOT_STARTED',
    preLaunchWaitlistActiveCount: 42,
    preLaunchWaitlistTotalCount: 45,
    ticketTiers: [
      {
        id: 'tier-ga',
        eventId: 'evt-ux-1',
        name: 'General Admission',
        priceInCents: 0,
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
      {
        id: 'tier-vip',
        eventId: 'evt-ux-1',
        name: 'VIP Pass',
        priceInCents: 0,
        currency: 'USD',
        totalCapacity: 50,
        soldQuantity: 0,
        reservedQuantity: 0,
        minPerOrder: 1,
        maxPerOrder: 2,
        status: 'ACTIVE',
        isHidden: false,
        salesDisabled: false,
      },
    ],
    ...overrides,
  };
}

describe('Workstream A: Organizer UX Refinement (Announce Event, Discover Defaults & Unified Open Sales)', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;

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

  it('1. Announce Event labels & visibility: Save Draft stays showOnExplore=false, Announce supports opt-out (false) & preserves PRE_LAUNCH edits', async () => {
    const owner = makeOwnerUser();
    const draft = makeBaseEvent({
      status: 'DRAFT',
      isPreLaunch: false,
      showOnExplore: false,
    });
    vi.spyOn(api.organizer, 'getEvent').mockResolvedValue({ event: draft });
    const updateSpy = vi.spyOn(api.organizer, 'updateEvent').mockImplementation(async (_id, p) => ({
      event: { ...draft, ...p },
    }));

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
            <MemoryRouter initialEntries={['/organizer/events/evt-ux-1/edit']}>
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

    // Header shows Announce Event (never Launch Pre-launch)
    const headerAnnounce = container.findByTestId('header-pre-launch-btn')!;
    expect(headerAnnounce.textContent).toContain('Announce Event');
    expect(container.textContent).not.toContain('Launch Pre-launch');

    // Step 4 shows Announce Event & Show on Explore defaulting to true
    const step4Btn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Discovery Preview')
    )[0];
    await act(async () => {
      step4Btn.click();
    });
    const step4Announce = container.findByTestId('launch-pre-launch-btn')!;
    expect(step4Announce.textContent).toContain('Announce Event');

    const toggle = container.findByTestId('show-on-explore-toggle')!;
    expect(toggle.checked).toBe(true);

    // Save Draft even while toggle=true MUST send showOnExplore=false
    const saveDraftBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save Draft'
    )[0];
    await act(async () => {
      saveDraftBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(updateSpy.mock.calls[0][1].status).toBe('DRAFT');
    expect(updateSpy.mock.calls[0][1].showOnExplore).toBe(false);

    // Turn off Show on Explore and click Announce Event -> sends status='PRE_LAUNCH', showOnExplore=false
    await act(async () => {
      toggle.click();
    });
    expect(toggle.checked).toBe(false);

    await act(async () => {
      step4Announce.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(updateSpy.mock.calls[1][1].status).toBe('PRE_LAUNCH');
    expect(updateSpy.mock.calls[1][1].showOnExplore).toBe(false);
    expect(container.textContent).toContain('Event announced!');
  });

  it('2. CreateEventPage Header & Step 4 Publish & Open Sales open shared OpenTicketSalesModal, save unsaved edits as PRE_LAUNCH, send tierOverrides & notify opt-in, and cancel safely', async () => {
    const owner = makeOwnerUser();
    const preLaunchEv = makeBaseEvent({ status: 'PRE_LAUNCH', isPreLaunch: true });
    vi.spyOn(api.organizer, 'getEvent').mockResolvedValue({ event: preLaunchEv });
    const updateSpy = vi.spyOn(api.organizer, 'updateEvent').mockResolvedValue({
      event: preLaunchEv,
    } as any);
    const publishSpy = vi.spyOn(api.organizer, 'publishEvent').mockResolvedValue({
      event: { ...preLaunchEv, status: 'PUBLISHED', isPreLaunch: false },
      message: 'Event published!',
    });
    const notifySpy = vi.spyOn(api.organizer, 'notifyPreLaunchWaitlist').mockResolvedValue({
      broadcast: {
        status: 'ENQUEUED',
        initiatedAt: new Date().toISOString(),
        enqueuedAt: new Date().toISOString(),
        recipientCount: 42,
        enqueuedCount: 42,
      },
      message: 'Queued launch notification emails for 42 active registrant(s).',
    });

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
            <MemoryRouter initialEntries={['/organizer/events/evt-ux-1/edit']}>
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

    // Make an unsaved edit (toggle Hide Guest Count or edit via Step 4) -> click Header Publish & Open Sales
    const step4Btn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Discovery Preview')
    )[0];
    await act(async () => {
      step4Btn.click();
    });
    const showExploreToggle = container.findByTestId('show-on-explore-toggle')!;
    await act(async () => {
      showExploreToggle.click(); // marks hasUnsavedChanges=true
    });

    // Click Header "Publish & Open Sales"
    await act(async () => {
      container.findByTestId('header-publish-btn')!.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    // Unsaved changes were saved retaining PRE_LAUNCH (NEVER PUBLISHED!), and OpenTicketSalesModal opened
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0][1].status).toBe('PRE_LAUNCH');
    expect(publishSpy).not.toHaveBeenCalled();

    const modal1 = container.findByTestId('open-ticket-sales-modal')!;
    expect(modal1).toBeDefined();
    expect(container.findByTestId('open-sales-subscriber-count')?.textContent).toBe('42');

    // Cancelling modal does NOT publish
    await act(async () => {
      container.findByTestId('cancel-open-sales-btn')!.click();
    });
    expect(container.findByTestId('open-ticket-sales-modal')).toBeUndefined();
    expect(publishSpy).not.toHaveBeenCalled();

    // Now click Step 4 "Publish & Open Sales" -> opens modal cleanly
    await act(async () => {
      container.findByTestId('step4-publish-btn')!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.findByTestId('open-ticket-sales-modal')).toBeDefined();

    // Configure initial capacity override on GA tier + opt IN to launch notification
    const capInput = container.findByTestId('open-sales-capacity-tier-ga')!;
    const notifyCheckbox = container.findByTestId('open-sales-notify-checkbox')!;
    await act(async () => {
      setInputValue(capInput, '75');
      notifyCheckbox.click();
    });

    await act(async () => {
      container.findByTestId('confirm-open-sales-btn')!.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(publishSpy).toHaveBeenCalledWith('evt-ux-1', {
      tierOverrides: [
        { tierId: 'tier-ga', totalCapacity: 75, salesDisabled: false },
        { tierId: 'tier-vip', totalCapacity: 50, salesDisabled: false },
      ],
    });
    expect(notifySpy).toHaveBeenCalledWith('evt-ux-1');
    expect(container.textContent).toContain('Queued launch notification emails for 42');
  });

  it('3. EventPreviewPage Publish & Open Sales uses shared OpenTicketSalesModal and supports notify opt-out and failure feedback', async () => {
    const owner = makeOwnerUser();
    const preLaunchEv = makeBaseEvent({ status: 'PRE_LAUNCH', isPreLaunch: true });
    vi.spyOn(api.organizer, 'getEvent').mockResolvedValue({ event: preLaunchEv });
    const publishSpy = vi.spyOn(api.organizer, 'publishEvent');
    const notifySpy = vi.spyOn(api.organizer, 'notifyPreLaunchWaitlist');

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
            <MemoryRouter initialEntries={['/organizer/events/evt-ux-1/preview']}>
              <Routes>
                <Route
                  path="/organizer/events/:id/preview"
                  element={<EventPreviewPage initialUser={owner} />}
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

    // Clicking Publish & Open Sales opens modal rather than immediately publishing
    await act(async () => {
      container.findByTestId('preview-open-sales-btn')!.click();
    });
    expect(container.findByTestId('open-ticket-sales-modal')).toBeDefined();
    expect(publishSpy).not.toHaveBeenCalled();

    // First simulate publish error -> modal stays open and shows error feedback
    publishSpy.mockRejectedValueOnce(new Error('Stripe onboarding required'));
    await act(async () => {
      container.findByTestId('confirm-open-sales-btn')!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.findByTestId('open-sales-error-banner')?.textContent).toContain(
      'Stripe onboarding required'
    );

    // Next succeed with notification opted OUT -> publishEvent called, notifyPreLaunchWaitlist NOT called
    publishSpy.mockResolvedValueOnce({
      event: { ...preLaunchEv, status: 'PUBLISHED', isPreLaunch: false },
      message: 'Event published!',
    });
    await act(async () => {
      container.findByTestId('confirm-open-sales-btn')!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(notifySpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Event published!');
  });

  it('4. Ordinary DRAFT publishing in CreateEventPage retains direct publish workflow without OpenTicketSalesModal or waitlist notify, and Dashboard Announce uses preLaunchEvent', async () => {
    const owner = makeOwnerUser();
    const draft = makeBaseEvent({ status: 'DRAFT', isPreLaunch: false, showOnExplore: false });
    vi.spyOn(api.organizer, 'getEvent').mockResolvedValue({ event: draft });
    const updateSpy = vi.spyOn(api.organizer, 'updateEvent').mockResolvedValue({
      event: { ...draft, status: 'PUBLISHED', showOnExplore: true },
    } as any);
    const notifySpy = vi.spyOn(api.organizer, 'notifyPreLaunchWaitlist');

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
            <MemoryRouter initialEntries={['/organizer/events/evt-ux-1/edit']}>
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

    // Click Publish Live on ordinary DRAFT -> does NOT open OpenTicketSalesModal and never calls notify
    await act(async () => {
      container.findByTestId('header-publish-btn')!.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.findByTestId('open-ticket-sales-modal')).toBeUndefined();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0][1].status).toBe('PUBLISHED');
    expect(notifySpy).not.toHaveBeenCalled();

    // Verify OrganizerDashboardPage DRAFT row renders "Announce" button and triggers preLaunchEvent
    await act(async () => {
      root!.unmount();
      root = null;
    });
    const preLaunchSpy = vi.spyOn(api.organizer, 'preLaunchEvent').mockResolvedValue({
      event: { ...draft, status: 'PRE_LAUNCH', showOnExplore: true },
      message: 'Event announced!',
    });
    const stats: OrganizerDashboardStats = {
      totalEvents: 1,
      publishedEvents: 0,
      preLaunchEvents: 0,
      draftEvents: 1,
      ticketsSold: 0,
      grossRevenueInCents: 0,
      grossRevenueFormatted: '$0',
      currency: 'USD',
    };
    const qcDash = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qcDash}>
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
                initialEvents={[draft]}
                initialStats={stats}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    const announceRowBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Announce'
    )[0];
    expect(announceRowBtn).toBeDefined();
    await act(async () => {
      announceRowBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(preLaunchSpy).toHaveBeenCalledWith(draft.id);
    expect(container.textContent).toContain('Event announced!');
  });
});
