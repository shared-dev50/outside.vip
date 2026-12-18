import React, { useState } from 'react';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CheckoutDialog } from '../src/components/events/CheckoutDialog';
import { ThemeProvider } from '../src/context/ThemeContext';
import { THEME_STORAGE_KEY } from '../src/lib/theme';
import { api } from '../src/lib/api';
import { CheckoutSessionResult, Event, TicketTier } from '../src/types';

const stripeCapture = vi.hoisted(() => ({
  elementsMountCount: 0,
  lastElementsProps: null as any,
  lastExpressProps: null as any,
  lastPaymentProps: null as any,
  expressAvailable: { applePay: true, googlePay: true } as
    | { applePay?: boolean; googlePay?: boolean; link?: boolean }
    | undefined,
  callOrder: [] as string[],
  elementsSubmit: vi.fn(),
  confirmPayment: vi.fn(),
  getStripePromise: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('@stripe/react-stripe-js', () => ({
  Elements: ({
    children,
    options,
    stripe,
  }: {
    children: React.ReactNode;
    options?: any;
    stripe?: any;
  }) => {
    stripeCapture.elementsMountCount += 1;
    stripeCapture.lastElementsProps = { options, stripe };
    return <div data-testid="stripe-elements">{children}</div>;
  },
  ExpressCheckoutElement: (props: any) => {
    stripeCapture.lastExpressProps = props;
    const onReadyRef = React.useRef(props.onReady);
    onReadyRef.current = props.onReady;
    React.useEffect(() => {
      onReadyRef.current?.({
        elementType: 'expressCheckout',
        availablePaymentMethods: stripeCapture.expressAvailable,
      });
    }, []);
    return <div data-testid="stripe-express-checkout-element">ExpressCheckoutElement</div>;
  },
  PaymentElement: (props: any) => {
    stripeCapture.lastPaymentProps = props;
    const onReadyRef = React.useRef(props.onReady);
    onReadyRef.current = props.onReady;
    React.useEffect(() => {
      onReadyRef.current?.();
    }, []);
    return <div data-testid="stripe-payment-element">PaymentElement</div>;
  },
  useStripe: () => ({
    confirmPayment: (...args: any[]) => {
      stripeCapture.callOrder.push('stripe.confirmPayment');
      return stripeCapture.confirmPayment(...args);
    },
  }),
  useElements: () => ({
    submit: (...args: any[]) => {
      stripeCapture.callOrder.push('elements.submit');
      return stripeCapture.elementsSubmit(...args);
    },
    getElement: () => ({ mockPaymentElement: true }),
  }),
}));

vi.mock('../src/lib/stripe', () => ({
  getStripePromise: stripeCapture.getStripePromise,
}));

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: any = null;
  currentTarget: any = null;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {}
  stopImmediatePropagation() {}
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
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== '') {
      const txt = new MiniTextNode(String(v), this.ownerDocument);
      txt.parentNode = this;
      this.childNodes.push(txt);
    }
  }
  appendChild(child: MiniNode): MiniNode {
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
    const arr = this.listeners.get(type) || [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    const arr = this.listeners.get(type) || [];
    this.listeners.set(type, arr.filter((f) => f !== fn));
  }
  dispatchEvent(evt: any): boolean {
    evt.target = this;
    let cur: MiniNode | null = this;
    while (cur) {
      evt.currentTarget = cur;
      const handlers = cur.listeners.get(evt.type) || [];
      for (const h of [...handlers]) h(evt);
      if (!evt.bubbles) break;
      cur = cur.parentNode;
    }
    return !evt.defaultPrevented;
  }
}

class MiniTextNode extends MiniNode {
  data: string;
  constructor(text: string, ownerDocument: MiniDocument | null) {
    super(3, '#text', ownerDocument);
    this.data = text;
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = v;
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = v;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  checked = false;
  disabled = false;
  type = '';
  id = '';
  name = '';
  classList = {
    toggle: (_cls: string, _force?: boolean) => {},
    add: (..._cls: string[]) => {},
    remove: (..._cls: string[]) => {},
  };

  constructor(tagName: string, ownerDocument: MiniDocument | null) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
  }
  get className(): string {
    return this.attributes.get('class') || '';
  }
  set className(v: string) {
    this.attributes.set('class', v);
  }
  setAttribute(name: string, val: string) {
    const s = String(val);
    this.attributes.set(name, s);
    if (name === 'id') this.id = s;
    if (name === 'type') this.type = s;
    if (name === 'name') this.name = s;
    if (name === 'value') this.value = s;
    if (name === 'disabled') this.disabled = true;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  focus() {}
  blur() {}
  findAll(pred: (el: MiniElement) => boolean, out: MiniElement[] = []): MiniElement[] {
    for (const c of this.childNodes) {
      if (c instanceof MiniElement) {
        if (pred(c)) out.push(c);
        c.findAll(pred, out);
      }
    }
    return out;
  }
}

class MiniDocument extends MiniNode {
  documentElement: MiniElement;
  body: MiniElement;
  head: MiniElement;
  defaultView: any = null;

  constructor() {
    super(9, '#document', null);
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string): MiniTextNode {
    return new MiniTextNode(text, this);
  }
  createComment(_text: string): MiniNode {
    return new MiniNode(8, '#comment', this);
  }
  querySelector(_sel: string): MiniElement | null {
    return null;
  }
}

function triggerFormSubmit(formEl: MiniElement) {
  const reactPropsKey = Object.keys(formEl).find((k) => k.startsWith('__reactProps$'));
  const reactProps = reactPropsKey ? (formEl as any)[reactPropsKey] : null;
  const evt = new MiniEvent('submit', { bubbles: true, cancelable: true });
  if (reactProps?.onSubmit) {
    reactProps.onSubmit(evt);
  }
}

const LocationProbe: React.FC<{ onChange: (loc: string) => void }> = ({ onChange }) => {
  const loc = useLocation();
  onChange(`${loc.pathname}${loc.search}`);
  return <div data-testid="location">{`${loc.pathname}${loc.search}`}</div>;
};

describe('Apple Pay & Google Pay Stripe Elements Checkout', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;

  const sampleTier: TicketTier = {
    id: 'tier-wallet-1',
    eventId: 'evt-wallet-1',
    name: 'General Admission',
    priceInCents: 2000,
    currency: 'USD',
    totalCapacity: 100,
    soldQuantity: 0,
    reservedQuantity: 0,
    remainingCapacity: 100,
    minPerOrder: 1,
    maxPerOrder: 10,
    status: 'ACTIVE',
    isHidden: false,
    salesDisabled: false,
    isAvailable: true,
  };

  const sampleEvent = {
    id: 'evt-wallet-1',
    slug: 'wallet-live-night',
    title: 'Outside.vip Wallet Night',
    ticketTiers: [sampleTier],
  } as Event;

  const makeSession = (overrides: Partial<CheckoutSessionResult> = {}): CheckoutSessionResult => ({
    orderNumber: 'OUT-2026-77100',
    orderAccessToken: 'oat_wallet_tok_987',
    status: 'PENDING',
    paymentProvider: 'STRIPE',
    isFreeOrder: false,
    clientSecret: 'pi_wallet_secret_123',
    publishableKey: 'pk_test_wallet_123',
    totalInCents: 2394,
    currency: 'USD',
    expiresAt: new Date(Date.now() + 25 * 60 * 1000).toISOString(),
    ...overrides,
  });

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    stripeCapture.elementsMountCount = 0;
    stripeCapture.lastElementsProps = null;
    stripeCapture.lastExpressProps = null;
    stripeCapture.lastPaymentProps = null;
    stripeCapture.expressAvailable = { applePay: true, googlePay: true };
    stripeCapture.callOrder = [];
    stripeCapture.elementsSubmit.mockReset().mockResolvedValue({});
    stripeCapture.confirmPayment.mockReset();
    stripeCapture.getStripePromise.mockClear();

    const storageMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
      clear: () => storageMap.clear(),
    };

    doc = new MiniDocument();
    const fakeWindow: any = {
      document: doc,
      localStorage: fakeStorage,
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }),
      navigator: { userAgent: 'vitest' },
      location: {
        origin: 'https://outside.vip',
        href: 'https://outside.vip/events/wallet-live-night',
        pathname: '/events/wallet-live-night',
        search: '',
        hash: '',
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: () => ({ overflow: 'auto' }),
      history: { pushState: () => {}, replaceState: () => {}, state: {} },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      Event: MiniEvent,
      MouseEvent: MiniEvent,
      CustomEvent: MiniEvent,
      HTMLInputElement: MiniElement,
      HTMLTextAreaElement: MiniElement,
      HTMLSelectElement: MiniElement,
      HTMLIFrameElement: class MiniIFrameElement {},
    };
    doc.defaultView = fakeWindow;
    (globalThis as any).window = fakeWindow;
    (globalThis as any).document = doc;
    (globalThis as any).Node = MiniNode;
    (globalThis as any).Element = MiniElement;
    (globalThis as any).HTMLElement = MiniElement;
    (globalThis as any).HTMLInputElement = MiniElement;
    (globalThis as any).HTMLIFrameElement = fakeWindow.HTMLIFrameElement;
    (globalThis as any).Event = MiniEvent;

    container = doc.createElement('div');
    doc.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.restoreAllMocks();
    delete (globalThis as any).window;
    delete (globalThis as any).document;
    delete (globalThis as any).Node;
    delete (globalThis as any).Element;
    delete (globalThis as any).HTMLElement;
    delete (globalThis as any).HTMLInputElement;
    delete (globalThis as any).HTMLIFrameElement;
    delete (globalThis as any).Event;
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  async function mountDialog(opts: {
    session?: CheckoutSessionResult;
    theme?: 'light' | 'dark';
    attendeeName?: string;
    attendeeEmail?: string;
    attendeePhone?: string;
    onLocationChange?: (loc: string) => void;
    onSessionExpired?: () => void;
  } = {}) {
    const session = opts.session ?? makeSession();
    const resolvedTheme = opts.theme ?? 'light';
    (globalThis as any).window.localStorage.setItem(THEME_STORAGE_KEY, resolvedTheme);
    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <ThemeProvider>
          <MemoryRouter initialEntries={['/events/wallet-live-night']}>
            <Routes>
              <Route
                path="/events/:slug"
                element={
                  <CheckoutDialog
                    isOpen={true}
                    onClose={vi.fn()}
                    event={sampleEvent}
                    selectedItems={[{ tier: sampleTier, quantity: 1 }]}
                    attendeeName={opts.attendeeName ?? 'Alex Buyer'}
                    attendeeEmail={opts.attendeeEmail ?? 'alex@outside.vip'}
                    attendeePhone={opts.attendeePhone ?? '+15551234567'}
                    totalInCents={session.totalInCents}
                    currency="USD"
                    paymentSession={session}
                    formatPrice={(cents) => `$${((cents || 0) / 100).toFixed(2)}`}
                    onSessionExpired={opts.onSessionExpired ?? vi.fn()}
                  />
                }
              />
              <Route
                path="/orders/:orderNumber"
                element={<LocationProbe onChange={opts.onLocationChange ?? (() => {})} />}
              />
            </Routes>
          </MemoryRouter>
        </ThemeProvider>
      );
    });
  }

  it('1 & 3: configures Elements with clientSecret, shows Express Checkout for Apple Pay & Google Pay, disables extra methods, and prevents duplicate wallets in PaymentElement', async () => {
    await mountDialog();

    expect(stripeCapture.lastElementsProps.options.clientSecret).toBe('pi_wallet_secret_123');
    expect(stripeCapture.lastExpressProps.options.paymentMethods).toEqual({
      applePay: 'auto',
      googlePay: 'auto',
      link: 'never',
      amazonPay: 'never',
      paypal: 'never',
      klarna: 'never',
    });
    expect(stripeCapture.lastExpressProps.options.emailRequired).toBe(false);
    expect(stripeCapture.lastExpressProps.options.phoneNumberRequired).toBe(false);
    expect(stripeCapture.lastExpressProps.options.billingAddressRequired).toBe(false);
    expect(stripeCapture.lastExpressProps.options.shippingAddressRequired).toBe(false);

    // PaymentElement disables Apple Pay, Google Pay, and Link so they never render twice
    expect(stripeCapture.lastPaymentProps.options.wallets).toEqual({
      applePay: 'never',
      googlePay: 'never',
      link: 'never',
    });
    expect(stripeCapture.lastPaymentProps.options.fields.billingDetails).toEqual({
      name: 'never',
      email: 'never',
      phone: 'never',
      address: 'auto',
    });

    const expressSection = container.findAll(
      (el) => el.getAttribute('data-testid') === 'express-checkout-section'
    )[0];
    expect(expressSection).toBeDefined();
    expect(expressSection.className).not.toContain('hidden');
    expect(expressSection.getAttribute('aria-hidden')).toBe('false');
    expect(expressSection.textContent).toContain('Apple Pay');
    expect(expressSection.textContent).toContain('Google Pay');

    const divider = container.findAll(
      (el) => el.getAttribute('data-testid') === 'express-checkout-divider'
    )[0];
    expect(divider).toBeDefined();
    expect(divider.textContent).toContain('Or pay with card');
  });

  it('2: cleanly hides the Express Checkout section and divider when no wallet is available', async () => {
    stripeCapture.expressAvailable = undefined;
    await mountDialog();

    const expressSection = container.findAll(
      (el) => el.getAttribute('data-testid') === 'express-checkout-section'
    )[0];
    expect(expressSection).toBeDefined();
    expect(expressSection.className).toContain('hidden');
    expect(expressSection.getAttribute('aria-hidden')).toBe('true');

    const dividers = container.findAll(
      (el) => el.getAttribute('data-testid') === 'express-checkout-divider'
    );
    expect(dividers.length).toBe(0);

    // Card form remains available
    const payBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.type === 'submit')[0];
    expect(payBtn).toBeDefined();
    expect(payBtn.disabled).toBe(false);
  });

  it('4: prevents concurrent wallet and card payment submissions using synchronous locks', async () => {
    let resolveConfirm!: (value: any) => void;
    stripeCapture.confirmPayment.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConfirm = resolve;
        })
    );
    vi.spyOn(api.orders, 'getByOrderNumber').mockResolvedValue({
      order: { id: 'ord-1', orderNumber: 'OUT-2026-77100', status: 'COMPLETED', tickets: [{ id: 'tkt-1' }] } as any,
    });

    await mountDialog();

    // Case A: While wallet sheet is open, card submit is blocked
    const resolveClick = vi.fn();
    const rejectClick = vi.fn();
    await act(async () => {
      stripeCapture.lastExpressProps.onClick({
        elementType: 'expressCheckout',
        expressPaymentType: 'apple_pay',
        resolve: resolveClick,
        reject: rejectClick,
      });
    });
    expect(resolveClick).toHaveBeenCalledTimes(1);
    expect(rejectClick).not.toHaveBeenCalled();

    const dialogForm = container.findAll((el) => el.tagName === 'FORM')[0];
    await act(async () => {
      triggerFormSubmit(dialogForm);
    });
    expect(stripeCapture.confirmPayment).not.toHaveBeenCalled();

    // Case B: Wallet confirms -> starts confirmPayment; concurrent card submit AND second wallet click are rejected
    const paymentFailed = vi.fn();
    let confirmPromise!: Promise<void>;
    await act(async () => {
      confirmPromise = stripeCapture.lastExpressProps.onConfirm({
        expressPaymentType: 'apple_pay',
        paymentFailed,
      });
    });
    expect(stripeCapture.confirmPayment).toHaveBeenCalledTimes(1);

    // Attempt concurrent card submit
    await act(async () => {
      triggerFormSubmit(dialogForm);
    });
    expect(stripeCapture.confirmPayment).toHaveBeenCalledTimes(1);

    // Attempt concurrent second wallet click
    const secondResolve = vi.fn();
    const secondReject = vi.fn();
    await act(async () => {
      stripeCapture.lastExpressProps.onClick({
        elementType: 'expressCheckout',
        expressPaymentType: 'google_pay',
        resolve: secondResolve,
        reject: secondReject,
      });
    });
    expect(secondReject).toHaveBeenCalledTimes(1);
    expect(secondResolve).not.toHaveBeenCalled();

    // Finish initial wallet confirmation cleanly
    await act(async () => {
      resolveConfirm({ paymentIntent: { id: 'pi_wallet_1', status: 'succeeded' } });
      await confirmPromise;
    });
    expect(stripeCapture.confirmPayment).toHaveBeenCalledTimes(1);
  });

  it('5: allows immediate card retry on the same order after wallet cancellation without cancelling order', async () => {
    let navLocation = '';
    stripeCapture.confirmPayment.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_retry_card', status: 'succeeded' },
    });
    vi.spyOn(api.orders, 'getByOrderNumber').mockResolvedValueOnce({
      order: { id: 'ord-1', orderNumber: 'OUT-2026-77100', status: 'COMPLETED', tickets: [{ id: 'tkt-1' }] } as any,
    });

    await mountDialog({ onLocationChange: (loc) => { navLocation = loc; } });

    const resolveClick = vi.fn();
    const rejectClick = vi.fn();
    await act(async () => {
      stripeCapture.lastExpressProps.onClick({
        elementType: 'expressCheckout',
        expressPaymentType: 'google_pay',
        resolve: resolveClick,
        reject: rejectClick,
      });
    });
    expect(resolveClick).toHaveBeenCalledTimes(1);

    // User dismisses wallet sheet
    await act(async () => {
      stripeCapture.lastExpressProps.onCancel({ elementType: 'expressCheckout' });
    });

    // Retry with card on the exact same order and clientSecret
    const dialogForm = container.findAll((el) => el.tagName === 'FORM')[0];
    await act(async () => {
      triggerFormSubmit(dialogForm);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(stripeCapture.confirmPayment).toHaveBeenCalledTimes(1);
    expect(stripeCapture.confirmPayment.mock.calls[0][0]).toMatchObject({
      clientSecret: 'pi_wallet_secret_123',
      redirect: 'if_required',
      confirmParams: {
        return_url: 'https://outside.vip/orders/OUT-2026-77100?token=oat_wallet_tok_987',
      },
    });
    expect(navLocation).toBe('/orders/OUT-2026-77100?token=oat_wallet_tok_987');
  });

  it('6: prevents wallet sheet launch and payment confirmation when the reservation hold is expired', async () => {
    const expiredSession = makeSession({
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    });
    await mountDialog({ session: expiredSession });

    const resolveClick = vi.fn();
    const rejectClick = vi.fn();
    await act(async () => {
      stripeCapture.lastExpressProps.onClick({
        elementType: 'expressCheckout',
        expressPaymentType: 'apple_pay',
        resolve: resolveClick,
        reject: rejectClick,
      });
    });
    expect(rejectClick).toHaveBeenCalledTimes(1);
    expect(resolveClick).not.toHaveBeenCalled();

    const paymentFailed = vi.fn();
    await act(async () => {
      await stripeCapture.lastExpressProps.onConfirm({
        expressPaymentType: 'apple_pay',
        paymentFailed,
      });
    });
    expect(paymentFailed).toHaveBeenCalledTimes(1);
    expect(stripeCapture.confirmPayment).not.toHaveBeenCalled();

    const dialogForm = container.findAll((el) => el.tagName === 'FORM')[0];
    await act(async () => {
      triggerFormSubmit(dialogForm);
    });
    expect(stripeCapture.confirmPayment).not.toHaveBeenCalled();
  });

  it('7: unlocks form after a declined wallet payment and notifies the wallet interface via paymentFailed', async () => {
    stripeCapture.confirmPayment
      .mockResolvedValueOnce({
        error: { message: 'Your card was declined.' },
      })
      .mockResolvedValueOnce({
        paymentIntent: { id: 'pi_second_try', status: 'succeeded' },
      });
    vi.spyOn(api.orders, 'getByOrderNumber').mockResolvedValueOnce({
      order: { id: 'ord-1', orderNumber: 'OUT-2026-77100', status: 'COMPLETED', tickets: [{ id: 'tkt-1' }] } as any,
    });

    let navLocation = '';
    await mountDialog({ onLocationChange: (loc) => { navLocation = loc; } });

    const paymentFailed = vi.fn();
    await act(async () => {
      await stripeCapture.lastExpressProps.onConfirm({
        expressPaymentType: 'apple_pay',
        paymentFailed,
      });
    });

    expect(paymentFailed).toHaveBeenCalledWith({
      reason: 'fail',
      message: 'Your card was declined.',
    });
    expect(container.textContent).toContain('Your card was declined.');

    // Form unlocked — buyer can retry with card and succeed
    const payBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.type === 'submit')[0];
    expect(payBtn.disabled).toBe(false);

    const dialogForm = container.findAll((el) => el.tagName === 'FORM')[0];
    await act(async () => {
      triggerFormSubmit(dialogForm);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(stripeCapture.confirmPayment).toHaveBeenCalledTimes(2);
    expect(navLocation).toBe('/orders/OUT-2026-77100?token=oat_wallet_tok_987');
  });

  it('8 & 10: wallet payment waits for persisted COMPLETED status, locks on pending_timeout, and remounts Elements on new clientSecret', async () => {
    vi.useFakeTimers();
    try {
      stripeCapture.confirmPayment.mockResolvedValueOnce({
        paymentIntent: { id: 'pi_wallet_pend', status: 'succeeded' },
      });
      vi.spyOn(api.orders, 'getByOrderNumber').mockResolvedValue({
        order: { id: 'ord-1', orderNumber: 'OUT-2026-77100', status: 'PENDING', tickets: [] } as any,
      });

      let setSessionState!: (s: CheckoutSessionResult) => void;
      const Harness: React.FC = () => {
        const [session, setSession] = useState(makeSession());
        setSessionState = setSession;
        return (
          <MemoryRouter>
            <CheckoutDialog
              isOpen={true}
              onClose={vi.fn()}
              event={sampleEvent}
              selectedItems={[{ tier: sampleTier, quantity: 1 }]}
              attendeeName="Alex Buyer"
              attendeeEmail="alex@outside.vip"
              attendeePhone="+15551234567"
              totalInCents={2394}
              currency="USD"
              paymentSession={session}
              formatPrice={(cents) => `$${((cents || 0) / 100).toFixed(2)}`}
              onSessionExpired={vi.fn()}
            />
          </MemoryRouter>
        );
      };

      root = createRoot(container as any);
      await act(async () => {
        root!.render(<Harness />);
      });

      const initialMountCount = stripeCapture.elementsMountCount;
      await act(async () => {
        void stripeCapture.lastExpressProps.onConfirm({
          expressPaymentType: 'google_pay',
          paymentFailed: vi.fn(),
        });
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(container.textContent).toContain('Awaiting payment verification');
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
      }

      expect(container.textContent).toContain('View Order Status');
      expect(container.textContent).not.toContain('Payment successful');

      // Wallet click is blocked during pending_timeout
      const rejectClick = vi.fn();
      await act(async () => {
        stripeCapture.lastExpressProps.onClick({
          elementType: 'expressCheckout',
          expressPaymentType: 'apple_pay',
          resolve: vi.fn(),
          reject: rejectClick,
        });
      });
      expect(rejectClick).toHaveBeenCalledTimes(1);

      // Switching to a new PaymentIntent clientSecret remounts Elements cleanly
      await act(async () => {
        setSessionState(
          makeSession({
            orderNumber: 'OUT-2026-77101',
            clientSecret: 'pi_wallet_secret_fresh_456',
          })
        );
      });
      expect(stripeCapture.elementsMountCount).toBeGreaterThan(initialMountCount);
      expect(stripeCapture.lastElementsProps.options.clientSecret).toBe('pi_wallet_secret_fresh_456');
    } finally {
      vi.useRealTimers();
    }
  });

  it('11: applies light and dark Stripe appearance and Express Checkout button themes', async () => {
    await mountDialog({ theme: 'light' });
    expect(stripeCapture.lastElementsProps.options.appearance.theme).toBe('stripe');
    expect(stripeCapture.lastElementsProps.options.appearance.variables.colorBackground).toBe('#FFFFFF');
    expect(stripeCapture.lastExpressProps.options.buttonTheme).toEqual({
      applePay: 'black',
      googlePay: 'black',
    });

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await mountDialog({ theme: 'dark' });
    expect(stripeCapture.lastElementsProps.options.appearance.theme).toBe('night');
    expect(stripeCapture.lastElementsProps.options.appearance.variables.colorBackground).toBe('#12141A');
    expect(stripeCapture.lastElementsProps.options.appearance.variables.colorText).toBe('#F3F1EC');
    expect(stripeCapture.lastExpressProps.options.buttonTheme).toEqual({
      applePay: 'white',
      googlePay: 'white',
    });
  });

  it('12: blocks wallet sheet launch when attendee phone validation fails', async () => {
    await mountDialog({ attendeePhone: '123' });

    const resolveClick = vi.fn();
    const rejectClick = vi.fn();
    await act(async () => {
      stripeCapture.lastExpressProps.onClick({
        elementType: 'expressCheckout',
        expressPaymentType: 'apple_pay',
        resolve: resolveClick,
        reject: rejectClick,
      });
    });

    expect(rejectClick).toHaveBeenCalledTimes(1);
    expect(resolveClick).not.toHaveBeenCalled();
    expect(stripeCapture.confirmPayment).not.toHaveBeenCalled();
    expect(container.textContent).toMatch(/phone number/i);
  });

  it('13: calls elements.submit() strictly before stripe.confirmPayment() for standard card payments and stops on submitError', async () => {
    let navLocation = '';
    stripeCapture.elementsSubmit
      .mockResolvedValueOnce({
        error: { type: 'validation_error', message: 'Your card number is incomplete.' },
      })
      .mockResolvedValueOnce({});
    stripeCapture.confirmPayment.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_card_after_submit', status: 'succeeded' },
    });
    vi.spyOn(api.orders, 'getByOrderNumber').mockResolvedValueOnce({
      order: {
        id: 'ord-card-1',
        orderNumber: 'OUT-2026-77100',
        status: 'COMPLETED',
        tickets: [{ id: 'tkt-1' }],
      } as any,
    });

    await mountDialog({ onLocationChange: (loc) => { navLocation = loc; } });
    const dialogForm = container.findAll((el) => el.tagName === 'FORM')[0];

    // First attempt: elements.submit() fails validation -> confirmPayment MUST NOT be called, form unlocks
    await act(async () => {
      triggerFormSubmit(dialogForm);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(stripeCapture.callOrder).toEqual(['elements.submit']);
    expect(stripeCapture.confirmPayment).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Your card number is incomplete.');

    const payBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.type === 'submit')[0];
    expect(payBtn.disabled).toBe(false);

    // Second attempt: elements.submit() succeeds -> confirmPayment runs strictly after elements.submit()
    stripeCapture.callOrder = [];
    await act(async () => {
      triggerFormSubmit(dialogForm);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(stripeCapture.callOrder).toEqual(['elements.submit', 'stripe.confirmPayment']);
    expect(stripeCapture.confirmPayment).toHaveBeenCalledTimes(1);
    expect(navLocation).toBe('/orders/OUT-2026-77100?token=oat_wallet_tok_987');
  });

  it('14: calls elements.submit() strictly before stripe.confirmPayment() for Express Checkout (Apple Pay / Google Pay) and handles submitError', async () => {
    let navLocation = '';
    stripeCapture.elementsSubmit
      .mockResolvedValueOnce({
        error: { type: 'validation_error', message: 'Wallet validation failed.' },
      })
      .mockResolvedValueOnce({});
    stripeCapture.confirmPayment.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_express_after_submit', status: 'succeeded' },
    });
    vi.spyOn(api.orders, 'getByOrderNumber').mockResolvedValueOnce({
      order: {
        id: 'ord-exp-1',
        orderNumber: 'OUT-2026-77100',
        status: 'COMPLETED',
        tickets: [{ id: 'tkt-1' }],
      } as any,
    });

    await mountDialog({ onLocationChange: (loc) => { navLocation = loc; } });

    // First Express Checkout attempt fails during elements.submit() -> calls paymentFailed and skips confirmPayment
    const firstPaymentFailed = vi.fn();
    await act(async () => {
      await stripeCapture.lastExpressProps.onConfirm({
        expressPaymentType: 'apple_pay',
        paymentFailed: firstPaymentFailed,
      });
    });

    expect(stripeCapture.callOrder).toEqual(['elements.submit']);
    expect(stripeCapture.confirmPayment).not.toHaveBeenCalled();
    expect(firstPaymentFailed).toHaveBeenCalledWith({
      reason: 'invalid_payment_data',
      message: 'Wallet validation failed.',
    });
    expect(container.textContent).toContain('Wallet validation failed.');

    // Retry via Google Pay succeeds with strict ordering ['elements.submit', 'stripe.confirmPayment']
    stripeCapture.callOrder = [];
    const secondPaymentFailed = vi.fn();
    await act(async () => {
      await stripeCapture.lastExpressProps.onConfirm({
        expressPaymentType: 'google_pay',
        paymentFailed: secondPaymentFailed,
      });
    });

    expect(stripeCapture.callOrder).toEqual(['elements.submit', 'stripe.confirmPayment']);
    expect(secondPaymentFailed).not.toHaveBeenCalled();
    expect(stripeCapture.confirmPayment).toHaveBeenCalledTimes(1);
    expect(navLocation).toBe('/orders/OUT-2026-77100?token=oat_wallet_tok_987');
  });

  it('15: blocks concurrent card submission while Express Checkout elements.submit() is still in flight', async () => {
    let resolveSubmit!: (val: any) => void;
    stripeCapture.elementsSubmit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        })
    );
    stripeCapture.confirmPayment.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_lock_during_submit', status: 'succeeded' },
    });
    vi.spyOn(api.orders, 'getByOrderNumber').mockResolvedValueOnce({
      order: {
        id: 'ord-lock-1',
        orderNumber: 'OUT-2026-77100',
        status: 'COMPLETED',
        tickets: [{ id: 'tkt-1' }],
      } as any,
    });

    await mountDialog();

    let confirmPromise!: Promise<void>;
    await act(async () => {
      confirmPromise = stripeCapture.lastExpressProps.onConfirm({
        expressPaymentType: 'apple_pay',
        paymentFailed: vi.fn(),
      });
    });

    expect(stripeCapture.callOrder).toEqual(['elements.submit']);

    // Card form submit while elements.submit() is still pending MUST be ignored
    const dialogForm = container.findAll((el) => el.tagName === 'FORM')[0];
    await act(async () => {
      triggerFormSubmit(dialogForm);
    });
    expect(stripeCapture.elementsSubmit).toHaveBeenCalledTimes(1);
    expect(stripeCapture.confirmPayment).not.toHaveBeenCalled();

    // Finish elements.submit() -> single confirmPayment runs
    await act(async () => {
      resolveSubmit({});
      await confirmPromise;
    });
    expect(stripeCapture.callOrder).toEqual(['elements.submit', 'stripe.confirmPayment']);
    expect(stripeCapture.confirmPayment).toHaveBeenCalledTimes(1);
  });
});
