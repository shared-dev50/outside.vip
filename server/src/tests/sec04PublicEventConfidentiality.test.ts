import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { nanoid } from 'nanoid';
import {
  EventCategory,
  EventStatus,
  EventTeamRole,
  PromotionLinkStatus,
  PromotionLinkType,
  Role,
  TicketTierStatus,
  WaitlistEntryStatus,
  WaitlistOfferStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { createSession } from '../lib/session.service.js';
import { hashEventPassword } from '../modules/events/passwordAccess.service.js';
import { hashOfferToken } from '../modules/waitlist/waitlist.service.js';

describe('SEC-04: Public Event Route Confidentiality & Waitlist Privacy', () => {
  const runId = nanoid(8).toLowerCase();
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];

  let ownerUser: any;
  let ownerCookie: string;
  let eventAdminUser: any;
  let eventAdminCookie: string;
  let hostUser: any;
  let hostCookie: string;
  let outsiderUser: any;
  let outsiderCookie: string;

  let publishedEvent: any;
  let publishedTierId: string;
  let draftEvent: any;
  let draftTierId: string;
  let archivedEvent: any;
  let archivedTierId: string;
  let draftPromoSlug: string;
  let archivedPromoSlug: string;
  let publishedPromoSlug: string;
  let draftOfferToken: string;
  let archivedOfferToken: string;

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;

    const makeVerifiedUser = async (prefix: string, role: Role = Role.ATTENDEE) => {
      const user = await prisma.user.create({
        data: {
          email: `sec04_${prefix}_${runId}_${nanoid(4)}@outside.vip`,
          name: `SEC04 ${prefix}`,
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
        userAgent: 'Vitest SEC-04',
      });
      return { user, cookie: `__Host-outside_sid=${session.rawCookieValue}` };
    };

    ({ user: ownerUser, cookie: ownerCookie } = await makeVerifiedUser('owner', Role.ORGANIZER));
    ({ user: eventAdminUser, cookie: eventAdminCookie } = await makeVerifiedUser('admin', Role.ATTENDEE));
    ({ user: hostUser, cookie: hostCookie } = await makeVerifiedUser('host', Role.ATTENDEE));
    ({ user: outsiderUser, cookie: outsiderCookie } = await makeVerifiedUser('outsider', Role.ATTENDEE));

    const futureStart = new Date(Date.now() + 86_400_000 * 10);
    const futureEnd = new Date(Date.now() + 86_400_000 * 10 + 14_400_000);
    const draftPasswordHash = await hashEventPassword('DraftSecret2026!');

    const createTestEvent = async (opts: {
      slugPrefix: string;
      status: EventStatus;
      title: string;
      isPasswordProtected?: boolean;
      passwordHash?: string | null;
    }) => {
      const ev = await prisma.event.create({
        data: {
          organizerId: ownerUser.id,
          slug: `sec04-${opts.slugPrefix}-${runId}`,
          title: opts.title,
          tagline: `Tagline ${opts.slugPrefix}`,
          description: `Confidential description for ${opts.title}`,
          category: EventCategory.MUSIC,
          status: opts.status,
          coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
          venueName: `Venue ${opts.slugPrefix}`,
          venueAddress: `Secret Street ${opts.slugPrefix}`,
          city: 'Nairobi',
          country: 'Kenya',
          startAt: futureStart,
          endAt: futureEnd,
          showOnExplore: true,
          isFeatured: true,
          isPasswordProtected: Boolean(opts.isPasswordProtected),
          passwordHash: opts.passwordHash ?? null,
          ticketTiers: {
            create: {
              name: 'VIP Pass',
              priceInCents: 2500,
              currency: 'USD',
              totalCapacity: 5,
              soldQuantity: 5,
              status: TicketTierStatus.ACTIVE,
              waitlistEnabled: true,
            },
          },
        },
        include: { ticketTiers: true },
      });
      createdEventIds.push(ev.id);
      return ev;
    };

    publishedEvent = await createTestEvent({
      slugPrefix: 'pub',
      status: EventStatus.PUBLISHED,
      title: `SEC04 Published ${runId}`,
    });
    publishedTierId = publishedEvent.ticketTiers[0].id;

    draftEvent = await createTestEvent({
      slugPrefix: 'draft',
      status: EventStatus.DRAFT,
      title: `SEC04 Secret Draft ${runId}`,
      isPasswordProtected: true,
      passwordHash: draftPasswordHash,
    });
    draftTierId = draftEvent.ticketTiers[0].id;

    archivedEvent = await createTestEvent({
      slugPrefix: 'archived',
      status: EventStatus.ARCHIVED,
      title: `SEC04 Archived ${runId}`,
    });
    archivedTierId = archivedEvent.ticketTiers[0].id;

    // Delegate Event Admin (canEditDetails) and Event Host on draftEvent
    await prisma.eventTeamMember.create({
      data: {
        eventId: draftEvent.id,
        userId: eventAdminUser.id,
        role: EventTeamRole.ADMIN,
        permissions: { canEditDetails: true },
      },
    });
    await prisma.eventTeamMember.create({
      data: {
        eventId: draftEvent.id,
        userId: hostUser.id,
        role: EventTeamRole.HOST,
      },
    });

    // Seed private waitlist entries & offers on published, draft, and archived events
    draftOfferToken = `wlot_sec04_draft_${nanoid(16)}`;
    archivedOfferToken = `wlot_sec04_arch_${nanoid(16)}`;

    const pubEntry = await prisma.ticketWaitlistEntry.create({
      data: {
        eventId: publishedEvent.id,
        ticketTierId: publishedTierId,
        customerName: 'Private Published Waiter',
        customerEmail: `pub_waiter_${runId}@outside.vip`,
        customerPhone: '+15550001111',
        quantity: 1,
        status: WaitlistEntryStatus.WAITING,
      },
    });
    expect(pubEntry.id).toBeTruthy();

    const draftEntry = await prisma.ticketWaitlistEntry.create({
      data: {
        eventId: draftEvent.id,
        ticketTierId: draftTierId,
        customerName: 'Private Draft Waiter',
        customerEmail: `draft_waiter_${runId}@outside.vip`,
        customerPhone: '+15550002222',
        quantity: 1,
        status: WaitlistEntryStatus.OFFERED,
      },
    });
    await prisma.ticketWaitlistOffer.create({
      data: {
        entryId: draftEntry.id,
        eventId: draftEvent.id,
        ticketTierId: draftTierId,
        quantity: 1,
        tokenHash: hashOfferToken(draftOfferToken),
        status: WaitlistOfferStatus.PENDING,
        expiresAt: new Date(Date.now() + 1_800_000),
      },
    });

    const archEntry = await prisma.ticketWaitlistEntry.create({
      data: {
        eventId: archivedEvent.id,
        ticketTierId: archivedTierId,
        customerName: 'Private Archived Waiter',
        customerEmail: `arch_waiter_${runId}@outside.vip`,
        customerPhone: '+15550003333',
        quantity: 1,
        status: WaitlistEntryStatus.OFFERED,
      },
    });
    await prisma.ticketWaitlistOffer.create({
      data: {
        entryId: archEntry.id,
        eventId: archivedEvent.id,
        ticketTierId: archivedTierId,
        quantity: 1,
        tokenHash: hashOfferToken(archivedOfferToken),
        status: WaitlistOfferStatus.PENDING,
        expiresAt: new Date(Date.now() + 1_800_000),
      },
    });

    // Seed promo links for published, draft, and archived events
    const seedPromo = async (eventId: string, prefix: string) => {
      const slug = `sec04p-${prefix}-${runId}`;
      const link = await prisma.promotionLink.create({
        data: {
          event: { connect: { id: eventId } },
          type: PromotionLinkType.CAMPAIGN,
          status: PromotionLinkStatus.ACTIVE,
          name: `Promo ${prefix}`,
          createdBy: { connect: { id: ownerUser.id } },
          slugRegistry: {
            create: {
              slug,
              isPrimary: true,
            },
          },
        },
      });
      expect(link.id).toBeTruthy();
      return slug;
    };

    publishedPromoSlug = await seedPromo(publishedEvent.id, 'pub');
    draftPromoSlug = await seedPromo(draftEvent.id, 'draft');
    archivedPromoSlug = await seedPromo(archivedEvent.id, 'arch');
  });

  afterAll(async () => {
    vi.restoreAllMocks();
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
      await prisma.ticketWaitlistOffer.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketWaitlistEntry.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('1. public retrieval of a PUBLISHED event succeeds without leaking private waitlist records', async () => {
    const res = await request(app).get(`/api/events/${publishedEvent.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.event.id).toBe(publishedEvent.id);
    expect(res.body.data.event.title).toBe(publishedEvent.title);

    // Must not expose private waitlist membership, emails, phones, tokens, or internal IDs
    const bodyText = JSON.stringify(res.body);
    expect(bodyText).not.toContain(`pub_waiter_${runId}@outside.vip`);
    expect(bodyText).not.toContain('Private Published Waiter');
    expect(bodyText).not.toContain('+15550001111');
    expect(res.body.data.event).not.toHaveProperty('waitlistEntries');
    expect(res.body.data.event).not.toHaveProperty('waitlistOffers');
    expect(res.body.data.event).not.toHaveProperty('passwordHash');
    expect(res.body.data.event).not.toHaveProperty('payoutDetailsId');
    expect(res.body.data.event).not.toHaveProperty('cancelledByUserId');
  });

  it('2 & 3. public retrieval of DRAFT and ARCHIVED events returns consistent 404 across slug and ID routes', async () => {
    const missingRes = await request(app).get(`/api/events/nonexistent-sec04-${runId}`);
    expect(missingRes.status).toBe(404);

    for (const inaccessible of [draftEvent, archivedEvent]) {
      for (const lookup of [inaccessible.slug, inaccessible.id]) {
        const detailRes = await request(app).get(`/api/events/${lookup}`);
        expect(detailRes.status).toBe(404);
        expect(detailRes.body.success).toBe(false);
        expect(JSON.stringify(detailRes.body)).not.toContain(inaccessible.title);
        expect(JSON.stringify(detailRes.body)).not.toContain(inaccessible.venueAddress);

        const metaRes = await request(app).get(`/api/events/${lookup}/metadata`);
        expect(metaRes.status).toBe(404);

        const crawlerRes = await request(app).get(`/events/${lookup}`);
        expect(crawlerRes.status).toBe(404);
        expect(crawlerRes.text).not.toContain(inaccessible.title);
      }

      // Even authenticated owner/outsider cannot access DRAFT/ARCHIVED via the public slug endpoint
      const ownerPublicRes = await request(app)
        .get(`/api/events/${inaccessible.slug}`)
        .set('Cookie', ownerCookie);
      expect(ownerPublicRes.status).toBe(404);

      // Verify password probe must NOT confirm slug existence or password protection on DRAFT/ARCHIVED
      const pwdRes = await request(app)
        .post(`/api/events/${inaccessible.slug}/verify-password`)
        .send({ password: 'DraftSecret2026!' });
      expect(pwdRes.status).toBe(404);
      expect(pwdRes.body.data?.eventAccessToken).toBeUndefined();
    }

    // Discovery/list/featured endpoints never expose DRAFT or ARCHIVED events
    const listRes = await request(app).get(`/api/events?search=${runId}`);
    expect(listRes.status).toBe(200);
    const listedIds = listRes.body.data.events.map((e: any) => e.id);
    expect(listedIds).toContain(publishedEvent.id);
    expect(listedIds).not.toContain(draftEvent.id);
    expect(listedIds).not.toContain(archivedEvent.id);

    const featuredRes = await request(app).get('/api/events/featured');
    expect(featuredRes.status).toBe(200);
    const featuredIds = featuredRes.body.data.events.map((e: any) => e.id);
    expect(featuredIds).not.toContain(draftEvent.id);
    expect(featuredIds).not.toContain(archivedEvent.id);
  });

  it('4 & 5. authenticated authorized organizers and Event Admins retain management/preview access while unauthorized users are blocked', async () => {
    // Owner preview/management access to DRAFT & ARCHIVED via /api/organizer/events/:id
    for (const ev of [draftEvent, archivedEvent]) {
      const ownerRes = await request(app)
        .get(`/api/organizer/events/${ev.id}`)
        .set('Cookie', ownerCookie);
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.body.data.event.id).toBe(ev.id);
      expect(ownerRes.body.data.event.title).toBe(ev.title);
      expect(ownerRes.body.data.event).not.toHaveProperty('passwordHash');
    }

    // Authorized Event Admin retains preview access to DRAFT event
    const adminRes = await request(app)
      .get(`/api/organizer/events/${draftEvent.id}`)
      .set('Cookie', eventAdminCookie);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data.event.id).toBe(draftEvent.id);

    // Event Host and unrelated authenticated user remain denied
    const hostRes = await request(app)
      .get(`/api/organizer/events/${draftEvent.id}`)
      .set('Cookie', hostCookie);
    expect(hostRes.status).toBe(403);

    const outsiderRes = await request(app)
      .get(`/api/organizer/events/${draftEvent.id}`)
      .set('Cookie', outsiderCookie);
    expect(outsiderRes.status).toBe(403);

    const unauthRes = await request(app).get(`/api/organizer/events/${draftEvent.id}`);
    expect(unauthRes.status).toBe(401);
  });

  it('6. unauthenticated users cannot access private waitlist information or join/lookup waitlists for DRAFT/ARCHIVED events', async () => {
    // Unauthenticated organizer waitlist access is rejected with 401
    const unauthWaitlist = await request(app).get(`/api/organizer/events/${publishedEvent.id}/waitlist`);
    expect(unauthWaitlist.status).toBe(401);

    // Non-owner cannot inspect waitlist entries
    const outsiderWaitlist = await request(app)
      .get(`/api/organizer/events/${publishedEvent.id}/waitlist`)
      .set('Cookie', outsiderCookie);
    expect(outsiderWaitlist.status).toBe(403);

    // Owner still retains authenticated waitlist access
    const ownerWaitlist = await request(app)
      .get(`/api/organizer/events/${publishedEvent.id}/waitlist`)
      .set('Cookie', ownerCookie);
    expect(ownerWaitlist.status).toBe(200);
    expect(ownerWaitlist.body.data.entries).toHaveLength(1);

    // Unauthenticated / public waitlist registration on DRAFT or ARCHIVED events is rejected with 404 (before password check!)
    for (const [ev, tierId] of [
      [draftEvent, draftTierId],
      [archivedEvent, archivedTierId],
    ] as const) {
      const joinRes = await request(app)
        .post(`/api/events/${ev.slug}/waitlist`)
        .send({
          ticketTierId: tierId,
          customerName: 'Probe User',
          customerEmail: `probe_${runId}@outside.vip`,
          quantity: 1,
        });
      expect(joinRes.status).toBe(404);
      expect(JSON.stringify(joinRes.body)).not.toContain('password protected');
    }

    // Public waitlist offer token lookup must NOT expose DRAFT or ARCHIVED event metadata
    const draftOfferRes = await request(app).get(`/api/waitlist/offers/${draftOfferToken}`);
    expect(draftOfferRes.status).toBe(404);
    expect(JSON.stringify(draftOfferRes.body)).not.toContain(draftEvent.title);
    expect(JSON.stringify(draftOfferRes.body)).not.toContain(draftEvent.slug);

    const archOfferRes = await request(app).get(`/api/waitlist/offers/${archivedOfferToken}`);
    expect(archOfferRes.status).toBe(404);
    expect(JSON.stringify(archOfferRes.body)).not.toContain(archivedEvent.title);
    expect(JSON.stringify(archOfferRes.body)).not.toContain(archivedEvent.slug);
  });

  it('7. alternate public lookup routes (/r/:slug, /api/r/:slug, /events/:slug, /api/events/:slug/metadata) enforce identical visibility rules', async () => {
    // Published promo short-link still redirects normally
    const pubPromoRes = await request(app).get(`/r/${publishedPromoSlug}`);
    expect(pubPromoRes.status).toBe(302);
    expect(pubPromoRes.headers.location).toContain(`/events/${publishedEvent.slug}`);

    // DRAFT and ARCHIVED promo short-links must return 404 without Location header or click recording
    for (const [slug, ev] of [
      [draftPromoSlug, draftEvent],
      [archivedPromoSlug, archivedEvent],
    ] as const) {
      const rRes = await request(app).get(`/r/${slug}`);
      expect(rRes.status).toBe(404);
      expect(rRes.headers.location).toBeUndefined();
      expect(JSON.stringify(rRes.body)).not.toContain(ev.slug);

      const apiRRes = await request(app).get(`/api/r/${slug}`);
      expect(apiRRes.status).toBe(404);
      expect(apiRRes.headers.location).toBeUndefined();
      expect(JSON.stringify(apiRRes.body)).not.toContain(ev.slug);

      const clickCount = await prisma.promotionClick.count({ where: { eventId: ev.id } });
      expect(clickCount).toBe(0);
    }
  });
});
