import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { env } from '../config/env.js';

export const DEFAULT_REMOTE_IMAGE_TIMEOUT_MS = 4_500;
export const MAX_REMOTE_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_REMOTE_IMAGE_REDIRECTS = 3;

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.localhost.localdomain',
  '.local',
  '.internal',
  '.localdomain',
  '.arpa',
];

export interface ResolvedAddressEntry {
  address: string;
  family: 4 | 6;
}

export interface SafeRemoteImageFetchDeps {
  lookup?: (hostname: string) => Promise<ResolvedAddressEntry[]>;
  httpRequest?: typeof http.request;
  httpsRequest?: typeof https.request;
}

let testOverrideDeps: SafeRemoteImageFetchDeps | null = null;

/**
 * Configures DNS/HTTP transport hooks strictly for deterministic automated tests.
 * Ignored in production.
 */
export function setSafeRemoteImageFetchDepsForTests(deps: SafeRemoteImageFetchDeps | null): void {
  if ((process.env.NODE_ENV || env.NODE_ENV) === 'production') {
    return;
  }
  testOverrideDeps = deps;
}

export function resetSafeRemoteImageFetchDepsForTests(): void {
  testOverrideDeps = null;
}

function normalizeHostname(rawHostname: string): string {
  return rawHostname
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '')
    .toLowerCase();
}

function parseSingleIpv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const val = Number.parseInt(part, 8);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (/^(0|[1-9]\d*)$/.test(part)) {
    const val = Number.parseInt(part, 10);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  return null;
}

/**
 * Parses standard dotted IPv4 as well as alternate decimal, hex, octal, and shorthand
 * IPv4 representations into 4 octets `[o1, o2, o3, o4]`.
 */
export function parseIpv4Octets(rawHost: string): [number, number, number, number] | null {
  const clean = normalizeHostname(rawHost);
  if (!clean) return null;

  const parts = clean.split('.');
  if (parts.length < 1 || parts.length > 4) {
    return null;
  }

  const parsedParts: number[] = [];
  for (const part of parts) {
    const num = parseSingleIpv4Part(part);
    if (num === null) return null;
    parsedParts.push(num);
  }

  if (parsedParts.length === 1) {
    const n = parsedParts[0];
    if (n > 0xffffffff) return null;
    return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  }

  if (parsedParts.length === 2) {
    const [a, b] = parsedParts;
    if (a > 0xff || b > 0xffffff) return null;
    return [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff];
  }

  if (parsedParts.length === 3) {
    const [a, b, c] = parsedParts;
    if (a > 0xff || b > 0xff || c > 0xffff) return null;
    return [a, b, (c >>> 8) & 0xff, c & 0xff];
  }

  const [a, b, c, d] = parsedParts;
  if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return null;
  return [a, b, c, d];
}

export function isPublicIpv4Octets(octets: [number, number, number, number]): boolean {
  const [o1, o2, o3] = octets;

  // 0.0.0.0/8 (current network)
  if (o1 === 0) return false;
  // 10.0.0.0/8 (RFC 1918 private)
  if (o1 === 10) return false;
  // 100.64.0.0/10 (Carrier-grade NAT RFC 6598)
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return false;
  // 127.0.0.0/8 (loopback)
  if (o1 === 127) return false;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (o1 === 169 && o2 === 254) return false;
  // 172.16.0.0/12 (RFC 1918 private)
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return false;
  // 192.0.0.0/24 (IETF protocol assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (o1 === 192 && o2 === 0 && (o3 === 0 || o3 === 2)) return false;
  // 192.88.99.0/24 (deprecated 6to4 relay anycast)
  if (o1 === 192 && o2 === 88 && o3 === 99) return false;
  // 192.168.0.0/16 (RFC 1918 private)
  if (o1 === 192 && o2 === 168) return false;
  // 198.18.0.0/15 (network benchmark tests)
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return false;
  // 198.51.100.0/24 (TEST-NET-2)
  if (o1 === 198 && o2 === 51 && o3 === 100) return false;
  // 203.0.113.0/24 (TEST-NET-3)
  if (o1 === 203 && o2 === 0 && o3 === 113) return false;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved + 255.255.255.255 broadcast)
  if (o1 >= 224) return false;

  return true;
}

/**
 * Parses an IPv6 literal into 8 canonical 16-bit hextets.
 * Handles compressed `::` notation and embedded dotted-quad IPv4 suffixes (e.g. `::ffff:127.0.0.1`).
 */
export function parseIpv6Hextets(rawAddress: string): number[] | null {
  const clean = normalizeHostname(rawAddress);
  if (!clean || clean.includes('%')) {
    return null;
  }

  if (net.isIPv6(clean) === false) {
    return null;
  }

  let working = clean;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const ipv4Tail = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Tail);
    if (!octets || ipv4Tail.split('.').length !== 4) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  let left: number[] = [];
  let right: number[] = [];

  if (doubleColonParts.length === 2) {
    const leftRaw = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const rightRaw = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    if (leftRaw.length + rightRaw.length >= 8) {
      return null;
    }
    for (const seg of leftRaw) {
      if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
      left.push(Number.parseInt(seg, 16));
    }
    for (const seg of rightRaw) {
      if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
      right.push(Number.parseInt(seg, 16));
    }
    const zeroFillCount = 8 - (left.length + right.length);
    return [...left, ...new Array(zeroFillCount).fill(0), ...right];
  }

  const segments = working.split(':');
  if (segments.length !== 8) {
    return null;
  }
  const out: number[] = [];
  for (const seg of segments) {
    if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
    out.push(Number.parseInt(seg, 16));
  }
  return out;
}

export function isPublicIpv6Hextets(h: number[]): boolean {
  if (h.length !== 8) return false;

  // ::/128 unspecified & ::1/128 loopback
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0) {
    return false;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> validate embedded IPv4
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    const embedded: [number, number, number, number] = [
      (h[6] >> 8) & 0xff,
      h[6] & 0xff,
      (h[7] >> 8) & 0xff,
      h[7] & 0xff,
    ];
    return isPublicIpv4Octets(embedded);
  }

  // ::/96 (deprecated IPv4-compatible IPv6) -> reject
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return false;
  }

  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64) -> block
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    return false;
  }

  // 100::/64 (discard-only)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
    return false;
  }

  // 2001::/32 (Teredo), 2001:2::/48 (benchmark), 2001:10::/28 (ORCHID), 2001:db8::/32 (documentation)
  if (h[0] === 0x2001) {
    if (h[1] === 0x0000) return false;
    if (h[1] === 0x0002 && h[2] === 0x0000) return false;
    if ((h[1] & 0xfff0) === 0x0010) return false;
    if (h[1] === 0x0db8) return false;
  }

  // 2002::/16 (deprecated 6to4 transition)
  if (h[0] === 0x2002) {
    return false;
  }

  // fc00::/7 (Unique local IPv6)
  if ((h[0] & 0xfe00) === 0xfc00) {
    return false;
  }

  // fe80::/10 (Link-local) and fec0::/10 (Deprecated site-local)
  if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) {
    return false;
  }

  // ff00::/8 (Multicast)
  if ((h[0] & 0xff00) === 0xff00) {
    return false;
  }

  // Permit only global unicast 2000::/3 outside the reserved/transition blocks above
  return (h[0] & 0xe000) === 0x2000;
}

/**
 * Validates that a literal IPv4 or IPv6 address (including IPv4-mapped IPv6 and
 * alternate numeric IPv4 representations) resolves strictly to a public routable destination.
 */
export function isPublicIpAddress(rawAddress: string): boolean {
  const clean = normalizeHostname(rawAddress);
  if (!clean || clean.includes('%')) {
    return false;
  }

  const ipv4Octets = parseIpv4Octets(clean);
  if (ipv4Octets) {
    return isPublicIpv4Octets(ipv4Octets);
  }

  const ipv6Hextets = parseIpv6Hextets(clean);
  if (ipv6Hextets) {
    return isPublicIpv6Hextets(ipv6Hextets);
  }

  return false;
}

/**
 * Validates URL syntax, scheme (`http:` / `https:`), absence of credentials,
 * non-local hostnames, and rejects literal non-public IPv4/IPv6 destinations.
 */
export function parseAndValidateRemoteImageUrl(rawUrl?: string | null): URL | null {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null;
  }

  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    return null;
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  // Reject URLs embedding credentials (`https://user:pass@host`)
  if (parsed.username || parsed.password) {
    return null;
  }

  const cleanHost = normalizeHostname(parsed.hostname);
  if (!cleanHost || cleanHost.includes('%')) {
    return null;
  }

  if (
    BLOCKED_EXACT_HOSTNAMES.has(cleanHost) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => cleanHost.endsWith(suffix))
  ) {
    return null;
  }

  // Reject non-public literal IPv4, IPv6, IPv4-mapped IPv6, hex/octal/integer IPs
  if (
    net.isIP(cleanHost) !== 0 ||
    parseIpv4Octets(cleanHost) !== null ||
    parseIpv6Hextets(cleanHost) !== null
  ) {
    if (!isPublicIpAddress(cleanHost)) {
      return null;
    }
  }

  return parsed;
}

async function defaultDnsLookup(hostname: string): Promise<ResolvedAddressEntry[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

async function resolveAndValidateAddresses(
  cleanHost: string,
  lookupFn: (hostname: string) => Promise<ResolvedAddressEntry[]>,
  signal: AbortSignal,
  deadlineAt: number
): Promise<ResolvedAddressEntry | null> {
  // Literal IP addresses do not require DNS resolution
  if (net.isIP(cleanHost) !== 0) {
    if (!isPublicIpAddress(cleanHost)) {
      return null;
    }
    return {
      address: cleanHost,
      family: net.isIPv6(cleanHost) ? 6 : 4,
    };
  }

  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0 || signal.aborted) {
    return null;
  }

  let resolved: ResolvedAddressEntry[];
  try {
    resolved = await new Promise<ResolvedAddressEntry[]>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('Aborted before DNS lookup'));
        return;
      }

      const timer = setTimeout(() => {
        reject(new Error('DNS resolution exceeded overall fetch deadline'));
      }, remainingMs);

      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('DNS lookup aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      lookupFn(cleanHost)
        .then((addrs) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolve(addrs);
        })
        .catch((err) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          reject(err);
        });
    });
  } catch {
    return null;
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    return null;
  }

  // Reject if ANY returned IP address is private, loopback, link-local, multicast, or reserved
  for (const entry of resolved) {
    if (!entry || typeof entry.address !== 'string' || !isPublicIpAddress(entry.address)) {
      return null;
    }
  }

  const first = resolved[0];
  const family: 4 | 6 = net.isIPv6(first.address) ? 6 : 4;
  return {
    address: normalizeHostname(first.address),
    family,
  };
}

interface SingleHopResult {
  kind: 'ok' | 'redirect' | 'fail';
  body?: Buffer;
  location?: string;
}

function isDisallowedNonImageContentType(contentType?: string): boolean {
  if (!contentType) return false;
  const normalized = contentType.split(';')[0].trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.startsWith('text/') ||
    normalized === 'application/json' ||
    normalized === 'application/xml' ||
    normalized === 'image/svg+xml'
  );
}

async function executePinnedHttpHop(params: {
  url: URL;
  cleanHost: string;
  pinned: ResolvedAddressEntry;
  maxBytes: number;
  deadlineAt: number;
  signal: AbortSignal;
  httpRequest: typeof http.request;
  httpsRequest: typeof https.request;
}): Promise<SingleHopResult> {
  const {
    url,
    cleanHost,
    pinned,
    maxBytes,
    deadlineAt,
    signal,
    httpRequest,
    httpsRequest,
  } = params;

  if (signal.aborted || Date.now() >= deadlineAt) {
    return { kind: 'fail' };
  }

  return new Promise<SingleHopResult>((resolve) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const finish = (result: SingleHopResult) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (result.kind !== 'ok') {
        activeRes?.destroy();
        req?.destroy();
      }
      resolve(result);
    };

    const onAbort = () => {
      finish({ kind: 'fail' });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const isLiteralIp = net.isIP(cleanHost) !== 0;

    // Pin TCP/TLS connection strictly to the pre-validated IP address to prevent DNS rebinding.
    const pinnedLookup: http.RequestOptions['lookup'] = (requestedHost, optsOrCb, maybeCb) => {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      const opts = typeof optsOrCb === 'object' && optsOrCb !== null ? optsOrCb : {};
      if (typeof cb !== 'function') return;

      const normalizedRequested = normalizeHostname(requestedHost);
      if (normalizedRequested !== cleanHost && normalizedRequested !== pinned.address) {
        cb(new Error('Pinned hostname mismatch') as any, '', 4);
        return;
      }

      if ((opts as dns.LookupOptions).all) {
        (cb as unknown as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
          null,
          [{ address: pinned.address, family: pinned.family }]
        );
      } else {
        cb(null, pinned.address, pinned.family);
      }
    };

    const requestOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      signal,
      lookup: pinnedLookup,
      ...(url.protocol === 'https:' && !isLiteralIp ? { servername: cleanHost } : {}),
      headers: {
        Accept: 'image/jpeg, image/png, image/webp, image/*;q=0.8, */*;q=0.5',
        'User-Agent': 'OutsideVip-TicketPdfRenderer/1.0',
      },
    };

    try {
      req = requestFn(requestOptions, (res) => {
        activeRes = res;
        const statusCode = res.statusCode ?? 0;

        if (REDIRECT_STATUS_CODES.has(statusCode)) {
          const rawLocation = res.headers.location;
          const location =
            typeof rawLocation === 'string' && rawLocation.trim().length > 0
              ? rawLocation.trim()
              : undefined;
          res.resume();
          finish(location ? { kind: 'redirect', location } : { kind: 'fail' });
          return;
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          finish({ kind: 'fail' });
          return;
        }

        const rawContentType = res.headers['content-type'];
        const contentType = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
        if (isDisallowedNonImageContentType(contentType)) {
          res.destroy();
          finish({ kind: 'fail' });
          return;
        }

        const rawContentLength = res.headers['content-length'];
        if (rawContentLength !== undefined) {
          const clValue = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
          if (!/^\d+$/.test(clValue.trim())) {
            res.destroy();
            finish({ kind: 'fail' });
            return;
          }
          const parsedLength = Number.parseInt(clValue.trim(), 10);
          if (!Number.isFinite(parsedLength) || parsedLength <= 0 || parsedLength > maxBytes) {
            res.destroy();
            finish({ kind: 'fail' });
            return;
          }
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          if (signal.aborted || Date.now() > deadlineAt) {
            res.destroy();
            finish({ kind: 'fail' });
            return;
          }
          const bufChunk = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          totalBytes += bufChunk.length;
          if (totalBytes > maxBytes) {
            res.destroy();
            req?.destroy();
            finish({ kind: 'fail' });
            return;
          }
          chunks.push(bufChunk);
        });

        res.on('end', () => {
          if (settled) return;
          if (totalBytes === 0 || totalBytes > maxBytes || signal.aborted || Date.now() > deadlineAt) {
            finish({ kind: 'fail' });
            return;
          }
          finish({ kind: 'ok', body: Buffer.concat(chunks, totalBytes) });
        });

        res.on('aborted', () => finish({ kind: 'fail' }));
        res.on('error', () => finish({ kind: 'fail' }));
      });

      req.on('error', () => finish({ kind: 'fail' }));
      req.end();
    } catch {
      finish({ kind: 'fail' });
    }
  });
}

/**
 * Fetches remote image bytes securely with:
 * - Strict `http:` / `https:` + no-credentials URL validation
 * - Pre-connection DNS resolution rejecting any private/loopback/link-local/multicast/reserved IP
 * - Socket-level IP pinning preventing DNS rebinding
 * - Manual bounded redirects with full revalidation on every hop
 * - Content-Length pre-check, streaming byte limit, and single overall deadline
 */
export async function fetchSafeRemoteImageBytes(
  rawUrl?: string | null,
  options?: {
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
  },
  deps?: SafeRemoteImageFetchDeps
): Promise<Buffer | null> {
  const timeoutMs =
    typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_REMOTE_IMAGE_TIMEOUT_MS;
  const maxBytes =
    typeof options?.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : MAX_REMOTE_IMAGE_BYTES;
  const maxRedirects =
    typeof options?.maxRedirects === 'number' && options.maxRedirects >= 0
      ? options.maxRedirects
      : MAX_REMOTE_IMAGE_REDIRECTS;

  const activeDeps = deps ?? testOverrideDeps ?? {};
  const lookupFn = activeDeps.lookup ?? defaultDnsLookup;
  const httpRequest = activeDeps.httpRequest ?? http.request;
  const httpsRequest = activeDeps.httpsRequest ?? https.request;

  const controller = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  const deadlineTimer = setTimeout(() => {
    controller.abort(new Error('Remote image fetch deadline exceeded'));
  }, timeoutMs);

  let currentUrlStr = rawUrl ?? '';

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (controller.signal.aborted || Date.now() >= deadlineAt) {
        return null;
      }

      const parsedUrl = parseAndValidateRemoteImageUrl(currentUrlStr);
      if (!parsedUrl) {
        return null;
      }

      const cleanHost = normalizeHostname(parsedUrl.hostname);
      const pinned = await resolveAndValidateAddresses(
        cleanHost,
        lookupFn,
        controller.signal,
        deadlineAt
      );
      if (!pinned) {
        return null;
      }

      const hopResult = await executePinnedHttpHop({
        url: parsedUrl,
        cleanHost,
        pinned,
        maxBytes,
        deadlineAt,
        signal: controller.signal,
        httpRequest,
        httpsRequest,
      });

      if (hopResult.kind === 'ok' && hopResult.body) {
        return hopResult.body;
      }

      if (hopResult.kind === 'redirect' && hopResult.location) {
        if (hop >= maxRedirects) {
          return null;
        }
        try {
          currentUrlStr = new URL(hopResult.location, parsedUrl.toString()).toString();
        } catch {
          return null;
        }
        continue;
      }

      return null;
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(deadlineTimer);
  }
}
