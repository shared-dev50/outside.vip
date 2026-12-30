import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EventStaffStatus,
  EventStatus,
  EventTeamRole,
  OrderStatus,
  PaymentProvider,
  PaymentStatus,
  Role,
  TeamMemberStatus,
  TicketStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { getRedisClient } from '../lib/redis.js';
import {
  SESSION_COOKIE_NAME,
  SESSION_PREFIX,
  createSession,
  revokeSession,
} from '../lib/session.service.js';
import { adminRouter } from '../modules/admin/admin.routes.js';

function signAuthToken(params: {
  userId: string;
  email: string;
  role: Role;
  emailVerified?: boolean;
  status?: AccountStatus;
}): string {
  return jwt.sign(
    {
      userId: params.userId,
      email: params.email,
      role: params.role,
      emailVerified: params.emailVerified ?? true,
      status: params.status ?? AccountStatus.ACTIVE,
    },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

function collectObjectKeysDeep(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectObjectKeysDeep(item, keys);
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      keys.add(k);
      collectObjectKeysDeep(v, keys);
    }
  }
  return keys;
}

describe('Organizer Orders (Paid Default, Attendance Totals & Individual Check-In) + Platform Admin Orders Filtering', () => {
  const runTag = `org_ord_ci_${Date.now()}_${nanoid(6).toLowerCase()}`;

  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdTierIds: string[] = [];
  const createdOrderIds: string[] = [];

  let organizerUserId = '';
  let organizerToken = '';
  let unverifiedOrganizerToken = '';
  let otherOrganizerToken = '';
  let teamAdminToken = '';
  let doorStaffUserId = '';
  let doorStaffToken = '';
  let attendeeToken = '';
  let platformAdminToken = '';

  let eventMainId = '';
  let eventCancelledId = '';
  let eventDraftId = '';
  let tierGeneralId = '';
  let tierFutureValidId = '';
  let tierExpiredValidId = '';
  let tierFreeId = '';
  let tierCancelledEventId = '';
  let tierDraftEventId = '';

  let paidSingleOrderId = '';
  let paidSingleTicketId = '';
  let paidSingleTicketToken = '';

  let paidMultiOrderId = '';
  let paidMultiTicket1Id = '';
  let paidMultiTicket1Token = '';
  let paidMultiTicket2Id = '';
  let paidMultiTicket2Token = '';

  let paidTeamCheckInOrderId = '';
  let paidTeamCheckInTicketId = '';

  let paidPartialRefundOrderId = '';
  let paidPartialRefundIssuedTicketId = '';
  let paidPartialRefundRefundedTicketId = '';
  let paidPartialRefundPendingTicketId = '';

  let paidConcurrencyOrderId = '';
  let paidConcurrencyTicketId = '';

  let paidValidityOrderId = '';
  let futureValidityTicketId = '';
  let expiredValidityTicketId = '';

  let freeOrderId = '';
  let complimentaryOrderId = '';
  let pendingOrderId = '';
  let pendingOrderTicketId = '';
  let expiredOrderId = '';
  let cancelledOrderId = '';
  let cancelledOrderTicketId = '';
  let refundedOrderId = '';
  let cancelledEventOrderId = '';
  let cancelledEventTicketId = '';
  let draftEventOrderId = '';
  let draftEventTicketId = '';

  async function createOrderFixture(opts: {
    key: string;
    eventId: string;
    customerName: string;
    customerEmail: string;
    totalInCents: number;
    platformFeeInCents?: number;
    organizerNetInCents?: number;
    status: OrderStatus;
    paymentProvider: PaymentProvider;
    isComplimentary?: boolean;
    paymentReference?: string;
    txStatus?: PaymentStatus;
    tickets?: Array<{
      ticketTierId: string;
      attendeeName: string;
      attendeeEmail: string;
      ticketToken: string;
      status: TicketStatus;
      checkedInAt?: Date;
      checkedInByUserId?: string;
    }>;
  }) {
    const order = await prisma.order.create({
      data: {
        orderNumber: `ORD-${runTag}-${opts.key.toUpperCase()}`,
        idempotencyKey: `idem_${runTag}_${opts.key}`,
        eventId: opts.eventId,
        customerName: opts.customerName,
        customerEmail: opts.customerEmail,
        totalInCents: opts.totalInCents,
        platformFeeInCents: opts.platformFeeInCents ?? 0,
        organizerNetInCents: opts.organizerNetInCents ?? opts.totalInCents,
        currency: 'USD',
        status: opts.status,
        paymentProvider: opts.paymentProvider,
        isComplimentary: opts.isComplimentary ?? false,
        paymentReference: opts.paymentReference ?? null,
        orderAccessToken: `oat_${runTag}_${opts.key}`,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        ...(opts.tickets && opts.tickets.length > 0
          ? {
              tickets: {
                create: opts.tickets.map((t) => ({
                  eventId: opts.eventId,
                  ticketTierId: t.ticketTierId,
                  attendeeName: t.attendeeName,
                  attendeeEmail: t.attendeeEmail,
                  ticketToken: t.ticketToken,
                  status: t.status,
                  checkedInAt: t.checkedInAt ?? null,
                  checkedInByUserId: t.checkedInByUserId ?? null,
                })),
              },
            }
          : {}),
        ...(opts.txStatus
          ? {
              transactions: {
                create: [
                  {
                    provider: opts.paymentProvider,
                    providerTransactionId: `tx_${runTag}_${opts.key}`,
                    amountInCents: opts.totalInCents,
                    currency: 'USD',
                    status: opts.txStatus,
                  },
                ],
              },
            }
          : {}),
      },
      include: { tickets: { orderBy: { createdAt: 'asc' } } },
    });
    createdOrderIds.push(order.id);
    return order;
  }

  beforeAll(async () => {
    const createUser = async (opts: {
      suffix: string;
      role: Role;
      emailVerified?: boolean;
      status?: AccountStatus;
    }) => {
      const user = await prisma.user.create({
        data: {
          email: `${runTag}.${opts.suffix}@outside.test`,
          passwordHash: 'hashed_pw_test_only',
          name: `Test ${opts.suffix} ${runTag}`,
          role: opts.role,
          emailVerified: opts.emailVerified ?? true,
          status: opts.status ?? AccountStatus.ACTIVE,
        },
      });
      createdUserIds.push(user.id);
      return user;
    };

    const organizer = await createUser({ suffix: 'organizer', role: Role.ORGANIZER });
    organizerUserId = organizer.id;
    organizerToken = signAuthToken({
      userId: organizer.id,
      email: organizer.email,
      role: Role.ORGANIZER,
    });

    const unverifiedOrg = await createUser({
      suffix: 'unverified_org',
      role: Role.ORGANIZER,
      emailVerified: false,
    });
    unverifiedOrganizerToken = signAuthToken({
      userId: unverifiedOrg.id,
      email: unverifiedOrg.email,
      role: Role.ORGANIZER,
      emailVerified: false,
    });

    const otherOrg = await createUser({ suffix: 'other_org', role: Role.ORGANIZER });
    otherOrganizerToken = signAuthToken({
      userId: otherOrg.id,
      email: otherOrg.email,
      role: Role.ORGANIZER,
    });

    const teamAdmin = await createUser({ suffix: 'team_admin', role: Role.ATTENDEE });
    teamAdminToken = signAuthToken({
      userId: teamAdmin.id,
      email: teamAdmin.email,
      role: Role.ATTENDEE,
    });

    const doorStaff = await createUser({ suffix: 'door_staff', role: Role.ATTENDEE });
    doorStaffUserId = doorStaff.id;
    doorStaffToken = signAuthToken({
      userId: doorStaff.id,
      email: doorStaff.email,
      role: Role.ATTENDEE,
    });

    const attendee = await createUser({ suffix: 'attendee', role: Role.ATTENDEE });
    attendeeToken = signAuthToken({
      userId: attendee.id,
      email: attendee.email,
      role: Role.ATTENDEE,
    });

    const platformAdmin = await createUser({ suffix: 'admin', role: Role.ADMIN });
    platformAdminToken = signAuthToken({
      userId: platformAdmin.id,
      email: platformAdmin.email,
      role: Role.ADMIN,
    });

    await prisma.organizerProfile.create({
      data: {
        userId: organizer.id,
        displayName: `Org ${runTag}`,
        slug: `org-${runTag}`,
      },
    });

    const now = Date.now();
    const startAt = new Date(now + 24 * 60 * 60 * 1000);
    const endAt = new Date(now + 30 * 60 * 60 * 1000);

    const eventMain = await prisma.event.create({
      data: {
        organizerId: organizer.id,
        title: `Organizer CheckIn Event ${runTag}`,
        slug: `org-main-ci-${runTag}`,
        description: 'Published event for organizer orders check-in tests',
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Main Hall',
        venueAddress: '100 Main St',
        city: 'New York',
        country: 'US',
        timezone: 'America/New_York',
        startAt,
        endAt,
        status: EventStatus.PUBLISHED,
      },
    });
    eventMainId = eventMain.id;
    createdEventIds.push(eventMain.id);

    // Assign Event Team ADMIN with canViewOrders and separate Door Scanner STAFF
    await prisma.eventTeamMember.create({
      data: {
        eventId: eventMain.id,
        userId: teamAdmin.id,
        invitedById: organizer.id,
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: { canViewOrders: true },
      },
    });
    await prisma.eventStaff.create({
      data: {
        eventId: eventMain.id,
        userId: doorStaffUserId,
        email: doorStaff.email,
        assignedByUserId: organizer.id,
        status: EventStaffStatus.ACTIVE,
      },
    });

    const eventCancelled = await prisma.event.create({
      data: {
        organizerId: organizer.id,
        title: `Cancelled Event ${runTag}`,
        slug: `org-cancelled-ci-${runTag}`,
        description: 'Cancelled event',
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Closed Hall',
        venueAddress: '200 Closed Ave',
        city: 'New York',
        country: 'US',
        timezone: 'America/New_York',
        startAt,
        endAt,
        status: EventStatus.CANCELLED,
      },
    });
    eventCancelledId = eventCancelled.id;
    createdEventIds.push(eventCancelled.id);

    const eventDraft = await prisma.event.create({
      data: {
        organizerId: organizer.id,
        title: `Draft Event ${runTag}`,
        slug: `org-draft-ci-${runTag}`,
        description: 'Draft event',
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Draft Hall',
        venueAddress: '300 Draft Ave',
        city: 'New York',
        country: 'US',
        timezone: 'America/New_York',
        startAt,
        endAt,
        status: EventStatus.DRAFT,
      },
    });
    eventDraftId = eventDraft.id;
    createdEventIds.push(eventDraft.id);

    const tierGeneral = await prisma.ticketTier.create({
      data: {
        eventId: eventMain.id,
        name: 'General Admission',
        priceInCents: 5000,
        currency: 'USD',
        totalCapacity: 100,
        soldQuantity: 10,
      },
    });
    tierGeneralId = tierGeneral.id;
    createdTierIds.push(tierGeneral.id);

    const tierFutureValid = await prisma.ticketTier.create({
      data: {
        eventId: eventMain.id,
        name: 'Future Valid VIP',
        priceInCents: 8000,
        currency: 'USD',
        totalCapacity: 20,
        soldQuantity: 1,
        validityStartAt: new Date(now + 48 * 60 * 60 * 1000),
      },
    });
    tierFutureValidId = tierFutureValid.id;
    createdTierIds.push(tierFutureValid.id);

    const tierExpiredValid = await prisma.ticketTier.create({
      data: {
        eventId: eventMain.id,
        name: 'Expired Entry Pass',
        priceInCents: 4000,
        currency: 'USD',
        totalCapacity: 20,
        soldQuantity: 1,
        validityEndAt: new Date(now - 2 * 60 * 60 * 1000),
      },
    });
    tierExpiredValidId = tierExpiredValid.id;
    createdTierIds.push(tierExpiredValid.id);

    const tierFree = await prisma.ticketTier.create({
      data: {
        eventId: eventMain.id,
        name: 'Free RSVP',
        priceInCents: 0,
        currency: 'USD',
        totalCapacity: 50,
        soldQuantity: 2,
      },
    });
    tierFreeId = tierFree.id;
    createdTierIds.push(tierFree.id);

    const tierCancelledEvent = await prisma.ticketTier.create({
      data: {
        eventId: eventCancelled.id,
        name: 'Cancelled Event Pass',
        priceInCents: 3000,
        currency: 'USD',
        totalCapacity: 20,
        soldQuantity: 1,
      },
    });
    tierCancelledEventId = tierCancelledEvent.id;
    createdTierIds.push(tierCancelledEvent.id);

    const tierDraftEvent = await prisma.ticketTier.create({
      data: {
        eventId: eventDraft.id,
        name: 'Draft Event Pass',
        priceInCents: 3000,
        currency: 'USD',
        totalCapacity: 20,
        soldQuantity: 1,
      },
    });
    tierDraftEventId = tierDraftEvent.id;
    createdTierIds.push(tierDraftEvent.id);

    // 1. Paid single-ticket order (1 ISSUED)
    paidSingleTicketToken = `tkt_sec_${runTag}_single1`;
    const paidSingle = await createOrderFixture({
      key: 'paid1',
      eventId: eventMainId,
      customerName: 'Secret Buyer One',
      customerEmail: `buyer1_${runTag}@secret.example`,
      totalInCents: 5500,
      platformFeeInCents: 500,
      organizerNetInCents: 5000,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_paid1`,
      txStatus: PaymentStatus.SUCCEEDED,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'Secret Attendee One',
          attendeeEmail: `att1_${runTag}@secret.example`,
          ticketToken: paidSingleTicketToken,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    paidSingleOrderId = paidSingle.id;
    paidSingleTicketId = paidSingle.tickets[0].id;

    // 2. Paid multi-ticket order (2 ISSUED)
    paidMultiTicket1Token = `tkt_sec_${runTag}_multi1`;
    paidMultiTicket2Token = `tkt_sec_${runTag}_multi2`;
    const paidMulti = await createOrderFixture({
      key: 'paid2',
      eventId: eventMainId,
      customerName: 'Secret Buyer Two',
      customerEmail: `buyer2_${runTag}@secret.example`,
      totalInCents: 11000,
      platformFeeInCents: 1000,
      organizerNetInCents: 10000,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_paid2`,
      txStatus: PaymentStatus.SUCCEEDED,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'Multi One',
          attendeeEmail: `multi1_${runTag}@secret.example`,
          ticketToken: paidMultiTicket1Token,
          status: TicketStatus.ISSUED,
        },
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'Multi Two',
          attendeeEmail: `multi2_${runTag}@secret.example`,
          ticketToken: paidMultiTicket2Token,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    paidMultiOrderId = paidMulti.id;
    paidMultiTicket1Id = paidMulti.tickets[0].id;
    paidMultiTicket2Id = paidMulti.tickets[1].id;

    // 3. Paid order for Event Team ADMIN check-in (1 ISSUED)
    const paidTeam = await createOrderFixture({
      key: 'team',
      eventId: eventMainId,
      customerName: 'Team CheckIn Buyer',
      customerEmail: `team_${runTag}@secret.example`,
      totalInCents: 5500,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_team`,
      txStatus: PaymentStatus.SUCCEEDED,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'Team Attendee',
          attendeeEmail: `team_att_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_team1`,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    paidTeamCheckInOrderId = paidTeam.id;
    paidTeamCheckInTicketId = paidTeam.tickets[0].id;

    // 4. Paid partial-refund order (1 ISSUED + 1 REFUNDED + 1 REFUND_PENDING)
    const paidPartial = await createOrderFixture({
      key: 'partial',
      eventId: eventMainId,
      customerName: 'Partial Buyer',
      customerEmail: `partial_${runTag}@secret.example`,
      totalInCents: 16500,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_partial`,
      txStatus: PaymentStatus.SUCCEEDED,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'P1',
          attendeeEmail: `p1_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_p1`,
          status: TicketStatus.ISSUED,
        },
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'P2',
          attendeeEmail: `p2_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_p2`,
          status: TicketStatus.REFUNDED,
        },
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'P3',
          attendeeEmail: `p3_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_p3`,
          status: TicketStatus.REFUND_PENDING,
        },
      ],
    });
    paidPartialRefundOrderId = paidPartial.id;
    paidPartialRefundIssuedTicketId = paidPartial.tickets.find(
      (t) => t.status === TicketStatus.ISSUED
    )!.id;
    paidPartialRefundRefundedTicketId = paidPartial.tickets.find(
      (t) => t.status === TicketStatus.REFUNDED
    )!.id;
    paidPartialRefundPendingTicketId = paidPartial.tickets.find(
      (t) => t.status === TicketStatus.REFUND_PENDING
    )!.id;

    // 5. Paid concurrency test order (1 ISSUED)
    const paidRace = await createOrderFixture({
      key: 'race',
      eventId: eventMainId,
      customerName: 'Race Buyer',
      customerEmail: `race_${runTag}@secret.example`,
      totalInCents: 5500,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_race`,
      txStatus: PaymentStatus.SUCCEEDED,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'Race Attendee',
          attendeeEmail: `race_att_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_race`,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    paidConcurrencyOrderId = paidRace.id;
    paidConcurrencyTicketId = paidRace.tickets[0].id;

    // 6. Paid validity-window test order (2 ISSUED)
    const paidValidity = await createOrderFixture({
      key: 'validity',
      eventId: eventMainId,
      customerName: 'Validity Buyer',
      customerEmail: `val_${runTag}@secret.example`,
      totalInCents: 13200,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_val`,
      txStatus: PaymentStatus.SUCCEEDED,
      tickets: [
        {
          ticketTierId: tierFutureValidId,
          attendeeName: 'Future Attendee',
          attendeeEmail: `fut_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_fut`,
          status: TicketStatus.ISSUED,
        },
        {
          ticketTierId: tierExpiredValidId,
          attendeeName: 'Expired Attendee',
          attendeeEmail: `exp_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_exp`,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    paidValidityOrderId = paidValidity.id;
    futureValidityTicketId = paidValidity.tickets.find(
      (t) => t.ticketTierId === tierFutureValidId
    )!.id;
    expiredValidityTicketId = paidValidity.tickets.find(
      (t) => t.ticketTierId === tierExpiredValidId
    )!.id;

    // 7. FREE order (2 tickets, 1 CHECKED_IN — excluded from Paid & paid attendance totals)
    const freeOrder = await createOrderFixture({
      key: 'free',
      eventId: eventMainId,
      customerName: 'Free Buyer',
      customerEmail: `free_${runTag}@secret.example`,
      totalInCents: 0,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.FREE,
      tickets: [
        {
          ticketTierId: tierFreeId,
          attendeeName: 'Free 1',
          attendeeEmail: `f1_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_f1`,
          status: TicketStatus.ISSUED,
        },
        {
          ticketTierId: tierFreeId,
          attendeeName: 'Free 2',
          attendeeEmail: `f2_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_f2`,
          status: TicketStatus.CHECKED_IN,
          checkedInAt: new Date(),
          checkedInByUserId: organizerUserId,
        },
      ],
    });
    freeOrderId = freeOrder.id;

    // 8. COMPLIMENTARY order (1 ISSUED — excluded from Paid & paid attendance totals)
    const compOrder = await createOrderFixture({
      key: 'comp',
      eventId: eventMainId,
      customerName: 'VIP Guest',
      customerEmail: `comp_${runTag}@secret.example`,
      totalInCents: 0,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'VIP Guest',
          attendeeEmail: `comp_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_comp1`,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    complimentaryOrderId = compOrder.id;

    // 9. PENDING order
    const pendingOrder = await createOrderFixture({
      key: 'pending',
      eventId: eventMainId,
      customerName: 'Pending Buyer',
      customerEmail: `pend_${runTag}@secret.example`,
      totalInCents: 5500,
      status: OrderStatus.PENDING,
      paymentProvider: PaymentProvider.STRIPE,
      txStatus: PaymentStatus.INITIATED,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'Pending Guest',
          attendeeEmail: `pend_att_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_pend`,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    pendingOrderId = pendingOrder.id;
    pendingOrderTicketId = pendingOrder.tickets[0].id;

    // 10. EXPIRED order (stale INITIATED tx)
    const expiredOrder = await createOrderFixture({
      key: 'expired',
      eventId: eventMainId,
      customerName: 'Expired Buyer',
      customerEmail: `expired_${runTag}@secret.example`,
      totalInCents: 5500,
      status: OrderStatus.EXPIRED,
      paymentProvider: PaymentProvider.STRIPE,
      txStatus: PaymentStatus.INITIATED,
    });
    expiredOrderId = expiredOrder.id;

    // 11. CANCELLED order (stale INITIATED tx)
    const cancelledOrder = await createOrderFixture({
      key: 'cancelled',
      eventId: eventMainId,
      customerName: 'Cancelled Buyer',
      customerEmail: `cancelled_${runTag}@secret.example`,
      totalInCents: 5500,
      status: OrderStatus.CANCELLED,
      paymentProvider: PaymentProvider.STRIPE,
      txStatus: PaymentStatus.INITIATED,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'Cancelled Guest',
          attendeeEmail: `can_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_can`,
          status: TicketStatus.CANCELLED,
        },
      ],
    });
    cancelledOrderId = cancelledOrder.id;
    cancelledOrderTicketId = cancelledOrder.tickets[0].id;

    // 12. REFUNDED order
    const refundedOrder = await createOrderFixture({
      key: 'refunded',
      eventId: eventMainId,
      customerName: 'Refunded Buyer',
      customerEmail: `ref_${runTag}@secret.example`,
      totalInCents: 5500,
      status: OrderStatus.REFUNDED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_ref`,
      txStatus: PaymentStatus.REFUNDED,
      tickets: [
        {
          ticketTierId: tierGeneralId,
          attendeeName: 'Refunded Guest',
          attendeeEmail: `ref_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_ref`,
          status: TicketStatus.REFUNDED,
        },
      ],
    });
    refundedOrderId = refundedOrder.id;

    // 13. Cancelled event order
    const cancelledEvtOrder = await createOrderFixture({
      key: 'cancevt',
      eventId: eventCancelledId,
      customerName: 'Cancelled Evt Buyer',
      customerEmail: `ce_${runTag}@secret.example`,
      totalInCents: 3300,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_ce`,
      txStatus: PaymentStatus.SUCCEEDED,
      tickets: [
        {
          ticketTierId: tierCancelledEventId,
          attendeeName: 'Cancelled Evt Guest',
          attendeeEmail: `ce_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_ce`,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    cancelledEventOrderId = cancelledEvtOrder.id;
    cancelledEventTicketId = cancelledEvtOrder.tickets[0].id;

    // 14. Draft event order
    const draftEvtOrder = await createOrderFixture({
      key: 'draftevt',
      eventId: eventDraftId,
      customerName: 'Draft Evt Buyer',
      customerEmail: `de_${runTag}@secret.example`,
      totalInCents: 3300,
      status: OrderStatus.COMPLETED,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_${runTag}_de`,
      txStatus: PaymentStatus.SUCCEEDED,
      tickets: [
        {
          ticketTierId: tierDraftEventId,
          attendeeName: 'Draft Evt Guest',
          attendeeEmail: `de_${runTag}@secret.example`,
          ticketToken: `tkt_sec_${runTag}_de`,
          status: TicketStatus.ISSUED,
        },
      ],
    });
    draftEventOrderId = draftEvtOrder.id;
    draftEventTicketId = draftEvtOrder.tickets[0].id;
  });

  afterAll(async () => {
    await prisma.checkInLog.deleteMany({ where: { eventId: { in: createdEventIds } } });
    await prisma.ticket.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.paymentTransaction.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    await prisma.eventStaff.deleteMany({ where: { eventId: { in: createdEventIds } } });
    await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
    await prisma.ticketTier.deleteMany({ where: { id: { in: createdTierIds } } });
    await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  });

  describe('1. Organizer Dashboard Orders — Paid Default, Status Filters & Paid Attendance Totals', () => {
    it('defaults to genuinely paid completed orders for a non-admin event organizer, excluding pending, expired, cancelled, refunded, free, and complimentary orders', async () => {
      const res = await request(app)
        .get(`/api/organizer/orders?eventId=${eventMainId}`)
        .set('Authorization', `Bearer ${organizerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.filter.status).toBe('PAID');

      const ids = new Set(res.body.data.orders.map((o: any) => o.id));
      expect(ids.has(paidSingleOrderId)).toBe(true);
      expect(ids.has(paidMultiOrderId)).toBe(true);
      expect(ids.has(paidTeamCheckInOrderId)).toBe(true);
      expect(ids.has(paidPartialRefundOrderId)).toBe(true);
      expect(ids.has(paidConcurrencyOrderId)).toBe(true);
      expect(ids.has(paidValidityOrderId)).toBe(true);

      expect(ids.has(freeOrderId)).toBe(false);
      expect(ids.has(complimentaryOrderId)).toBe(false);
      expect(ids.has(pendingOrderId)).toBe(false);
      expect(ids.has(expiredOrderId)).toBe(false);
      expect(ids.has(cancelledOrderId)).toBe(false);
      expect(ids.has(refundedOrderId)).toBe(false);
      expect(res.body.data.orders).toHaveLength(6);

      // Verify sanitized per-order ticket summary & tickets never expose ticketToken
      const listKeys = collectObjectKeysDeep(res.body.data.orders);
      expect(listKeys.has('ticketToken')).toBe(false);
      expect(JSON.stringify(res.body)).not.toContain(paidSingleTicketToken);
    });

    it('keeps all non-paid statuses accessible via status=ALL and individual filters without modifying orders', async () => {
      const allRes = await request(app)
        .get(`/api/organizer/orders?eventId=${eventMainId}&status=ALL`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(allRes.status).toBe(200);
      expect(allRes.body.data.filter.status).toBe('ALL');
      expect(allRes.body.data.orders).toHaveLength(12);

      const singleChecks: Array<{ query: string; expectedIds: string[] }> = [
        { query: 'status=FREE', expectedIds: [freeOrderId] },
        { query: 'status=COMPLIMENTARY', expectedIds: [complimentaryOrderId] },
        { query: 'status=PENDING', expectedIds: [pendingOrderId] },
        { query: 'status=EXPIRED', expectedIds: [expiredOrderId] },
        { query: 'status=CANCELLED', expectedIds: [cancelledOrderId] },
        { query: 'status=REFUNDED', expectedIds: [refundedOrderId] },
      ];
      for (const { query, expectedIds } of singleChecks) {
        const res = await request(app)
          .get(`/api/organizer/orders?eventId=${eventMainId}&${query}`)
          .set('Authorization', `Bearer ${organizerToken}`);
        expect(res.status).toBe(200);
        expect(res.body.data.orders.map((o: any) => o.id)).toEqual(expectedIds);
      }
    });

    it('computes paid attendance totals across ALL matching paid orders regardless of pagination page size', async () => {
      // Event main eligible paid tickets before any check-ins:
      // paidSingle (1) + paidMulti (2) + paidTeam (1) + paidPartial (1 active; excludes refunded + refund_pending)
      // + paidConcurrency (1) + paidValidity (2) = 8 eligible paid tickets.
      // Free (2, 1 checked in), Complimentary (1), Pending (1), Cancelled (1), Refunded (1) are ALL excluded.
      const res = await request(app)
        .get(`/api/organizer/orders?eventId=${eventMainId}&status=PAID&page=1&limit=1`)
        .set('Authorization', `Bearer ${organizerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.orders).toHaveLength(1);
      expect(res.body.data.pagination.total).toBe(6);
      expect(res.body.data.attendanceSummary).toEqual({
        ticketsSold: 8,
        ticketsCheckedIn: 0,
        ticketsUnscanned: 8,
      });
      expect(res.body.data.attendanceSummary.ticketsSold).toBe(
        res.body.data.attendanceSummary.ticketsCheckedIn +
          res.body.data.attendanceSummary.ticketsUnscanned
      );
    });
  });

  describe('2. Organizer Manual Check-In Authorization & STAFF Boundary Preservation', () => {
    it('rejects unauthenticated, unverified, other-organizer, plain attendee, and door STAFF callers while allowing event owner and delegated Event Team ADMIN', async () => {
      const url = `/api/organizer/orders/${paidSingleOrderId}/tickets/${paidSingleTicketId}/check-in`;

      expect((await request(app).post(url)).status).toBe(401);

      for (const token of [
        unverifiedOrganizerToken,
        otherOrganizerToken,
        attendeeToken,
        doorStaffToken,
      ]) {
        const res = await request(app).post(url).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(403);
      }

      // Event owner (non-admin ORGANIZER role) succeeds without requiring Platform ADMIN!
      const ownerRes = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.headers['cache-control']).toBe('no-store');
      expect(ownerRes.body.data.result).toBe('SUCCESS');

      // Zero ticketToken or buyer PII in response
      const keys = collectObjectKeysDeep(ownerRes.body);
      for (const forbidden of [
        'ticketToken',
        'qrCodeData',
        'customerEmail',
        'customerName',
        'attendeeEmail',
        'attendeeName',
      ]) {
        expect(keys.has(forbidden)).toBe(false);
      }
      expect(JSON.stringify(ownerRes.body)).not.toContain(paidSingleTicketToken);
      expect(JSON.stringify(ownerRes.body)).not.toContain('Secret Buyer One');

      // Delegated Event Team ADMIN with canViewOrders succeeds
      const teamRes = await request(app)
        .post(`/api/organizer/orders/${paidTeamCheckInOrderId}/tickets/${paidTeamCheckInTicketId}/check-in`)
        .set('Authorization', `Bearer ${teamAdminToken}`);
      expect(teamRes.status).toBe(200);
      expect(teamRes.body.data.ticket.status).toBe('CHECKED_IN');
    });
  });

  describe('3. Individual Ticket Check-In, Door Scanner Sync, Validity & Concurrency', () => {
    it('checks in 1 of 2 tickets independently, syncs bidirectionally with Door Scanner (including STAFF scanner), and updates attendance totals', async () => {
      // 1. Organizer manually checks in ticket #1 of the 2-ticket order
      const res1 = await request(app)
        .post(`/api/organizer/orders/${paidMultiOrderId}/tickets/${paidMultiTicket1Id}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);

      expect(res1.status).toBe(200);
      expect(res1.body.data.ticket).toMatchObject({
        id: paidMultiTicket1Id,
        orderId: paidMultiOrderId,
        tierName: 'General Admission',
        status: 'CHECKED_IN',
      });
      expect(res1.body.data.ticketsSummary).toMatchObject({
        total: 2,
        issued: 1,
        checkedIn: 1,
      });

      const [t1, t2] = await Promise.all([
        prisma.ticket.findUnique({ where: { id: paidMultiTicket1Id } }),
        prisma.ticket.findUnique({ where: { id: paidMultiTicket2Id } }),
      ]);
      expect(t1?.status).toBe(TicketStatus.CHECKED_IN);
      expect(t1?.checkedInByUserId).toBe(organizerUserId);
      expect(t2?.status).toBe(TicketStatus.ISSUED);
      expect(t2?.checkedInAt).toBeNull();

      const log = await prisma.checkInLog.findFirst({
        where: { ticketId: paidMultiTicket1Id, result: 'SUCCESS' },
      });
      expect(log?.notes).toBe('manual_organizer_orders_check_in');

      // 2. Duplicate manual check-in returns 409 ALREADY_CHECKED_IN
      const dupManual = await request(app)
        .post(`/api/organizer/orders/${paidMultiOrderId}/tickets/${paidMultiTicket1Id}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(dupManual.status).toBe(409);
      expect(dupManual.body.error.code).toBe('ALREADY_CHECKED_IN');

      // 3. Door Scanner (used by Door STAFF!) sees ticket #1 is ALREADY_CHECKED_IN (409)
      const staffScanDup = await request(app)
        .post('/api/scanner/check-in')
        .set('Authorization', `Bearer ${doorStaffToken}`)
        .send({ token: paidMultiTicket1Token, eventId: eventMainId });
      expect(staffScanDup.status).toBe(409);
      expect(staffScanDup.body.data.result).toBe('ALREADY_CHECKED_IN');

      // 4. Door Scanner (used by Door STAFF!) checks in ticket #2 (proving STAFF scanner permissions remain intact!)
      const staffScanOk = await request(app)
        .post('/api/scanner/check-in')
        .set('Authorization', `Bearer ${doorStaffToken}`)
        .send({ token: paidMultiTicket2Token, eventId: eventMainId });
      expect(staffScanOk.status).toBe(200);
      expect(staffScanOk.body.data.result).toBe('SUCCESS');

      // 5. Organizer Orders reflects Door Scanner check-in immediately & rejects manual duplicate
      const listRes = await request(app)
        .get(`/api/organizer/orders?eventId=${eventMainId}&status=PAID`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(listRes.status).toBe(200);
      const multiRow = listRes.body.data.orders.find((o: any) => o.id === paidMultiOrderId);
      expect(multiRow.ticketsSummary).toMatchObject({ total: 2, issued: 0, checkedIn: 2 });

      // Attendance totals: paidSingle (1) + paidTeam (1) + paidMulti (2) = 4 checked in, 4 unscanned, 8 sold
      expect(listRes.body.data.attendanceSummary).toEqual({
        ticketsSold: 8,
        ticketsCheckedIn: 4,
        ticketsUnscanned: 4,
      });

      const dupAfterStaffScan = await request(app)
        .post(`/api/organizer/orders/${paidMultiOrderId}/tickets/${paidMultiTicket2Id}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(dupAfterStaffScan.status).toBe(409);
      expect(dupAfterStaffScan.body.error.code).toBe('ALREADY_CHECKED_IN');
    });

    it('enforces validity windows, rejects ineligible tickets/events, and prevents concurrent duplicate admission', async () => {
      const futRes = await request(app)
        .post(`/api/organizer/orders/${paidValidityOrderId}/tickets/${futureValidityTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(futRes.status).toBe(400);
      expect(futRes.body.error.code).toBe('TICKET_NOT_YET_VALID');

      const expRes = await request(app)
        .post(`/api/organizer/orders/${paidValidityOrderId}/tickets/${expiredValidityTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(expRes.status).toBe(400);
      expect(expRes.body.error.code).toBe('TICKET_EXPIRED');

      const refPend = await request(app)
        .post(`/api/organizer/orders/${paidPartialRefundOrderId}/tickets/${paidPartialRefundPendingTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(refPend.status).toBe(400);
      expect(refPend.body.error.code).toBe('REFUND_PENDING_TICKET');

      const refDone = await request(app)
        .post(`/api/organizer/orders/${paidPartialRefundOrderId}/tickets/${paidPartialRefundRefundedTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(refDone.status).toBe(400);
      expect(refDone.body.error.code).toBe('REFUNDED_TICKET');

      const canTkt = await request(app)
        .post(`/api/organizer/orders/${cancelledOrderId}/tickets/${cancelledOrderTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(canTkt.status).toBe(400);
      expect(canTkt.body.error.code).toBe('CANCELLED_TICKET');

      const pendOrd = await request(app)
        .post(`/api/organizer/orders/${pendingOrderId}/tickets/${pendingOrderTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(pendOrd.status).toBe(400);
      expect(pendOrd.body.error.code).toBe('UNPAID_ORDER');

      const canEvt = await request(app)
        .post(`/api/organizer/orders/${cancelledEventOrderId}/tickets/${cancelledEventTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(canEvt.status).toBe(400);
      expect(canEvt.body.error.code).toBe('EVENT_CANCELLED');

      const draftEvt = await request(app)
        .post(`/api/organizer/orders/${draftEventOrderId}/tickets/${draftEventTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(draftEvt.status).toBe(400);
      expect(draftEvt.body.error.code).toBe('EVENT_NOT_PUBLISHED');

      const mismatch = await request(app)
        .post(`/api/organizer/orders/${paidSingleOrderId}/tickets/${paidPartialRefundIssuedTicketId}/check-in`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(mismatch.status).toBe(404);
      expect(mismatch.body.error.code).toBe('TICKET_NOT_FOUND');

      // Concurrent simultaneous check-in requests admit exactly once
      const raceUrl = `/api/organizer/orders/${paidConcurrencyOrderId}/tickets/${paidConcurrencyTicketId}/check-in`;
      const [r1, r2] = await Promise.all([
        request(app).post(raceUrl).set('Authorization', `Bearer ${organizerToken}`),
        request(app).post(raceUrl).set('Authorization', `Bearer ${organizerToken}`),
      ]);
      expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 409]);
      expect((r1.status === 409 ? r1 : r2).body.error.code).toBe('ALREADY_CHECKED_IN');
    });
  });

  describe('4. Platform Admin Orders (Smaller Scope — Fixed Filters Only, No Check-In Endpoint or Attendance Summary)', () => {
    it('defaults to Paid orders, supports All/Free/Pending/Expired/Cancelled/Refunded, fixes INITIATED badges, and omits attendanceSummary', async () => {
      const paidRes = await request(app)
        .get(`/api/admin/orders?eventId=${eventMainId}`)
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(paidRes.status).toBe(200);
      expect(paidRes.body.data.filter.status).toBe('PAID');
      expect(paidRes.body.data.attendanceSummary).toBeUndefined();
      expect(paidRes.body.data.orders).toHaveLength(6);

      const allRes = await request(app)
        .get(`/api/admin/orders?eventId=${eventMainId}&status=ALL`)
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(allRes.status).toBe(200);
      expect(allRes.body.data.filter.status).toBe('ALL');
      expect(allRes.body.data.orders).toHaveLength(12);

      const byId = new Map<string, any>(allRes.body.data.orders.map((o: any) => [o.id, o]));
      expect(byId.get(expiredOrderId).paymentStatus).toBe('EXPIRED');
      expect(byId.get(cancelledOrderId).paymentStatus).toBe('CANCELLED');
      expect(byId.get(pendingOrderId).paymentStatus).toBe('PENDING');

      for (const [status, expectedId] of [
        ['PENDING', pendingOrderId],
        ['EXPIRED', expiredOrderId],
        ['CANCELLED', cancelledOrderId],
        ['REFUNDED', refundedOrderId],
      ] as const) {
        const res = await request(app)
          .get(`/api/admin/orders?eventId=${eventMainId}&status=${status}`)
          .set('Authorization', `Bearer ${platformAdminToken}`);
        expect(res.status).toBe(200);
        expect(res.body.data.orders.map((o: any) => o.id)).toEqual([expectedId]);
      }

      // Admin manual check-in endpoint was removed and adminRouter remains strictly GET-only
      const removedEndpoint = await request(app)
        .post(`/api/admin/orders/${paidSingleOrderId}/tickets/${paidSingleTicketId}/check-in`)
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(removedEndpoint.status).toBe(404);

      const routeLayers = (adminRouter.stack as any[]).filter((layer) => layer.route);
      for (const layer of routeLayers) {
        const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
        expect(methods).toEqual(['get']);
      }
    });
  });

  describe('5. Performance Optimisations & 30-Minute Idle Session Timeout Protection', () => {
    it('computes accurate attendance totals for both all-event and individual-event views, applies direct eventId on Ticket.groupBy, and skips groupBy on disjoint non-paid filters', async () => {
      const origGroupBy = prisma.ticket.groupBy.bind(prisma.ticket);
      const groupBySpy = vi
        .spyOn(prisma.ticket, 'groupBy')
        .mockImplementation((args: any) => origGroupBy(args));
      try {
        // 1. All-event view (no eventId): includes eventMain (8 paid tickets: 4 checked in + 1 race checked in = 5 checked in, 3 unscanned)
        // plus cancelledEvent (1 ISSUED) + draftEvent (1 ISSUED) = 10 total paid active tickets
        const allEventsRes = await request(app)
          .get('/api/organizer/orders?status=PAID')
          .set('Authorization', `Bearer ${organizerToken}`);
        expect(allEventsRes.status).toBe(200);
        expect(allEventsRes.body.data.attendanceSummary).toEqual({
          ticketsSold: 10,
          ticketsCheckedIn: 5,
          ticketsUnscanned: 5,
        });
        expect(groupBySpy).toHaveBeenCalledTimes(1);

        // 2. Single-event view: passes eventId directly onto Ticket.groupBy where clause (uses Ticket(eventId, status) index)
        groupBySpy.mockClear();
        const singleEventRes = await request(app)
          .get(`/api/organizer/orders?eventId=${eventMainId}&status=PAID`)
          .set('Authorization', `Bearer ${organizerToken}`);
        expect(singleEventRes.status).toBe(200);
        expect(singleEventRes.body.data.attendanceSummary).toEqual({
          ticketsSold: 8,
          ticketsCheckedIn: 5,
          ticketsUnscanned: 3,
        });
        expect(groupBySpy).toHaveBeenCalledTimes(1);
        expect(groupBySpy).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              eventId: eventMainId,
            }),
          })
        );

        // 3. Disjoint non-paid filters (EXPIRED, PENDING, FREE, COMPLIMENTARY) skip Ticket.groupBy completely
        groupBySpy.mockClear();
        for (const q of ['status=EXPIRED', 'status=PENDING', 'status=FREE', 'status=COMPLIMENTARY']) {
          const res = await request(app)
            .get(`/api/organizer/orders?eventId=${eventMainId}&${q}`)
            .set('Authorization', `Bearer ${organizerToken}`);
          expect(res.status).toBe(200);
          expect(res.body.data.attendanceSummary).toEqual({
            ticketsSold: 0,
            ticketsCheckedIn: 0,
            ticketsUnscanned: 0,
          });
        }
        expect(groupBySpy).not.toHaveBeenCalled();
      } finally {
        groupBySpy.mockRestore();
        (prisma.ticket as any).groupBy = origGroupBy;
      }
    });

    it('prevents background polling (?poll=1) from extending the 30-minute idle timeout while genuine user activity still refreshes it and 7-day absolute expiry remains enforced', async () => {
      const redis = getRedisClient();
      const issued = await createSession({
        userId: organizerUserId,
        ipAddress: '127.0.0.1',
        userAgent: 'vitest-session-poll',
      });
      const sessionKey = `${SESSION_PREFIX}${issued.sessionId}`;
      const cookieHeader = `${SESSION_COOKIE_NAME}=${encodeURIComponent(issued.rawCookieValue)}`;

      try {
        // Backdate lastActiveAt to 25 minutes ago (still within 30-min idle window)
        const rawInitial = await redis.get(sessionKey);
        expect(rawInitial).toBeTruthy();
        const parsedInitial = JSON.parse(rawInitial!);
        const twentyFiveMinAgo = Date.now() - 25 * 60 * 1000;
        parsedInitial.lastActiveAt = twentyFiveMinAgo;
        await redis.setPx(sessionKey, JSON.stringify(parsedInitial), 5 * 60 * 1000);

        // 1. Background poll (?poll=1) succeeds (200) but MUST NOT extend lastActiveAt
        const pollRes = await request(app)
          .get(`/api/organizer/orders?eventId=${eventMainId}&status=PAID&poll=1`)
          .set('Cookie', cookieHeader);
        expect(pollRes.status).toBe(200);

        const afterPoll = JSON.parse((await redis.get(sessionKey))!);
        expect(afterPoll.lastActiveAt).toBe(twentyFiveMinAgo);

        // 2. Genuine user request (no poll=1) succeeds (200) and DOES extend lastActiveAt
        const activeRes = await request(app)
          .get(`/api/organizer/orders?eventId=${eventMainId}&status=PAID`)
          .set('Cookie', cookieHeader);
        expect(activeRes.status).toBe(200);

        const afterActive = JSON.parse((await redis.get(sessionKey))!);
        expect(afterActive.lastActiveAt).toBeGreaterThan(twentyFiveMinAgo);

        // 3. Passing ?poll=1 on a non-polling route (/api/organizer/events) still touches normally
        const staleForEvents = Date.now() - 20 * 60 * 1000;
        afterActive.lastActiveAt = staleForEvents;
        await redis.setPx(sessionKey, JSON.stringify(afterActive), 10 * 60 * 1000);

        const eventsRes = await request(app)
          .get('/api/organizer/events?poll=1')
          .set('Cookie', cookieHeader);
        expect(eventsRes.status).toBe(200);
        const afterEvents = JSON.parse((await redis.get(sessionKey))!);
        expect(afterEvents.lastActiveAt).toBeGreaterThan(staleForEvents);

        // 4. Once 30 minutes of idle time elapse, background polling receives 401 and deletes the session
        afterEvents.lastActiveAt = Date.now() - 31 * 60 * 1000;
        await redis.setPx(sessionKey, JSON.stringify(afterEvents), 60 * 1000);

        const expiredIdleRes = await request(app)
          .get(`/api/organizer/orders?eventId=${eventMainId}&status=PAID&poll=1`)
          .set('Cookie', cookieHeader);
        expect(expiredIdleRes.status).toBe(401);
        expect(await redis.get(sessionKey)).toBeNull();

        // 5. 7-day absolute expiration remains strictly enforced even with recent lastActiveAt
        const absSession = await createSession({
          userId: organizerUserId,
          ipAddress: '127.0.0.1',
          userAgent: 'vitest-session-abs',
        });
        const absKey = `${SESSION_PREFIX}${absSession.sessionId}`;
        const absCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(absSession.rawCookieValue)}`;
        const absRecord = JSON.parse((await redis.get(absKey))!);
        absRecord.lastActiveAt = Date.now();
        absRecord.absoluteExpiresAt = Date.now() - 1000;
        await redis.setPx(absKey, JSON.stringify(absRecord), 60 * 1000);

        const expiredAbsRes = await request(app)
          .get(`/api/organizer/orders?eventId=${eventMainId}&status=PAID&poll=1`)
          .set('Cookie', absCookie);
        expect(expiredAbsRes.status).toBe(401);
        expect(await redis.get(absKey)).toBeNull();
      } finally {
        await revokeSession(issued.sessionId, organizerUserId).catch(() => {});
      }
    });
  });

  describe('6. Event-Scoped Attendance Summary Endpoint (/api/organizer/orders/attendance)', () => {
    it('counts individual paid active tickets for the selected event only, reconciles totals, excludes other events, and preserves orders list independence', async () => {
      // 1. Event-scoped attendance for eventMainId (8 paid active tickets across single + multi-ticket + partially-refunded orders;
      // excludes eventCancelledId's ticket, eventDraftId's ticket, free/complimentary/pending/expired/cancelled/refunded orders)
      const mainAttRes = await request(app)
        .get(`/api/organizer/orders/attendance?eventId=${eventMainId}`)
        .set('Authorization', `Bearer ${organizerToken}`);

      expect(mainAttRes.status).toBe(200);
      expect(mainAttRes.body.data.eventId).toBe(eventMainId);
      expect(mainAttRes.body.data.attendanceSummary).toEqual({
        ticketsSold: 8,
        ticketsCheckedIn: 5,
        ticketsUnscanned: 3,
      });
      expect(mainAttRes.body.data.attendanceSummary.ticketsSold).toBe(
        mainAttRes.body.data.attendanceSummary.ticketsCheckedIn +
          mainAttRes.body.data.attendanceSummary.ticketsUnscanned
      );

      // 2. Event-scoped attendance for eventCancelledId (1 paid active ISSUED ticket; excludes eventMainId and eventDraftId)
      const cancelledAttRes = await request(app)
        .get(`/api/organizer/orders/attendance?eventId=${eventCancelledId}`)
        .set('Authorization', `Bearer ${organizerToken}`);

      expect(cancelledAttRes.status).toBe(200);
      expect(cancelledAttRes.body.data.attendanceSummary).toEqual({
        ticketsSold: 1,
        ticketsCheckedIn: 0,
        ticketsUnscanned: 1,
      });

      // 3. All Events attendance (omitted eventId & eventId=ALL) shows combined individual paid active tickets across all organizer events (8 + 1 + 1 = 10)
      for (const allPath of [
        '/api/organizer/orders/attendance',
        '/api/organizer/orders/attendance?eventId=ALL',
      ]) {
        const allAttRes = await request(app)
          .get(allPath)
          .set('Authorization', `Bearer ${organizerToken}`);
        expect(allAttRes.status).toBe(200);
        expect(allAttRes.body.data.eventId).toBeNull();
        expect(allAttRes.body.data.attendanceSummary).toEqual({
          ticketsSold: 10,
          ticketsCheckedIn: 5,
          ticketsUnscanned: 5,
        });
        expect(allAttRes.body.data.attendanceSummary.ticketsSold).toBe(
          allAttRes.body.data.attendanceSummary.ticketsCheckedIn +
            allAttRes.body.data.attendanceSummary.ticketsUnscanned
        );
      }

      // 4. Existing orders list remains completely unaffected and unfiltered
      const ordersRes = await request(app)
        .get('/api/organizer/orders?status=PAID')
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(ordersRes.status).toBe(200);
      const returnedOrderIds = ordersRes.body.data.orders.map((o: any) => o.id);
      expect(returnedOrderIds).toContain(paidSingleOrderId);
      expect(returnedOrderIds).toContain(paidMultiOrderId);
      expect(returnedOrderIds).toContain(cancelledEventOrderId);
      expect(returnedOrderIds).toContain(draftEventOrderId);

      // 5. Passive background poll (?poll=1) on /api/organizer/orders/attendance skips sliding session touch
      const redis = getRedisClient();
      const issued = await createSession({
        userId: organizerUserId,
        ipAddress: '127.0.0.1',
        userAgent: 'vitest-attendance-poll',
      });
      const sessionKey = `${SESSION_PREFIX}${issued.sessionId}`;
      const cookieHeader = `${SESSION_COOKIE_NAME}=${encodeURIComponent(issued.rawCookieValue)}`;
      try {
        const parsed = JSON.parse((await redis.get(sessionKey))!);
        const twentyFiveMinAgo = Date.now() - 25 * 60 * 1000;
        parsed.lastActiveAt = twentyFiveMinAgo;
        await redis.setPx(sessionKey, JSON.stringify(parsed), 5 * 60 * 1000);

        const pollRes = await request(app)
          .get(`/api/organizer/orders/attendance?eventId=${eventMainId}&poll=1`)
          .set('Cookie', cookieHeader);
        expect(pollRes.status).toBe(200);
        expect(pollRes.body.data.attendanceSummary).toEqual({
          ticketsSold: 8,
          ticketsCheckedIn: 5,
          ticketsUnscanned: 3,
        });

        const afterPoll = JSON.parse((await redis.get(sessionKey))!);
        expect(afterPoll.lastActiveAt).toBe(twentyFiveMinAgo);
      } finally {
        await revokeSession(issued.sessionId, organizerUserId).catch(() => {});
      }
    });

    it('enforces organizer ownership server-side for both single-event and All Events attendance (403 for unauthorized callers, 404 for unknown event)', async () => {
      const forbiddenRes = await request(app)
        .get(`/api/organizer/orders/attendance?eventId=${eventMainId}`)
        .set('Authorization', `Bearer ${otherOrganizerToken}`);
      expect(forbiddenRes.status).toBe(403);

      const notFoundRes = await request(app)
        .get('/api/organizer/orders/attendance?eventId=evt_nonexistent_id_check')
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(notFoundRes.status).toBe(404);

      // All Events strictly isolates to the calling organizer's own events (otherOrganizer owns 0 paid tickets)
      const otherAllRes = await request(app)
        .get('/api/organizer/orders/attendance')
        .set('Authorization', `Bearer ${otherOrganizerToken}`);
      expect(otherAllRes.status).toBe(200);
      expect(otherAllRes.body.data.attendanceSummary).toEqual({
        ticketsSold: 0,
        ticketsCheckedIn: 0,
        ticketsUnscanned: 0,
      });

      // Plain attendee and door STAFF without canViewOrders are rejected with 403
      const attendeeRes = await request(app)
        .get('/api/organizer/orders/attendance')
        .set('Authorization', `Bearer ${attendeeToken}`);
      expect(attendeeRes.status).toBe(403);

      const staffRes = await request(app)
        .get('/api/organizer/orders/attendance')
        .set('Authorization', `Bearer ${doorStaffToken}`);
      expect(staffRes.status).toBe(403);
    });
  });
});
