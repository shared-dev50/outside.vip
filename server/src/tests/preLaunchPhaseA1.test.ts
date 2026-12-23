import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EventCategory,
  EventStatus,
  EventTeamRole,
  PromotionLinkStatus,
  PromotionLinkType,
  Role,
  TeamMemberStatus,
  TicketTierStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { hashEventPassword } from '../modules/events/passwordAccess.service.js';

describe('Workstream A Phase A1: PRE_LAUNCH Event Lifecycle, Discover Visibility & Capacity Validation', () => {
  const runId = nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x');
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];

  let ownerUser: any;
  let ownerAuth: string;
  let eventAdminUser: any;
  let eventAdminAuth: string;
  let otherOrgUser: any;

  const futureStart = new Date(Date.now() + 86_400_000 * 14);
  const futureEnd = new Date(Date.now() + 86_400_000 * 14 + 14_400_000);

  async function makeVerifiedUser(prefix: string, role: Role = Role.ORGANIZER) {
    const user = await prisma.user.create({
      data: {
        email: `prelaunch_a1_${prefix}_${runId}_${nanoid(4)}@outside.vip`,
        name: `PreLaunchA1 ${prefix}`,
        passwordHash: 'hashed_pw',
        role,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        ...(role === Role.ORGANIZER
          ? {
              organizer: {
                create: {
                  displayName: `PreLaunch Org ${prefix} ${runId}`,
                  slug: `prelaunch-org-${prefix}-${runId}-${nanoid(4)}`.toLowerCase(),
                },
              },
            }
          : {}),
      },
    });
    createdUserIds.push(user.id);
    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        role: user.role,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        sessionVersion: user.sessionVersion,
      },
      env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    return { user, auth: `Bearer ${token}` };
  }

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
    ({ user: ownerUser, auth: ownerAuth } = await makeVerifiedUser('owner', Role.ORGANIZER));
    ({ user: eventAdminUser, auth: eventAdminAuth } = await makeVerifiedUser('evadmin', Role.ATTENDEE));
    ({ user: otherOrgUser } = await makeVerifiedUser('other', Role.ORGANIZER));
  }, 30000);

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      const ordersForEvents = await prisma.order.findMany({
        where: { eventId: { in: createdEventIds } },
        select: { id: true },
      });
      const allOrderIds = Array.from(
        new Set([...createdOrderIds, ...ordersForEvents.map((o) => o.id)])
      );
      if (allOrderIds.length > 0) {
        await prisma.ticket.deleteMany({ where: { orderId: { in: allOrderIds } } }).catch(() => {});
        await prisma.orderItem.deleteMany({ where: { orderId: { in: allOrderIds } } }).catch(() => {});
        await prisma.order.deleteMany({ where: { id: { in: allOrderIds } } }).catch(() => {});
      }
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.promotionDailyAggregate.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.promotionVisitorDay.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.promotionClick.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.promotionVisitorAttribution.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.promotionLink
        .updateMany({
          where: { eventId: { in: createdEventIds } },
          data: { status: PromotionLinkStatus.ARCHIVED },
        })
        .catch(() => {});
      await prisma.promotionSlugRegistry
        .deleteMany({ where: { promotionLink: { eventId: { in: createdEventIds } } } })
        .catch(() => {});
      await prisma.promotionLink.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } }).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
    }
  }, 30000);

  it('1. DRAFT remains completely private (404 on public detail, metadata, and excluded from Discover)', async () => {
    const createRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', ownerAuth)
      .send({
        title: `Secret Draft ${runId}`,
        description: 'Top secret draft details',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Hidden Warehouse',
        venueAddress: '1 Secret Way',
        city: `DraftCity-${runId}`,
        country: 'United States',
        startAt: futureStart.toISOString(),
        endAt: futureEnd.toISOString(),
        status: 'DRAFT',
        showOnExplore: true,
        ticketTiers: [
          { name: 'GA', priceInCents: 0, totalCapacity: 50, maxPerOrder: 4 },
        ],
      });

    expect(createRes.status).toBe(201);
    const draft = createRes.body.data.event;
    createdEventIds.push(draft.id);
    expect(draft.status).toBe(EventStatus.DRAFT);

    const publicRes = await request(app).get(`/api/events/${draft.slug}`);
    expect(publicRes.status).toBe(404);

    const metaRes = await request(app).get(`/api/events/${draft.slug}/metadata`);
    expect(metaRes.status).toBe(404);

    const discoverRes = await request(app).get('/api/events?limit=100');
    expect(discoverRes.status).toBe(200);
    expect(discoverRes.body.data.events.some((e: any) => e.id === draft.id)).toBe(false);
  });

  it('2. DRAFT -> PRE_LAUNCH works without Stripe onboarding, locks slug, exposes direct link & metadata, blocks checkout/waitlist/manual-sold-out', async () => {
    // Create a paid DRAFT event for an organizer WITHOUT Stripe Connect onboarding
    const createRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', ownerAuth)
      .send({
        title: '   ',
        description: 'Will update title before pre-launch',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Rooftop Deck',
        venueAddress: '500 Skyline Blvd',
        city: `PreLaunchCity-${runId}`,
        country: 'United States',
        startAt: futureStart.toISOString(),
        endAt: futureEnd.toISOString(),
        status: 'DRAFT',
        showOnExplore: false,
        ticketTiers: [
          {
            name: 'Early Bird',
            priceInCents: 3500,
            totalCapacity: 100,
            maxPerOrder: 4,
            waitlistEnabled: true,
          },
          {
            name: 'VIP Table',
            priceInCents: 12000,
            totalCapacity: 20,
            maxPerOrder: 2,
          },
        ],
      });

    // Title validation requires >= 2 chars; verify valid draft creation with real title
    expect(createRes.status).toBe(400);

    const validDraftRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', ownerAuth)
      .send({
        title: `Sunset Showcase ${runId}`,
        description: 'Pre-launch showcase event description',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Rooftop Deck',
        venueAddress: '500 Skyline Blvd',
        city: `PreLaunchCity-${runId}`,
        country: 'United States',
        startAt: futureStart.toISOString(),
        endAt: futureEnd.toISOString(),
        status: 'DRAFT',
        showOnExplore: false,
        ticketTiers: [
          {
            name: 'Early Bird',
            priceInCents: 3500,
            totalCapacity: 100,
            maxPerOrder: 4,
            waitlistEnabled: true,
          },
          {
            name: 'VIP Table',
            priceInCents: 12000,
            totalCapacity: 20,
            maxPerOrder: 2,
          },
        ],
      });

    expect(validDraftRes.status).toBe(201);
    const ev = validDraftRes.body.data.event;
    createdEventIds.push(ev.id);

    // Assign Event Admin to verify non-owner cannot transition to PRE_LAUNCH
    await prisma.eventTeamMember.create({
      data: {
        eventId: ev.id,
        userId: eventAdminUser.id,
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: {
          canEditDetails: true,
          canManageTickets: true,
        },
      },
    });

    const adminPreLaunchRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch`)
      .set('Authorization', eventAdminAuth)
      .send({});
    expect(adminPreLaunchRes.status).toBe(403);

    // Owner transitions DRAFT -> PRE_LAUNCH with explicit showOnExplore=false (direct link only; succeeds without Stripe Connect!)
    const preLaunchRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch`)
      .set('Authorization', ownerAuth)
      .send({ showOnExplore: false });
    expect(preLaunchRes.status).toBe(200);
    expect(preLaunchRes.body.data.event.status).toBe(EventStatus.PRE_LAUNCH);
    const lockedSlug = preLaunchRes.body.data.event.slug;
    expect(lockedSlug).toBeTruthy();

    // Direct public URL works even with showOnExplore=false
    const detailRes = await request(app).get(`/api/events/${lockedSlug}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.event.status).toBe(EventStatus.PRE_LAUNCH);
    expect(detailRes.body.data.event.isPreLaunch).toBe(true);
    expect(detailRes.body.data.event.isSoldOut).toBe(false);
    expect(detailRes.body.data.event.preLaunchNotifiedAt).toBeUndefined();
    expect(detailRes.body.data.event.preLaunchNotifiedByUserId).toBeUndefined();
    expect(detailRes.body.data.event.ticketTiers.length).toBe(2);
    for (const tier of detailRes.body.data.event.ticketTiers) {
      expect(tier.isAvailable).toBe(false);
      expect(tier.isSoldOut).toBe(false);
    }

    // Metadata endpoint works for PRE_LAUNCH
    const metaRes = await request(app).get(`/api/events/${lockedSlug}/metadata`);
    expect(metaRes.status).toBe(200);
    expect(metaRes.body.metadata.title).toContain(`Sunset Showcase ${runId}`);

    // Promo short link works for PRE_LAUNCH
    const promoSlug = `pl-promo-${runId}`;
    await prisma.promotionLink.create({
      data: {
        eventId: ev.id,
        name: 'Pre-launch Promo',
        type: PromotionLinkType.CAMPAIGN,
        status: PromotionLinkStatus.ACTIVE,
        createdById: ownerUser.id,
        slugRegistry: {
          create: {
            slug: promoSlug,
            isPrimary: true,
          },
        },
      },
    });
    const promoRes = await request(app).get(`/r/${promoSlug}`);
    expect(promoRes.status).toBe(302);
    expect(promoRes.headers.location).toContain(`/events/${lockedSlug}`);

    // showOnExplore=false excludes it from Discover & Cities
    const discoverHiddenRes = await request(app).get('/api/events?limit=100');
    expect(discoverHiddenRes.status).toBe(200);
    expect(discoverHiddenRes.body.data.events.some((e: any) => e.id === ev.id)).toBe(false);

    // Enable showOnExplore=true while in PRE_LAUNCH -> appears on Discover & Cities; slug stays locked even if title edits
    const updateRes = await request(app)
      .patch(`/api/organizer/events/${ev.id}`)
      .set('Authorization', ownerAuth)
      .send({
        title: `Sunset Showcase Renamed ${runId}`,
        showOnExplore: true,
      });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.data.event.slug).toBe(lockedSlug);

    const discoverVisibleRes = await request(app).get('/api/events?limit=100');
    expect(discoverVisibleRes.status).toBe(200);
    const listedEv = discoverVisibleRes.body.data.events.find((e: any) => e.id === ev.id);
    expect(listedEv).toBeDefined();
    expect(listedEv.status).toBe(EventStatus.PRE_LAUNCH);
    expect(listedEv.isPreLaunch).toBe(true);
    expect(listedEv.isSoldOut).toBe(false);

    const citiesRes = await request(app).get('/api/events/cities');
    expect(citiesRes.status).toBe(200);
    expect(citiesRes.body.data.cities).toContain(`PreLaunchCity-${runId}`);

    // Checkout during PRE_LAUNCH is rejected
    const tierId = detailRes.body.data.event.ticketTiers[0].id;
    const checkoutRes = await request(app)
      .post('/api/checkout/create-session')
      .send({
        eventId: ev.id,
        items: [{ ticketTierId: tierId, quantity: 1 }],
        customerEmail: 'buyer@outside.vip',
        customerName: 'Early Buyer',
        customerPhone: '+14155552671',
      });
    expect(checkoutRes.status).toBe(400);

    // Sold-out waitlist join during PRE_LAUNCH is rejected (event not PUBLISHED)
    const waitlistJoinRes = await request(app)
      .post(`/api/events/${ev.id}/tiers/${tierId}/waitlist`)
      .send({
        customerName: 'Early Fan',
        customerEmail: 'fan@outside.vip',
        quantity: 1,
      });
    expect(waitlistJoinRes.status).toBe(404);

    // Manual sold-out toggle during PRE_LAUNCH is rejected (409 EVENT_IN_PRE_LAUNCH)
    const soldOutRes = await request(app)
      .patch(`/api/organizer/events/${ev.id}/sold-out`)
      .set('Authorization', ownerAuth)
      .send({ isManuallySoldOut: true });
    expect(soldOutRes.status).toBe(409);
    expect(soldOutRes.body.error?.code).toBe('EVENT_IN_PRE_LAUNCH');

    // Paid PRE_LAUNCH -> PUBLISHED still enforces Stripe Connect readiness
    const blockedPublishRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(blockedPublishRes.status).toBe(400);
    expect(blockedPublishRes.body.error?.code).toBe('STRIPE_ONBOARDING_INCOMPLETE');

    // PRE_LAUNCH -> DRAFT unpublishing hides public page again
    const unpubRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/unpublish`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(unpubRes.status).toBe(200);
    expect(unpubRes.body.data.event.status).toBe(EventStatus.DRAFT);

    const afterUnpubPublic = await request(app).get(`/api/events/${lockedSlug}`);
    expect(afterUnpubPublic.status).toBe(404);
  });

  it('3. Password-protected PRE_LAUNCH redacts private details until password is verified', async () => {
    const pwHash = await hashEventPassword('PreLaunchSecret99!');
    const ev = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `prelaunch-pw-${runId}`,
        title: `Protected PreLaunch ${runId}`,
        description: 'Super secret venue and lineup details',
        category: EventCategory.NIGHTLIFE,
        status: EventStatus.PRE_LAUNCH,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Secret Cellar',
        venueAddress: '99 Underground Ln',
        city: 'New York',
        country: 'United States',
        startAt: futureStart,
        endAt: futureEnd,
        showOnExplore: false,
        isPasswordProtected: true,
        passwordHash: pwHash,
        ticketTiers: {
          create: {
            name: 'Guestlist Pass',
            priceInCents: 0,
            currency: 'USD',
            totalCapacity: 40,
            status: TicketTierStatus.ACTIVE,
          },
        },
      },
    });
    createdEventIds.push(ev.id);

    const lockedRes = await request(app).get(`/api/events/${ev.slug}`);
    expect(lockedRes.status).toBe(200);
    expect(lockedRes.body.data.event.isLocked).toBe(true);
    expect(lockedRes.body.data.event.hasAccess).toBe(false);
    expect(lockedRes.body.data.event.description).toBeNull();
    expect(lockedRes.body.data.event.ticketTiers).toEqual([]);

    const verifyRes = await request(app)
      .post(`/api/events/${ev.slug}/verify-password`)
      .send({ password: 'PreLaunchSecret99!' });
    expect(verifyRes.status).toBe(200);
    const accessToken = verifyRes.body.data.eventAccessToken;
    expect(accessToken).toBeTruthy();

    const unlockedRes = await request(app)
      .get(`/api/events/${ev.slug}`)
      .set('x-event-access-token', accessToken);
    expect(unlockedRes.status).toBe(200);
    expect(unlockedRes.body.data.event.hasAccess).toBe(true);
    expect(unlockedRes.body.data.event.isPreLaunch).toBe(true);
    expect(unlockedRes.body.data.event.description).toBe('Super secret venue and lineup details');
    expect(unlockedRes.body.data.event.ticketTiers.length).toBe(1);
    expect(unlockedRes.body.data.event.ticketTiers[0].isAvailable).toBe(false);
  });

  it('4. PRE_LAUNCH -> PUBLISHED with tierOverrides validates ownership, committed capacity floor, applies capacities/salesDisabled, and enables checkout', async () => {
    // Create a second event belonging to another organizer to test foreign tierId rejection
    const foreignEvent = await prisma.event.create({
      data: {
        organizerId: otherOrgUser.id,
        slug: `foreign-ev-${runId}`,
        title: `Foreign Event ${runId}`,
        description: 'Other org event',
        category: EventCategory.MUSIC,
        status: EventStatus.DRAFT,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Other Venue',
        venueAddress: '2 Other Rd',
        city: 'Chicago',
        country: 'United States',
        startAt: futureStart,
        endAt: futureEnd,
        ticketTiers: {
          create: {
            name: 'Foreign Tier',
            priceInCents: 0,
            currency: 'USD',
            totalCapacity: 50,
            status: TicketTierStatus.ACTIVE,
          },
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(foreignEvent.id);
    const foreignTierId = foreignEvent.ticketTiers[0].id;

    // Create a free PRE_LAUNCH event with 2 tiers (one with 3 already committed tickets)
    const preLaunchEv = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `prelaunch-open-${runId}`,
        title: `Open Sales Event ${runId}`,
        description: 'Ready to open sales',
        category: EventCategory.CULTURE,
        status: EventStatus.PRE_LAUNCH,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Grand Hall',
        venueAddress: '10 Main St',
        city: 'Austin',
        country: 'United States',
        startAt: futureStart,
        endAt: futureEnd,
        showOnExplore: true,
        ticketTiers: {
          create: [
            {
              name: 'Wave 1 Free',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 50,
              soldQuantity: 2,
              reservedQuantity: 1,
              status: TicketTierStatus.ACTIVE,
            },
            {
              name: 'Wave 2 Free',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 100,
              soldQuantity: 0,
              reservedQuantity: 0,
              status: TicketTierStatus.ACTIVE,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(preLaunchEv.id);

    const tier1 = preLaunchEv.ticketTiers.find((t) => t.name === 'Wave 1 Free')!;
    const tier2 = preLaunchEv.ticketTiers.find((t) => t.name === 'Wave 2 Free')!;

    // A) Foreign tierId override MUST be rejected (400 INVALID_TIER_OVERRIDE)
    const foreignRes = await request(app)
      .post(`/api/organizer/events/${preLaunchEv.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({
        tierOverrides: [{ tierId: foreignTierId, totalCapacity: 25 }],
      });
    expect(foreignRes.status).toBe(400);
    expect(foreignRes.body.error?.code).toBe('INVALID_TIER_OVERRIDE');

    // B) Duplicate tierId in tierOverrides MUST be rejected
    const dupRes = await request(app)
      .post(`/api/organizer/events/${preLaunchEv.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({
        tierOverrides: [
          { tierId: tier1.id, totalCapacity: 20 },
          { tierId: tier1.id, totalCapacity: 30 },
        ],
      });
    expect(dupRes.status).toBe(400);
    expect(dupRes.body.error?.code).toBe('DUPLICATE_TIER_OVERRIDE');

    // C) totalCapacity below soldQuantity + reservedQuantity (2 + 1 = 3) MUST be rejected
    const belowFloorRes = await request(app)
      .post(`/api/organizer/events/${preLaunchEv.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({
        tierOverrides: [{ tierId: tier1.id, totalCapacity: 2 }],
      });
    expect(belowFloorRes.status).toBe(400);
    expect(belowFloorRes.body.error?.code).toBe('CAPACITY_BELOW_COMMITTED');

    // D) updateOrganizerEvent also enforces totalCapacity >= soldQuantity + reservedQuantity
    const patchBelowFloorRes = await request(app)
      .patch(`/api/organizer/events/${preLaunchEv.id}`)
      .set('Authorization', ownerAuth)
      .send({
        ticketTiers: [
          { id: tier1.id, name: tier1.name, priceInCents: 0, totalCapacity: 2 },
          { id: tier2.id, name: tier2.name, priceInCents: 0, totalCapacity: 100 },
        ],
      });
    expect(patchBelowFloorRes.status).toBe(400);
    expect(patchBelowFloorRes.body.error?.code).toBe('CAPACITY_BELOW_COMMITTED');

    // E) Valid publish with tierOverrides sets Wave 1 totalCapacity=25 (active) and Wave 2 salesDisabled=true (PAUSED), preserves slug
    const pubRes = await request(app)
      .post(`/api/organizer/events/${preLaunchEv.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({
        tierOverrides: [
          { tierId: tier1.id, totalCapacity: 25, salesDisabled: false },
          { tierId: tier2.id, totalCapacity: 60, salesDisabled: true },
        ],
      });
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.data.event.status).toBe(EventStatus.PUBLISHED);
    expect(pubRes.body.data.event.slug).toBe(preLaunchEv.slug);

    const updatedTiers = await prisma.ticketTier.findMany({
      where: { eventId: preLaunchEv.id },
    });
    const updatedT1 = updatedTiers.find((t) => t.id === tier1.id)!;
    const updatedT2 = updatedTiers.find((t) => t.id === tier2.id)!;
    expect(updatedT1.totalCapacity).toBe(25);
    expect(updatedT1.salesDisabled).toBe(false);
    expect(updatedT1.status).toBe(TicketTierStatus.ACTIVE);
    expect(updatedT2.totalCapacity).toBe(60);
    expect(updatedT2.salesDisabled).toBe(true);
    expect(updatedT2.status).toBe(TicketTierStatus.PAUSED);

    // F) Normal public checkout now works for Wave 1
    const checkoutRes = await request(app)
      .post('/api/checkout/create-session')
      .send({
        eventId: preLaunchEv.id,
        items: [{ ticketTierId: tier1.id, quantity: 1 }],
        customerEmail: `buyer_${runId}@outside.vip`,
        customerName: 'Launch Buyer',
        customerPhone: '+14155552671',
      });
    expect([200, 201]).toContain(checkoutRes.status);
    const createdOrderId = checkoutRes.body.data?.order?.id || checkoutRes.body.data?.orderId;
    if (createdOrderId) createdOrderIds.push(createdOrderId);

    // G) PUBLISHED -> PRE_LAUNCH transition blocked once orders exist (409 EVENT_HAS_ORDERS)
    const backToPreLaunchRes = await request(app)
      .patch(`/api/organizer/events/${preLaunchEv.id}`)
      .set('Authorization', ownerAuth)
      .send({ status: 'PRE_LAUNCH' });
    expect(backToPreLaunchRes.status).toBe(409);
    expect(backToPreLaunchRes.body.error?.code).toBe('EVENT_HAS_ORDERS');
  });

  it('5. Today filter raw SQL includes PRE_LAUNCH with showOnExplore=true and excludes showOnExplore=false', async () => {
    const now = new Date('2026-11-15T15:00:00.000Z');
    const todayStart = new Date('2026-11-15T18:00:00.000Z');
    const todayEnd = new Date('2026-11-15T22:00:00.000Z');

    const visiblePreLaunch = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `today-pl-vis-${runId}`,
        title: `Today PreLaunch Visible ${runId}`,
        description: 'Visible today prelaunch',
        category: EventCategory.MUSIC,
        status: EventStatus.PRE_LAUNCH,
        showOnExplore: true,
        timezone: 'UTC',
        startAt: todayStart,
        endAt: todayEnd,
        venueName: 'Today Venue',
        venueAddress: '1 Today Ave',
        city: 'London',
        country: 'UK',
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
      },
    });
    createdEventIds.push(visiblePreLaunch.id);

    const hiddenPreLaunch = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `today-pl-hid-${runId}`,
        title: `Today PreLaunch Hidden ${runId}`,
        description: 'Hidden today prelaunch',
        category: EventCategory.MUSIC,
        status: EventStatus.PRE_LAUNCH,
        showOnExplore: false,
        timezone: 'UTC',
        startAt: todayStart,
        endAt: todayEnd,
        venueName: 'Today Venue',
        venueAddress: '1 Today Ave',
        city: 'London',
        country: 'UK',
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
      },
    });
    createdEventIds.push(hiddenPreLaunch.id);

    const res = await request(app)
      .get('/api/events?timeFilter=today&sortBy=date_asc')
      .set('x-simulated-now', now.toISOString());

    expect(res.status).toBe(200);
    const ids = res.body.data.events.map((e: any) => e.id);
    expect(ids).toContain(visiblePreLaunch.id);
    expect(ids).not.toContain(hiddenPreLaunch.id);
  });
});
