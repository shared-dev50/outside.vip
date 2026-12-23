import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import App from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { ThemeProvider } from '../src/context/ThemeContext';
import { EventPreviewPage } from '../src/pages/EventPreviewPage';
import {
  api,
  ApiError,
  getActiveCsrfToken,
  isSessionExpiredUnauthorizedError,
  setActiveCsrfToken,
  setSessionExpiredHandler,
} from '../src/lib/api';
import { User } from '../src/types';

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
      href: 'https://out-side.vip/admin',
      pathname: '/admin',
      search: '',
      hash: '',
      origin: 'https://out-side.vip',
    },
    navigator: { userAgent: 'vitest-session-expiry' },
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
  return { doc, container };
}

function makeJsonResponse(status: number, body: any, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const adminUser: User = {
  id: 'usr-admin-exp-1',
  email: 'admin@outside.vip',
  name: 'Platform Admin',
  role: 'ADMIN',
  status: 'ACTIVE',
  emailVerified: true,
};

const organizerUser: User = {
  id: 'usr-org-exp-1',
  email: 'organizer@outside.vip',
  name: 'Event Organizer',
  role: 'ORGANIZER',
  status: 'ACTIVE',
  emailVerified: true,
};

const sampleAdminOverview = {
  generatedAt: new Date().toISOString(),
  users: {
    total: 42,
    organizers: 5,
    organizerProfiles: 5,
    active: 40,
    suspended: 1,
    disabled: 1,
    verified: 39,
    byRole: { attendee: 36, organizer: 5, admin: 1 },
  },
  events: {
    total: 10,
    byStatus: { draft: 2, published: 7, archived: 0, cancelled: 1 },
    upcomingPublished: 5,
    pastPublished: 2,
  },
  orders: {
    paidCompleted: 90,
    paidRefunded: 2,
    freeCompleted: 10,
    byStatus: { pending: 0, completed: 100, cancelled: 0, expired: 0, refunded: 2 },
  },
  tickets: {
    issued: 250,
    checkedIn: 80,
    byStatus: { issued: 170, checkedIn: 80, cancelled: 0, refundPending: 0, refunded: 2 },
  },
  financialsByCurrency: [],
  alerts: {
    failedEmails: 0,
    stuckSettlements: 0,
    stuckSettlementsBreakdown: { failedPermanent: 0, overduePending: 0 },
    manualReviewRefunds: 0,
    reconciliationRequiredTransfers: 0,
    failedTransfers: 0,
    failedPayouts: 0,
  },
};

async function flushUi(ms = 40) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('Centralized Authentication Session-Expiry Recovery', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    setActiveCsrfToken(null);
    setSessionExpiredHandler(null);
    const dom = setupDomGlobals();
    container = dom.container;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    setActiveCsrfToken(null);
    setSessionExpiredHandler(null);
    container = null;
  });

  it('distinguishes genuine session-expiry 401s from business-level 401s and 403s', () => {
    // Genuine session-expiry / authentication-required 401s -> true
    expect(
      isSessionExpiredUnauthorizedError({
        endpoint: '/admin/overview',
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Authentication required to access this resource',
      })
    ).toBe(true);
    expect(
      isSessionExpiredUnauthorizedError({
        endpoint: '/organizer/events/evt-1',
        statusCode: 401,
        message: 'Session invalidated due to a password change.',
      })
    ).toBe(true);
    expect(
      isSessionExpiredUnauthorizedError({
        endpoint: '/auth/change-password',
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Authentication required to access this resource',
      })
    ).toBe(true);

    // 403 Forbidden -> NEVER session expiry
    expect(
      isSessionExpiredUnauthorizedError({
        endpoint: '/admin/overview',
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Access denied',
      })
    ).toBe(false);

    // Business-level / credential-validation 401s -> NEVER session expiry
    expect(
      isSessionExpiredUnauthorizedError({
        endpoint: '/auth/change-password',
        statusCode: 401,
        code: 'INVALID_CURRENT_PASSWORD',
        message: 'Current password is incorrect.',
      })
    ).toBe(false);
    expect(
      isSessionExpiredUnauthorizedError({
        endpoint: '/events/secret-night/verify-password',
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Incorrect password',
      })
    ).toBe(false);
    expect(
      isSessionExpiredUnauthorizedError({
        endpoint: '/auth/login',
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Invalid email or password.',
      })
    ).toBe(false);
  });

  it('1–4. Clears expired ADMIN session on 401, updates Navbar, renders login form at /login?redirect=%2Fadmin, and restores /admin after fresh login', async () => {
    let sessionExpired = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith('/api/auth/me')) {
        if (sessionExpired) {
          return makeJsonResponse(401, {
            success: false,
            error: {
              statusCode: 401,
              code: 'UNAUTHORIZED',
              message: 'Authentication required to access this resource',
            },
          });
        }
        return makeJsonResponse(200, {
          success: true,
          data: { user: adminUser, csrfToken: 'csrf-admin-initial' },
        });
      }

      if (url.endsWith('/api/admin/overview')) {
        if (sessionExpired) {
          return makeJsonResponse(401, {
            success: false,
            error: {
              statusCode: 401,
              code: 'UNAUTHORIZED',
              message: 'Authentication required to access this resource',
            },
          });
        }
        return makeJsonResponse(200, {
          success: true,
          data: sampleAdminOverview,
        });
      }

      if (url.endsWith('/api/auth/login')) {
        sessionExpired = false;
        return makeJsonResponse(200, {
          success: true,
          data: { user: adminUser, csrfToken: 'csrf-admin-fresh' },
        });
      }

      return makeJsonResponse(200, { success: true, data: {} });
    });

    const authRef: { current: ReturnType<typeof useAuth> | null } = { current: null };
    const locationRef: { current: string } = { current: '' };

    const Probe: React.FC = () => {
      authRef.current = useAuth();
      const loc = useLocation();
      locationRef.current = `${loc.pathname}${loc.search}`;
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
            <MemoryRouter initialEntries={['/admin']}>
              <AuthProvider>
                <Probe />
                <App />
              </AuthProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      );
    });

    await flushUi();

    // Initially authenticated as ADMIN on /admin
    expect(authRef.current?.user?.id).toBe(adminUser.id);
    expect(getActiveCsrfToken()).toBe('csrf-admin-initial');
    expect(locationRef.current).toBe('/admin');
    expect(container!.textContent).toContain('Platform Overview');

    // Simulate backend Redis session expiry (>30m idle) and trigger an admin API request
    sessionExpired = true;
    await act(async () => {
      await expect(api.admin.getOverview()).rejects.toMatchObject({ statusCode: 401 });
    });

    await flushUi();

    // AuthContext & CSRF cleared; Navbar reflects logged-out state; RequireAuth redirected to /login?redirect=%2Fadmin
    expect(authRef.current?.user).toBeNull();
    expect(getActiveCsrfToken()).toBeNull();
    expect(locationRef.current).toBe('/login?redirect=%2Fadmin');
    expect(container!.textContent).toContain('Sign in');
    expect(container!.textContent).not.toContain('Platform Overview');

    // Login form is genuinely rendered (NOT bouncing back to /admin)
    const emailInputs = container!.findAll(
      (el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'email'
    );
    expect(emailInputs.length).toBeGreaterThan(0);

    // Fresh login establishes a new valid session and restores ADMIN back to /admin
    await act(async () => {
      await authRef.current!.login(adminUser.email, 'ValidPassword123!');
    });

    await flushUi();

    expect(authRef.current?.user?.id).toBe(adminUser.id);
    expect(getActiveCsrfToken()).toBe('csrf-admin-fresh');
    expect(locationRef.current).toBe('/admin');
    expect(container!.textContent).toContain('Platform Overview');
  });

  it('5 & 6. Preserves valid session on 403 Forbidden and on business-level 401 responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith('/api/auth/me')) {
        return makeJsonResponse(200, {
          success: true,
          data: { user: organizerUser, csrfToken: 'csrf-org-valid' },
        });
      }

      if (url.endsWith('/api/admin/overview')) {
        return makeJsonResponse(403, {
          success: false,
          error: {
            statusCode: 403,
            code: 'FORBIDDEN',
            message: 'Access denied. Verified administrator privileges are required.',
          },
        });
      }

      if (url.endsWith('/api/auth/change-password')) {
        return makeJsonResponse(401, {
          success: false,
          error: {
            statusCode: 401,
            code: 'INVALID_CURRENT_PASSWORD',
            message: 'Current password is incorrect.',
          },
        });
      }

      if (url.includes('/api/events/vip-loft/verify-password')) {
        return makeJsonResponse(401, {
          success: false,
          error: {
            statusCode: 401,
            code: 'UNAUTHORIZED',
            message: 'Incorrect password',
          },
        });
      }

      return makeJsonResponse(200, { success: true, data: {} });
    });

    const authRef: { current: ReturnType<typeof useAuth> | null } = { current: null };
    const Probe: React.FC = () => {
      authRef.current = useAuth();
      return null;
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/organizer']}>
            <AuthProvider>
              <Probe />
            </AuthProvider>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });

    await flushUi();
    expect(authRef.current?.user?.id).toBe(organizerUser.id);
    expect(getActiveCsrfToken()).toBe('csrf-org-valid');

    // 403 Forbidden MUST NOT log the user out
    await act(async () => {
      await expect(api.admin.getOverview()).rejects.toMatchObject({ statusCode: 403 });
    });
    expect(authRef.current?.user?.id).toBe(organizerUser.id);
    expect(getActiveCsrfToken()).toBe('csrf-org-valid');

    // Business-level 401 (wrong current password) MUST NOT log the user out
    await act(async () => {
      await expect(
        api.auth.changePassword({ currentPassword: 'wrong', newPassword: 'NewPassword123!' })
      ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CURRENT_PASSWORD' });
    });
    expect(authRef.current?.user?.id).toBe(organizerUser.id);
    expect(getActiveCsrfToken()).toBe('csrf-org-valid');

    // Business-level 401 (wrong event password) MUST NOT log the user out
    await act(async () => {
      await expect(api.events.verifyPassword('vip-loft', 'wrong-pass')).rejects.toMatchObject({
        statusCode: 401,
      });
    });
    expect(authRef.current?.user?.id).toBe(organizerUser.id);
    expect(getActiveCsrfToken()).toBe('csrf-org-valid');
  });

  it('7. Handles multiple simultaneous expired-session 401 responses idempotently without loops or duplicate cache clears', async () => {
    let expired = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me') && !expired) {
        return makeJsonResponse(200, {
          success: true,
          data: { user: adminUser, csrfToken: 'csrf-concurrent' },
        });
      }
      return makeJsonResponse(401, {
        success: false,
        error: {
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required to access this resource',
        },
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const removeQueriesSpy = vi.spyOn(queryClient, 'removeQueries');

    const authRef: { current: ReturnType<typeof useAuth> | null } = { current: null };
    const Probe: React.FC = () => {
      authRef.current = useAuth();
      return null;
    };

    root = createRoot(container as any);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/admin/finance']}>
            <AuthProvider>
              <Probe />
            </AuthProvider>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });

    await flushUi();
    expect(authRef.current?.user?.id).toBe(adminUser.id);
    removeQueriesSpy.mockClear();

    // Fire 4 concurrent protected requests after expiry
    expired = true;
    await act(async () => {
      const results = await Promise.allSettled([
        api.admin.getOverview(),
        api.admin.getFinance(),
        api.admin.listUsers(),
        api.admin.listEvents(),
      ]);
      expect(results.every((r) => r.status === 'rejected')).toBe(true);
    });

    await flushUi();

    expect(authRef.current?.user).toBeNull();
    expect(getActiveCsrfToken()).toBeNull();
    // Idempotency guard ensures authenticated queries are cleared ONCE across all 4 simultaneous 401s
    expect(removeQueriesSpy).toHaveBeenCalledTimes(1);
  });

  it('8. Organizer Event Preview handles an expired session by clearing auth and redirecting to /login with return URL instead of showing Event Not Found', async () => {
    let sessionExpired = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith('/api/auth/me')) {
        if (sessionExpired) {
          return makeJsonResponse(401, {
            success: false,
            error: {
              statusCode: 401,
              code: 'UNAUTHORIZED',
              message: 'Authentication required to access this resource',
            },
          });
        }
        return makeJsonResponse(200, {
          success: true,
          data: { user: organizerUser, csrfToken: 'csrf-preview-1' },
        });
      }

      if (url.endsWith('/api/organizer/events/evt-preview-1')) {
        return makeJsonResponse(401, {
          success: false,
          error: {
            statusCode: 401,
            code: 'UNAUTHORIZED',
            message: 'Authentication required to access this resource',
          },
        });
      }

      return makeJsonResponse(200, { success: true, data: {} });
    });

    const locationRef: { current: string } = { current: '' };
    const authRef: { current: ReturnType<typeof useAuth> | null } = { current: null };
    const Probe: React.FC = () => {
      authRef.current = useAuth();
      const loc = useLocation();
      locationRef.current = `${loc.pathname}${loc.search}`;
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
            <MemoryRouter initialEntries={['/organizer/events/evt-preview-1/preview']}>
              <AuthProvider>
                <Probe />
                <App />
              </AuthProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      );
    });

    await flushUi();

    expect(authRef.current?.user).toBeNull();
    expect(container!.textContent).not.toContain('Event Not Found');
    expect(locationRef.current).toBe(
      '/login?redirect=%2Forganizer%2Fevents%2Fevt-preview-1%2Fpreview'
    );

    // Also verify standalone EventPreviewPage renders Session Expired (not Event Not Found) on direct 401 error
    vi.spyOn(api.organizer, 'getEvent').mockRejectedValueOnce(
      new ApiError('Authentication required to access this resource', 401, undefined, undefined, 'UNAUTHORIZED')
    );

    const isolatedQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root!.render(
        <QueryClientProvider client={isolatedQueryClient}>
          <MemoryRouter initialEntries={['/organizer/events/evt-preview-1/preview']}>
            <Routes>
              <Route
                path="/organizer/events/:id/preview"
                element={<EventPreviewPage initialUser={organizerUser} />}
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });

    await flushUi();
    expect(container!.textContent).toContain('Session Expired');
    expect(container!.textContent).not.toContain('Event Not Found');
  });
});
