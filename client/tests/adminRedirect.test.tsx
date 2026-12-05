import React, { useState } from 'react';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AuthContext } from '../src/context/AuthContext';
import { AuthPage } from '../src/pages/AuthPage';
import { RequireRole } from '../src/components/auth/RequireRole';
import { getDefaultPostAuthPath, resolvePostAuthRedirect } from '../src/lib/utils';
import { User } from '../src/types';

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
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
  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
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
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() {
    return true;
  }
}

class MiniTextNode extends MiniNode {
  nodeValue: string;
  constructor(text: string, ownerDocument: MiniDocument | null) {
    super(3, '#text', ownerDocument);
    this.nodeValue = text;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  style: Record<string, string> = {};
  private attrs = new Map<string, string>();
  constructor(tagName: string, ownerDocument: MiniDocument | null) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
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
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
}

class MiniDocument extends MiniNode {
  activeElement: MiniElement | null = null;
  body: MiniElement;
  documentElement: MiniElement;
  defaultView: any = null;
  title = '';
  constructor() {
    super(9, '#document', null);
    this.ownerDocument = this;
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
    return new MiniTextNode(text, this);
  }
  createDocumentFragment() {
    return new MiniNode(11, '#document-fragment', this);
  }
}

const adminUser: User = {
  id: 'usr-admin-1',
  email: 'outsidevip.events@gmail.com',
  name: 'Platform Admin',
  role: 'ADMIN',
  status: 'ACTIVE',
  emailVerified: true,
};

const unverifiedAdminUser: User = {
  id: 'usr-admin-unverified',
  email: 'pending.admin@outside.vip',
  name: 'Pending Admin',
  role: 'ADMIN',
  status: 'ACTIVE',
  emailVerified: false,
};

const organizerUser: User = {
  id: 'usr-org-1',
  email: 'organizer@outside.vip',
  name: 'Organizer User',
  role: 'ORGANIZER',
  status: 'ACTIVE',
  emailVerified: true,
};

const attendeeUser: User = {
  id: 'usr-att-1',
  email: 'attendee@outside.vip',
  name: 'Attendee User',
  role: 'ATTENDEE',
  status: 'ACTIVE',
  emailVerified: true,
};

describe('ADMIN Post-Login Redirect Resolution & Mounted AuthPage Behavior', () => {
  let activeRoot: Root | null = null;
  const origGlobals = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    Element: (globalThis as any).Element,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    Node: (globalThis as any).Node,
    Event: (globalThis as any).Event,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  afterEach(async () => {
    if (activeRoot) {
      await act(async () => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    (globalThis as any).window = origGlobals.window;
    (globalThis as any).document = origGlobals.document;
    (globalThis as any).Element = origGlobals.Element;
    (globalThis as any).HTMLElement = origGlobals.HTMLElement;
    (globalThis as any).HTMLIFrameElement = origGlobals.HTMLIFrameElement;
    (globalThis as any).Node = origGlobals.Node;
    (globalThis as any).Event = origGlobals.Event;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = origGlobals.IS_REACT_ACT_ENVIRONMENT;
    vi.restoreAllMocks();
  });

  async function mountWithRoutes(params: {
    initialEntry: string;
    initialUser: User | null;
    nextUserAfterLogin?: User;
  }) {
    const doc = new MiniDocument();
    const container = doc.createElement('div');
    doc.body.appendChild(container);

    const miniWin: any = {
      document: doc,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: MiniElement,
      Event: MiniEvent,
      location: { origin: 'https://outside.vip', pathname: '/login', search: '', hash: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    doc.defaultView = miniWin;

    (globalThis as any).document = doc;
    (globalThis as any).window = miniWin;
    (globalThis as any).Element = MiniElement;
    (globalThis as any).HTMLElement = MiniElement;
    (globalThis as any).HTMLIFrameElement = MiniElement;
    (globalThis as any).Node = MiniNode;
    (globalThis as any).Event = MiniEvent;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    let triggerLoginFn: (() => Promise<void>) | null = null;

    const Harness: React.FC = () => {
      const [user, setUser] = useState<User | null>(params.initialUser);
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

      triggerLoginFn = async () => {
        if (params.nextUserAfterLogin) {
          setUser(params.nextUserAfterLogin);
        }
      };

      return (
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider
            value={{
              user,
              isLoading: false,
              login: async () => {
                if (params.nextUserAfterLogin) {
                  setUser(params.nextUserAfterLogin);
                }
              },
              register: vi.fn(),
              verifyEmail: vi.fn(),
              resendVerification: vi.fn(),
              refreshUser: vi.fn(),
              logout: vi.fn(),
            }}
          >
            <MemoryRouter initialEntries={[params.initialEntry]}>
              <Routes>
                <Route path="/login" element={<AuthPage />} />
                <Route
                  path="/admin"
                  element={
                    <RequireRole allowedRoles={['ADMIN']} redirectTo="/" requireVerified={true}>
                      <div>ADMIN_DASHBOARD_LANDING</div>
                    </RequireRole>
                  }
                />
                <Route
                  path="/admin/finance"
                  element={
                    <RequireRole allowedRoles={['ADMIN']} redirectTo="/" requireVerified={true}>
                      <div>ADMIN_FINANCE_TARGET</div>
                    </RequireRole>
                  }
                />
                <Route path="/organizer" element={<div>ORGANIZER_DASHBOARD_LANDING</div>} />
                <Route path="/events/:slug" element={<div>EVENT_DETAIL_TARGET</div>} />
                <Route path="/teams" element={<div>TEAMS_TARGET</div>} />
                <Route path="/" element={<div>HOME_LANDING</div>} />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    };

    activeRoot = createRoot(container as any);
    await act(async () => {
      activeRoot!.render(<Harness />);
    });

    return {
      getText: () => container.textContent,
      simulateLoginSuccess: async () => {
        await act(async () => {
          await triggerLoginFn?.();
        });
      },
    };
  }

  describe('1. Shared Redirect Resolution Helpers', () => {
    it('returns /admin as default post-auth path for verified ADMIN and /organizer otherwise', () => {
      expect(getDefaultPostAuthPath(adminUser)).toBe('/admin');
      expect(getDefaultPostAuthPath(unverifiedAdminUser)).toBe('/organizer');
      expect(getDefaultPostAuthPath(organizerUser)).toBe('/organizer');
      expect(getDefaultPostAuthPath(attendeeUser)).toBe('/organizer');
      expect(getDefaultPostAuthPath(null)).toBe('/organizer');
    });

    it('routes verified ADMIN to /admin by default and prevents inappropriate /organizer role landing', () => {
      expect(resolvePostAuthRedirect(undefined, adminUser)).toBe('/admin');
      expect(resolvePostAuthRedirect(null, adminUser)).toBe('/admin');
      expect(resolvePostAuthRedirect('', adminUser)).toBe('/admin');
      expect(resolvePostAuthRedirect('https://evil.com', adminUser)).toBe('/admin');
      expect(resolvePostAuthRedirect('/login', adminUser)).toBe('/admin');
      expect(resolvePostAuthRedirect('/organizer', adminUser)).toBe('/admin');
      expect(resolvePostAuthRedirect('/organizer/', adminUser)).toBe('/admin');
      expect(resolvePostAuthRedirect('/organizer?tab=events', adminUser)).toBe('/admin');
    });

    it('preserves valid intended return URLs for ADMIN, ORGANIZER, and ATTENDEE', () => {
      expect(resolvePostAuthRedirect('/admin/finance?startDate=2026-01-01', adminUser)).toBe(
        '/admin/finance?startDate=2026-01-01'
      );
      expect(resolvePostAuthRedirect('/events/summer-fest', adminUser)).toBe('/events/summer-fest');
      expect(resolvePostAuthRedirect('/teams', organizerUser)).toBe('/teams');
      expect(resolvePostAuthRedirect(null, organizerUser)).toBe('/organizer');
      expect(resolvePostAuthRedirect(null, attendeeUser)).toBe('/organizer');
    });
  });

  describe('2. Mounted AuthPage Navigation Flows', () => {
    it('redirects verified ADMIN to /admin immediately after successful login on /login', async () => {
      const mounted = await mountWithRoutes({
        initialEntry: '/login',
        initialUser: null,
        nextUserAfterLogin: adminUser,
      });

      expect(mounted.getText()).toContain('Sign in to your account');
      expect(mounted.getText()).not.toContain('ORGANIZER_DASHBOARD_LANDING');

      await mounted.simulateLoginSuccess();

      expect(mounted.getText()).toContain('ADMIN_DASHBOARD_LANDING');
      expect(mounted.getText()).not.toContain('ORGANIZER_DASHBOARD_LANDING');
    });

    it('redirects already-authenticated ADMIN visiting /login straight to /admin', async () => {
      const mounted = await mountWithRoutes({
        initialEntry: '/login',
        initialUser: adminUser,
      });

      expect(mounted.getText()).toContain('ADMIN_DASHBOARD_LANDING');
      expect(mounted.getText()).not.toContain('ORGANIZER_DASHBOARD_LANDING');
    });

    it('does not send authenticated ADMIN to /organizer when redirect=/organizer is in /login URL', async () => {
      const mounted = await mountWithRoutes({
        initialEntry: '/login?redirect=%2Forganizer',
        initialUser: adminUser,
      });

      expect(mounted.getText()).toContain('ADMIN_DASHBOARD_LANDING');
      expect(mounted.getText()).not.toContain('ORGANIZER_DASHBOARD_LANDING');
    });

    it('preserves valid deep intended URLs like /admin/finance or /events/summer-fest for ADMIN', async () => {
      const financeMount = await mountWithRoutes({
        initialEntry: '/login?redirect=%2Fadmin%2Ffinance',
        initialUser: adminUser,
      });
      expect(financeMount.getText()).toContain('ADMIN_FINANCE_TARGET');

      await act(async () => {
        activeRoot!.unmount();
      });
      activeRoot = null;

      const eventMount = await mountWithRoutes({
        initialEntry: '/login?redirect=%2Fevents%2Fsummer-fest',
        initialUser: adminUser,
      });
      expect(eventMount.getText()).toContain('EVENT_DETAIL_TARGET');
    });

    it('preserves /organizer redirect for ORGANIZER and ATTENDEE logins', async () => {
      const orgMount = await mountWithRoutes({
        initialEntry: '/login',
        initialUser: organizerUser,
      });
      expect(orgMount.getText()).toContain('ORGANIZER_DASHBOARD_LANDING');

      await act(async () => {
        activeRoot!.unmount();
      });
      activeRoot = null;

      const attMount = await mountWithRoutes({
        initialEntry: '/login',
        initialUser: attendeeUser,
      });
      expect(attMount.getText()).toContain('ORGANIZER_DASHBOARD_LANDING');
    });

    it('blocks non-ADMIN from /admin even if redirected to ?redirect=/admin (RequireRole redirects to /)', async () => {
      const orgMount = await mountWithRoutes({
        initialEntry: '/login?redirect=%2Fadmin',
        initialUser: organizerUser,
      });
      expect(orgMount.getText()).toContain('HOME_LANDING');
      expect(orgMount.getText()).not.toContain('ADMIN_DASHBOARD_LANDING');
    });
  });
});
