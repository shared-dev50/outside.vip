import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
import Stripe from 'stripe';
import { nanoid } from 'nanoid';
import {
  EventCategory,
  EventStatus,
  OrderRefundStatus,
  OrderStatus,
  PaymentProvider,
  Prisma,
  ReservationStatus,
  Role,
  TicketTierStatus,
} from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { stripe } from '../lib/stripe.js';
import { createCheckoutSession } from '../modules/checkout/checkout.service.js';
import { processStripeWebhookEvent } from '../modules/webhooks/webhook.service.js';
import { ConflictError } from '../utils/errors.js';

describe('SEC-02 Real PostgreSQL — Global Order.paymentReference Uniqueness Integration Suite', () => {
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];
  const createdWebhookEventIds: string[] = [];

  beforeAll(async () => {
    const [{ idxCount }] = await prisma.$queryRaw<Array<{ idxCount: bigint }>>`
      SELECT COUNT(*) AS "idxCount"
      FROM pg_indexes
      WHERE tablename = 'Order'
        AND indexname = 'Order_paymentReference_key'
    `;
    expect(Number(idxCount)).toBe(1);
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
    if (createdOrderIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.financialLedgerEntry.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.orderRefund.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.ticket.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.ticketReservation.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.paymentTransaction.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    }
    if (createdEventIds.length > 0) {
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.organizerBalance.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  async function seedPaidEventAndOrders(opts?: {
    orderAPaymentRef?: string | null;
    orderBPaymentRef?: string | null;
    capacity?: number;
  }) {
    const organizer = await prisma.user.create({
      data: {
        email: `sec02_pg_org_${nanoid(8)}@outside.vip`,
        name: 'SEC02 PG Org',
        passwordHash: 'hashed_pw',
        role: Role.ORGANIZER,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        stripeAccountId: `acct_sec02_pg_${nanoid(10)}`,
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
        title: `SEC02 PG Event ${nanoid(6)}`,
        description: 'PostgreSQL paymentReference uniqueness integration test',
        slug: `sec02-pg-${nanoid(8)}`.toLowerCase(),
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14',
        venueName: 'PG Test Hall',
        venueAddress: '1 Test Way',
        city: 'Austin',
        country: 'United States',
        startAt: new Date(Date.now() + 86_400_000 * 3),
        endAt: new Date(Date.now() + 86_400_000 * 4),
        status: EventStatus.PUBLISHED,
        ticketTiers: {
          create: {
            name: 'GA',
            priceInCents: 2500,
            currency: 'USD',
            totalCapacity: opts?.capacity ?? 20,
            soldQuantity: 0,
            reservedQuantity: 2,
            status: TicketTierStatus.ACTIVE,
          },
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(event.id);
    const tier = event.ticketTiers[0];

    const makeOrder = async (ref: string | null | undefined, label: string) => {
      const order = await prisma.order.create({
        data: {
          orderNumber: `OUT-SEC02-${label}-${nanoid(6).toUpperCase()}`,
          eventId: event.id,
          status: OrderStatus.PENDING,
          customerEmail: `buyer_${label.toLowerCase()}_${nanoid(5)}@outside.vip`,
          customerName: `Buyer ${label}`,
          totalInCents: 2500,
          platformFeeInCents: 125,
          organizerNetInCents: 2375,
          currency: 'USD',
          idempotencyKey: `idem_sec02_${label}_${nanoid(10)}`,
          paymentProvider: PaymentProvider.STRIPE,
          paymentReference: ref ?? null,
          expiresAt: new Date(Date.now() + 900_000),
          items: {
            create: {
              ticketTierId: tier.id,
              quantity: 1,
              unitPriceInCents: 2500,
              subtotalInCents: 2500,
            },
          },
          reservations: {
            create: {
              ticketTierId: tier.id,
              quantity: 1,
              status: ReservationStatus.ACTIVE,
              expiresAt: new Date(Date.now() + 900_000),
            },
          },
        },
      });
      createdOrderIds.push(order.id);
      return order;
    };

    const orderA = await makeOrder(opts?.orderAPaymentRef, 'A');
    const orderB = await makeOrder(opts?.orderBPaymentRef, 'B');

    return { organizer, event, tier, orderA, orderB };
  }

  it('1 & 2. allows multiple NULL paymentReferences and blocks two orders from acquiring the same non-null paymentReference', async () => {
    const { orderA, orderB } = await seedPaidEventAndOrders({
      orderAPaymentRef: null,
      orderBPaymentRef: null,
    });

    // Both orders coexist cleanly with paymentReference = NULL
    const nullRows = await prisma.order.findMany({
      where: { id: { in: [orderA.id, orderB.id] } },
      select: { id: true, paymentReference: true },
    });
    expect(nullRows.every((r) => r.paymentReference === null)).toBe(true);

    const sharedPi = `pi_pg_unique_${nanoid(12)}`;
    await prisma.order.update({
      where: { id: orderA.id },
      data: { paymentReference: sharedPi },
    });

    // Attempting to assign sharedPi to Order B hits Order_paymentReference_key P2002
    await expect(
      prisma.order.update({
        where: { id: orderB.id },
        data: { paymentReference: sharedPi },
      })
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('3. conflicting checkout attachment rolls back reservation and throws PAYMENT_REFERENCE_CONFLICT cleanly', async () => {
    const sharedPi = `pi_pg_chk_dup_${nanoid(12)}`;
    const { event, tier } = await seedPaidEventAndOrders({
      orderAPaymentRef: sharedPi,
      orderBPaymentRef: null,
      capacity: 10,
    });

    const tierBefore = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tier.id } });
    vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValueOnce({
      id: sharedPi,
      client_secret: `${sharedPi}_secret_test`,
    } as any);

    await expect(
      createCheckoutSession({
        eventId: event.id,
        items: [{ ticketTierId: tier.id, quantity: 1 }],
        customerEmail: 'race_buyer@outside.vip',
        customerName: 'Race Buyer',
        customerPhone: '+15557654321',
        marketingConsent: false,
        idempotencyKey: `idem_pg_chk_${nanoid(10)}`,
      })
    ).rejects.toMatchObject({
      name: ConflictError.name,
      statusCode: 409,
      code: 'PAYMENT_REFERENCE_CONFLICT',
    });

    // Tier reservation rolled back completely
    const tierAfter = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tier.id } });
    expect(tierAfter.reservedQuantity).toBe(tierBefore.reservedQuantity);
  });

  it('4-7. serializes concurrent cross-order webhooks via DB unique constraint, records fresh-tx MANUAL_REVIEW_REQUIRED once, leaves loser unfulfilled, and preserves same-order idempotency', async () => {
    const sharedPi = `pi_pg_conc_race_${nanoid(12)}`;
    const { orderA, orderB, tier } = await seedPaidEventAndOrders({
      orderAPaymentRef: null,
      orderBPaymentRef: null,
      capacity: 20,
    });

    const evtA: Stripe.Event = {
      id: `evt_pg_race_a_${nanoid(10)}`,
      object: 'event',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: sharedPi,
          object: 'payment_intent',
          status: 'succeeded',
          amount: 2500,
          currency: 'usd',
          metadata: { orderId: orderA.id },
        } as any,
      },
    } as any;
    const evtB: Stripe.Event = {
      id: `evt_pg_race_b_${nanoid(10)}`,
      object: 'event',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: sharedPi,
          object: 'payment_intent',
          status: 'succeeded',
          amount: 2500,
          currency: 'usd',
          metadata: { orderId: orderB.id },
        } as any,
      },
    } as any;
    createdWebhookEventIds.push(evtA.id, evtB.id);

    // Concurrent webhook deliveries racing for Order A and Order B using the same PaymentIntent ID
    const [resA, resB] = await Promise.all([
      processStripeWebhookEvent(evtA),
      processStripeWebhookEvent(evtB),
    ]);
    expect(resA.handled).toBe(true);
    expect(resB.handled).toBe(true);

    const [finalA, finalB] = await Promise.all([
      prisma.order.findUniqueOrThrow({ where: { id: orderA.id }, include: { tickets: true } }),
      prisma.order.findUniqueOrThrow({ where: { id: orderB.id }, include: { tickets: true } }),
    ]);

    const completedCount = [finalA, finalB].filter((o) => o.status === OrderStatus.COMPLETED).length;
    const pendingCount = [finalA, finalB].filter((o) => o.status === OrderStatus.PENDING).length;
    expect(completedCount).toBe(1);
    expect(pendingCount).toBe(1);

    const winner = finalA.status === OrderStatus.COMPLETED ? finalA : finalB;
    const loser = finalA.status === OrderStatus.PENDING ? finalA : finalB;
    expect(winner.paymentReference).toBe(sharedPi);
    expect(winner.tickets).toHaveLength(1);
    expect(loser.paymentReference).toBeNull();
    expect(loser.tickets).toHaveLength(0);

    // Inventory incremented ONLY once for the winner
    const tierAfterRace = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tier.id } });
    expect(tierAfterRace.soldQuantity).toBe(1);

    // Exactly ONE MANUAL_REVIEW_REQUIRED record was created safely outside the aborted tx
    const conflictReviews = await prisma.orderRefund.findMany({
      where: { stripePaymentIntentId: sharedPi },
    });
    expect(conflictReviews).toHaveLength(1);
    expect(conflictReviews[0].status).toBe(OrderRefundStatus.MANUAL_REVIEW_REQUIRED);
    expect(conflictReviews[0].lastErrorCode).toBe('CONFLICTING_PAYMENT_REFERENCE');

    // Retry of the losing event + retry of winning event remain completely idempotent
    const retryWinner = await processStripeWebhookEvent(
      winner.id === orderA.id ? evtA : evtB
    );
    const retryLoser = await processStripeWebhookEvent(
      loser.id === orderA.id ? evtA : evtB
    );
    expect(retryWinner).toEqual({ handled: true, duplicate: true });
    expect(retryLoser).toEqual({ handled: true, duplicate: true });

    const reviewsAfterRetry = await prisma.orderRefund.findMany({
      where: { stripePaymentIntentId: sharedPi },
    });
    expect(reviewsAfterRetry).toHaveLength(1);

    // Distinct event ID delivering the winning PaymentIntent to the winner order remains idempotent
    const repeatWinnerEvt: Stripe.Event = {
      id: `evt_pg_winner_repeat_${nanoid(10)}`,
      object: 'event',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: sharedPi,
          object: 'payment_intent',
          status: 'succeeded',
          amount: 2500,
          currency: 'usd',
          metadata: { orderId: winner.id },
        } as any,
      },
    } as any;
    createdWebhookEventIds.push(repeatWinnerEvt.id);
    const repeatRes = await processStripeWebhookEvent(repeatWinnerEvt);
    expect(repeatRes).toEqual({ handled: true });

    const winnerTicketsFinal = await prisma.ticket.findMany({ where: { orderId: winner.id } });
    expect(winnerTicketsFinal).toHaveLength(1);
  });
});
