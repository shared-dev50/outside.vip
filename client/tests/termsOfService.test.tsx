import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Footer } from '../src/components/layout/Footer';
import { TermsOfServicePage } from '../src/pages/TermsOfServicePage';
import { PrivacyPolicyPage } from '../src/pages/PrivacyPolicyPage';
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
      href: 'https://out-side.vip/terms/terms-of-service',
      pathname: '/terms/terms-of-service',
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

describe('TermsOfServicePage & Legal Footer Integration', () => {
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

  it('renders /terms/terms-of-service publicly with all sections, verified business rules, exact brand and domain details, and no em/en dashes', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/terms/terms-of-service']}>
        <Routes>
          <Route path="/terms/terms-of-service" element={<TermsOfServicePage />} />
        </Routes>
      </MemoryRouter>
    );

    expect(html).toContain('Outside.vip Terms of Service');
    expect(html).toContain('Operated by:</span> Outside.vip');
    expect(html).not.toContain('out-side.Vip');
    expect(html).toContain('https://out-side.vip');
    expect(html).toContain('mailto:support@out-side.vip');
    expect(html).not.toContain('outsidevip.events@gmail.com');

    // Links to sibling legal policies
    expect(html).toContain('href="/terms/privacy-policy"');
    expect(html).toContain('href="/terms/refund-policy"');

    // All 22 headings
    expect(html).toContain('1. Acceptance of Terms');
    expect(html).toContain('2. About Outside.vip');
    expect(html).toContain('3. Eligibility, Accounts and Security');
    expect(html).toContain('4. Attendee Responsibilities');
    expect(html).toContain('5. Organizer Responsibilities and Event Listings');
    expect(html).toContain('6. Ticket Purchases, Pricing and Fees');
    expect(html).toContain('7. Payments and Stripe Processing');
    expect(html).toContain('8. Organizer Onboarding, Transfers and Payouts');
    expect(html).toContain('9. Event Cancellations, Postponements and Refunds');
    expect(html).toContain('10. Tickets, QR Codes and Event Admission');
    expect(html).toContain('11. Complimentary Tickets');
    expect(html).toContain('12. Promotional Links and Traffic Reporting');
    expect(html).toContain('13. Prohibited Activities and Fraud');
    expect(html).toContain('14. Intellectual Property and Content Licences');
    expect(html).toContain('15. Platform Availability and Service Changes');
    expect(html).toContain('16. Account Suspension and Termination');
    expect(html).toContain('17. Third Party Services');
    expect(html).toContain('18. Disclaimers and Limitation of Liability');
    expect(html).toContain('19. Indemnification');
    expect(html).toContain('20. Disputes and Governing Law');
    expect(html).toContain('21. Changes to These Terms');
    expect(html).toContain('22. Contact Information');

    // Verified platform rules
    expect(html).toContain('Traffic metrics do not represent sales attribution');
    expect(html).toContain('does not provide an automated ticket transfer system or a ticket resale marketplace');
    expect(html).toContain('Transfers and bank payouts are not guaranteed or instantaneous');
    expect(html).toContain('does not automatically trigger refunds from the platform');
    expect(html).toContain('Formal corporate registration for Outside.vip is currently in progress');

    // Style guardrails: zero em dashes, en dashes, double dash separators, or unnecessary hyphens
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('\u2013');
    expect(html).not.toContain(' -- ');
    const prose = html.replace(/<[^>]+>/g, ' ');
    const hyphenated = [...new Set(prose.match(/\b[a-zA-Z0-9]+-[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*\b/g) || [])];
    expect(hyphenated).toEqual(['out-side']);

    // Light and dark theme classes
    expect(html).toContain('bg-white');
    expect(html).toContain('dark:bg-[#14161D]');
    expect(html).toContain('dark:text-[#F3F1EC]');
  });

  it('sets document title and SEO metadata on mount and restores them cleanly on unmount', async () => {
    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/terms/terms-of-service']}>
          <TermsOfServicePage />
        </MemoryRouter>
      );
    });
    await flushMicrotasks();

    expect(doc.title).toBe('Terms of Service | Outside.vip');
    expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toContain(
      'Outside.vip Terms of Service'
    );
    expect(doc.querySelector('meta[property="og:title"]')?.getAttribute('content')).toBe(
      'Terms of Service | Outside.vip'
    );
    expect(doc.querySelector('meta[property="og:url"]')?.getAttribute('content')).toBe(
      'https://out-side.vip/terms/terms-of-service'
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

  it('navigates from Footer to Terms of Service, Privacy Policy, and Refund Policy while preserving all existing footer links', async () => {
    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<div>Discover Landing Stub</div>} />
            <Route path="/terms/terms-of-service" element={<TermsOfServicePage />} />
            <Route path="/terms/privacy-policy" element={<PrivacyPolicyPage />} />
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
    expect(hrefs).toContain('/terms/privacy-policy');
    expect(hrefs).toContain('/terms/terms-of-service');
    expect(hrefs).toContain('/organizer');
    expect(hrefs).toContain('/organizer/events/new');

    const contactBtn = container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Contact');
    expect(contactBtn).toBeDefined();

    // Navigate to Terms of Service
    const tosLink = links.find((a) => a.getAttribute('href') === '/terms/terms-of-service')!;
    expect(tosLink.textContent.trim()).toBe('Terms of Service');
    await act(async () => {
      tosLink.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('Outside.vip Terms of Service');
    expect(doc.title).toBe('Terms of Service | Outside.vip');

    // Navigate to Privacy Policy
    const privacyLink = container
      .findAll((el) => el.tagName === 'A' && el.getAttribute('href') === '/terms/privacy-policy')
      .pop()!;
    await act(async () => {
      privacyLink.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('Outside.vip Privacy Policy');
    expect(doc.title).toBe('Privacy Policy | Outside.vip');

    // Navigate to Refund Policy
    const refundLink = container
      .findAll((el) => el.tagName === 'A' && el.getAttribute('href') === '/terms/refund-policy')
      .pop()!;
    await act(async () => {
      refundLink.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('Outside.vip Refund Policy');
    expect(doc.title).toBe('Refund Policy | Outside.vip');
  });
});
