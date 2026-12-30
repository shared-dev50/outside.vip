import { createRequire } from 'node:module';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OrganizerDashboardPage } from '../src/pages/OrganizerDashboardPage';
import { EventQrCodeModal } from '../src/components/organizer/EventQrCodeModal';
import { AuthContext } from '../src/context/AuthContext';
import { OrganizerDashboardStats, OrganizerEventItem, User } from '../src/types';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs') as {
  PNG: {
    sync: {
      read: (buffer: Buffer) => { width: number; height: number; data: Buffer };
    };
  };
};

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
  listeners = new Map<string, Array<(evt: any) => void>>();
  style: Record<string, string> = {};
  value = '';
  disabled = false;
  href = '';
  download = '';
  src = '';
  alt = '';
  className = '';
  classList: {
    add: (...classes: string[]) => void;
    remove: (...classes: string[]) => void;
    contains: (cls: string) => boolean;
  };
  clickedCount = 0;

  constructor(tagName: string, ownerDocument: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
    this.classList = {
      add: (...cls: string[]) => {
        const next = new Set(this.className.split(/\s+/).filter(Boolean).concat(cls));
        this.className = Array.from(next).join(' ');
      },
      remove: (...cls: string[]) => {
        const removeSet = new Set(cls);
        this.className = this.className
          .split(/\s+/)
          .filter((c) => c && !removeSet.has(c))
          .join(' ');
      },
      contains: (c: string) => this.className.split(/\s+/).includes(c),
    };
  }

  get nodeName() {
    return this.tagName;
  }

  setAttribute(name: string, val: string) {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === 'class') this.className = str;
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = str;
    if (name === 'href') this.href = str;
    if (name === 'download') this.download = str;
    if (name === 'src') this.src = str;
    if (name === 'alt') this.alt = str;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
    if (name === 'class') this.className = '';
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || null;
    if (name === 'src') return this.attributes.get('src') ?? (this.src || null);
    if (name === 'alt') return this.attributes.get('alt') ?? (this.alt || null);
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  hasAttribute(name: string) {
    return this.attributes.has(name);
  }

  addEventListener(type: string, fn: (evt: any) => void) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (evt: any) => void) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      list.filter((f) => f !== fn)
    );
  }

  dispatchEvent(evt: any): boolean {
    if (!evt.target) evt.target = this;
    let current: MiniElement | null = this;
    while (current) {
      evt.currentTarget = current;
      const handlers = current.listeners.get(evt.type) || [];
      for (const fn of handlers) {
        fn(evt);
      }
      if (evt.propagationStopped || !evt.bubbles) break;
      current = current.parentNode;
    }
    return !evt.defaultPrevented;
  }

  click() {
    this.clickedCount += 1;
    if (this.tagName === 'A') {
      this.ownerDocument.clickedAnchors.push({
        href: this.href || this.getAttribute('href') || '',
        download: this.download || this.getAttribute('download') || '',
      });
    }
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }

  focus() {}
  select() {}

  findAll(predicate: (el: MiniElement) => boolean, acc: MiniElement[] = []): MiniElement[] {
    if (predicate(this)) acc.push(this);
    for (const child of this.childNodes) {
      if (child instanceof MiniElement) {
        child.findAll(predicate, acc);
      }
    }
    return acc;
  }

  findByTestId(testId: string): MiniElement | undefined {
    return this.findAll((el) => el.getAttribute('data-testid') === testId)[0];
  }
}

class MiniDocument {
  nodeType = 9;
  defaultView: any = null;
  documentElement: MiniElement;
  body: MiniElement;
  head: MiniElement;
  clickedAnchors: Array<{ href: string; download: string }> = [];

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

  execCommand(_cmd: string) {
    return false;
  }

  addEventListener() {}
  removeEventListener() {}
}

function installMiniDom(origin = 'https://outside.vip') {
  const doc = new MiniDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const windowListeners = new Map<string, Array<(evt: any) => void>>();
  const win: any = {
    document: doc,
    location: {
      origin,
      href: `${origin}/organizer/dashboard`,
      pathname: '/organizer/dashboard',
      search: '',
      hash: '',
    },
    history: {
      replaceState: vi.fn(),
      pushState: vi.fn(),
    },
    navigator: {
      userAgent: 'vitest',
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    },
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    CustomEvent: MiniEvent,
    KeyboardEvent: MiniEvent,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLTextAreaElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLIFrameElement: class {},
    ShadowRoot: class {},
    SVGElement: MiniElement,
    Element: MiniElement,
    Node: MiniNode,
    addEventListener: (type: string, fn: (evt: any) => void) => {
      const list = windowListeners.get(type) || [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (evt: any) => void) => {
      const list = windowListeners.get(type) || [];
      windowListeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    },
    getComputedStyle: () => ({}),
    scrollTo: vi.fn(),
  };

  doc.defaultView = win;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: win.navigator,
    configurable: true,
    writable: true,
  });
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

  return { doc, win, container };
}

async function flushAsync(ms = 40) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('Automatic Event QR Code Generation (Organizer Dashboard)', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;
  let doc: MiniDocument | null = null;
  let win: any = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    const dom = installMiniDom('https://outside.vip');
    container = dom.container;
    doc = dom.doc;
    win = dom.win;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container = null;
    doc = null;
    win = null;
  });

  const ownerUser: User = {
    id: 'org-qr-owner-1',
    email: 'owner@outside.vip',
    name: 'QR Event Owner',
    role: 'ORGANIZER',
    emailVerified: true,
    organizer: { id: 'prof-qr-1', displayName: 'Sol Collective', slug: 'sol-collective' },
  };

  const sampleStats: OrganizerDashboardStats = {
    totalEvents: 4,
    publishedEvents: 1,
    draftEvents: 1,
    ticketsSold: 12,
    grossRevenueInCents: 30000,
    grossRevenueFormatted: '$300.00',
    currency: 'USD',
  };

  const makeOrganizerEvent = (overrides: Partial<OrganizerEventItem> = {}): OrganizerEventItem => ({
    id: 'evt-pub-1',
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
    ticketTiers: [],
    isOwner: true,
    accessRole: 'OWNER',
    permissions: null,
    totalCapacity: 100,
    ticketsSold: 12,
    revenueInCents: 30000,
    revenueFormatted: '$300.00',
    ...overrides,
  });

  it('1. Shows QR action only for PUBLISHED events with valid slugs, generates QR on demand, and decodes to the canonical public event URL', async () => {
    const publishedEvent = makeOrganizerEvent({
      id: 'evt-pub-1',
      slug: 'rooftop-sessions',
      title: 'Rooftop Sessions',
      status: 'PUBLISHED',
    });
    const draftEvent = makeOrganizerEvent({
      id: 'evt-draft-1',
      slug: 'secret-draft',
      title: 'Secret Draft',
      status: 'DRAFT',
    });
    const preLaunchEvent = makeOrganizerEvent({
      id: 'evt-prelaunch-1',
      slug: 'upcoming-preview',
      title: 'Upcoming Preview',
      status: 'PRE_LAUNCH',
    });
    const cancelledEvent = makeOrganizerEvent({
      id: 'evt-cancelled-1',
      slug: 'cancelled-show',
      title: 'Cancelled Show',
      status: 'CANCELLED',
    });
    const missingSlugPublished = makeOrganizerEvent({
      id: 'evt-pub-noslug',
      slug: '   ',
      title: 'No Slug Event',
      status: 'PUBLISHED',
    });

    const toDataUrlSpy = vi.spyOn(QRCode, 'toDataURL');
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
                initialStats={sampleStats}
                initialEvents={[
                  publishedEvent,
                  draftEvent,
                  preLaunchEvent,
                  cancelledEvent,
                  missingSlugPublished,
                ]}
              />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    });

    // QR button exists ONLY for the published event with a valid slug
    const qrButton = container!.findByTestId(`open-event-qr-${publishedEvent.id}`);
    expect(qrButton).toBeDefined();
    expect(container!.findByTestId(`open-event-qr-${draftEvent.id}`)).toBeUndefined();
    expect(container!.findByTestId(`open-event-qr-${preLaunchEvent.id}`)).toBeUndefined();
    expect(container!.findByTestId(`open-event-qr-${cancelledEvent.id}`)).toBeUndefined();
    expect(container!.findByTestId(`open-event-qr-${missingSlugPublished.id}`)).toBeUndefined();

    // Event rows remain non-clickable
    const rows = container!.findAll((el) => el.tagName === 'TR');
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.listeners.get('click') || []).toHaveLength(0);
    }

    // QR code is NOT generated before the modal opens
    expect(toDataUrlSpy).not.toHaveBeenCalled();

    // Click QR icon button to open modal and generate QR on demand
    await act(async () => {
      qrButton!.click();
    });
    await flushAsync(80);

    expect(toDataUrlSpy).toHaveBeenCalledTimes(1);
    expect(toDataUrlSpy).toHaveBeenCalledWith(
      'https://outside.vip/events/rooftop-sessions',
      expect.objectContaining({
        type: 'image/png',
        width: 1024,
      })
    );

    const modal = container!.findByTestId('event-qr-modal');
    expect(modal).toBeDefined();
    expect(container!.findByTestId('event-qr-title')?.textContent).toBe('Rooftop Sessions');
    expect(modal!.textContent).toContain('Scan to view event');
    expect(container!.findByTestId('event-qr-url')?.textContent).toBe(
      'https://outside.vip/events/rooftop-sessions'
    );

    // Verify generated PNG is genuinely scannable and resolves to the canonical public event URL
    const qrImg = container!.findByTestId('event-qr-image');
    expect(qrImg).toBeDefined();
    const dataUrl = qrImg!.getAttribute('src') || '';
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true);

    const pngBuffer = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
    const decodedPng = PNG.sync.read(pngBuffer);
    expect(decodedPng.width).toBe(1024);
    expect(decodedPng.height).toBe(1024);
    const scanned = jsQR(
      new Uint8ClampedArray(decodedPng.data),
      decodedPng.width,
      decodedPng.height
    );
    expect(scanned?.data).toBe('https://outside.vip/events/rooftop-sessions');
  });

  it('2. Supports PNG download, Copy link, native Web Share API, and clipboard fallback when Web Share is unavailable', async () => {
    const publishedEvent = makeOrganizerEvent({
      id: 'evt-pub-share',
      slug: 'midnight-echo',
      title: 'Midnight Echo',
      status: 'PUBLISHED',
    });
    const canonicalUrl = 'https://outside.vip/events/midnight-echo';
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    const nativeShareMock = vi.fn().mockResolvedValue(undefined);
    win.navigator.clipboard = { writeText: writeTextMock };
    win.navigator.share = nativeShareMock;

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <EventQrCodeModal
          isOpen={true}
          onClose={vi.fn()}
          event={publishedEvent}
        />
      );
    });
    await flushAsync(80);

    // 1) Download PNG triggers anchor download with sanitized filename and PNG data URL
    const downloadBtn = container!.findByTestId('event-qr-download');
    expect(downloadBtn).toBeDefined();
    expect(downloadBtn!.disabled).toBe(false);
    await act(async () => {
      downloadBtn!.click();
    });

    expect(doc!.clickedAnchors).toHaveLength(1);
    expect(doc!.clickedAnchors[0].download).toBe('midnight-echo-qr.png');
    expect(doc!.clickedAnchors[0].href.startsWith('data:image/png;base64,')).toBe(true);
    expect(container!.findByTestId('event-qr-feedback')?.textContent).toContain(
      'QR code PNG downloaded.'
    );

    // 2) Copy link writes canonical URL to clipboard and shows success feedback
    const copyBtn = container!.findByTestId('event-qr-copy');
    await act(async () => {
      copyBtn!.click();
    });
    await flushAsync(20);

    expect(writeTextMock).toHaveBeenCalledWith(canonicalUrl);
    expect(container!.findByTestId('event-qr-feedback')?.textContent).toContain(
      'Event link copied to clipboard.'
    );
    expect(copyBtn!.textContent).toContain('Copied');

    // 3) Share uses native Web Share API when supported
    const shareBtn = container!.findByTestId('event-qr-share');
    await act(async () => {
      shareBtn!.click();
    });
    await flushAsync(20);

    expect(nativeShareMock).toHaveBeenCalledWith({
      title: 'Midnight Echo',
      text: 'Check out Midnight Echo',
      url: canonicalUrl,
    });
    expect(container!.findByTestId('event-qr-feedback')?.textContent).toContain(
      'Event link shared.'
    );

    // 4) Share AbortError (user cancels native share dialog) does not show an error or copy
    writeTextMock.mockClear();
    const abortErr = new Error('Share canceled');
    abortErr.name = 'AbortError';
    nativeShareMock.mockRejectedValueOnce(abortErr);

    await act(async () => {
      shareBtn!.click();
    });
    await flushAsync(20);

    expect(writeTextMock).not.toHaveBeenCalled();

    // 5) Share gracefully falls back to copying link when navigator.share is unavailable
    delete win.navigator.share;
    await act(async () => {
      shareBtn!.click();
    });
    await flushAsync(20);

    expect(writeTextMock).toHaveBeenCalledWith(canonicalUrl);
    expect(container!.findByTestId('event-qr-feedback')?.textContent).toContain(
      'Event link copied to clipboard.'
    );
  });

  it('3. Does not render the modal for non-published events and shows error feedback when clipboard fails', async () => {
    const draftEvent = makeOrganizerEvent({
      id: 'evt-draft-only',
      slug: 'draft-slug',
      title: 'Draft Only',
      status: 'DRAFT',
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <EventQrCodeModal
          isOpen={true}
          onClose={vi.fn()}
          event={draftEvent}
        />
      );
    });
    expect(container!.findByTestId('event-qr-modal')).toBeUndefined();

    // Verify clipboard failure surfaces clear error feedback
    const publishedEvent = makeOrganizerEvent({
      id: 'evt-pub-err',
      slug: 'error-check',
      title: 'Error Check',
      status: 'PUBLISHED',
    });
    win.navigator.clipboard = {
      writeText: vi.fn().mockRejectedValue(new Error('Permission denied')),
    };
    delete win.navigator.share;

    await act(async () => {
      root!.render(
        <EventQrCodeModal
          isOpen={true}
          onClose={vi.fn()}
          event={publishedEvent}
        />
      );
    });
    await flushAsync(80);

    const copyBtn = container!.findByTestId('event-qr-copy');
    await act(async () => {
      copyBtn!.click();
    });
    await flushAsync(20);

    const feedback = container!.findByTestId('event-qr-feedback');
    expect(feedback?.getAttribute('role')).toBe('alert');
    expect(feedback?.textContent).toContain('Unable to copy link');
  });
});
