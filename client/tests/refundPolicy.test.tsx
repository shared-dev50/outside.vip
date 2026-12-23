import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Footer } from '../src/components/layout/Footer';
import { RefundPolicyPage } from '../src/pages/RefundPolicyPage';

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  button = 0;
  metaKey = false;
  altKey = false;
  ctrlKey = false;
  shiftKey = false;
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
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (val) this.appendChild(new MiniText(String(val), this.ownerDocument));
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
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
  dispatchEvent(event: MiniEvent): boolean {
    if (!event.target) event.target = this;
    let curr: MiniNode | null = this;
    while (curr) {
      event.currentTarget = curr;
      const fns = [...(curr.listeners.get(event.type) ?? [])];
      for (const fn of fns) {
        fn(event);
        if (event.propagationStopped) break;
      }
      if (!event.bubbles || event.propagationStopped) break;
      curr = curr.parentNode;
    }
    return !event.defaultPrevented;
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(text: string, doc: MiniDocument | null) {
    super(3, '#text', doc);
    this.data = text;
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(val: string) {
    this.data = String(val);
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(val: string) {
    this.data = String(val);
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attrs = new Map<string, string>();
  style: Record<string, string> = {};

  constructor(tag: string, doc: MiniDocument | null) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
  }
  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(val: string) {
    this.attrs.set('class', val);
  }
  setAttribute(name: string, val: string) {
    this.attrs.set(name.toLowerCase(), String(val));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name.toLowerCase());
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }
  findAll(predicate: (el: MiniElement) => boolean, out: MiniElement[] = []): MiniElement[] {
    for (const child of this.childNodes) {
      if (child instanceof MiniElement) {
        if (predicate(child)) out.push(child);
        child.findAll(predicate, out);
      }
    }
    return out;
  }
}

class MiniDocument extends MiniNode {
  title = 'Outside.vip — Event Discovery & Tickets';
  documentElement: MiniElement;
  head: MiniElement;
  body: MiniElement;
  defaultView: any = null;
  activeElement: any = null;
  visibilityState = 'visible';

  constructor() {
    super(9, '#document', null);
    this.ownerDocument = this;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);

    const defaultDesc = this.createElement('meta');
    defaultDesc.setAttribute('name', 'description');
    defaultDesc.setAttribute('content', 'Default description');
    this.head.appendChild(defaultDesc);
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }
  createComment(text: string): MiniText {
    return new MiniText(text, this);
  }
  createDocumentFragment(): MiniNode {
    return new MiniNode(11, '#document-fragment', this);
  }
  querySelectorAll(): MiniElement[] {
    return [];
  }
  querySelector(selector: string): MiniElement | null {
    const match = selector.match(/^meta\[(name|property)="([^"]+)"\]$/);
    if (!match) return null;
    const [, attr, key] = match;
    return (
      this.head.findAll(
        (el) => el.tagName === 'META' && el.getAttribute(attr) === key
      )[0] ?? null
    );
  }
}

function setupMiniDom() {
  const doc = new MiniDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const win: any = {
    document: doc,
    location: {
      origin: 'https://out-side.vip',
      href: 'https://out-side.vip/terms/refund-policy',
      pathname: '/terms/refund-policy',
      search: '',
      hash: '',
    },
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
    navigator: { userAgent: 'vitest' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  doc.defaultView = win;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).HTMLElement = MiniElement;
  (globalThis as any).HTMLInputElement = MiniElement;
  (globalThis as any).HTMLTextAreaElement = MiniElement;
  (globalThis as any).HTMLSelectElement = MiniElement;
  (globalThis as any).HTMLIFrameElement = win.HTMLIFrameElement;
  (globalThis as any).ShadowRoot = win.ShadowRoot;
  (globalThis as any).SVGElement = MiniElement;
  (globalThis as any).Element = MiniElement;
  (globalThis as any).Node = MiniNode;
  (globalThis as any).Event = MiniEvent;
  (globalThis as any).MouseEvent = MiniEvent;
  return { doc, container };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('RefundPolicyPage & Footer integration', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;

  beforeEach(() => {
    ({ doc, container } = setupMiniDom());
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
  });

  it('renders /terms/refund-policy publicly with all 11 sections, verified policy wording, contact links, and legal entity placeholder', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/terms/refund-policy']}>
        <Routes>
          <Route path="/terms/refund-policy" element={<RefundPolicyPage />} />
        </Routes>
      </MemoryRouter>
    );

    expect(html).toContain('Outside.vip Refund Policy');
    expect(html).toContain('Operated by:</span> Outside.vip');
    expect(html).not.toContain('out-side.Vip');
    expect(html).toContain('1. Introduction');
    expect(html).toContain('2. Who Handles Refunds?');
    expect(html).toContain('3. Event Cancellations and Postponements');
    expect(html).toContain('4. Refund Requests');
    expect(html).toContain('5. Partial Refunds');
    expect(html).toContain('6. Payment Processing Fees');
    expect(html).toContain('7. Failed or Late Payments');
    expect(html).toContain('8. Refund Processing Time');
    expect(html).toContain('9. No Guarantee of Automatic Refunds');
    expect(html).toContain('10. Policy Updates');
    expect(html).toContain('11. Contact');

    // Reflects verified implementation details
    expect(html).toContain('Cancelling an event on Outside.vip does not automatically issue refunds');
    expect(html).toContain('not refunded by default on standard ticket refunds');
    expect(html).toContain('flagged for manual review and handled by our support team');
    expect(html).toContain('checked in for admission are generally not eligible');

    // Contact links
    expect(html).toContain('mailto:support@out-side.vip');
    expect(html).not.toContain('outsidevip.events@gmail.com');
    expect(html).toContain('https://out-side.vip');

    // Style guardrails: zero em dashes, en dashes, double dashes, or unnecessary hyphens
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('\u2013');
    expect(html).not.toContain(' -- ');
    const prose = html.replace(/<[^>]+>/g, ' ');
    const hyphenated = [...new Set(prose.match(/\b[a-zA-Z0-9]+-[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*\b/g) || [])];
    expect(hyphenated).toEqual(['out-side']);

    // Supports dark theme classes cleanly
    expect(html).toContain('dark:bg-[#14161D]');
    expect(html).toContain('dark:text-[#F3F1EC]');
  });

  it('sets document title and SEO meta tags on mount and restores them on unmount', async () => {
    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/terms/refund-policy']}>
          <RefundPolicyPage />
        </MemoryRouter>
      );
    });
    await flushMicrotasks();

    expect(doc.title).toBe('Refund Policy | Outside.vip');
    expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toContain(
      'Outside.vip Refund Policy'
    );
    expect(doc.querySelector('meta[property="og:title"]')?.getAttribute('content')).toBe(
      'Refund Policy | Outside.vip'
    );

    await act(async () => {
      root!.unmount();
    });
    root = null;

    expect(doc.title).toBe('Outside.vip — Event Discovery & Tickets');
    expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(
      'Default description'
    );
    expect(doc.querySelector('meta[property="og:title"]')).toBeNull();
  });

  it('renders Refund Policy in Footer alongside all existing links and navigates to /terms/refund-policy when clicked', async () => {
    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<div>Discover Landing Stub</div>} />
            <Route path="/terms/refund-policy" element={<RefundPolicyPage />} />
          </Routes>
          <Footer />
        </MemoryRouter>
      );
    });
    await flushMicrotasks();

    const links = container.findAll((el) => el.tagName === 'A');
    const hrefs = links.map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/');
    expect(hrefs).toContain('/events');
    expect(hrefs).toContain('/terms/refund-policy');
    expect(hrefs).toContain('/organizer');
    expect(hrefs).toContain('/organizer/events/new');

    const contactBtn = container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Contact');
    expect(contactBtn).toBeDefined();

    const refundLink = links.find((a) => a.getAttribute('href') === '/terms/refund-policy');
    expect(refundLink).toBeDefined();
    expect(refundLink!.textContent.trim()).toBe('Refund Policy');

    await act(async () => {
      refundLink!.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('Outside.vip Refund Policy');
    expect(doc.title).toBe('Refund Policy | Outside.vip');
  });
});
