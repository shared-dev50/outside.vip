import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Footer } from '../src/components/layout/Footer';
import { api } from '../src/lib/api';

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
      for (const fn of list) fn.call(current, evt);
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

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  disabled = false;
  type = '';
  constructor(tag: string, doc: MiniDocument) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
  }
  setAttribute(name: string, val: string) {
    const str = String(val);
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
    return new MiniTextNode(String(text), this);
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
    HTMLIFrameElement: class {},
    ShadowRoot: class {},
    SVGElement: MiniElement,
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    CustomEvent: MiniEvent,
    location: { origin: 'https://outside.vip', href: 'https://outside.vip/', pathname: '/', search: '', hash: '' },
    history: { state: {}, replaceState: vi.fn(), pushState: vi.fn() },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setTimeout,
    clearTimeout,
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
  (globalThis as any).HTMLIFrameElement = win.HTMLIFrameElement;
  (globalThis as any).ShadowRoot = win.ShadowRoot;
  (globalThis as any).Event = MiniEvent;
  (globalThis as any).MouseEvent = MiniEvent;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { container };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function triggerReactInput(el: MiniElement, val: string) {
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  if (!propsKey) throw new Error('Missing reactProps on input');
  (el as any)[propsKey].onChange({ target: { value: val } });
}

describe('Footer Contact Link & ContactModal UI', () => {
  let container: MiniElement;
  let root: Root | null = null;

  beforeEach(() => {
    ({ container } = setupMiniDom());
    vi.restoreAllMocks();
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

  const renderFooter = async () => {
    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/']}>
          <Footer />
        </MemoryRouter>
      );
    });
    await flushMicrotasks();
  };

  it('preserves existing footer links alongside Contact and opens mobile-responsive modal with loading, clear-on-success, and close controls', async () => {
    let resolveSubmit!: (val: { submitted: boolean; message: string }) => void;
    const submitSpy = vi.spyOn(api.contact, 'submit').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        })
    );

    await renderFooter();

    // Preserves existing footer navigation links cleanly
    const links = container.findAll((el) => el.tagName === 'A');
    const hrefs = links.map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/');
    expect(hrefs).toContain('/events');
    expect(hrefs).toContain('/organizer');
    expect(hrefs).toContain('/organizer/events/new');
    expect(container.textContent).toContain('Discover Events');
    expect(container.textContent).toContain('Organizer Portal');
    expect(container.textContent).toContain('Create an Event');

    const contactBtn = container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Contact');
    expect(contactBtn).toBeDefined();

    await act(async () => {
      contactBtn!.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();

    const dialog = container.findAll((el) => el.getAttribute('role') === 'dialog')[0];
    expect(dialog).toBeDefined();
    expect(dialog.textContent).toContain('Contact Outside.vip');

    const nameInput = dialog.findAll((el) => el.getAttribute('name') === 'name')[0];
    const emailInput = dialog.findAll((el) => el.getAttribute('name') === 'email')[0];
    const subjectInput = dialog.findAll((el) => el.getAttribute('name') === 'subject')[0];
    const messageInput = dialog.findAll((el) => el.getAttribute('name') === 'message')[0];
    const formEl = dialog.findAll((el) => el.tagName === 'FORM')[0];
    expect(nameInput && emailInput && subjectInput && messageInput && formEl).toBeTruthy();

    // Invalid empty submit shows validation alert without calling API
    const formPropsKey = Object.keys(formEl).find((k) => k.startsWith('__reactProps$'))!;
    await act(async () => {
      (formEl as any)[formPropsKey].onSubmit({ preventDefault: () => {} });
    });
    await flushMicrotasks();
    expect(submitSpy).not.toHaveBeenCalled();
    expect(dialog.findAll((el) => el.getAttribute('role') === 'alert')[0]).toBeDefined();

    // Fill valid fields and submit
    await act(async () => {
      triggerReactInput(nameInput, 'Zainab Guest');
      triggerReactInput(emailInput, 'zainab@example.com');
      triggerReactInput(subjectInput, 'Order Question');
      triggerReactInput(messageInput, 'Hi team, I had a quick question about group passes.');
    });

    await act(async () => {
      (formEl as any)[formPropsKey].onSubmit({ preventDefault: () => {} });
    });

    expect(submitSpy).toHaveBeenCalledWith({
      name: 'Zainab Guest',
      email: 'zainab@example.com',
      subject: 'Order Question',
      message: 'Hi team, I had a quick question about group passes.',
    });

    const sendingBtn = dialog
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('Sending...'));
    expect(sendingBtn?.disabled).toBe(true);

    await act(async () => {
      resolveSubmit({
        submitted: true,
        message: 'Your message has been sent. Our team will follow up via email.',
      });
    });
    await flushMicrotasks();

    const statusBanner = dialog.findAll((el) => el.getAttribute('role') === 'status')[0];
    expect(statusBanner?.textContent).toContain('Your message has been sent');
    // Fields cleared on success
    expect(nameInput.value).toBe('');
    expect(emailInput.value).toBe('');
    expect(subjectInput.value).toBe('');
    expect(messageInput.value).toBe('');

    // Visitor can close cleanly
    const closeBtn = dialog
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Close');
    expect(closeBtn).toBeDefined();
    await act(async () => {
      closeBtn!.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();
    expect(container.findAll((el) => el.getAttribute('role') === 'dialog')).toHaveLength(0);
  });

  it('shows a clear error message when submission fails and preserves entered text for retry', async () => {
    vi.spyOn(api.contact, 'submit').mockRejectedValueOnce(
      Object.assign(new Error('Unable to send your message right now. Please try again shortly.'), {
        statusCode: 503,
      })
    );

    await renderFooter();

    const contactBtn = container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Contact')!;
    await act(async () => {
      contactBtn.dispatchEvent(new MiniEvent('click'));
    });
    await flushMicrotasks();

    const dialog = container.findAll((el) => el.getAttribute('role') === 'dialog')[0];
    const nameInput = dialog.findAll((el) => el.getAttribute('name') === 'name')[0];
    const emailInput = dialog.findAll((el) => el.getAttribute('name') === 'email')[0];
    const subjectInput = dialog.findAll((el) => el.getAttribute('name') === 'subject')[0];
    const messageInput = dialog.findAll((el) => el.getAttribute('name') === 'message')[0];
    const formEl = dialog.findAll((el) => el.tagName === 'FORM')[0];
    const formPropsKey = Object.keys(formEl).find((k) => k.startsWith('__reactProps$'))!;

    await act(async () => {
      triggerReactInput(nameInput, 'Samira Visitor');
      triggerReactInput(emailInput, 'samira@example.com');
      triggerReactInput(subjectInput, 'Need support');
      triggerReactInput(messageInput, 'Please help me update my contact info.');
    });

    await act(async () => {
      (formEl as any)[formPropsKey].onSubmit({ preventDefault: () => {} });
    });
    await flushMicrotasks();

    const alertBanner = dialog.findAll((el) => el.getAttribute('role') === 'alert')[0];
    expect(alertBanner?.textContent).toContain('Unable to send your message right now');
    expect(nameInput.value).toBe('Samira Visitor');
    expect(messageInput.value).toBe('Please help me update my contact info.');
  });
});
