import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import {
  sanitizePublicUser,
  omitSecretFieldsFromEvent,
} from '../lib/responseSanitizers.js';
import {
  encryptAccountNumber,
  decryptAccountNumber,
} from '../lib/payoutCrypto.js';

function assertNoKeyDeep(obj: unknown, forbiddenKey: string, currentPath = 'root'): void {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => assertNoKeyDeep(item, forbiddenKey, `${currentPath}[${idx}]`));
    return;
  }
  const record = obj as Record<string, unknown>;
  expect(
    Object.prototype.hasOwnProperty.call(record, forbiddenKey),
    `Expected ${currentPath} not to expose "${forbiddenKey}"`
  ).toBe(false);
  for (const [k, v] of Object.entries(record)) {
    assertNoKeyDeep(v, forbiddenKey, `${currentPath}.${k}`);
  }
}

describe('SEC-15 Sensitive Data Exposure & Guest Privacy Remediation', () => {
  let organizerToken: string;
  let organizerId: string;
  let attendeeToken: string;
  let attendeeId: string;
  let adminToken: string;
  let adminId: string;
  const createdEventIds: string[] = [];
  const createdSeriesIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    const passwordHash = await bcrypt.hash('Outside2026!', 10);

    const orgEmail = `sec15_org_${nanoid(6).toLowerCase()}@outside.vip`;
    const orgUser = await prisma.user.create({
      data: {
        email: orgEmail,
        passwordHash,
        name: 'SEC15 Organizer',
        role: 'ORGANIZER',
        emailVerified: true,
        status: 'ACTIVE',
      },
    });
    organizerId = orgUser.id;
    createdUserIds.push(organizerId);

    await prisma.organizerProfile.create({
      data: {
        userId: organizerId,
        displayName: 'SEC15 Org Collective',
        slug: `sec15-org-${nanoid(6).toLowerCase()}`,
      },
    });

    const orgLogin = await request(app).post('/api/auth/login').send({
      email: orgEmail,
      password: 'Outside2026!',
    });
    expect(orgLogin.status).toBe(200);
    organizerToken = orgLogin.body.data.token;

    const attLogin = await request(app).post('/api/auth/login').send({
      email: 'alex@outside.vip',
      password: 'Outside2026!',
    });
    expect(attLogin.status).toBe(200);
    attendeeToken = attLogin.body.data.token;
    attendeeId = attLogin.body.data.user.id;

    const adminEmail = `sec15_admin_${nanoid(6).toLowerCase()}@outside.vip`;
    const adminUser = await prisma.user.create({
      data: {
        email: adminEmail,
        passwordHash,
        name: 'SEC15 Platform Admin',
        role: 'ADMIN',
        emailVerified: true,
        status: 'ACTIVE',
      },
    });
    adminId = adminUser.id;
    createdUserIds.push(adminId);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: 'Outside2026!',
    });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.data.token;
  });

  afterAll(async () => {
    for (const eventId of createdEventIds) {
      await prisma.ticket.deleteMany({ where: { eventId } }).catch(() => {});
      await prisma.orderItem.deleteMany({ where: { order: { eventId } } }).catch(() => {});
      await prisma.order.deleteMany({ where: { eventId } }).catch(() => {});
      await prisma.event.deleteMany({ where: { id: eventId } }).catch(() => {});
    }
    for (const seriesId of createdSeriesIds) {
      await prisma.eventSeries.deleteMany({ where: { id: seriesId } }).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
    }
  });

  describe('1. Centralized Sanitizers (passwordHash & accountNumberEncrypted)', () => {
    it('sanitizePublicUser strips passwordHash, sessionVersion, Stripe lock keys, and nested payout secrets', () => {
      const sanitized = sanitizePublicUser({
        id: 'user-1',
        email: 'org@outside.vip',
        name: 'Organizer',
        role: 'ORGANIZER',
        passwordHash: '$2b$10$secret',
        passwordChangedAt: new Date(),
        sessionVersion: 4,
        stripeAccountCreationKey: 'lock-key',
        stripeAccountCreationLockedBy: 'worker-1',
        stripeAccountCreationLockedUntil: new Date(),
        stripeAccountCreationStartedAt: new Date(),
        avatarUrl: 'https://res.cloudinary.com/demo/image/upload/v1/avatar.png',
        organizer: {
          displayName: 'Org',
          websiteUrl: 'javascript:alert(1)',
          logoUrl: 'https://outside.vip/logo.png',
        },
        payoutDetails: {
          id: 'pd-1',
          accountNumberMasked: '•••• •••• •••• 7890',
          accountNumberLast4: '7890',
          accountNumberEncrypted: 'iv:tag:ciphertext',
        },
      });

      assertNoKeyDeep(sanitized, 'passwordHash');
      assertNoKeyDeep(sanitized, 'accountNumberEncrypted');
      expect(sanitized).not.toHaveProperty('sessionVersion');
      expect(sanitized).not.toHaveProperty('passwordChangedAt');
      expect(sanitized).not.toHaveProperty('stripeAccountCreationKey');
      expect(sanitized.organizer?.websiteUrl).toBeNull();
      expect(sanitized.organizer?.logoUrl).toBe('https://outside.vip/logo.png');
      expect(sanitized.payoutDetails?.accountNumberMasked).toBe('•••• •••• •••• 7890');
    });

    it('omitSecretFieldsFromEvent strips passwordHash and nested accountNumberEncrypted cleanly', () => {
      const clean = omitSecretFieldsFromEvent({
        id: 'ev-1',
        title: 'Secret Event',
        passwordHash: '$2b$10$eventsecret',
        payoutDetails: {
          id: 'pd-1',
          accountNumberMasked: '•••• •••• •••• 4321',
          accountNumberEncrypted: 'iv:tag:secretcipher',
        },
        organizer: {
          id: 'user-1',
          passwordHash: '$2b$10$usersecret',
          payoutDetails: {
            id: 'pd-2',
            accountNumberEncrypted: 'iv2:tag2:secretcipher2',
          },
        },
      });

      assertNoKeyDeep(clean, 'passwordHash');
      assertNoKeyDeep(clean, 'accountNumberEncrypted');
      expect(clean.payoutDetails?.accountNumberMasked).toBe('•••• •••• •••• 4321');
    });
  });

  describe('2. API passwordHash Protection Across Auth, Profile, Admin & Event Lifecycles', () => {
    it('never leaks passwordHash across login, getCurrentUser, updateProfile, and admin status endpoints', async () => {
      const loginRes = await request(app).post('/api/auth/login').send({
        email: 'alex@outside.vip',
        password: 'Outside2026!',
      });
      expect(loginRes.status).toBe(200);
      assertNoKeyDeep(loginRes.body, 'passwordHash');

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(meRes.status).toBe(200);
      assertNoKeyDeep(meRes.body, 'passwordHash');

      const profRes = await request(app)
        .put('/api/auth/profile')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({ name: 'SEC15 Organizer' });
      expect(profRes.status).toBe(200);
      assertNoKeyDeep(profRes.body, 'passwordHash');

      const statusRes = await request(app)
        .patch(`/api/auth/users/${attendeeId}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'ACTIVE', reason: 'SEC-15 verification' });
      expect(statusRes.status).toBe(200);
      assertNoKeyDeep(statusRes.body, 'passwordHash');
    });

    it('never leaks Event/EventSeries passwordHash across create, publish, unpublish, cancel, and series endpoints', async () => {
      const startAt = new Date(Date.now() + 86400000 * 20).toISOString();
      const endAt = new Date(Date.now() + 86400000 * 20 + 7200000).toISOString();

      const createRes = await request(app)
        .post('/api/organizer/events')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({
          title: `SEC15 Password Event ${nanoid(6)}`,
          description: 'Protected event lifecycle test for passwordHash sanitization.',
          category: 'NIGHTLIFE',
          coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
          venueName: 'Vault Club',
          venueAddress: '100 Secret Ln',
          city: 'Nairobi',
          country: 'Kenya',
          startAt,
          endAt,
          timezone: 'Africa/Nairobi',
          isPasswordProtected: true,
          password: 'EventSecret123!',
          ticketTiers: [
            {
              name: 'VIP Entry',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 40,
              minPerOrder: 1,
              maxPerOrder: 4,
              status: 'ACTIVE',
            },
          ],
          recurrence: {
            frequency: 'WEEKLY',
            interval: 1,
            count: 2,
          },
        });

      expect(createRes.status).toBe(201);
      assertNoKeyDeep(createRes.body, 'passwordHash');
      const eventId = createRes.body.data.event.id;
      const seriesId = createRes.body.data.event.seriesId;
      createdEventIds.push(eventId);
      if (seriesId) {
        createdSeriesIds.push(seriesId);
        const seriesEvents = await prisma.event.findMany({
          where: { seriesId },
          select: { id: true },
        });
        for (const se of seriesEvents) {
          if (!createdEventIds.includes(se.id)) createdEventIds.push(se.id);
        }
      }

      const publishRes = await request(app)
        .post(`/api/organizer/events/${eventId}/publish`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(publishRes.status).toBe(200);
      assertNoKeyDeep(publishRes.body, 'passwordHash');

      const unpublishRes = await request(app)
        .post(`/api/organizer/events/${eventId}/unpublish`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(unpublishRes.status).toBe(200);
      assertNoKeyDeep(unpublishRes.body, 'passwordHash');

      if (seriesId) {
        const seriesRes = await request(app)
          .get(`/api/organizer/series/${seriesId}`)
          .set('Authorization', `Bearer ${organizerToken}`);
        expect(seriesRes.status).toBe(200);
        assertNoKeyDeep(seriesRes.body, 'passwordHash');
      }

      const cancelRes = await request(app)
        .post(`/api/organizer/events/${eventId}/cancel`)
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({ reason: 'SEC-15 test cleanup' });
      expect(cancelRes.status).toBe(200);
      assertNoKeyDeep(cancelRes.body, 'passwordHash');
    });
  });

  describe('3. accountNumberEncrypted Protection (Including Duplicate Event Submission)', () => {
    it('strips accountNumberEncrypted from payout endpoints, event detail, and 15s recentDuplicate create response while preserving DB encryption', async () => {
      const rawAccountNumber = '98765432101234';
      const saveRes = await request(app)
        .put('/api/organizer/payout-details')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({
          orgType: 'Company',
          registeredName: 'Sol Events Test Co',
          country: 'Kenya',
          contactPersonName: 'Sol Owner',
          contactEmail: 'sol@outside.vip',
          accountHolderName: 'Sol Events Test Co',
          bankName: 'KCB Bank',
          bankCountry: 'Kenya',
          accountCurrency: 'KES',
          accountNumber: rawAccountNumber,
          confirmAccountNumber: rawAccountNumber,
        });

      expect(saveRes.status).toBe(200);
      assertNoKeyDeep(saveRes.body, 'accountNumberEncrypted');
      expect(saveRes.body.data.payoutDetails.accountNumberLast4).toBe('1234');

      const dbPayout = await prisma.organizerPayoutDetails.findUnique({
        where: { userId: organizerId },
      });
      expect(dbPayout?.accountNumberEncrypted).toBeTruthy();
      expect(decryptAccountNumber(dbPayout!.accountNumberEncrypted!)).toBe(rawAccountNumber);

      const getPayoutRes = await request(app)
        .get('/api/organizer/payout-details')
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(getPayoutRes.status).toBe(200);
      assertNoKeyDeep(getPayoutRes.body, 'accountNumberEncrypted');

      // Submit identical event twice within 15s to exercise recentDuplicate response branch
      const title = `SEC15 Duplicate Payout Check ${nanoid(6)}`;
      const startAt = new Date(Date.now() + 86400000 * 25).toISOString();
      const endAt = new Date(Date.now() + 86400000 * 25 + 7200000).toISOString();
      const payload = {
        title,
        description: 'Testing duplicate submission response does not leak encrypted bank details.',
        category: 'MUSIC',
        coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
        venueName: 'Sound Hall',
        venueAddress: '200 Bass Ave',
        city: 'Nairobi',
        country: 'Kenya',
        startAt,
        endAt,
        timezone: 'Africa/Nairobi',
        ticketTiers: [
          {
            name: 'General Admission',
            priceInCents: 0,
            currency: 'USD',
            totalCapacity: 80,
            minPerOrder: 1,
            maxPerOrder: 5,
            status: 'ACTIVE',
          },
        ],
      };

      const firstCreate = await request(app)
        .post('/api/organizer/events')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send(payload);
      expect(firstCreate.status).toBe(201);
      createdEventIds.push(firstCreate.body.data.event.id);
      assertNoKeyDeep(firstCreate.body, 'accountNumberEncrypted');

      const duplicateCreate = await request(app)
        .post('/api/organizer/events')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send(payload);
      expect(duplicateCreate.status).toBe(200);
      expect(duplicateCreate.body.data.event.id).toBe(firstCreate.body.data.event.id);
      assertNoKeyDeep(duplicateCreate.body, 'accountNumberEncrypted');
      expect(duplicateCreate.body.data.event.payoutDetails?.accountNumberLast4).toBe('1234');

      // Also verify encrypted value roundtrip helper
      const cipher = encryptAccountNumber('555111222333');
      expect(decryptAccountNumber(cipher)).toBe('555111222333');
    });
  });

  describe('4. hideGuestCount Server-Side Privacy Enforcement', () => {
    let privateEventId: string;
    let privateEventSlug: string;
    let activeTierId: string;
    let soldOutTierId: string;

    beforeAll(async () => {
      const startAt = new Date(Date.now() + 86400000 * 3);
      const endAt = new Date(Date.now() + 86400000 * 3 + 14400000);
      const slug = `sec15-hidden-guests-${nanoid(8).toLowerCase()}`;

      const ev = await prisma.event.create({
        data: {
          organizerId,
          slug,
          title: `SEC15 Private Guestlist ${nanoid(6)}`,
          tagline: 'Confidential attendance totals',
          description: 'Public endpoints must never leak sold/capacity counts when hideGuestCount is true.',
          category: 'NIGHTLIFE',
          status: 'PUBLISHED',
          coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
          venueName: 'Hidden Courtyard',
          venueAddress: '99 Secret St',
          city: 'Nairobi',
          country: 'Kenya',
          startAt,
          endAt,
          timezone: 'Africa/Nairobi',
          showOnExplore: true,
          isFeatured: true,
          hideGuestCount: true,
          ticketTiers: {
            create: [
              {
                name: 'Early Bird',
                priceInCents: 2500,
                currency: 'USD',
                totalCapacity: 50,
                soldQuantity: 12,
                reservedQuantity: 3,
                minPerOrder: 1,
                maxPerOrder: 4,
                status: 'ACTIVE',
              },
              {
                name: 'Founders Table',
                priceInCents: 10000,
                currency: 'USD',
                totalCapacity: 10,
                soldQuantity: 10,
                reservedQuantity: 0,
                minPerOrder: 1,
                maxPerOrder: 2,
                status: 'ACTIVE',
              },
            ],
          },
        },
        include: { ticketTiers: true },
      });

      privateEventId = ev.id;
      privateEventSlug = ev.slug;
      createdEventIds.push(ev.id);

      activeTierId = ev.ticketTiers.find((t) => t.name === 'Early Bird')!.id;
      soldOutTierId = ev.ticketTiers.find((t) => t.name === 'Founders Table')!.id;

      // Seed a completed order & ticket so guestCount would be > 0 if not protected
      await prisma.order.create({
        data: {
          orderNumber: `SEC15-${nanoid(8)}`,
          idempotencyKey: `sec15-idem-${nanoid(12)}`,
          eventId: ev.id,
          userId: attendeeId,
          customerName: 'Alex Buyer',
          customerEmail: 'alex@outside.vip',
          customerPhone: '+15550001111',
          totalInCents: 2800,
          platformFeeInCents: 300,
          organizerNetInCents: 2500,
          currency: 'USD',
          status: 'COMPLETED',
          expiresAt: new Date(Date.now() + 3600000),
          items: {
            create: {
              ticketTierId: activeTierId,
              quantity: 1,
              unitPriceInCents: 2500,
              subtotalInCents: 2500,
            },
          },
          tickets: {
            create: {
              eventId: ev.id,
              ticketTierId: activeTierId,
              ticketToken: `sec15-tok-${nanoid(12)}`,
              attendeeName: 'Alex Buyer',
              attendeeEmail: 'alex@outside.vip',
              status: 'ISSUED',
            },
          },
        },
      });
    });

    it('hides guestCount and strips soldQuantity, reservedQuantity, totalCapacity, and remainingCapacity on anonymous & non-owner public requests', async () => {
      // 1. Anonymous GET /api/events/:slug
      const detailAnon = await request(app).get(`/api/events/${privateEventSlug}`);
      expect(detailAnon.status).toBe(200);
      const evAnon = detailAnon.body.data.event;
      expect(evAnon.hideGuestCount).toBe(true);
      expect(evAnon.guestCount).toBeNull();
      expect(evAnon.isSoldOut).toBe(false);

      const anonActiveTier = evAnon.ticketTiers.find((t: any) => t.id === activeTierId);
      const anonSoldOutTier = evAnon.ticketTiers.find((t: any) => t.id === soldOutTierId);
      expect(anonActiveTier).toBeDefined();
      expect(anonActiveTier.isAvailable).toBe(true);
      expect(anonActiveTier.isSoldOut).toBe(false);
      expect(typeof anonActiveTier.displayPriceInCents).toBe('number');

      expect(anonSoldOutTier).toBeDefined();
      expect(anonSoldOutTier.isAvailable).toBe(false);
      expect(anonSoldOutTier.isSoldOut).toBe(true);

      for (const tier of evAnon.ticketTiers) {
        expect(tier).not.toHaveProperty('soldQuantity');
        expect(tier).not.toHaveProperty('reservedQuantity');
        expect(tier).not.toHaveProperty('totalCapacity');
        expect(tier).not.toHaveProperty('remainingCapacity');
      }

      // 2. Authenticated unrelated attendee on GET /api/events/:slug
      const detailAttendee = await request(app)
        .get(`/api/events/${privateEventSlug}`)
        .set('Authorization', `Bearer ${attendeeToken}`);
      expect(detailAttendee.status).toBe(200);
      expect(detailAttendee.body.data.event.guestCount).toBeNull();
      for (const tier of detailAttendee.body.data.event.ticketTiers) {
        expect(tier).not.toHaveProperty('soldQuantity');
        expect(tier).not.toHaveProperty('reservedQuantity');
        expect(tier).not.toHaveProperty('totalCapacity');
        expect(tier).not.toHaveProperty('remainingCapacity');
      }

      // 3. Discovery list GET /api/events
      const listRes = await request(app).get(
        `/api/events?search=${encodeURIComponent('SEC15 Private Guestlist')}`
      );
      expect(listRes.status).toBe(200);
      const listMatch = listRes.body.data.events.find((e: any) => e.id === privateEventId);
      expect(listMatch).toBeDefined();
      expect(listMatch.isSoldOut).toBe(false);
      expect(typeof listMatch.minPriceInCents).toBe('number');
      for (const tier of listMatch.ticketTiers) {
        expect(tier).not.toHaveProperty('soldQuantity');
        expect(tier).not.toHaveProperty('reservedQuantity');
        expect(tier).not.toHaveProperty('totalCapacity');
        expect(tier).not.toHaveProperty('remainingCapacity');
      }

      // 4. Featured discovery GET /api/events/featured
      const featuredRes = await request(app).get('/api/events/featured');
      expect(featuredRes.status).toBe(200);
      const featuredMatch = featuredRes.body.data.events.find((e: any) => e.id === privateEventId);
      if (featuredMatch) {
        for (const tier of featuredMatch.ticketTiers) {
          expect(tier).not.toHaveProperty('soldQuantity');
          expect(tier).not.toHaveProperty('reservedQuantity');
          expect(tier).not.toHaveProperty('totalCapacity');
          expect(tier).not.toHaveProperty('remainingCapacity');
        }
      }

      // 5. Public metadata endpoint GET /api/events/:slug/metadata
      const metaRes = await request(app).get(`/api/events/${privateEventSlug}/metadata`);
      expect(metaRes.status).toBe(200);
      assertNoKeyDeep(metaRes.body, 'soldQuantity');
      assertNoKeyDeep(metaRes.body, 'guestCount');
      assertNoKeyDeep(metaRes.body, 'totalCapacity');
    });

    it('preserves full capacity and sales visibility for authorized event owner & platform admin', async () => {
      const orgEventRes = await request(app)
        .get(`/api/organizer/events/${privateEventId}`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(orgEventRes.status).toBe(200);
      const orgTier = orgEventRes.body.data.event.ticketTiers.find(
        (t: any) => t.id === activeTierId
      );
      expect(orgTier.totalCapacity).toBe(50);
      expect(orgTier.soldQuantity).toBe(12);
      expect(orgTier.reservedQuantity).toBe(3);

      const ownerPublicRes = await request(app)
        .get(`/api/events/${privateEventSlug}`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(ownerPublicRes.status).toBe(200);
      const ownerTier = ownerPublicRes.body.data.event.ticketTiers.find(
        (t: any) => t.id === activeTierId
      );
      expect(ownerTier.totalCapacity).toBe(50);
      expect(ownerTier.soldQuantity).toBe(12);
      expect(ownerTier.remainingCapacity).toBe(35);

      const adminPublicRes = await request(app)
        .get(`/api/events/${privateEventSlug}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminPublicRes.status).toBe(200);
      const adminTier = adminPublicRes.body.data.event.ticketTiers.find(
        (t: any) => t.id === activeTierId
      );
      expect(adminTier.totalCapacity).toBe(50);
      expect(adminTier.remainingCapacity).toBe(35);
    });

    it('restores public guestCount and tier availability counts when hideGuestCount is false', async () => {
      await prisma.event.update({
        where: { id: privateEventId },
        data: { hideGuestCount: false },
      });

      const detailRes = await request(app).get(`/api/events/${privateEventSlug}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data.event.hideGuestCount).toBe(false);
      expect(detailRes.body.data.event.guestCount).toBe(1);
      const tier = detailRes.body.data.event.ticketTiers.find(
        (t: any) => t.id === activeTierId
      );
      expect(tier.remainingCapacity).toBe(35);
    });
  });
});
