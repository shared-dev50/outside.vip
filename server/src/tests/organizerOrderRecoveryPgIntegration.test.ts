import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EmailOutboxStatus,
  EventCategory,
  EventStatus,
  EventTeamRole,
  OrderStatus,
  PaymentProvider,
  Role,
  TeamMemberStatus,
  TicketStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import {
  resetRecordedAdminAuditLogs,
  recordedAdminAuditLogs,
} from '../lib/auditLogger.js';
import {
  computeScopedTicketAccessToken,
  resetEmailServiceTestOptions,
  resetSentOrderConfirmationEmails,
  sentOrderConfirmationEmails,
  setEmailServiceTestOptions,
} from '../lib/email.service.js';
import { createSession, revokeAllUserSessions } from '../lib/session.service.js';
import { resetTicketRecoveryRateLimits } from '../modules/organizer/orderRecovery.service.js';

describe('Real PostgreSQL — Organizer Order Search & Ticket Recovery Integration', () => {
  const runId = `${Date.now()}_${nanoid(6)}`;
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];

  let orgOwner: any;
  let orgOwnerAuth: { cookie: string; csrf: string };

  let otherOrganizer: any;
  let otherOrgAuth: { cookie: string; csrf: string };

  let teamAdminViewer: any;
  let teamAdminViewerAuth: { cookie: string; csrf: string };

  let teamAdminNoOrders: any;
  let teamAdminNoOrdersAuth: { cookie: string; csrf: string };

  let attendeeUser: any;
  let attendeeAuth: { cookie: string; csrf: string };

  let platformAdmin: any;
  let platformAdminAuth: { cookie: string; csrf: string };

  let eventA: any;
  let eventB: any;
  let tierAVip: any;
  let tierAGa: any;
  let tierB: any;

  let orderMulti: any;
  let ticketIssuedA: any;
  let ticketCheckedInB: any;
  let ticketRefundedC: any;

  let orderPending: any;
  let ticketPending: any;

  let orderOtherOrg: any;
  let ticketOtherOrg: any;

  const originalResendKey = process.env.RESEND_API_KEY;

  async function makeSessionAuth(userId: string) {
    const session = await createSession({
      userId,
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest-OrderRecovery',
    });
    return {
      cookie: `__Host-outside_sid=${session.rawCookieValue}`,
      csrf: session.csrfToken,
    };
  }

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;

    orgOwner = await prisma.user.create({
      data: {
        email: `rec_owner_${runId}@outside.vip`,
        name: 'Recovery Owner',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    otherOrganizer = await prisma.user.create({
      data: {
        email: `rec_other_${runId}@outside.vip`,
        name: 'Other Organizer',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    teamAdminViewer = await prisma.user.create({
      data: {
        email: `rec_team_view_${runId}@outside.vip`,
        name: 'Team Viewer',
        role: Role.ATTENDEE,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    teamAdminNoOrders = await prisma.user.create({
      data: {
        email: `rec_team_noview_${runId}@outside.vip`,
        name: 'Team No Orders',
        role: Role.ATTENDEE,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    attendeeUser = await prisma.user.create({
      data: {
        email: `rec_attendee_${runId}@outside.vip`,
        name: 'Regular Attendee',
        role: Role.ATTENDEE,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    platformAdmin = await prisma.user.create({
      data: {
        email: `rec_admin_${runId}@outside.vip`,
        name: 'Platform Admin',
        role: Role.ADMIN,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    createdUserIds.push(
      orgOwner.id,
      otherOrganizer.id,
      teamAdminViewer.id,
      teamAdminNoOrders.id,
      attendeeUser.id,
      platformAdmin.id
    );

    [
      orgOwnerAuth,
      otherOrgAuth,
      teamAdminViewerAuth,
      teamAdminNoOrdersAuth,
      attendeeAuth,
      platformAdminAuth,
    ] = await Promise.all([
      makeSessionAuth(orgOwner.id),
      makeSessionAuth(otherOrganizer.id),
      makeSessionAuth(teamAdminViewer.id),
      makeSessionAuth(teamAdminNoOrders.id),
      makeSessionAuth(attendeeUser.id),
      makeSessionAuth(platformAdmin.id),
    ]);

    eventA = await prisma.event.create({
      data: {
        organizerId: orgOwner.id,
        slug: `recovery-sundowner-${runId}`.toLowerCase(),
        title: `Kilifi Rooftop Revival ${runId}`,
        description: 'Multi-ticket recovery test event',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Skyline Deck',
        venueAddress: '101 Beach Rd',
        city: 'Kilifi',
        country: 'Kenya',
        startAt: new Date('2027-09-10T18:00:00Z'),
        endAt: new Date('2027-09-11T02:00:00Z'),
        timezone: 'Africa/Nairobi',
      },
    });

    eventB = await prisma.event.create({
      data: {
        organizerId: otherOrganizer.id,
        slug: `recovery-other-${runId}`.toLowerCase(),
        title: `Kilifi Isolated Competitors ${runId}`,
        description: 'Other organizer event',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'North Pier',
        venueAddress: '202 Harbor Ave',
        city: 'Mombasa',
        country: 'Kenya',
        startAt: new Date('2027-09-15T18:00:00Z'),
        endAt: new Date('2027-09-16T02:00:00Z'),
        timezone: 'Africa/Nairobi',
      },
    });
    createdEventIds.push(eventA.id, eventB.id);

    await prisma.eventTeamMember.createMany({
      data: [
        {
          eventId: eventA.id,
          userId: teamAdminViewer.id,
          role: EventTeamRole.ADMIN,
          status: TeamMemberStatus.ACTIVE,
          permissions: { canViewOrders: true },
        },
        {
          eventId: eventA.id,
          userId: teamAdminNoOrders.id,
          role: EventTeamRole.ADMIN,
          status: TeamMemberStatus.ACTIVE,
          permissions: { canViewOrders: false, canEditDetails: true },
        },
      ],
    });

    tierAVip = await prisma.ticketTier.create({
      data: {
        eventId: eventA.id,
        name: 'VIP Terrace',
        priceInCents: 5000,
        currency: 'USD',
        totalCapacity: 100,
      },
    });
    tierAGa = await prisma.ticketTier.create({
      data: {
        eventId: eventA.id,
        name: 'Early Bird GA',
        priceInCents: 2500,
        currency: 'USD',
        totalCapacity: 100,
      },
    });
    tierB = await prisma.ticketTier.create({
      data: {
        eventId: eventB.id,
        name: 'General Admission',
        priceInCents: 3000,
        currency: 'USD',
        totalCapacity: 50,
      },
    });

    orderMulti = await prisma.order.create({
      data: {
        orderNumber: `OUT-REC-${runId.slice(-6).toUpperCase()}`,
        eventId: eventA.id,
        status: OrderStatus.COMPLETED,
        customerName: 'ZainabBuyer Wanjiku',
        customerEmail: `zainab.rec.${runId}@example.com`,
        customerPhone: '+254700000111',
        totalInCents: 12500,
        currency: 'USD',
        platformFeeInCents: 1250,
        organizerNetInCents: 11250,
        orderAccessToken: `oat_rec_${nanoid(20)}`,
        idempotencyKey: `idem_rec_multi_${runId}`,
        paymentProvider: PaymentProvider.STRIPE,
        expiresAt: new Date(Date.now() + 3600_000),
        items: {
          create: [
            {
              ticketTierId: tierAVip.id,
              quantity: 2,
              unitPriceInCents: 5000,
              subtotalInCents: 10000,
            },
            {
              ticketTierId: tierAGa.id,
              quantity: 1,
              unitPriceInCents: 2500,
              subtotalInCents: 2500,
            },
          ],
        },
      },
    });

    const checkedInTimestamp = new Date('2026-11-28T19:45:00.000Z');
    ticketIssuedA = await prisma.ticket.create({
      data: {
        ticketToken: `tkt_sec_issued_${nanoid(18)}`,
        orderId: orderMulti.id,
        eventId: eventA.id,
        ticketTierId: tierAVip.id,
        attendeeName: 'ZainabBuyer Wanjiku',
        attendeeEmail: orderMulti.customerEmail,
        status: TicketStatus.ISSUED,
      },
    });
    ticketCheckedInB = await prisma.ticket.create({
      data: {
        ticketToken: `tkt_sec_checked_${nanoid(18)}`,
        orderId: orderMulti.id,
        eventId: eventA.id,
        ticketTierId: tierAGa.id,
        attendeeName: 'Guest CheckedIn',
        attendeeEmail: orderMulti.customerEmail,
        status: TicketStatus.CHECKED_IN,
        checkedInAt: checkedInTimestamp,
      },
    });
    ticketRefundedC = await prisma.ticket.create({
      data: {
        ticketToken: `tkt_sec_refunded_${nanoid(18)}`,
        orderId: orderMulti.id,
        eventId: eventA.id,
        ticketTierId: tierAVip.id,
        attendeeName: 'Refunded Guest',
        attendeeEmail: orderMulti.customerEmail,
        status: TicketStatus.REFUNDED,
        refundedAt: new Date('2026-11-29T10:00:00.000Z'),
      },
    });

    orderPending = await prisma.order.create({
      data: {
        orderNumber: `OUT-PEND-${runId.slice(-5).toUpperCase()}`,
        eventId: eventA.id,
        status: OrderStatus.PENDING,
        customerName: 'Pending Buyer',
        customerEmail: `pending.${runId}@example.com`,
        totalInCents: 2500,
        currency: 'USD',
        platformFeeInCents: 250,
        organizerNetInCents: 2250,
        orderAccessToken: `oat_pend_${nanoid(18)}`,
        idempotencyKey: `idem_rec_pend_${runId}`,
        paymentProvider: PaymentProvider.STRIPE,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    ticketPending = await prisma.ticket.create({
      data: {
        ticketToken: `tkt_sec_pend_${nanoid(18)}`,
        orderId: orderPending.id,
        eventId: eventA.id,
        ticketTierId: tierAGa.id,
        attendeeName: 'Pending Buyer',
        attendeeEmail: orderPending.customerEmail,
        status: TicketStatus.ISSUED,
      },
    });

    orderOtherOrg = await prisma.order.create({
      data: {
        orderNumber: `OUT-OTH-${runId.slice(-6).toUpperCase()}`,
        eventId: eventB.id,
        status: OrderStatus.COMPLETED,
        customerName: 'Other Org Buyer',
        customerEmail: `otherorg.${runId}@example.com`,
        totalInCents: 3000,
        currency: 'USD',
        platformFeeInCents: 300,
        organizerNetInCents: 2700,
        orderAccessToken: `oat_oth_${nanoid(18)}`,
        idempotencyKey: `idem_rec_oth_${runId}`,
        paymentProvider: PaymentProvider.STRIPE,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    ticketOtherOrg = await prisma.ticket.create({
      data: {
        ticketToken: `tkt_sec_oth_${nanoid(18)}`,
        orderId: orderOtherOrg.id,
        eventId: eventB.id,
        ticketTierId: tierB.id,
        attendeeName: 'Other Org Buyer',
        attendeeEmail: orderOtherOrg.customerEmail,
        status: TicketStatus.ISSUED,
      },
    });

    createdOrderIds.push(orderMulti.id, orderPending.id, orderOtherOrg.id);
  }, 25_000);

  beforeEach(async () => {
    vi.restoreAllMocks();
    resetEmailServiceTestOptions();
    resetSentOrderConfirmationEmails();
    resetRecordedAdminAuditLogs();
    await resetTicketRecoveryRateLimits();
    await prisma.emailOutbox.deleteMany({
      where: {
        orderId: { in: createdOrderIds },
        dedupeKey: { startsWith: 'ticket_recovery:' },
      },
    });
    if (originalResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalResendKey;
  });

  afterEach(() => {
    resetEmailServiceTestOptions();
    if (originalResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalResendKey;
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      await prisma.checkInLog.deleteMany({ where: { eventId: { in: createdEventIds } } });
    }
    if (createdOrderIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.ticket.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    }
    if (createdEventIds.length > 0) {
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      for (const uid of createdUserIds) {
        await revokeAllUserSessions(uid).catch(() => {});
      }
      await prisma.adminAuditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } });
      await prisma.sessionInvalidation.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('1-5. searches orders by event title, order number (with & without #), buyer name, and buyer email with strict organizer isolation', async () => {
    const suffix = runId.slice(-6);

    // 1. Event title
    const byEvent = await request(app)
      .get('/api/organizer/orders?search=revival')
      .set('Cookie', orgOwnerAuth.cookie);
    expect(byEvent.status).toBe(200);
    expect(byEvent.body.data.orders.map((o: any) => o.id)).toContain(orderMulti.id);
    expect(byEvent.body.data.orders.map((o: any) => o.id)).not.toContain(orderOtherOrg.id);

    // 2a. Order number without #
    const byOrderNoHash = await request(app)
      .get(`/api/organizer/orders?search=${encodeURIComponent(`rec-${suffix.toLowerCase()}`)}`)
      .set('Cookie', orgOwnerAuth.cookie);
    expect(byOrderNoHash.status).toBe(200);
    expect(byOrderNoHash.body.data.orders.map((o: any) => o.id)).toEqual([orderMulti.id]);

    // 2b. Order number with leading # (and whitespace)
    const byOrderHash = await request(app)
      .get(`/api/organizer/orders?search=${encodeURIComponent(`#  OUT-REC-${suffix}`)}`)
      .set('Cookie', orgOwnerAuth.cookie);
    expect(byOrderHash.status).toBe(200);
    expect(byOrderHash.body.data.orders.map((o: any) => o.id)).toEqual([orderMulti.id]);

    // 3. Buyer name
    const byBuyerName = await request(app)
      .get('/api/organizer/orders?search=zainabbuyer')
      .set('Cookie', orgOwnerAuth.cookie);
    expect(byBuyerName.status).toBe(200);
    expect(byBuyerName.body.data.orders.map((o: any) => o.id)).toEqual([orderMulti.id]);

    // 4. Buyer email
    const byBuyerEmail = await request(app)
      .get(`/api/organizer/orders?search=${encodeURIComponent(`ZAINAB.REC.${runId.toUpperCase()}`)}`)
      .set('Cookie', orgOwnerAuth.cookie);
    expect(byBuyerEmail.status).toBe(200);
    expect(byBuyerEmail.body.data.orders.map((o: any) => o.id)).toEqual([orderMulti.id]);

    // 5a. Cross-organizer isolation: otherOrganizer searching "Kilifi" or owner orderNumber never sees orgOwner's orders
    const isolatedSearch = await request(app)
      .get('/api/organizer/orders?search=Kilifi')
      .set('Cookie', otherOrgAuth.cookie);
    expect(isolatedSearch.status).toBe(200);
    expect(isolatedSearch.body.data.orders.map((o: any) => o.id)).toEqual([orderOtherOrg.id]);

    // 5b. Ticket listing authorization: owner, platform ADMIN, and delegated Event Admin (canViewOrders) allowed;
    // otherOrganizer, Event Admin without canViewOrders, and unrelated attendee rejected with 403
    const ownerTicketsRes = await request(app)
      .get(`/api/organizer/orders/${orderMulti.id}/tickets`)
      .set('Cookie', orgOwnerAuth.cookie);
    expect(ownerTicketsRes.status).toBe(200);
    expect(ownerTicketsRes.body.data.eligibleTicketsCount).toBe(2);
    expect(ownerTicketsRes.body.data.tickets.map((t: any) => t.id)).toEqual([
      ticketIssuedA.id,
      ticketCheckedInB.id,
      ticketRefundedC.id,
    ]);
    // Ensure refunded ticket QR token is redacted
    const refundedRow = ownerTicketsRes.body.data.tickets.find((t: any) => t.id === ticketRefundedC.id);
    expect(refundedRow.qrToken).toBeNull();
    expect(refundedRow.resendEligible).toBe(false);

    const teamViewRes = await request(app)
      .get(`/api/organizer/orders/${orderMulti.id}/tickets`)
      .set('Cookie', teamAdminViewerAuth.cookie);
    expect(teamViewRes.status).toBe(200);

    const adminViewRes = await request(app)
      .get(`/api/organizer/orders/${orderMulti.id}/tickets`)
      .set('Cookie', platformAdminAuth.cookie);
    expect(adminViewRes.status).toBe(200);

    for (const badAuth of [otherOrgAuth, teamAdminNoOrdersAuth, attendeeAuth]) {
      const deniedGet = await request(app)
        .get(`/api/organizer/orders/${orderMulti.id}/tickets`)
        .set('Cookie', badAuth.cookie);
      expect(deniedGet.status).toBe(403);

      const deniedResend = await request(app)
        .post(`/api/organizer/orders/${orderMulti.id}/tickets/resend`)
        .set('Cookie', badAuth.cookie)
        .set('X-CSRF-Token', badAuth.csrf)
        .send({});
      expect(deniedResend.status).toBe(403);
    }
    expect(sentOrderConfirmationEmails).toHaveLength(0);
  });

  it('6, 8 & 9. resends all eligible tickets for a multi-ticket order, leaves ticket numbers/QR tokens/check-in status unchanged, and records outbox/audit', async () => {
    const beforeTickets = await prisma.ticket.findMany({
      where: { orderId: orderMulti.id },
      orderBy: { id: 'asc' },
    });
    const beforeOrder = await prisma.order.findUnique({ where: { id: orderMulti.id } });

    const res = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({
      replayed: false,
      scope: 'ORDER',
      orderId: orderMulti.id,
      orderNumber: orderMulti.orderNumber,
      recipientEmail: orderMulti.customerEmail.toLowerCase(),
      resentTicketCount: 2, // ISSUED + CHECKED_IN, excluding REFUNDED
      ticketIds: [ticketIssuedA.id, ticketCheckedInB.id],
      status: 'SENT',
    });

    expect(sentOrderConfirmationEmails).toHaveLength(1);
    const sent = sentOrderConfirmationEmails[0];
    expect(sent.to).toBe(orderMulti.customerEmail.toLowerCase());
    expect(sent.recoveryScope).toBe('ORDER');
    expect(sent.attachmentFilenames).toEqual([`outside-passes-${orderMulti.orderNumber}.pdf`]);
    expect(sent.text).toContain('YOUR TICKETS (2)');
    expect(sent.ticketAccessUrl).toContain(`token=${encodeURIComponent(orderMulti.orderAccessToken)}`);

    // Verify zero mutations to Order, OrderItems, Tickets, QR tokens, or CHECKED_IN state
    const afterTickets = await prisma.ticket.findMany({
      where: { orderId: orderMulti.id },
      orderBy: { id: 'asc' },
    });
    expect(afterTickets).toHaveLength(beforeTickets.length);
    for (let i = 0; i < beforeTickets.length; i++) {
      expect(afterTickets[i].id).toBe(beforeTickets[i].id);
      expect(afterTickets[i].ticketToken).toBe(beforeTickets[i].ticketToken);
      expect(afterTickets[i].status).toBe(beforeTickets[i].status);
      expect(afterTickets[i].checkedInAt?.toISOString() ?? null).toBe(
        beforeTickets[i].checkedInAt?.toISOString() ?? null
      );
    }

    const afterOrder = await prisma.order.findUnique({ where: { id: orderMulti.id } });
    expect(afterOrder?.totalInCents).toBe(beforeOrder?.totalInCents);
    expect(afterOrder?.status).toBe(beforeOrder?.status);

    expect(
      recordedAdminAuditLogs.some(
        (entry) => entry.action === 'ORDER_TICKETS_RESENT' && entry.targetId === orderMulti.id
      )
    ).toBe(true);
  });

  it('7, 8 & 9. resends ONLY the selected individual checked-in ticket without sending or exposing sibling tickets', async () => {
    const res = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketCheckedInB.id}/resend`)
      .set('Cookie', teamAdminViewerAuth.cookie)
      .set('X-CSRF-Token', teamAdminViewerAuth.csrf)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      replayed: false,
      scope: 'TICKET',
      orderId: orderMulti.id,
      resentTicketCount: 1,
      ticketIds: [ticketCheckedInB.id],
      status: 'SENT',
    });

    expect(sentOrderConfirmationEmails).toHaveLength(1);
    const sent = sentOrderConfirmationEmails[0];
    expect(sent.to).toBe(orderMulti.customerEmail.toLowerCase());
    expect(sent.recoveryScope).toBe('TICKET');
    expect(sent.targetTicketId).toBe(ticketCheckedInB.id);
    expect(sent.attachmentFilenames).toEqual([
      `outside-ticket-${orderMulti.orderNumber}-${ticketCheckedInB.id.slice(0, 8).toUpperCase()}.pdf`,
    ]);
    expect(sent.text).toContain('YOUR TICKET (1)');
    expect(sent.text).toContain(ticketCheckedInB.id.slice(0, 8).toUpperCase());
    expect(sent.text).not.toContain(ticketIssuedA.id.slice(0, 8).toUpperCase());

    // Ensure the emailed URL uses scoped ticketAccess, NOT the order-wide orderAccessToken
    expect(sent.ticketAccessUrl).not.toContain(orderMulti.orderAccessToken);
    const parsedUrl = new URL(sent.ticketAccessUrl);
    const ticketAccessParam = parsedUrl.searchParams.get('ticketAccess')!;
    const ticketIdParam = parsedUrl.searchParams.get('ticketId')!;
    expect(ticketIdParam).toBe(ticketCheckedInB.id);
    expect(ticketAccessParam).toMatch(/^st_/);

    // Opening GET /api/orders/:orderNumber with the emailed single-ticket link exposes ONLY ticketCheckedInB
    const scopedViewRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}?ticketId=${encodeURIComponent(ticketIdParam)}&ticketAccess=${encodeURIComponent(ticketAccessParam)}`
    );
    expect(scopedViewRes.status).toBe(200);
    expect(scopedViewRes.body.data.order.tickets).toHaveLength(1);
    expect(scopedViewRes.body.data.order.tickets[0].id).toBe(ticketCheckedInB.id);
    expect(scopedViewRes.body.data.order.tickets[0].ticketToken).toBe(ticketCheckedInB.ticketToken);
    expect(scopedViewRes.body.data.order.tickets[0].status).toBe(TicketStatus.CHECKED_IN);
    expect(scopedViewRes.body.data.order.items).toHaveLength(1);
    expect(scopedViewRes.body.data.order.totalInCents).toBe(tierAGa.priceInCents);
    expect(scopedViewRes.body.data.order.platformFeeInCents).toBeNull();
    expect(scopedViewRes.body.data.order.organizerNetInCents).toBeNull();

    // Unrelated authenticated attendee holding Ticket B scoped link still sees ONLY Ticket B
    const authUserScopedRes = await request(app)
      .get(
        `/api/orders/${orderMulti.orderNumber}?ticketId=${encodeURIComponent(ticketIdParam)}&ticketAccess=${encodeURIComponent(ticketAccessParam)}`
      )
      .set('Cookie', attendeeAuth.cookie);
    expect(authUserScopedRes.status).toBe(200);
    expect(authUserScopedRes.body.data.order.tickets).toHaveLength(1);
    expect(authUserScopedRes.body.data.order.tickets[0].id).toBe(ticketCheckedInB.id);

    // Valid scoped PDF download returns ONLY the single ticket pass PDF (1 page)
    const scopedPdfRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}/tickets/${ticketCheckedInB.id}/pdf?ticketId=${encodeURIComponent(ticketCheckedInB.id)}&ticketAccess=${encodeURIComponent(ticketAccessParam)}`
    );
    expect(scopedPdfRes.status).toBe(200);
    expect(scopedPdfRes.headers['content-type']).toMatch(/application\/pdf/);
    const pdfRaw = Buffer.isBuffer(scopedPdfRes.body)
      ? scopedPdfRes.body.toString('latin1')
      : String(scopedPdfRes.text || '');
    expect(pdfRaw.startsWith('%PDF-')).toBe(true);
    expect((pdfRaw.match(/\/Type\s*\/Page\b(?!s)/g) || []).length).toBe(1);

    // Security rejections: swapping ticketId, missing ticketId, conflicting route/query, tampered token, expired token, wrong order, missing token
    const swapQueryRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}?ticketId=${encodeURIComponent(ticketIssuedA.id)}&ticketAccess=${encodeURIComponent(ticketAccessParam)}`
    );
    expect(swapQueryRes.status).toBe(403);

    const wholeOrderAttemptRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}?ticketAccess=${encodeURIComponent(ticketAccessParam)}`
    );
    expect(wholeOrderAttemptRes.status).toBe(403);

    const siblingSwapRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}/tickets/${ticketIssuedA.id}/pdf?ticketAccess=${encodeURIComponent(ticketAccessParam)}`
    );
    expect(siblingSwapRes.status).toBe(403);

    const conflictPdfRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}/tickets/${ticketIssuedA.id}/pdf?ticketId=${encodeURIComponent(ticketCheckedInB.id)}&ticketAccess=${encodeURIComponent(ticketAccessParam)}`
    );
    expect(conflictPdfRes.status).toBe(403);

    const crossOrderTokenRes = await request(app).get(
      `/api/orders/${orderOtherOrg.orderNumber}?ticketId=${encodeURIComponent(ticketOtherOrg.id)}&ticketAccess=${encodeURIComponent(ticketAccessParam)}`
    );
    expect(crossOrderTokenRes.status).toBe(403);

    const tamperedRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}?ticketId=${encodeURIComponent(ticketCheckedInB.id)}&ticketAccess=${encodeURIComponent(ticketAccessParam.slice(0, -1) + (ticketAccessParam.endsWith('A') ? 'B' : 'A'))}`
    );
    expect(tamperedRes.status).toBe(403);

    const expiredToken = computeScopedTicketAccessToken({
      orderId: orderMulti.id,
      ticketId: ticketCheckedInB.id,
      orderAccessToken: orderMulti.orderAccessToken,
      expiresAtMs: Date.now() - 60_000,
    });
    const expiredRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}?ticketId=${encodeURIComponent(ticketCheckedInB.id)}&ticketAccess=${encodeURIComponent(expiredToken)}`
    );
    expect(expiredRes.status).toBe(403);

    const missingTokenRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}?ticketId=${encodeURIComponent(ticketCheckedInB.id)}`
    );
    expect(missingTokenRes.status).toBe(401);

    // Normal full-order token access continues to show all tickets & full order total
    const buyerOrderRes = await request(app).get(
      `/api/orders/${orderMulti.orderNumber}?token=${encodeURIComponent(orderMulti.orderAccessToken)}`
    );
    expect(buyerOrderRes.status).toBe(200);
    expect(buyerOrderRes.body.data.order.tickets).toHaveLength(3);
    expect(buyerOrderRes.body.data.order.totalInCents).toBe(orderMulti.totalInCents);

    // Checked-in status remains preserved in PostgreSQL and cannot be used for a second admission
    const dbTicket = await prisma.ticket.findUnique({ where: { id: ticketCheckedInB.id } });
    expect(dbTicket?.status).toBe(TicketStatus.CHECKED_IN);
    expect(dbTicket?.checkedInAt?.toISOString()).toBe('2026-11-28T19:45:00.000Z');
    expect(dbTicket?.ticketToken).toBe(ticketCheckedInB.ticketToken);

    // Check-in attempt on ticketCheckedInB is rejected with 409 ALREADY_CHECKED_IN
    const reAdmitRes = await request(app)
      .post('/api/organizer/check-in')
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({ token: ticketCheckedInB.ticketToken, eventId: eventA.id });
    expect(reAdmitRes.status).toBe(409);
    expect(reAdmitRes.body.error.code).toBe('ALREADY_CHECKED_IN');
  }, 20_000);

  it('10. rejects invalid order/ticket combinations, non-completed orders, and refunded/cancelled/refund-pending tickets', async () => {
    // Ticket belongs to another order/organizer -> 404
    const crossOrderRes = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketOtherOrg.id}/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({});
    expect(crossOrderRes.status).toBe(404);

    // Non-existent ticket on valid order -> 404
    const missingTicketRes = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/non-existent-ticket-id/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({});
    expect(missingTicketRes.status).toBe(404);

    // Refunded, Cancelled, and Refund-Pending tickets -> 400
    const refundedRes = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketRefundedC.id}/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({});
    expect(refundedRes.status).toBe(400);

    try {
      await prisma.ticket.update({
        where: { id: ticketRefundedC.id },
        data: { status: TicketStatus.CANCELLED },
      });
      const cancelledRes = await request(app)
        .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketRefundedC.id}/resend`)
        .set('Cookie', orgOwnerAuth.cookie)
        .set('X-CSRF-Token', orgOwnerAuth.csrf)
        .send({});
      expect(cancelledRes.status).toBe(400);

      await prisma.ticket.update({
        where: { id: ticketRefundedC.id },
        data: { status: TicketStatus.REFUND_PENDING },
      });
      const refundPendingRes = await request(app)
        .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketRefundedC.id}/resend`)
        .set('Cookie', orgOwnerAuth.cookie)
        .set('X-CSRF-Token', orgOwnerAuth.csrf)
        .send({});
      expect(refundPendingRes.status).toBe(400);
    } finally {
      await prisma.ticket.update({
        where: { id: ticketRefundedC.id },
        data: { status: TicketStatus.REFUNDED },
      });
    }

    // Non-completed (PENDING) order -> 400
    const pendingRes = await request(app)
      .post(`/api/organizer/orders/${orderPending.id}/tickets/${ticketPending.id}/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({});
    expect(pendingRes.status).toBe(400);

    expect(sentOrderConfirmationEmails).toHaveLength(0);
  });

  it('11. surfaces email delivery failures explicitly without silently succeeding, preserves post-retry cooldown/idempotency, and leaves financial/inventory records untouched', async () => {
    const beforeTier = await prisma.ticketTier.findUnique({ where: { id: tierAVip.id } });
    const beforeOrder = await prisma.order.findUnique({ where: { id: orderMulti.id } });

    // Force Resend path with missing RESEND_API_KEY -> real EmailDeliveryError
    const failedIdemKey = `idem-fail-${nanoid(8)}`;
    delete process.env.RESEND_API_KEY;
    setEmailServiceTestOptions({ useResendInTest: true });

    const failRes = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .set('Idempotency-Key', failedIdemKey)
      .send({});

    expect(failRes.status).toBe(502);
    expect(failRes.body.success).toBe(false);
    expect(failRes.body.error.message).toMatch(/Failed to send ticket email/i);
    expect(sentOrderConfirmationEmails).toHaveLength(0);

    const failedOutbox = await prisma.emailOutbox.findFirst({
      where: {
        orderId: orderMulti.id,
        dedupeKey: { startsWith: `ticket_recovery:order_all:${orderMulti.id}:` },
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(failedOutbox?.status).toBe(EmailOutboxStatus.FAILED_PERMANENT);
    expect(failedOutbox?.lastErrorCode).toBe('EMAIL_DELIVERY_REJECTED');
    expect(
      recordedAdminAuditLogs.some(
        (entry) => entry.action === 'TICKET_RESEND_FAILED' && entry.targetId === orderMulti.id
      )
    ).toBe(true);

    // Restore test-recorder delivery
    resetEmailServiceTestOptions();

    // Reusing the exact failed Idempotency-Key returns clear 409 conflict without double-dispatching stale failed outbox
    const staleKeyRetryRes = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .set('Idempotency-Key', failedIdemKey)
      .send({});
    expect(staleKeyRetryRes.status).toBe(409);
    expect(staleKeyRetryRes.body.error.code).toBe('TICKET_RESEND_IDEMPOTENCY_FAILED');

    // Legitimate retry succeeds immediately (failed attempt did not lock Redis cooldown) and sends original tickets
    const retryKey = `idem-retry-${nanoid(8)}`;
    const retryRes = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .set('Idempotency-Key', retryKey)
      .send({});

    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.status).toBe('SENT');
    expect(retryRes.body.data.ticketIds).toEqual([ticketIssuedA.id, ticketCheckedInB.id]);
    expect(sentOrderConfirmationEmails).toHaveLength(1);

    // Replay of retry's Idempotency-Key is idempotent (replayed:true, 0 extra emails)
    const replayAfterRetry = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .set('Idempotency-Key', retryKey)
      .send({});
    expect(replayAfterRetry.status).toBe(200);
    expect(replayAfterRetry.body.data.replayed).toBe(true);
    expect(sentOrderConfirmationEmails).toHaveLength(1);

    // Rapid duplicate click without retryKey triggers 429 cooldown even after prior failure+retry sequence
    const cooldownAfterRetry = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({});
    expect(cooldownAfterRetry.status).toBe(429);
    expect(cooldownAfterRetry.body.error.code).toBe('TICKET_RESEND_COOLDOWN');
    expect(sentOrderConfirmationEmails).toHaveLength(1);

    // Confirm zero modifications to order financial ledger fields, tier inventory, or ticket count
    const afterTier = await prisma.ticketTier.findUnique({ where: { id: tierAVip.id } });
    const afterOrder = await prisma.order.findUnique({ where: { id: orderMulti.id } });
    expect(afterTier?.totalCapacity).toBe(beforeTier?.totalCapacity);
    expect(afterTier?.reservedQuantity).toBe(beforeTier?.reservedQuantity);
    expect(afterTier?.soldQuantity).toBe(beforeTier?.soldQuantity);
    expect(afterOrder?.totalInCents).toBe(beforeOrder?.totalInCents);
    expect(afterOrder?.platformFeeInCents).toBe(beforeOrder?.platformFeeInCents);
    expect(afterOrder?.organizerNetInCents).toBe(beforeOrder?.organizerNetInCents);
    expect(afterOrder?.paymentReference).toBe(beforeOrder?.paymentReference);
    expect(afterOrder?.status).toBe(beforeOrder?.status);
  });

  it('12. prevents unintended duplicate sends on idempotent replays and rapid duplicate clicks without creating extra tickets', async () => {
    const idemKey = `idem-dup-${nanoid(8)}`;

    // Same Idempotency-Key replay returns replayed:true without sending a second email
    const first = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketIssuedA.id}/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .set('Idempotency-Key', idemKey)
      .send({});
    expect(first.status).toBe(200);
    expect(first.body.data.replayed).toBe(false);

    const replay = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketIssuedA.id}/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .set('Idempotency-Key', idemKey)
      .send({});
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.outboxId).toBe(first.body.data.outboxId);
    expect(sentOrderConfirmationEmails).toHaveLength(1);

    // Rapid second request without the same Idempotency-Key within cooldown is blocked with 429
    const doubleClick = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketIssuedA.id}/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({});
    expect(doubleClick.status).toBe(429);
    expect(doubleClick.body.error.code).toBe('TICKET_RESEND_COOLDOWN');
    expect(sentOrderConfirmationEmails).toHaveLength(1);

    // Independent ticket on same order can still be resent immediately without being blocked by ticket A cooldown
    const otherTicketRes = await request(app)
      .post(`/api/organizer/orders/${orderMulti.id}/tickets/${ticketCheckedInB.id}/resend`)
      .set('Cookie', orgOwnerAuth.cookie)
      .set('X-CSRF-Token', orgOwnerAuth.csrf)
      .send({});
    expect(otherTicketRes.status).toBe(200);
    expect(sentOrderConfirmationEmails).toHaveLength(2);

    const ticketCount = await prisma.ticket.count({ where: { orderId: orderMulti.id } });
    expect(ticketCount).toBe(3);
  });
});
