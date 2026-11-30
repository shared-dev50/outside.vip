import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
import Stripe from 'stripe';
import { nanoid } from 'nanoid';
import {
  EventCategory,
  EventStatus,
  LedgerEntryType,
  OrderStatus,
  PaymentProvider,
  Role,
  TicketTierStatus,
} from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { stripe } from '../lib/stripe.js';
import {
  getOrganizerFinancialSummary,
  reconcileOrganizerFinance,
  recordDisputeLedger,
  recordTicketSalePending,
} from '../modules/finance/ledger.service.js';
import {
  cancelEventsTransactionally,
  executeEventCancellationInTx,
} from '../modules/events/eventCancellation.service.js';
import { executeWithdrawal } from '../modules/finance/transfer.service.js';
import { processStripeWebhookEvent } from '../modules/webhooks/webhook.service.js';

describe('SEC-03 Real PostgreSQL — Dispute Hold & Withdrawal Concurrency Integration Suite', () => {
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];
  const createdWebhookEventIds: string[] = [];
  const createdDisputeAuditIds: string[] = [];

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdWebhookEventIds.length > 0) {
      await prisma.processedWebhookEvent.deleteMany({
        where: { eventId: { in: createdWebhookEventIds } },
      });
    }
    if (createdOrderIds.length > 0 || createdEventIds.length > 0) {
      await prisma.emailOutbox.deleteMany({
        where: {
          OR: [
            ...(createdOrderIds.length > 0 ? [{ orderId: { in: createdOrderIds } }] : []),
            ...createdEventIds.map((eid) => ({ dedupeKey: { contains: eid } })),
          ],
        },
      });
    }
    if (createdUserIds.length > 0 || createdDisputeAuditIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({
        where: {
          OR: [
            ...(createdUserIds.length > 0 ? [{ actorUserId: { in: createdUserIds } }] : []),
            ...(createdDisputeAuditIds.length > 0 ? [{ targetId: { in: createdDisputeAuditIds } }] : []),
          ],
        },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.organizerTransfer.deleteMany({ where: { organizerId: { in: createdUserIds } } });
      await prisma.financialLedgerEntry.deleteMany({ where: { organizerId: { in: createdUserIds } } });
      await prisma.organizerBalance.deleteMany({ where: { userId: { in: createdUserIds } } });
    }
    if (createdOrderIds.length > 0) {
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    }
    if (createdEventIds.length > 0) {
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  async function seedSettledOrganizerBalance(opts: {
    prefix: string;
    orderTotalInCents: number;
    organizerNetInCents: number;
  }) {
    const acctId = `acct_sec03_pg_${nanoid(8)}`;
    const organizer = await prisma.user.create({
      data: {
        email: `sec03_${opts.prefix}_${nanoid(6)}@outside.vip`,
        name: `SEC03 Org ${opts.prefix}`,
        passwordHash: 'hashed_pw',
        role: Role.ORGANIZER,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        stripeAccountId: acctId,
        stripeAccountCountry: 'US',
        stripeAccountDefaultCurrency: 'USD',
        stripeAccountDetailsSubmitted: true,
        stripeAccountChargesEnabled: true,
        stripeAccountPayoutsEnabled: true,
        stripeAccountTransfersCapability: 'active',
      },
    });
    createdUserIds.push(organizer.id);

    const event = await prisma.event.create({
      data: {
        organizerId: organizer.id,
        title: `SEC03 Event ${opts.prefix}`,
        description: 'Real Postgres Dispute Hold Concurrency Suite',
        slug: `sec03-${opts.prefix}-${nanoid(6)}`.toLowerCase(),
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'SEC03 Hall',
        venueAddress: '100 Test Blvd',
        city: 'Austin',
        country: 'United States',
        startAt: new Date(Date.now() + 86_400_000 * 5),
        endAt: new Date(Date.now() + 86_400_000 * 6),
        status: EventStatus.PUBLISHED,
        ticketTiers: {
          create: {
            name: 'GA',
            priceInCents: opts.organizerNetInCents,
            currency: 'USD',
            totalCapacity: 100,
            status: TicketTierStatus.ACTIVE,
          },
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(event.id);
    const tier = event.ticketTiers[0];

    const chargeId = `ch_sec03_pg_${nanoid(10)}`;
    const piId = `pi_sec03_pg_${nanoid(10)}`;
    const order = await prisma.order.create({
      data: {
        orderNumber: `OUT-SEC03-${nanoid(8).toUpperCase()}`,
        eventId: event.id,
        customerName: 'Dispute Buyer',
        customerEmail: `buyer_${nanoid(6)}@outside.vip`,
        totalInCents: opts.orderTotalInCents,
        platformFeeInCents: opts.orderTotalInCents - opts.organizerNetInCents,
        organizerNetInCents: opts.organizerNetInCents,
        currency: 'USD',
        idempotencyKey: `idem_sec03_${nanoid(10)}`,
        paymentProvider: PaymentProvider.STRIPE,
        paymentReference: piId,
        stripeSettledChargeId: chargeId,
        status: OrderStatus.COMPLETED,
        expiresAt: new Date(Date.now() + 900_000),
        items: {
          create: {
            ticketTierId: tier.id,
            quantity: 1,
            unitPriceInCents: opts.organizerNetInCents,
            subtotalInCents: opts.organizerNetInCents,
          },
        },
      },
    });
    createdOrderIds.push(order.id);

    await prisma.$transaction(async (tx) => {
      await recordTicketSalePending(tx, {
        orderId: order.id,
        paymentIntentId: piId,
        stripeChargeId: chargeId,
        autoSettle: true,
      });
    });

    vi.spyOn(stripe.accounts, 'retrieve').mockResolvedValue({
      id: acctId,
      country: 'US',
      default_currency: 'usd',
      details_submitted: true,
      charges_enabled: true,
      payouts_enabled: true,
      capabilities: { transfers: 'active', card_payments: 'active' },
      requirements: { past_due: [], disabled_reason: null },
    } as any);

    return { organizer, acctId, event, order, chargeId };
  }

  it('8. serializes concurrent dispute creation and withdrawal in PostgreSQL so available funds cannot be overspent', async () => {
    const { organizer, acctId, order, chargeId } = await seedSettledOrganizerBalance({
      prefix: 'race',
      orderTotalInCents: 5500,
      organizerNetInCents: 5000,
    });

    const disputeId = `dp_pg_race_${nanoid(10)}`;
    const disputeEvt: Stripe.Event = {
      id: `evt_pg_disp_race_${nanoid(10)}`,
      object: 'event',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: disputeId,
          object: 'dispute',
          charge: chargeId,
          amount: 5500,
          currency: 'usd',
          status: 'needs_response',
          reason: 'fraudulent',
        } as any,
      },
    } as any;
    createdWebhookEventIds.push(disputeEvt.id);

    vi.spyOn(stripe.transfers, 'create').mockResolvedValue({
      id: `tr_pg_race_${nanoid(10)}`,
      amount: 5000,
      currency: 'usd',
      destination: acctId,
    } as any);

    const [dispOutcome, withdrawOutcome] = await Promise.allSettled([
      processStripeWebhookEvent(disputeEvt),
      executeWithdrawal({
        userId: organizer.id,
        amountInCents: 5000,
        idempotencyKey: `wd_pg_race_${nanoid(8)}`,
      }),
    ]);

    expect(dispOutcome.status).toBe('fulfilled');

    const holds = await prisma.financialLedgerEntry.findMany({
      where: { organizerId: organizer.id, stripeReferenceId: disputeId, type: LedgerEntryType.DISPUTE_HOLD },
    });
    expect(holds).toHaveLength(1);
    expect(holds[0].amountInCents).toBe(-5000);

    const summary = await getOrganizerFinancialSummary(organizer.id);
    const rec = await reconcileOrganizerFinance(organizer.id);
    expect(rec.isReconciled).toBe(true);

    if (withdrawOutcome.status === 'rejected') {
      // Dispute acquired OrganizerBalance FOR UPDATE first -> withdrawal blocked!
      expect(summary.availableInCents).toBe(5000);
      expect(summary.disputeHoldInCents).toBe(5000);
      expect(summary.netAvailableInCents).toBe(0);
    } else {
      // Withdrawal acquired OrganizerBalance FOR UPDATE first -> balance dropped to 0 and second withdrawal is blocked!
      expect(summary.availableInCents).toBe(0);
      expect(summary.disputeHoldInCents).toBe(5000);
      expect(summary.netAvailableInCents).toBe(0);
      await expect(
        executeWithdrawal({
          userId: organizer.id,
          amountInCents: 5000,
          idempotencyKey: `wd_pg_race_second_${nanoid(8)}`,
        })
      ).rejects.toThrow(/Insufficient available balance/i);
    }

    expect(order.id).toBeTruthy();
  });

  it('9. serializes concurrent event cancellation and dispute creation in PostgreSQL without deadlocks in both overlap directions', async () => {
    // Direction A: Cancellation holds Event FOR UPDATE BEFORE acquiring OrganizerBalance FOR UPDATE,
    // while dispute creation starts mid-flight and blocks cleanly on Event FOR SHARE instead of inverting
    // OrganizerBalance FOR UPDATE -> Event FK FOR KEY SHARE.
    const seededA = await seedSettledOrganizerBalance({
      prefix: 'cancel_dir_a',
      orderTotalInCents: 5500,
      organizerNetInCents: 5000,
    });
    const disputeIdA = `dp_pg_cancel_a_${nanoid(10)}`;
    const disputeEvtA: Stripe.Event = {
      id: `evt_pg_cancel_a_${nanoid(10)}`,
      object: 'event',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: disputeIdA,
          object: 'dispute',
          charge: seededA.chargeId,
          amount: 5500,
          currency: 'usd',
          status: 'needs_response',
          reason: 'fraudulent',
        } as any,
      },
    } as any;
    createdWebhookEventIds.push(disputeEvtA.id);

    let signalEventLocked!: () => void;
    const eventLockedPromise = new Promise<void>((resolve) => {
      signalEventLocked = resolve;
    });

    const cancelTxPromiseA = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${seededA.event.id} FOR UPDATE`;
        signalEventLocked();
        // Give concurrent dispute tx time to reach Event FOR SHARE (in pre-fix code it bypassed Event and deadlocked on OrganizerBalance!)
        await new Promise((r) => setTimeout(r, 150));
        return executeEventCancellationInTx(tx, {
          eventIds: [seededA.event.id],
          actorUserId: seededA.organizer.id,
          actorEmail: seededA.organizer.email,
          actorRole: Role.ORGANIZER,
          reason: 'Concurrent cancellation deadlock regression check',
        });
      },
      { timeout: 15000 }
    );

    await eventLockedPromise;
    const disputeTxPromiseA = processStripeWebhookEvent(disputeEvtA);

    const [cancelOutcomeA, disputeOutcomeA] = await Promise.allSettled([
      cancelTxPromiseA,
      disputeTxPromiseA,
    ]);

    expect(cancelOutcomeA.status).toBe('fulfilled');
    expect(disputeOutcomeA.status).toBe('fulfilled');

    const cancelledEvtA = await prisma.event.findUnique({ where: { id: seededA.event.id } });
    expect(cancelledEvtA?.status).toBe(EventStatus.CANCELLED);

    const holdsA = await prisma.financialLedgerEntry.findMany({
      where: {
        organizerId: seededA.organizer.id,
        stripeReferenceId: disputeIdA,
        type: LedgerEntryType.DISPUTE_HOLD,
      },
    });
    expect(holdsA).toHaveLength(1);
    expect(holdsA[0].amountInCents).toBe(-5000);
    expect((await reconcileOrganizerFinance(seededA.organizer.id)).isReconciled).toBe(true);

    // Direction B: Dispute holds Event FOR SHARE -> Order FOR UPDATE -> OrganizerBalance FOR UPDATE
    // while cancelEventsTransactionally runs concurrently; cancellation blocks cleanly on Event FOR UPDATE
    // without deadlock and commits after dispute releases locks.
    const seededB = await seedSettledOrganizerBalance({
      prefix: 'cancel_dir_b',
      orderTotalInCents: 4400,
      organizerNetInCents: 4000,
    });
    const disputeIdB = `dp_pg_cancel_b_${nanoid(10)}`;
    let signalDisputeLocked!: () => void;
    const disputeLockedPromise = new Promise<void>((resolve) => {
      signalDisputeLocked = resolve;
    });

    const disputeTxPromiseB = prisma.$transaction(
      async (tx) => {
        await recordDisputeLedger(tx, {
          stripeDisputeId: disputeIdB,
          stripeChargeId: seededB.chargeId,
          orderId: seededB.order.id,
          amountInCents: 4400,
          currency: 'USD',
          status: 'needs_response',
          reason: 'fraudulent',
        });
        signalDisputeLocked();
        await new Promise((r) => setTimeout(r, 150));
      },
      { timeout: 15000 }
    );

    await disputeLockedPromise;
    const cancelTxPromiseB = cancelEventsTransactionally({
      eventIds: [seededB.event.id],
      actorUserId: seededB.organizer.id,
      actorEmail: seededB.organizer.email,
      actorRole: Role.ORGANIZER,
      reason: 'Concurrent cancellation after dispute lock step',
    });

    const [disputeOutcomeB, cancelOutcomeB] = await Promise.allSettled([
      disputeTxPromiseB,
      cancelTxPromiseB,
    ]);

    expect(disputeOutcomeB.status).toBe('fulfilled');
    expect(cancelOutcomeB.status).toBe('fulfilled');
    expect((await prisma.event.findUnique({ where: { id: seededB.event.id } }))?.status).toBe(
      EventStatus.CANCELLED
    );
    expect((await reconcileOrganizerFinance(seededB.organizer.id)).isReconciled).toBe(true);
  });

  it('10. durably records unlinked disputes in AdminAuditLog once across concurrent/repeated deliveries without creating organizer holds or trusting metadata', async () => {
    const seeded = await seedSettledOrganizerBalance({
      prefix: 'unlinked_pg',
      orderTotalInCents: 3300,
      organizerNetInCents: 3000,
    });

    const unlinkedDisputeId = `dp_pg_unlinked_${nanoid(10)}`;
    const unknownChargeId = `ch_pg_unlinked_${nanoid(10)}`;
    createdDisputeAuditIds.push(unlinkedDisputeId);

    // Ensure Stripe fallback returns no order linkage even if metadata tries to spoof an organizerId
    vi.spyOn(stripe.charges, 'retrieve').mockResolvedValue({
      id: unknownChargeId,
      payment_intent: null,
      metadata: { organizerId: seeded.organizer.id },
    } as any);

    const makeUnlinkedEvt = (eventId: string, type: Stripe.Event['type'], status: string) => {
      createdWebhookEventIds.push(eventId);
      return {
        id: eventId,
        object: 'event',
        type,
        data: {
          object: {
            id: unlinkedDisputeId,
            object: 'dispute',
            charge: unknownChargeId,
            amount: 3300,
            currency: 'usd',
            status,
            reason: 'fraudulent',
            metadata: { organizerId: seeded.organizer.id, organizer_id: seeded.organizer.id },
          } as any,
        },
      } as Stripe.Event;
    };

    // Concurrent distinct webhook events for the same unlinked dispute must serialize via advisory lock
    // and produce strictly ONE durable AdminAuditLog review record.
    const outcomes = await Promise.all([
      processStripeWebhookEvent(
        makeUnlinkedEvt(`evt_pg_unlinked_1_${nanoid(8)}`, 'charge.dispute.created', 'needs_response')
      ),
      processStripeWebhookEvent(
        makeUnlinkedEvt(`evt_pg_unlinked_2_${nanoid(8)}`, 'charge.dispute.updated', 'under_review')
      ),
      processStripeWebhookEvent(
        makeUnlinkedEvt(`evt_pg_unlinked_3_${nanoid(8)}`, 'charge.dispute.updated', 'warning_under_review')
      ),
    ]);

    for (const res of outcomes) {
      expect(res).toEqual({
        handled: true,
        manualReviewRequired: true,
        financiallyProtected: false,
        reason: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
      });
    }

    const auditRows = await prisma.adminAuditLog.findMany({
      where: {
        action: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
        targetType: 'StripeDispute',
        targetId: unlinkedDisputeId,
      },
    });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].metadata).toMatchObject({
      code: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
      manualReviewRequired: true,
      financiallyProtected: false,
      stripeDisputeId: unlinkedDisputeId,
      stripeChargeId: unknownChargeId,
      occurrenceCount: 3,
    });

    // No organizer hold was fabricated from spoofed Stripe metadata; full $30 remains withdrawable
    const holds = await prisma.financialLedgerEntry.findMany({
      where: { stripeReferenceId: unlinkedDisputeId },
    });
    expect(holds).toHaveLength(0);

    const summary = await getOrganizerFinancialSummary(seeded.organizer.id);
    expect(summary.disputeHoldInCents).toBe(0);
    expect(summary.netAvailableInCents).toBe(3000);
  });
});
