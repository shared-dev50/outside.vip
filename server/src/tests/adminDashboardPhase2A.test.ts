import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EmailOutboxStatus,
  EmailOutboxType,
  EventStaffStatus,
  EventStatus,
  EventTeamRole,
  LedgerBalanceType,
  LedgerEntryType,
  OrderRefundKind,
  OrderRefundStatus,
  OrderStatus,
  PaymentProvider,
  PayoutStatus,
  RefundFeeBearer,
  RefundInitiatorRole,
  Role,
  StripeSettlementStatus,
  TeamMemberStatus,
  TicketStatus,
  TransferSourceType,
  TransferStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { adminRouter } from '../modules/admin/admin.routes.js';
import {
  recordActualStripeFee,
  recordTicketRefundLedgerInTx,
  recordTicketSalePending,
} from '../modules/finance/ledger.service.js';
import { calculateCheckoutFeeBreakdown } from '../modules/checkout/checkout.financials.js';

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

describe('Admin Dashboard Phase 2A — Read-Only Overview & Financial Reporting', () => {
  const runTag = `adm2a_${Date.now()}_${nanoid(6).toLowerCase()}`;

  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];
  const createdRefundIds: string[] = [];
  const createdTransferIds: string[] = [];
  const createdPayoutIds: string[] = [];
  const createdEmailOutboxIds: string[] = [];

  // Isolated historical window so exact financial numbers are asserted cleanly without interference
  const windowStart = '2021-06-10';
  const windowEnd = '2021-06-20';
  const inWindowTs = new Date('2021-06-15T12:00:00.000Z');
  const inWindowTs2 = new Date('2021-06-16T15:30:00.000Z');
  const outOfWindowTs = new Date('2021-05-01T12:00:00.000Z');

  // Auth fixture users & tokens
  let verifiedAdminId = '';
  let verifiedAdminToken = '';
  let unverifiedAdminToken = '';
  let suspendedAdminToken = '';
  let disabledAdminToken = '';
  let attendeeToken = '';
  let organizerId = '';
  let organizerToken = '';
  let hostToken = '';
  let staffToken = '';
  let eventLevelAdminToken = '';
  let kesOrganizerId = '';

  // Pre-fixture overview snapshot for exact delta assertions
  let baselineOverview: any;

  // Expected exact USD/KES values for the isolated June 2021 window
  const expectedUsd = {
    grossBuyerVolumeInCents: 0,
    organizerTicketSalesInCents: 0,
    platformFeeInCents: 0,
    serviceFeeInCents: 0,
    refundFeeReversalsInCents: 0,
    outsideVipNetFeeRevenueInCents: 0,
    stripeProcessingFeesCollectedInCents: 0,
    actualStripeProcessingExpensesInCents: 0,
    netPlatformMarginInCents: 0,
    unrecordedStripeFeeOrderCount: 0,
    unrecordedStripeFeeOrderVolumeInCents: 0,
  };

  const expectedKes = {
    grossBuyerVolumeInCents: 0,
    organizerTicketSalesInCents: 0,
    platformFeeInCents: 0,
    serviceFeeInCents: 0,
    stripeProcessingFeesCollectedInCents: 0,
    actualStripeProcessingExpensesInCents: 0,
    netPlatformMarginInCents: 0,
  };

  async function createUserFixture(opts: {
    suffix: string;
    role: Role;
    status?: AccountStatus;
    emailVerified?: boolean;
  }) {
    const email = `${runTag}_${opts.suffix}@outside.vip`;
    const user = await prisma.user.create({
      data: {
        email,
        name: `Test ${opts.suffix}`,
        passwordHash: '$2a$10$supersecrethashedpasswordvaluefortestonly',
        role: opts.role,
        status: opts.status ?? AccountStatus.ACTIVE,
        emailVerified: opts.emailVerified ?? true,
        emailVerifiedAt: opts.emailVerified === false ? null : new Date(),
      },
    });
    createdUserIds.push(user.id);
    return user;
  }

  beforeAll(async () => {
    // 1. Create active verified platform ADMIN first so we can capture baseline overview snapshot
    const verifiedAdmin = await createUserFixture({
      suffix: 'admin_active',
      role: Role.ADMIN,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    verifiedAdminId = verifiedAdmin.id;
    verifiedAdminToken = signAuthToken({
      userId: verifiedAdmin.id,
      email: verifiedAdmin.email,
      role: Role.ADMIN,
      emailVerified: true,
      status: AccountStatus.ACTIVE,
    });

    const baselineRes = await request(app)
      .get('/api/admin/overview')
      .set('Authorization', `Bearer ${verifiedAdminToken}`);
    expect(baselineRes.status).toBe(200);
    baselineOverview = baselineRes.body.data;

    // 2. Create additional role & status test users
    const unverifiedAdmin = await createUserFixture({
      suffix: 'admin_unverified',
      role: Role.ADMIN,
      status: AccountStatus.ACTIVE,
      emailVerified: false,
    });
    // Deliberately claim emailVerified: true in JWT to verify fresh DB enforcement
    unverifiedAdminToken = signAuthToken({
      userId: unverifiedAdmin.id,
      email: unverifiedAdmin.email,
      role: Role.ADMIN,
      emailVerified: true,
      status: AccountStatus.ACTIVE,
    });

    const suspendedAdmin = await createUserFixture({
      suffix: 'admin_suspended',
      role: Role.ADMIN,
      status: AccountStatus.SUSPENDED,
      emailVerified: true,
    });
    suspendedAdminToken = signAuthToken({
      userId: suspendedAdmin.id,
      email: suspendedAdmin.email,
      role: Role.ADMIN,
      emailVerified: true,
      status: AccountStatus.ACTIVE,
    });

    const disabledAdmin = await createUserFixture({
      suffix: 'admin_disabled',
      role: Role.ADMIN,
      status: AccountStatus.DISABLED,
      emailVerified: true,
    });
    disabledAdminToken = signAuthToken({
      userId: disabledAdmin.id,
      email: disabledAdmin.email,
      role: Role.ADMIN,
      emailVerified: true,
      status: AccountStatus.ACTIVE,
    });

    const attendee = await createUserFixture({
      suffix: 'attendee',
      role: Role.ATTENDEE,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    attendeeToken = signAuthToken({
      userId: attendee.id,
      email: attendee.email,
      role: Role.ATTENDEE,
    });

    const organizer = await createUserFixture({
      suffix: 'organizer_usd',
      role: Role.ORGANIZER,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    organizerId = organizer.id;
    organizerToken = signAuthToken({
      userId: organizer.id,
      email: organizer.email,
      role: Role.ORGANIZER,
    });

    await prisma.organizerProfile.create({
      data: {
        userId: organizer.id,
        displayName: `Brand ${runTag} USD`,
        slug: `${runTag}-org-usd`,
      },
    });

    const kesOrganizer = await createUserFixture({
      suffix: 'organizer_kes',
      role: Role.ORGANIZER,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    kesOrganizerId = kesOrganizer.id;

    const hostUser = await createUserFixture({
      suffix: 'event_host',
      role: Role.ATTENDEE,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    hostToken = signAuthToken({
      userId: hostUser.id,
      email: hostUser.email,
      role: Role.ATTENDEE,
    });

    const staffUser = await createUserFixture({
      suffix: 'event_staff',
      role: Role.ATTENDEE,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    staffToken = signAuthToken({
      userId: staffUser.id,
      email: staffUser.email,
      role: Role.ATTENDEE,
    });

    const eventAdminUser = await createUserFixture({
      suffix: 'event_level_admin',
      role: Role.ORGANIZER,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    eventLevelAdminToken = signAuthToken({
      userId: eventAdminUser.id,
      email: eventAdminUser.email,
      role: Role.ORGANIZER,
    });

    // 3. Create events across all statuses (upcoming published, past published, draft, cancelled, archived)
    const now = Date.now();
    const upcomingEvent = await prisma.event.create({
      data: {
        organizerId,
        slug: `${runTag}-upcoming`,
        title: `Upcoming Event ${runTag}`,
        description: 'Admin phase 2A upcoming event',
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Main Hall',
        venueAddress: '100 Main St',
        city: 'Austin',
        country: 'United States',
        startAt: new Date(now + 86_400_000 * 10),
        endAt: new Date(now + 86_400_000 * 11),
        ticketTiers: {
          create: [
            { name: 'USD Tier', priceInCents: 10000, currency: 'USD', totalCapacity: 200 },
            { name: 'Free Tier', priceInCents: 0, currency: 'USD', totalCapacity: 100 },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(upcomingEvent.id);

    const pastEvent = await prisma.event.create({
      data: {
        organizerId: kesOrganizerId,
        slug: `${runTag}-past-kes`,
        title: `Past KES Event ${runTag}`,
        description: 'Admin phase 2A past event in KES',
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Nairobi Arena',
        venueAddress: '1 Kenyatta Ave',
        city: 'Nairobi',
        country: 'Kenya',
        startAt: new Date(now - 86_400_000 * 10),
        endAt: new Date(now - 86_400_000 * 9),
        ticketTiers: {
          create: [{ name: 'KES Tier', priceInCents: 50000, currency: 'KES', totalCapacity: 100 }],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(pastEvent.id);

    const draftEvent = await prisma.event.create({
      data: {
        organizerId,
        slug: `${runTag}-draft`,
        title: `Draft Event ${runTag}`,
        description: 'Draft',
        status: EventStatus.DRAFT,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Studio',
        venueAddress: '200 Main St',
        city: 'Austin',
        country: 'United States',
        startAt: new Date(now + 86_400_000 * 20),
        endAt: new Date(now + 86_400_000 * 21),
      },
    });
    createdEventIds.push(draftEvent.id);

    const cancelledEvent = await prisma.event.create({
      data: {
        organizerId,
        slug: `${runTag}-cancelled`,
        title: `Cancelled Event ${runTag}`,
        description: 'Cancelled',
        status: EventStatus.CANCELLED,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Studio 2',
        venueAddress: '201 Main St',
        city: 'Austin',
        country: 'United States',
        startAt: new Date(now + 86_400_000 * 22),
        endAt: new Date(now + 86_400_000 * 23),
      },
    });
    createdEventIds.push(cancelledEvent.id);

    const archivedEvent = await prisma.event.create({
      data: {
        organizerId,
        slug: `${runTag}-archived`,
        title: `Archived Event ${runTag}`,
        description: 'Archived',
        status: EventStatus.ARCHIVED,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Studio 3',
        venueAddress: '202 Main St',
        city: 'Austin',
        country: 'United States',
        startAt: new Date(now - 86_400_000 * 30),
        endAt: new Date(now - 86_400_000 * 29),
      },
    });
    createdEventIds.push(archivedEvent.id);

    // Assign HOST, STAFF, and event-level ADMIN on upcomingEvent
    await prisma.eventTeamMember.create({
      data: {
        eventId: upcomingEvent.id,
        userId: hostUser.id,
        role: EventTeamRole.HOST,
        status: TeamMemberStatus.ACTIVE,
        invitedById: organizerId,
      },
    });
    await prisma.eventTeamMember.create({
      data: {
        eventId: upcomingEvent.id,
        userId: eventAdminUser.id,
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        invitedById: organizerId,
        permissions: {
          canEditEvent: true,
          canManageTickets: true,
          canViewOrders: true,
          canManageRefunds: true,
          canManageTeam: true,
          canViewAnalytics: true,
        },
      },
    });
    await prisma.eventStaff.create({
      data: {
        eventId: upcomingEvent.id,
        userId: staffUser.id,
        email: staffUser.email,
        status: EventStaffStatus.ACTIVE,
        assignedByUserId: organizerId,
      },
    });

    const usdTier = upcomingEvent.ticketTiers.find((t) => t.priceInCents === 10000)!;
    const freeTier = upcomingEvent.ticketTiers.find((t) => t.priceInCents === 0)!;
    const kesTier = pastEvent.ticketTiers[0]!;

    // 4. Seed real paid USD orders using real checkout fee breakdown & real ledger.service.ts
    // USD Order 1 (in window): 2 x $100 tickets, COMPLETED, actual Stripe fee recorded, FAILED_PERMANENT settlement alert
    const usd1Fees = calculateCheckoutFeeBreakdown([{ unitPriceInCents: 10000, quantity: 2 }]);
    const usdOrder1 = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-USD1`,
        eventId: upcomingEvent.id,
        status: OrderStatus.COMPLETED,
        customerEmail: 'buyer.usd1.secret@example.com',
        customerName: 'Secret Buyer One',
        customerPhone: '+15550001111',
        totalInCents: usd1Fees.buyerTotalInCents,
        currency: 'USD',
        // Deliberately verify Order.platformFeeInCents bundles Stripe fee (per checkout.service.ts)
        platformFeeInCents: usd1Fees.buyerTotalInCents - usd1Fees.organizerEarningsInCents,
        organizerNetInCents: usd1Fees.organizerEarningsInCents,
        orderAccessToken: `ord_tok_secret_${runTag}_1`,
        idempotencyKey: `idem_${runTag}_usd1`,
        paymentProvider: PaymentProvider.STRIPE,
        paymentReference: `pi_${runTag}_usd1`,
        stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT,
        stripeActualFeeInCents: 650,
        stripeActualFeeCurrency: 'USD',
        stripeActualFeeRecordedAt: inWindowTs,
        expiresAt: new Date(inWindowTs.getTime() + 900_000),
        createdAt: inWindowTs,
        items: {
          create: {
            ticketTierId: usdTier.id,
            quantity: 2,
            unitPriceInCents: 10000,
            subtotalInCents: 20000,
          },
        },
        tickets: {
          create: [
            {
              ticketToken: `tkt_sec_${runTag}_1`,
              eventId: upcomingEvent.id,
              ticketTierId: usdTier.id,
              attendeeName: 'Attendee 1',
              attendeeEmail: 'att1@example.com',
              status: TicketStatus.ISSUED,
            },
            {
              ticketToken: `tkt_sec_${runTag}_2`,
              eventId: upcomingEvent.id,
              ticketTierId: usdTier.id,
              attendeeName: 'Attendee 2',
              attendeeEmail: 'att2@example.com',
              status: TicketStatus.CHECKED_IN,
              checkedInAt: inWindowTs,
            },
          ],
        },
      },
    });
    createdOrderIds.push(usdOrder1.id);

    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: usdOrder1.id,
        stripeChargeId: `ch_${runTag}_usd1`,
      });
      await recordActualStripeFee(tx, {
        orderId: usdOrder1.id,
        stripeChargeId: `ch_${runTag}_usd1`,
        actualFeeInCents: 650,
        currency: 'USD',
      });
    });

    // Backdate ledger entries for usdOrder1 into the isolated June 2021 window
    await prisma.financialLedgerEntry.updateMany({
      where: { orderId: usdOrder1.id },
      data: { createdAt: inWindowTs },
    });

    // USD Order 2 (in window): 1 x $100 ticket, fully REFUNDED (with platform-borne processing fee expense),
    // actual Stripe fee NOT yet recorded (tests unrecordedActualStripeFeeOrders)
    const usd2Fees = calculateCheckoutFeeBreakdown([{ unitPriceInCents: 10000, quantity: 1 }]);
    const usdOrder2 = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-USD2`,
        eventId: upcomingEvent.id,
        status: OrderStatus.REFUNDED,
        customerEmail: 'buyer.usd2.secret@example.com',
        customerName: 'Secret Buyer Two',
        totalInCents: usd2Fees.buyerTotalInCents,
        currency: 'USD',
        platformFeeInCents: usd2Fees.buyerTotalInCents - usd2Fees.organizerEarningsInCents,
        organizerNetInCents: usd2Fees.organizerEarningsInCents,
        refundedAmountInCents: usd2Fees.buyerTotalInCents,
        orderAccessToken: `ord_tok_secret_${runTag}_2`,
        idempotencyKey: `idem_${runTag}_usd2`,
        paymentProvider: PaymentProvider.STRIPE,
        paymentReference: `pi_${runTag}_usd2`,
        stripeActualFeeRecordedAt: null,
        expiresAt: new Date(inWindowTs2.getTime() + 900_000),
        createdAt: inWindowTs2,
        items: {
          create: {
            ticketTierId: usdTier.id,
            quantity: 1,
            unitPriceInCents: 10000,
            subtotalInCents: 10000,
          },
        },
        tickets: {
          create: [
            {
              ticketToken: `tkt_sec_${runTag}_3`,
              eventId: upcomingEvent.id,
              ticketTierId: usdTier.id,
              attendeeName: 'Attendee 3',
              attendeeEmail: 'att3@example.com',
              status: TicketStatus.REFUNDED,
              refundedAt: inWindowTs2,
            },
          ],
        },
      },
    });
    createdOrderIds.push(usdOrder2.id);

    const usdRefund2 = await prisma.orderRefund.create({
      data: {
        orderId: usdOrder2.id,
        stripePaymentIntentId: `pi_${runTag}_usd2`,
        stripeChargeId: `ch_${runTag}_usd2`,
        stripeRefundId: `re_${runTag}_usd2`,
        idempotencyKey: `ref_idem_${runTag}_usd2`,
        refundKind: OrderRefundKind.ORGANIZER_TICKET_REFUND,
        initiatorRole: RefundInitiatorRole.ORGANIZER,
        feeBearer: RefundFeeBearer.PLATFORM,
        refundStripeProcessingFee: true,
        amountInCents: usd2Fees.buyerTotalInCents,
        ticketSubtotalInCents: usd2Fees.organizerEarningsInCents,
        platformFeeReversedInCents: usd2Fees.platformFeeInCents,
        serviceFeeReversedInCents: usd2Fees.serviceFeeInCents,
        processingFeeInCents: usd2Fees.processingFeeInCents,
        organizerDebitInCents: usd2Fees.organizerEarningsInCents,
        platformExpenseInCents: usd2Fees.processingFeeInCents,
        currency: 'USD',
        reason: 'Full refund with platform-borne Stripe fee',
        status: OrderRefundStatus.SUCCEEDED,
        succeededAt: inWindowTs2,
        createdAt: inWindowTs2,
      },
    });
    createdRefundIds.push(usdRefund2.id);

    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: usdOrder2.id,
        stripeChargeId: `ch_${runTag}_usd2`,
      });
      await recordTicketRefundLedgerInTx(tx, {
        orderId: usdOrder2.id,
        orderRefundId: usdRefund2.id,
        stripeRefundId: `re_${runTag}_usd2`,
        amountInCents: usd2Fees.buyerTotalInCents,
        organizerDebitInCents: usd2Fees.organizerEarningsInCents,
        platformFeeReversedInCents: usd2Fees.platformFeeInCents,
        serviceFeeReversedInCents: usd2Fees.serviceFeeInCents,
        processingFeeInCents: usd2Fees.processingFeeInCents,
        platformExpenseInCents: usd2Fees.processingFeeInCents,
        reason: 'Full refund with platform-borne Stripe fee',
      });
    });

    await prisma.financialLedgerEntry.updateMany({
      where: { orderId: usdOrder2.id },
      data: { createdAt: inWindowTs2 },
    });

    // Manual-review refund (for alerts + finance manualReview bucket) in window
    const manualReviewRefund = await prisma.orderRefund.create({
      data: {
        orderId: usdOrder1.id,
        stripePaymentIntentId: `pi_${runTag}_manual`,
        idempotencyKey: `ref_idem_${runTag}_manual`,
        refundKind: OrderRefundKind.ADMIN_TICKET_REFUND,
        initiatorRole: RefundInitiatorRole.ADMIN,
        feeBearer: RefundFeeBearer.ORGANIZER,
        amountInCents: 1500,
        currency: 'USD',
        reason: 'Needs manual reconciliation',
        status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED,
        requiresManualResolution: true,
        createdAt: inWindowTs2,
      },
    });
    createdRefundIds.push(manualReviewRefund.id);

    // USD Order 3 (OUTSIDE window): paid completed order + overdue PENDING settlement alert
    const usd3Fees = calculateCheckoutFeeBreakdown([{ unitPriceInCents: 10000, quantity: 1 }]);
    const usdOrderOutOfWindow = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-USD3`,
        eventId: upcomingEvent.id,
        status: OrderStatus.COMPLETED,
        customerEmail: 'buyer.usd3@example.com',
        customerName: 'Outside Window Buyer',
        totalInCents: usd3Fees.buyerTotalInCents,
        currency: 'USD',
        platformFeeInCents: usd3Fees.buyerTotalInCents - usd3Fees.organizerEarningsInCents,
        organizerNetInCents: usd3Fees.organizerEarningsInCents,
        idempotencyKey: `idem_${runTag}_usd3`,
        paymentProvider: PaymentProvider.STRIPE,
        paymentReference: `pi_${runTag}_usd3`,
        stripeSettlementStatus: StripeSettlementStatus.PENDING,
        stripeSettlementNextAttemptAt: new Date(Date.now() - 60 * 60 * 1000), // overdue > 15m
        stripeActualFeeInCents: 350,
        stripeActualFeeCurrency: 'USD',
        stripeActualFeeRecordedAt: outOfWindowTs,
        expiresAt: new Date(outOfWindowTs.getTime() + 900_000),
        createdAt: outOfWindowTs,
        items: {
          create: {
            ticketTierId: usdTier.id,
            quantity: 1,
            unitPriceInCents: 10000,
            subtotalInCents: 10000,
          },
        },
      },
    });
    createdOrderIds.push(usdOrderOutOfWindow.id);

    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: usdOrderOutOfWindow.id,
        stripeChargeId: `ch_${runTag}_usd3`,
      });
      await recordActualStripeFee(tx, {
        orderId: usdOrderOutOfWindow.id,
        stripeChargeId: `ch_${runTag}_usd3`,
        actualFeeInCents: 350,
        currency: 'USD',
      });
    });

    await prisma.financialLedgerEntry.updateMany({
      where: { orderId: usdOrderOutOfWindow.id },
      data: { createdAt: outOfWindowTs },
    });

    // Free order (in window) — must be separated from paid orders and excluded from GMV
    const freeOrder = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-FREE1`,
        eventId: upcomingEvent.id,
        status: OrderStatus.COMPLETED,
        customerEmail: 'free.buyer@example.com',
        customerName: 'Free Buyer',
        totalInCents: 0,
        currency: 'USD',
        platformFeeInCents: 0,
        organizerNetInCents: 0,
        idempotencyKey: `idem_${runTag}_free1`,
        paymentProvider: PaymentProvider.FREE,
        expiresAt: new Date(inWindowTs.getTime() + 900_000),
        createdAt: inWindowTs,
        items: {
          create: {
            ticketTierId: freeTier.id,
            quantity: 1,
            unitPriceInCents: 0,
            subtotalInCents: 0,
          },
        },
        tickets: {
          create: [
            {
              ticketToken: `tkt_sec_${runTag}_free1`,
              eventId: upcomingEvent.id,
              ticketTierId: freeTier.id,
              attendeeName: 'Free Attendee',
              attendeeEmail: 'free@example.com',
              status: TicketStatus.ISSUED,
            },
          ],
        },
      },
    });
    createdOrderIds.push(freeOrder.id);

    // Pending (unpaid) order — must NEVER be included in GMV or paidCompleted
    const pendingOrder = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-PEND1`,
        eventId: upcomingEvent.id,
        status: OrderStatus.PENDING,
        customerEmail: 'pending.buyer@example.com',
        customerName: 'Pending Buyer',
        totalInCents: 99999,
        currency: 'USD',
        platformFeeInCents: 9999,
        organizerNetInCents: 90000,
        idempotencyKey: `idem_${runTag}_pend1`,
        paymentProvider: PaymentProvider.STRIPE,
        expiresAt: new Date(inWindowTs.getTime() + 900_000),
        createdAt: inWindowTs,
      },
    });
    createdOrderIds.push(pendingOrder.id);

    // 5. KES paid completed order (in window) — verifies strict currency separation!
    const kesFees = calculateCheckoutFeeBreakdown([{ unitPriceInCents: 50000, quantity: 1 }]);
    const kesOrder = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-KES1`,
        eventId: pastEvent.id,
        status: OrderStatus.COMPLETED,
        customerEmail: 'buyer.kes@example.com',
        customerName: 'KES Buyer',
        totalInCents: kesFees.buyerTotalInCents,
        currency: 'KES',
        platformFeeInCents: kesFees.buyerTotalInCents - kesFees.organizerEarningsInCents,
        organizerNetInCents: kesFees.organizerEarningsInCents,
        idempotencyKey: `idem_${runTag}_kes1`,
        paymentProvider: PaymentProvider.STRIPE,
        paymentReference: `pi_${runTag}_kes1`,
        stripeActualFeeInCents: 1500,
        stripeActualFeeCurrency: 'KES',
        stripeActualFeeRecordedAt: inWindowTs,
        expiresAt: new Date(inWindowTs.getTime() + 900_000),
        createdAt: inWindowTs,
        items: {
          create: {
            ticketTierId: kesTier.id,
            quantity: 1,
            unitPriceInCents: 50000,
            subtotalInCents: 50000,
          },
        },
      },
    });
    createdOrderIds.push(kesOrder.id);

    // Seed KES ledger & organizer balance directly so multi-currency separation is verified
    // regardless of PLATFORM_SUPPORTED_CURRENCIES env gating in recordTicketSalePending
    await prisma.organizerBalance.create({
      data: {
        userId: kesOrganizerId,
        currency: 'KES',
        pendingBalanceInCents: kesFees.organizerEarningsInCents,
        availableBalanceInCents: 0,
        transferredBalanceInCents: 0,
      },
    });
    await prisma.financialLedgerEntry.createMany({
      data: [
        {
          organizerId: kesOrganizerId,
          eventId: pastEvent.id,
          orderId: kesOrder.id,
          type: LedgerEntryType.TICKET_SALE_PENDING,
          balanceType: LedgerBalanceType.PENDING,
          amountInCents: kesFees.organizerEarningsInCents,
          currency: 'KES',
          description: 'KES ticket sale pending',
          createdAt: inWindowTs,
        },
        {
          organizerId: kesOrganizerId,
          eventId: pastEvent.id,
          orderId: kesOrder.id,
          type: LedgerEntryType.PLATFORM_FEE,
          balanceType: LedgerBalanceType.PLATFORM_REVENUE,
          amountInCents: kesFees.platformFeeInCents,
          currency: 'KES',
          description: 'KES 10% platform fee',
          createdAt: inWindowTs,
        },
        {
          organizerId: kesOrganizerId,
          eventId: pastEvent.id,
          orderId: kesOrder.id,
          type: LedgerEntryType.SERVICE_FEE,
          balanceType: LedgerBalanceType.PLATFORM_REVENUE,
          amountInCents: kesFees.serviceFeeInCents,
          currency: 'KES',
          description: 'KES service fee',
          createdAt: inWindowTs,
        },
        {
          organizerId: kesOrganizerId,
          eventId: pastEvent.id,
          orderId: kesOrder.id,
          type: LedgerEntryType.STRIPE_PROCESSING_FEE,
          balanceType: LedgerBalanceType.PLATFORM_REVENUE,
          amountInCents: kesFees.processingFeeInCents,
          currency: 'KES',
          description: 'KES estimated Stripe processing fee',
          createdAt: inWindowTs,
        },
        {
          organizerId: kesOrganizerId,
          eventId: pastEvent.id,
          orderId: kesOrder.id,
          type: LedgerEntryType.STRIPE_PROCESSING_FEE,
          balanceType: LedgerBalanceType.PLATFORM_EXPENSE,
          amountInCents: 1500,
          currency: 'KES',
          description: 'KES actual Stripe processing fee expense',
          metadata: { isActualReconciliation: true, actualFeeInCents: 1500 },
          createdAt: inWindowTs,
        },
      ],
    });

    // 6. Transfers, ConnectedPayouts, and Failed EmailOutbox
    const usdTransferSucceeded = await prisma.organizerTransfer.create({
      data: {
        transferNumber: `TRF-${runTag.toUpperCase()}-1`,
        organizerId,
        stripeAccountId: `acct_${runTag}_usd`,
        amountInCents: 12000,
        currency: 'USD',
        status: TransferStatus.SUCCEEDED,
        stripeTransferId: `tr_${runTag}_1`,
        reconciliationRequired: false,
        sourceType: TransferSourceType.MANUAL_ORGANIZER_REQUEST,
        initiatedByUserId: organizerId,
        idempotencyKey: `trf_idem_${runTag}_1`,
        createdAt: inWindowTs,
      },
    });
    createdTransferIds.push(usdTransferSucceeded.id);

    const usdTransferRecon = await prisma.organizerTransfer.create({
      data: {
        transferNumber: `TRF-${runTag.toUpperCase()}-2`,
        organizerId,
        stripeAccountId: `acct_${runTag}_usd`,
        amountInCents: 4000,
        currency: 'USD',
        status: TransferStatus.FAILED,
        reconciliationRequired: true,
        sourceType: TransferSourceType.MANUAL_ORGANIZER_REQUEST,
        initiatedByUserId: organizerId,
        idempotencyKey: `trf_idem_${runTag}_2`,
        createdAt: inWindowTs2,
      },
    });
    createdTransferIds.push(usdTransferRecon.id);

    const kesTransfer = await prisma.organizerTransfer.create({
      data: {
        transferNumber: `TRF-${runTag.toUpperCase()}-KES`,
        organizerId: kesOrganizerId,
        stripeAccountId: `acct_${runTag}_kes`,
        amountInCents: 25000,
        currency: 'KES',
        status: TransferStatus.PENDING,
        reconciliationRequired: false,
        sourceType: TransferSourceType.MANUAL_ORGANIZER_REQUEST,
        initiatedByUserId: kesOrganizerId,
        idempotencyKey: `trf_idem_${runTag}_kes`,
        createdAt: inWindowTs,
      },
    });
    createdTransferIds.push(kesTransfer.id);

    const usdPayoutPaid = await prisma.connectedPayout.create({
      data: {
        organizerId,
        stripeAccountId: `acct_${runTag}_usd`,
        stripePayoutId: `po_${runTag}_usd_paid`,
        amountInCents: 12000,
        currency: 'USD',
        status: PayoutStatus.PAID,
        destinationBankMasked: '****4242',
        createdAt: inWindowTs,
      },
    });
    createdPayoutIds.push(usdPayoutPaid.id);

    const kesPayoutFailed = await prisma.connectedPayout.create({
      data: {
        organizerId: kesOrganizerId,
        stripeAccountId: `acct_${runTag}_kes`,
        stripePayoutId: `po_${runTag}_kes_failed`,
        amountInCents: 15000,
        currency: 'KES',
        status: PayoutStatus.FAILED,
        destinationBankMasked: '****9876',
        createdAt: inWindowTs2,
      },
    });
    createdPayoutIds.push(kesPayoutFailed.id);

    const failedEmail = await prisma.emailOutbox.create({
      data: {
        dedupeKey: `email_dedupe_${runTag}_1`,
        type: EmailOutboxType.ORDER_CONFIRMATION,
        status: EmailOutboxStatus.FAILED_PERMANENT,
        orderId: usdOrder1.id,
        recipientEmail: 'failed.email.secret@example.com',
        idempotencyKey: `email_idem_${runTag}_1`,
        contentSnapshot: { orderNumber: usdOrder1.orderNumber },
        failedAt: inWindowTs,
      },
    });
    createdEmailOutboxIds.push(failedEmail.id);

    // 7. Compute expected exact window math independently from fee breakdown
    expectedUsd.grossBuyerVolumeInCents =
      usd1Fees.buyerTotalInCents + usd2Fees.buyerTotalInCents;
    expectedUsd.organizerTicketSalesInCents =
      usd1Fees.organizerEarningsInCents + usd2Fees.organizerEarningsInCents;
    expectedUsd.platformFeeInCents =
      usd1Fees.platformFeeInCents + usd2Fees.platformFeeInCents;
    expectedUsd.serviceFeeInCents =
      usd1Fees.serviceFeeInCents + usd2Fees.serviceFeeInCents;
    expectedUsd.refundFeeReversalsInCents =
      usd2Fees.platformFeeInCents + usd2Fees.serviceFeeInCents;
    expectedUsd.outsideVipNetFeeRevenueInCents =
      expectedUsd.platformFeeInCents +
      expectedUsd.serviceFeeInCents -
      expectedUsd.refundFeeReversalsInCents;
    expectedUsd.stripeProcessingFeesCollectedInCents =
      usd1Fees.processingFeeInCents + usd2Fees.processingFeeInCents;
    // Actual Stripe fee on usdOrder1 (650) + platform-borne refund processing fee on usdOrder2
    expectedUsd.actualStripeProcessingExpensesInCents = 650 + usd2Fees.processingFeeInCents;
    expectedUsd.netPlatformMarginInCents =
      expectedUsd.platformFeeInCents +
      expectedUsd.serviceFeeInCents +
      expectedUsd.stripeProcessingFeesCollectedInCents -
      expectedUsd.refundFeeReversalsInCents -
      expectedUsd.actualStripeProcessingExpensesInCents;
    expectedUsd.unrecordedStripeFeeOrderCount = 1; // usdOrder2 has stripeActualFeeRecordedAt = null
    expectedUsd.unrecordedStripeFeeOrderVolumeInCents = usd2Fees.buyerTotalInCents;

    expectedKes.grossBuyerVolumeInCents = kesFees.buyerTotalInCents;
    expectedKes.organizerTicketSalesInCents = kesFees.organizerEarningsInCents;
    expectedKes.platformFeeInCents = kesFees.platformFeeInCents;
    expectedKes.serviceFeeInCents = kesFees.serviceFeeInCents;
    expectedKes.stripeProcessingFeesCollectedInCents = kesFees.processingFeeInCents;
    expectedKes.actualStripeProcessingExpensesInCents = 1500;
    expectedKes.netPlatformMarginInCents =
      kesFees.platformFeeInCents +
      kesFees.serviceFeeInCents +
      kesFees.processingFeeInCents -
      1500;
  });

  afterAll(async () => {
    // Delete in strict FK-safe order
    if (createdEmailOutboxIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { id: { in: createdEmailOutboxIds } } });
    }
    if (createdRefundIds.length > 0) {
      await prisma.orderRefundTicket.deleteMany({
        where: { orderRefundId: { in: createdRefundIds } },
      });
      await prisma.orderRefund.deleteMany({ where: { id: { in: createdRefundIds } } });
    }
    if (createdOrderIds.length > 0) {
      await prisma.financialLedgerEntry.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.ticket.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    }
    if (createdTransferIds.length > 0) {
      await prisma.financialLedgerEntry.deleteMany({
        where: { transferId: { in: createdTransferIds } },
      });
      await prisma.organizerTransfer.deleteMany({ where: { id: { in: createdTransferIds } } });
    }
    if (createdPayoutIds.length > 0) {
      await prisma.connectedPayout.deleteMany({ where: { id: { in: createdPayoutIds } } });
    }
    if (createdEventIds.length > 0) {
      await prisma.eventStaff.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.financialLedgerEntry.deleteMany({
        where: { organizerId: { in: createdUserIds } },
      });
      await prisma.organizerBalance.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.adminAuditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('1. Authorization, Fresh DB Verification & Read-Only Enforcement', () => {
    it('returns 401 with Cache-Control: no-store for unauthenticated requests', async () => {
      for (const path of ['/api/admin/overview', '/api/admin/finance']) {
        const res = await request(app).get(path);
        expect(res.status).toBe(401);
        expect(res.headers['cache-control']).toBe('no-store');
      }
    });

    it('returns 403 for ATTENDEE, ORGANIZER, event HOST, event STAFF, and event-level ADMIN members', async () => {
      const deniedTokens = [
        { label: 'ATTENDEE', token: attendeeToken },
        { label: 'ORGANIZER', token: organizerToken },
        { label: 'HOST', token: hostToken },
        { label: 'STAFF', token: staffToken },
        { label: 'EVENT_LEVEL_ADMIN', token: eventLevelAdminToken },
      ];

      for (const { token } of deniedTokens) {
        const overviewRes = await request(app)
          .get('/api/admin/overview')
          .set('Authorization', `Bearer ${token}`);
        expect(overviewRes.status).toBe(403);
        expect(overviewRes.headers['cache-control']).toBe('no-store');

        const financeRes = await request(app)
          .get('/api/admin/finance')
          .set('Authorization', `Bearer ${token}`);
        expect(financeRes.status).toBe(403);
        expect(financeRes.headers['cache-control']).toBe('no-store');
      }
    });

    it('denies unverified, suspended, and disabled platform ADMIN accounts via fresh DB check', async () => {
      // Unverified ADMIN passes authenticateUser and is denied by requireAdmin (fresh DB emailVerified check)
      for (const path of ['/api/admin/overview', '/api/admin/finance']) {
        const res = await request(app)
          .get(path)
          .set('Authorization', `Bearer ${unverifiedAdminToken}`);
        expect(res.status).toBe(403);
        expect(res.headers['cache-control']).toBe('no-store');
      }

      // Suspended and disabled ADMIN accounts are denied via fresh DB status check
      for (const { token, expectedCode } of [
        { token: suspendedAdminToken, expectedCode: 'ACCOUNT_SUSPENDED' },
        { token: disabledAdminToken, expectedCode: 'ACCOUNT_DISABLED' },
      ]) {
        const overviewRes = await request(app)
          .get('/api/admin/overview')
          .set('Authorization', `Bearer ${token}`);
        expect(overviewRes.status).toBe(403);
        expect(overviewRes.body.error.code).toBe(expectedCode);

        const financeRes = await request(app)
          .get('/api/admin/finance')
          .set('Authorization', `Bearer ${token}`);
        expect(financeRes.status).toBe(403);
        expect(financeRes.body.error.code).toBe(expectedCode);
      }
    });

    it('allows active verified platform ADMIN and sets Cache-Control: no-store', async () => {
      const overviewRes = await request(app)
        .get('/api/admin/overview')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(overviewRes.status).toBe(200);
      expect(overviewRes.body.success).toBe(true);
      expect(overviewRes.headers['cache-control']).toBe('no-store');

      const financeRes = await request(app)
        .get('/api/admin/finance')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(financeRes.status).toBe(200);
      expect(financeRes.body.success).toBe(true);
      expect(financeRes.headers['cache-control']).toBe('no-store');
    });

    it('exposes GET handlers only and rejects POST, PUT, PATCH, DELETE as non-existent routes', async () => {
      // Inspect router layer stack directly to confirm zero mutating handlers registered
      const registeredMethods = adminRouter.stack
        .filter((layer: any) => layer.route)
        .flatMap((layer: any) => Object.keys(layer.route.methods));
      expect(registeredMethods.length).toBeGreaterThan(0);
      expect(registeredMethods.every((m: string) => m === 'get')).toBe(true);

      for (const method of ['post', 'put', 'patch', 'delete'] as const) {
        const res1 = await request(app)[method]('/api/admin/overview')
          .set('Authorization', `Bearer ${verifiedAdminToken}`)
          .send({});
        expect(res1.status).toBe(404);

        const res2 = await request(app)[method]('/api/admin/finance')
          .set('Authorization', `Bearer ${verifiedAdminToken}`)
          .send({});
        expect(res2.status).toBe(404);
      }
    });
  });

  describe('2. GET /api/admin/overview — Platform Aggregate Accuracy', () => {
    it('returns exact deltas for users, events, paid vs free orders, tickets, and operational alerts', async () => {
      const res = await request(app)
        .get('/api/admin/overview')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(res.status).toBe(200);
      const data = res.body.data;

      // Users added after baseline:
      // unverifiedAdmin (ADMIN, ACTIVE, unverified), suspendedAdmin (ADMIN, SUSPENDED, verified),
      // disabledAdmin (ADMIN, DISABLED, verified), attendee (ATTENDEE, ACTIVE, verified),
      // organizer (ORGANIZER, ACTIVE, verified + OrganizerProfile), kesOrganizer (ORGANIZER, ACTIVE, verified),
      // hostUser (ATTENDEE, ACTIVE, verified), staffUser (ATTENDEE, ACTIVE, verified),
      // eventAdminUser (ORGANIZER, ACTIVE, verified) => 9 users total
      expect(data.users.total - baselineOverview.users.total).toBe(9);
      expect(data.users.organizers - baselineOverview.users.organizers).toBe(3);
      expect(data.users.organizerProfiles - baselineOverview.users.organizerProfiles).toBe(1);
      expect(data.users.active - baselineOverview.users.active).toBe(7);
      expect(data.users.suspended - baselineOverview.users.suspended).toBe(1);
      expect(data.users.disabled - baselineOverview.users.disabled).toBe(1);
      expect(data.users.verified - baselineOverview.users.verified).toBe(8);

      // Events added: 1 upcoming published, 1 past published, 1 draft, 1 cancelled, 1 archived
      expect(data.events.total - baselineOverview.events.total).toBe(5);
      expect(data.events.byStatus.published - baselineOverview.events.byStatus.published).toBe(2);
      expect(data.events.byStatus.draft - baselineOverview.events.byStatus.draft).toBe(1);
      expect(data.events.byStatus.cancelled - baselineOverview.events.byStatus.cancelled).toBe(1);
      expect(data.events.byStatus.archived - baselineOverview.events.byStatus.archived).toBe(1);
      expect(data.events.upcomingPublished - baselineOverview.events.upcomingPublished).toBe(1);
      expect(data.events.pastPublished - baselineOverview.events.pastPublished).toBe(1);

      // Orders added:
      // paidCompleted: usdOrder1 + usdOrderOutOfWindow + kesOrder = 3
      // paidRefunded: usdOrder2 = 1
      // freeCompleted: freeOrder = 1
      // pending: pendingOrder = 1
      expect(data.orders.paidCompleted - baselineOverview.orders.paidCompleted).toBe(3);
      expect(data.orders.paidRefunded - baselineOverview.orders.paidRefunded).toBe(1);
      expect(data.orders.freeCompleted - baselineOverview.orders.freeCompleted).toBe(1);
      expect(data.orders.byStatus.pending - baselineOverview.orders.byStatus.pending).toBe(1);

      // Tickets added: 2 ISSUED (usd1_t1 + free1), 1 CHECKED_IN (usd1_t2), 1 REFUNDED (usd2_t3)
      // Active valid issued = ISSUED + CHECKED_IN = +3; checkedIn = +1
      expect(data.tickets.issued - baselineOverview.tickets.issued).toBe(3);
      expect(data.tickets.checkedIn - baselineOverview.tickets.checkedIn).toBe(1);
      expect(data.tickets.byStatus.issued - baselineOverview.tickets.byStatus.issued).toBe(2);
      expect(data.tickets.byStatus.checkedIn - baselineOverview.tickets.byStatus.checkedIn).toBe(1);
      expect(data.tickets.byStatus.refunded - baselineOverview.tickets.byStatus.refunded).toBe(1);

      // Operational alerts added:
      // 1 failed email, 2 stuck settlements (1 FAILED_PERMANENT + 1 overdue PENDING),
      // 1 manual-review refund, 1 reconciliationRequired transfer, 1 failed transfer, 1 failed payout
      expect(data.alerts.failedEmails - baselineOverview.alerts.failedEmails).toBe(1);
      expect(data.alerts.stuckSettlements - baselineOverview.alerts.stuckSettlements).toBe(2);
      expect(
        data.alerts.stuckSettlementsBreakdown.failedPermanent -
          baselineOverview.alerts.stuckSettlementsBreakdown.failedPermanent
      ).toBe(1);
      expect(
        data.alerts.stuckSettlementsBreakdown.overduePending -
          baselineOverview.alerts.stuckSettlementsBreakdown.overduePending
      ).toBe(1);
      expect(data.alerts.manualReviewRefunds - baselineOverview.alerts.manualReviewRefunds).toBe(1);
      expect(
        data.alerts.reconciliationRequiredTransfers -
          baselineOverview.alerts.reconciliationRequiredTransfers
      ).toBe(1);
      expect(data.alerts.failedTransfers - baselineOverview.alerts.failedTransfers).toBe(1);
      expect(data.alerts.failedPayouts - baselineOverview.alerts.failedPayouts).toBe(1);

      // Financials by currency should keep USD and KES separate
      const currencies = data.financialsByCurrency.map((c: any) => c.currency);
      expect(currencies).toContain('USD');
      expect(currencies).toContain('KES');
    });
  });

  describe('3. GET /api/admin/finance — Ledger-Authoritative Formulas, Currency Separation & Date Filtering', () => {
    it('computes exact GMV, organizer sales, platform & service fees, refund reversals, Stripe fees, net margin, balances, transfers, and payouts separated by currency', async () => {
      const res = await request(app)
        .get(`/api/admin/finance?startDate=${windowStart}&endDate=${windowEnd}`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      const report = res.body.data;

      expect(report.filter.isFiltered).toBe(true);
      expect(report.filter.startDate).toBe('2021-06-10T00:00:00.000Z');
      expect(report.filter.endDate).toBe('2021-06-20T23:59:59.999Z');

      const usd = report.currencies.find((c: any) => c.currency === 'USD');
      const kes = report.currencies.find((c: any) => c.currency === 'KES');
      expect(usd).toBeDefined();
      expect(kes).toBeDefined();

      // USD orders in June 2021 window: usdOrder1 (COMPLETED), usdOrder2 (REFUNDED), freeOrder (FREE)
      // usdOrderOutOfWindow (May 2021) and pendingOrder (PENDING) must be excluded!
      expect(usd.orders.paidOrderCount).toBe(2);
      expect(usd.orders.completedPaidOrderCount).toBe(1);
      expect(usd.orders.fullyRefundedOrderCount).toBe(1);
      expect(usd.orders.freeOrderCount).toBe(1);

      // GMV & Organizer Ticket Sales (no double-counting refunded orders, excludes pending & free)
      expect(usd.grossBuyerVolumeInCents).toBe(expectedUsd.grossBuyerVolumeInCents);
      expect(usd.organizerTicketSalesInCents).toBe(expectedUsd.organizerTicketSalesInCents);
      expect(usd.ledgerOrganizerTicketSalesInCents).toBe(expectedUsd.organizerTicketSalesInCents);

      // Outside.vip fees come strictly from ledger (NOT Order.platformFeeInCents which bundles Stripe fee)
      expect(usd.platformRevenue.platformFeeInCents).toBe(expectedUsd.platformFeeInCents);
      expect(usd.platformRevenue.serviceFeeInCents).toBe(expectedUsd.serviceFeeInCents);
      expect(usd.platformRevenue.grossOutsideVipFeeRevenueInCents).toBe(
        expectedUsd.platformFeeInCents + expectedUsd.serviceFeeInCents
      );
      expect(usd.platformRevenue.platformRevenueAdjustmentsInCents).toBe(
        -expectedUsd.refundFeeReversalsInCents
      );
      expect(usd.platformRevenue.refundFeeReversalsInCents).toBe(
        expectedUsd.refundFeeReversalsInCents
      );
      expect(usd.platformRevenue.outsideVipNetFeeRevenueInCents).toBe(
        expectedUsd.outsideVipNetFeeRevenueInCents
      );

      // Stripe fees collected vs actual expense (and net variance)
      expect(usd.platformRevenue.stripeProcessingFeesCollectedInCents).toBe(
        expectedUsd.stripeProcessingFeesCollectedInCents
      );
      expect(usd.platformExpenses.actualStripeProcessingExpensesInCents).toBe(
        expectedUsd.actualStripeProcessingExpensesInCents
      );
      expect(usd.stripeProcessingFeeNetVarianceInCents).toBe(
        expectedUsd.stripeProcessingFeesCollectedInCents -
          expectedUsd.actualStripeProcessingExpensesInCents
      );

      // Net platform margin = totalPlatformRevenueEntries - totalPlatformExpenses
      // Organizer balances/transfers/payouts are NEVER treated as platform revenue
      expect(usd.netPlatformMarginInCents).toBe(expectedUsd.netPlatformMarginInCents);

      // Refunds breakdown
      expect(usd.refunds.confirmed.count).toBe(1);
      expect(usd.refunds.confirmed.platformFeeReversedInCents + usd.refunds.confirmed.serviceFeeReversedInCents).toBe(
        expectedUsd.refundFeeReversalsInCents
      );
      expect(usd.refunds.manualReview.count).toBe(1);
      expect(usd.refunds.manualReview.amountInCents).toBe(1500);

      // Transfers & Connected Payouts in window
      expect(usd.transfers.totalCount).toBe(2);
      expect(usd.transfers.reconciliationRequiredCount).toBe(1);
      expect(usd.transfers.byStatus.succeeded).toEqual({
        count: 1,
        amountInCents: 12000,
        reversedAmountInCents: 0,
      });
      expect(usd.transfers.byStatus.failed).toEqual({
        count: 1,
        amountInCents: 4000,
        reversedAmountInCents: 0,
      });
      expect(usd.connectedPayouts.totalCount).toBe(1);
      expect(usd.connectedPayouts.byStatus.paid).toEqual({ count: 1, amountInCents: 12000 });

      // Orders missing actual Stripe processing fee
      expect(usd.unrecordedActualStripeFeeOrders.count).toBe(
        expectedUsd.unrecordedStripeFeeOrderCount
      );
      expect(usd.unrecordedActualStripeFeeOrders.grossBuyerVolumeInCents).toBe(
        expectedUsd.unrecordedStripeFeeOrderVolumeInCents
      );

      // Organizer balances marked as point-in-time snapshot
      expect(usd.organizerBalances.isSnapshot).toBe(true);
      expect(usd.organizerBalances.pendingBalanceInCents).toBeGreaterThanOrEqual(30000);

      // KES is completely independent and NEVER combined with USD
      expect(kes.orders.paidOrderCount).toBe(1);
      expect(kes.grossBuyerVolumeInCents).toBe(expectedKes.grossBuyerVolumeInCents);
      expect(kes.organizerTicketSalesInCents).toBe(expectedKes.organizerTicketSalesInCents);
      expect(kes.platformRevenue.platformFeeInCents).toBe(expectedKes.platformFeeInCents);
      expect(kes.platformRevenue.serviceFeeInCents).toBe(expectedKes.serviceFeeInCents);
      expect(kes.platformRevenue.stripeProcessingFeesCollectedInCents).toBe(
        expectedKes.stripeProcessingFeesCollectedInCents
      );
      expect(kes.platformExpenses.actualStripeProcessingExpensesInCents).toBe(
        expectedKes.actualStripeProcessingExpensesInCents
      );
      expect(kes.netPlatformMarginInCents).toBe(expectedKes.netPlatformMarginInCents);
      expect(kes.transfers.byStatus.pending.amountInCents).toBe(25000);
      expect(kes.connectedPayouts.byStatus.failed.amountInCents).toBe(15000);
      expect(kes.unrecordedActualStripeFeeOrders.count).toBe(0);
    });

    it('validates date filters strictly and rejects malformed, single-sided, reversed, and oversized ranges', async () => {
      const invalidQueries = [
        'startDate=not-a-date&endDate=2021-06-20',
        'startDate=2021-02-30&endDate=2021-03-05', // impossible calendar date
        'startDate=2021-06-20&endDate=2021-06-10', // startDate > endDate
        'startDate=2021-06-10', // missing endDate
        'endDate=2021-06-20', // missing startDate
        'startDate=2020-01-01&endDate=2022-01-01', // exceeds 366-day max range
      ];

      for (const qs of invalidQueries) {
        const res = await request(app)
          .get(`/api/admin/finance?${qs}`)
          .set('Authorization', `Bearer ${verifiedAdminToken}`);
        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.headers['cache-control']).toBe('no-store');
      }

      // Full ISO timestamps with timezone are also accepted
      const isoRes = await request(app)
        .get('/api/admin/finance?startDate=2021-06-15T00:00:00Z&endDate=2021-06-15T23:59:59Z')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(isoRes.status).toBe(200);
      const usdDay1 = isoRes.body.data.currencies.find((c: any) => c.currency === 'USD');
      // Only usdOrder1 occurred on 2021-06-15 (usdOrder2 occurred on 2021-06-16)
      expect(usdDay1.orders.paidOrderCount).toBe(1);
    });
  });

  describe('4. Strict DTO Redaction — Zero Sensitive Fields or Unnecessary PII', () => {
    it('never exposes passwords, tokens, QR codes, bank details, raw Stripe responses, or buyer PII', async () => {
      const [overviewRes, financeRes] = await Promise.all([
        request(app)
          .get('/api/admin/overview')
          .set('Authorization', `Bearer ${verifiedAdminToken}`),
        request(app)
          .get(`/api/admin/finance?startDate=${windowStart}&endDate=${windowEnd}`)
          .set('Authorization', `Bearer ${verifiedAdminToken}`),
      ]);

      expect(overviewRes.status).toBe(200);
      expect(financeRes.status).toBe(200);

      const forbiddenKeys = [
        'passwordHash',
        'orderAccessToken',
        'ticketToken',
        'qrCodeData',
        'rawResponse',
        'customerEmail',
        'customerPhone',
        'customerName',
        'recipientEmail',
        'stripeAccountId',
        'destinationBankMasked',
        'paymentReference',
      ];

      for (const body of [overviewRes.body, financeRes.body]) {
        const keys = collectObjectKeysDeep(body);
        for (const forbidden of forbiddenKeys) {
          expect(keys.has(forbidden)).toBe(false);
        }

        const serialized = JSON.stringify(body);
        expect(serialized).not.toContain('supersecrethashedpasswordvaluefortestonly');
        expect(serialized).not.toContain(`ord_tok_secret_${runTag}`);
        expect(serialized).not.toContain(`tkt_sec_${runTag}`);
        expect(serialized).not.toContain('buyer.usd1.secret@example.com');
        expect(serialized).not.toContain('+15550001111');
        expect(serialized).not.toContain('failed.email.secret@example.com');
        expect(serialized).not.toContain(`acct_${runTag}`);
        expect(serialized).not.toContain('****4242');
      }
    });
  });
});
