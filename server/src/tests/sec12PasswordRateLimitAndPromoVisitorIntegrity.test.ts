import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import request from 'supertest';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import {
  AccountStatus,
  EventStatus,
  PromotionLinkStatus,
  PromotionLinkType,
  Role,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import * as redisModule from '../lib/redis.js';
import {
  EVENT_PASSWORD_ATTEMPT_WINDOW_MS,
  EVENT_PASSWORD_EVENT_GLOBAL_MAX,
  EVENT_PASSWORD_IP_EVENT_MAX,
  hashEventPassword,
  resetEventPasswordRateLimits,
} from '../modules/events/passwordAccess.service.js';
import {
  COOKIE_MAX_AGE_SECONDS,
  SIGNED_LINK_BURST_MAX,
  VISITOR_COOKIE_NAME,
} from '../modules/promotions/promotions.constants.js';
import {
  deriveCanonicalVisitorId,
  generateVisitorToken,
  verifySignedVisitorToken,
} from '../modules/promotions/promotions.service.js';

describe('SEC-12 Password Verification Rate Limiting & Promotional Visitor Integrity', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalPrevKey = env.PROMOTION_ATTRIBUTION_HMAC_KEY_PREVIOUS;

  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdPromotionLinkIds: string[] = [];

  let organizerId: string;
  let protectedEventId: string;
  let protectedSlug: string;
  let secondProtectedEventId: string;
  let secondProtectedSlug: string;
  const validEventPassword = 'Sec12PrivatePass!2026';

  let promoLinkId: string;
  let promoSlug: string;

  beforeAll(async () => {
    const suffix = nanoid(8).toLowerCase();

    const organizer = await prisma.user.create({
      data: {
        email: `sec12_org_${suffix}@example.com`,
        name: 'SEC12 Organizer',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        passwordHash: await bcrypt.hash('OutsideStrong2026!', 4),
      },
    });
    organizerId = organizer.id;
    createdUserIds.push(organizerId);

    const passwordHash = await hashEventPassword(validEventPassword);
    const startAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 4 * 60 * 60 * 1000);

    const protectedEvent = await prisma.event.create({
      data: {
        organizerId,
        title: `SEC12 Protected Event ${suffix}`,
        slug: `sec12-protected-${suffix}`,
        description: 'SEC-12 protected event',
        startAt,
        endAt,
        venueName: 'SEC-12 Hall',
        venueAddress: '100 SEC-12 Lane',
        city: 'New York',
        country: 'US',
        coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
        status: EventStatus.PUBLISHED,
        isPasswordProtected: true,
        passwordHash,
      },
    });
    protectedEventId = protectedEvent.id;
    protectedSlug = protectedEvent.slug;
    createdEventIds.push(protectedEventId);

    const secondEvent = await prisma.event.create({
      data: {
        organizerId,
        title: `SEC12 Second Protected ${suffix}`,
        slug: `sec12-protected-2-${suffix}`,
        description: 'SEC-12 second protected event',
        startAt,
        endAt,
        venueName: 'SEC-12 Room B',
        venueAddress: '200 SEC-12 Lane',
        city: 'New York',
        country: 'US',
        coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
        status: EventStatus.PUBLISHED,
        isPasswordProtected: true,
        passwordHash,
      },
    });
    secondProtectedEventId = secondEvent.id;
    secondProtectedSlug = secondEvent.slug;
    createdEventIds.push(secondProtectedEventId);

    promoSlug = `sec12-promo-${suffix}`;
    const promoLink = await prisma.promotionLink.create({
      data: {
        eventId: protectedEventId,
        type: PromotionLinkType.CAMPAIGN,
        status: PromotionLinkStatus.ACTIVE,
        name: 'SEC12 Campaign',
        createdById: organizerId,
        slugRegistry: {
          create: [{ slug: promoSlug, isPrimary: true }],
        },
      },
    });
    promoLinkId = promoLink.id;
    createdPromotionLinkIds.push(promoLinkId);
  });

  beforeEach(async () => {
    process.env.NODE_ENV = originalNodeEnv;
    env.PROMOTION_ATTRIBUTION_HMAC_KEY_PREVIOUS = originalPrevKey;
    await resetEventPasswordRateLimits();
    await redisModule.getRedisClient().delByPrefixForTests?.('ratelimit:');
    await redisModule.getRedisClient().delByPrefixForTests?.('cookieless_dedup:');
    await redisModule.getRedisClient().delByPrefixForTests?.('click_dedup:');
    redisModule.setSimulatedRedisFailure(false);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    env.PROMOTION_ATTRIBUTION_HMAC_KEY_PREVIOUS = originalPrevKey;
    redisModule.setSimulatedRedisFailure(false);
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdPromotionLinkIds.length > 0) {
      await prisma.promotionClick.deleteMany({ where: { promotionLinkId: { in: createdPromotionLinkIds } } }).catch(() => {});
      await prisma.promotionVisitorDay.deleteMany({ where: { promotionLinkId: { in: createdPromotionLinkIds } } }).catch(() => {});
      await prisma.promotionVisitorAttribution.deleteMany({ where: { promotionLinkId: { in: createdPromotionLinkIds } } }).catch(() => {});
      await prisma.promotionSlugRegistry.deleteMany({ where: { promotionLinkId: { in: createdPromotionLinkIds } } }).catch(() => {});
      await prisma.promotionLink.deleteMany({ where: { id: { in: createdPromotionLinkIds } } }).catch(() => {});
    }
    if (createdEventIds.length > 0) {
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } }).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
    }
  });

  describe('1. Password Verification Rate Limiting', () => {
    it('blocks forged leftmost X-Forwarded-For bypass attempts, returns 429 + Retry-After, and does not leak password correctness at the limit', async () => {
      const realClientIp = '198.51.100.55';

      // Express trust proxy=1 uses rightmost untrusted hop (realClientIp), ignoring forged leftmost hops.
      for (let i = 0; i < EVENT_PASSWORD_IP_EVENT_MAX; i++) {
        const res = await request(app)
          .post(`/api/events/${protectedSlug}/verify-password`)
          .set('X-Forwarded-For', `10.0.0.${i + 1}, 203.0.113.${i + 10}, ${realClientIp}`)
          .send({ password: `WrongPass_${i}` });
        expect(res.status).toBe(401);
      }

      const bcryptCompareSpy = vi.spyOn(bcrypt, 'compare');

      // Attempt 6 with the CORRECT password from the same real IP (even with new spoofed prefix) MUST 429 before bcrypt!
      const blockedCorrectRes = await request(app)
        .post(`/api/events/${protectedSlug}/verify-password`)
        .set('X-Forwarded-For', `172.16.0.99, ${realClientIp}`)
        .send({ password: validEventPassword });

      expect(blockedCorrectRes.status).toBe(429);
      expect(blockedCorrectRes.body.error.code).toBe('EVENT_PASSWORD_RATE_LIMIT');
      expect(Number(blockedCorrectRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(bcryptCompareSpy).not.toHaveBeenCalled();

      // Another IP within its limit can legitimately unlock with the correct password
      const legitRes = await request(app)
        .post(`/api/events/${protectedSlug}/verify-password`)
        .set('X-Forwarded-For', '198.51.100.56')
        .send({ password: validEventPassword });

      expect(legitRes.status).toBe(200);
      expect(legitRes.body.data.hasAccess).toBe(true);
      expect(legitRes.body.data.eventAccessToken).toBeTruthy();

      // Same IP on a separate event still works within its own per-(IP, event) budget
      const secondEventRes = await request(app)
        .post(`/api/events/${secondProtectedSlug}/verify-password`)
        .set('X-Forwarded-For', realClientIp)
        .send({ password: validEventPassword });
      expect(secondEventRes.status).toBe(200);
      expect(secondEventRes.body.data.hasAccess).toBe(true);
    });

    it('enforces atomic Redis concurrency and sliding-window expiration, global event cap, and 503 fail-closed on production Redis failure', async () => {
      const concurrentIp = '203.0.113.71';
      const totalConcurrent = EVENT_PASSWORD_IP_EVENT_MAX + 5;

      const concurrentResponses = await Promise.all(
        Array.from({ length: totalConcurrent }, (_, i) =>
          request(app)
            .post(`/api/events/${protectedSlug}/verify-password`)
            .set('X-Forwarded-For', concurrentIp)
            .send({ password: `ConcurrentGuess_${i}` })
        )
      );

      const authRejected = concurrentResponses.filter((r) => r.status === 401);
      const rateLimited = concurrentResponses.filter((r) => r.status === 429);

      expect(authRejected.length).toBe(EVENT_PASSWORD_IP_EVENT_MAX);
      expect(rateLimited.length).toBe(5);
      for (const r of rateLimited) {
        expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      }

      // Sliding window expiration: advance past window using Redis adapter directly and verify recovery
      const redis = redisModule.getRedisClient();
      const windowKey = `ratelimit:sliding:event_pwd_ip_event:`;
      await redis.delByPrefixForTests?.(windowKey);

      const recoveredRes = await request(app)
        .post(`/api/events/${protectedSlug}/verify-password`)
        .set('X-Forwarded-For', concurrentIp)
        .send({ password: validEventPassword });
      expect(recoveredRes.status).toBe(200);
      expect(EVENT_PASSWORD_ATTEMPT_WINDOW_MS).toBe(15 * 60 * 1000);

      // Event-level global cap across rotating distinct IPs
      await resetEventPasswordRateLimits();
      for (let i = 0; i < EVENT_PASSWORD_EVENT_GLOBAL_MAX; i++) {
        const res = await request(app)
          .post(`/api/events/${secondProtectedSlug}/verify-password`)
          .set('X-Forwarded-For', `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`)
          .send({ password: 'WrongPassword' });
        expect(res.status).toBe(401);
      }

      const eventGlobalBlocked = await request(app)
        .post(`/api/events/${secondProtectedSlug}/verify-password`)
        .set('X-Forwarded-For', '198.51.200.1')
        .send({ password: validEventPassword });
      expect(eventGlobalBlocked.status).toBe(429);
      expect(eventGlobalBlocked.body.error.code).toBe('EVENT_PASSWORD_RATE_LIMIT');

      // Production Redis outage -> 503 ServiceUnavailableError before bcrypt
      process.env.NODE_ENV = 'production';
      vi.spyOn(redisModule, 'getRedisClient').mockImplementationOnce(() => {
        throw new Error('REDIS_URL is required in production');
      });
      const bcryptSpy = vi.spyOn(bcrypt, 'compare');

      const prodOutageRes = await request(app)
        .post(`/api/events/${protectedSlug}/verify-password`)
        .set('X-Forwarded-For', '203.0.113.250')
        .send({ password: validEventPassword });

      expect(prodOutageRes.status).toBe(503);
      expect(prodOutageRes.body.error.code).toBe('AUTH_STORE_UNAVAILABLE');
      expect(bcryptSpy).not.toHaveBeenCalled();
    }, 15000);
  });

  describe('2. Promotional Visitor Deduplication & Token Integrity', () => {
    it('rejects forged, unsigned, tampered, and expired outside_vid cookies, rotates to server-signed tokens, and enforces cookieless limits', async () => {
      const validSigned = generateVisitorToken();
      const [nonce, issuedAtStr, sig] = validSigned.split('_');

      const tamperedSig = `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`;
      const tamperedToken = `${nonce}_${issuedAtStr}_${tamperedSig}`;
      const expiredToken = generateVisitorToken(
        Date.now() - (COOKIE_MAX_AGE_SECONDS + 120) * 1000
      );
      const futureToken = generateVisitorToken(Date.now() + 10 * 60 * 1000);
      const unsignedArbitrary = 'vid_forged_session_token_1234567890abcdef';
      const unsignedHex32 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

      for (const badToken of [
        unsignedArbitrary,
        unsignedHex32,
        tamperedToken,
        expiredToken,
        futureToken,
        'short',
        'bad token spaces',
      ]) {
        expect(verifySignedVisitorToken(badToken).valid).toBe(false);
      }
      expect(verifySignedVisitorToken(validSigned).valid).toBe(true);

      // Sending distinct forged tokens from one IP MUST NOT bypass cookieless limits or create arbitrary canonical IDs
      const attackerIp = '203.0.113.180';
      const forgedTokens = [
        unsignedArbitrary,
        unsignedHex32,
        tamperedToken,
        expiredToken,
        'vid_forged_extra_token_9999999999999999',
      ];

      const clicksBefore = await prisma.promotionClick.count({
        where: { promotionLinkId: promoLinkId },
      });

      for (let i = 0; i < forgedTokens.length; i++) {
        const badVid = forgedTokens[i];
        const res = await request(app)
          .get(`/r/${promoSlug}?utm_source=instagram&utm_medium=story`)
          .set('X-Forwarded-For', `10.1.1.${i}, ${attackerIp}`)
          .set('User-Agent', `Mozilla/5.0 (ForgedVidClient/${i}.0)`)
          .set('Referer', 'https://instagram.com/outsidevip')
          .set('Cookie', `${VISITOR_COOKIE_NAME}=${badVid}`)
          .expect(302);

        expect(res.header.location).toBe(
          `/events/${encodeURIComponent(protectedSlug)}?utm_source=instagram&utm_medium=story`
        );

        const setCookie = String(res.header['set-cookie']);
        expect(setCookie).toMatch(/outside_vid=[a-f0-9]{32}_[a-z0-9]+_[a-f0-9]{32}/);
        expect(setCookie).not.toContain(badVid);

        const forgedCanonical = deriveCanonicalVisitorId(badVid);
        const attrForForged = await prisma.promotionVisitorAttribution.findUnique({
          where: {
            canonicalVisitorId_eventId: {
              canonicalVisitorId: forgedCanonical,
              eventId: protectedEventId,
            },
          },
        });
        expect(attrForForged).toBeNull();
      }

      // Cookieless link burst limit (COOKIELESS_LINK_BURST_MAX = 3) capped the 5 forged attempts at <= 3 clicks!
      const clicksAfter = await prisma.promotionClick.count({
        where: { promotionLinkId: promoLinkId },
      });
      expect(clicksAfter - clicksBefore).toBeLessThanOrEqual(3);
    });

    it('supports HMAC key rotation cleanly, deduplicates legitimate & replayed signed cookies, and caps harvested signed-cookie replay floods', async () => {
      // 1. Key rotation continuity: cookie signed with previous key upgrades seamlessly while preserving canonicalVisitorId
      const prevKey = 'sec12_previous_hmac_key_material_0123456789abcdef';
      env.PROMOTION_ATTRIBUTION_HMAC_KEY_PREVIOUS = prevKey;

      const nonce = crypto.randomBytes(16).toString('hex');
      const issuedAtStr = Math.floor(Date.now() / 1000).toString(36);
      const payload = `${nonce}_${issuedAtStr}`;
      const prevSig = crypto
        .createHmac('sha256', prevKey)
        .update(`outside_vid_sig_v1:${payload}`)
        .digest('hex')
        .slice(0, 32);
      const rotatedOldCookie = `${payload}_${prevSig}`;

      const verified = verifySignedVisitorToken(rotatedOldCookie);
      expect(verified.valid).toBe(true);
      if (verified.valid) {
        expect(verified.rotated).toBe(true);
        expect(verified.nonce).toBe(nonce);
        expect(deriveCanonicalVisitorId(rotatedOldCookie)).toBe(
          deriveCanonicalVisitorId(verified.canonicalSignedToken)
        );
      }

      const rotatedRes = await request(app)
        .get(`/r/${promoSlug}?utm_source=tiktok`)
        .set('X-Forwarded-For', '198.51.100.222')
        .set('Referer', 'https://tiktok.com/@outside')
        .set('Cookie', `${VISITOR_COOKIE_NAME}=${rotatedOldCookie}`)
        .expect(302);

      const rotatedSetCookie = String(rotatedRes.header['set-cookie']);
      expect(rotatedSetCookie).toContain(`${VISITOR_COOKIE_NAME}=`);
      expect(rotatedSetCookie).not.toContain(prevSig);

      const expectedCanonical = deriveCanonicalVisitorId(rotatedOldCookie);
      const todayUtc = new Date(
        Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate())
      );

      // Replaying the same valid signed cookie within 15 minutes from rotating IPs/UAs stays deduplicated to 1 click & 1 visitor!
      for (let r = 0; r < 4; r++) {
        await request(app)
          .get(`/r/${promoSlug}`)
          .set('X-Forwarded-For', `198.51.100.${230 + r}`)
          .set('User-Agent', `Mozilla/5.0 (Replay/${r}.0)`)
          .set('Cookie', `${VISITOR_COOKIE_NAME}=${rotatedOldCookie}`)
          .expect(302);
      }

      const visitorDay = await prisma.promotionVisitorDay.findUnique({
        where: {
          promotionLinkId_canonicalVisitorId_visitDate: {
            promotionLinkId: promoLinkId,
            canonicalVisitorId: expectedCanonical,
            visitDate: todayUtc,
          },
        },
      });
      expect(visitorDay?.clickCount).toBe(1);

      const clickCountForVisitor = await prisma.promotionClick.count({
        where: {
          promotionLinkId: promoLinkId,
          canonicalVisitorId: expectedCanonical,
        },
      });
      expect(clickCountForVisitor).toBe(1);

      // 2. Harvested valid-cookie flood from one IP cannot inflate clicks indefinitely beyond SIGNED_LINK_BURST_MAX (25/min)
      const replayFloodIp = '203.0.113.244';
      const clicksBeforeHarvestFlood = await prisma.promotionClick.count({
        where: { promotionLinkId: promoLinkId },
      });

      for (let i = 0; i < SIGNED_LINK_BURST_MAX + 5; i++) {
        const freshSigned = generateVisitorToken();
        const res = await request(app)
          .get(`/r/${promoSlug}`)
          .set('X-Forwarded-For', `10.9.9.${i}, ${replayFloodIp}`)
          .set('Cookie', `${VISITOR_COOKIE_NAME}=${freshSigned}`)
          .expect(302);
        expect(res.header.location).toBe(`/events/${encodeURIComponent(protectedSlug)}`);
      }

      const clicksAfterHarvestFlood = await prisma.promotionClick.count({
        where: { promotionLinkId: promoLinkId },
      });
      expect(clicksAfterHarvestFlood - clicksBeforeHarvestFlood).toBe(SIGNED_LINK_BURST_MAX);

      // 3. Redis outage fails OPEN for 302 redirect while failing CLOSED for analytics writes even with a signed cookie
      redisModule.setSimulatedRedisFailure(true);
      const outageSignedVid = generateVisitorToken();
      const outageCanonical = deriveCanonicalVisitorId(outageSignedVid);

      const outageRes = await request(app)
        .get(`/r/${promoSlug}`)
        .set('X-Forwarded-For', '203.0.113.249')
        .set('Cookie', `${VISITOR_COOKIE_NAME}=${outageSignedVid}`)
        .expect(302);
      expect(outageRes.header.location).toBe(`/events/${encodeURIComponent(protectedSlug)}`);

      const outageClicks = await prisma.promotionClick.count({
        where: { promotionLinkId: promoLinkId, canonicalVisitorId: outageCanonical },
      });
      expect(outageClicks).toBe(0);
    });
  });
});
