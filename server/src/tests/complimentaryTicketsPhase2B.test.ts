import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EmailOutboxStatus,
  EmailOutboxType,
  EventCategory,
  EventStaffStatus,
  EventStatus,
  EventTeamRole,
  OrderStatus,
  PaymentProvider,
  Role,
  TeamMemberStatus,
  TicketStatus,
  TicketTierStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { stripe } from '../lib/stripe.js';
import { createSession } from '../lib/session.service.js';
import {
  EmailDeliveryError,
  renderOrderConfirmationEmail,
  resetEmailServiceTestOptions,
  resetSentOrderConfirmationEmails,
  sentOrderConfirmationEmails,
} from '../lib/email.service.js';
import * as emailServiceModule from '../lib/email.service.js';
import {
  buildOrderConfirmationSnapshot,
  dispatchEmailOutboxItemById,
} from '../modules/notifications/emailOutbox.service.js';
import { resetComplimentaryIssuanceRateLimits } from '../modules/organizer/complimentaryTickets.service.js';
import { createCheckoutSession } from '../modules/checkout/checkout.service.js';
import { DEFAULT_ADMIN_PERMISSIONS } from '../modules/eventTeam/eventTeam.permissions.js';

describe('Complimentary Tickets Phase 2B — Issuance, Auth, Concurrency & Email (PostgreSQL)', () => {
  const runId = `${Date.now()}_${nanoid(6)}`;
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];

  async function makeSessionAuth(userId: string) {
    const session = await createSession({
      userId,
      ipAddress: '127.0.0.1',
      userAgent: 'vitest-comp-2b',
    });
    return {
      cookie: `__Host-outside_sid=${session.rawCookieValue}`,
      csrf: session.csrfToken,
    };
  }

  let orgOwner: { id: string; email: string };
  let otherOrg: { id: string; email: string };
  let platformAdmin: { id: string; email: string };
  let teamAdminCanTickets: { id: string; email: string };
  let teamAdminNoTickets: { id: string; email: string };
  let teamHost: { id: string; email: string };
  let doorStaff: { id: string; email: string };
  let regularAttendee: { id: string; email: string };
  let unverifiedOrg: { id: string; email: string };
  let suspendedOrg: { id: string; email: string };

  let ownerAuth: { cookie: string; csrf: string };
  let otherOrgAuth: { cookie: string; csrf: string };
  let adminAuth: { cookie: string; csrf: string };
  let teamAdminCanTicketsAuth: { cookie: string; csrf: string };
  let teamAdminNoTicketsAuth: { cookie: string; csrf: string };
  let teamHostAuth: { cookie: string; csrf: string };
  let doorStaffAuth: { cookie: string; csrf: string };
  let attendeeAuth: { cookie: string; csrf: string };
  let unverifiedAuth: { cookie: string; csrf: string };
  let suspendedAuth: { cookie: string; csrf: string };

  let publishedEventId: string;
  let otherEventId: string;
  let draftEventId: string;
  let cancelledEventId: string;
  let endedEventId: string;

  let paidTierId: string;
  let freeTierId: string;
  let hiddenTierId: string;
  let pausedTierId: string;
  let soldOutTierId: string;
  let otherEventTierId: string;

  beforeAll(async () => {
    const createUser = async (data: {
      email: string;
      name: string;
      role: Role;
      status?: AccountStatus;
      emailVerified?: boolean;
      displayName?: string;
    }) => {
      const user = await prisma.user.create({
        data: {
          email: data.email,
          name: data.name,
          role: data.role,
          status: data.status ?? AccountStatus.ACTIVE,
          emailVerified: data.emailVerified ?? true,
          emailVerifiedAt: data.emailVerified === false ? null : new Date(),
          ...(data.displayName
            ? {
                organizer: {
                  create: {
                    displayName: data.displayName,
                    slug: `comp2b-${nanoid(8).toLowerCase()}`,
                  },
                },
              }
            : {}),
        },
        select: { id: true, email: true },
      });
      createdUserIds.push(user.id);
      return user;
    };

    orgOwner = await createUser({
      email: `comp2b_owner_${runId}@outside.vip`,
      name: 'Comp 2B Owner',
      role: Role.ORGANIZER,
      displayName: 'Outside Collective',
    });
    otherOrg = await createUser({
      email: `comp2b_other_${runId}@outside.vip`,
      name: 'Other Organizer',
      role: Role.ORGANIZER,
    });
    platformAdmin = await createUser({
      email: `comp2b_admin_${runId}@outside.vip`,
      name: 'Platform Admin',
      role: Role.ADMIN,
    });
    teamAdminCanTickets = await createUser({
      email: `comp2b_adm_tickets_${runId}@outside.vip`,
      name: 'Delegated Admin With Tickets',
      role: Role.ATTENDEE,
    });
    teamAdminNoTickets = await createUser({
      email: `comp2b_adm_notickets_${runId}@outside.vip`,
      name: 'Delegated Admin No Tickets',
      role: Role.ORGANIZER,
    });
    teamHost = await createUser({
      email: `comp2b_host_${runId}@outside.vip`,
      name: 'Event Host User',
      role: Role.ATTENDEE,
    });
    doorStaff = await createUser({
      email: `comp2b_staff_${runId}@outside.vip`,
      name: 'Door Scanner Staff',
      role: Role.ATTENDEE,
    });
    regularAttendee = await createUser({
      email: `comp2b_att_${runId}@outside.vip`,
      name: 'Regular Attendee',
      role: Role.ATTENDEE,
    });
    unverifiedOrg = await createUser({
      email: `comp2b_unverified_${runId}@outside.vip`,
      name: 'Unverified Organizer',
      role: Role.ORGANIZER,
      emailVerified: false,
    });
    suspendedOrg = await createUser({
      email: `comp2b_suspended_${runId}@outside.vip`,
      name: 'Suspended Organizer',
      role: Role.ORGANIZER,
      status: AccountStatus.SUSPENDED,
    });

    [
      ownerAuth,
      otherOrgAuth,
      adminAuth,
      teamAdminCanTicketsAuth,
      teamAdminNoTicketsAuth,
      teamHostAuth,
      doorStaffAuth,
      attendeeAuth,
      unverifiedAuth,
      suspendedAuth,
    ] = await Promise.all([
      makeSessionAuth(orgOwner.id),
      makeSessionAuth(otherOrg.id),
      makeSessionAuth(platformAdmin.id),
      makeSessionAuth(teamAdminCanTickets.id),
      makeSessionAuth(teamAdminNoTickets.id),
      makeSessionAuth(teamHost.id),
      makeSessionAuth(doorStaff.id),
      makeSessionAuth(regularAttendee.id),
      makeSessionAuth(unverifiedOrg.id),
      makeSessionAuth(suspendedOrg.id),
    ]);

    const now = Date.now();
    const publishedEvent = await prisma.event.create({
      data: {
        title: `Sunset Sessions ${runId}`,
        slug: `sunset-sessions-${runId}`.toLowerCase(),
        description: 'Phase 2B complimentary ticket test event',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://example.com/sunset.jpg',
        startAt: new Date(now + 7 * 86_400_000),
        endAt: new Date(now + 7 * 86_400_000 + 5 * 3_600_000),
        venueName: 'Rooftop Lounge',
        venueAddress: '500 Sound Ave',
        city: 'Austin',
        country: 'US',
        timezone: 'America/Chicago',
        status: EventStatus.PUBLISHED,
        organizerId: orgOwner.id,
        ticketTiers: {
          create: [
            {
              name: 'Paid General Admission',
              priceInCents: 5000,
              currency: 'USD',
              totalCapacity: 50,
              soldQuantity: 5,
              reservedQuantity: 2,
              status: TicketTierStatus.ACTIVE,
              isHidden: false,
              salesDisabled: false,
            },
            {
              name: 'Public Free RSVP',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 50,
              soldQuantity: 3,
              reservedQuantity: 0,
              status: TicketTierStatus.ACTIVE,
              isHidden: false,
              salesDisabled: false,
            },
            {
              name: 'Hidden VIP Comp Tier',
              priceInCents: 15000,
              currency: 'USD',
              totalCapacity: 25,
              soldQuantity: 0,
              reservedQuantity: 0,
              status: TicketTierStatus.HIDDEN,
              isHidden: true,
              salesDisabled: false,
            },
            {
              name: 'Paused Partner Comp Tier',
              priceInCents: 8000,
              currency: 'USD',
              totalCapacity: 25,
              soldQuantity: 0,
              reservedQuantity: 0,
              status: TicketTierStatus.PAUSED,
              isHidden: false,
              salesDisabled: true,
            },
            {
              name: 'Sold Out Tier',
              priceInCents: 2500,
              currency: 'USD',
              totalCapacity: 20,
              soldQuantity: 20,
              reservedQuantity: 0,
              status: TicketTierStatus.SOLD_OUT,
              isHidden: false,
              salesDisabled: false,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });

    publishedEventId = publishedEvent.id;
    createdEventIds.push(publishedEventId);
    paidTierId = publishedEvent.ticketTiers.find((t) => t.name === 'Paid General Admission')!.id;
    freeTierId = publishedEvent.ticketTiers.find((t) => t.name === 'Public Free RSVP')!.id;
    hiddenTierId = publishedEvent.ticketTiers.find((t) => t.name === 'Hidden VIP Comp Tier')!.id;
    pausedTierId = publishedEvent.ticketTiers.find((t) => t.name === 'Paused Partner Comp Tier')!.id;
    soldOutTierId = publishedEvent.ticketTiers.find((t) => t.name === 'Sold Out Tier')!.id;

    // Assign team roles on publishedEvent
    await prisma.eventTeamMember.createMany({
      data: [
        {
          eventId: publishedEventId,
          userId: teamAdminCanTickets.id,
          role: EventTeamRole.ADMIN,
          status: TeamMemberStatus.ACTIVE,
          invitedById: orgOwner.id,
          permissions: { ...DEFAULT_ADMIN_PERMISSIONS, canManageTickets: true, canViewOrders: true },
        },
        {
          eventId: publishedEventId,
          userId: teamAdminNoTickets.id,
          role: EventTeamRole.ADMIN,
          status: TeamMemberStatus.ACTIVE,
          invitedById: orgOwner.id,
          permissions: { ...DEFAULT_ADMIN_PERMISSIONS, canManageTickets: false, canViewOrders: true },
        },
        {
          eventId: publishedEventId,
          userId: teamHost.id,
          role: EventTeamRole.HOST,
          status: TeamMemberStatus.ACTIVE,
          invitedById: orgOwner.id,
          permissions: null,
        },
      ],
    });

    await prisma.eventStaff.createMany({
      data: [
        {
          eventId: publishedEventId,
          userId: doorStaff.id,
          email: doorStaff.email,
          assignedByUserId: orgOwner.id,
          status: EventStaffStatus.ACTIVE,
        },
      ],
    });

    const [otherEv, draftEv, cancelledEv, endedEv] = await Promise.all([
      prisma.event.create({
        data: {
          title: `Other Event ${runId}`,
          slug: `other-event-${runId}`.toLowerCase(),
          description: 'Belongs to another organizer',
          category: EventCategory.MUSIC,
          coverImageUrl: 'https://example.com/other.jpg',
          startAt: new Date(now + 8 * 86_400_000),
          endAt: new Date(now + 8 * 86_400_000 + 3_600_000),
          venueName: 'Club B',
          venueAddress: '200 Other St',
          city: 'Austin',
          country: 'US',
          timezone: 'America/Chicago',
          status: EventStatus.PUBLISHED,
          organizerId: otherOrg.id,
          ticketTiers: {
            create: [
              {
                name: 'Other GA',
                priceInCents: 2000,
                currency: 'USD',
                totalCapacity: 50,
                status: TicketTierStatus.ACTIVE,
              },
            ],
          },
        },
        include: { ticketTiers: true },
      }),
      prisma.event.create({
        data: {
          title: `Draft Event ${runId}`,
          slug: `draft-event-${runId}`.toLowerCase(),
          description: 'Draft state',
          category: EventCategory.MUSIC,
          coverImageUrl: 'https://example.com/draft.jpg',
          startAt: new Date(now + 9 * 86_400_000),
          endAt: new Date(now + 9 * 86_400_000 + 3_600_000),
          venueName: 'Studio',
          venueAddress: '300 Draft Rd',
          city: 'Austin',
          country: 'US',
          timezone: 'America/Chicago',
          status: EventStatus.DRAFT,
          organizerId: orgOwner.id,
          ticketTiers: {
            create: [{ name: 'Draft GA', priceInCents: 1000, currency: 'USD', totalCapacity: 20 }],
          },
        },
      }),
      prisma.event.create({
        data: {
          title: `Cancelled Event ${runId}`,
          slug: `cancelled-event-${runId}`.toLowerCase(),
          description: 'Cancelled state',
          category: EventCategory.MUSIC,
          coverImageUrl: 'https://example.com/cancelled.jpg',
          startAt: new Date(now + 10 * 86_400_000),
          endAt: new Date(now + 10 * 86_400_000 + 3_600_000),
          venueName: 'Cancelled Hall',
          venueAddress: '400 Cancel St',
          city: 'Austin',
          country: 'US',
          timezone: 'America/Chicago',
          status: EventStatus.CANCELLED,
          organizerId: orgOwner.id,
          ticketTiers: {
            create: [{ name: 'Cancelled GA', priceInCents: 1000, currency: 'USD', totalCapacity: 20 }],
          },
        },
      }),
      prisma.event.create({
        data: {
          title: `Ended Event ${runId}`,
          slug: `ended-event-${runId}`.toLowerCase(),
          description: 'Already ended',
          category: EventCategory.MUSIC,
          coverImageUrl: 'https://example.com/ended.jpg',
          startAt: new Date(now - 2 * 86_400_000),
          endAt: new Date(now - 86_400_000),
          venueName: 'Past Venue',
          venueAddress: '500 Past Way',
          city: 'Austin',
          country: 'US',
          timezone: 'America/Chicago',
          status: EventStatus.PUBLISHED,
          organizerId: orgOwner.id,
          ticketTiers: {
            create: [{ name: 'Past GA', priceInCents: 1000, currency: 'USD', totalCapacity: 20 }],
          },
        },
      }),
    ]);

    otherEventId = otherEv.id;
    otherEventTierId = otherEv.ticketTiers[0].id;
    draftEventId = draftEv.id;
    cancelledEventId = cancelledEv.id;
    endedEventId = endedEv.id;
    createdEventIds.push(otherEventId, draftEventId, cancelledEventId, endedEventId);
  });

  beforeEach(async () => {
    resetSentOrderConfirmationEmails();
    resetEmailServiceTestOptions();
    await resetComplimentaryIssuanceRateLimits();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      const eventOrders = await prisma.order.findMany({
        where: { eventId: { in: createdEventIds } },
        select: { id: true },
      });
      for (const o of eventOrders) {
        if (!createdOrderIds.includes(o.id)) createdOrderIds.push(o.id);
      }
    }

    if (createdOrderIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.checkInLog.deleteMany({ where: { ticket: { orderId: { in: createdOrderIds } } } });
      await prisma.financialLedgerEntry.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.paymentTransaction.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.ticket.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    }

    if (createdEventIds.length > 0) {
      await prisma.eventStaff.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }

    if (createdUserIds.length > 0) {
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('1. enforces strict event & role authorization (owner, ADMIN, delegated canManageTickets succeed; HOST, EventStaff, unverified, suspended, unrelated denied)', async () => {
    const basePayload = (tag: string, tierId = paidTierId) => ({
      ticketTierId: tierId,
      recipientName: `Guest ${tag}`,
      recipientEmail: `guest_${tag}_${runId}@outside.vip`,
      complimentaryNote: 'VIP',
      quantity: 1,
    });

    // Unauthenticated -> 401
    const unauthRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .send(basePayload('unauth'));
    expect(unauthRes.status).toBe(401);

    // Owner -> 201
    const ownerRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .send(basePayload('owner'));
    expect(ownerRes.status).toBe(201);
    expect(ownerRes.body.data.order.issuedByUserId).toBe(orgOwner.id);

    // Platform ADMIN -> 201
    const adminRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', adminAuth.cookie)
      .set('X-CSRF-Token', adminAuth.csrf)
      .send(basePayload('admin'));
    expect(adminRes.status).toBe(201);
    expect(adminRes.body.data.order.issuedByUserId).toBe(platformAdmin.id);

    // Delegated team ADMIN with canManageTickets: true (even with global ATTENDEE role) -> 201
    const delegatedAllowedRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', teamAdminCanTicketsAuth.cookie)
      .set('X-CSRF-Token', teamAdminCanTicketsAuth.csrf)
      .send(basePayload('delegated_ok'));
    expect(delegatedAllowedRes.status).toBe(201);
    expect(delegatedAllowedRes.body.data.order.issuedByUserId).toBe(teamAdminCanTickets.id);

    // Delegated team ADMIN with canManageTickets: false -> 403
    const delegatedDeniedRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', teamAdminNoTicketsAuth.cookie)
      .set('X-CSRF-Token', teamAdminNoTicketsAuth.csrf)
      .send(basePayload('delegated_no'));
    expect(delegatedDeniedRes.status).toBe(403);

    // HOST -> 403
    const hostRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', teamHostAuth.cookie)
      .set('X-CSRF-Token', teamHostAuth.csrf)
      .send(basePayload('host'));
    expect(hostRes.status).toBe(403);

    // EventStaff (door scanner) -> 403
    const staffRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', doorStaffAuth.cookie)
      .set('X-CSRF-Token', doorStaffAuth.csrf)
      .send(basePayload('staff'));
    expect(staffRes.status).toBe(403);

    // Unrelated organizer -> 403
    const unrelatedRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', otherOrgAuth.cookie)
      .set('X-CSRF-Token', otherOrgAuth.csrf)
      .send(basePayload('other_org'));
    expect(unrelatedRes.status).toBe(403);

    // Regular attendee -> 403
    const attendeeRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', attendeeAuth.cookie)
      .set('X-CSRF-Token', attendeeAuth.csrf)
      .send(basePayload('attendee'));
    expect(attendeeRes.status).toBe(403);

    // Unverified organizer -> 403 (even on owned or assigned event)
    await prisma.eventTeamMember.create({
      data: {
        eventId: publishedEventId,
        userId: unverifiedOrg.id,
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        invitedById: orgOwner.id,
        permissions: { ...DEFAULT_ADMIN_PERMISSIONS, canManageTickets: true },
      },
    });
    const unverifiedRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', unverifiedAuth.cookie)
      .set('X-CSRF-Token', unverifiedAuth.csrf)
      .send(basePayload('unverified'));
    expect(unverifiedRes.status).toBe(403);

    // Suspended organizer -> 403
    await prisma.eventTeamMember.create({
      data: {
        eventId: publishedEventId,
        userId: suspendedOrg.id,
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        invitedById: orgOwner.id,
        permissions: { ...DEFAULT_ADMIN_PERMISSIONS, canManageTickets: true },
      },
    });
    const suspendedRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', suspendedAuth.cookie)
      .set('X-CSRF-Token', suspendedAuth.csrf)
      .send(basePayload('suspended'));
    expect(suspendedRes.status).toBe(403);
  });

  it('2. issues $0 comp tickets on paid, free, hidden, and paused tiers with QR tokens, rejects invalid event/tier states, and writes zero Stripe/ledger rows', async () => {
    const stripePiSpy = vi.spyOn(stripe.paymentIntents, 'create');

    // Paid tier ($50) -> $0 comp with quantity=2, preserved hidden/paused/paid flags
    const paidCompRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .send({
        ticketTierId: paidTierId,
        recipientName: 'Headline Artist',
        recipientEmail: `  ARTIST_${runId}@outside.vip `,
        complimentaryNote: 'Performer',
        quantity: 2,
      });

    expect(paidCompRes.status).toBe(201);
    const { order: issuedOrder, tickets: issuedTickets, enqueuedEmail } = paidCompRes.body.data;
    expect(enqueuedEmail).toBe(true);
    expect(issuedOrder.isComplimentary).toBe(true);
    expect(issuedOrder.issuedByUserId).toBe(orgOwner.id);
    expect(issuedOrder.complimentaryNote).toBe('Performer');
    expect(issuedOrder.paymentProvider).toBe(PaymentProvider.FREE);
    expect(issuedOrder.totalInCents).toBe(0);
    expect(issuedOrder.platformFeeInCents).toBe(0);
    expect(issuedOrder.organizerNetInCents).toBe(0);
    expect(issuedOrder.recipientEmail).toBe(`artist_${runId}@outside.vip`.toLowerCase());
    expect(issuedTickets).toHaveLength(2);
    for (const t of issuedTickets) {
      expect(t.status).toBe(TicketStatus.ISSUED);
      expect(t.ticketToken).toMatch(/^tkt_sec_/);
    }

    const dbOrder = await prisma.order.findUniqueOrThrow({
      where: { id: issuedOrder.id },
      include: { items: true, tickets: true, transactions: true, ledgerEntries: true },
    });
    expect(dbOrder.paymentReference).toBeNull();
    expect(dbOrder.items[0].unitPriceInCents).toBe(0);
    expect(dbOrder.items[0].subtotalInCents).toBe(0);
    expect(dbOrder.items[0].quantity).toBe(2);
    expect(dbOrder.transactions).toHaveLength(0);
    expect(dbOrder.ledgerEntries).toHaveLength(0);
    expect(stripePiSpy).not.toHaveBeenCalled();

    const orgBalance = await prisma.organizerBalance.findUnique({ where: { userId: orgOwner.id } });
    expect(orgBalance).toBeNull();

    // Free, Hidden, and Paused tiers all succeed without modifying tier visibility/sales state
    for (const [tierId, note] of [
      [freeTierId, 'Community Guest'],
      [hiddenTierId, 'VIP Sponsor'],
      [pausedTierId, 'Press'],
    ] as const) {
      const r = await request(app)
        .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
        .set('Cookie', ownerAuth.cookie)
        .set('X-CSRF-Token', ownerAuth.csrf)
        .send({
          ticketTierId: tierId,
          recipientName: `Guest ${note}`,
          recipientEmail: `guest_${tierId.slice(0, 6)}_${runId}@outside.vip`,
          complimentaryNote: note,
          quantity: 1,
        });
      expect(r.status).toBe(201);
    }

    const hiddenAfter = await prisma.ticketTier.findUniqueOrThrow({ where: { id: hiddenTierId } });
    expect(hiddenAfter.status).toBe(TicketTierStatus.HIDDEN);
    expect(hiddenAfter.isHidden).toBe(true);
    expect(hiddenAfter.soldQuantity).toBe(1);

    const pausedAfter = await prisma.ticketTier.findUniqueOrThrow({ where: { id: pausedTierId } });
    expect(pausedAfter.status).toBe(TicketTierStatus.PAUSED);
    expect(pausedAfter.salesDisabled).toBe(true);
    expect(pausedAfter.soldQuantity).toBe(1);

    // Reject sold-out tier -> 409
    const soldOutTierRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .send({
        ticketTierId: soldOutTierId,
        recipientName: 'Nope',
        recipientEmail: `nope_${runId}@outside.vip`,
        complimentaryNote: 'Sponsor',
      });
    expect(soldOutTierRes.status).toBe(409);

    // Reject tier belonging to another event -> 404
    const wrongTierRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .send({
        ticketTierId: otherEventTierId,
        recipientName: 'Cross Event',
        recipientEmail: `cross_${runId}@outside.vip`,
        complimentaryNote: 'Sponsor',
      });
    expect(wrongTierRes.status).toBe(404);

    // Reject draft, cancelled, and ended events -> 409
    for (const badEventId of [draftEventId, cancelledEventId, endedEventId]) {
      const tier = await prisma.ticketTier.findFirstOrThrow({ where: { eventId: badEventId } });
      const badEvRes = await request(app)
        .post(`/api/organizer/events/${badEventId}/complimentary-tickets`)
        .set('Cookie', ownerAuth.cookie)
        .set('X-CSRF-Token', ownerAuth.csrf)
        .send({
          ticketTierId: tier.id,
          recipientName: 'Blocked',
          recipientEmail: `blocked_${runId}@outside.vip`,
          complimentaryNote: 'VIP',
        });
      expect(badEvRes.status).toBe(409);
    }

    // Serializer check: GET /api/organizer/orders exposes isComplimentary, issuedByUserId, complimentaryNote
    const orgOrdersRes = await request(app)
      .get(`/api/organizer/orders?eventId=${publishedEventId}&limit=50`)
      .set('Cookie', ownerAuth.cookie);
    expect(orgOrdersRes.status).toBe(200);
    const matchedComp = orgOrdersRes.body.data.orders.find((o: any) => o.id === issuedOrder.id);
    expect(matchedComp).toBeDefined();
    expect(matchedComp.isComplimentary).toBe(true);
    expect(matchedComp.issuedByUserId).toBe(orgOwner.id);
    expect(matchedComp.complimentaryNote).toBe('Performer');
    expect(matchedComp.paymentStatus).toBe('COMPLIMENTARY');
  });

  it('3. enforces capacity bounds, preserves reservedQuantity, and prevents oversell under concurrent comp + checkout races', async () => {
    const tightTier = await prisma.ticketTier.create({
      data: {
        eventId: publishedEventId,
        name: `Tight Capacity Free Tier ${runId}`,
        priceInCents: 0,
        currency: 'USD',
        totalCapacity: 10,
        soldQuantity: 5,
        reservedQuantity: 2, // Only 3 spots left (10 - 5 - 2 = 3)
        status: TicketTierStatus.ACTIVE,
        isHidden: false,
        salesDisabled: false,
      },
    });

    // Requesting 4 when 3 left -> 409
    const overRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .send({
        ticketTierId: tightTier.id,
        recipientName: 'Too Many',
        recipientEmail: `over_${runId}@outside.vip`,
        complimentaryNote: 'Partner',
        quantity: 4,
      });
    expect(overRes.status).toBe(409);
    expect(overRes.body.error.code).toBe('INSUFFICIENT_TIER_CAPACITY');

    // Race 3 requests of quantity=2 simultaneously (only 3 left -> at most 1 can win, reservedQuantity stays 2!)
    const concurrentComps = await Promise.all(
      [1, 2, 3].map((idx) =>
        request(app)
          .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
          .set('Cookie', ownerAuth.cookie)
          .set('X-CSRF-Token', ownerAuth.csrf)
          .send({
            ticketTierId: tightTier.id,
            recipientName: `Race Comp ${idx}`,
            recipientEmail: `race_comp_${idx}_${runId}@outside.vip`,
            complimentaryNote: 'VIP',
            quantity: 2,
          })
      )
    );
    const compWins = concurrentComps.filter((r) => r.status === 201);
    const compConflicts = concurrentComps.filter((r) => r.status === 409);
    expect(compWins).toHaveLength(1);
    expect(compConflicts).toHaveLength(2);

    // Remaining capacity is now 1 (10 - 7 - 2 = 1). Race public free checkout (qty=1) vs comp (qty=1)
    const [publicRace, compRace] = await Promise.all([
      createCheckoutSession({
        eventId: publishedEventId,
        items: [{ ticketTierId: tightTier.id, quantity: 1 }],
        customerEmail: `pub_race_${runId}@outside.vip`,
        customerName: 'Public Race Buyer',
        idempotencyKey: `pub-race-${runId}`,
      }).then(
        () => ({ ok: true as const }),
        (err) => ({ ok: false as const, err })
      ),
      request(app)
        .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
        .set('Cookie', ownerAuth.cookie)
        .set('X-CSRF-Token', ownerAuth.csrf)
        .send({
          ticketTierId: tightTier.id,
          recipientName: 'Final Spot Comp',
          recipientEmail: `final_comp_${runId}@outside.vip`,
          complimentaryNote: 'Press',
          quantity: 1,
        }),
    ]);

    const winnersCount = (publicRace.ok ? 1 : 0) + (compRace.status === 201 ? 1 : 0);
    expect(winnersCount).toBe(1);

    const finalTier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tightTier.id } });
    expect(finalTier.soldQuantity).toBe(8);
    expect(finalTier.reservedQuantity).toBe(2);
    expect(finalTier.soldQuantity + finalTier.reservedQuantity).toBe(finalTier.totalCapacity);
  });

  it('4. enforces issuer/event-scoped idempotency, payload conflict detection, input validation, and rate limiting', async () => {
    const sharedKey = `idem-shared-${nanoid(10)}`;
    const beforeSold = (await prisma.ticketTier.findUniqueOrThrow({ where: { id: paidTierId } })).soldQuantity;

    const first = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .set('Idempotency-Key', sharedKey)
      .send({
        ticketTierId: paidTierId,
        recipientName: 'Idem Guest',
        recipientEmail: `idem_${runId}@outside.vip`,
        complimentaryNote: 'Sponsor',
        quantity: 2,
      });
    expect(first.status).toBe(201);
    expect(first.body.data.replayed).toBe(false);

    // Exact retry -> 200 replayed: true, same order & tickets, soldQuantity unchanged
    const replay = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .set('Idempotency-Key', sharedKey)
      .send({
        ticketTierId: paidTierId,
        recipientName: 'Idem Guest',
        recipientEmail: `idem_${runId}@outside.vip`,
        complimentaryNote: 'Sponsor',
        quantity: 2,
      });
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.order.id).toBe(first.body.data.order.id);
    expect(replay.body.data.tickets).toHaveLength(2);

    const afterSold = (await prisma.ticketTier.findUniqueOrThrow({ where: { id: paidTierId } })).soldQuantity;
    expect(afterSold).toBe(beforeSold + 2);

    // Different payload with same Idempotency-Key -> 409
    const conflict = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .set('Idempotency-Key', sharedKey)
      .send({
        ticketTierId: paidTierId,
        recipientName: 'Different Guest',
        recipientEmail: `diff_${runId}@outside.vip`,
        complimentaryNote: 'Sponsor',
        quantity: 2,
      });
    expect(conflict.status).toBe(409);

    // Different issuer (platformAdmin) with same raw Idempotency-Key succeeds independently -> 201
    const otherIssuerSameKey = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', adminAuth.cookie)
      .set('X-CSRF-Token', adminAuth.csrf)
      .set('Idempotency-Key', sharedKey)
      .send({
        ticketTierId: paidTierId,
        recipientName: 'Admin Comp Guest',
        recipientEmail: `adm_idem_${runId}@outside.vip`,
        complimentaryNote: 'Partner',
        quantity: 1,
      });
    expect(otherIssuerSameKey.status).toBe(201);
    expect(otherIssuerSameKey.body.data.order.id).not.toBe(first.body.data.order.id);

    // Input validation failures: bad quantity, email, CRLF injection, blank note
    for (const badBody of [
      { ticketTierId: paidTierId, recipientName: 'Ok', recipientEmail: 'ok@outside.vip', complimentaryNote: 'VIP', quantity: 0 },
      { ticketTierId: paidTierId, recipientName: 'Ok', recipientEmail: 'ok@outside.vip', complimentaryNote: 'VIP', quantity: 11 },
      { ticketTierId: paidTierId, recipientName: 'Bad\r\nHeader', recipientEmail: 'ok@outside.vip', complimentaryNote: 'VIP', quantity: 1 },
      { ticketTierId: paidTierId, recipientName: 'Ok', recipientEmail: 'not-an-email', complimentaryNote: 'VIP', quantity: 1 },
      { ticketTierId: paidTierId, recipientName: 'Ok', recipientEmail: 'ok@outside.vip', complimentaryNote: 'X', quantity: 1 },
    ]) {
      const badRes = await request(app)
        .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
        .set('Cookie', ownerAuth.cookie)
        .set('X-CSRF-Token', ownerAuth.csrf)
        .send(badBody);
      expect(badRes.status).toBe(400);
    }

    // Rate limit enforcement: 30 requests allowed per user window, 31st rejected with 429
    await resetComplimentaryIssuanceRateLimits();
    for (let i = 0; i < 30; i++) {
      const okRes = await request(app)
        .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
        .set('Cookie', teamAdminCanTicketsAuth.cookie)
        .set('X-CSRF-Token', teamAdminCanTicketsAuth.csrf)
        .send({
          ticketTierId: freeTierId,
          recipientName: `Rate User ${i}`,
          recipientEmail: `rate_${i}_${runId}@outside.vip`,
          complimentaryNote: 'VIP',
          quantity: 1,
        });
      expect(okRes.status).toBe(201);
    }

    const rateBlocked = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', teamAdminCanTicketsAuth.cookie)
      .set('X-CSRF-Token', teamAdminCanTicketsAuth.csrf)
      .send({
        ticketTierId: freeTierId,
        recipientName: 'Rate Blocked',
        recipientEmail: `rate_blocked_${runId}@outside.vip`,
        complimentaryNote: 'VIP',
        quantity: 1,
      });
    expect(rateBlocked.status).toBe(429);
    expect(rateBlocked.body.error.code).toBe('COMPLIMENTARY_RATE_LIMIT');
  });

  it('5. renders complimentary-specific confirmation emails atomically, leaves ordinary emails unchanged, and tolerates email delivery failures without rolling back issuance', async () => {
    // 1. Issue comp ticket on a $50 paid tier -> verify EmailOutbox row + rendered email copy
    const res = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .send({
        ticketTierId: paidTierId,
        recipientName: 'Media Reviewer',
        recipientEmail: `media_${runId}@outside.vip`,
        complimentaryNote: 'Press',
        quantity: 1,
      });
    expect(res.status).toBe(201);
    const issuedOrderId = res.body.data.order.id;

    const outboxRow = await prisma.emailOutbox.findFirstOrThrow({
      where: { orderId: issuedOrderId, type: EmailOutboxType.ORDER_CONFIRMATION },
    });
    expect(outboxRow.status).toBe(EmailOutboxStatus.PENDING);
    expect((outboxRow.contentSnapshot as any).isComplimentary).toBe(true);
    expect((outboxRow.contentSnapshot as any).complimentaryNote).toBe('Press');
    expect((outboxRow.contentSnapshot as any).totalInCents).toBe(0);

    await dispatchEmailOutboxItemById(outboxRow.id);

    const sentComp = sentOrderConfirmationEmails.find(
      (m) => m.orderNumber === res.body.data.order.orderNumber
    );
    expect(sentComp).toBeDefined();
    expect(sentComp!.subject).toContain('complimentary');
    expect(sentComp!.text).toContain('issued 1 complimentary ticket by Outside Collective');
    expect(sentComp!.text).toContain('Amount Paid: $0.00 (Complimentary)');
    expect(sentComp!.text).toContain('Issued Date:');
    expect(sentComp!.text).toContain('Pass Type: Press');
    expect(sentComp!.text).not.toContain('Thank you for purchasing');
    expect(sentComp!.text).not.toContain('Total Paid:');
    expect(sentComp!.html).toContain('Complimentary');
    expect(sentComp!.html).toContain('Amount Paid');
    expect(sentComp!.html).not.toContain('your purchase of');

    // 2. Organizer single-ticket recovery resend preserves complimentary $0 wording
    const resendRes = await request(app)
      .post(`/api/organizer/orders/${issuedOrderId}/tickets/${res.body.data.tickets[0].id}/resend`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .send({});
    expect(resendRes.status).toBe(200);
    const latestCompRecovery = sentOrderConfirmationEmails[sentOrderConfirmationEmails.length - 1];
    expect(latestCompRecovery.subject).toContain('complimentary ticket');
    expect(latestCompRecovery.text).toContain('Amount Paid: $0.00 (Complimentary)');

    // 3. Ordinary paid & public-free confirmation wording remains completely unchanged
    const ordinarySnapshot = buildOrderConfirmationSnapshot({
      id: 'ord_ordinary_render_check',
      orderNumber: 'OUT-2026-999111222',
      customerEmail: 'buyer@outside.vip',
      customerName: 'Regular Buyer',
      totalInCents: 0,
      currency: 'USD',
      isComplimentary: false,
      createdAt: new Date('2026-12-01T12:00:00Z'),
      event: {
        title: 'Standard Free Night',
        startAt: new Date('2026-12-20T20:00:00Z'),
        endAt: new Date('2026-12-20T23:00:00Z'),
        timezone: 'UTC',
        venueName: 'Club A',
        venueAddress: '1 Main St',
        city: 'Austin',
        country: 'US',
      },
      items: [
        {
          quantity: 1,
          unitPriceInCents: 0,
          subtotalInCents: 0,
          ticketTier: { name: 'Free RSVP', currency: 'USD', validityStartAt: null, validityEndAt: null },
        },
      ],
    });
    const ordinaryRendered = renderOrderConfirmationEmail({
      to: 'buyer@outside.vip',
      snapshot: ordinarySnapshot,
      ticketAccessUrl: 'https://outside.vip/orders/OUT-2026-999111222?token=tok',
    });
    expect(ordinaryRendered.subject).toBe('Your tickets for Standard Free Night — Order #OUT-2026-999111222');
    expect(ordinaryRendered.text).toContain('Thank you for purchasing 1 ticket');
    expect(ordinaryRendered.text).toContain('Purchase Date:');
    expect(ordinaryRendered.text).toContain('Total Paid: $0.00');
    expect(ordinaryRendered.text).not.toContain('complimentary');

    // 4. Outbox delivery failure does NOT roll back committed complimentary issuance
    const failSpy = vi.spyOn(emailServiceModule, 'sendOrderConfirmationEmail').mockRejectedValueOnce(
      new EmailDeliveryError('Transient provider outage', {
        code: 'EMAIL_PROVIDER_SERVER_ERROR',
        providerStatusCode: 500,
        retryable: true,
      })
    );

    const resilientRes = await request(app)
      .post(`/api/organizer/events/${publishedEventId}/complimentary-tickets`)
      .set('Cookie', ownerAuth.cookie)
      .set('X-CSRF-Token', ownerAuth.csrf)
      .send({
        ticketTierId: paidTierId,
        recipientName: 'Outage Survivor',
        recipientEmail: `outage_${runId}@outside.vip`,
        complimentaryNote: 'Partner',
        quantity: 1,
      });
    expect(resilientRes.status).toBe(201);

    const resilientOutbox = await prisma.emailOutbox.findFirstOrThrow({
      where: { orderId: resilientRes.body.data.order.id, type: EmailOutboxType.ORDER_CONFIRMATION },
    });
    const failedOutcome = await dispatchEmailOutboxItemById(resilientOutbox.id);
    expect(failedOutcome).toBe('retried');
    expect(failSpy).toHaveBeenCalledTimes(1);

    const committedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: resilientRes.body.data.order.id },
      include: { tickets: true, emailOutbox: true },
    });
    expect(committedOrder.status).toBe(OrderStatus.COMPLETED);
    expect(committedOrder.tickets).toHaveLength(1);
    expect(committedOrder.tickets[0].status).toBe(TicketStatus.ISSUED);
    expect(committedOrder.emailOutbox[0].status).toBe(EmailOutboxStatus.PENDING);
    expect(committedOrder.emailOutbox[0].attempts).toBe(1);
  });
});
