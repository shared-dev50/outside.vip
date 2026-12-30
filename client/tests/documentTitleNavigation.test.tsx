import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import App from '../src/App';
import { AuthProvider } from '../src/context/AuthContext';
import { ThemeProvider } from '../src/context/ThemeContext';
import { DEFAULT_DOCUMENT_TITLE, isRouteWithSelfManagedTitle } from '../src/lib/documentTitle';
import { api } from '../src/lib/api';
import { Event } from '../src/types';

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: any = null;
  currentTarget: any = null;
  propagationStopped = false;
  button = 0;
  metaKey = false;
  ctrlKey = false;
  shiftKey = false;
  altKey = false;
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
  remove() {
    this.parentNode?.removeChild(this);
  }
  get options() {
    return this.findAll((el) => el.tagName === 'OPTION');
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
}

class MiniDocument {
  nodeType = 9;
  defaultView: any = null;
  activeElement: any = null;
  visibilityState = 'visible';
  title = DEFAULT_DOCUMENT_TITLE;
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

    const desc = this.createElement('meta');
    desc.setAttribute('name', 'description');
    desc.setAttribute(
      'content',
      'Discover upcoming events, find your people, and get tickets on Outside.vip.'
    );
    this.head.appendChild(desc);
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
  querySelector(selector: string) {
    const match = selector.match(/^meta\[(name|property)="([^"]+)"\]$/);
    if (!match) return null;
    const [, attr, val] = match;
    return (
      this.head.findAll((el) => el.tagName === 'META' && el.getAttribute(attr) === val)[0] || null
    );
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
    location: {
      href: 'https://out-side.vip/',
      pathname: '/',
      search: '',
      hash: '',
      origin: 'https://out-side.vip',
    },
    navigator: { userAgent: 'vitest-document-title' },
    sessionStorage,
    localStorage,
    history: { replaceState: vi.fn(), pushState: vi.fn() },
    scrollTo: vi.fn(),
    matchMedia: () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    CustomEvent: MiniEvent,
    KeyboardEvent: MiniEvent,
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
  return { doc, win, container };
}

function makeEvent(overrides: Partial<Event> = {}): Event {
  return {
    id: 'evt-alpha',
    slug: 'alpha-night',
    organizerId: 'org-1',
    organizer: { id: 'org-1', name: 'Outside Host', avatarUrl: null },
    title: 'Alpha Night',
    tagline: 'Roof deck vinyl session',
    description: 'Music under the skyline',
    category: 'MUSIC',
    status: 'PUBLISHED',
    coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
    venueName: 'Skyline Deck',
    venueAddress: '100 Main St',
    city: 'Miami',
    country: 'United States',
    startAt: new Date(Date.now() + 86400000).toISOString(),
    endAt: new Date(Date.now() + 90000000).toISOString(),
    timezone: 'America/New_York',
    isFeatured: true,
    isSoldOut: false,
    minPriceInCents: 2500,
    currency: 'USD',
    ticketTiers: [],
    ...overrides,
  };
}

async function flushUi(ms = 35) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('SPA Document Title Synchronization & Navigation Recovery', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;
  let doc: MiniDocument;

  beforeEach(() => {
    vi.restoreAllMocks();
    const dom = setupDomGlobals();
    container = dom.container;
    doc = dom.doc;

    const alphaEvent = makeEvent({ id: 'evt-alpha', slug: 'alpha-night', title: 'Alpha Night' });
    const betaEvent = makeEvent({
      id: 'evt-beta',
      slug: 'beta-session',
      title: 'Beta Session',
      tagline: 'Late night warehouse showcase',
    });

    vi.spyOn(api.auth, 'me').mockRejectedValue(
      Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    );
    vi.spyOn(api.events, 'list').mockResolvedValue({
      events: [alphaEvent, betaEvent],
      pagination: { page: 1, limit: 12, total: 2, totalPages: 1, hasMore: false },
    });
    vi.spyOn(api.events, 'cities').mockResolvedValue({ cities: ['Miami'] });
    vi.spyOn(api.events, 'bySlug').mockImplementation(async (slug: string) => {
      if (slug === 'alpha-night') return { event: alphaEvent };
      if (slug === 'beta-session') return { event: betaEvent };
      throw Object.assign(new Error('Not found'), { statusCode: 404 });
    });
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

  it('classifies routes with self-managed titles accurately without treating /events as an event detail route', () => {
    expect(isRouteWithSelfManagedTitle('/')).toBe(false);
    expect(isRouteWithSelfManagedTitle('/events')).toBe(false);
    expect(isRouteWithSelfManagedTitle('/events/')).toBe(false);
    expect(isRouteWithSelfManagedTitle('/login')).toBe(false);
    expect(isRouteWithSelfManagedTitle('/organizer')).toBe(false);

    expect(isRouteWithSelfManagedTitle('/events/alpha-night')).toBe(true);
    expect(isRouteWithSelfManagedTitle('/terms/privacy-policy')).toBe(true);
    expect(isRouteWithSelfManagedTitle('/terms/refund-policy')).toBe(true);
    expect(isRouteWithSelfManagedTitle('/terms/terms-of-service')).toBe(true);
  });

  it('restores homepage title immediately on internal navigation and browser back/forward history', async () => {
    let nav: ReturnType<typeof useNavigate> | null = null;
    let currentPath = '/';

    const RouterProbe: React.FC = () => {
      nav = useNavigate();
      currentPath = useLocation().pathname;
      return null;
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <ThemeProvider>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/']}>
              <AuthProvider>
                <RouterProbe />
                <App />
              </AuthProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      );
    });
    await flushUi();

    // 1. Direct landing on homepage `/`
    expect(currentPath).toBe('/');
    expect(doc.title).toBe(DEFAULT_DOCUMENT_TITLE);

    // 2. Navigate internally to Event A (`/events/alpha-night`)
    await act(async () => {
      nav!('/events/alpha-night');
    });
    await flushUi();

    expect(currentPath).toBe('/events/alpha-night');
    expect(doc.title).toBe('Alpha Night | Outside.vip');
    expect(doc.querySelector('meta[property="og:title"]')?.getAttribute('content')).toBe(
      'Alpha Night | Outside.vip'
    );

    // 3. Click homepage logo link back to `/` -> title & event meta tags restore immediately
    const homeLink = container!
      .findAll((el) => el.tagName === 'A' && el.getAttribute('href') === '/')
      .find(Boolean);
    expect(homeLink).toBeDefined();

    await act(async () => {
      homeLink!.dispatchEvent(new MiniEvent('click'));
    });
    await flushUi();

    expect(currentPath).toBe('/');
    expect(doc.title).toBe(DEFAULT_DOCUMENT_TITLE);
    expect(doc.querySelector('meta[property="og:title"]')).toBeNull();
    expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(
      'Discover upcoming events, find your people, and get tickets on Outside.vip.'
    );

    // 4. Browser Back button -> returns to `/events/alpha-night` and sets Alpha Night title again
    await act(async () => {
      nav!(-1);
    });
    await flushUi();

    expect(currentPath).toBe('/events/alpha-night');
    expect(doc.title).toBe('Alpha Night | Outside.vip');

    // 5. Navigate between events (`/events/alpha-night` -> `/events/beta-session`)
    await act(async () => {
      nav!('/events/beta-session');
    });
    await flushUi();

    expect(currentPath).toBe('/events/beta-session');
    expect(doc.title).toBe('Beta Session | Outside.vip');
    expect(doc.querySelector('meta[property="og:title"]')?.getAttribute('content')).toBe(
      'Beta Session | Outside.vip'
    );

    // 6. Browser Back to Event A, then Back to `/` -> `/` restores homepage title cleanly
    await act(async () => {
      nav!(-1);
    });
    await flushUi();
    expect(currentPath).toBe('/events/alpha-night');
    expect(doc.title).toBe('Alpha Night | Outside.vip');

    await act(async () => {
      nav!(-1);
    });
    await flushUi();
    expect(currentPath).toBe('/');
    expect(doc.title).toBe(DEFAULT_DOCUMENT_TITLE);

    // 7. Browser Forward returns to `/events/alpha-night` and restores its event title
    await act(async () => {
      nav!(1);
    });
    await flushUi();
    expect(currentPath).toBe('/events/alpha-night');
    expect(doc.title).toBe('Alpha Night | Outside.vip');
  });

  it('preserves policy page titles and restores homepage title after event -> policy -> home transitions', async () => {
    let nav: ReturnType<typeof useNavigate> | null = null;
    let currentPath = '/events/alpha-night';

    const RouterProbe: React.FC = () => {
      nav = useNavigate();
      currentPath = useLocation().pathname;
      return null;
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <ThemeProvider>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/events/alpha-night']}>
              <AuthProvider>
                <RouterProbe />
                <App />
              </AuthProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      );
    });
    await flushUi();

    // Direct load on event detail page
    expect(currentPath).toBe('/events/alpha-night');
    expect(doc.title).toBe('Alpha Night | Outside.vip');

    // Navigate from event detail page -> Privacy Policy page
    await act(async () => {
      nav!('/terms/privacy-policy');
    });
    await flushUi();

    expect(currentPath).toBe('/terms/privacy-policy');
    expect(doc.title).toBe('Privacy Policy | Outside.vip');

    // Navigate from Privacy Policy -> Homepage `/`
    await act(async () => {
      nav!('/');
    });
    await flushUi();

    expect(currentPath).toBe('/');
    expect(doc.title).toBe(DEFAULT_DOCUMENT_TITLE);
    expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(
      'Discover upcoming events, find your people, and get tickets on Outside.vip.'
    );

    // Navigate to `/events` listing and `/login` -> keep default discovery title
    await act(async () => {
      nav!('/events');
    });
    await flushUi();
    expect(currentPath).toBe('/events');
    expect(doc.title).toBe(DEFAULT_DOCUMENT_TITLE);

    await act(async () => {
      nav!('/login');
    });
    await flushUi();
    expect(currentPath).toBe('/login');
    expect(doc.title).toBe(DEFAULT_DOCUMENT_TITLE);
  });
});
