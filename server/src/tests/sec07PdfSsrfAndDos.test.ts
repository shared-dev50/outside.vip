import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import sharp from 'sharp';
import {
  isPublicIpAddress,
  parseAndValidateRemoteImageUrl,
  fetchSafeRemoteImageBytes,
  resetSafeRemoteImageFetchDepsForTests,
} from '../utils/safeRemoteImageFetch.js';
import {
  ensurePdfCompatibleImageBuffer,
  fetchImageBuffer,
  generateTicketsPdf,
  isSafeRemoteImageUrl,
  toPdfOptimizedImageUrl,
} from '../modules/orders/ticketPdf.service.js';

function createMockIncomingMessage(opts: {
  statusCode: number;
  headers?: Record<string, string>;
  chunks?: Buffer[];
  autoEnd?: boolean;
  onDestroy?: () => void;
}) {
  const res = new EventEmitter() as any;
  res.statusCode = opts.statusCode;
  res.headers = opts.headers ?? {};
  res.resume = () => {};
  res.destroy = () => {
    opts.onDestroy?.();
  };
  return res;
}

describe('SEC-07: Ticket PDF Image Fetch SSRF, Redirect, DNS Rebinding & DoS Hardening', () => {
  afterEach(() => {
    resetSafeRemoteImageFetchDepsForTests();
  });

  describe('1. IPv4, IPv6, IPv4-mapped IPv6, Alternate IP & URL Validation (Unit)', () => {
    it('accepts public IPv4 and global unicast IPv6 addresses and URLs', () => {
      expect(isPublicIpAddress('93.184.216.34')).toBe(true);
      expect(isPublicIpAddress('151.101.1.195')).toBe(true);
      expect(isPublicIpAddress('8.8.8.8')).toBe(true);
      expect(isPublicIpAddress('2606:4700:4700::1111')).toBe(true);
      expect(isPublicIpAddress('2001:4860:4860::8888')).toBe(true);
      expect(isPublicIpAddress('::ffff:151.101.1.195')).toBe(true);

      expect(isSafeRemoteImageUrl('https://res.cloudinary.com/outside-vip/image/upload/v1/test.jpg')).toBe(true);
      expect(isSafeRemoteImageUrl('https://[2606:4700:4700::1111]/cover.jpg')).toBe(true);
    });

    it('rejects loopback, private, link-local, multicast, and reserved IPv4/IPv6 destinations', () => {
      const blockedIps = [
        '0.0.0.0',
        '10.0.0.1',
        '100.64.0.1',
        '127.0.0.1',
        '127.255.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '172.31.255.254',
        '192.0.0.1',
        '192.0.2.1',
        '192.88.99.1',
        '192.168.1.1',
        '198.18.0.1',
        '198.51.100.1',
        '203.0.113.1',
        '224.0.0.1',
        '240.0.0.1',
        '255.255.255.255',
        '::',
        '::1',
        'fc00::1',
        'fd12:3456:789a::1',
        'fe80::1',
        'fec0::1',
        'ff02::1',
        '100::1',
        '2001::1',
        '2001:db8::1',
        '2002:7f00:0001::',
        '64:ff9b::10.0.0.1',
        'fe80::1%eth0',
      ];

      for (const ip of blockedIps) {
        expect(isPublicIpAddress(ip), ip).toBe(false);
        const urlHost = ip.includes(':') ? `[${ip}]` : ip;
        expect(parseAndValidateRemoteImageUrl(`https://${urlHost}/cover.jpg`), ip).toBeNull();
      }
    });

    it('rejects IPv4-mapped IPv6 private destinations and alternate IP encodings', () => {
      const alternateUnsafeUrls = [
        'http://[::ffff:127.0.0.1]/cover.jpg',
        'http://[::ffff:7f00:1]/cover.jpg',
        'https://[::ffff:169.254.169.254]/latest/meta-data',
        'http://[::ffff:10.0.0.5]/cover.jpg',
        'http://[::ffff:192.168.1.1]/cover.jpg',
        'http://[::127.0.0.1]/cover.jpg',
        'http://0x7f000001/cover.jpg',
        'http://2130706433/cover.jpg',
        'http://0177.0.0.1/cover.jpg',
        'http://127.1/cover.jpg',
        'http://localhost./cover.jpg',
        'http://metadata.google.internal./computeMetadata/v1/',
        'http://api.internal/cover.jpg',
        'http://printer.local/cover.jpg',
      ];

      for (const bad of alternateUnsafeUrls) {
        expect(isSafeRemoteImageUrl(bad), bad).toBe(false);
      }
    });

    it('rejects unsupported schemes, control chars, backslashes, and URL credentials', () => {
      const invalidUrls = [
        'file:///etc/passwd',
        'ftp://files.example.com/cover.jpg',
        'javascript:alert(1)',
        'data:image/png;base64,iVBORw0KGgo=',
        '//cdn.example.com/cover.jpg',
        'https://user:secret@images.example.com/cover.jpg',
        'https://tokenonly@images.example.com/cover.jpg',
        'https://images.example.com\\path',
        'https://images.example.com/\ncover.jpg',
      ];

      for (const bad of invalidUrls) {
        expect(isSafeRemoteImageUrl(bad), bad).toBe(false);
        expect(toPdfOptimizedImageUrl(bad), bad).toBeNull();
      }

      // Host check must not match res.cloudinary.com inside query params on another host
      const nonCloudinaryHost = 'https://images.example.org/img?next=https://res.cloudinary.com/image/upload/x';
      expect(toPdfOptimizedImageUrl(nonCloudinaryHost)).toBe(nonCloudinaryHost);
    });
  });

  describe('2. Deterministic Mocked DNS, Pinning & Rebinding Resistance', () => {
    it('rejects hostnames resolving to mixed public + private addresses without making an HTTP request', async () => {
      let httpCalled = false;

      const bytes = await fetchSafeRemoteImageBytes(
        'https://mixed-dns.example.com/cover.jpg',
        { timeoutMs: 1000 },
        {
          lookup: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.12', family: 4 },
          ],
          httpsRequest: (() => {
            httpCalled = true;
            throw new Error('Must not connect when any resolved IP is private');
          }) as any,
        }
      );

      expect(bytes).toBeNull();
      expect(httpCalled).toBe(false);
    });

    it('pins the validated resolved IP onto the socket lookup callback, preventing DNS rebinding', async () => {
      const samplePng = await sharp({
        create: { width: 120, height: 80, channels: 3, background: { r: 20, g: 30, b: 40 } },
      })
        .png()
        .toBuffer();

      let dnsCallCount = 0;
      let pinnedCallbackResult: { address: string; family: number } | null = null;
      let capturedHeaders: Record<string, any> = {};
      let capturedServername: string | undefined;

      const result = await fetchImageBuffer('https://cdn.public-example.com/cover.png', 1500, {
        lookup: async () => {
          dnsCallCount++;
          if (dnsCallCount === 1) {
            return [{ address: '93.184.216.34', family: 4 }];
          }
          // Rebind on any second lookup attempt
          return [{ address: '127.0.0.1', family: 4 }];
        },
        httpsRequest: ((opts: any, cb: any) => {
          capturedHeaders = opts.headers || {};
          capturedServername = opts.servername;

          // Invoke the socket lookup option exactly as Node net/tls does (including all: true)
          opts.lookup(opts.hostname, { all: true }, (_err: any, addrs: any) => {
            pinnedCallbackResult = addrs[0];
          });

          const req = new EventEmitter() as any;
          req.destroy = () => {};
          req.end = () => {
            const res = createMockIncomingMessage({
              statusCode: 200,
              headers: {
                'content-type': 'image/png',
                'content-length': String(samplePng.length),
              },
            });
            cb(res);
            res.emit('data', samplePng);
            res.emit('end');
          };
          return req;
        }) as any,
      });

      expect(result).toBeInstanceOf(Buffer);
      // DNS lookup happened ONLY once — the socket stayed pinned to 93.184.216.34 without re-resolving
      expect(dnsCallCount).toBe(1);
      expect(pinnedCallbackResult).toEqual({ address: '93.184.216.34', family: 4 });
      expect(capturedServername).toBe('cdn.public-example.com');
      expect(capturedHeaders.Authorization).toBeUndefined();
      expect(capturedHeaders.Cookie).toBeUndefined();
    });

    it('retrieves legitimate images over public IPv6 destinations', async () => {
      const sampleJpeg = await sharp({
        create: { width: 100, height: 100, channels: 3, background: { r: 80, g: 40, b: 120 } },
      })
        .jpeg()
        .toBuffer();

      let pinnedAddress: string | undefined;
      const result = await fetchImageBuffer('https://ipv6-cdn.example.com/photo.jpg', 1500, {
        lookup: async () => [{ address: '2606:4700:4700::1111', family: 6 }],
        httpsRequest: ((opts: any, cb: any) => {
          opts.lookup(opts.hostname, {}, (_err: any, address: string) => {
            pinnedAddress = address;
          });
          const req = new EventEmitter() as any;
          req.destroy = () => {};
          req.end = () => {
            const res = createMockIncomingMessage({
              statusCode: 200,
              headers: { 'content-type': 'image/jpeg' },
            });
            cb(res);
            res.emit('data', sampleJpeg);
            res.emit('end');
          };
          return req;
        }) as any,
      });

      expect(pinnedAddress).toBe('2606:4700:4700::1111');
      expect(result).toBeInstanceOf(Buffer);
    });
  });

  describe('3. Redirect Validation & Loop Protection', () => {
    it('rejects redirects to private/loopback/metadata destinations without connecting to target', async () => {
      const requestedHosts: string[] = [];

      const bytes = await fetchSafeRemoteImageBytes(
        'https://public-start.example.com/start.jpg',
        { timeoutMs: 1500 },
        {
          lookup: async (host) => {
            if (host === 'public-start.example.com') {
              return [{ address: '93.184.216.34', family: 4 }];
            }
            if (host === 'rebind-private.example.com') {
              return [{ address: '127.0.0.1', family: 4 }];
            }
            return [];
          },
          httpsRequest: ((opts: any, cb: any) => {
            requestedHosts.push(opts.hostname);
            const req = new EventEmitter() as any;
            req.destroy = () => {};
            req.end = () => {
              const res = createMockIncomingMessage({
                statusCode: 302,
                headers: { location: 'http://rebind-private.example.com/admin' },
              });
              cb(res);
            };
            return req;
          }) as any,
          httpRequest: (() => {
            throw new Error('Must not connect to private redirect target');
          }) as any,
        }
      );

      expect(bytes).toBeNull();
      expect(requestedHosts).toEqual(['public-start.example.com']);
    });

    it('rejects redirects to direct private IP literals, unsupported schemes, and redirect loops', async () => {
      // Direct metadata IP redirect
      const metaBytes = await fetchSafeRemoteImageBytes(
        'https://public-start.example.com/start.jpg',
        { timeoutMs: 1500 },
        {
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpsRequest: ((_opts: any, cb: any) => {
            const req = new EventEmitter() as any;
            req.destroy = () => {};
            req.end = () => {
              cb(
                createMockIncomingMessage({
                  statusCode: 302,
                  headers: { location: 'http://169.254.169.254/latest/meta-data' },
                })
              );
            };
            return req;
          }) as any,
        }
      );
      expect(metaBytes).toBeNull();

      // Redirect loop (> MAX_REDIRECTS)
      let hops = 0;
      const loopBytes = await fetchSafeRemoteImageBytes(
        'https://loop.example.com/0',
        { timeoutMs: 1500, maxRedirects: 2 },
        {
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpsRequest: ((_opts: any, cb: any) => {
            hops++;
            const req = new EventEmitter() as any;
            req.destroy = () => {};
            req.end = () => {
              cb(
                createMockIncomingMessage({
                  statusCode: 302,
                  headers: { location: `https://loop.example.com/${hops}` },
                })
              );
            };
            return req;
          }) as any,
        }
      );
      expect(loopBytes).toBeNull();
      expect(hops).toBe(3);
    });
  });

  describe('4. Response Size Limits, Slow-Body Deadlines & Image Bomb Guards', () => {
    it('rejects oversized Content-Length before reading body and aborts oversized chunked streams immediately', async () => {
      let streamDestroyed = false;

      // Oversized Content-Length (> 100 bytes maxBytes override)
      const clRejected = await fetchSafeRemoteImageBytes(
        'https://cdn.example.com/huge.jpg',
        { timeoutMs: 1500, maxBytes: 100 },
        {
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpsRequest: ((_opts: any, cb: any) => {
            const req = new EventEmitter() as any;
            req.destroy = () => {};
            req.end = () => {
              const res = createMockIncomingMessage({
                statusCode: 200,
                headers: { 'content-type': 'image/jpeg', 'content-length': '50000' },
                onDestroy: () => {
                  streamDestroyed = true;
                },
              });
              cb(res);
            };
            return req;
          }) as any,
        }
      );
      expect(clRejected).toBeNull();
      expect(streamDestroyed).toBe(true);

      // Oversized chunked stream (no Content-Length) aborts mid-stream
      let chunkCountAfterLimit = 0;
      let chunkStreamDestroyed = false;
      const chunkedRejected = await fetchSafeRemoteImageBytes(
        'https://cdn.example.com/chunked-huge.jpg',
        { timeoutMs: 1500, maxBytes: 100 },
        {
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpsRequest: ((_opts: any, cb: any) => {
            const req = new EventEmitter() as any;
            req.destroy = () => {};
            req.end = () => {
              const res = createMockIncomingMessage({
                statusCode: 200,
                headers: { 'content-type': 'image/jpeg' },
                onDestroy: () => {
                  chunkStreamDestroyed = true;
                },
              });
              cb(res);
              res.emit('data', Buffer.alloc(60, 0xaa));
              res.emit('data', Buffer.alloc(60, 0xbb));
              if (!chunkStreamDestroyed) {
                chunkCountAfterLimit++;
              }
            };
            return req;
          }) as any,
        }
      );
      expect(chunkedRejected).toBeNull();
      expect(chunkStreamDestroyed).toBe(true);
      expect(chunkCountAfterLimit).toBe(0);
    });

    it('aborts slow response bodies cleanly when overall fetch deadline expires', async () => {
      let abortedOrDestroyed = false;
      const startedAt = Date.now();

      const bytes = await fetchSafeRemoteImageBytes(
        'https://slow-cdn.example.com/drip.jpg',
        { timeoutMs: 80 },
        {
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpsRequest: ((_opts: any, cb: any) => {
            const req = new EventEmitter() as any;
            req.destroy = () => {
              abortedOrDestroyed = true;
            };
            req.end = () => {
              const res = createMockIncomingMessage({
                statusCode: 200,
                headers: { 'content-type': 'image/jpeg' },
                onDestroy: () => {
                  abortedOrDestroyed = true;
                },
              });
              cb(res);
              // Send one initial chunk and stall forever without calling end
              res.emit('data', Buffer.from([0xff, 0xd8, 0xff]));
            };
            return req;
          }) as any,
        }
      );

      const elapsed = Date.now() - startedAt;
      expect(bytes).toBeNull();
      expect(abortedOrDestroyed).toBe(true);
      expect(elapsed).toBeLessThan(1000);
    });

    it('rejects invalid image bytes, SVG payloads, and excessive decoded dimensions (decompression bomb guard)', async () => {
      // HTML disguised with .jpg URL
      expect(await ensurePdfCompatibleImageBuffer(Buffer.from('<html>not an image</html>'))).toBeNull();

      // SVG XML rejected to prevent Sharp SVG parsing issues
      expect(
        await ensurePdfCompatibleImageBuffer(
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>')
        )
      ).toBeNull();

      // Excessive width (> MAX_PDF_IMAGE_DIMENSION_PX = 8192) PNG bomb
      const wideBombPng = await sharp({
        create: { width: 9000, height: 10, channels: 3, background: { r: 0, g: 0, b: 0 } },
      })
        .png()
        .toBuffer();
      expect(await ensurePdfCompatibleImageBuffer(wideBombPng)).toBeNull();

      // Legitimate PDF fallback succeeds cleanly even when cover image fetch fails SSRF validation
      const fallbackPdf = await generateTicketsPdf({
        orderNumber: 'OUT-SEC07-FALLBACK',
        createdAt: new Date(),
        customerName: 'Guest Attendee',
        customerEmail: 'guest@outside.vip',
        event: {
          title: 'Safe Fallback Event',
          category: 'MUSIC',
          coverImageUrl: 'http://169.254.169.254/latest/meta-data',
          startAt: new Date(Date.now() + 86400_000),
          venueName: 'Main Stage',
          city: 'Nairobi',
          country: 'KE',
        },
        tickets: [
          {
            id: 'tkt-1',
            ticketToken: 'tkt_sec_sec07_safe_fallback_token',
            ticketTier: { id: 'tier-1', name: 'GA', priceInCents: 2000, currency: 'USD' },
          },
        ],
      });
      expect(fallbackPdf.slice(0, 5).toString('ascii')).toBe('%PDF-');
    });
  });
});
