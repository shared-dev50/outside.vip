import React from 'react';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AuthContext } from '../src/context/AuthContext';
import { ThemeProvider, useTheme } from '../src/context/ThemeContext';
import { Navbar } from '../src/components/layout/Navbar';
import { PosterCard } from '../src/components/home/PosterCard';
import { EventCard } from '../src/components/events/EventCard';
import { AuthFormCard } from '../src/components/auth/AuthFormCard';
import { EmailVerificationGate } from '../src/components/auth/EmailVerificationGate';
import {
  THEME_STORAGE_KEY,
  applyThemeToDocument,
  parseThemePreference,
  resolveTheme,
} from '../src/lib/theme';
import { User } from '../src/types';

class MiniEvent {
  type: string;
  key = '';
  bubbles: boolean;
  cancelable: boolean;
  button = 0;
  defaultPrevented = false;
  target: any = null;
  currentTarget: any = null;
  propagationStopped = false;

  constructor(
    type: string,
    init?: { bubbles?: boolean; cancelable?: boolean; button?: number; key?: string }
  ) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
    this.button = init?.button ?? 0;
    this.key = init?.key ?? '';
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
    if (this.nodeType === 3) return (this as any).nodeValue ?? '';
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    this.childNodes = [];
    if (val) this.appendChild(new MiniTextNode(String(val), this.ownerDocument));
  }
  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    if (child.nodeType === 11) {
      for (const grand of [...child.childNodes]) this.appendChild(grand);
      return child;
    }
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newChild: MiniNode, refChild: MiniNode | null): MiniNode {
    if (!refChild) return this.appendChild(newChild);
    if (newChild.nodeType === 11) {
      for (const grand of [...newChild.childNodes]) this.insertBefore(grand, refChild);
      return newChild;
    }
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
    const idx = this.childNodes.indexOf(refChild);
    if (idx === -1) return this.appendChild(newChild);
    newChild.parentNode = this;
    newChild.ownerDocument = this.ownerDocument;
    this.childNodes.splice(idx, 0, newChild);
    return newChild;
  }
  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  contains(target: MiniNode | null): boolean {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(event: MiniEvent): boolean {
    if (!event.target) event.target = this;
    let current: MiniNode | null = this;
    while (current) {
      event.currentTarget = current;
      const arr = current.listeners.get(event.type);
      if (arr) {
        for (const fn of [...arr]) {
          fn(event);
          if (event.propagationStopped) break;
        }
      }
      if (!event.bubbles || event.propagationStopped) break;
      current = current.parentNode;
    }
    return !event.defaultPrevented;
  }
}

class MiniTextNode extends MiniNode {
  nodeValue: string;
  constructor(text: string, ownerDocument: MiniDocument | null) {
    super(3, '#text', ownerDocument);
    this.nodeValue = text;
  }
}

function matchesSimpleSelector(el: MiniElement, selector: string): boolean {
  const attrMatch = selector.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i);
  if (attrMatch) {
    const [, tag, attr, val] = attrMatch;
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    return val !== undefined ? el.getAttribute(attr) === val : el.hasAttribute(attr);
  }
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

class MiniClassList {
  private el: MiniElement;
  constructor(el: MiniElement) {
    this.el = el;
  }
  private list(): string[] {
    return this.el.className
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  contains(token: string): boolean {
    return this.list().includes(token);
  }
  add(...tokens: string[]) {
    const next = new Set(this.list());
    tokens.forEach((t) => next.add(t));
    this.el.className = Array.from(next).join(' ');
  }
  remove(...tokens: string[]) {
    const next = this.list().filter((t) => !tokens.includes(t));
    this.el.className = next.join(' ');
  }
  toggle(token: string, force?: boolean): boolean {
    const shouldHave = force !== undefined ? force : !this.contains(token);
    if (shouldHave) {
      this.add(token);
    } else {
      this.remove(token);
    }
    return shouldHave;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList: MiniClassList;
  private attrs = new Map<string, string>();

  constructor(tagName: string, ownerDocument: MiniDocument | null) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.classList = new MiniClassList(this);
  }
  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  set id(v: string) {
    this.attrs.set('id', String(v));
  }
  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.attrs.set('class', String(v));
  }
  get href(): string {
    return this.attrs.get('href') ?? '';
  }
  set href(v: string) {
    this.attrs.set('href', String(v));
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }
  click() {
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (matchesSimpleSelector(child, selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MiniDocument extends MiniNode {
  head: MiniElement;
  body: MiniElement;
  documentElement: MiniElement;
  activeElement: MiniElement | null = null;
  defaultView: any = null;
  title = '';

  constructor() {
    super(9, '#document', null);
    this.ownerDocument = this;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    const meta = new MiniElement('meta', this);
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', '#FAF8F5');
    this.head.appendChild(meta);
    this.documentElement.appendChild(this.head);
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
    return new MiniTextNode(text, this);
  }
  createDocumentFragment() {
    return new MiniNode(11, '#document-fragment', this);
  }
  getElementById(id: string): MiniElement | null {
    return this.body.querySelector(`[id="${id}"]`);
  }
  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector);
  }
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

function createAuthMock(user: User | null, logoutMock = vi.fn().mockResolvedValue(undefined)) {
  return {
    user,
    isLoading: false,
    login: vi.fn(),
    requestLoginOtp: vi.fn(),
    verifyLoginOtp: vi.fn(),
    clearSessionState: vi.fn(),
    register: vi.fn(),
    verifyEmail: vi.fn(),
    resendVerification: vi.fn(),
    refreshUser: vi.fn().mockResolvedValue(user),
    logout: logoutMock,
  };
}

const sampleAttendee: User = {
  id: 'user-attendee-1',
  name: 'Alex Attendee',
  email: 'alex@outside.vip',
  role: 'ATTENDEE',
  emailVerified: true,
  avatarUrl: null,
};

const ThemeInspector: React.FC = () => {
  const { preference, resolvedTheme, setTheme } = useTheme();
  return (
    <div>
      <span id="theme-pref">{preference}</span>
      <span id="theme-resolved">{resolvedTheme}</span>
      <button id="btn-set-light" type="button" onClick={() => setTheme('light')}>
        Light
      </button>
      <button id="btn-set-dark" type="button" onClick={() => setTheme('dark')}>
        Dark
      </button>
      <button id="btn-set-system" type="button" onClick={() => setTheme('system')}>
        System
      </button>
    </div>
  );
};

describe('Application Theme System (Light / Dark / System)', () => {
  let miniDoc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;
  let queryClient: QueryClient;
  let storage: ReturnType<typeof createMemoryStorage>;
  let systemMatchesDark = false;
  let mediaListeners: Set<(event: { matches: boolean }) => void>;

  const origGlobals = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    Element: (globalThis as any).Element,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    Node: (globalThis as any).Node,
    Event: (globalThis as any).Event,
    MouseEvent: (globalThis as any).MouseEvent,
    KeyboardEvent: (globalThis as any).KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  function emitSystemThemeChange(dark: boolean) {
    systemMatchesDark = dark;
    for (const listener of [...mediaListeners]) {
      listener({ matches: dark });
    }
  }

  beforeEach(() => {
    miniDoc = new MiniDocument();
    storage = createMemoryStorage();
    systemMatchesDark = false;
    mediaListeners = new Set();

    const miniWin: any = {
      document: miniDoc,
      localStorage: storage,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: MiniElement,
      Event: MiniEvent,
      MouseEvent: MiniEvent,
      KeyboardEvent: MiniEvent,
      scrollY: 0,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      matchMedia: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-color-scheme: dark)' ? systemMatchesDark : false,
        media: query,
        addEventListener: (_type: string, fn: (e: { matches: boolean }) => void) => {
          mediaListeners.add(fn);
        },
        removeEventListener: (_type: string, fn: (e: { matches: boolean }) => void) => {
          mediaListeners.delete(fn);
        },
      })),
    };

    miniDoc.defaultView = miniWin;
    (globalThis as any).window = miniWin;
    (globalThis as any).document = miniDoc;
    (globalThis as any).Element = MiniElement;
    (globalThis as any).HTMLElement = MiniElement;
    (globalThis as any).HTMLIFrameElement = MiniElement;
    (globalThis as any).Node = MiniNode;
    (globalThis as any).Event = MiniEvent;
    (globalThis as any).MouseEvent = MiniEvent;
    (globalThis as any).KeyboardEvent = MiniEvent;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    container = miniDoc.createElement('div');
    miniDoc.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    queryClient.clear();
    (globalThis as any).window = origGlobals.window;
    (globalThis as any).document = origGlobals.document;
    (globalThis as any).Element = origGlobals.Element;
    (globalThis as any).HTMLElement = origGlobals.HTMLElement;
    (globalThis as any).HTMLIFrameElement = origGlobals.HTMLIFrameElement;
    (globalThis as any).Node = origGlobals.Node;
    (globalThis as any).Event = origGlobals.Event;
    (globalThis as any).MouseEvent = origGlobals.MouseEvent;
    (globalThis as any).KeyboardEvent = origGlobals.KeyboardEvent;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = origGlobals.IS_REACT_ACT_ENVIRONMENT;
  });

  it('normalizes invalid stored values to system and resolves light/dark accurately', () => {
    expect(parseThemePreference(null)).toBe('system');
    expect(parseThemePreference('sepia')).toBe('system');
    expect(parseThemePreference('light')).toBe('light');
    expect(parseThemePreference('dark')).toBe('dark');
    expect(parseThemePreference('system')).toBe('system');

    expect(resolveTheme('light', 'dark')).toBe('light');
    expect(resolveTheme('dark', 'light')).toBe('dark');
    expect(resolveTheme('system', 'dark')).toBe('dark');
    expect(resolveTheme('system', 'light')).toBe('light');

    applyThemeToDocument('dark', miniDoc as unknown as Document);
    expect(miniDoc.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(true);
    expect(miniDoc.documentElement.style.colorScheme).toBe('dark');
    expect(miniDoc.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#0D0E12'
    );

    applyThemeToDocument('light', miniDoc as unknown as Document);
    expect(miniDoc.documentElement.getAttribute('data-theme')).toBe('light');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(false);
    expect(miniDoc.documentElement.style.colorScheme).toBe('light');
    expect(miniDoc.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#FAF8F5'
    );
  });

  it('defaults to system preference without saved storage and follows OS color scheme initially', () => {
    systemMatchesDark = true;

    act(() => {
      root!.render(
        <ThemeProvider>
          <ThemeInspector />
        </ThemeProvider>
      );
    });

    expect(miniDoc.getElementById('theme-pref')?.textContent).toBe('system');
    expect(miniDoc.getElementById('theme-resolved')?.textContent).toBe('dark');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(true);
    expect(miniDoc.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(storage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it('tracks live OS prefers-color-scheme changes only when system is selected and stops when explicit light/dark is chosen', () => {
    systemMatchesDark = false;

    act(() => {
      root!.render(
        <ThemeProvider>
          <ThemeInspector />
        </ThemeProvider>
      );
    });

    expect(miniDoc.getElementById('theme-pref')?.textContent).toBe('system');
    expect(miniDoc.getElementById('theme-resolved')?.textContent).toBe('light');
    expect(mediaListeners.size).toBe(1);

    act(() => {
      emitSystemThemeChange(true);
    });

    expect(miniDoc.getElementById('theme-resolved')?.textContent).toBe('dark');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(true);

    // Choose explicit Light: must ignore future OS changes & detach listener
    act(() => {
      miniDoc.getElementById('btn-set-light')!.click();
    });

    expect(miniDoc.getElementById('theme-pref')?.textContent).toBe('light');
    expect(miniDoc.getElementById('theme-resolved')?.textContent).toBe('light');
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(mediaListeners.size).toBe(0);

    act(() => {
      emitSystemThemeChange(true);
    });

    expect(miniDoc.getElementById('theme-resolved')?.textContent).toBe('light');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(false);

    // Switch back to System: picks up current OS dark state & re-subscribes
    act(() => {
      miniDoc.getElementById('btn-set-system')!.click();
    });

    expect(miniDoc.getElementById('theme-pref')?.textContent).toBe('system');
    expect(miniDoc.getElementById('theme-resolved')?.textContent).toBe('dark');
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('system');
    expect(mediaListeners.size).toBe(1);
  });

  it('persists explicit selection across remounts', () => {
    act(() => {
      root!.render(
        <ThemeProvider>
          <ThemeInspector />
        </ThemeProvider>
      );
    });

    act(() => {
      miniDoc.getElementById('btn-set-dark')!.click();
    });

    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(true);

    // Simulate reload by unmounting root & mounting a fresh ThemeProvider
    act(() => {
      root!.unmount();
    });

    const freshContainer = miniDoc.createElement('div');
    miniDoc.body.appendChild(freshContainer);
    root = createRoot(freshContainer as unknown as Element);

    act(() => {
      root!.render(
        <ThemeProvider>
          <ThemeInspector />
        </ThemeProvider>
      );
    });

    expect(miniDoc.getElementById('theme-pref')?.textContent).toBe('dark');
    expect(miniDoc.getElementById('theme-resolved')?.textContent).toBe('dark');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(true);
  });

  it('renders desktop theme selector beside profile control with Light/Dark/System options, dismissal, and keeps profile menu limited to identity + Sign out', () => {
    const authValue = createAuthMock(sampleAttendee);

    const RouteNavigator: React.FC = () => {
      const navigate = useNavigate();
      return (
        <button id="test-nav-events" type="button" onClick={() => navigate('/events')}>
          Go Events
        </button>
      );
    };

    act(() => {
      root!.render(
        <ThemeProvider>
          <QueryClientProvider client={queryClient}>
            <AuthContext.Provider value={authValue}>
              <MemoryRouter initialEntries={['/']}>
                <Navbar />
                <Routes>
                  <Route path="*" element={<RouteNavigator />} />
                </Routes>
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        </ThemeProvider>
      );
    });

    const themeTrigger = miniDoc.body.querySelector('button[aria-controls="theme-dropdown-menu"]');
    expect(themeTrigger).not.toBeNull();
    expect(themeTrigger!.getAttribute('aria-expanded')).toBe('false');

    // Open desktop theme menu
    act(() => {
      themeTrigger!.click();
    });
    expect(themeTrigger!.getAttribute('aria-expanded')).toBe('true');

    const themeMenu = miniDoc.getElementById('theme-dropdown-menu');
    expect(themeMenu).not.toBeNull();

    const radioOptions = themeMenu!.querySelectorAll('button[role="menuitemradio"]');
    expect(radioOptions.map((o) => o.textContent.trim())).toEqual(['Light', 'Dark', 'System']);
    expect(radioOptions[2].getAttribute('aria-checked')).toBe('true');

    // Selecting Dark updates theme & closes menu immediately
    act(() => {
      radioOptions[1].click();
    });
    expect(miniDoc.getElementById('theme-dropdown-menu')).toBeNull();
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(true);

    // Reopen and verify Escape closes menu and restores focus
    act(() => {
      themeTrigger!.click();
    });
    expect(miniDoc.getElementById('theme-dropdown-menu')).not.toBeNull();

    act(() => {
      miniDoc.dispatchEvent(new MiniEvent('keydown', { key: 'Escape' }));
    });
    expect(miniDoc.getElementById('theme-dropdown-menu')).toBeNull();
    expect(miniDoc.activeElement).toBe(themeTrigger);

    // Reopen and verify outside pointer interaction closes menu
    act(() => {
      themeTrigger!.click();
    });
    expect(miniDoc.getElementById('theme-dropdown-menu')).not.toBeNull();

    act(() => {
      miniDoc.body.dispatchEvent(new MiniEvent('mousedown', { bubbles: true }));
    });
    expect(miniDoc.getElementById('theme-dropdown-menu')).toBeNull();

    // Reopen and verify route navigation closes menu
    act(() => {
      themeTrigger!.click();
    });
    expect(miniDoc.getElementById('theme-dropdown-menu')).not.toBeNull();

    act(() => {
      miniDoc.getElementById('test-nav-events')!.click();
    });
    expect(miniDoc.getElementById('theme-dropdown-menu')).toBeNull();

    // Verify profile dropdown contains ONLY user identity + Sign out (no theme options)
    const accountTrigger = miniDoc.body.querySelector('button[aria-controls="account-dropdown-menu"]');
    expect(accountTrigger).not.toBeNull();
    act(() => {
      accountTrigger!.click();
    });
    const accountMenu = miniDoc.getElementById('account-dropdown-menu');
    expect(accountMenu).not.toBeNull();
    expect(accountMenu!.textContent).toContain('Signed in as');
    expect(accountMenu!.textContent).toContain(sampleAttendee.name);
    expect(accountMenu!.textContent).toContain(sampleAttendee.email);
    expect(accountMenu!.textContent).toContain('Sign out');
    expect(accountMenu!.textContent).not.toContain('System');
    expect(accountMenu!.textContent).not.toContain('Light');
    expect(accountMenu!.textContent).not.toContain('Dark');
  });

  it('provides Light/Dark/System selector inside the mobile hamburger drawer without altering navigation structure', () => {
    const authValue = createAuthMock(sampleAttendee);

    act(() => {
      root!.render(
        <ThemeProvider>
          <QueryClientProvider client={queryClient}>
            <AuthContext.Provider value={authValue}>
              <MemoryRouter initialEntries={['/events']}>
                <Navbar />
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        </ThemeProvider>
      );
    });

    const mobileToggle = miniDoc.body.querySelector(
      'button[aria-controls="mobile-navigation-drawer"]'
    );
    expect(mobileToggle).not.toBeNull();

    act(() => {
      mobileToggle!.click();
    });

    const mobileDrawer = miniDoc.getElementById('mobile-navigation-drawer');
    expect(mobileDrawer).not.toBeNull();
    expect(mobileDrawer!.textContent).not.toContain('Home');
    expect(mobileDrawer!.textContent).toContain('Discover');
    expect(mobileDrawer!.querySelector('a[href="/"]')?.textContent.trim()).toBe('Discover');
    expect(mobileDrawer!.textContent).toContain('Appearance');
    expect(mobileDrawer!.textContent).toContain('Sign out');

    const group = mobileDrawer!.querySelector('div[aria-label="Appearance"]');
    expect(group).not.toBeNull();

    const mobileButtons = group!.querySelectorAll('button');
    expect(mobileButtons.map((b) => b.textContent.trim())).toEqual(['Light', 'Dark', 'System']);
    expect(mobileButtons[2].getAttribute('aria-pressed')).toBe('true');

    // Switch to Dark from mobile drawer
    act(() => {
      mobileButtons[1].click();
    });
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(true);
    expect(mobileButtons[1].getAttribute('aria-pressed')).toBe('true');
    expect(mobileButtons[2].getAttribute('aria-pressed')).toBe('false');

    // Switch to Light from mobile drawer
    act(() => {
      mobileButtons[0].click();
    });
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(miniDoc.documentElement.classList.contains('dark')).toBe(false);
    expect(mobileButtons[0].getAttribute('aria-pressed')).toBe('true');
  });

  it('provides coherent dark-mode tokens and eliminates whitish/invisible hover states in CSS & core surfaces', () => {
    const cssSource = readFileSync(path.resolve(__dirname, '../src/index.css'), 'utf8');

    // Global CSS dark rules must cover group-hover text, alpha hover surfaces, status tints, and select dropdowns
    expect(cssSource).toContain(':where(.group:hover) .group-hover\\:text-stone-700');
    expect(cssSource).toContain('.hover\\:bg-stone-50\\/70:hover');
    expect(cssSource).toContain('.hover\\:bg-stone-50\\/80:hover');
    expect(cssSource).toContain('.hover\\:bg-stone-200\\/80:hover');
    expect(cssSource).toContain('.hover\\:bg-rose-100:hover');
    expect(cssSource).toContain('.hover\\:bg-emerald-100:hover');
    expect(cssSource).toContain('.bg-\\[\\#FAF8F5\\]\\/90');
    expect(cssSource).toContain('.bg-emerald-50\\/50');
    expect(cssSource).toContain('.bg-amber-50\\/50');
    expect(cssSource).toContain('.bg-sky-50');
    expect(cssSource).toContain(':where(html.dark) select option');
    // Inverted CTAs must shift to warm bone (#e2ddd2) rather than harsh #ffffff flash
    expect(cssSource).toContain('background-color: #e2ddd2;');

    // Verify rendered Home & Discover cards preserve readable dark title hovers
    const sampleEvent = {
      id: 'evt-dark-1',
      slug: 'midnight-echoes',
      organizerId: 'org-1',
      organizer: {
        id: 'org-1',
        name: 'Sol Collective',
        organizer: {
          displayName: 'Sol Collective',
          slug: 'sol-collective',
        },
      },
      title: 'Midnight Echoes',
      description: 'Underground ambient showcase',
      tagline: 'Late-night sound session',
      category: 'MUSIC' as const,
      city: 'Brooklyn',
      venueName: 'Warehouse 9',
      venueAddress: '9 Bogart St',
      country: 'US',
      timezone: 'America/New_York',
      isFeatured: false,
      startAt: '2026-12-10T22:00:00.000Z',
      endAt: '2026-12-11T04:00:00.000Z',
      coverImageUrl: 'https://example.com/poster.jpg',
      status: 'PUBLISHED' as const,
      ticketTiers: [],
      minPriceInCents: 2500,
      currency: 'USD',
      isSoldOut: false,
    };

    act(() => {
      root!.render(
        <ThemeProvider>
          <MemoryRouter>
            <div>
              <PosterCard
                event={sampleEvent}
                index={0}
                isElevated={false}
                onHover={() => {}}
                onLeave={() => {}}
              />
              <EventCard event={sampleEvent} aspectRatio="4/5" />
            </div>
          </MemoryRouter>
        </ThemeProvider>
      );
    });

    const posterHeading = miniDoc.body.querySelector('h3');
    expect(posterHeading).not.toBeNull();
    expect(posterHeading!.className).toContain('dark:text-[#F3F1EC]');
    expect(posterHeading!.className).toContain('dark:group-hover:text-white');

    const eventCardHeading = miniDoc.body.querySelector('h2');
    expect(eventCardHeading).not.toBeNull();
    expect(eventCardHeading!.className).toContain('dark:text-[#F3F1EC]');
    expect(eventCardHeading!.className).toContain('dark:group-hover:text-white');

    // Verify EmailVerificationGate Resend Code button uses restrained dark hover pill & high contrast
    const unverifiedAuth = createAuthMock({
      ...sampleAttendee,
      emailVerified: false,
    });
    act(() => {
      root!.render(
        <ThemeProvider>
          <AuthContext.Provider value={unverifiedAuth}>
            <MemoryRouter>
              <EmailVerificationGate title="Verify" subtitle="Check inbox" />
            </MemoryRouter>
          </AuthContext.Provider>
        </ThemeProvider>
      );
    });

    const resendBtn = Array.from(miniDoc.body.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Resend Code')
    );
    expect(resendBtn).not.toBeUndefined();
    expect(resendBtn!.className).toContain('dark:hover:bg-[#242834]');
    expect(resendBtn!.className).toContain('dark:text-[#F3F1EC]');

    // Verify AuthFormCard OTP Resend Code + dark submit CTA render coherently
    const guestAuth = createAuthMock(null);
    act(() => {
      root!.render(
        <ThemeProvider>
          <AuthContext.Provider value={guestAuth}>
            <MemoryRouter>
              <AuthFormCard initialMode="otp-login" />
            </MemoryRouter>
          </AuthContext.Provider>
        </ThemeProvider>
      );
    });
    const submitBtn = Array.from(miniDoc.body.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Send 6-Digit Sign-In Code')
    );
    expect(submitBtn).not.toBeUndefined();
    expect(submitBtn!.className).toContain('dark:hover:bg-[#E2DDD2]');

    // Verify key workspace pages maintain dedicated dark-mode controls
    const organizerPage = readFileSync(
      path.resolve(__dirname, '../src/pages/OrganizerDashboardPage.tsx'),
      'utf8'
    );
    expect(organizerPage).toContain('dark:group-hover:text-[#F3F1EC]');
    expect(organizerPage).toContain('dark:hover:bg-[#1E222C]');

    const ordersPage = readFileSync(
      path.resolve(__dirname, '../src/pages/OrdersPage.tsx'),
      'utf8'
    );
    expect(ordersPage).toContain('dark:hover:bg-[#1E222C]');
    expect(ordersPage).toContain('dark:hover:bg-[#2A3040]');

    const financePage = readFileSync(
      path.resolve(__dirname, '../src/pages/FinanceOrganizationPage.tsx'),
      'utf8'
    );
    expect(financePage).toContain('dark:bg-[#2B3140]');
    expect(financePage).toContain('dark:text-emerald-700');

    const hostPage = readFileSync(
      path.resolve(__dirname, '../src/pages/HostDashboardPage.tsx'),
      'utf8'
    );
    expect(hostPage).toContain('dark:bg-[#E5E0D6]');
    expect(hostPage).toContain('dark:group-hover:bg-white');
  });

  it('compiles dark-theme form input cascade rules without overriding explicit dark: classes or light theme', async () => {
    const require = createRequire(import.meta.url);
    const postcss = require('postcss') as {
      (plugins: unknown[]): { process: (css: string, opts: { from: string }) => Promise<{ css: string }> };
      parse: (css: string) => {
        walkRules: (cb: (rule: { selector: string; parent?: { type?: string; name?: string }; walkDecls: (cb: (decl: { prop: string; value: string }) => void) => void }) => void) => void;
      };
    };
    const tailwindcss = require('tailwindcss') as (config: unknown) => unknown;
    const autoprefixer = require('autoprefixer') as () => unknown;

    const cssEntryPath = path.resolve(__dirname, '../src/index.css');
    const cssSource = readFileSync(cssEntryPath, 'utf8');

    const sampleMarkup = `
      <div data-qr-surface><div class="bg-white"></div></div>
      <div data-theme-preserve><input type="text" class="bg-white text-stone-900" /></div>
      <input type="text" class="bg-[#FAF8F5] border border-stone-300 text-stone-900 placeholder-stone-400 focus:bg-white focus:border-stone-900" />
      <input type="email" class="bg-stone-50 border border-stone-200 text-stone-900 placeholder:text-stone-400 focus:ring-2 focus:ring-stone-900" />
      <input type="url" class="bg-gray-50/60 border border-gray-200 text-gray-900 focus:bg-white" />
      <input type="datetime-local" class="bg-[#FAF8F5] text-stone-900 focus:bg-white" />
      <input type="text" class="border border-stone-200 text-stone-900 placeholder:text-stone-400" />
      <textarea class="bg-[#FAF8F5] text-stone-900 placeholder-stone-400 focus:bg-white"></textarea>
      <select class="bg-[#FAF8F5] text-stone-900 focus:bg-white"><option>Music</option></select>
      <select disabled class="bg-white border border-stone-300 text-stone-900 disabled:bg-stone-100"><option>US</option></select>
      <input type="text" class="bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] placeholder:text-stone-400 dark:placeholder:text-[#6E6A63]" />
      <input type="text" class="bg-white dark:bg-[#0D0E12] text-sm" />
      <input type="text" class="bg-stone-50/70 dark:bg-[#12141A] focus:bg-white dark:focus:bg-[#181B23]" />
      <select disabled class="bg-white dark:bg-[#12141A] disabled:bg-stone-100 dark:disabled:bg-[#1C1F28]"></select>
      <input type="checkbox" />
      <input type="radio" />
      <input type="range" class="bg-stone-800" />
      <input type="file" class="sr-only" />
    `;

    const result = await postcss([
      tailwindcss({
        darkMode: 'class',
        content: [{ raw: sampleMarkup, extension: 'html' }],
      }),
      autoprefixer(),
    ]).process(cssSource, { from: cssEntryPath });

    type Specificity = [number, number, number];
    type RuleEntry = {
      selector: string;
      specificity: Specificity;
      order: number;
      decls: Record<string, string>;
    };

    const splitTopLevel = (input: string, sep: string): string[] => {
      const parts: string[] = [];
      let paren = 0;
      let bracket = 0;
      let start = 0;
      for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === '(') paren += 1;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') bracket += 1;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === sep && paren === 0 && bracket === 0) {
          parts.push(input.slice(start, i).trim());
          start = i + 1;
        }
      }
      parts.push(input.slice(start).trim());
      return parts.filter(Boolean);
    };

    const maxSpec = (a: Specificity, b: Specificity): Specificity => {
      if (a[0] !== b[0]) return a[0] > b[0] ? a : b;
      if (a[1] !== b[1]) return a[1] > b[1] ? a : b;
      return a[2] >= b[2] ? a : b;
    };

    const addSpec = (a: Specificity, b: Specificity): Specificity => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

    const computeSpecificity = (selector: string): Specificity => {
      let spec: Specificity = [0, 0, 0];
      let i = 0;
      while (i < selector.length) {
        const ch = selector[i];
        if (ch === ' ' || ch === '>' || ch === '+' || ch === '~' || ch === '*') {
          i += 1;
          continue;
        }
        if (ch === '#') {
          i += 1;
          while (i < selector.length && !/[\s>+~.:\[#()]/.test(selector[i])) {
            if (selector[i] === '\\') i += 1;
            i += 1;
          }
          spec = addSpec(spec, [1, 0, 0]);
          continue;
        }
        if (ch === '.') {
          i += 1;
          while (i < selector.length && !/[\s>+~.:\[#()]/.test(selector[i])) {
            if (selector[i] === '\\') i += 1;
            i += 1;
          }
          spec = addSpec(spec, [0, 1, 0]);
          continue;
        }
        if (ch === '[') {
          let depth = 1;
          i += 1;
          while (i < selector.length && depth > 0) {
            if (selector[i] === '\\') i += 2;
            else {
              if (selector[i] === '[') depth += 1;
              else if (selector[i] === ']') depth -= 1;
              i += 1;
            }
          }
          spec = addSpec(spec, [0, 1, 0]);
          continue;
        }
        if (ch === ':') {
          const isDouble = selector[i + 1] === ':';
          i += isDouble ? 2 : 1;
          const nameStart = i;
          while (i < selector.length && /[a-zA-Z0-9_-]/.test(selector[i])) i += 1;
          const name = selector.slice(nameStart, i);
          if (selector[i] === '(') {
            let depth = 1;
            i += 1;
            const argStart = i;
            while (i < selector.length && depth > 0) {
              if (selector[i] === '\\') i += 2;
              else {
                if (selector[i] === '(') depth += 1;
                else if (selector[i] === ')') depth -= 1;
                i += 1;
              }
            }
            const arg = selector.slice(argStart, i - 1);
            if (name === 'where') {
              continue;
            }
            if (name === 'is' || name === 'not' || name === 'has') {
              let best: Specificity = [0, 0, 0];
              for (const sub of splitTopLevel(arg, ',')) {
                best = maxSpec(best, computeSpecificity(sub));
              }
              spec = addSpec(spec, best);
              continue;
            }
            spec = addSpec(spec, [0, 1, 0]);
            continue;
          }
          spec = addSpec(spec, isDouble ? [0, 0, 1] : [0, 1, 0]);
          continue;
        }
        // type selector
        while (i < selector.length && !/[\s>+~.:\[#()]/.test(selector[i])) i += 1;
        spec = addSpec(spec, [0, 0, 1]);
      }
      return spec;
    };

    const parsed = postcss.parse(result.css);
    const rules: RuleEntry[] = [];
    let order = 0;
    parsed.walkRules((rule) => {
      if (rule.parent?.type === 'atrule' && rule.parent.name === 'keyframes') return;
      const decls: Record<string, string> = {};
      rule.walkDecls((decl) => {
        decls[decl.prop] = decl.value;
      });
      for (const sel of splitTopLevel(rule.selector, ',')) {
        rules.push({
          selector: sel,
          specificity: computeSpecificity(sel),
          order: order += 1,
          decls,
        });
      }
    });

    type MockControl = {
      tag: 'input' | 'textarea' | 'select' | 'option' | 'div';
      type?: string;
      classes: string[];
      states?: Array<'focus' | 'disabled' | 'hover' | '-webkit-autofill'>;
      pseudoElement?: 'placeholder';
      preservedAncestor?: boolean;
      qrAncestor?: boolean;
      isDark: boolean;
    };

    const matchesSimpleCompound = (
      compound: string,
      ctrl: MockControl,
      isAncestorHtml: boolean,
      isTarget: boolean,
      checkPseudoElement = true
    ): boolean => {
      let s = compound.trim();
      if (!s) return false;

      if (isAncestorHtml) {
        if (s === 'html') return true;
        if (s === 'html.dark' || s === '.dark') return ctrl.isDark;
        if (s === '[data-qr-surface]') return Boolean(ctrl.qrAncestor);
        if (s === '[data-theme-preserve]') return Boolean(ctrl.preservedAncestor);
        return false;
      }

      if (!isTarget) return false;

      // Handle :where(...) / :is(...) / :not(...) / pseudo-elements / classes / type
      const unescapeClass = (raw: string) => raw.replace(/\\(.)/g, '$1');
      let rest = s;

      // Check pseudo-element only on the top-level target compound
      if (rest.includes('::-moz-placeholder')) return false;
      if (checkPseudoElement) {
        if (rest.includes('::placeholder')) {
          if (ctrl.pseudoElement !== 'placeholder') return false;
          rest = rest.replace('::placeholder', '');
        } else if (ctrl.pseudoElement) {
          return false;
        }
      }

      // Evaluate top-level tokens left-to-right
      let idx = 0;
      while (idx < rest.length) {
        const ch = rest[idx];
        if (ch === '*') {
          idx += 1;
          continue;
        }
        if (ch === '.') {
          idx += 1;
          let cls = '';
          while (idx < rest.length && !/[.:\[#()]/.test(rest[idx])) {
            if (rest[idx] === '\\') {
              idx += 1;
              cls += rest[idx] ?? '';
            } else {
              cls += rest[idx];
            }
            idx += 1;
          }
          if (!ctrl.classes.includes(cls) && !ctrl.classes.includes(unescapeClass(cls))) return false;
          continue;
        }
        if (ch === '[') {
          const end = rest.indexOf(']', idx);
          const attrExpr = rest.slice(idx + 1, end);
          idx = end + 1;
          if (attrExpr.startsWith('type=')) {
            const val = attrExpr.slice(5).replace(/^["']|["']$/g, '');
            if (ctrl.type !== val) return false;
          } else if (attrExpr === 'data-qr-surface') {
            if (!ctrl.qrAncestor) return false;
          } else if (attrExpr === 'data-theme-preserve') {
            if (!ctrl.preservedAncestor) return false;
          } else {
            return false;
          }
          continue;
        }
        if (ch === ':') {
          idx += 1;
          const start = idx;
          while (idx < rest.length && /[a-zA-Z0-9_-]/.test(rest[idx])) idx += 1;
          const pseudo = rest.slice(start, idx);
          if (rest[idx] === '(') {
            let depth = 1;
            idx += 1;
            const argStart = idx;
            while (idx < rest.length && depth > 0) {
              if (rest[idx] === '(') depth += 1;
              else if (rest[idx] === ')') depth -= 1;
              idx += 1;
            }
            const arg = rest.slice(argStart, idx - 1);
            if (pseudo === 'where' || pseudo === 'is') {
              const subs = splitTopLevel(arg, ',');
              if (!subs.some((sub) => matchesCompoundChain(sub, ctrl, false))) return false;
              continue;
            }
            if (pseudo === 'not') {
              if (matchesCompoundChain(arg, ctrl, false)) return false;
              continue;
            }
            return false;
          }
          if (pseudo === 'focus' || pseudo === 'disabled' || pseudo === 'hover' || pseudo === '-webkit-autofill') {
            if (!ctrl.states?.includes(pseudo)) return false;
            continue;
          }
          return false;
        }
        // type name
        const start = idx;
        while (idx < rest.length && !/[.:\[#()]/.test(rest[idx])) idx += 1;
        const tagName = rest.slice(start, idx);
        if (tagName !== ctrl.tag) return false;
      }
      return true;
    };

    const matchesCompoundChain = (selector: string, ctrl: MockControl, checkPseudoElement = true): boolean => {
      const tokens = splitTopLevel(selector, ' ');
      if (tokens.length === 1) {
        return matchesSimpleCompound(tokens[0], ctrl, false, true, checkPseudoElement);
      }
      if (tokens.length === 2) {
        const [ancestor, target] = tokens;
        if (ancestor === '.dark' || ancestor === 'html.dark' || ancestor === ':where(html.dark)') {
          const ancestorOk = ancestor === ':where(html.dark)' ? ctrl.isDark : matchesSimpleCompound(ancestor, ctrl, true, false, false);
          return ancestorOk && matchesSimpleCompound(target, ctrl, false, true, checkPseudoElement);
        }
        if (ancestor === '[data-qr-surface]' || ancestor === '[data-theme-preserve]') {
          return matchesSimpleCompound(ancestor, ctrl, true, false, false) && matchesSimpleCompound(target, ctrl, false, true, checkPseudoElement);
        }
        if (ancestor === 'select' && target === 'option') {
          return ctrl.tag === 'option' && (!checkPseudoElement || !ctrl.pseudoElement);
        }
      }
      if (tokens.length === 3 && tokens[0] === ':where(html.dark)' && tokens[1] === 'select' && tokens[2] === 'option') {
        return ctrl.isDark && ctrl.tag === 'option' && (!checkPseudoElement || !ctrl.pseudoElement);
      }
      return false;
    };

    const resolveProp = (ctrl: MockControl, prop: string): string | undefined => {
      let winner: RuleEntry | undefined;
      for (const entry of rules) {
        if (!(prop in entry.decls)) continue;
        if (!matchesCompoundChain(entry.selector, ctrl)) continue;
        if (!winner) {
          winner = entry;
          continue;
        }
        const cmp =
          entry.specificity[0] - winner.specificity[0] ||
          entry.specificity[1] - winner.specificity[1] ||
          entry.specificity[2] - winner.specificity[2];
        if (cmp > 0 || (cmp === 0 && entry.order >= winner.order)) {
          winner = entry;
        }
      }
      return winner?.decls[prop];
    };

    // 1. Light theme preserves exact light backgrounds, placeholders, and disabled styles
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['bg-[#FAF8F5]', 'text-stone-900', 'focus:bg-white'], isDark: false }, 'background-color')).toBe('rgb(250 248 245 / var(--tw-bg-opacity, 1))');
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['bg-[#FAF8F5]', 'focus:bg-white'], states: ['focus'], isDark: false }, 'background-color')).toBe('rgb(255 255 255 / var(--tw-bg-opacity, 1))');
    expect(resolveProp({ tag: 'select', classes: ['bg-white', 'disabled:bg-stone-100'], states: ['disabled'], isDark: false }, 'background-color')).toBe('rgb(245 245 244 / var(--tw-bg-opacity, 1))');
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['placeholder:text-stone-400'], pseudoElement: 'placeholder', isDark: false }, 'color')).toBe('rgb(168 162 158 / var(--tw-text-opacity, 1))');

    // 2. Dark theme: CreateEventPage / Checkout / Auth light-only inputs resolve to --bg-input & --text-primary,
    //    and focus:bg-white stays on --bg-surface-elevated (never rgb(255 255 255))
    for (const bgClass of ['bg-[#FAF8F5]', 'bg-white', 'bg-stone-50', 'bg-gray-50/60']) {
      const ctrl: MockControl = {
        tag: 'input',
        type: 'text',
        classes: [bgClass, 'border-stone-300', 'text-stone-900', 'focus:bg-white', 'focus:border-stone-900'],
        isDark: true,
      };
      expect(resolveProp(ctrl, 'background-color')).toBe('var(--bg-input)');
      expect(resolveProp(ctrl, 'color')).toBe('var(--text-primary)');
      expect(resolveProp(ctrl, 'color-scheme')).toBe('dark');

      const focused: MockControl = { ...ctrl, states: ['focus'] };
      expect(resolveProp(focused, 'background-color')).toBe('var(--bg-surface-elevated)');
      expect(resolveProp(focused, 'border-color')).toBe('#7c8499');
    }

    // Covers datetime-local, textarea, select, option, unstyled-bg inputs, placeholders, disabled, and autofill
    expect(resolveProp({ tag: 'input', type: 'datetime-local', classes: ['bg-[#FAF8F5]', 'focus:bg-white'], states: ['focus'], isDark: true }, 'background-color')).toBe('var(--bg-surface-elevated)');
    expect(resolveProp({ tag: 'textarea', classes: ['bg-[#FAF8F5]', 'text-stone-900'], isDark: true }, 'background-color')).toBe('var(--bg-input)');
    expect(resolveProp({ tag: 'select', classes: ['bg-[#FAF8F5]', 'text-stone-900', 'focus:bg-white'], states: ['focus'], isDark: true }, 'background-color')).toBe('var(--bg-surface-elevated)');
    expect(resolveProp({ tag: 'option', classes: [], isDark: true }, 'background-color')).toBe('var(--bg-surface)');
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['border-stone-200', 'placeholder:text-stone-400'], isDark: true }, 'background-color')).toBe('var(--bg-input)');
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['placeholder:text-stone-400'], pseudoElement: 'placeholder', isDark: true }, 'color')).toBe('#7d8596');
    expect(resolveProp({ tag: 'select', classes: ['bg-white', 'disabled:bg-stone-100'], states: ['disabled'], isDark: true }, 'background-color')).toBe('var(--bg-surface-elevated)');
    expect(resolveProp({ tag: 'input', type: 'email', classes: ['bg-[#FAF8F5]'], states: ['-webkit-autofill'], isDark: true }, '-webkit-text-fill-color')).toBe('var(--text-primary)');
    expect(resolveProp({ tag: 'input', type: 'email', classes: ['bg-[#FAF8F5]'], states: ['-webkit-autofill', 'focus'], isDark: true }, 'box-shadow')).toBe('0 0 0 1000px var(--bg-input) inset');

    // 3. Explicit Tailwind dark: classes still override fallback rules
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['bg-white', 'dark:bg-[#12141A]'], isDark: true }, 'background-color')).toBe('rgb(18 20 26 / var(--tw-bg-opacity, 1))');
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['bg-white', 'dark:bg-[#0D0E12]'], isDark: true }, 'background-color')).toBe('rgb(13 14 18 / var(--tw-bg-opacity, 1))');
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['bg-stone-50/70', 'dark:bg-[#12141A]', 'focus:bg-white', 'dark:focus:bg-[#181B23]'], states: ['focus'], isDark: true }, 'background-color')).toBe('rgb(24 27 35 / var(--tw-bg-opacity, 1))');
    expect(resolveProp({ tag: 'select', classes: ['bg-white', 'dark:bg-[#12141A]', 'disabled:bg-stone-100', 'dark:disabled:bg-[#1C1F28]'], states: ['disabled'], isDark: true }, 'background-color')).toBe('rgb(28 31 40 / var(--tw-bg-opacity, 1))');
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['placeholder:text-stone-400', 'dark:placeholder:text-[#6E6A63]'], pseudoElement: 'placeholder', isDark: true }, 'color')).toBe('rgb(110 106 99 / var(--tw-text-opacity, 1))');

    // 4. Non-text controls, QR surfaces, and [data-theme-preserve] remain excluded
    for (const type of ['checkbox', 'radio', 'range', 'file']) {
      expect(resolveProp({ tag: 'input', type, classes: [], isDark: true }, 'background-color')).toBeUndefined();
    }
    expect(resolveProp({ tag: 'div', classes: ['bg-white'], qrAncestor: true, isDark: true }, 'background-color')).toBe('rgb(255 255 255 / var(--tw-bg-opacity, 1))');
    expect(resolveProp({ tag: 'input', type: 'text', classes: ['bg-white'], preservedAncestor: true, isDark: true }, 'background-color')).toBe('rgb(255 255 255 / var(--tw-bg-opacity, 1))');
  });
});
