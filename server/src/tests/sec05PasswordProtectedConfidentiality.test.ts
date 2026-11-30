import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  EventCategory,
  EventStatus,
  EventTeamRole,
  PromotionLinkStatus,
  PromotionLinkType,
  Role,
  TicketTierStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { createSession } from '../lib/session.service.js';
import { hashEventPassword } from '../modules/events/passwordAccess.service.js';

describe('SEC-05: Password-Protected Event Data Confidentiality', () => {
  const runId = nanoid(8).toLowerCase();
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];

  const SECRET_DESC_TOKEN = `classifiedDescPhrase_${runId}`;
  const SECRET_ADDR_TOKEN = `classifiedPenthouseAddress_${runId}`;
  const EVENT_PASSWORD = 'VipVaultPassword2026!';

  let ownerUser: any;
  let ownerCookie: string;
  let eventAdminUser: any;
  let eventAdminCookie: string;
  let hostUser: any;
  let hostCookie: string;
  let outsiderUser: any;
  let outsiderCookie: string;

  let protectedEvent: any;
  let protectedTierId: string;
  let unprotectedEvent: any;
  let unprotectedTierId: string;
  let otherProtectedEvent: any;
  let protectedPromoSlug: string;

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;

    const makeVerifiedUser = async (prefix: string, role: Role = Role.ATTENDEE) => {
      const user = await prisma.user.create({
        data: {
          email: `sec05_${prefix}_${runId}_${nanoid(4)}@outside.vip`,
          name: `SEC05 ${prefix}`,
          passwordHash: 'hashed_pw',
          role,
          emailVerified: true,
          emailVerifiedAt: new Date(),
        },
      });
      createdUserIds.push(user.id);
      const session = await createSession({
        userId: user.id,
        ipAddress: '127.0.0.1',
        userAgent: 'Vitest SEC-05',
      });
      return { user, cookie: `__Host-outside_sid=${session.rawCookieValue}` };
    };

    ({ user: ownerUser, cookie: ownerCookie } = await makeVerifiedUser('owner', Role.ORGANIZER));
    ({ user: eventAdminUser, cookie: eventAdminCookie } = await makeVerifiedUser('admin', Role.ATTENDEE));
    ({ user: hostUser, cookie: hostCookie } = await makeVerifiedUser('host', Role.ATTENDEE));
    ({ user: outsiderUser, cookie: outsiderCookie } = await makeVerifiedUser('outsider', Role.ATTENDEE));

    const futureStart = new Date(Date.now() + 86_400_000 * 12);
    const futureEnd = new Date(Date.now() + 86_400_000 * 12 + 14_400_000);
    const pwdHash = await hashEventPassword(EVENT_PASSWORD);

    protectedEvent = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `sec05-protected-${runId}`,
        title: `SEC05 Locked Gala ${runId}`,
        tagline: `Teaser tagline ${runId}`,
        description: `Confidential details ${SECRET_DESC_TOKEN}`,
        category: EventCategory.NIGHTLIFE,
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7',
        venueName: 'Skyline Lounge',
        venueAddress: `${SECRET_ADDR_TOKEN} Floor 42`,
        city: 'Nairobi',
        country: 'Kenya',
        startAt: futureStart,
        endAt: futureEnd,
        showOnExplore: true,
        isFeatured: true,
        isPasswordProtected: true,
        passwordHash: pwdHash,
        youtubeVideoId: 'dQw4w9WgXcQ',
        youtubeVideoUrl: 'https://youtu.be/dQw4w9WgXcQ',
        galleryImages: {
          create: {
            imageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
            displayOrder: 0,
          },
        },
        features: {
          create: {
            name: `Secret Headliner ${runId}`,
            type: 'PERFORMER',
            description: 'Classified guest',
            displayOrder: 0,
          },
        },
        ticketTiers: {
          create: {
            name: `Black Card Table ${runId}`,
            priceInCents: 25000,
            currency: 'USD',
            totalCapacity: 10,
            soldQuantity: 10,
            status: TicketTierStatus.ACTIVE,
            waitlistEnabled: true,
          },
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(protectedEvent.id);
    protectedTierId = protectedEvent.ticketTiers[0].id;

    unprotectedEvent = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `sec05-open-${runId}`,
        title: `SEC05 Public Show ${runId}`,
        tagline: `Open tagline ${runId}`,
        description: `Open public show ${runId}`,
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Open Arena',
        venueAddress: `100 Public Ave ${runId}`,
        city: 'Nairobi',
        country: 'Kenya',
        startAt: futureStart,
        endAt: futureEnd,
        showOnExplore: true,
        isFeatured: true,
        isPasswordProtected: false,
        ticketTiers: {
          create: {
            name: `Public GA ${runId}`,
            priceInCents: 4000,
            currency: 'USD',
            totalCapacity: 100,
            soldQuantity: 10,
            status: TicketTierStatus.ACTIVE,
          },
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(unprotectedEvent.id);
    unprotectedTierId = unprotectedEvent.ticketTiers[0].id;

    otherProtectedEvent = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `sec05-other-${runId}`,
        title: `SEC05 Other Protected ${runId}`,
        description: 'Another protected event',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Other Lounge',
        venueAddress: '99 Other St',
        city: 'Nairobi',
        country: 'Kenya',
        startAt: futureStart,
        endAt: futureEnd,
        showOnExplore: false,
        isPasswordProtected: true,
        passwordHash: await hashEventPassword('OtherPass2026!'),
      },
    });
    createdEventIds.push(otherProtectedEvent.id);

    await prisma.eventTeamMember.create({
      data: {
        eventId: protectedEvent.id,
        userId: eventAdminUser.id,
        role: EventTeamRole.ADMIN,
        permissions: { canEditDetails: true },
      },
    });
    await prisma.eventTeamMember.create({
      data: {
        eventId: protectedEvent.id,
        userId: hostUser.id,
        role: EventTeamRole.HOST,
      },
    });

    protectedPromoSlug = `sec05p-${runId}`;
    await prisma.promotionLink.create({
      data: {
        event: { connect: { id: protectedEvent.id } },
        type: PromotionLinkType.CAMPAIGN,
        status: PromotionLinkStatus.ACTIVE,
        name: 'Protected Event Promo',
        createdBy: { connect: { id: ownerUser.id } },
        slugRegistry: {
          create: {
            slug: protectedPromoSlug,
            isPrimary: true,
          },
        },
      },
    });
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      await prisma.promotionDailyAggregate.deleteMany({
        where: { eventId: { in: createdEventIds } },
      });
      await prisma.promotionVisitorDay.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.promotionClick.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.promotionVisitorAttribution.deleteMany({
        where: { eventId: { in: createdEventIds } },
      });
      await prisma.promotionLink.updateMany({
        where: { eventId: { in: createdEventIds } },
        data: { status: PromotionLinkStatus.ARCHIVED },
      });
      await prisma.promotionSlugRegistry.deleteMany({
        where: { promotionLink: { eventId: { in: createdEventIds } } },
      });
      await prisma.promotionLink.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketWaitlistOffer.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketWaitlistEntry.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventGalleryImage.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventFeature.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('1 & 6. public listings redact protected event details, tiers, pricing, and search oracles while preserving discoverability and unprotected events', async () => {
    const res = await request(app).get(`/api/events?search=${runId}`);
    expect(res.status).toBe(200);

    const listedProtected = res.body.data.events.find((e: any) => e.id === protectedEvent.id);
    expect(listedProtected).toBeDefined();
    expect(listedProtected.isPasswordProtected).toBe(true);
    expect(listedProtected.isLocked).toBe(true);
    expect(listedProtected.hasAccess).toBe(false);
    expect(listedProtected.description).toBeNull();
    expect(listedProtected.venueAddress).toBeNull();
    expect(listedProtected.youtubeVideoId).toBeNull();
    expect(listedProtected.youtubeVideoUrl).toBeNull();
    expect(listedProtected.ticketTiers).toEqual([]);
    expect(listedProtected.minPriceInCents).toBeNull();
    expect(listedProtected.currency).toBeNull();
    expect(listedProtected.isSoldOut).toBeNull();
    expect(listedProtected.tierCount).toBe(0);
    expect(listedProtected).not.toHaveProperty('passwordHash');

    const serialized = JSON.stringify(listedProtected);
    expect(serialized).not.toContain(SECRET_DESC_TOKEN);
    expect(serialized).not.toContain(SECRET_ADDR_TOKEN);
    expect(serialized).not.toContain(`Black Card Table ${runId}`);

    // Searching secret text inside protected description/venueAddress must NOT match
    const descSearchRes = await request(app).get(`/api/events?search=${SECRET_DESC_TOKEN}`);
    expect(descSearchRes.status).toBe(200);
    expect(descSearchRes.body.data.events.some((e: any) => e.id === protectedEvent.id)).toBe(false);

    const addrSearchRes = await request(app).get(`/api/events?search=${SECRET_ADDR_TOKEN}`);
    expect(addrSearchRes.status).toBe(200);
    expect(addrSearchRes.body.data.events.some((e: any) => e.id === protectedEvent.id)).toBe(false);

    // Unprotected event in same response preserves full public listing fields
    const listedOpen = res.body.data.events.find((e: any) => e.id === unprotectedEvent.id);
    expect(listedOpen).toBeDefined();
    expect(listedOpen.isPasswordProtected).toBe(false);
    expect(listedOpen.description).toBe(`Open public show ${runId}`);
    expect(listedOpen.venueAddress).toBe(`100 Public Ave ${runId}`);
    expect(listedOpen.ticketTiers).toHaveLength(1);
    expect(listedOpen.ticketTiers[0].name).toBe(`Public GA ${runId}`);
    expect(listedOpen.minPriceInCents).toBeGreaterThan(0);
    expect(listedOpen.isSoldOut).toBe(false);
  });

  it('2. featured-event responses redact password-protected details, tiers, and pricing', async () => {
    const res = await request(app).get('/api/events/featured');
    expect(res.status).toBe(200);

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(SECRET_DESC_TOKEN);
    expect(serialized).not.toContain(SECRET_ADDR_TOKEN);
    expect(serialized).not.toContain(`Black Card Table ${runId}`);

    const featuredProtected = res.body.data.events.find((e: any) => e.id === protectedEvent.id);
    if (featuredProtected) {
      expect(featuredProtected.isPasswordProtected).toBe(true);
      expect(featuredProtected.isLocked).toBe(true);
      expect(featuredProtected.hasAccess).toBe(false);
      expect(featuredProtected.description).toBeNull();
      expect(featuredProtected.venueAddress).toBeNull();
      expect(featuredProtected.ticketTiers).toEqual([]);
      expect(featuredProtected.minPriceInCents).toBeNull();
      expect(featuredProtected.isSoldOut).toBeNull();
    }
  });

  it('3, 4 & 5. public detail and waitlist reject missing/forged/cross-event/missing-pwdSig/rotated tokens while valid password unlocks access', async () => {
    // Missing token -> locked teaser
    const lockedRes = await request(app).get(`/api/events/${protectedEvent.slug}`);
    expect(lockedRes.status).toBe(200);
    expect(lockedRes.body.data.event.isLocked).toBe(true);
    expect(lockedRes.body.data.event.hasAccess).toBe(false);
    expect(lockedRes.body.data.event.ticketTiers).toEqual([]);
    expect(lockedRes.body.data.event.description).toBeNull();
    expect(lockedRes.body.data.event.venueAddress).toBeNull();
    expect(lockedRes.body.data.event.minPriceInCents).toBeUndefined();
    expect(JSON.stringify(lockedRes.body)).not.toContain(`Black Card Table ${runId}`);

    // Arbitrary string / forged secret token -> still locked
    const forgedRes = await request(app)
      .get(`/api/events/${protectedEvent.slug}`)
      .set('x-event-access-token', 'arbitrary.forged.token');
    expect(forgedRes.status).toBe(200);
    expect(forgedRes.body.data.event.isLocked).toBe(true);
    expect(forgedRes.body.data.event.ticketTiers).toEqual([]);

    // JWT missing pwdSig claim -> rejected even if signed with JWT_SECRET
    const missingPwdSigToken = jwt.sign(
      { eventId: protectedEvent.id, scope: 'event_access' },
      env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    const missingSigRes = await request(app)
      .get(`/api/events/${protectedEvent.slug}`)
      .set('x-event-access-token', missingPwdSigToken);
    expect(missingSigRes.status).toBe(200);
    expect(missingSigRes.body.data.event.isLocked).toBe(true);
    expect(missingSigRes.body.data.event.ticketTiers).toEqual([]);

    // Waitlist join with missingPwdSigToken also rejected (403)
    const missingSigWaitlist = await request(app)
      .post(`/api/events/${protectedEvent.slug}/waitlist`)
      .set('x-event-access-token', missingPwdSigToken)
      .send({
        ticketTierId: protectedTierId,
        customerName: 'Bypass Probe',
        customerEmail: `probe_${runId}@outside.vip`,
        quantity: 1,
      });
    expect(missingSigWaitlist.status).toBe(403);

    // Cross-event token (verified on otherProtectedEvent) -> rejected on protectedEvent
    const otherVerify = await request(app)
      .post(`/api/events/${otherProtectedEvent.slug}/verify-password`)
      .send({ password: 'OtherPass2026!' });
    expect(otherVerify.status).toBe(200);
    const crossEventRes = await request(app)
      .get(`/api/events/${protectedEvent.slug}`)
      .set('x-event-access-token', otherVerify.body.data.eventAccessToken);
    expect(crossEventRes.status).toBe(200);
    expect(crossEventRes.body.data.event.isLocked).toBe(true);

    // Valid password verification -> unlocks detail & waitlist access
    const verifyRes = await request(app)
      .post(`/api/events/${protectedEvent.slug}/verify-password`)
      .send({ password: EVENT_PASSWORD });
    expect(verifyRes.status).toBe(200);
    const validToken = verifyRes.body.data.eventAccessToken;
    expect(validToken).toBeDefined();

    const unlockedRes = await request(app)
      .get(`/api/events/${protectedEvent.slug}`)
      .set('x-event-access-token', validToken);
    expect(unlockedRes.status).toBe(200);
    expect(unlockedRes.body.data.event.isLocked).toBe(false);
    expect(unlockedRes.body.data.event.hasAccess).toBe(true);
    expect(unlockedRes.body.data.event.description).toContain(SECRET_DESC_TOKEN);
    expect(unlockedRes.body.data.event.venueAddress).toContain(SECRET_ADDR_TOKEN);
    expect(unlockedRes.body.data.event.ticketTiers).toHaveLength(1);
    expect(unlockedRes.body.data.event.ticketTiers[0].name).toBe(`Black Card Table ${runId}`);

    const unlockedWaitlistRes = await request(app)
      .post(`/api/events/${protectedEvent.slug}/waitlist`)
      .set('x-event-access-token', validToken)
      .send({
        ticketTierId: protectedTierId,
        customerName: 'Verified Guest',
        customerEmail: `verified_${runId}@outside.vip`,
        quantity: 1,
      });
    expect(unlockedWaitlistRes.status).toBe(201);

    // Unprotected event public detail remains accessible without token
    const openDetailRes = await request(app).get(`/api/events/${unprotectedEvent.slug}`);
    expect(openDetailRes.status).toBe(200);
    expect(openDetailRes.body.data.event.isLocked).toBe(false);
    expect(openDetailRes.body.data.event.ticketTiers[0].id).toBe(unprotectedTierId);
  });

  it('7. alternate public endpoints and metadata/crawler responses do not leak protected information', async () => {
    const metaRes = await request(app).get(`/api/events/${protectedEvent.slug}/metadata`);
    expect(metaRes.status).toBe(200);
    expect(metaRes.body.metadata.title).toBe('Private Event | Outside.vip');
    expect(JSON.stringify(metaRes.body)).not.toContain(protectedEvent.title);
    expect(JSON.stringify(metaRes.body)).not.toContain(SECRET_DESC_TOKEN);
    expect(JSON.stringify(metaRes.body)).not.toContain(SECRET_ADDR_TOKEN);

    const crawlerRes = await request(app).get(`/events/${protectedEvent.slug}`);
    expect(crawlerRes.status).toBe(200);
    expect(crawlerRes.text).toContain('Private Event | Outside.vip');
    expect(crawlerRes.text).not.toContain(protectedEvent.title);
    expect(crawlerRes.text).not.toContain(SECRET_DESC_TOKEN);
    expect(crawlerRes.text).not.toContain(SECRET_ADDR_TOKEN);

    // Promo short-link bot crawler response must also return private metadata only
    const botPromoRes = await request(app)
      .get(`/r/${protectedPromoSlug}`)
      .set('User-Agent', 'WhatsApp/2.23.20');
    expect(botPromoRes.status).toBe(302);
    expect(botPromoRes.text).toContain('Private Event | Outside.vip');
    expect(botPromoRes.text).not.toContain(protectedEvent.title);
    expect(botPromoRes.text).not.toContain(SECRET_DESC_TOKEN);
  });

  it('8. organizer and authorized Event Admin retain authenticated management access without leaking passwordHash', async () => {
    const ownerRes = await request(app)
      .get(`/api/organizer/events/${protectedEvent.id}`)
      .set('Cookie', ownerCookie);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.data.event.description).toContain(SECRET_DESC_TOKEN);
    expect(ownerRes.body.data.event.ticketTiers).toHaveLength(1);
    expect(ownerRes.body.data.event).not.toHaveProperty('passwordHash');

    const adminRes = await request(app)
      .get(`/api/organizer/events/${protectedEvent.id}`)
      .set('Cookie', eventAdminCookie);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data.event.description).toContain(SECRET_DESC_TOKEN);
    expect(adminRes.body.data.event).not.toHaveProperty('passwordHash');

    const hostRes = await request(app)
      .get(`/api/organizer/events/${protectedEvent.id}`)
      .set('Cookie', hostCookie);
    expect(hostRes.status).toBe(403);

    const outsiderRes = await request(app)
      .get(`/api/organizer/events/${protectedEvent.id}`)
      .set('Cookie', outsiderCookie);
    expect(outsiderRes.status).toBe(403);
  });
});
