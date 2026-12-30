import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EventCategory,
  EventStatus,
  EventTeamRole,
  OrderStatus,
  PaymentProvider,
  Role,
  TeamMemberStatus,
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
  joinWaitlist,
  lookupWaitlistOffer,
  processWaitlistForTier,
} from '../modules/waitlist/waitlist.service.js';

describe('Organizer Manual Sold-Out Control Per Ticket Tier (Backend)', () => {
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];

  let ownerUser: any;
  let adminWithTicketPermUser: any;
  let adminViewOnlyUser: any;
  let hostUser: any;
  let otherOrgUser: any;
  let attendeeUser: any;
  let platformAdminUser: any;

  let ownerToken: string;
  let adminWithTicketPermToken: string;
  let adminViewOnlyToken: string;
  let hostToken: string;
  let otherOrgToken: string;
  let attendeeToken: string;
  let platformAdminToken: string;

  let mainEvent: any;
  let tierEarlyBird: any;
  let tierVip: any;
  let tierExhausted: any;

  let issuedOrder: any;
  let issuedTicket: any;

  async function createUserWithToken(params: {
    tag: string;
    role: Role;
    withOrganizerProfile?: boolean;
  }) {
    const suffix = `${params.tag}_${nanoid(6)}`;
    const user = await prisma.user.create({
      data: {
        email: `tier_mso_${suffix}@outside.vip`,
        name: `Tier MSO ${params.tag}`,
        role: params.role,
        emailVerified: true,
        ...(params.withOrganizerProfile
          ? {
              organizer: {
                create: {
                  displayName: `Tier MSO Org ${suffix}`,
                  slug: `tier-mso-org-${suffix}`.toLowerCase(),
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
    return { user, token };
  }

  beforeAll(async () => {
    const [
      ownerRes,
      adminTicketRes,
      adminViewRes,
      hostRes,
      otherOrgRes,
      attendeeRes,
      platformAdminRes,
    ] = await Promise.all([
      createUserWithToken({ tag: 'owner', role: Role.ORGANIZER, withOrganizerProfile: true }),
      createUserWithToken({ tag: 'admin_ticket', role: Role.ORGANIZER, withOrganizerProfile: true }),
      createUserWithToken({ tag: 'admin_view', role: Role.ORGANIZER, withOrganizerProfile: true }),
      createUserWithToken({ tag: 'host', role: Role.ATTENDEE }),
      createUserWithToken({ tag: 'other_org', role: Role.ORGANIZER, withOrganizerProfile: true }),
      createUserWithToken({ tag: 'attendee', role: Role.ATTENDEE }),
      createUserWithToken({ tag: 'platform_admin', role: Role.ADMIN }),
    ]);

    ownerUser = ownerRes.user;
    ownerToken = ownerRes.token;
    adminWithTicketPermUser = adminTicketRes.user;
    adminWithTicketPermToken = adminTicketRes.token;
    adminViewOnlyUser = adminViewRes.user;
    adminViewOnlyToken = adminViewRes.token;
    hostUser = hostRes.user;
    hostToken = hostRes.token;
    otherOrgUser = otherOrgRes.user;
    otherOrgToken = otherOrgRes.token;
    attendeeUser = attendeeRes.user;
    attendeeToken = attendeeRes.token;
    platformAdminUser = platformAdminRes.user;
    platformAdminToken = platformAdminRes.token;

    const startAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 4 * 60 * 60 * 1000);

    mainEvent = await prisma.event.create({
      data: {
        slug: `tier-mso-main-${nanoid(8)}`.toLowerCase(),
        organizerId: ownerUser.id,
        title: 'Per-Tier Sold Out Session',
        tagline: 'Independent tier availability test',
        description: 'Testing per-tier manual sold out behavior',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        isFeatured: true,
        showOnExplore: true,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Studio A',
        venueAddress: '100 Main St',
        city: 'Brooklyn',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/New_York',
        ticketTiers: {
          create: [
            {
              name: 'Early Bird Free',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 25,
              soldQuantity: 5,
              reservedQuantity: 0,
              minPerOrder: 1,
              maxPerOrder: 4,
              status: TicketTierStatus.ACTIVE,
              waitlistEnabled: true,
            },
            {
              name: 'VIP Free',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 20,
              soldQuantity: 2,
              reservedQuantity: 0,
              minPerOrder: 1,
              maxPerOrder: 4,
              status: TicketTierStatus.ACTIVE,
              waitlistEnabled: true,
            },
            {
              name: 'Auto Exhausted Tier',
              priceInCents: 2500,
              currency: 'USD',
              totalCapacity: 10,
              soldQuantity: 10,
              reservedQuantity: 0,
              minPerOrder: 1,
              maxPerOrder: 4,
              status: TicketTierStatus.SOLD_OUT,
              waitlistEnabled: false,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(mainEvent.id);

    tierEarlyBird = mainEvent.ticketTiers.find((t: any) => t.name === 'Early Bird Free');
    tierVip = mainEvent.ticketTiers.find((t: any) => t.name === 'VIP Free');
    tierExhausted = mainEvent.ticketTiers.find((t: any) => t.name === 'Auto Exhausted Tier');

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

    issuedOrder = await prisma.order.create({
      data: {
        orderNumber: `OUT-TMSO-${nanoid(8)}`.toUpperCase(),
        eventId: mainEvent.id,
        userId: attendeeUser.id,
        status: OrderStatus.COMPLETED,
        paymentProvider: PaymentProvider.FREE,
        platformFeeInCents: 0,
        organizerNetInCents: 0,
        totalInCents: 0,
        currency: 'USD',
        customerEmail: attendeeUser.email,
        customerName: attendeeUser.name,
        idempotencyKey: `idem_tmso_${nanoid(12)}`,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    createdOrderIds.push(issuedOrder.id);

    const ticketToken = `tkt_tmso_${nanoid(16)}`;
    issuedTicket = await prisma.ticket.create({
      data: {
        ticketToken,
        orderId: issuedOrder.id,
        eventId: mainEvent.id,
        ticketTierId: tierEarlyBird.id,
        attendeeName: attendeeUser.name,
        attendeeEmail: attendeeUser.email,
        status: TicketStatus.ISSUED,
      },
    });
  });

  afterAll(async () => {
    const validOrderIds = createdOrderIds.filter((id): id is string => Boolean(id));
    if (validOrderIds.length > 0) {
      await prisma.ticket.deleteMany({ where: { orderId: { in: validOrderIds } } });
      await prisma.orderItem.deleteMany({ where: { orderId: { in: validOrderIds } } });
      await prisma.ticketReservation.deleteMany({ where: { orderId: { in: validOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: validOrderIds } } });
    }
    if (createdEventIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketWaitlistOffer.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketWaitlistEntry.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticket.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketReservation.deleteMany({
        where: { ticketTier: { eventId: { in: createdEventIds } } },
      });
      await prisma.orderItem.deleteMany({ where: { order: { eventId: { in: createdEventIds } } } });
      await prisma.order.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } });
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('9. Rejects unauthorized users (attendee, other organizer, host, view-only admin) with 403', async () => {
    const unauthorizedTokens = [attendeeToken, otherOrgToken, hostToken, adminViewOnlyToken];

    for (const token of unauthorizedTokens) {
      const res = await request(app)
        .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierEarlyBird.id}/sold-out`)
        .set('Authorization', `Bearer ${token}`)
        .send({ isManuallySoldOut: true });

      expect(res.status).toBe(403);
    }

    const dbTier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tierEarlyBird.id } });
    expect(dbTier.isManuallySoldOut).toBe(false);
  });

  it('1 & 2. Organizer marks one tier Sold Out without altering config while other tiers remain purchasable and event card stays available', async () => {
    const res = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierEarlyBird.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });

    expect(res.status).toBe(200);
    expect(res.body.data.tier.isManuallySoldOut).toBe(true);
    expect(res.body.data.event.isSoldOut).toBe(false);

    // Price, capacity, soldQuantity, reservedQuantity untouched
    const persisted = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tierEarlyBird.id } });
    expect(persisted.isManuallySoldOut).toBe(true);
    expect(persisted.priceInCents).toBe(0);
    expect(persisted.totalCapacity).toBe(25);
    expect(persisted.soldQuantity).toBe(5);
    expect(persisted.reservedQuantity).toBe(0);

    // Public event detail: Early Bird is Sold Out (and never leaks isManuallySoldOut), VIP stays available, event.isSoldOut is false
    const detailRes = await request(app).get(`/api/events/${mainEvent.slug}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.event.isSoldOut).toBe(false);

    const publicEarlyBird = detailRes.body.data.event.ticketTiers.find(
      (t: any) => t.id === tierEarlyBird.id
    );
    const publicVip = detailRes.body.data.event.ticketTiers.find((t: any) => t.id === tierVip.id);
    expect(publicEarlyBird.isSoldOut).toBe(true);
    expect(publicEarlyBird.isAvailable).toBe(false);
    expect(publicEarlyBird.remainingCapacity).toBe(0);
    expect(publicEarlyBird.canJoinWaitlist).toBe(false);
    expect(publicEarlyBird.waitlistEnabled).toBe(false);
    expect(publicEarlyBird.isManuallySoldOut).toBeUndefined();

    expect(publicVip.isSoldOut).toBe(false);
    expect(publicVip.isAvailable).toBe(true);
    expect(publicVip.canJoinWaitlist).toBe(false);
    expect(publicVip.waitlistEnabled).toBe(true);
    expect(publicVip.isManuallySoldOut).toBeUndefined();

    // Public Discover event card does NOT show Sold Out while VIP is available
    const discoverRes = await request(app).get('/api/events').query({ search: mainEvent.title });
    expect(discoverRes.status).toBe(200);
    const card = discoverRes.body.data.events.find((e: any) => e.id === mainEvent.id);
    expect(card).toBeDefined();
    expect(card.isSoldOut).toBe(false);

    // Public checkout for manually sold-out tier is blocked with 409 TIER_SOLD_OUT
    await expect(
      createCheckoutSession({
        eventId: mainEvent.id,
        items: [{ ticketTierId: tierEarlyBird.id, quantity: 1 }],
        customerEmail: `blocked_${nanoid(6)}@example.com`,
        customerName: 'Blocked Buyer',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'TIER_SOLD_OUT' });

    // Public checkout for the other available tier (VIP Free) succeeds!
    const vipCheckout = await createCheckoutSession({
      eventId: mainEvent.id,
      items: [{ ticketTierId: tierVip.id, quantity: 1 }],
      customerEmail: `vip_buyer_${nanoid(6)}@example.com`,
      customerName: 'VIP Buyer',
    });
    expect(vipCheckout.status).toBe(OrderStatus.COMPLETED);
    createdOrderIds.push(vipCheckout.orderId);
  });

  it('7. Existing issued tickets on a manually sold-out tier remain valid for check-in', async () => {
    const checkInRes = await request(app)
      .post('/api/organizer/check-in')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ token: issuedTicket.ticketToken, eventId: mainEvent.id });

    expect(checkInRes.status).toBe(200);
    expect(checkInRes.body.data.result).toBe('SUCCESS');

    const refreshed = await prisma.ticket.findUniqueOrThrow({ where: { id: issuedTicket.id } });
    expect(refreshed.status).toBe(TicketStatus.CHECKED_IN);
  });

  it('4 & 5. Event card shows Sold Out when all relevant visible tiers are sold out and clears when one reopens', async () => {
    // Mark VIP tier manually sold out as well (Auto Exhausted is already sold out by capacity)
    const markVipRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierVip.id}/sold-out`)
      .set('Authorization', `Bearer ${adminWithTicketPermToken}`)
      .send({ isManuallySoldOut: true });

    expect(markVipRes.status).toBe(200);
    expect(markVipRes.body.data.event.isSoldOut).toBe(true);

    const discoverSoldOutRes = await request(app)
      .get('/api/events')
      .query({ search: mainEvent.title });
    const soldOutCard = discoverSoldOutRes.body.data.events.find(
      (e: any) => e.id === mainEvent.id
    );
    expect(soldOutCard.isSoldOut).toBe(true);

    const detailSoldOutRes = await request(app).get(`/api/events/${mainEvent.slug}`);
    expect(detailSoldOutRes.body.data.event.isSoldOut).toBe(true);

    // Reopen Early Bird tier via Platform Admin (verifying audit log too)
    const reopenRes = await request(app)
      .patch(`/api/organizer/events/${mainEvent.id}/tiers/${tierEarlyBird.id}/sold-out`)
      .set('Authorization', `Bearer ${platformAdminToken}`)
      .send({ isManuallySoldOut: false });

    expect(reopenRes.status).toBe(200);
    expect(reopenRes.body.data.tier.isManuallySoldOut).toBe(false);
    expect(reopenRes.body.data.event.isSoldOut).toBe(false);

    // Verify Platform Admin audit log entry was created
    const auditEntry = await prisma.adminAuditLog.findFirst({
      where: {
        actorUserId: platformAdminUser.id,
        action: 'ADMIN_TIER_MANUAL_SOLD_OUT_OVERRIDE',
        targetId: tierEarlyBird.id,
      },
    });
    expect(auditEntry).not.toBeNull();

    // Event card immediately stops showing Sold Out
    const discoverReopenRes = await request(app)
      .get('/api/events')
      .query({ search: mainEvent.title });
    const reopenedCard = discoverReopenRes.body.data.events.find(
      (e: any) => e.id === mainEvent.id
    );
    expect(reopenedCard.isSoldOut).toBe(false);

    // Reopened tier preserves original price/capacity/sold counts and allows checkout again
    const reopenedTierDb = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: tierEarlyBird.id },
    });
    expect(reopenedTierDb.priceInCents).toBe(0);
    expect(reopenedTierDb.totalCapacity).toBe(25);
    expect(reopenedTierDb.soldQuantity).toBe(5);

    const reopenedCheckout = await createCheckoutSession({
      eventId: mainEvent.id,
      items: [{ ticketTierId: tierEarlyBird.id, quantity: 1 }],
      customerEmail: `reopen_buyer_${nanoid(6)}@example.com`,
      customerName: 'Reopen Buyer',
    });
    expect(reopenedCheckout.status).toBe(OrderStatus.COMPLETED);
    createdOrderIds.push(reopenedCheckout.orderId);

    // Reopen VIP too so mainEvent returns to clean state
    await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierVip.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });
  });

  it('3 & 10. Automatic capacity exhaustion stays Sold Out and reopening cannot bypass exhausted capacity or future salesStartAt', async () => {
    // Auto Exhausted tier has soldQuantity 10 / totalCapacity 10, status SOLD_OUT
    const markRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierExhausted.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });
    expect(markRes.status).toBe(200);

    const reopenRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierExhausted.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.body.data.tier.isManuallySoldOut).toBe(false);
    expect(reopenRes.body.data.tier.status).toBe(TicketTierStatus.SOLD_OUT);
    expect(reopenRes.body.data.message).toContain('inventory is exhausted');

    // Tier with future salesStartAt cannot be purchased after reopening
    const futureTier = await prisma.ticketTier.create({
      data: {
        eventId: mainEvent.id,
        name: 'Future Drop',
        priceInCents: 0,
        currency: 'USD',
        totalCapacity: 15,
        soldQuantity: 0,
        reservedQuantity: 0,
        minPerOrder: 1,
        maxPerOrder: 2,
        status: TicketTierStatus.ACTIVE,
        salesStartAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      },
    });

    await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${futureTier.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });

    await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${futureTier.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });

    await expect(
      createCheckoutSession({
        eventId: mainEvent.id,
        items: [{ ticketTierId: futureTier.id, quantity: 1 }],
        customerEmail: `future_${nanoid(6)}@example.com`,
        customerName: 'Too Early Buyer',
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    // Tier with automatic capacity exhaustion + waitlistEnabled=true permits joining waitlist
    // when NOT manually sold out, hides waitlist when manually sold out, and restores it on reopen.
    const autoWaitlistTier = await prisma.ticketTier.create({
      data: {
        eventId: mainEvent.id,
        name: 'Auto Sold Out Waitlist Tier',
        priceInCents: 0,
        currency: 'USD',
        totalCapacity: 5,
        soldQuantity: 5,
        reservedQuantity: 0,
        minPerOrder: 1,
        maxPerOrder: 2,
        status: TicketTierStatus.SOLD_OUT,
        waitlistEnabled: true,
      },
    });

    const autoBeforeRes = await request(app).get(`/api/events/${mainEvent.slug}`);
    const autoBefore = autoBeforeRes.body.data.event.ticketTiers.find(
      (t: any) => t.id === autoWaitlistTier.id
    );
    expect(autoBefore.isSoldOut).toBe(true);
    expect(autoBefore.canJoinWaitlist).toBe(true);
    expect(autoBefore.waitlistEnabled).toBe(true);
    expect(autoBefore.isManuallySoldOut).toBeUndefined();

    await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${autoWaitlistTier.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });

    const autoManualRes = await request(app).get(`/api/events/${mainEvent.slug}`);
    const autoManual = autoManualRes.body.data.event.ticketTiers.find(
      (t: any) => t.id === autoWaitlistTier.id
    );
    expect(autoManual.isSoldOut).toBe(true);
    expect(autoManual.canJoinWaitlist).toBe(false);
    expect(autoManual.waitlistEnabled).toBe(false);
    expect(autoManual.isManuallySoldOut).toBeUndefined();

    await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${autoWaitlistTier.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });

    const autoReopenedRes = await request(app).get(`/api/events/${mainEvent.slug}`);
    const autoReopened = autoReopenedRes.body.data.event.ticketTiers.find(
      (t: any) => t.id === autoWaitlistTier.id
    );
    expect(autoReopened.isSoldOut).toBe(true);
    expect(autoReopened.canJoinWaitlist).toBe(true);
    expect(autoReopened.waitlistEnabled).toBe(true);

    await prisma.ticketTier.delete({ where: { id: autoWaitlistTier.id } });

    await prisma.ticketTier.delete({ where: { id: futureTier.id } });
  });

  it('6. Future salesStartAt, salesDisabled, hidden tiers, DRAFT, and PRE_LAUNCH never mark the event Sold Out', async () => {
    // Unit verification of computeEffectiveSoldOut across all non-sold-out states
    expect(
      computeEffectiveSoldOut({
        status: EventStatus.DRAFT,
        isManuallySoldOut: false,
        ticketTiers: [
          { status: TicketTierStatus.SOLD_OUT, totalCapacity: 10, soldQuantity: 10, isManuallySoldOut: true },
        ],
      })
    ).toBe(false);

    expect(
      computeEffectiveSoldOut({
        status: EventStatus.PRE_LAUNCH,
        isManuallySoldOut: true,
        ticketTiers: [
          { status: TicketTierStatus.SOLD_OUT, totalCapacity: 10, soldQuantity: 10, isManuallySoldOut: true },
        ],
      })
    ).toBe(false);

    // One tier manually sold out + another tier salesDisabled (PAUSED) with remaining capacity => NOT sold out
    expect(
      computeEffectiveSoldOut({
        status: EventStatus.PUBLISHED,
        isManuallySoldOut: false,
        ticketTiers: [
          { status: TicketTierStatus.ACTIVE, totalCapacity: 10, soldQuantity: 2, isManuallySoldOut: true },
          { status: TicketTierStatus.PAUSED, totalCapacity: 20, soldQuantity: 0, isManuallySoldOut: false },
        ],
      })
    ).toBe(false);

    // All tiers hidden => NOT sold out
    expect(
      computeEffectiveSoldOut({
        status: EventStatus.PUBLISHED,
        isManuallySoldOut: false,
        ticketTiers: [
          { status: TicketTierStatus.HIDDEN, isHidden: true, totalCapacity: 10, soldQuantity: 10, isManuallySoldOut: true },
        ],
      })
    ).toBe(false);

    // Live HTTP test: Event with one manually sold-out tier + one future-sales tier + one hidden tier
    const startAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 3 * 60 * 60 * 1000);
    const mixedEvent = await prisma.event.create({
      data: {
        slug: `tier-mso-mixed-${nanoid(8)}`.toLowerCase(),
        organizerId: ownerUser.id,
        title: `Mixed Availability ${nanoid(5)}`,
        description: 'Testing future sales and hidden tiers',
        category: EventCategory.TECH,
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Hall B',
        venueAddress: '200 Tech Ave',
        city: 'Austin',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/Chicago',
        ticketTiers: {
          create: [
            {
              name: 'Phase 1',
              priceInCents: 1500,
              currency: 'USD',
              totalCapacity: 10,
              soldQuantity: 5,
              status: TicketTierStatus.ACTIVE,
              isManuallySoldOut: true,
            },
            {
              name: 'Phase 2 Future',
              priceInCents: 2500,
              currency: 'USD',
              totalCapacity: 50,
              soldQuantity: 0,
              status: TicketTierStatus.ACTIVE,
              salesStartAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
            },
            {
              name: 'Hidden Backstage',
              priceInCents: 5000,
              currency: 'USD',
              totalCapacity: 5,
              soldQuantity: 5,
              status: TicketTierStatus.HIDDEN,
              isHidden: true,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(mixedEvent.id);

    const discoverRes = await request(app)
      .get('/api/events')
      .query({ search: mixedEvent.title });
    const mixedCard = discoverRes.body.data.events.find((e: any) => e.id === mixedEvent.id);
    expect(mixedCard).toBeDefined();
    expect(mixedCard.isSoldOut).toBe(false);

    // Pre-launch event rejects manual tier sold-out mutation with 409 EVENT_IN_PRE_LAUNCH
    const preLaunchEvent = await prisma.event.create({
      data: {
        slug: `tier-mso-prelaunch-${nanoid(8)}`.toLowerCase(),
        organizerId: ownerUser.id,
        title: `PreLaunch Check ${nanoid(5)}`,
        description: 'Testing pre-launch protection',
        category: EventCategory.TECH,
        status: EventStatus.PRE_LAUNCH,
        showOnExplore: true,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Hall C',
        venueAddress: '300 Tech Ave',
        city: 'Austin',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/Chicago',
        ticketTiers: {
          create: [
            {
              name: 'General',
              priceInCents: 1000,
              currency: 'USD',
              totalCapacity: 20,
              soldQuantity: 0,
              status: TicketTierStatus.ACTIVE,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(preLaunchEvent.id);

    const plMutateRes = await request(app)
      .post(
        `/api/organizer/events/${preLaunchEvent.id}/tiers/${preLaunchEvent.ticketTiers[0].id}/sold-out`
      )
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });
    expect(plMutateRes.status).toBe(409);
  });

  it('8. Existing valid waitlist offers and reservations remain safe while new joins/offers are blocked during manual tier sold-out', async () => {
    // Create a dedicated tier with capacity 3, sold 1, reserved 1 (for existing offer), 1 remaining
    const wlTier = await prisma.ticketTier.create({
      data: {
        eventId: mainEvent.id,
        name: 'Waitlist Safe Free Tier',
        priceInCents: 0,
        currency: 'USD',
        totalCapacity: 3,
        soldQuantity: 1,
        reservedQuantity: 1,
        minPerOrder: 1,
        maxPerOrder: 2,
        status: TicketTierStatus.ACTIVE,
        waitlistEnabled: true,
      },
    });

    const offeredEntry = await prisma.ticketWaitlistEntry.create({
      data: {
        eventId: mainEvent.id,
        ticketTierId: wlTier.id,
        customerName: 'Existing Offer Holder',
        customerEmail: `offer_holder_${nanoid(6)}@example.com`,
        quantity: 1,
        status: WaitlistEntryStatus.OFFERED,
      },
    });

    const rawOfferToken = generateOfferToken();
    const existingOffer = await prisma.ticketWaitlistOffer.create({
      data: {
        entryId: offeredEntry.id,
        eventId: mainEvent.id,
        ticketTierId: wlTier.id,
        tokenHash: hashOfferToken(rawOfferToken),
        quantity: 1,
        status: WaitlistOfferStatus.PENDING,
        expiresAt: new Date(Date.now() + 25 * 60 * 1000),
      },
    });

    // Also add a WAITING entry behind them (1 ticket is still unreserved)
    const waitingEntry = await prisma.ticketWaitlistEntry.create({
      data: {
        eventId: mainEvent.id,
        ticketTierId: wlTier.id,
        customerName: 'Waiting Next',
        customerEmail: `waiting_next_${nanoid(6)}@example.com`,
        quantity: 1,
        status: WaitlistEntryStatus.WAITING,
      },
    });

    // Organizer manually marks this tier Sold Out
    const markRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${wlTier.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });
    expect(markRes.status).toBe(200);

    // 1) Existing offer and its reservation MUST remain intact and valid
    const offerAfterMark = await prisma.ticketWaitlistOffer.findUniqueOrThrow({
      where: { id: existingOffer.id },
    });
    expect(offerAfterMark.status).toBe(WaitlistOfferStatus.PENDING);

    const tierAfterMark = await prisma.ticketTier.findUniqueOrThrow({ where: { id: wlTier.id } });
    expect(tierAfterMark.reservedQuantity).toBe(1);

    const lookup = await lookupWaitlistOffer(rawOfferToken);
    expect(lookup.valid).toBe(true);

    // 2) New waitlist joins are blocked while manually sold out
    await expect(
      joinWaitlist({
        eventId: mainEvent.id,
        ticketTierId: wlTier.id,
        customerName: 'Late Joiner',
        customerEmail: `late_joiner_${nanoid(6)}@example.com`,
        quantity: 1,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'TIER_SOLD_OUT' });

    // 3) processWaitlistForTier MUST NOT generate a new offer for the WAITING entry while manually sold out
    const blockedAdvance = await processWaitlistForTier(wlTier.id);
    expect(blockedAdvance.offersCreated).toBe(0);
    const waitingStillWaiting = await prisma.ticketWaitlistEntry.findUniqueOrThrow({
      where: { id: waitingEntry.id },
    });
    expect(waitingStillWaiting.status).toBe(WaitlistEntryStatus.WAITING);

    // 4) Existing valid offer holder CAN still complete checkout using their valid offer token
    const claimResult = await createCheckoutSession({
      eventId: mainEvent.id,
      items: [{ ticketTierId: wlTier.id, quantity: 1 }],
      customerEmail: offeredEntry.customerEmail,
      customerName: offeredEntry.customerName,
      offerToken: rawOfferToken,
    });
    expect(claimResult.status).toBe(OrderStatus.COMPLETED);
    createdOrderIds.push(claimResult.orderId);

    const claimedOffer = await prisma.ticketWaitlistOffer.findUniqueOrThrow({
      where: { id: existingOffer.id },
    });
    expect(claimedOffer.status).toBe(WaitlistOfferStatus.ACCEPTED);

    // 5) Reopening the tier resumes waitlist advancement for the remaining 1 seat!
    const reopenRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${wlTier.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });
    expect(reopenRes.status).toBe(200);

    const promotedEntry = await prisma.ticketWaitlistEntry.findUniqueOrThrow({
      where: { id: waitingEntry.id },
    });
    expect(promotedEntry.status).toBe(WaitlistEntryStatus.OFFERED);
  });

  it('11. Event-wide manual sold-out and individual tier manual sold-out remain strictly independent', async () => {
    // 1. Mark Early Bird tier manually sold out
    const markTierRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierEarlyBird.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });
    expect(markTierRes.status).toBe(200);
    expect(markTierRes.body.data.tier.isManuallySoldOut).toBe(true);
    expect(markTierRes.body.data.event.isManuallySoldOut).toBe(false);

    // 2. Mark Entire Event manually sold out
    const markEventRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });
    expect(markEventRes.status).toBe(200);
    expect(markEventRes.body.data.event.isManuallySoldOut).toBe(true);
    expect(markEventRes.body.data.event.isSoldOut).toBe(true);

    // 3. Individual tier toggle (mark VIP sold out, then reopen VIP) MUST NOT clear event-wide manual sold out
    const markVipRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierVip.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: true });
    expect(markVipRes.status).toBe(200);
    expect(markVipRes.body.data.event.isManuallySoldOut).toBe(true);

    const reopenVipRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierVip.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });
    expect(reopenVipRes.status).toBe(200);
    expect(reopenVipRes.body.data.tier.isManuallySoldOut).toBe(false);
    expect(reopenVipRes.body.data.event.isManuallySoldOut).toBe(true);
    expect(reopenVipRes.body.data.event.isSoldOut).toBe(true);

    // 4. Reopen Entire Event MUST NOT clear Early Bird's individual manual sold-out flag
    const reopenEventRes = await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });
    expect(reopenEventRes.status).toBe(200);
    expect(reopenEventRes.body.data.event.isManuallySoldOut).toBe(false);
    expect(reopenEventRes.body.data.event.isSoldOut).toBe(false);

    const earlyBirdAfterEventReopen = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: tierEarlyBird.id },
    });
    expect(earlyBirdAfterEventReopen.isManuallySoldOut).toBe(true);

    // Clean up Early Bird flag
    await request(app)
      .post(`/api/organizer/events/${mainEvent.id}/tiers/${tierEarlyBird.id}/sold-out`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isManuallySoldOut: false });
  });
});
