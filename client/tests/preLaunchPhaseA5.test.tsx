import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OrganizerPreLaunchWaitlistModal } from '../src/components/organizer/OrganizerPreLaunchWaitlistModal';
import { api } from '../src/lib/api';
import {
  OrganizerEventItem,
  OrganizerPreLaunchWaitlistEntry,
  OrganizerPreLaunchWaitlistResponse,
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
}

function makeEvent(id: string, title: string): OrganizerEventItem {
  return {
    id,
    organizerId: 'owner-a5',
    organizer: { id: 'owner-a5', name: 'Owner A5' },
    slug: `${id}-slug`,
    title,
    description: 'Event description',
    category: 'MUSIC',
    coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
    venueName: 'Main Hall',
    venueAddress: '100 Main St',
    city: 'Miami',
    country: 'United States',
    startAt: new Date(Date.now() + 86_400_000 * 10).toISOString(),
    endAt: new Date(Date.now() + 86_400_000 * 10 + 14_400_000).toISOString(),
    timezone: 'America/New_York',
    status: 'PUBLISHED',
    isPreLaunch: false,
    showOnExplore: true,
    hideGuestCount: false,
    isPasswordProtected: false,
    isFeatured: false,
    isOwner: true,
    accessRole: 'OWNER',
    permissions: null,
    totalCapacity: 500,
    ticketsSold: 0,
    revenueInCents: 0,
    revenueFormatted: '$0.00',
    ticketTiers: [],
  };
}

function makeEntries(prefix: string, total: number): OrganizerPreLaunchWaitlistEntry[] {
  const createdAt = new Date('2026-12-20T12:00:00.000Z').toISOString();
  return Array.from({ length: total }, (_, idx) => ({
    id: `${prefix}-entry-${idx + 1}`,
    fullName: `${prefix} Guest #${idx + 1}`,
    email: `${prefix.toLowerCase()}_guest_${idx + 1}@example.com`,
    status: 'ACTIVE',
    createdAt,
    unsubscribedAt: null,
    cancelledAt: null,
    launchEmailStatus: idx < 120 ? 'SENT' : 'PENDING',
    launchEmailSentAt: idx < 120 ? createdAt : null,
    launchEmailAttempts: idx < 120 ? 1 : 0,
    launchEmailLastError: null,
  }));
}

function makePageResponse(params: {
  event: OrganizerEventItem;
  allEntries: OrganizerPreLaunchWaitlistEntry[];
  limit: number;
  offset: number;
  activeCount?: number;
  sentCount?: number;
  queuedCount?: number;
}): OrganizerPreLaunchWaitlistResponse {
  const slice = params.allEntries.slice(params.offset, params.offset + params.limit);
  const total = params.allEntries.length;
  return {
    event: {
      id: params.event.id,
      title: params.event.title,
      slug: params.event.slug,
      status: params.event.status,
    },
    summary: {
      totalEntries: total,
      activeCount: params.activeCount ?? total,
      unsubscribedCount: 0,
      cancelledCount: 0,
    },
    broadcast: {
      status: 'ENQUEUED',
      initiatedAt: new Date('2026-12-21T10:00:00.000Z').toISOString(),
      initiatedByUserId: 'owner-a5',
      enqueuedAt: new Date('2026-12-21T10:01:00.000Z').toISOString(),
      leaseExpiresAt: null,
      isStaleEnqueueing: false,
      recipientCount: total,
      error: null,
      canTrigger: false,
      canRecover: false,
    },
    delivery: {
      totalQueuedRecords: total,
      queuedCount: params.queuedCount ?? Math.max(0, total - 120),
      sentCount: params.sentCount ?? Math.min(total, 120),
      failedCount: 0,
      cancelledCount: 0,
    },
    pagination: {
      total,
      limit: params.limit,
      offset: params.offset,
      hasMore: params.offset + slice.length < total,
    },
    entries: slice,
  };
}

describe('Workstream A Phase A5: OrganizerPreLaunchWaitlistModal Pagination', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    doc = new MiniDocument();
    container = doc.createElement('div');
    doc.body.appendChild(container);
    const win: any = {
      document: doc,
      navigator: { userAgent: 'vitest' },
      location: { origin: 'https://outside.vip', href: 'https://outside.vip/' },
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

  it('1. Paginates across 235 entries (1–100, 101–200, 201–235), preserves event-wide totals, and disables bounds cleanly', async () => {
    const ev = makeEvent('evt-big', 'Big Festival');
    const allEntries = makeEntries('Big', 235);

    const getSpy = vi
      .spyOn(api.organizer, 'getPreLaunchWaitlist')
      .mockImplementation(async (_eventId, opts) => {
        const limit = opts?.limit ?? 100;
        const offset = opts?.offset ?? 0;
        return makePageResponse({ event: ev, allEntries, limit, offset });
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

    // Page 1: entries 1–100, event-wide totals 235 / 120 / 115
    expect(getSpy).toHaveBeenCalledWith('evt-big', { limit: 100, offset: 0 });
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 1–100 of 235'
    );
    expect(container.findByTestId('pre-launch-active-count')?.textContent).toBe('235');
    expect(container.findByTestId('pre-launch-sent-count')?.textContent).toBe('120');
    expect(container.findByTestId('pre-launch-queued-count')?.textContent).toBe('115');
    expect(container.textContent).toContain('Big Guest #1');
    expect(container.textContent).toContain('Big Guest #100');
    expect(container.textContent).not.toContain('Big Guest #101');
    expect(container.findByTestId('pre-launch-prev-page-btn')?.disabled).toBe(true);
    expect(container.findByTestId('pre-launch-next-page-btn')?.disabled).toBe(false);

    // Click Next -> Page 2: entries 101–200, totals unchanged
    await act(async () => {
      container.findByTestId('pre-launch-next-page-btn')!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(getSpy).toHaveBeenCalledWith('evt-big', { limit: 100, offset: 100 });
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 101–200 of 235'
    );
    expect(container.findByTestId('pre-launch-active-count')?.textContent).toBe('235');
    expect(container.findByTestId('pre-launch-sent-count')?.textContent).toBe('120');
    expect(container.findByTestId('pre-launch-queued-count')?.textContent).toBe('115');
    expect(container.textContent).toContain('Big Guest #101');
    expect(container.textContent).toContain('Big Guest #200');
    expect(container.textContent).not.toContain('Big Guest #100');
    expect(container.findByTestId('pre-launch-prev-page-btn')?.disabled).toBe(false);
    expect(container.findByTestId('pre-launch-next-page-btn')?.disabled).toBe(false);

    // Click Next -> Page 3 (final page): entries 201–235, Next disabled
    await act(async () => {
      container.findByTestId('pre-launch-next-page-btn')!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(getSpy).toHaveBeenCalledWith('evt-big', { limit: 100, offset: 200 });
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 201–235 of 235'
    );
    expect(container.textContent).toContain('Big Guest #201');
    expect(container.textContent).toContain('Big Guest #235');
    expect(container.findByTestId('pre-launch-prev-page-btn')?.disabled).toBe(false);
    expect(container.findByTestId('pre-launch-next-page-btn')?.disabled).toBe(true);

    // Click Previous twice -> returns to Page 2, then Page 1
    await act(async () => {
      container.findByTestId('pre-launch-prev-page-btn')!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 101–200 of 235'
    );

    await act(async () => {
      container.findByTestId('pre-launch-prev-page-btn')!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 1–100 of 235'
    );
    expect(container.findByTestId('pre-launch-prev-page-btn')?.disabled).toBe(true);
  });

  it('2. Switching events resets pagination synchronously to offset 0 and never fetches new event with stale offset', async () => {
    const evA = makeEvent('evt-a', 'Event A');
    const evB = makeEvent('evt-b', 'Event B');
    const entriesA = makeEntries('EventA', 150);
    const entriesB = makeEntries('EventB', 3);

    const getSpy = vi
      .spyOn(api.organizer, 'getPreLaunchWaitlist')
      .mockImplementation(async (eventId, opts) => {
        const limit = opts?.limit ?? 100;
        const offset = opts?.offset ?? 0;
        if (eventId === 'evt-a') {
          return makePageResponse({ event: evA, allEntries: entriesA, limit, offset });
        }
        return makePageResponse({ event: evB, allEntries: entriesB, limit, offset });
      });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        <QueryClientProvider client={qc}>
          <OrganizerPreLaunchWaitlistModal isOpen={true} onClose={vi.fn()} event={evA} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Advance Event A to page 2 (offset=100)
    await act(async () => {
      container.findByTestId('pre-launch-next-page-btn')!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 101–150 of 150'
    );

    // Switch modal to Event B
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <OrganizerPreLaunchWaitlistModal isOpen={true} onClose={vi.fn()} event={evB} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Event B must ONLY ever be requested with offset=0, never offset=100
    const evBCalls = getSpy.mock.calls.filter(([id]) => id === 'evt-b');
    expect(evBCalls.length).toBeGreaterThanOrEqual(1);
    for (const [, opts] of evBCalls) {
      expect(opts?.offset).toBe(0);
    }
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 1–3 of 3'
    );
    expect(container.textContent).toContain('EventB Guest #1');
    expect(container.textContent).not.toContain('EventA Guest');
  });

  it('3. Handles loading state, error state, and prevents stale out-of-order responses from replacing the active page', async () => {
    const ev = makeEvent('evt-async', 'Async Event');
    const allEntries = makeEntries('Async', 150);

    let resolvePage1!: (val: OrganizerPreLaunchWaitlistResponse) => void;
    const page1Promise = new Promise<OrganizerPreLaunchWaitlistResponse>((resolve) => {
      resolvePage1 = resolve;
    });

    let callCount = 0;
    vi.spyOn(api.organizer, 'getPreLaunchWaitlist').mockImplementation(async (_id, opts) => {
      callCount += 1;
      const offset = opts?.offset ?? 0;
      // First load of offset=0 stays pending so we can verify loading state
      if (callCount === 1 && offset === 0) {
        return page1Promise;
      }
      if (offset === 100) {
        throw new Error('Temporary network error on page 2');
      }
      return makePageResponse({ event: ev, allEntries, limit: 100, offset });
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

    // Loading state displayed while page 1 is in flight
    expect(container.textContent).toContain('Loading pre-launch registrations...');

    // Resolve page 1
    await act(async () => {
      resolvePage1(makePageResponse({ event: ev, allEntries, limit: 100, offset: 0 }));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 1–100 of 150'
    );

    // Click Next -> Page 2 rejects with an error -> error banner rendered cleanly
    await act(async () => {
      container.findByTestId('pre-launch-next-page-btn')!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.textContent).toContain('Temporary network error on page 2');

    // Now test out-of-order response isolation: switch to a second event while an older page resolves late
    const ev2 = makeEvent('evt-order', 'Order Test Event');
    const entries2 = makeEntries('Order', 220);
    let resolveEv2Page1Slow!: (val: OrganizerPreLaunchWaitlistResponse) => void;
    let firstEv2Call = true;
    vi.spyOn(api.organizer, 'getPreLaunchWaitlist').mockImplementation(async (_id, opts) => {
      const offset = opts?.offset ?? 0;
      if (offset === 0 && firstEv2Call) {
        firstEv2Call = false;
        return makePageResponse({ event: ev2, allEntries: entries2, limit: 100, offset: 0 });
      }
      if (offset === 100) {
        return new Promise((resolve) => {
          resolveEv2Page1Slow = resolve;
        });
      }
      return makePageResponse({ event: ev2, allEntries: entries2, limit: 100, offset });
    });

    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <OrganizerPreLaunchWaitlistModal isOpen={true} onClose={vi.fn()} event={ev2} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.findByTestId('pre-launch-pagination-range')?.textContent).toBe(
      'Showing 1–100 of 220'
    );

    // Click Next (offset=100, stays pending), then switch to ev3 (offset=0, resolves immediately)
    await act(async () => {
      container.findByTestId('pre-launch-next-page-btn')!.click();
    });

    const ev3 = makeEvent('evt-fresh', 'Fresh Event');
    const entries3 = makeEntries('Fresh', 2);
    vi.spyOn(api.organizer, 'getPreLaunchWaitlist').mockResolvedValue(
      makePageResponse({ event: ev3, allEntries: entries3, limit: 100, offset: 0 })
    );

    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <OrganizerPreLaunchWaitlistModal isOpen={true} onClose={vi.fn()} event={ev3} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.textContent).toContain('Fresh Guest #1');

    // Now resolve the stale pending response from ev2 offset=100 -> must NOT overwrite ev3!
    await act(async () => {
      resolveEv2Page1Slow(
        makePageResponse({ event: ev2, allEntries: entries2, limit: 100, offset: 100 })
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.textContent).toContain('Fresh Guest #1');
    expect(container.textContent).not.toContain('Order Guest #101');
  });
});
