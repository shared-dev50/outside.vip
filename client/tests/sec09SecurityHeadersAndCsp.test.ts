import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it, expect } from 'vitest';

interface VercelHeader {
  key: string;
  value: string;
}

interface VercelHeaderRule {
  source: string;
  headers: VercelHeader[];
}

interface VercelConfig {
  headers?: VercelHeaderRule[];
  rewrites?: Array<{
    source: string;
    destination: string;
    has?: Array<{ type: string; key: string; value: string }>;
  }>;
}

function parseCspDirectives(csp: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const segment of csp.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const name = parts[0].toLowerCase();
    directives.set(name, parts.slice(1));
  }
  return directives;
}

describe('SEC-09 Frontend Security Headers and CSP', () => {
  const rootVercelPath = path.resolve(__dirname, '../../vercel.json');
  const clientVercelPath = path.resolve(__dirname, '../vercel.json');
  const indexHtmlPath = path.resolve(__dirname, '../index.html');
  const themeInitPath = path.resolve(__dirname, '../public/theme-init.js');

  const rootVercel: VercelConfig = JSON.parse(fs.readFileSync(rootVercelPath, 'utf8'));
  const clientVercel: VercelConfig = JSON.parse(fs.readFileSync(clientVercelPath, 'utf8'));

  it('keeps root vercel.json and client/vercel.json synchronized with global security headers', () => {
    expect(clientVercel).toEqual(rootVercel);
    expect(Array.isArray(rootVercel.headers)).toBe(true);

    const catchAllRule = rootVercel.headers?.find((rule) => rule.source === '/(.*)');
    expect(catchAllRule).toBeDefined();
    expect(Array.isArray(catchAllRule?.headers)).toBe(true);
  });

  it('configures HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, and Permissions-Policy', () => {
    const catchAllRule = rootVercel.headers!.find((rule) => rule.source === '/(.*)')!;
    const headerMap = new Map(
      catchAllRule.headers.map((h) => [h.key.toLowerCase(), h.value])
    );

    expect(headerMap.get('strict-transport-security')).toBe(
      'max-age=31536000'
    );
    expect(headerMap.get('x-content-type-options')).toBe('nosniff');
    expect(headerMap.get('x-frame-options')).toBe('DENY');
    expect(headerMap.get('referrer-policy')).toBe('strict-origin-when-cross-origin');

    const permissions = headerMap.get('permissions-policy');
    expect(permissions).toBeDefined();
    expect(permissions).toContain('camera=(self)');
    expect(permissions).toContain('microphone=()');
    expect(permissions).toContain('geolocation=()');
  });

  it('enforces a strict CSP without unsafe-eval, script-src unsafe-inline, or broad wildcards', () => {
    const catchAllRule = rootVercel.headers!.find((rule) => rule.source === '/(.*)')!;
    const cspHeader = catchAllRule.headers.find(
      (h) => h.key.toLowerCase() === 'content-security-policy'
    );
    expect(cspHeader).toBeDefined();

    const directives = parseCspDirectives(cspHeader!.value);

    expect(directives.get('default-src')).toEqual(["'self'"]);
    expect(directives.get('base-uri')).toEqual(["'self'"]);
    expect(directives.get('object-src')).toEqual(["'none'"]);
    expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
    expect(directives.get('form-action')).toEqual(["'self'"]);

    // Never permit broad wildcards or unsafe-eval anywhere
    for (const [, values] of directives.entries()) {
      expect(values).not.toContain('*');
      expect(values).not.toContain('https:');
      expect(values).not.toContain('http:');
      expect(values).not.toContain("'unsafe-eval'");
    }

    const scriptSrc = directives.get('script-src') ?? [];
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain('https://js.stripe.com');
    expect(scriptSrc).toContain('https://*.js.stripe.com');
    expect(scriptSrc).not.toContain("'unsafe-inline'");

    const styleSrc = directives.get('style-src') ?? [];
    expect(styleSrc).toContain("'self'");
    expect(styleSrc).toContain('https://fonts.googleapis.com');
    expect(styleSrc).toContain("'unsafe-inline'");

    const fontSrc = directives.get('font-src') ?? [];
    expect(fontSrc).toContain("'self'");
    expect(fontSrc).toContain('https://fonts.gstatic.com');

    const imgSrc = directives.get('img-src') ?? [];
    expect(imgSrc).toEqual(
      expect.arrayContaining([
        "'self'",
        'data:',
        'blob:',
        'https://res.cloudinary.com',
        'https://images.unsplash.com',
        'https://*.stripe.com',
      ])
    );

    const connectSrc = directives.get('connect-src') ?? [];
    expect(connectSrc).toEqual(
      expect.arrayContaining([
        "'self'",
        'https://api.stripe.com',
        'https://*.stripe.com',
        'https://api.cloudinary.com',
        'https://outside-vip.onrender.com',
        'https://outside.vip',
        'https://out-side.vip',
      ])
    );

    const frameSrc = directives.get('frame-src') ?? [];
    expect(frameSrc).toEqual(
      expect.arrayContaining([
        "'self'",
        'https://js.stripe.com',
        'https://*.js.stripe.com',
        'https://hooks.stripe.com',
        'https://www.youtube.com',
        'https://www.youtube-nocookie.com',
      ])
    );
  });

  it('preserves existing /r, crawler /events/:slug, /api proxy, and SPA fallback rewrites', () => {
    const rewrites = rootVercel.rewrites ?? [];
    expect(rewrites.map((r) => r.source)).toEqual([
      '/r/:path*',
      '/events/:slug',
      '/api/:path*',
      '/(.*)',
    ]);
    expect(rewrites[3].destination).toBe('/index.html');
  });

  it('eliminates inline scripts in client/index.html using external /theme-init.js', () => {
    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];

    expect(scriptTags.length).toBeGreaterThanOrEqual(2);
    for (const [, attrs, body] of scriptTags) {
      expect(attrs).toMatch(/\bsrc=["'][^"']+["']/i);
      expect(body.trim()).toBe('');
    }
    expect(html).toContain('<script src="/theme-init.js"></script>');
    expect(fs.existsSync(themeInitPath)).toBe(true);
  });

  it('executes /theme-init.js safely to apply persisted dark theme without inline execution', () => {
    const scriptSource = fs.readFileSync(themeInitPath, 'utf8');
    const attrs = new Map<string, string>();
    const classes = new Set<string>();
    const metaAttrs = new Map<string, string>();

    const rootEl = {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
      },
      style: { colorScheme: '' },
    };

    const sandbox = {
      window: {
        localStorage: {
          getItem: (key: string) => (key === 'outside_theme_preference' ? 'dark' : null),
        },
        matchMedia: () => ({ matches: false }),
      },
      document: {
        documentElement: rootEl,
        querySelector: (selector: string) =>
          selector === 'meta[name="theme-color"]'
            ? { setAttribute: (k: string, v: string) => metaAttrs.set(k, v) }
            : null,
      },
    };

    vm.runInNewContext(scriptSource, sandbox);

    expect(attrs.get('data-theme')).toBe('dark');
    expect(classes.has('dark')).toBe(true);
    expect(rootEl.style.colorScheme).toBe('dark');
    expect(metaAttrs.get('content')).toBe('#0D0E12');
  });
});
