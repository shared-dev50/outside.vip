import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DiscoverPage } from '../src/pages/DiscoverPage';
import { api } from '../src/lib/api';
import { invalidateEventAvailabilityQueries } from '../src/lib/queryCache';
import { Event } from '../src/types';

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  button = 0;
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
  focus() {}
  blur() {}
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  }

  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      if (node instanceof MiniElement && predicate(node)) {
        out.push(node);
      }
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
    HTMLIFrameElement: class MiniIFrameElement {},
    ShadowRoot: class MiniShadowRoot {},
    SVGElement: MiniElement,
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    CustomEvent: MiniEvent,
    location: {
      origin: 'https://outside.vip',
      href: 'https://outside.vip/events',
      pathname: '/events',
      search: '',
      hash: '',
    },
    history: {
      state: {},
      replaceState: vi.fn(),
      pushState: vi.fn(),
    },
    navigator: {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    scrollTo: vi.fn(),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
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
  return { doc, win, container };
}

async function flushMicrotasks(ticks = 8) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function makeCatalogueEvent(overrides: Partial<Event>): Event {
  return {
    id: 'evt-default',
    slug: 'default-event',
    organizerId: 'org-1',
    organizer: {
      id: 'org-1',
      name: 'Outside Organizer',
      avatarUrl: null,
    },
    title: 'Default Event',
    tagline: 'Live experience',
    description: 'Live description',
    category: 'MUSIC',
    status: 'PUBLISHED',
    coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
    venueName: 'Main Room',
    venueAddress: '100 Main St',
    city: 'Seattle',
    country: 'US',
    startAt: '2026-12-27T06:00:00.000Z',
    endAt: '2026-12-27T10:00:00.000Z',
    timezone: 'America/Los_Angeles',
    isSoldOut: false,
    isFeatured: false,
    minPriceInCents: 2000,
    currency: 'USD',
    ticketTiers: [],
    ...overrides,
  };
}

const REFERENCE_NOW = new Date('2026-12-14T17:00:00.000Z');
const END_OF_DECEMBER = new Date('2026-12-31T23:59:59.999Z');

const CATALOGUE_FIXTURE: Event[] = [
  makeCatalogueEvent({
    id: 'evt-past-music',
    slug: 'soundgasm-independence-celebration',
    title: 'SOUNDGASM: Independence Celebration',
    category: 'MUSIC',
    startAt: '2026-12-13T03:00:00.000Z',
    endAt: '2026-12-13T09:00:00.000Z',
  }),
  makeCatalogueEvent({
    id: 'evt-past-nightlife',
    slug: 'lil-maina',
    title: 'Lil Maina',
    category: 'NIGHTLIFE',
    startAt: '2026-12-13T06:00:00.000Z',
    endAt: '2026-12-13T10:00:00.000Z',
  }),
  makeCatalogueEvent({
    id: 'evt-up-nightlife',
    slug: 'fridays-at-red-lounge',
    title: 'Fridays at red lounge',
    category: 'NIGHTLIFE',
    startAt: '2026-12-21T04:00:00.000Z',
    endAt: '2026-12-21T12:00:00.000Z',
  }),
  makeCatalogueEvent({
    id: 'evt-up-music-1',
    slug: 'distant-relatives',
    title: 'Distant Relatives',
    category: 'MUSIC',
    startAt: '2026-12-27T06:00:00.000Z',
    endAt: '2026-12-27T10:00:00.000Z',
  }),
  makeCatalogueEvent({
    id: 'evt-up-music-2',
    slug: 'last-dance',
    title: 'Last Dance',
    category: 'MUSIC',
    startAt: '2027-01-01T05:00:00.000Z',
    endAt: '2027-01-01T10:00:00.000Z',
  }),
  makeCatalogueEvent({
    id: 'evt-up-community',
    slug: 'mtaani-gala',
    title: 'Mtaani Gala',
    category: 'COMMUNITY',
    startAt: '2027-01-03T01:00:00.000Z',
    endAt: '2027-01-03T08:00:00.000Z',
  }),
];

function LocationProbe({ onLocation }: { onLocation: (loc: string) => void }) {
  const location = useLocation();
  onLocation(`${location.pathname}${location.search}`);
  return null;
}

describe('DiscoverPage Time Filter & Category Consistency (Option A)', () => {
  let container: MiniElement;
  let root: Root | null = null;
  let queryClient: QueryClient;
  let latestLocation = '';

  beforeEach(() => {
    const dom = setupMiniDom();
    container = dom.container;
    latestLocation = '';
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    vi.spyOn(api.events, 'cities').mockResolvedValue({ cities: ['Seattle'] });
    vi.spyOn(api.events, 'list').mockImplementation(async (params) => {
      const effectiveTimeFilter = params?.timeFilter || 'upcoming';
      let filtered = [...CATALOGUE_FIXTURE];

      if (params?.category) {
        filtered = filtered.filter((e) => e.category === params.category);
      }

      if (effectiveTimeFilter === 'upcoming') {
        filtered = filtered.filter((e) => new Date(e.endAt) >= REFERENCE_NOW);
      } else if (effectiveTimeFilter === 'this_month') {
        filtered = filtered.filter(
          (e) => new Date(e.startAt) >= REFERENCE_NOW && new Date(e.startAt) <= END_OF_DECEMBER
        );
      } else if (effectiveTimeFilter === 'today') {
        filtered = [];
      } else if (effectiveTimeFilter === 'this_weekend') {
        filtered = filtered.filter((e) => e.id === 'evt-up-nightlife');
      }

      return {
        events: filtered,
        pagination: {
          page: 1,
          limit: 12,
          total: filtered.length,
          totalPages: 1,
          hasMore: false,
        },
      };
    });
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

  function findTabButton(label: string): MiniElement {
    const btn = container
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)
      .find(Boolean);
    expect(btn, `Expected tab button "${label}"`).toBeDefined();
    return btn!;
  }

  function isTabHighlighted(label: string): boolean {
    const btn = findTabButton(label);
    return btn.className.includes('font-bold') && btn.findAll((el) => el.tagName === 'SPAN').length > 0;
  }

  it('keeps initial All, clicked All, and category tabs on upcoming while preserving time tabs, Reset Filters, and URL navigation sync', async () => {
    const listSpy = vi.mocked(api.events.list);

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/events']}>
            <LocationProbe onLocation={(loc) => { latestLocation = loc; }} />
            <Link to="/events">Discover Nav Link</Link>
            <Routes>
              <Route path="/events" element={<DiscoverPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });
    await flushMicrotasks();

    // 1. Initial load requests timeFilter: 'upcoming', renders 4 upcoming events only, highlights All
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy.mock.calls[0]?.[0]).toMatchObject({
      category: undefined,
      timeFilter: 'upcoming',
    });
    expect(latestLocation).toBe('/events');
    expect(isTabHighlighted('All')).toBe(true);
    expect(container.textContent).toContain('Fridays at red lounge');
    expect(container.textContent).toContain('Distant Relatives');
    expect(container.textContent).toContain('Last Dance');
    expect(container.textContent).toContain('Mtaani Gala');
    expect(container.textContent).not.toContain('SOUNDGASM: Independence Celebration');
    expect(container.textContent).not.toContain('Lil Maina');

    // 2. Clicking All explicitly continues using timeFilter: 'upcoming'
    await act(async () => {
      findTabButton('All').dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(latestLocation).toBe('/events');
    expect(isTabHighlighted('All')).toBe(true);
    expect(container.textContent).not.toContain('SOUNDGASM: Independence Celebration');
    expect(container.textContent).not.toContain('Lil Maina');

    // 3. Clicking Concerts & Music filters category=MUSIC + timeFilter='upcoming' (excludes ended SOUNDGASM)
    await act(async () => {
      findTabButton('Concerts & Music').dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const musicCall = listSpy.mock.calls.find(
      (c) => c[0]?.category === 'MUSIC'
    )?.[0];
    expect(musicCall).toMatchObject({
      category: 'MUSIC',
      timeFilter: 'upcoming',
    });
    expect(latestLocation).toBe('/events?category=MUSIC');
    expect(isTabHighlighted('Concerts & Music')).toBe(true);
    expect(isTabHighlighted('All')).toBe(false);
    expect(container.textContent).toContain('Distant Relatives');
    expect(container.textContent).toContain('Last Dance');
    expect(container.textContent).not.toContain('SOUNDGASM: Independence Celebration');
    expect(container.textContent).not.toContain('Fridays at red lounge');

    // 4. Switching directly to Nightlife keeps timeFilter='upcoming' (excludes ended Lil Maina)
    await act(async () => {
      findTabButton('Nightlife').dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const nightlifeCall = listSpy.mock.calls.find(
      (c) => c[0]?.category === 'NIGHTLIFE'
    )?.[0];
    expect(nightlifeCall).toMatchObject({
      category: 'NIGHTLIFE',
      timeFilter: 'upcoming',
    });
    expect(latestLocation).toBe('/events?category=NIGHTLIFE');
    expect(isTabHighlighted('Nightlife')).toBe(true);
    expect(container.textContent).toContain('Fridays at red lounge');
    expect(container.textContent).not.toContain('Lil Maina');
    expect(container.textContent).not.toContain('Distant Relatives');

    // 5. Clicking This Month uses timeFilter='this_month' with category cleared
    await act(async () => {
      findTabButton('This Month').dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const thisMonthCall = listSpy.mock.calls.find(
      (c) => c[0]?.timeFilter === 'this_month'
    )?.[0];
    expect(thisMonthCall).toMatchObject({
      category: undefined,
      timeFilter: 'this_month',
    });
    expect(latestLocation).toBe('/events?time=this_month');
    expect(isTabHighlighted('This Month')).toBe(true);
    expect(container.textContent).toContain('Fridays at red lounge');
    expect(container.textContent).toContain('Distant Relatives');
    expect(container.textContent).not.toContain('SOUNDGASM: Independence Celebration');

    // 6. Switching from This Month to Concerts & Music switches timeFilter back to 'upcoming' (clears ?time=this_month)
    const callsBeforeSwitch = listSpy.mock.calls.length;
    await act(async () => {
      findTabButton('Concerts & Music').dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    if (listSpy.mock.calls.length > callsBeforeSwitch) {
      expect(listSpy.mock.calls[listSpy.mock.calls.length - 1]?.[0]).toMatchObject({
        category: 'MUSIC',
        timeFilter: 'upcoming',
      });
    }
    expect(latestLocation).toBe('/events?category=MUSIC');
    expect(isTabHighlighted('Concerts & Music')).toBe(true);

    // 7. Clicking Reset Filters restores upcoming All and cleans URL back to /events
    const resetBtn = container
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Reset Filters'))
      .find(Boolean);
    expect(resetBtn).toBeDefined();
    await act(async () => {
      resetBtn!.dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(latestLocation).toBe('/events');
    expect(isTabHighlighted('All')).toBe(true);
    expect(container.textContent).toContain('Mtaani Gala');
    expect(container.textContent).not.toContain('SOUNDGASM: Independence Celebration');

    // 8. Navigating to /events via Link while mounted on a filtered URL resets state to upcoming All
    await act(async () => {
      findTabButton('Nightlife').dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(latestLocation).toBe('/events?category=NIGHTLIFE');

    const navLink = container
      .findAll((el) => el.tagName === 'A' && el.textContent === 'Discover Nav Link')
      .find(Boolean);
    expect(navLink).toBeDefined();
    await act(async () => {
      navLink!.dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(latestLocation).toBe('/events');
    expect(isTabHighlighted('All')).toBe(true);
    expect(container.textContent).toContain('Distant Relatives');
    expect(container.textContent).not.toContain('Lil Maina');
  });

  it('renders DiscoverPage at / with Home hero branding, decorative waves, TapeRibbons below event cards and pagination, and working filters', async () => {
    const listSpy = vi.mocked(api.events.list);
    const defaultImpl = listSpy.getMockImplementation()!;
    listSpy.mockImplementation(async (params: any) => {
      const result = await defaultImpl(params);
      return {
        ...result,
        pagination: {
          ...result.pagination,
          total: 24,
          totalPages: 2,
          hasMore: true,
        },
      };
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/']}>
            <LocationProbe onLocation={(loc) => { latestLocation = loc; }} />
            <Routes>
              <Route path="/" element={<DiscoverPage />} />
              <Route path="/events" element={<DiscoverPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });
    await flushMicrotasks();

    expect(latestLocation).toBe('/');
    expect(listSpy.mock.calls[0]?.[0]).toMatchObject({
      category: undefined,
      timeFilter: 'upcoming',
    });

    // Home hero copy and branding present; old BROWSING EVENTS IN headline removed
    expect(container.textContent).toContain('CURATED EVENTS & EXPERIENCES');
    expect(container.textContent).toContain('OUTSIDE AWAITS');
    expect(container.textContent).toContain('FIND SOMETHING WORTH SHOWING UP FOR');
    expect(container.textContent).not.toContain('BROWSING EVENTS IN');

    // Decorative waves + grid markers preserved
    const decorativeLayer = container.findAll(
      (el) => el.getAttribute('aria-hidden') === 'true' && el.findAll((c) => c.tagName === 'SVG').length >= 2
    );
    expect(decorativeLayer.length).toBeGreaterThan(0);

    // TapeRibbons rendered below event cards and pagination at bottom of Discover catalogue
    const ribbonEl = container.findAll(
      (el) => el.getAttribute('aria-label') === 'Outside.vip experience categories'
    )[0];
    expect(ribbonEl).toBeDefined();
    expect(ribbonEl.textContent).toContain('OUTSIDE.VIP');
    const animatedMarquees = ribbonEl.findAll((el) => el.className.includes('animate-[marquee'));
    expect(animatedMarquees.length).toBe(2);

    const paginationBtn = container.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Go to page 2'
    )[0];
    expect(paginationBtn).toBeDefined();

    const fullText = container.textContent;
    expect(fullText.indexOf('CURATED EVENTS & EXPERIENCES')).toBeLessThan(fullText.indexOf('OUTSIDE AWAITS'));
    expect(fullText.indexOf('OUTSIDE AWAITS')).toBeLessThan(fullText.indexOf('FIND SOMETHING WORTH SHOWING UP FOR'));
    expect(fullText.indexOf('FIND SOMETHING WORTH SHOWING UP FOR')).toBeLessThan(fullText.indexOf('All Destinations'));
    expect(fullText.indexOf('All Destinations')).toBeLessThan(fullText.indexOf('Concerts & Music'));
    expect(fullText.indexOf('Concerts & Music')).toBeLessThan(fullText.indexOf('Distant Relatives'));
    expect(fullText.indexOf('Distant Relatives')).toBeLessThan(fullText.indexOf('OUTSIDE.VIP'));
    expect(fullText.indexOf('Page 1 of 2') >= 0 || paginationBtn.textContent === '2').toBe(true);
    // Pagination button text ('1' / '2') appears before the ribbon in document order
    expect(fullText.indexOf('Distant Relatives') + 'Distant Relatives'.length).toBeLessThan(
      fullText.lastIndexOf('2')
    );
    expect(fullText.lastIndexOf('2')).toBeLessThan(fullText.indexOf('OUTSIDE.VIP'));

    // Filtering at / preserves / path with upcoming time filter
    await act(async () => {
      findTabButton('Concerts & Music').dispatchEvent(new MiniEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(latestLocation).toBe('/?category=MUSIC');
    expect(isTabHighlighted('Concerts & Music')).toBe(true);
    expect(container.textContent).toContain('Distant Relatives');
    expect(container.textContent).not.toContain('SOUNDGASM: Independence Celebration');
  });

  it('shows only unique upcoming destinations, filters by destination, preserves All Destinations, and refreshes on availability changes', async () => {
    const cityCatalogByMode = {
      cities: ['Kilifi', ' kilifi ', '', '   ', 'Seattle'] as string[],
      events: [
        makeCatalogueEvent({
          id: 'evt-kilifi',
          title: 'Distant Relatives Kilifi',
          slug: 'distant-relatives-kilifi',
          city: 'Kilifi',
          category: 'MUSIC',
          startAt: '2026-12-29T18:00:00.000Z',
          endAt: '2026-12-30T03:00:00.000Z',
        }),
        makeCatalogueEvent({
          id: 'evt-seattle',
          title: 'Seattle Sound Night',
          slug: 'seattle-sound-night',
          city: 'Seattle',
          category: 'NIGHTLIFE',
          startAt: '2026-12-20T20:00:00.000Z',
          endAt: '2026-12-21T02:00:00.000Z',
        }),
      ],
    };

    const citiesSpy = vi.mocked(api.events.cities).mockImplementation(async () => ({
      cities: [...cityCatalogByMode.cities],
    }));
    const listSpy = vi.mocked(api.events.list).mockImplementation(async (params) => {
      const filtered = cityCatalogByMode.events.filter(
        (ev) => !params?.city || ev.city.toLowerCase() === params.city.toLowerCase()
      );
      return {
        events: filtered,
        pagination: {
          page: 1,
          limit: 12,
          total: filtered.length,
          totalPages: 1,
          hasMore: false,
        },
      };
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/events']}>
            <LocationProbe onLocation={(loc) => { latestLocation = loc; }} />
            <Routes>
              <Route path="/" element={<DiscoverPage />} />
              <Route path="/events" element={<DiscoverPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });
    await flushMicrotasks();

    const getCitySelect = () => {
      const select = container.findAll(
        (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Filter events by city'
      )[0];
      expect(select).toBeDefined();
      return select!;
    };
    const getOptionValues = () =>
      getCitySelect()
        .findAll((el) => el.tagName === 'OPTION')
        .map((opt) => ({
          value: opt.getAttribute('value') ?? '',
          label: opt.textContent.trim(),
        }));

    // 1. Default All Destinations preserved, duplicates/blanks eliminated, omitted past/empty cities excluded
    expect(getOptionValues()).toEqual([
      { value: '', label: 'All Destinations' },
      { value: 'Kilifi', label: 'Kilifi' },
      { value: 'Seattle', label: 'Seattle' },
    ]);
    expect(container.textContent).toContain('Distant Relatives Kilifi');
    expect(container.textContent).toContain('Seattle Sound Night');

    // 2. Selecting a destination filters the catalogue and updates URL
    await act(async () => {
      const select = getCitySelect() as any;
      select.value = 'Seattle';
      select.dispatchEvent(new MiniEvent('change', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(latestLocation).toBe('/events?city=Seattle');
    expect(listSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        city: 'Seattle',
        timeFilter: 'upcoming',
      })
    );
    expect(container.textContent).toContain('Seattle Sound Night');
    expect(container.textContent).not.toContain('Distant Relatives Kilifi');
    // Other upcoming destinations remain selectable even while one destination is filtered
    expect(getOptionValues().map((o) => o.value)).toEqual(['', 'Kilifi', 'Seattle']);

    // 3. Selecting All Destinations restores all upcoming events and clears ?city
    await act(async () => {
      const select = getCitySelect() as any;
      select.value = '';
      select.dispatchEvent(new MiniEvent('change', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(latestLocation).toBe('/events');
    expect(container.textContent).toContain('Distant Relatives Kilifi');
    expect(container.textContent).toContain('Seattle Sound Night');

    // 4. When event availability changes (e.g. Kilifi cancelled, Mombasa published) & cache invalidates,
    // dropdown updates automatically
    cityCatalogByMode.cities = ['Mombasa', 'Seattle'];
    cityCatalogByMode.events = [
      cityCatalogByMode.events[1],
      makeCatalogueEvent({
        id: 'evt-mombasa',
        title: 'Mombasa Sunset Sessions',
        slug: 'mombasa-sunset-sessions',
        city: 'Mombasa',
        category: 'MUSIC',
        startAt: '2026-12-30T16:00:00.000Z',
        endAt: '2026-12-30T23:00:00.000Z',
      }),
    ];

    const callsBefore = citiesSpy.mock.calls.length;
    await act(async () => {
      invalidateEventAvailabilityQueries(queryClient);
    });
    await flushMicrotasks();

    expect(citiesSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(getOptionValues()).toEqual([
      { value: '', label: 'All Destinations' },
      { value: 'Mombasa', label: 'Mombasa' },
      { value: 'Seattle', label: 'Seattle' },
    ]);
    expect(container.textContent).toContain('Mombasa Sunset Sessions');
    expect(container.textContent).not.toContain('Distant Relatives Kilifi');
  });
});
