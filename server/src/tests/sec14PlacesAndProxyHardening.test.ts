import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import request from 'supertest';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { AccountStatus, Role } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import * as redisModule from '../lib/redis.js';
import {
  createSession,
  extractClientIpForRateLimit,
  TRUSTED_EDGE_PROXY_SECRET_HEADER,
} from '../lib/session.service.js';
import {
  PLACES_AUTOCOMPLETE_USER_BURST_MAX,
  PLACES_DETAILS_USER_BURST_MAX,
  resetPlacesRateLimits,
} from '../modules/places/places.controller.js';
import { MAX_PLACES_SUGGESTIONS } from '../modules/places/places.service.js';

describe('SEC-14 Google Places Proxy Hardening & SEC-14b Trusted Proxy IP Resolution', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalPlacesKey = env.GOOGLE_PLACES_API_KEY;
  const originalProxySecret = process.env.TRUSTED_PROXY_SHARED_SECRET;
  const originalFetch = globalThis.fetch;

  const createdUserIds: string[] = [];
  let verifiedUserA: { id: string; email: string };
  let verifiedUserB: { id: string; email: string };
  let unverifiedUser: { id: string; email: string };
  let sessionA: { rawCookieValue: string; csrfToken: string };
  let sessionB: { rawCookieValue: string; csrfToken: string };
  let sessionUnverified: { rawCookieValue: string; csrfToken: string };

  beforeAll(async () => {
    const suffix = nanoid(8).toLowerCase();
    const passHash = await bcrypt.hash('OutsideStrong2026!', 4);

    verifiedUserA = await prisma.user.create({
      data: {
        email: `sec14_a_${suffix}@example.com`,
        name: 'SEC14 User A',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        passwordHash: passHash,
      },
      select: { id: true, email: true },
    });
    createdUserIds.push(verifiedUserA.id);

    verifiedUserB = await prisma.user.create({
      data: {
        email: `sec14_b_${suffix}@example.com`,
        name: 'SEC14 User B',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        passwordHash: passHash,
      },
      select: { id: true, email: true },
    });
    createdUserIds.push(verifiedUserB.id);

    unverifiedUser = await prisma.user.create({
      data: {
        email: `sec14_unv_${suffix}@example.com`,
        name: 'SEC14 Unverified',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: false,
        passwordHash: passHash,
      },
      select: { id: true, email: true },
    });
    createdUserIds.push(unverifiedUser.id);

    sessionA = await createSession({
      userId: verifiedUserA.id,
      sessionVersion: 0,
      ipAddress: '198.51.100.10',
      userAgent: 'sec14-test',
    });
    sessionB = await createSession({
      userId: verifiedUserB.id,
      sessionVersion: 0,
      ipAddress: '198.51.100.11',
      userAgent: 'sec14-test',
    });
    sessionUnverified = await createSession({
      userId: unverifiedUser.id,
      sessionVersion: 0,
      ipAddress: '198.51.100.12',
      userAgent: 'sec14-test',
    });
  });

  beforeEach(async () => {
    process.env.NODE_ENV = originalNodeEnv;
    (env as any).GOOGLE_PLACES_API_KEY = 'AIzaSyFakeTestKeyForSec14VerificationOnly';
    if (originalProxySecret === undefined) {
      delete process.env.TRUSTED_PROXY_SHARED_SECRET;
    } else {
      process.env.TRUSTED_PROXY_SHARED_SECRET = originalProxySecret;
    }
    await resetPlacesRateLimits();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    (env as any).GOOGLE_PLACES_API_KEY = originalPlacesKey;
    if (originalProxySecret === undefined) {
      delete process.env.TRUSTED_PROXY_SHARED_SECRET;
    } else {
      process.env.TRUSTED_PROXY_SHARED_SECRET = originalProxySecret;
    }
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
    }
  });

  describe('1. SEC-14 Google Places Proxy Hardening', () => {
    it('blocks anonymous and unverified callers before hitting Google Places API and never exposes API keys', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const anonAc = await request(app)
        .get('/api/places/autocomplete?input=Brooklyn')
        .set('X-Forwarded-For', '203.0.113.10');
      expect(anonAc.status).toBe(401);

      const anonDet = await request(app)
        .get('/api/places/details/ChIJg_k_places_test_123')
        .set('X-Forwarded-For', '203.0.113.10');
      expect(anonDet.status).toBe(401);

      const unverifiedAc = await request(app)
        .get('/api/places/autocomplete?input=Brooklyn')
        .set('Cookie', `__Host-outside_sid=${sessionUnverified.rawCookieValue}`);
      expect(unverifiedAc.status).toBe(403);

      expect(fetchSpy).not.toHaveBeenCalled();

      // Status route stays lightweight without exposing API key
      const statusRes = await request(app).get('/api/places/status');
      expect(statusRes.status).toBe(200);
      expect(JSON.stringify(statusRes.body)).not.toContain('AIzaSyFakeTestKey');
    });

    it('validates parameters, enforces field masks and suggestion caps, and rejects malformed/oversized inputs before billing Google', async () => {
      const manySuggestions = Array.from({ length: 15 }, (_, idx) => ({
        placePrediction: {
          placeId: `ChIJ_test_place_${idx}_123456`,
          text: { text: `Venue ${idx}` },
          structuredFormat: {
            mainText: { text: `Venue ${idx}` },
            secondaryText: { text: 'New York, NY' },
          },
          types: ['establishment'],
        },
      }));

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
        const urlStr = String(url);
        if (urlStr.includes('places:autocomplete')) {
          expect(init?.headers?.['X-Goog-FieldMask']).toContain('suggestions.placePrediction.placeId');
          return new Response(JSON.stringify({ suggestions: manySuggestions }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.includes('places.googleapis.com/v1/places/')) {
          expect(init?.headers?.['X-Goog-FieldMask']).toBe(
            'id,displayName,formattedAddress,location,addressComponents'
          );
          return new Response(
            JSON.stringify({
              displayName: { text: 'Test Hall' },
              formattedAddress: '100 Main St, New York, NY',
              location: { latitude: 40.7128, longitude: -74.006 },
              addressComponents: [
                { longText: 'New York', types: ['locality'] },
                { shortText: 'US', longText: 'United States', types: ['country'] },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return originalFetch(url, init);
      });

      // Invalid / oversized / polluted inputs return 400 with zero Google API calls
      const oversizedInput = await request(app)
        .get(`/api/places/autocomplete?input=${'a'.repeat(121)}`)
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(oversizedInput.status).toBe(400);

      const arrayPollution = await request(app)
        .get('/api/places/autocomplete?input=one&input=two')
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(arrayPollution.status).toBe(400);

      const badCountry = await request(app)
        .get('/api/places/autocomplete?input=Brooklyn&countryCode=INVALID')
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(badCountry.status).toBe(400);

      const badSessionToken = await request(app)
        .get('/api/places/autocomplete?input=Brooklyn&sessionToken=bad$token!')
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(badSessionToken.status).toBe(400);

      const badPlaceId = await request(app)
        .get('/api/places/details/x')
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(badPlaceId.status).toBe(400);

      expect(fetchSpy).not.toHaveBeenCalled();

      // Short (< 2 char) input avoids Google billing while returning empty suggestions
      const shortInputRes = await request(app)
        .get('/api/places/autocomplete?input=a')
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(shortInputRes.status).toBe(200);
      expect(shortInputRes.body.data.suggestions).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Legitimate authenticated request works and caps suggestions at MAX_PLACES_SUGGESTIONS (8)
      const validAc = await request(app)
        .get('/api/places/autocomplete?input=Brooklyn&countryCode=US&sessionToken=sess_valid_12345678')
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(validAc.status).toBe(200);
      expect(validAc.body.data.suggestions.length).toBe(MAX_PLACES_SUGGESTIONS);

      const validDet = await request(app)
        .get('/api/places/details/ChIJ_test_place_0_123456?sessionToken=sess_valid_12345678')
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(validDet.status).toBe(200);
      expect(validDet.body.data.details.venueName).toBe('Test Hall');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('enforces atomic Redis rate limits on autocomplete & details, isolates users, and fails closed (503) if production Redis is unavailable', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
        const urlStr = String(url);
        if (urlStr.includes('places:autocomplete')) {
          return new Response(JSON.stringify({ suggestions: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.includes('places.googleapis.com/v1/places/')) {
          return new Response(
            JSON.stringify({
              displayName: { text: 'Hall' },
              formattedAddress: '1 St',
              location: { latitude: 1, longitude: 1 },
              addressComponents: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return originalFetch(url, init);
      });

      // Concurrent autocomplete burst on User A exceeds PLACES_AUTOCOMPLETE_USER_BURST_MAX atomically
      const acResults = await Promise.all(
        Array.from({ length: PLACES_AUTOCOMPLETE_USER_BURST_MAX + 4 }, (_, i) =>
          request(app)
            .get(`/api/places/autocomplete?input=Brooklyn_${i}`)
            .set('X-Forwarded-For', `198.51.100.${20 + (i % 10)}`)
            .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`)
        )
      );
      const acOk = acResults.filter((r) => r.status === 200);
      const acLimited = acResults.filter((r) => r.status === 429);
      expect(acOk.length).toBe(PLACES_AUTOCOMPLETE_USER_BURST_MAX);
      expect(acLimited.length).toBe(4);
      expect(Number(acLimited[0].headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // User B remains unaffected
      const userBAc = await request(app)
        .get('/api/places/autocomplete?input=Brooklyn')
        .set('X-Forwarded-For', '198.51.100.20')
        .set('Cookie', `__Host-outside_sid=${sessionB.rawCookieValue}`);
      expect(userBAc.status).toBe(200);

      // Exhaust details limit for User A
      for (let i = 0; i < PLACES_DETAILS_USER_BURST_MAX; i++) {
        const res = await request(app)
          .get('/api/places/details/ChIJ_test_place_0_123456')
          .set('X-Forwarded-For', '198.51.100.25')
          .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
        expect(res.status).toBe(200);
      }

      const fetchCountBeforeDetailsBlock = fetchSpy.mock.calls.length;
      const detailsBlocked = await request(app)
        .get('/api/places/details/ChIJ_test_place_0_123456')
        .set('X-Forwarded-For', '198.51.100.25')
        .set('Cookie', `__Host-outside_sid=${sessionA.rawCookieValue}`);
      expect(detailsBlocked.status).toBe(429);
      expect(detailsBlocked.body.error.code).toBe('PLACES_RATE_LIMIT');
      expect(Number(detailsBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(fetchSpy.mock.calls.length).toBe(fetchCountBeforeDetailsBlock);

      // Production Redis failure -> 503 BEFORE invoking Google Places API
      process.env.NODE_ENV = 'production';
      vi.spyOn(redisModule, 'getRedisClient').mockImplementationOnce(() => {
        throw new Error('REDIS_URL is required in production');
      });

      const prodFailAc = await request(app)
        .get('/api/places/autocomplete?input=Nairobi')
        .set('Cookie', `__Host-outside_sid=${sessionB.rawCookieValue}`);
      expect(prodFailAc.status).toBe(503);
      expect(prodFailAc.body.error.code).toBe('AUTH_STORE_UNAVAILABLE');
      expect(fetchSpy.mock.calls.length).toBe(fetchCountBeforeDetailsBlock);
    });
  });

  describe('2. SEC-14b Safe Trusted Proxy & Client-IP Resolution', () => {
    it('ignores forged X-Forwarded-For prefixes and spoofed X-Vercel-Forwarded-For when unauthenticated or direct to origin', () => {
      delete process.env.TRUSTED_PROXY_SHARED_SECRET;

      // Default topology (single-hop trust proxy = 1): ignores extra x-forwarded-for & x-vercel-forwarded-for
      expect(
        extractClientIpForRateLimit({
          ip: '::ffff:203.0.113.50',
          socket: { remoteAddress: '::ffff:10.0.0.2' } as any,
          headers: {
            'x-forwarded-for': '1.2.3.4, 5.6.7.8, 203.0.113.50',
            'x-vercel-forwarded-for': '9.9.9.9',
            [TRUSTED_EDGE_PROXY_SECRET_HEADER]: 'some-unverified-attacker-secret-value-12345',
          },
        })
      ).toBe('203.0.113.50');

      // Malformed req.ip falls back safely to normalized socket IP or deterministic untrusted sentinel
      expect(
        extractClientIpForRateLimit({
          ip: 'not-an-ip-spoof',
          socket: { remoteAddress: '::ffff:198.51.100.44' } as any,
          headers: {},
        })
      ).toBe('198.51.100.44');

      expect(
        extractClientIpForRateLimit({
          ip: 'garbage-header',
          socket: {} as any,
          headers: {},
        })
      ).toBe('untrusted:unknown');
    });

    it('unwraps authenticated edge client IP ONLY when TRUSTED_PROXY_SHARED_SECRET verifies, rejecting direct unauthenticated requests', () => {
      process.env.TRUSTED_PROXY_SHARED_SECRET =
        'sec14b_edge_proxy_shared_secret_at_least_32_bytes_long';

      // Direct request to origin pretending to have x-vercel-forwarded-for without valid edge secret -> IGNORED
      expect(
        extractClientIpForRateLimit({
          ip: '203.0.113.99',
          socket: { remoteAddress: '10.0.0.5' } as any,
          headers: {
            'x-vercel-forwarded-for': '1.1.1.1',
            'x-forwarded-for': '1.1.1.1, 203.0.113.99',
            [TRUSTED_EDGE_PROXY_SECRET_HEADER]: 'wrong-secret',
          },
        })
      ).toBe('203.0.113.99');

      // Authenticated edge request WITH valid shared secret -> trusts Vercel edge client IP, ignoring leftmost spoof
      expect(
        extractClientIpForRateLimit({
          ip: '76.76.21.99', // Vercel edge egress IP seen by Render
          socket: { remoteAddress: '10.0.0.5' } as any,
          headers: {
            'x-vercel-forwarded-for': '198.51.100.77',
            'x-forwarded-for': '1.2.3.4, 198.51.100.77, 76.76.21.99',
            [TRUSTED_EDGE_PROXY_SECRET_HEADER]:
              'sec14b_edge_proxy_shared_secret_at_least_32_bytes_long',
          },
        })
      ).toBe('198.51.100.77');

      // Authenticated edge request falling back to 2nd-to-last X-Forwarded-For hop when x-vercel-forwarded-for absent
      expect(
        extractClientIpForRateLimit({
          ip: '76.76.21.99',
          socket: { remoteAddress: '10.0.0.5' } as any,
          headers: {
            'x-forwarded-for': '8.8.8.8, 198.51.100.88, 76.76.21.99',
            [TRUSTED_EDGE_PROXY_SECRET_HEADER]:
              'sec14b_edge_proxy_shared_secret_at_least_32_bytes_long',
          },
        })
      ).toBe('198.51.100.88');
    });
  });
});
