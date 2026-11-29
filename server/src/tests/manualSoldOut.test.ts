import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EventCategory,
  EventStatus,
  TeamMemberStatus,
  EventTeamRole,
  OrderStatus,
  PaymentProvider,
  Role,
  TicketStatus,
  TicketTierStatus,
  WaitlistEntryStatus,
  WaitlistOfferStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { computeEffectiveSoldOut } from '../utils/eventSoldOut.js';
import { createCheckoutSession } from '../modules/checkout/checkout.service.js';
import {
  generateOfferToken,
  hashOfferToken,
  lookupWaitlistOffer,
  processWaitlistForTier,
} from '../modules/waitlist/waitlist.service.js';

describe('Organizer-Controlled Manual Sold Out (Backend)', () => {
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];

  let ownerUser: any;
  let adminWithTicketPermUser: any;
  let adminViewOnlyUser: any;
  let hostUser: any;
  let otherOrgUser: any;
  let attendeeUser: any;

  let ownerToken: string;
  let adminWithTicketPermToken: string;
  let adminViewOnlyToken: string;
  let hostToken: string;
  let otherOrgToken: string;
  let attendeeToken: string;

  let mainEvent: any;
  let freeTier: any;
  let paidTier: any;
  let preConfirmedOrder: any;
  let preConfirmedTicket: any;

  let exhaustedEvent: any;
  let exhaustedTier: any;

  async function createUserWithToken(params: {
    tag: string;
    role: Role;
    withOrganizerProfile?: boolean;
  }) {
    const suffix = `${params.tag}_${nanoid(6)}`;
    const user = await prisma.user.create({
      data: {
        email: `manual_soldout_${suffix}@outside.vip`,
        name: `Manual SoldOut ${params.tag}`,
        role: params.role,
        emailVerified: true,
        ...(params.withOrganizerProfile
          ? {
              organizer: {
                create: {
                  displayName: `SoldOut Org ${suffix}`,
                  slug: `soldout-org-${suffix}`.toLowerCase(),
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
      { expiresIn: '1h' },
    );
    return { user, token };
  }

  beforeAll(async () => {
    const ownerRes = await createUserWithToken({
      tag: 'owner',
      role: Role.ORGANIZER,
      withOrganizerProfile: true,
    });
    ownerUser = ownerRes.user;
    ownerToken = ownerRes.token;

    const adminTicketRes = await createUserWithToken({
      tag: 'admin_ticket',
      role: Role.ORGANIZER,
      withOrganizerProfile: true,
    });
    adminWithTicketPermUser = adminTicketRes.user;
    adminWithTicketPermToken = adminTicketRes.token;

    const adminViewRes = await createUserWithToken({
      tag: 'admin_view',
      role: Role.ORGANIZER,
      withOrganizerProfile: true,
    });
    adminViewOnlyUser = adminViewRes.user;
    adminViewOnlyToken = adminViewRes.token;

    const hostRes = await createUserWithToken({
      tag: 'host',
      role: Role.ATTENDEE,
    });
    hostUser = hostRes.user;
    hostToken = hostRes.token;

    const otherOrgRes = await createUserWithToken({
      tag: 'other_org',
      role: Role.ORGANIZER,
      withOrganizerProfile: true,
    });
    otherOrgUser = otherOrgRes.user;
    otherOrgToken = otherOrgRes.token;

    const attendeeRes = await createUserWithToken({
      tag: 'attendee',
      role: Role.ATTENDEE,
    });
    attendeeUser = attendeeRes.user;
    attendeeToken = attendeeRes.token;

    const startAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 4 * 60 * 60 * 1000);

    mainEvent = await prisma.event.create({
      data: {
        slug: `manual-soldout-main-${nanoid(8)}`.toLowerCase(),
        organizerId: ownerUser.id,
        title: 'Manual Sold Out Live Session',
        tagline: 'Exclusive sunset showcase',
        description: 'Testing manual sold out behavior',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        isFeatured: true,
        showOnExplore: true,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Warehouse 9',
        venueAddress: '9 Sound St',
        city: 'Brooklyn',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/New_York',
        ticketTiers: {
          create: [
            {
              name: 'Free RSVP',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 40,
              soldQuantity: 5,
              reservedQuantity: 0,
              minPerOrder: 1,
              maxPerOrder: 4,
              status: TicketTierStatus.ACTIVE,
              waitlistEnabled: true,
            },
            {
              name: 'GA Paid',
              priceInCents: 3500,
              currency: 'USD',
              totalCapacity: 60,
              soldQuantity: 10,
              reservedQuantity: 0,
              minPerOrder: 1,
              maxPerOrder: 4,
              status: TicketTierStatus.ACTIVE,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(mainEvent.id);
    freeTier = mainEvent.ticketTiers.find((t: any) => t.name === 'Free RSVP');
    paidTier = mainEvent.ticketTiers.find((t: any) => t.name === 'GA Paid');

    // Grant Event Admin with canManageTickets, view-only Event Admin, and Host
    await prisma.eventTeamMember.createMany({
      data: [
        {
          eventId: mainEvent.id,
          userId: adminWithTicketPermUser.id,
          invitedById: ownerUser.id,
          role: EventTeamRole.ADMIN,
          status: TeamMemberStatus.ACTIVE,
          permissions: {
            canEditDetails: false,
            canManageTickets: true,
            canViewOrders: false,
            canManageTeam: false,
            canManagePromotions: false,
            canViewAnalytics: false,
            canManageRefunds: false,
            canManagePayouts: false,
            canCancelEvent: false,
            canDeleteEvent: false,
          },
        },
        {
          eventId: mainEvent.id,
          userId: adminViewOnlyUser.id,
          invitedById: ownerUser.id,
          role: EventTeamRole.ADMIN,
          status: TeamMemberStatus.ACTIVE,
          permissions: {
            canEditDetails: false,
            canManageTickets: false,
            canViewOrders: true,
            canManageTeam: false,
            canManagePromotions: false,
            canViewAnalytics: false,
            canManageRefunds: false,
            canManagePayouts: false,
            canCancelEvent: false,
            canDeleteEvent: false,
          },
        },
        {
          eventId: mainEvent.id,
          userId: hostUser.id,
          invitedById: ownerUser.id,
          role: EventTeamRole.HOST,
          status: TeamMemberStatus.ACTIVE,
        },
      ],
    });

    // Create a confirmed order + issued ticket that MUST stay valid after manual sold out
    preConfirmedOrder = await prisma.order.create({
      data: {
        orderNumber: `OUT-MSO-${nanoid(8)}`.toUpperCase(),
        eventId: mainEvent.id,
        userId: attendeeUser.id,
        status: OrderStatus.COMPLETED,
        paymentProvider: PaymentProvider.FREE,
        customerEmail: attendeeUser.email,
        customerName: attendeeUser.name,
        totalInCents: 0,
        currency: 'USD',
        platformFeeInCents: 0,
        organizerNetInCents: 0,
        orderAccessToken: `oat_${nanoid(20)}`,
        idempotencyKey: `idem_pre_${nanoid(12)}`,
        expiresAt: new Date(Date.now() + 3600_000),
        items: {
          create: [
            {
              ticketTierId: freeTier.id,
              quantity: 1,
              unitPriceInCents: 0,
              subtotalInCents: 0,
            },
          ],
        },
      },
    });
    createdOrderIds.push(preConfirmedOrder.id);

    preConfirmedTicket = await prisma.ticket.create({
      data: {
        ticketToken: `tkt_sec_${nanoid(16)}`,
        orderId: preConfirmedOrder.id,
        eventId: mainEvent.id,
        ticketTierId: freeTier.id,
        attendeeName: attendeeUser.name,
        attendeeEmail: attendeeUser.email,
        status: TicketStatus.ISSUED,
      },
    });

    // Second event with genuinely exhausted inventory
    exhaustedEvent = await prisma.event.create({
      data: {
        slug: `manual-soldout-exhausted-${nanoid(8)}`.toLowerCase(),
        organizerId: ownerUser.id,
        title: 'Inventory Exhausted Show',
        description: 'All capacity genuinely sold',
        category: EventCategory.NIGHTLIFE,
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Main Room',
        venueAddress: '100 Main St',
        city: 'Austin',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/Chicago',
        ticketTiers: {
          create: [
            {
              name: 'Only Tier',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 5,
              soldQuantity: 5,
              reservedQuantity: 0,
              minPerOrder: 1,
              maxPerOrder: 2,
              status: TicketTierStatus.SOLD_OUT,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(exhaustedEvent.id);
    exhaustedTier = exhaustedEvent.ticketTiers[0];
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (createdOrderIds.length > 0) {
      await prisma.ticket.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.ticketReservation.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    }
    // Clean any orders created during tests on test events
    const testOrders = await prisma.order.findMany({
      where: { eventId: { in: createdEventIds } },
      select: { id: true },
    });
    const extraOrderIds = testOrders.map((o) => o.id);
    if (extraOrderIds.length > 0) {
      await prisma.ticket.deleteMany({ where: { orderId: { in: extraOrderIds } } });
      await prisma.orderItem.deleteMany({ where: { orderId: { in: extraOrderIds } } });
      await prisma.ticketReservation.deleteMany({ where: { orderId: { in: extraOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: extraOrderIds } } });
    }
    if (createdEventIds.length > 0) {
      await prisma.ticketWaitlistOffer.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketWaitlistEntry.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('computes effective sold-out state cleanly without mutating inventory logic', () => {
    expect(
      computeEffectiveSoldOut({
        isManuallySoldOut: false,
        ticketTiers: [{ status: 'ACTIVE', totalCapacity: 50, soldQuantity: 10 }],
      })
    ).toBe(false);

    expect(
      computeEffectiveSoldOut({
        isManuallySoldOut: true,
        ticketTiers: [{ status: 'ACTIVE', totalCapacity: 50, soldQuantity: 10 }],
      })
    ).toBe(true);

    expect(
      computeEffectiveSoldOut({
        isManuallySoldOut: false,
        ticketTiers: [{ status: 'ACTIVE', totalCapacity: 50, soldQuantity: 50 }],
      })
    ).toBe(true);
  });

  it('rejects manual sold-out toggles from unauthorized users (attendee, other organizer, host, and view-only admin)', async () => {
    for (const token of [attendeeToken, otherOrgToken, hostToken, adminViewOnlyToken]) {
      const res = await request(app)
        .post(`/api/organizer/events/${mainEvent.id}/sold-out`)
        .set('Authorization', `Bearer ${token}`)
        .send({ isManuallySoldOut: true });
      expect(res.status).toBe(403);
    }

    const dbEvent = await prisma.event.findUniqueOrThrow({ where: { id: mainEvent.id } });
    expect(dbEvent.isManuallySoldOut).toBe(false);
  });

  it('allows owner to mark event manually sold out without altering ticket inventory or valid orders, and updates public responses identically', async () => {
    const res = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.event.isManuallySoldOut).toBe(true);
    expect(res.body.data.event.isSoldOut).toBe(true);

    // Persisted in Postgres & ticket quantities unchanged
    const persisted = await prisma.event.findUniqueOrThrow({
      where: { id: mainEvent.id },
      include: { ticketTiers: true },
    });
    expect(persisted.isManuallySoldOut).toBe(true);
    expect(persisted.manuallySoldOutAt).not.toBeNull();
    expect(persisted.manuallySoldOutByUserId).toBe(ownerUser.id);

    const persistedFree = persisted.ticketTiers.find((t) => t.id === freeTier.id)!;
    const persistedPaid = persisted.ticketTiers.find((t) => t.id === paidTier.id)!;
    expect(persistedFree.totalCapacity).toBe(40);
    expect(persistedFree.soldQuantity).toBe(5);
    expect(persistedFree.status).toBe(TicketTierStatus.ACTIVE);
    expect(persistedPaid.totalCapacity).toBe(60);
    expect(persistedPaid.soldQuantity).toBe(10);
    expect(persistedPaid.status).toBe(TicketTierStatus.ACTIVE);

    // Pre-existing confirmed order and issued ticket remain intact
    const intactOrder = await prisma.order.findUniqueOrThrow({ where: { id: preConfirmedOrder.id } });
    const intactTicket = await prisma.ticket.findUniqueOrThrow({ where: { id: preConfirmedTicket.id } });
    expect(intactOrder.status).toBe(OrderStatus.COMPLETED);
    expect(intactTicket.status).toBe(TicketStatus.ISSUED);

    // Public list (Discover), Featured (Home), and Slug (Event Details) expose isSoldOut=true without leaking internal override flags
    const discoverRes = await request(app).get(`/api/events?search=${encodeURIComponent(mainEvent.title)}`);
    expect(discoverRes.status).toBe(200);
    const discoverMatch = discoverRes.body.data.events.find((e: any) => e.id === mainEvent.id);
    expect(discoverMatch).toBeDefined();
    expect(discoverMatch.isSoldOut).toBe(true);
    expect(discoverMatch.isManuallySoldOut).toBeUndefined();

    const featuredRes = await request(app).get('/api/events/featured');
    expect(featuredRes.status).toBe(200);
    const featuredMatch = featuredRes.body.data.events.find((e: any) => e.id === mainEvent.id);
    if (featuredMatch) {
      expect(featuredMatch.isSoldOut).toBe(true);
      expect(featuredMatch.isManuallySoldOut).toBeUndefined();
    }

    const detailRes = await request(app).get(`/api/events/${mainEvent.slug}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.event.isSoldOut).toBe(true);
    expect(detailRes.body.data.event.isManuallySoldOut).toBeUndefined();
    for (const tier of detailRes.body.data.event.ticketTiers) {
      expect(tier.isAvailable).toBe(false);
      expect(tier.remainingCapacity).toBe(0);
    }

    // Organizer list exposes both isManuallySoldOut and isSoldOut
    const orgListRes = await request(app)
      .get('/api/organizer/events')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(orgListRes.status).toBe(200);
    const orgMatch = orgListRes.body.data.events.find((e: any) => e.id === mainEvent.id);
    expect(orgMatch.isManuallySoldOut).toBe(true);
    expect(orgMatch.isSoldOut).toBe(true);
  });

  it('rejects new paid and free checkouts as well as waitlist offer processing while manually sold out', async () => {
    // Reject HTTP checkout endpoint (paid tier)
    const paidCheckoutRes = await request(app)
      .post('/api/checkout/create-session')
      .send({
        eventId: mainEvent.id,
        items: [{ ticketTierId: paidTier.id, quantity: 1 }],
        customerName: 'Blocked Buyer',
        customerEmail: 'blocked-paid@outside.vip',
        customerPhone: '+15551112222',
        idempotencyKey: `idem_blocked_paid_${nanoid(10)}`,
      });
    expect(paidCheckoutRes.status).toBe(409);

    // Reject free ticket checkout
    await expect(
      createCheckoutSession({
        eventId: mainEvent.id,
        items: [{ ticketTierId: freeTier.id, quantity: 1 }],
        customerName: 'Blocked Free Buyer',
        customerEmail: 'blocked-free@outside.vip',
        customerPhone: '+15551113333',
        idempotencyKey: `idem_blocked_free_${nanoid(10)}`,
        marketingConsent: false,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'EVENT_SOLD_OUT' });

    // Confirm no offers are emitted and reservedQuantity stays unchanged while manually sold out
    const beforeTier = await prisma.ticketTier.findUnique({ where: { id: freeTier.id } });
    await prisma.ticketWaitlistEntry.create({
      data: {
        eventId: mainEvent.id,
        ticketTierId: freeTier.id,
        customerName: 'Waiting Guest',
        customerEmail: `waiting_${nanoid(6)}@outside.vip`,
        quantity: 1,
      },
    });
    const waitlistOutcome = await processWaitlistForTier(freeTier.id);
    expect(waitlistOutcome.offersCreated).toBe(0);
    const afterTier = await prisma.ticketTier.findUnique({ where: { id: freeTier.id } });
    expect(afterTier?.reservedQuantity).toBe(beforeTier?.reservedQuantity);
    const createdOfferCount = await prisma.ticketWaitlistOffer.count({
      where: { eventId: mainEvent.id, ticketTierId: freeTier.id },
    });
    expect(createdOfferCount).toBe(0);
  });

  it('prevents concurrent waitlist offer issuance via Event FOR SHARE when manual sold-out holds Event FOR UPDATE', async () => {
    const startAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const endAt = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);
    const concEvent = await prisma.event.create({
      data: {
        slug: `manual-soldout-conc-${nanoid(8)}`.toLowerCase(),
        organizerId: ownerUser.id,
        title: 'Concurrency Lock Order Test Event',
        description: 'Tests Event FOR SHARE -> TicketTier FOR UPDATE ordering',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        showOnExplore: false,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Lock Hall',
        venueAddress: '1 Lock Way',
        city: 'Austin',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/Chicago',
        ticketTiers: {
          create: [
            {
              name: 'Conc Free Tier',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 10,
              soldQuantity: 0,
              reservedQuantity: 0,
              minPerOrder: 1,
              maxPerOrder: 4,
              status: TicketTierStatus.ACTIVE,
              waitlistEnabled: true,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(concEvent.id);
    const concTier = concEvent.ticketTiers[0];

    const waitingEntry = await prisma.ticketWaitlistEntry.create({
      data: {
        eventId: concEvent.id,
        ticketTierId: concTier.id,
        customerName: 'Concurrent Waiter',
        customerEmail: `conc_waiter_${nanoid(6)}@outside.vip`,
        quantity: 2,
        status: WaitlistEntryStatus.WAITING,
      },
    });

    let signalEventLocked!: () => void;
    const eventLockedPromise = new Promise<void>((resolve) => {
      signalEventLocked = resolve;
    });
    let releaseManualSoldOutTx!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      releaseManualSoldOutTx = resolve;
    });

    // Transaction 1: acquires Event FOR UPDATE first (just like setEventManualSoldOut),
    // pauses while concurrent processWaitlistForTier starts and blocks on Event FOR SHARE,
    // then commits isManuallySoldOut=true.
    const manualSoldOutTxPromise = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "Event" WHERE id = ${concEvent.id} FOR UPDATE
      `;
      signalEventLocked();
      await releasePromise;
      await tx.event.update({
        where: { id: concEvent.id },
        data: {
          isManuallySoldOut: true,
          manuallySoldOutAt: new Date(),
          manuallySoldOutByUserId: ownerUser.id,
        },
      });
    });

    await eventLockedPromise;

    let waitlistFinishedWhileLocked = false;
    const waitlistPromise = processWaitlistForTier(concTier.id).then((res) => {
      waitlistFinishedWhileLocked = true;
      return res;
    });

    // Give processWaitlistForTier ample time to pass its eventId lookup and hit Event FOR SHARE.
    // Because Event FOR UPDATE is held by manualSoldOutTxPromise, processWaitlistForTier MUST block.
    await new Promise((r) => setTimeout(r, 150));
    expect(waitlistFinishedWhileLocked).toBe(false);

    releaseManualSoldOutTx();
    const [, waitlistRes] = await Promise.all([manualSoldOutTxPromise, waitlistPromise]);

    expect(waitlistRes.offersCreated).toBe(0);

    const [offersCount, reloadedEntry, reloadedTier] = await Promise.all([
      prisma.ticketWaitlistOffer.count({ where: { ticketTierId: concTier.id } }),
      prisma.ticketWaitlistEntry.findUnique({ where: { id: waitingEntry.id } }),
      prisma.ticketTier.findUnique({ where: { id: concTier.id } }),
    ]);

    expect(offersCount).toBe(0);
    expect(reloadedEntry?.status).toBe(WaitlistEntryStatus.WAITING);
    expect(reloadedTier?.reservedQuantity).toBe(0);
  });

  it('hides/disables existing unexpired offers during manual sold-out without destroying reservations, restores usability on reopen without duplicates, and rejects DRAFT/CANCELLED offer lookups', async () => {
    const startAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const endAt = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);
    const offerEvt = await prisma.event.create({
      data: {
        slug: `manual-soldout-offer-${nanoid(8)}`.toLowerCase(),
        organizerId: ownerUser.id,
        title: 'Existing Offer Lifecycle Show',
        description: 'Tests unexpired offer lookup while manually sold out and after reopen',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        showOnExplore: false,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Offer Stage',
        venueAddress: '2 Offer Way',
        city: 'Austin',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/Chicago',
        ticketTiers: {
          create: [
            {
              name: 'Waitlist Tier',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 5,
              soldQuantity: 3,
              reservedQuantity: 2,
              minPerOrder: 1,
              maxPerOrder: 3,
              status: TicketTierStatus.ACTIVE,
              waitlistEnabled: true,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(offerEvt.id);
    const offerTier = offerEvt.ticketTiers[0];

    const offerHolderEmail = `offer_holder_${nanoid(6)}@outside.vip`;
    const offeredEntry = await prisma.ticketWaitlistEntry.create({
      data: {
        eventId: offerEvt.id,
        ticketTierId: offerTier.id,
        customerName: 'Offer Holder',
        customerEmail: offerHolderEmail,
        quantity: 2,
        status: WaitlistEntryStatus.OFFERED,
      },
    });
    const rawOfferToken = generateOfferToken();
    const offerRecord = await prisma.ticketWaitlistOffer.create({
      data: {
        entryId: offeredEntry.id,
        eventId: offerEvt.id,
        ticketTierId: offerTier.id,
        quantity: 2,
        status: WaitlistOfferStatus.PENDING,
        tokenHash: hashOfferToken(rawOfferToken),
        expiresAt: new Date(Date.now() + 20 * 60 * 1000),
      },
    });

    // Normal lookup while published & open returns valid: true without leaking internal fields
    const openLookup = await lookupWaitlistOffer(rawOfferToken);
    expect(openLookup.valid).toBe(true);
    expect((openLookup as any).event?.isManuallySoldOut).toBeUndefined();
    expect((openLookup as any).offer?.event?.isManuallySoldOut).toBeUndefined();

    // Mark manually sold out
    const markRes = await request(app)
      .post(`/api/organizer/events/${offerEvt.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });
    expect(markRes.status).toBe(200);

    // Lookup while manually sold out returns valid: false (via service and HTTP), strips internal field,
    // and keeps the offer PENDING and reservedQuantity untouched (2)
    const closedLookup = await lookupWaitlistOffer(rawOfferToken);
    expect(closedLookup.valid).toBe(false);
    expect(closedLookup.expired).toBe(false);
    expect(closedLookup.status).toBe(WaitlistOfferStatus.PENDING);
    expect((closedLookup as any).offer).toBeUndefined();
    expect((closedLookup as any).event?.isManuallySoldOut).toBeUndefined();

    const closedHttpRes = await request(app).get(`/api/waitlist/offers/${rawOfferToken}`);
    expect(closedHttpRes.status).toBe(200);
    expect(closedHttpRes.body.data.valid).toBe(false);
    expect(closedHttpRes.body.data.offer).toBeUndefined();
    expect(closedHttpRes.body.data.event?.isManuallySoldOut).toBeUndefined();

    const [midOffer, midTier] = await Promise.all([
      prisma.ticketWaitlistOffer.findUnique({ where: { id: offerRecord.id } }),
      prisma.ticketTier.findUnique({ where: { id: offerTier.id } }),
    ]);
    expect(midOffer?.status).toBe(WaitlistOfferStatus.PENDING);
    expect(midTier?.reservedQuantity).toBe(2);

    // Reopen ticket sales: no duplicate offer or extra reservation is created, and existing offer works again
    const reopenRes = await request(app)
      .post(`/api/organizer/events/${offerEvt.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });
    expect(reopenRes.status).toBe(200);

    const [offersAfterReopen, tierAfterReopen] = await Promise.all([
      prisma.ticketWaitlistOffer.count({ where: { ticketTierId: offerTier.id } }),
      prisma.ticketTier.findUnique({ where: { id: offerTier.id } }),
    ]);
    expect(offersAfterReopen).toBe(1);
    expect(tierAfterReopen?.reservedQuantity).toBe(2);

    const reopenedLookup = await lookupWaitlistOffer(rawOfferToken);
    expect(reopenedLookup.valid).toBe(true);
    expect(reopenedLookup.offer?.ticketTierId).toBe(offerTier.id);

    // Existing offer lookup must be invalid when event is DRAFT or CANCELLED
    await prisma.event.update({
      where: { id: offerEvt.id },
      data: { status: EventStatus.DRAFT },
    });
    const draftLookup = await lookupWaitlistOffer(rawOfferToken);
    expect(draftLookup.valid).toBe(false);

    await prisma.event.update({
      where: { id: offerEvt.id },
      data: { status: EventStatus.CANCELLED },
    });
    const cancelledLookup = await lookupWaitlistOffer(rawOfferToken);
    expect(cancelledLookup.valid).toBe(false);

    // Restore PUBLISHED and verify normal waitlist offer redemption succeeds
    await prisma.event.update({
      where: { id: offerEvt.id },
      data: { status: EventStatus.PUBLISHED },
    });
    const redeemedOrder = await createCheckoutSession({
      eventId: offerEvt.id,
      items: [{ ticketTierId: offerTier.id, quantity: 2 }],
      customerName: 'Offer Holder',
      customerEmail: offerHolderEmail,
      customerPhone: '+15554445555',
      idempotencyKey: `idem_offer_reopen_${nanoid(10)}`,
      offerToken: rawOfferToken,
      marketingConsent: false,
    });
    expect(redeemedOrder.status).toBe(OrderStatus.COMPLETED);

    const [finalOffer, finalEntry, finalTier] = await Promise.all([
      prisma.ticketWaitlistOffer.findUnique({ where: { id: offerRecord.id } }),
      prisma.ticketWaitlistEntry.findUnique({ where: { id: offeredEntry.id } }),
      prisma.ticketTier.findUnique({ where: { id: offerTier.id } }),
    ]);
    expect(finalOffer?.status).toBe(WaitlistOfferStatus.ACCEPTED);
    expect(finalEntry?.status).toBe(WaitlistEntryStatus.PURCHASED);
    expect(finalTier?.reservedQuantity).toBe(0);
    expect(finalTier?.soldQuantity).toBe(5);
  });

  it('allows authorized Event Admin with canManageTickets to reopen ticket sales and resumes purchasing when capacity remains', async () => {
    // Clean waiting entry first so free checkout succeeds predictably after reopen
    await prisma.ticketWaitlistEntry.deleteMany({ where: { eventId: mainEvent.id } });

    const reopenRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/sold-out`)
      .set('Authorization', `Bearer ${adminWithTicketPermToken}`)
      .send({ isManuallySoldOut: false });

    expect(reopenRes.status).toBe(200);
    expect(reopenRes.body.data.event.isManuallySoldOut).toBe(false);
    expect(reopenRes.body.data.event.isSoldOut).toBe(false);

    // Public detail now reports isSoldOut=false and real remaining capacity
    const detailRes = await request(app).get(`/api/events/${mainEvent.slug}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.event.isSoldOut).toBe(false);
    const detailFree = detailRes.body.data.event.ticketTiers.find((t: any) => t.id === freeTier.id);
    expect(detailFree.isAvailable).toBe(true);
    expect(detailFree.remainingCapacity).toBe(35); // 40 - 5

    // Free checkout succeeds again after reopening
    const checkoutRes = await createCheckoutSession({
      eventId: mainEvent.id,
      items: [{ ticketTierId: freeTier.id, quantity: 1 }],
      customerName: 'Resumed Buyer',
      customerEmail: `resumed_${nanoid(6)}@outside.vip`,
      customerPhone: '+15552223333',
      idempotencyKey: `idem_reopened_${nanoid(10)}`,
      marketingConsent: false,
    });
    expect(checkoutRes.status).toBe(OrderStatus.COMPLETED);
  });

  it('does NOT allow reopening manual sold-out override to bypass genuine inventory exhaustion', async () => {
    // Mark exhausted event as manually sold out, then reopen it
    const markRes = await request(app)
      .post(`/api/organizer/events/${exhaustedEvent.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });
    expect(markRes.status).toBe(200);
    expect(markRes.body.data.event.isManuallySoldOut).toBe(true);
    expect(markRes.body.data.event.isSoldOut).toBe(true);

    const reopenRes = await request(app)
      .post(`/api/organizer/events/${exhaustedEvent.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.body.data.event.isManuallySoldOut).toBe(false);
    // Must STILL remain sold out automatically because soldQuantity (5) === totalCapacity (5)
    expect(reopenRes.body.data.event.isSoldOut).toBe(true);

    // Public detail remains Sold Out and checkout still fails
    const publicRes = await request(app).get(`/api/events/${exhaustedEvent.slug}`);
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.data.event.isSoldOut).toBe(true);

    await expect(
      createCheckoutSession({
        eventId: exhaustedEvent.id,
        items: [{ ticketTierId: exhaustedTier.id, quantity: 1 }],
        customerName: 'Late Buyer',
        customerEmail: `late_${nanoid(6)}@outside.vip`,
        customerPhone: '+15553334444',
        idempotencyKey: `idem_exhausted_${nanoid(10)}`,
        marketingConsent: false,
      })
    ).rejects.toThrow();
  });
});
