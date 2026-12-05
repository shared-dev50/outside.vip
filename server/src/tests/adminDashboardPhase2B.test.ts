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
  PaymentStatus,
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

describe('Admin Dashboard Phase 2B — Organizers 360, Platform Directories & System Activity', () => {
  const runTag = `adm2b_${Date.now()}_${nanoid(6).toLowerCase()}`;

  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];
  const createdRefundIds: string[] = [];
  const createdTransferIds: string[] = [];
  const createdPayoutIds: string[] = [];
  const createdEmailOutboxIds: string[] = [];
  const createdAuditLogIds: string[] = [];

  const inWindowTs = new Date('2022-04-12T14:00:00.000Z');
  const inWindowTs2 = new Date('2022-04-13T16:00:00.000Z');

  let verifiedAdminToken = '';
  let unverifiedAdminToken = '';
  let suspendedAdminToken = '';
  let disabledAdminToken = '';
  let attendeeUserId = '';
  let attendeeToken = '';
  let organizerAId = '';
  let organizerAToken = '';
  let organizerBId = '';
  let hostToken = '';
  let staffToken = '';
  let eventAdminToken = '';

  let eventA1Id = '';
  let eventA2Id = '';
  let eventB1Id = '';
  let orderA1Id = '';
  let orderA2Id = '';
  let orderB1Id = '';

  async function createUserFixture(opts: {
    suffix: string;
    role: Role;
    status?: AccountStatus;
    emailVerified?: boolean;
    stripeAccountId?: string | null;
    stripeVerified?: boolean;
  }) {
    const email = `${runTag}_${opts.suffix}@outside.vip`;
    const user = await prisma.user.create({
      data: {
        email,
        name: `Test ${opts.suffix} ${runTag}`,
        passwordHash: '$2a$10$phase2bsecretpasswordhashshouldneverleak',
        role: opts.role,
        status: opts.status ?? AccountStatus.ACTIVE,
        emailVerified: opts.emailVerified ?? true,
        emailVerifiedAt: opts.emailVerified === false ? null : new Date(),
        stripeAccountId: opts.stripeAccountId ?? null,
        stripeAccountCountry: opts.stripeAccountId ? 'US' : null,
        stripeAccountDefaultCurrency: opts.stripeAccountId ? 'USD' : null,
        stripeAccountDetailsSubmitted: Boolean(opts.stripeVerified),
        stripeAccountChargesEnabled: Boolean(opts.stripeVerified),
        stripeAccountPayoutsEnabled: Boolean(opts.stripeVerified),
      },
    });
    createdUserIds.push(user.id);
    return user;
  }

  beforeAll(async () => {
    const verifiedAdmin = await createUserFixture({
      suffix: 'admin_active',
      role: Role.ADMIN,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    verifiedAdminToken = signAuthToken({
      userId: verifiedAdmin.id,
      email: verifiedAdmin.email,
      role: Role.ADMIN,
    });

    const unverifiedAdmin = await createUserFixture({
      suffix: 'admin_unverified',
      role: Role.ADMIN,
      status: AccountStatus.ACTIVE,
      emailVerified: false,
    });
    unverifiedAdminToken = signAuthToken({
      userId: unverifiedAdmin.id,
      email: unverifiedAdmin.email,
      role: Role.ADMIN,
      emailVerified: true,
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
    });

    const attendee = await createUserFixture({
      suffix: 'attendee',
      role: Role.ATTENDEE,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
    });
    attendeeUserId = attendee.id;
    attendeeToken = signAuthToken({
      userId: attendee.id,
      email: attendee.email,
      role: Role.ATTENDEE,
    });

    const organizerA = await createUserFixture({
      suffix: 'organizer_alpha',
      role: Role.ORGANIZER,
      status: AccountStatus.ACTIVE,
      emailVerified: true,
      stripeAccountId: `acct_${runTag}_alpha`,
      stripeVerified: true,
    });
    organizerAId = organizerA.id;
    organizerAToken = signAuthToken({
      userId: organizerA.id,
      email: organizerA.email,
      role: Role.ORGANIZER,
    });

    await prisma.organizerProfile.create({
      data: {
        userId: organizerAId,
        displayName: `Alpha Collective ${runTag}`,
        slug: `${runTag}-alpha-collective`,
        bio: 'Alpha events organizer bio',
      },
    });

    // Payout details exist for organizerA — bank/routing info MUST NEVER leak in admin DTOs!
    await prisma.organizerPayoutDetails.create({
      data: {
        userId: organizerAId,
        orgType: 'Company',
        registeredName: 'Alpha LLC',
        country: 'US',
        contactPersonName: 'Alpha Contact',
        contactEmail: 'alpha-payout-secret@outside.vip',
        accountHolderName: 'Alpha LLC',
        bankName: 'Secret Test Bank',
        bankCountry: 'US',
        accountCurrency: 'USD',
        accountNumberMasked: '****9999',
        accountNumberLast4: '9999',
        routingCode: '021000021',
        swiftBic: 'BOFAUS3N',
      },
    });

    const organizerB = await createUserFixture({
      suffix: 'organizer_beta',
      role: Role.ORGANIZER,
      status: AccountStatus.SUSPENDED,
      emailVerified: false,
      stripeAccountId: null,
      stripeVerified: false,
    });
    organizerBId = organizerB.id;

    await prisma.organizerProfile.create({
      data: {
        userId: organizerBId,
        displayName: `Beta Promoters ${runTag}`,
        slug: `${runTag}-beta-promoters`,
      },
    });

    const hostUser = await createUserFixture({
      suffix: 'event_host',
      role: Role.ATTENDEE,
    });
    hostToken = signAuthToken({
      userId: hostUser.id,
      email: hostUser.email,
      role: Role.ATTENDEE,
    });

    const staffUser = await createUserFixture({
      suffix: 'event_staff',
      role: Role.ATTENDEE,
    });
    staffToken = signAuthToken({
      userId: staffUser.id,
      email: staffUser.email,
      role: Role.ATTENDEE,
    });

    const eventAdminUser = await createUserFixture({
      suffix: 'event_admin',
      role: Role.ORGANIZER,
    });
    eventAdminToken = signAuthToken({
      userId: eventAdminUser.id,
      email: eventAdminUser.email,
      role: Role.ORGANIZER,
    });

    // Organizer A events: upcoming published + draft
    const eventA1 = await prisma.event.create({
      data: {
        organizerId: organizerAId,
        slug: `${runTag}-alpha-sunset`,
        title: `Alpha Sunset Party ${runTag}`,
        description: 'Alpha upcoming event',
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Skyline',
        venueAddress: '100 Main St',
        city: 'Austin',
        country: 'United States',
        startAt: new Date('2022-04-20T18:00:00.000Z'),
        endAt: new Date(Date.now() + 86_400_000 * 14),
        ticketTiers: {
          create: [{ name: 'GA', priceInCents: 10000, currency: 'USD', totalCapacity: 200, soldQuantity: 3 }],
        },
      },
      include: { ticketTiers: true },
    });
    eventA1Id = eventA1.id;
    createdEventIds.push(eventA1Id);

    const eventA2 = await prisma.event.create({
      data: {
        organizerId: organizerAId,
        slug: `${runTag}-alpha-draft`,
        title: `Alpha Draft Showcase ${runTag}`,
        description: 'Alpha draft event',
        status: EventStatus.DRAFT,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Studio B',
        venueAddress: '200 Main St',
        city: 'Austin',
        country: 'United States',
        startAt: new Date('2022-05-05T18:00:00.000Z'),
        endAt: new Date('2022-05-05T23:00:00.000Z'),
        ticketTiers: {
          create: [{ name: 'KES VIP', priceInCents: 40000, currency: 'KES', totalCapacity: 50, soldQuantity: 1 }],
        },
      },
      include: { ticketTiers: true },
    });
    eventA2Id = eventA2.id;
    createdEventIds.push(eventA2Id);

    // Event team & staff for Event A1
    await prisma.eventTeamMember.createMany({
      data: [
        {
          eventId: eventA1Id,
          userId: hostUser.id,
          role: EventTeamRole.HOST,
          status: TeamMemberStatus.ACTIVE,
          invitedById: organizerAId,
        },
        {
          eventId: eventA1Id,
          userId: eventAdminUser.id,
          role: EventTeamRole.ADMIN,
          status: TeamMemberStatus.ACTIVE,
          invitedById: organizerAId,
          permissions: { canViewOrders: true },
        },
      ],
    });
    await prisma.eventStaff.create({
      data: {
        eventId: eventA1Id,
        userId: staffUser.id,
        email: staffUser.email,
        status: EventStaffStatus.ACTIVE,
        assignedByUserId: organizerAId,
      },
    });

    // Organizer B event
    const eventB1 = await prisma.event.create({
      data: {
        organizerId: organizerBId,
        slug: `${runTag}-beta-night`,
        title: `Beta Midnight Session ${runTag}`,
        description: 'Beta event',
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'Vault',
        venueAddress: '50 Oak Ave',
        city: 'Nairobi',
        country: 'Kenya',
        startAt: new Date('2022-04-25T20:00:00.000Z'),
        endAt: new Date('2022-04-26T02:00:00.000Z'),
        ticketTiers: {
          create: [{ name: 'USD Standard', priceInCents: 5000, currency: 'USD', totalCapacity: 100 }],
        },
      },
      include: { ticketTiers: true },
    });
    eventB1Id = eventB1.id;
    createdEventIds.push(eventB1Id);

    // Orders for Organizer A (1 USD COMPLETED, 1 KES COMPLETED + partially refunded, isolating from Organizer B)
    const tierA1 = eventA1.ticketTiers[0]!;
    const tierA2 = eventA2.ticketTiers[0]!;
    const tierB1 = eventB1.ticketTiers[0]!;

    const feesA1 = calculateCheckoutFeeBreakdown([{ unitPriceInCents: 10000, quantity: 2 }]);
    const orderA1 = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-A1`,
        eventId: eventA1Id,
        status: OrderStatus.COMPLETED,
        customerEmail: 'buyer.a1.pii@example.com',
        customerName: 'PII Buyer A1',
        customerPhone: '+15552223333',
        totalInCents: feesA1.buyerTotalInCents,
        currency: 'USD',
        platformFeeInCents: feesA1.buyerTotalInCents - feesA1.organizerEarningsInCents,
        organizerNetInCents: feesA1.organizerEarningsInCents,
        orderAccessToken: `ord_tok_2b_${runTag}_a1`,
        idempotencyKey: `idem_2b_${runTag}_a1`,
        paymentProvider: PaymentProvider.STRIPE,
        paymentReference: `pi_2b_${runTag}_a1`,
        stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT,
        stripeSettlementLastErrorCode: 'STRIPE_CONFIG_MISSING',
        stripeSettlementLastErrorMessage: 'Invalid key sk_test_secret12345 on acct_secretacct1234',
        stripeSettlementFailedAt: inWindowTs,
        stripeActualFeeInCents: 650,
        stripeActualFeeCurrency: 'USD',
        stripeActualFeeRecordedAt: inWindowTs,
        expiresAt: new Date(inWindowTs.getTime() + 900_000),
        createdAt: inWindowTs,
        items: {
          create: {
            ticketTierId: tierA1.id,
            quantity: 2,
            unitPriceInCents: 10000,
            subtotalInCents: 20000,
          },
        },
        tickets: {
          create: [
            {
              ticketToken: `tkt_sec_2b_${runTag}_1`,
              eventId: eventA1Id,
              ticketTierId: tierA1.id,
              attendeeName: 'Secret Attendee 1',
              attendeeEmail: 'secret.att1@example.com',
              status: TicketStatus.ISSUED,
            },
            {
              ticketToken: `tkt_sec_2b_${runTag}_2`,
              eventId: eventA1Id,
              ticketTierId: tierA1.id,
              attendeeName: 'Secret Attendee 2',
              attendeeEmail: 'secret.att2@example.com',
              status: TicketStatus.CHECKED_IN,
              checkedInAt: inWindowTs,
            },
          ],
        },
        transactions: {
          create: {
            provider: PaymentProvider.STRIPE,
            providerTransactionId: `pi_2b_${runTag}_a1`,
            status: PaymentStatus.SUCCEEDED,
            amountInCents: feesA1.buyerTotalInCents,
            currency: 'USD',
            rawResponse: { client_secret: 'pi_secret_should_never_appear' },
            createdAt: inWindowTs,
          },
        },
      },
    });
    orderA1Id = orderA1.id;
    createdOrderIds.push(orderA1Id);

    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: orderA1Id,
        stripeChargeId: `ch_2b_${runTag}_a1`,
      });
      await recordActualStripeFee(tx, {
        orderId: orderA1Id,
        stripeChargeId: `ch_2b_${runTag}_a1`,
        actualFeeInCents: 650,
        currency: 'USD',
      });
    });
    await prisma.financialLedgerEntry.updateMany({
      where: { orderId: orderA1Id },
      data: { createdAt: inWindowTs },
    });

    // Second order for Organizer A in KES (REFUNDED) to test multi-currency isolation in Organizer 360!
    const feesA2 = calculateCheckoutFeeBreakdown([{ unitPriceInCents: 40000, quantity: 1 }]);
    const orderA2 = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-A2`,
        eventId: eventA2Id,
        status: OrderStatus.REFUNDED,
        customerEmail: 'buyer.a2.pii@example.com',
        customerName: 'PII Buyer A2',
        totalInCents: feesA2.buyerTotalInCents,
        currency: 'KES',
        platformFeeInCents: feesA2.buyerTotalInCents - feesA2.organizerEarningsInCents,
        organizerNetInCents: feesA2.organizerEarningsInCents,
        refundedAmountInCents: feesA2.buyerTotalInCents,
        orderAccessToken: `ord_tok_2b_${runTag}_a2`,
        idempotencyKey: `idem_2b_${runTag}_a2`,
        paymentProvider: PaymentProvider.STRIPE,
        paymentReference: `pi_2b_${runTag}_a2`,
        expiresAt: new Date(inWindowTs2.getTime() + 900_000),
        createdAt: inWindowTs2,
        items: {
          create: {
            ticketTierId: tierA2.id,
            quantity: 1,
            unitPriceInCents: 40000,
            subtotalInCents: 40000,
          },
        },
        tickets: {
          create: [
            {
              ticketToken: `tkt_sec_2b_${runTag}_3`,
              eventId: eventA2Id,
              ticketTierId: tierA2.id,
              attendeeName: 'Secret Attendee 3',
              attendeeEmail: 'secret.att3@example.com',
              status: TicketStatus.REFUNDED,
              refundedAt: inWindowTs2,
            },
          ],
        },
      },
    });
    orderA2Id = orderA2.id;
    createdOrderIds.push(orderA2Id);

    // Seed KES ledger entries directly (since PLATFORM_SUPPORTED_CURRENCIES defaults to USD)
    await prisma.financialLedgerEntry.createMany({
      data: [
        {
          organizerId: organizerAId,
          eventId: eventA2Id,
          orderId: orderA2Id,
          type: LedgerEntryType.TICKET_SALE_PENDING,
          balanceType: LedgerBalanceType.PENDING,
          amountInCents: feesA2.organizerEarningsInCents,
          currency: 'KES',
          description: 'KES sale pending',
          createdAt: inWindowTs2,
        },
        {
          organizerId: organizerAId,
          eventId: eventA2Id,
          orderId: orderA2Id,
          type: LedgerEntryType.PLATFORM_FEE,
          balanceType: LedgerBalanceType.PLATFORM_REVENUE,
          amountInCents: feesA2.platformFeeInCents,
          currency: 'KES',
          description: 'KES platform fee',
          createdAt: inWindowTs2,
        },
        {
          organizerId: organizerAId,
          eventId: eventA2Id,
          orderId: orderA2Id,
          type: LedgerEntryType.SERVICE_FEE,
          balanceType: LedgerBalanceType.PLATFORM_REVENUE,
          amountInCents: feesA2.serviceFeeInCents,
          currency: 'KES',
          description: 'KES service fee',
          createdAt: inWindowTs2,
        },
      ],
    });

    const refundA2 = await prisma.orderRefund.create({
      data: {
        orderId: orderA2Id,
        stripePaymentIntentId: `pi_2b_${runTag}_a2`,
        stripeRefundId: `re_2b_${runTag}_a2`,
        idempotencyKey: `ref_2b_${runTag}_a2`,
        refundKind: OrderRefundKind.ORGANIZER_TICKET_REFUND,
        initiatorRole: RefundInitiatorRole.ORGANIZER,
        feeBearer: RefundFeeBearer.ORGANIZER,
        amountInCents: feesA2.buyerTotalInCents,
        ticketSubtotalInCents: feesA2.organizerEarningsInCents,
        platformFeeReversedInCents: feesA2.platformFeeInCents,
        serviceFeeReversedInCents: feesA2.serviceFeeInCents,
        organizerDebitInCents: feesA2.organizerEarningsInCents,
        platformExpenseInCents: 0,
        currency: 'KES',
        reason: 'KES full refund',
        status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED,
        requiresManualResolution: true,
        lastErrorCode: 'REFUND_MANUAL',
        lastErrorMessage: 'Manual review needed Bearer tok_secret_leak_check',
        createdAt: inWindowTs2,
      },
    });
    createdRefundIds.push(refundA2.id);

    // Organizer B order (FAILED payment transaction + pending order) — must stay strictly isolated from Organizer A!
    const orderB1 = await prisma.order.create({
      data: {
        orderNumber: `OUT-${runTag.toUpperCase()}-B1`,
        eventId: eventB1Id,
        status: OrderStatus.PENDING,
        customerEmail: 'buyer.b1.pii@example.com',
        customerName: 'PII Buyer B1',
        totalInCents: 5600,
        currency: 'USD',
        platformFeeInCents: 600,
        organizerNetInCents: 5000,
        orderAccessToken: `ord_tok_2b_${runTag}_b1`,
        idempotencyKey: `idem_2b_${runTag}_b1`,
        paymentProvider: PaymentProvider.STRIPE,
        expiresAt: new Date(inWindowTs2.getTime() + 900_000),
        createdAt: inWindowTs2,
        items: {
          create: {
            ticketTierId: tierB1.id,
            quantity: 1,
            unitPriceInCents: 5000,
            subtotalInCents: 5000,
          },
        },
        transactions: {
          create: {
            provider: PaymentProvider.STRIPE,
            providerTransactionId: `pi_2b_${runTag}_b1_fail`,
            status: PaymentStatus.FAILED,
            amountInCents: 5600,
            currency: 'USD',
            rawResponse: { error: { code: 'card_declined', client_secret: 'secret_pi_b1' } },
            createdAt: inWindowTs2,
          },
        },
      },
    });
    orderB1Id = orderB1.id;
    createdOrderIds.push(orderB1Id);

    // Operational records for GET /api/admin/activity
    const auditLog = await prisma.adminAuditLog.create({
      data: {
        actorUserId: verifiedAdmin.id,
        actorEmail: verifiedAdmin.email,
        action: 'ADMIN_CONNECT_ACCOUNT_REPLACED',
        targetType: 'User',
        targetId: organizerAId,
        ipAddress: '203.0.113.99',
        metadata: {
          country: 'US',
          reason: `Reconnected organizer ${runTag}`,
          previousStripeAccountId: `acct_${runTag}_old_secret`,
          newStripeAccountId: `acct_${runTag}_new_secret`,
          secretToken: 'tok_must_never_leak',
        },
        createdAt: inWindowTs,
      },
    });
    createdAuditLogIds.push(auditLog.id);

    const failedEmail = await prisma.emailOutbox.create({
      data: {
        dedupeKey: `email_2b_dedupe_${runTag}`,
        type: EmailOutboxType.ORDER_CONFIRMATION,
        status: EmailOutboxStatus.FAILED_PERMANENT,
        orderId: orderA1Id,
        recipientEmail: 'outbox.secret.recipient@example.com',
        idempotencyKey: `email_2b_idem_${runTag}`,
        contentSnapshot: { orderAccessToken: 'must_not_leak_snapshot_token' },
        attempts: 8,
        lastErrorCode: 'RESEND_PERMANENT',
        lastErrorMessage: 'Delivery failed with Bearer re_secret_token_abc',
        failedAt: inWindowTs2,
        createdAt: inWindowTs2,
      },
    });
    createdEmailOutboxIds.push(failedEmail.id);

    const reconTransfer = await prisma.organizerTransfer.create({
      data: {
        transferNumber: `TRF-${runTag.toUpperCase()}-R1`,
        organizerId: organizerAId,
        stripeAccountId: `acct_${runTag}_alpha`,
        amountInCents: 8000,
        currency: 'USD',
        status: TransferStatus.FAILED,
        reconciliationRequired: true,
        sourceType: TransferSourceType.MANUAL_ORGANIZER_REQUEST,
        initiatedByUserId: organizerAId,
        idempotencyKey: `trf_2b_${runTag}_r1`,
        failureCode: 'TRANSFER_RECON_REQ',
        failureMessage: 'Failed for acct_123456789',
        failedAt: inWindowTs2,
        createdAt: inWindowTs2,
      },
    });
    createdTransferIds.push(reconTransfer.id);

    const failedPayout = await prisma.connectedPayout.create({
      data: {
        organizerId: organizerAId,
        stripeAccountId: `acct_${runTag}_alpha`,
        stripePayoutId: `po_2b_${runTag}_fail`,
        amountInCents: 5000,
        currency: 'USD',
        status: PayoutStatus.FAILED,
        destinationBankMasked: '****9999',
        failureCode: 'account_closed',
        failureMessage: 'Payout failed to bank',
        createdAt: inWindowTs2,
      },
    });
    createdPayoutIds.push(failedPayout.id);
  });

  afterAll(async () => {
    if (createdAuditLogIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({ where: { id: { in: createdAuditLogIds } } });
    }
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
      await prisma.paymentTransaction.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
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
      await prisma.organizerPayoutDetails.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.adminAuditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('1. Authorization, Fresh DB Verification & Read-Only Enforcement', () => {
    it('enforces 401/403 and allows active verified platform ADMIN across all Phase 2B endpoints', async () => {
      const endpoints = [
        '/api/admin/organizers',
        `/api/admin/organizers/${organizerAId}`,
        `/api/admin/organizers/${organizerAId}/events`,
        `/api/admin/organizers/${organizerAId}/orders`,
        '/api/admin/users',
        '/api/admin/events',
        '/api/admin/orders',
        '/api/admin/activity',
      ];

      for (const path of endpoints) {
        const unauthRes = await request(app).get(path);
        expect(unauthRes.status).toBe(401);
        expect(unauthRes.headers['cache-control']).toBe('no-store');

        for (const token of [
          attendeeToken,
          organizerAToken,
          hostToken,
          staffToken,
          eventAdminToken,
          unverifiedAdminToken,
          suspendedAdminToken,
          disabledAdminToken,
        ]) {
          const deniedRes = await request(app)
            .get(path)
            .set('Authorization', `Bearer ${token}`);
          expect(deniedRes.status).toBe(403);
        }

        const adminRes = await request(app)
          .get(path)
          .set('Authorization', `Bearer ${verifiedAdminToken}`);
        expect(adminRes.status).toBe(200);
        expect(adminRes.body.success).toBe(true);
        expect(adminRes.headers['cache-control']).toBe('no-store');
      }
    });

    it('registers GET handlers only with zero mutating routes', async () => {
      const registeredMethods = adminRouter.stack
        .filter((layer: any) => layer.route)
        .flatMap((layer: any) => Object.keys(layer.route.methods));
      expect(registeredMethods.length).toBeGreaterThanOrEqual(10);
      expect(registeredMethods.every((m: string) => m === 'get')).toBe(true);

      for (const method of ['post', 'put', 'patch', 'delete'] as const) {
        const res = await request(app)[method]('/api/admin/organizers')
          .set('Authorization', `Bearer ${verifiedAdminToken}`)
          .send({});
        expect(res.status).toBe(404);
      }
    });
  });

  describe('2. Organizer Management & Organizer 360 View', () => {
    it('lists and filters organizers by search, verificationStatus, account status, and pagination', async () => {
      const searchRes = await request(app)
        .get(`/api/admin/organizers?search=${encodeURIComponent(runTag)}&verificationStatus=STRIPE_VERIFIED`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(searchRes.status).toBe(200);
      const { organizers } = searchRes.body.data;
      expect(organizers).toHaveLength(1);
      expect(organizers[0].id).toBe(organizerAId);
      expect(organizers[0].stripeConnect.isConnected).toBe(true);
      expect(organizers[0].stripeConnect.chargesEnabled).toBe(true);
      expect(organizers[0].counts.totalEvents).toBe(2);
      expect(organizers[0].salesByCurrency.map((s: any) => s.currency)).toEqual(['KES', 'USD']);

      const suspendedRes = await request(app)
        .get(`/api/admin/organizers?search=${encodeURIComponent(runTag)}&status=SUSPENDED&emailVerified=false`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(suspendedRes.status).toBe(200);
      expect(suspendedRes.body.data.organizers).toHaveLength(1);
      expect(suspendedRes.body.data.organizers[0].id).toBe(organizerBId);
    });

    it('returns full Organizer 360 detail with exact ledger reconciliation & separated currencies', async () => {
      const res = await request(app)
        .get(`/api/admin/organizers/${organizerAId}`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(res.status).toBe(200);

      const data = res.body.data;
      expect(data.account.id).toBe(organizerAId);
      expect(data.account.profile.displayName).toBe(`Alpha Collective ${runTag}`);
      expect(data.account.verification.emailVerified).toBe(true);
      expect(data.account.verification.stripeConnected).toBe(true);
      expect(data.account.verification.hasPayoutDetails).toBe(true);

      expect(data.events.total).toBe(2);
      expect(data.events.byStatus.published).toBe(1);
      expect(data.events.byStatus.draft).toBe(1);

      expect(data.orders.total).toBe(2);
      expect(data.orders.paidCompleted).toBe(1);
      expect(data.orders.paidRefunded).toBe(1);

      const usd = data.financialsByCurrency.find((c: any) => c.currency === 'USD');
      const kes = data.financialsByCurrency.find((c: any) => c.currency === 'KES');
      expect(usd).toBeDefined();
      expect(kes).toBeDefined();

      const feesA1 = calculateCheckoutFeeBreakdown([{ unitPriceInCents: 10000, quantity: 2 }]);
      expect(usd.grossBuyerVolumeInCents).toBe(feesA1.buyerTotalInCents);
      expect(usd.organizerTicketSalesInCents).toBe(feesA1.organizerEarningsInCents);
      expect(usd.ledgerOrganizerTicketSalesInCents).toBe(feesA1.organizerEarningsInCents);
      expect(usd.organizerBalances.pendingBalanceInCents).toBe(feesA1.organizerEarningsInCents);
      expect(usd.transfers.reconciliationRequiredCount).toBe(1);
      expect(usd.connectedPayouts.byStatus.failed.amountInCents).toBe(5000);

      const feesA2 = calculateCheckoutFeeBreakdown([{ unitPriceInCents: 40000, quantity: 1 }]);
      expect(kes.grossBuyerVolumeInCents).toBe(feesA2.buyerTotalInCents);
      expect(kes.organizerTicketSalesInCents).toBe(feesA2.organizerEarningsInCents);
      expect(kes.platformRevenue.platformFeeInCents).toBe(feesA2.platformFeeInCents);
      expect(kes.platformRevenue.serviceFeeInCents).toBe(feesA2.serviceFeeInCents);

      // Ordinary attendee ID must not resolve as an organizer
      const nonOrganizerRes = await request(app)
        .get(`/api/admin/organizers/${attendeeUserId}`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(nonOrganizerRes.status).toBe(404);
    });

    it('isolates organizer events and orders strictly to requested organizer and supports search/date/pagination', async () => {
      const eventsRes = await request(app)
        .get(`/api/admin/organizers/${organizerAId}/events?page=1&limit=1`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(eventsRes.status).toBe(200);
      expect(eventsRes.body.data.events).toHaveLength(1);
      expect(eventsRes.body.data.pagination.total).toBe(2);
      expect(eventsRes.body.data.pagination.hasNextPage).toBe(true);

      const ordersRes = await request(app)
        .get(`/api/admin/organizers/${organizerAId}/orders?startDate=2022-04-12&endDate=2022-04-12`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(ordersRes.status).toBe(200);
      expect(ordersRes.body.data.orders).toHaveLength(1);
      expect(ordersRes.body.data.orders[0].id).toBe(orderA1Id);
      expect(ordersRes.body.data.orders[0].ticketQuantity).toBe(2);
      expect(ordersRes.body.data.orders[0].paymentStatus).toBe('PAID');

      // Searching for Organizer B's order under Organizer A must return 0 results
      const crossOrgSearch = await request(app)
        .get(`/api/admin/organizers/${organizerAId}/orders?search=${encodeURIComponent(runTag + '-B1')}`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(crossOrgSearch.status).toBe(200);
      expect(crossOrgSearch.body.data.orders).toHaveLength(0);
    });
  });

  describe('3. Platform-Wide Users, Events & Orders Directories', () => {
    it('filters users accurately and keeps HOST/STAFF strictly as event-scoped counts, not global roles', async () => {
      const res = await request(app)
        .get(`/api/admin/users?search=${encodeURIComponent(runTag)}&role=ATTENDEE`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(res.status).toBe(200);
      const users = res.body.data.users;
      expect(users.length).toBe(3); // attendee, hostUser, staffUser
      expect(users.every((u: any) => u.role === 'ATTENDEE')).toBe(true);

      const hostRecord = users.find((u: any) => u.email.includes('_event_host@'));
      const staffRecord = users.find((u: any) => u.email.includes('_event_staff@'));
      expect(hostRecord.counts.activeEventTeamMemberships).toBe(1);
      expect(staffRecord.counts.activeEventStaffAssignments).toBe(1);

      // HOST and STAFF must be rejected by global role filter
      const invalidRoleRes = await request(app)
        .get('/api/admin/users?role=HOST')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(invalidRoleRes.status).toBe(400);
    });

    it('filters events by search, status, organizerId, date range, and enforces pagination limit <= 100', async () => {
      const res = await request(app)
        .get(`/api/admin/events?search=${encodeURIComponent(runTag)}&status=PUBLISHED&organizerId=${organizerAId}&startDate=2022-04-01&endDate=2022-04-30`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.events).toHaveLength(1);
      expect(res.body.data.events[0].id).toBe(eventA1Id);
      expect(res.body.data.events[0].primaryCurrency).toBe('USD');

      const overLimitRes = await request(app)
        .get('/api/admin/events?limit=101')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(overLimitRes.status).toBe(400);
    });

    it('filters orders by order number, event, organizer, payment status, refund status, and dates', async () => {
      const failedPayRes = await request(app)
        .get(`/api/admin/orders?search=${encodeURIComponent(runTag)}&paymentStatus=FAILED`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(failedPayRes.status).toBe(200);
      expect(failedPayRes.body.data.orders).toHaveLength(1);
      expect(failedPayRes.body.data.orders[0].id).toBe(orderB1Id);
      expect(failedPayRes.body.data.orders[0].paymentStatus).toBe('FAILED');

      const manualRefundRes = await request(app)
        .get(`/api/admin/orders?organizerId=${organizerAId}&refundStatus=MANUAL_REVIEW_REQUIRED`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(manualRefundRes.status).toBe(200);
      expect(manualRefundRes.body.data.orders).toHaveLength(1);
      expect(manualRefundRes.body.data.orders[0].id).toBe(orderA2Id);
      expect(manualRefundRes.body.data.orders[0].currency).toBe('KES');
      expect(manualRefundRes.body.data.orders[0].refundStatus).toBe('MANUAL_REVIEW_REQUIRED');
    });
  });

  describe('4. System Activity & Operational Issues + Strict DTO Redaction', () => {
    it('surfaces audit logs, email failures, payment failures, stuck settlements, manual refunds, transfer issues & payout failures without fabricating webhook failure history', async () => {
      const res = await request(app)
        .get('/api/admin/activity?startDate=2022-04-12&endDate=2022-04-13&limit=50')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(res.status).toBe(200);

      const data = res.body.data;
      expect(data.limitations.historicalFailedWebhooksPersisted).toBe(false);

      const categories = new Set(data.items.map((item: any) => item.category));
      expect(categories.has('AUDIT')).toBe(true);
      expect(categories.has('EMAIL')).toBe(true);
      expect(categories.has('PAYMENT')).toBe(true);
      expect(categories.has('SETTLEMENT')).toBe(true);
      expect(categories.has('REFUND')).toBe(true);
      expect(categories.has('TRANSFER')).toBe(true);
      expect(categories.has('PAYOUT')).toBe(true);

      // Verify category filter works cleanly
      const auditOnlyRes = await request(app)
        .get('/api/admin/activity?type=AUDIT&startDate=2022-04-12&endDate=2022-04-13')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(auditOnlyRes.status).toBe(200);
      expect(auditOnlyRes.body.data.items.every((i: any) => i.category === 'AUDIT')).toBe(true);
      const ourAudit = auditOnlyRes.body.data.items.find((i: any) => i.details.targetId === organizerAId);
      expect(ourAudit).toBeDefined();
      expect(ourAudit.details.metadata).toEqual({
        country: 'US',
        reason: `Reconnected organizer ${runTag}`,
      });
    });

    it('strips all secrets, tokens, QR/ticket tokens, bank/routing details, raw payloads, and buyer PII across every endpoint', async () => {
      const paths = [
        `/api/admin/organizers?search=${encodeURIComponent(runTag)}`,
        `/api/admin/organizers/${organizerAId}`,
        `/api/admin/organizers/${organizerAId}/events`,
        `/api/admin/organizers/${organizerAId}/orders`,
        `/api/admin/users?search=${encodeURIComponent(runTag)}`,
        `/api/admin/events?search=${encodeURIComponent(runTag)}`,
        `/api/admin/orders?search=${encodeURIComponent(runTag)}`,
        '/api/admin/activity?startDate=2022-04-12&endDate=2022-04-13&limit=50',
      ];

      const forbiddenKeys = [
        'passwordHash',
        'orderAccessToken',
        'ticketToken',
        'qrCodeData',
        'rawResponse',
        'stripeAccountId',
        'stripePayoutId',
        'stripeTransferId',
        'accountNumberMasked',
        'accountNumberLast4',
        'accountNumberEncrypted',
        'routingCode',
        'swiftBic',
        'customerEmail',
        'customerPhone',
        'customerName',
        'recipientEmail',
        'contentSnapshot',
        'ipAddress',
        'previousStripeAccountId',
        'newStripeAccountId',
        'secretToken',
        'paymentReference',
      ];

      for (const path of paths) {
        const res = await request(app)
          .get(path)
          .set('Authorization', `Bearer ${verifiedAdminToken}`);
        expect(res.status).toBe(200);

        const keys = collectObjectKeysDeep(res.body);
        for (const forbidden of forbiddenKeys) {
          expect(keys.has(forbidden)).toBe(false);
        }

        const serialized = JSON.stringify(res.body);
        expect(serialized).not.toContain('phase2bsecretpasswordhashshouldneverleak');
        expect(serialized).not.toContain(`ord_tok_2b_${runTag}`);
        expect(serialized).not.toContain(`tkt_sec_2b_${runTag}`);
        expect(serialized).not.toContain('buyer.a1.pii@example.com');
        expect(serialized).not.toContain('+15552223333');
        expect(serialized).not.toContain('outbox.secret.recipient@example.com');
        expect(serialized).not.toContain('must_not_leak_snapshot_token');
        expect(serialized).not.toContain('alpha-payout-secret@outside.vip');
        expect(serialized).not.toContain('021000021');
        expect(serialized).not.toContain('BOFAUS3N');
        expect(serialized).not.toContain('pi_secret_should_never_appear');
        expect(serialized).not.toContain('re_secret_token_abc');
        expect(serialized).not.toContain('sk_test_secret12345');
        expect(serialized).not.toContain(`acct_${runTag}`);
        expect(serialized).not.toContain('203.0.113.99');
        expect(serialized).not.toContain('tok_must_never_leak');
      }
    });
  });
});
