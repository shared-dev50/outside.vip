import jwt from 'jsonwebtoken';
import request from 'supertest';
import { nanoid } from 'nanoid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccountStatus,
  EventStatus,
  EventTeamRole,
  LedgerBalanceType,
  LedgerEntryType,
  OrderStatus,
  PaymentProvider,
  Role,
  TeamMemberStatus,
  TicketTierStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import {
  recordActualStripeFee,
  recordDisputeLedger,
  recordTicketRefundLedgerInTx,
  recordTicketSalePending,
  settleOrderEarnings,
} from '../modules/finance/ledger.service.js';

describe('Organizer Finance — Event-Specific Financial Breakdown (GET /api/organizer/finance/events)', () => {
  const runId = `${Date.now()}_${nanoid(6)}`;
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];

  let organizerA: { id: string; email: string; token: string };
  let organizerB: { id: string; email: string; token: string };
  let delegatedAdminOrg: { id: string; email: string; token: string };
  let attendeeUser: { id: string; email: string; token: string };

  let eventA: { id: string; title: string; slug: string; tierId: string };
  let eventB: { id: string; title: string; slug: string; tierId: string };
  let eventOtherOrg: { id: string; title: string; slug: string; tierId: string };

  async function createUser(tag: string, role: Role) {
    const email = `org_evt_fin_${tag}_${runId}@outside.vip`;
    const user = await prisma.user.create({
      data: {
        email,
        name: `Org Finance ${tag}`,
        role,
        emailVerified: true,
        ...(role === Role.ORGANIZER
          ? {
              organizer: {
                create: {
                  displayName: `Studio ${tag}`,
                  slug: `studio-${tag}-${runId}`.toLowerCase(),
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
    return { id: user.id, email: user.email, token };
  }

  async function createEventWithTier(params: {
    organizerId: string;
    title: string;
    slugSuffix: string;
    startAt: Date;
    priceInCents: number;
    status?: EventStatus;
  }) {
    const event = await prisma.event.create({
      data: {
        organizerId: params.organizerId,
        title: params.title,
        description: 'Organizer event finance breakdown test',
        coverImageUrl: 'https://example.com/cover.jpg',
        venueName: 'Main Hall',
        venueAddress: '100 Main St',
        city: 'Miami',
        country: 'United States',
        slug: `fin-brk-${params.slugSuffix}-${runId}`.toLowerCase(),
        category: 'MUSIC',
        status: params.status ?? EventStatus.PUBLISHED,
        startAt: params.startAt,
        endAt: new Date(params.startAt.getTime() + 4 * 3600_000),
        timezone: 'America/New_York',
        ticketTiers: {
          create: {
            name: 'General Admission',
            priceInCents: params.priceInCents,
            currency: 'USD',
            totalCapacity: 100,
            soldQuantity: 0,
            reservedQuantity: 0,
            minPerOrder: 1,
            maxPerOrder: 10,
            status: TicketTierStatus.ACTIVE,
          },
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(event.id);
    return {
      id: event.id,
      title: event.title,
      slug: event.slug,
      tierId: event.ticketTiers[0].id,
    };
  }

  async function createPaidOrder(params: {
    eventId: string;
    tierId: string;
    organizerNetInCents: number;
    platformFeeInCents: number;
    serviceFeeInCents: number;
    processingFeeInCents: number;
    status?: OrderStatus;
    quantity?: number;
  }) {
    const totalInCents =
      params.organizerNetInCents +
      params.platformFeeInCents +
      params.serviceFeeInCents +
      params.processingFeeInCents;
    const order = await prisma.order.create({
      data: {
        orderNumber: `FIN-${nanoid(8).toUpperCase()}`,
        eventId: params.eventId,
        status: params.status ?? OrderStatus.COMPLETED,
        customerEmail: `buyer_${nanoid(6)}@outside.vip`,
        customerName: 'Test Buyer',
        totalInCents,
        currency: 'USD',
        platformFeeInCents: params.platformFeeInCents + params.serviceFeeInCents,
        organizerNetInCents: params.organizerNetInCents,
        checkoutPlatformFeeInCents: params.platformFeeInCents,
        checkoutServiceFeeInCents: params.serviceFeeInCents,
        checkoutProcessingFeeInCents: params.processingFeeInCents,
        checkoutServiceFeePerTicketInCents: 50,
        idempotencyKey: `idem_fin_${nanoid(12)}`,
        paymentProvider: PaymentProvider.STRIPE,
        paymentReference: `pi_fin_${nanoid(14)}`,
        expiresAt: new Date(Date.now() + 30 * 60_000),
        items: {
          create: {
            ticketTierId: params.tierId,
            quantity: params.quantity ?? 1,
            unitPriceInCents: params.organizerNetInCents,
            subtotalInCents: params.organizerNetInCents,
          },
        },
      },
    });
    createdOrderIds.push(order.id);
    return order;
  }

  beforeAll(async () => {
    organizerA = await createUser('org_a', Role.ORGANIZER);
    organizerB = await createUser('org_b', Role.ORGANIZER);
    delegatedAdminOrg = await createUser('team_admin', Role.ORGANIZER);
    attendeeUser = await createUser('attendee', Role.ATTENDEE);

    const now = Date.now();
    eventA = await createEventWithTier({
      organizerId: organizerA.id,
      title: 'Rooftop Sessions',
      slugSuffix: 'event-a',
      startAt: new Date(now + 10 * 86400_000),
      priceInCents: 10000,
    });
    eventB = await createEventWithTier({
      organizerId: organizerA.id,
      title: 'Warehouse Afterhours',
      slugSuffix: 'event-b',
      startAt: new Date(now + 5 * 86400_000),
      priceInCents: 8000,
    });
    eventOtherOrg = await createEventWithTier({
      organizerId: organizerB.id,
      title: 'Other Organizer Festival',
      slugSuffix: 'event-other',
      startAt: new Date(now + 12 * 86400_000),
      priceInCents: 6000,
    });

    // Grant delegatedAdminOrg Event Team ADMIN with canViewOrders on Event A
    await prisma.eventTeamMember.create({
      data: {
        eventId: eventA.id,
        userId: delegatedAdminOrg.id,
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: {
          canViewOrders: true,
          canManageTickets: true,
          canEditEventDetails: true,
        },
      },
    });

    // ------------------------------------------------------------------
    // EVENT A SCENARIOS:
    // 1) Order A1: $100 organizer net ($114.11 buyer paid). Pre-settlement
    //    partial refund of $40, then settled ($60 cleared, $0 pending).
    //    Also reconciles actual Stripe fee ($3.61) separately from estimate ($3.61).
    // 2) Order A2: $50 organizer net ($57.16 buyer paid), stays PENDING.
    // 3) Order A3: Expired late-payment auto-refunded ($57.16, status REFUNDED)
    //    that NEVER posted TICKET_SALE_PENDING -> MUST BE EXCLUDED!
    // ------------------------------------------------------------------
    const orderA1 = await createPaidOrder({
      eventId: eventA.id,
      tierId: eventA.tierId,
      organizerNetInCents: 10000,
      platformFeeInCents: 1000,
      serviceFeeInCents: 50,
      processingFeeInCents: 361, // buyer total = 11411
    });

    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: orderA1.id,
        stripeChargeId: `ch_a1_${runId}`,
      });
      await recordActualStripeFee(tx, {
        stripeChargeId: `ch_a1_${runId}`,
        actualFeeInCents: 355, // deliberately distinct from 361 estimate
        currency: 'USD',
        orderId: orderA1.id,
      });
      await recordTicketRefundLedgerInTx(tx, {
        orderId: orderA1.id,
        orderRefundId: `or_a1_pre_${runId}`,
        amountInCents: 4420,
        ticketSubtotalInCents: 4000,
        platformFeeReversedInCents: 400,
        serviceFeeReversedInCents: 20,
        processingFeeInCents: 0,
        organizerDebitInCents: 4000,
        platformExpenseInCents: 0,
        stripeRefundId: `re_a1_pre_${runId}`,
        reason: 'Partial pre-settlement refund',
      });
      await settleOrderEarnings(tx, {
        orderId: orderA1.id,
        stripeChargeId: `ch_a1_${runId}`,
      });
    });

    const orderA2 = await createPaidOrder({
      eventId: eventA.id,
      tierId: eventA.tierId,
      organizerNetInCents: 5000,
      platformFeeInCents: 500,
      serviceFeeInCents: 50,
      processingFeeInCents: 166, // buyer total = 5716
    });

    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: orderA2.id,
        stripeChargeId: `ch_a2_${runId}`,
      });
    });

    // Expired late-payment order later marked REFUNDED without any ticket sale ledger entry
    await createPaidOrder({
      eventId: eventA.id,
      tierId: eventA.tierId,
      organizerNetInCents: 5000,
      platformFeeInCents: 500,
      serviceFeeInCents: 50,
      processingFeeInCents: 166,
      status: OrderStatus.REFUNDED,
    });

    // ------------------------------------------------------------------
    // EVENT B SCENARIOS:
    // 1) Order B1: $80 organizer net ($91.50 buyer paid), settles ($80 cleared),
    //    then post-settlement partial refund of $30 ($50 cleared remaining).
    // 2) Order B2: $40 organizer net ($46.19 buyer paid), settles ($40 cleared),
    //    then fully refunded after settlement ($40 refund -> order status REFUNDED,
    //    MUST still be included in gross sales & refunds, net = $0).
    // 3) Order B3: $70 organizer net ($80.17 buyer paid), settles ($70 cleared),
    //    then loses a $25 dispute (DISPUTE_LOST -> net reduced by $25).
    // 4) Pooled organizer withdrawal of $50 (eventId = null) -> must NOT distort event rows.
    // ------------------------------------------------------------------
    const orderB1 = await createPaidOrder({
      eventId: eventB.id,
      tierId: eventB.tierId,
      organizerNetInCents: 8000,
      platformFeeInCents: 800,
      serviceFeeInCents: 50,
      processingFeeInCents: 300, // buyer total = 9150
    });

    const orderB2 = await createPaidOrder({
      eventId: eventB.id,
      tierId: eventB.tierId,
      organizerNetInCents: 4000,
      platformFeeInCents: 400,
      serviceFeeInCents: 50,
      processingFeeInCents: 169, // buyer total = 4619
      status: OrderStatus.REFUNDED,
    });

    const orderB3 = await createPaidOrder({
      eventId: eventB.id,
      tierId: eventB.tierId,
      organizerNetInCents: 7000,
      platformFeeInCents: 700,
      serviceFeeInCents: 50,
      processingFeeInCents: 267, // buyer total = 8017
    });

    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: orderB1.id,
        stripeChargeId: `ch_b1_${runId}`,
        autoSettle: true,
      });
      await recordTicketRefundLedgerInTx(tx, {
        orderId: orderB1.id,
        orderRefundId: `or_b1_post_${runId}`,
        amountInCents: 3300,
        ticketSubtotalInCents: 3000,
        platformFeeReversedInCents: 300,
        serviceFeeReversedInCents: 0,
        processingFeeInCents: 0,
        organizerDebitInCents: 3000,
        platformExpenseInCents: 0,
        stripeRefundId: `re_b1_post_${runId}`,
        reason: 'Post-settlement partial refund',
      });

      await recordTicketSalePending(tx, {
        orderId: orderB2.id,
        stripeChargeId: `ch_b2_${runId}`,
        autoSettle: true,
      });
      await recordTicketRefundLedgerInTx(tx, {
        orderId: orderB2.id,
        orderRefundId: `or_b2_full_${runId}`,
        amountInCents: 4450,
        ticketSubtotalInCents: 4000,
        platformFeeReversedInCents: 400,
        serviceFeeReversedInCents: 50,
        processingFeeInCents: 0,
        organizerDebitInCents: 4000,
        platformExpenseInCents: 0,
        stripeRefundId: `re_b2_full_${runId}`,
        reason: 'Full post-settlement refund',
      });

      await recordTicketSalePending(tx, {
        orderId: orderB3.id,
        stripeChargeId: `ch_b3_${runId}`,
        autoSettle: true,
      });
      await recordDisputeLedger(tx, {
        stripeDisputeId: `dp_b3_${runId}`,
        stripeChargeId: `ch_b3_${runId}`,
        orderId: orderB3.id,
        amountInCents: 2863, // proportional organizer liability = round((2863/8017)*7000) = 2500
        currency: 'USD',
        status: 'lost',
        reason: 'fraudulent',
      });

      // Record a pooled organizer-level withdrawal (eventId = null) to prove withdrawals don't skew event rows
      await tx.organizerBalance.update({
        where: { userId: organizerA.id },
        data: {
          availableBalanceInCents: { decrement: 5000 },
          transferredBalanceInCents: { increment: 5000 },
        },
      });
      await tx.financialLedgerEntry.create({
        data: {
          organizerId: organizerA.id,
          eventId: null,
          type: LedgerEntryType.TRANSFER_INITIATED,
          balanceType: LedgerBalanceType.AVAILABLE,
          amountInCents: -5000,
          currency: 'USD',
          description: 'Pooled organizer withdrawal',
        },
      });
    });

    // ------------------------------------------------------------------
    // OTHER ORGANIZER EVENT (for strict ownership isolation check)
    // ------------------------------------------------------------------
    const otherOrder = await createPaidOrder({
      eventId: eventOtherOrg.id,
      tierId: eventOtherOrg.tierId,
      organizerNetInCents: 6000,
      platformFeeInCents: 600,
      serviceFeeInCents: 50,
      processingFeeInCents: 230, // buyer total = 6880
    });
    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: otherOrder.id,
        stripeChargeId: `ch_other_${runId}`,
      });
    });
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.financialLedgerEntry.deleteMany({
        where: { organizerId: { in: createdUserIds } },
      });
      await prisma.organizerBalance.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
    }
    if (createdOrderIds.length > 0) {
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    }
    if (createdEventIds.length > 0) {
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('1. Separates multi-event sales, refunds, dispute losses, fees, pending, and cleared earnings accurately and reconciles pending with OrganizerBalance', async () => {
    const [eventsRes, balanceRes] = await Promise.all([
      request(app)
        .get('/api/organizer/finance/events')
        .set('Authorization', `Bearer ${organizerA.token}`),
      request(app)
        .get('/api/organizer/finance/balance')
        .set('Authorization', `Bearer ${organizerA.token}`),
    ]);

    expect(eventsRes.status).toBe(200);
    expect(balanceRes.status).toBe(200);

    const data = eventsRes.body.data;
    expect(data.events).toHaveLength(2);

    const rowA = data.events.find((e: any) => e.eventId === eventA.id);
    const rowB = data.events.find((e: any) => e.eventId === eventB.id);
    expect(rowA).toBeDefined();
    expect(rowB).toBeDefined();

    // Event A:
    // - Order A1 ($114.11 gross, $100 net, -$40 pre-settlement refund -> $60 cleared, $0 pending)
    // - Order A2 ($57.16 gross, $50 net, pending $50)
    // - Order A3 (expired late-payment auto-refunded) MUST be excluded
    expect(rowA.paidOrderCount).toBe(2);
    expect(rowA.grossSalesInCents).toBe(11411 + 5716);
    expect(rowA.grossOrganizerEarningsInCents).toBe(15000);
    expect(rowA.organizerRefundsInCents).toBe(4000);
    expect(rowA.disputeLossesInCents).toBe(0);
    expect(rowA.netOrganizerEarningsInCents).toBe(11000); // 15000 - 4000 (no double subtraction!)
    expect(rowA.pendingInCents).toBe(5000); // Order A2 only
    expect(rowA.clearedInCents).toBe(6000); // Order A1 net settled ($100 - $40)

    // Estimated buyer-paid Stripe fees (361 + 166 = 527) separated from actual Stripe expense (355)
    expect(rowA.estimatedStripeFeeInCents).toBe(361 + 166);
    expect(rowA.actualStripeFeeInCents).toBe(355);
    expect(rowA.buyerPlatformFeeInCents).toBe(1500);
    expect(rowA.buyerServiceFeeInCents).toBe(100);
    expect(rowA.platformFeeReversalsInCents).toBe(420);

    // Event B:
    // - Order B1 ($91.50 gross, $80 net, $30 post-settlement refund -> $50 cleared)
    // - Order B2 ($46.19 gross, $40 net, $40 full refund -> $0 cleared, still counted in gross sales)
    // - Order B3 ($80.17 gross, $70 net, $70 cleared, $25 dispute loss)
    expect(rowB.paidOrderCount).toBe(3);
    expect(rowB.grossSalesInCents).toBe(9150 + 4619 + 8017);
    expect(rowB.grossOrganizerEarningsInCents).toBe(19000);
    expect(rowB.organizerRefundsInCents).toBe(7000);
    expect(rowB.disputeLossesInCents).toBe(2500);
    expect(rowB.netOrganizerEarningsInCents).toBe(19000 - 7000 - 2500); // 9500
    expect(rowB.pendingInCents).toBe(0);
    expect(rowB.clearedInCents).toBe(8000 - 3000 + 4000 - 4000 + 7000); // 12000

    // Totals match sum of both events
    expect(data.totals.grossSalesInCents).toBe(rowA.grossSalesInCents + rowB.grossSalesInCents);
    expect(data.totals.organizerRefundsInCents).toBe(11000);
    expect(data.totals.disputeLossesInCents).toBe(2500);
    expect(data.totals.netOrganizerEarningsInCents).toBe(20500);
    expect(data.totals.pendingInCents).toBe(5000);
    expect(data.totals.clearedInCents).toBe(18000);

    // Exact pending reconciliation against account-level OrganizerBalance
    expect(data.reconciliation.accountPendingInCents).toBe(balanceRes.body.data.pendingInCents);
    expect(data.reconciliation.eventsPendingTotalInCents).toBe(5000);
    expect(data.reconciliation.unattributedPendingInCents).toBe(0);
    expect(data.reconciliation.pendingReconciled).toBe(true);

    // Existing account-level balance endpoint remains completely unchanged (reflects pooled $50 withdrawal)
    expect(balanceRes.body.data.pendingInCents).toBe(5000);
    expect(balanceRes.body.data.availableInCents).toBe(18000 - 5000); // 13000
    expect(balanceRes.body.data.transferredInCents).toBe(5000);
  });

  it('2. Identifies legitimate unattributed pending entries while preserving pending reconciliation', async () => {
    const unattributedEntry = await prisma.financialLedgerEntry.create({
      data: {
        organizerId: organizerA.id,
        eventId: null,
        type: LedgerEntryType.ADJUSTMENT,
        balanceType: LedgerBalanceType.PENDING,
        amountInCents: 1250,
        currency: 'USD',
        description: 'Manual pending adjustment without event attribution',
      },
    });
    await prisma.organizerBalance.update({
      where: { userId: organizerA.id },
      data: { pendingBalanceInCents: { increment: 1250 } },
    });

    try {
      const res = await request(app)
        .get('/api/organizer/finance/events')
        .set('Authorization', `Bearer ${organizerA.token}`);

      expect(res.status).toBe(200);
      expect(res.body.data.reconciliation.eventsPendingTotalInCents).toBe(5000);
      expect(res.body.data.reconciliation.unattributedPendingInCents).toBe(1250);
      expect(res.body.data.reconciliation.unattributedEntryCount).toBe(1);
      expect(res.body.data.reconciliation.accountPendingInCents).toBe(6250);
      expect(res.body.data.reconciliation.pendingReconciled).toBe(true);
    } finally {
      await prisma.financialLedgerEntry.delete({ where: { id: unattributedEntry.id } });
      await prisma.organizerBalance.update({
        where: { userId: organizerA.id },
        data: { pendingBalanceInCents: { decrement: 1250 } },
      });
    }
  });

  it('3. Enforces strict organizer ownership isolation across /finance/events and /finance/ledger?eventId', async () => {
    // Attendee forbidden
    const attendeeRes = await request(app)
      .get('/api/organizer/finance/events')
      .set('Authorization', `Bearer ${attendeeUser.token}`);
    expect(attendeeRes.status).toBe(403);

    // Organizer B sees ONLY Organizer B's event, never Organizer A's events
    const orgBRes = await request(app)
      .get('/api/organizer/finance/events')
      .set('Authorization', `Bearer ${organizerB.token}`);
    expect(orgBRes.status).toBe(200);
    expect(orgBRes.body.data.events).toHaveLength(1);
    expect(orgBRes.body.data.events[0].eventId).toBe(eventOtherOrg.id);
    expect(orgBRes.body.data.events[0].grossSalesInCents).toBe(6880);
    expect(orgBRes.body.data.events[0].pendingInCents).toBe(6000);

    // Delegated Event Team Admin does NOT see Organizer A's event in their own finance breakdown
    const teamAdminRes = await request(app)
      .get('/api/organizer/finance/events')
      .set('Authorization', `Bearer ${delegatedAdminOrg.token}`);
    expect(teamAdminRes.status).toBe(200);
    expect(teamAdminRes.body.data.events).toHaveLength(0);

    // Ledger filter by eventId returns strictly matching entries for owner and zero for non-owner
    const ledgerEventARes = await request(app)
      .get(`/api/organizer/finance/ledger?eventId=${eventA.id}`)
      .set('Authorization', `Bearer ${organizerA.token}`);
    expect(ledgerEventARes.status).toBe(200);
    expect(ledgerEventARes.body.data.entries.length).toBeGreaterThan(0);
    expect(
      ledgerEventARes.body.data.entries.every((e: any) => e.event?.id === eventA.id)
    ).toBe(true);

    const crossOrgLedgerRes = await request(app)
      .get(`/api/organizer/finance/ledger?eventId=${eventA.id}`)
      .set('Authorization', `Bearer ${organizerB.token}`);
    expect(crossOrgLedgerRes.status).toBe(200);
    expect(crossOrgLedgerRes.body.data.entries).toHaveLength(0);
  });

  it('4. Supports server-side pagination (10/25/50), search, status filters (all/upcoming/past/cancelled), sorting, and page-independent totals across 12 events', async () => {
    const scaleOrg = await createUser('scale_org', Role.ORGANIZER);
    const now = Date.now();
    const dayMs = 86400_000;

    // Create 12 events:
    // - 5 upcoming (non-cancelled, endAt >= now)
    // - 4 past (non-cancelled, endAt < now)
    // - 3 cancelled (2 future dates, 1 past date — must always be included in `all` and `cancelled`)
    const specs: Array<{
      title: string;
      offsetDays: number;
      status: EventStatus;
      netCents: number;
      settled: boolean;
    }> = [
      { title: 'Sunset Roof 01', offsetDays: 20, status: EventStatus.PUBLISHED, netCents: 3000, settled: true },
      { title: 'Neon Loft 02', offsetDays: 18, status: EventStatus.PUBLISHED, netCents: 9000, settled: true },
      { title: 'Sunset Gala 03', offsetDays: 15, status: EventStatus.PUBLISHED, netCents: 1500, settled: false },
      { title: 'Harbor Beat 04', offsetDays: 10, status: EventStatus.PUBLISHED, netCents: 6000, settled: true },
      { title: 'Garden Live 05', offsetDays: 5, status: EventStatus.DRAFT, netCents: 0, settled: false },
      { title: 'Past Jazz 06', offsetDays: -2, status: EventStatus.PUBLISHED, netCents: 4500, settled: true },
      { title: 'Past Sunset 07', offsetDays: -5, status: EventStatus.PUBLISHED, netCents: 12000, settled: true },
      { title: 'Past Club 08', offsetDays: -10, status: EventStatus.PUBLISHED, netCents: 2000, settled: true },
      { title: 'Past Vinyl 09', offsetDays: -15, status: EventStatus.PUBLISHED, netCents: 5000, settled: false },
      { title: 'Cancelled Beach 10', offsetDays: 12, status: EventStatus.CANCELLED, netCents: 4000, settled: false },
      { title: 'Cancelled Sunset 11', offsetDays: 8, status: EventStatus.CANCELLED, netCents: 2500, settled: false },
      { title: 'Cancelled Past 12', offsetDays: -20, status: EventStatus.CANCELLED, netCents: 1000, settled: false },
    ];

    let expectedAllNet = 0;
    let expectedAllGross = 0;
    let expectedAllPending = 0;
    let expectedAllCleared = 0;
    let expectedUpcomingNet = 0;
    let expectedPastNet = 0;
    let expectedCancelledNet = 0;
    let expectedSunsetNet = 0;

    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      const startAt = new Date(now + sp.offsetDays * dayMs);
      const ev = await createEventWithTier({
        organizerId: scaleOrg.id,
        title: sp.title,
        slugSuffix: `scale-${i + 1}`,
        startAt,
        priceInCents: Math.max(1000, sp.netCents),
        status: sp.status,
      });

      if (sp.netCents > 0) {
        const platformFee = Math.round(sp.netCents * 0.1);
        const serviceFee = 50;
        const processingFee = 100;
        const gross = sp.netCents + platformFee + serviceFee + processingFee;

        const order = await createPaidOrder({
          eventId: ev.id,
          tierId: ev.tierId,
          organizerNetInCents: sp.netCents,
          platformFeeInCents: platformFee,
          serviceFeeInCents: serviceFee,
          processingFeeInCents: processingFee,
        });

        await prisma.$transaction(async (tx) => {
          await recordTicketSalePending(tx, {
            orderId: order.id,
            stripeChargeId: `ch_scale_${i}_${runId}`,
            autoSettle: sp.settled && sp.status !== EventStatus.CANCELLED,
          });
        });

        expectedAllNet += sp.netCents;
        expectedAllGross += gross;
        if (sp.settled && sp.status !== EventStatus.CANCELLED) {
          expectedAllCleared += sp.netCents;
        } else {
          expectedAllPending += sp.netCents;
        }
        if (sp.status === EventStatus.CANCELLED) {
          expectedCancelledNet += sp.netCents;
        } else if (sp.offsetDays >= 0) {
          expectedUpcomingNet += sp.netCents;
        } else {
          expectedPastNet += sp.netCents;
        }
        if (sp.title.toLowerCase().includes('sunset')) {
          expectedSunsetNet += sp.netCents;
        }
      }
    }

    // 1) Default page 1 (pageSize=10, status=all, sort=newest)
    const p1Res = await request(app)
      .get('/api/organizer/finance/events')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(p1Res.status).toBe(200);
    expect(p1Res.body.data.events).toHaveLength(10);
    expect(p1Res.body.data.pagination).toEqual({
      page: 1,
      pageSize: 10,
      totalItems: 12,
      totalPages: 2,
      hasPreviousPage: false,
      hasNextPage: true,
    });
    // Totals reflect ALL 12 events (including cancelled), NOT just the 10 on page 1
    expect(p1Res.body.data.totals.netOrganizerEarningsInCents).toBe(expectedAllNet);
    expect(p1Res.body.data.totals.grossSalesInCents).toBe(expectedAllGross);
    expect(p1Res.body.data.totals.pendingInCents).toBe(expectedAllPending);
    expect(p1Res.body.data.totals.clearedInCents).toBe(expectedAllCleared);
    expect(p1Res.body.data.reconciliation.pendingReconciled).toBe(true);

    // Verify newest-first ordering on page 1
    for (let i = 1; i < p1Res.body.data.events.length; i++) {
      expect(
        Date.parse(p1Res.body.data.events[i - 1].startAt)
      ).toBeGreaterThanOrEqual(Date.parse(p1Res.body.data.events[i].startAt));
    }

    // 2) Page 2 returns remaining 2 events, with IDENTICAL All Events Totals
    const p2Res = await request(app)
      .get('/api/organizer/finance/events?page=2&pageSize=10')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(p2Res.status).toBe(200);
    expect(p2Res.body.data.events).toHaveLength(2);
    expect(p2Res.body.data.pagination).toEqual({
      page: 2,
      pageSize: 10,
      totalItems: 12,
      totalPages: 2,
      hasPreviousPage: true,
      hasNextPage: false,
    });
    expect(p2Res.body.data.totals).toEqual(p1Res.body.data.totals);

    // 3) Page size 25 returns all 12 events on page 1
    const ps25Res = await request(app)
      .get('/api/organizer/finance/events?pageSize=25')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(ps25Res.status).toBe(200);
    expect(ps25Res.body.data.events).toHaveLength(12);
    expect(ps25Res.body.data.pagination.totalPages).toBe(1);
    expect(ps25Res.body.data.totals).toEqual(p1Res.body.data.totals);

    // 4) Status filters: upcoming (5), past (4), cancelled (3) — sum to 12 with exact totals
    const upcomingRes = await request(app)
      .get('/api/organizer/finance/events?status=upcoming')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(upcomingRes.status).toBe(200);
    expect(upcomingRes.body.data.pagination.totalItems).toBe(5);
    expect(upcomingRes.body.data.totals.netOrganizerEarningsInCents).toBe(expectedUpcomingNet);
    expect(upcomingRes.body.data.events.every((e: any) => e.status !== EventStatus.CANCELLED)).toBe(true);

    const pastRes = await request(app)
      .get('/api/organizer/finance/events?status=past')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(pastRes.status).toBe(200);
    expect(pastRes.body.data.pagination.totalItems).toBe(4);
    expect(pastRes.body.data.totals.netOrganizerEarningsInCents).toBe(expectedPastNet);
    expect(pastRes.body.data.events.every((e: any) => e.status !== EventStatus.CANCELLED)).toBe(true);

    const cancelledRes = await request(app)
      .get('/api/organizer/finance/events?status=cancelled')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(cancelledRes.status).toBe(200);
    expect(cancelledRes.body.data.pagination.totalItems).toBe(3);
    expect(cancelledRes.body.data.totals.netOrganizerEarningsInCents).toBe(expectedCancelledNet);
    expect(cancelledRes.body.data.events.every((e: any) => e.status === EventStatus.CANCELLED)).toBe(true);

    // 5) Search by title (case-insensitive) + empty search results
    const searchRes = await request(app)
      .get('/api/organizer/finance/events?search=sunset')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.pagination.totalItems).toBe(4);
    expect(searchRes.body.data.totals.netOrganizerEarningsInCents).toBe(expectedSunsetNet);

    const emptySearchRes = await request(app)
      .get('/api/organizer/finance/events?search=NonexistentEventTitleXYZ')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(emptySearchRes.status).toBe(200);
    expect(emptySearchRes.body.data.events).toHaveLength(0);
    expect(emptySearchRes.body.data.pagination.totalItems).toBe(0);
    expect(emptySearchRes.body.data.totals.netOrganizerEarningsInCents).toBe(0);
    // Account-level pending reconciliation still reconciles even when search returns 0 rows
    expect(emptySearchRes.body.data.reconciliation.accountPendingInCents).toBe(expectedAllPending);
    expect(emptySearchRes.body.data.reconciliation.pendingReconciled).toBe(true);

    // 6) Sorting by oldest and highest_net_earnings
    const oldestRes = await request(app)
      .get('/api/organizer/finance/events?sort=oldest&pageSize=25')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(oldestRes.status).toBe(200);
    for (let i = 1; i < oldestRes.body.data.events.length; i++) {
      expect(
        Date.parse(oldestRes.body.data.events[i - 1].startAt)
      ).toBeLessThanOrEqual(Date.parse(oldestRes.body.data.events[i].startAt));
    }

    const highestRes = await request(app)
      .get('/api/organizer/finance/events?sort=highest_net_earnings&pageSize=25')
      .set('Authorization', `Bearer ${scaleOrg.token}`);
    expect(highestRes.status).toBe(200);
    expect(highestRes.body.data.events[0].title).toBe('Past Sunset 07');
    expect(highestRes.body.data.events[0].netOrganizerEarningsInCents).toBe(12000);
    for (let i = 1; i < highestRes.body.data.events.length; i++) {
      expect(
        highestRes.body.data.events[i - 1].netOrganizerEarningsInCents
      ).toBeGreaterThanOrEqual(highestRes.body.data.events[i].netOrganizerEarningsInCents);
    }
  });
});
