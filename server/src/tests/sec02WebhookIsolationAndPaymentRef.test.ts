import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Stripe from 'stripe';
import {
  EventStatus,
  OrderRefundStatus,
  OrderStatus,
  PaymentProvider,
  PaymentStatus,
  ReservationStatus,
  TicketTierStatus,
} from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { stripe } from '../lib/stripe.js';
import {
  handleStripeWebhook,
  handleStripeConnectWebhook,
} from '../modules/webhooks/webhook.controller.js';
import {
  processStripeWebhookEvent,
  handlePaymentIntentSucceeded,
  PaymentValidationError,
  WebhookScopeError,
} from '../modules/webhooks/webhook.service.js';
import { createCheckoutSession } from '../modules/checkout/checkout.service.js';
import { ConflictError, isPaymentReferenceUniqueViolation } from '../utils/errors.js';
import * as orderFulfillmentService from '../modules/orders/orderFulfillment.service.js';
import * as ledgerService from '../modules/finance/ledger.service.js';
import * as orderRefundService from '../modules/refunds/orderRefund.service.js';

const PLATFORM_SECRET = 'whsec_sec02_platform_secret_key_123';
const CONNECT_SECRET = 'whsec_sec02_connect_secret_key_456';

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function buildSignedWebhookRequest(
  path: string,
  eventPayload: Record<string, unknown>,
  secret: string | null
) {
  const rawString = JSON.stringify(eventPayload);
  const rawBody = Buffer.from(rawString, 'utf8');
  const sig = secret
    ? stripe.webhooks.generateTestHeaderString({ payload: rawString, secret })
    : 't=12345,v1=invalid_signature';
  return {
    path,
    headers: { 'stripe-signature': sig },
    rawBody,
    body: eventPayload,
  } as any;
}

describe('SEC-02: Stripe Connect Webhook Isolation & Payment-Reference Integrity', () => {
  const origPlatformSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const origConnectSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  const origStripeKey = process.env.STRIPE_SECRET_KEY;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = PLATFORM_SECRET;
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT_SECRET;
    process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder';
  });

  afterEach(() => {
    process.env.STRIPE_WEBHOOK_SECRET = origPlatformSecret;
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = origConnectSecret;
    process.env.STRIPE_SECRET_KEY = origStripeKey;
    vi.restoreAllMocks();
  });

  describe('1-4. Platform vs Connect Event Boundary Enforcement', () => {
    it('1. platform endpoint rejects connected-account events (even if signed with connect secret) without invoking platform financial handlers', async () => {
      const processedFindSpy = vi.spyOn(prisma.processedWebhookEvent, 'findUnique');
      const txSpy = vi.spyOn(prisma, '$transaction');

      for (const payload of [
        {
          id: 'evt_conn_acct_on_plat',
          object: 'event',
          account: 'acct_attacker_123',
          created: 1_750_000_000,
          type: 'account.updated',
          data: { object: { id: 'acct_attacker_123', object: 'account' } },
        },
        {
          id: 'evt_conn_pi_on_plat',
          object: 'event',
          account: 'acct_attacker_123',
          created: 1_750_000_000,
          type: 'payment_intent.succeeded',
          data: {
            object: {
              id: 'pi_forged_connect',
              object: 'payment_intent',
              status: 'succeeded',
              amount: 5000,
              currency: 'usd',
              metadata: { orderId: 'ord_victim_1' },
            },
          },
        },
      ]) {
        const req = buildSignedWebhookRequest('/stripe', payload, CONNECT_SECRET);
        const res = createMockRes();
        await handleStripeWebhook(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body?.success).toBe(false);
        expect(res.body?.error?.message).toMatch(/does not accept connected-account/i);
      }

      // Connect-only event type without event.account hitting platform endpoint is safely ignored
      const findUniqueMock = processedFindSpy.mockResolvedValueOnce(null as any);
      txSpy.mockImplementationOnce(async (cb: any) =>
        cb({
          processedWebhookEvent: {
            findUnique: vi.fn().mockResolvedValueOnce(null),
            create: vi.fn().mockResolvedValueOnce({ id: 'pwe_ignored' }),
          },
        })
      );
      const reqNoAccountConnectType = buildSignedWebhookRequest(
        '/stripe',
        {
          id: 'evt_plat_acct_type_no_account',
          object: 'event',
          created: 1_750_000_000,
          type: 'account.updated',
          data: { object: { id: 'acct_victim_999', object: 'account' } },
        },
        PLATFORM_SECRET
      );
      const resNoAcct = createMockRes();
      const userQuerySpy = vi.spyOn(prisma, '$queryRaw');
      await handleStripeWebhook(reqNoAccountConnectType, resNoAcct);

      expect(resNoAcct.statusCode).toBe(200);
      expect(resNoAcct.body).toEqual({
        received: true,
        handled: false,
        ignored: true,
        reason: 'CONNECT_EVENT_MISSING_ACCOUNT_CONTEXT',
      });
      expect(findUniqueMock).not.toHaveBeenCalled();
      expect(userQuerySpy).not.toHaveBeenCalled();
      expect(txSpy).not.toHaveBeenCalled();
    });

    it('2. connect endpoint rejects platform events (missing event.account) without invoking Connect handlers', async () => {
      const txSpy = vi.spyOn(prisma, '$transaction');
      const userUpdateSpy = vi.spyOn(prisma.user, 'update');

      for (const payload of [
        {
          id: 'evt_plat_pi_on_conn',
          object: 'event',
          created: 1_750_000_000,
          type: 'payment_intent.succeeded',
          data: { object: { id: 'pi_plat_1', status: 'succeeded' } },
        },
        {
          id: 'evt_plat_acct_missing_on_conn',
          object: 'event',
          created: 1_750_000_000,
          type: 'account.updated',
          data: { object: { id: 'acct_victim_1' } },
        },
      ]) {
        // Even if signed with connectSecret, lacking event.account must be rejected (400)
        const req = buildSignedWebhookRequest('/stripe/connect', payload, CONNECT_SECRET);
        const res = createMockRes();
        await handleStripeConnectWebhook(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body?.success).toBe(false);
        expect(res.body?.error?.message).toMatch(/requires a connected-account event/i);
      }

      expect(txSpy).not.toHaveBeenCalled();
      expect(userUpdateSpy).not.toHaveBeenCalled();
    });

    it('3. connected-account PaymentIntent, charge, refund, transfer, and dispute events cannot mutate platform records on Connect endpoint or direct calls', async () => {
      const retrievePiSpy = vi.spyOn(stripe.paymentIntents, 'retrieve');
      const retrieveChargeSpy = vi.spyOn(stripe.charges, 'retrieve');
      const retrieveBalanceTxSpy = vi.spyOn(stripe.balanceTransactions, 'retrieve');
      const txSpy = vi.spyOn(prisma, '$transaction');
      const findEventSpy = vi.spyOn(prisma.processedWebhookEvent, 'findUnique');

      const attackerAccount = 'acct_attacker_connect';
      const connectScopedPlatformFixtures: Array<Record<string, unknown>> = [
        {
          id: 'evt_conn_pi_succ',
          object: 'event',
          account: attackerAccount,
          type: 'payment_intent.succeeded',
          data: {
            object: {
              id: 'pi_conn_spoof',
              status: 'succeeded',
              amount: 10000,
              currency: 'usd',
              metadata: { orderId: 'ord_platform_victim' },
            },
          },
        },
        {
          id: 'evt_conn_charge_upd',
          object: 'event',
          account: attackerAccount,
          type: 'charge.updated',
          data: {
            object: {
              id: 'ch_conn_spoof',
              payment_intent: 'pi_conn_spoof',
              balance_transaction: 'txn_conn_spoof',
              status: 'succeeded',
              metadata: { orderId: 'ord_platform_victim' },
            },
          },
        },
        {
          id: 'evt_conn_charge_ref',
          object: 'event',
          account: attackerAccount,
          type: 'charge.refunded',
          data: {
            object: {
              id: 'ch_conn_ref',
              payment_intent: 'pi_conn_spoof',
              amount_refunded: 10000,
              currency: 'usd',
              metadata: { orderId: 'ord_platform_victim' },
            },
          },
        },
        {
          id: 'evt_conn_refund_cre',
          object: 'event',
          account: attackerAccount,
          type: 'refund.created',
          data: {
            object: {
              id: 're_conn_spoof',
              amount: 10000,
              currency: 'usd',
              status: 'succeeded',
              payment_intent: 'pi_conn_spoof',
              metadata: { orderId: 'ord_platform_victim' },
            },
          },
        },
        {
          id: 'evt_conn_transfer_cre',
          object: 'event',
          account: attackerAccount,
          type: 'transfer.created',
          data: {
            object: {
              id: 'tr_conn_spoof',
              amount: 5000,
              currency: 'usd',
              destination: attackerAccount,
              metadata: { transferId: 'tr_platform_row' },
            },
          },
        },
        {
          id: 'evt_conn_dispute_cre',
          object: 'event',
          account: attackerAccount,
          type: 'charge.dispute.created',
          data: {
            object: {
              id: 'dp_conn_spoof',
              charge: 'ch_platform_victim',
              amount: 5000,
              status: 'needs_response',
            },
          },
        },
        {
          id: 'evt_conn_cs_comp',
          object: 'event',
          account: attackerAccount,
          type: 'checkout.session.completed',
          data: {
            object: {
              id: 'cs_conn_spoof',
              payment_status: 'paid',
              payment_intent: 'pi_conn_spoof',
              metadata: { orderId: 'ord_platform_victim' },
            },
          },
        },
      ];

      process.env.STRIPE_SECRET_KEY = 'sk_test_live_guard_check';

      // Verify both HTTP Connect endpoint and direct service calls block all platform handlers cleanly
      for (const payload of connectScopedPlatformFixtures) {
        const req = buildSignedWebhookRequest('/stripe/connect', payload, CONNECT_SECRET);
        const res = createMockRes();
        await handleStripeConnectWebhook(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
          received: true,
          handled: false,
          ignored: true,
          reason: 'PLATFORM_EVENT_BLOCKED_IN_CONNECT_CONTEXT',
        });

        const directRes = await processStripeWebhookEvent(payload as unknown as Stripe.Event);
        expect(directRes).toEqual({
          handled: false,
          ignored: true,
          reason: 'PLATFORM_EVENT_BLOCKED_IN_CONNECT_CONTEXT',
        });
      }

      expect(retrievePiSpy).not.toHaveBeenCalled();
      expect(retrieveChargeSpy).not.toHaveBeenCalled();
      expect(retrieveBalanceTxSpy).not.toHaveBeenCalled();
      expect(findEventSpy).not.toHaveBeenCalled();
      expect(txSpy).not.toHaveBeenCalled();
    });

    it('4. valid platform payment_intent.succeeded and charge.refunded continue to process through /stripe cleanly', async () => {
      const pendingOrder = {
        id: 'ord_valid_plat_1',
        orderNumber: 'OUT-PLAT-1',
        eventId: 'evt_pub_1',
        status: OrderStatus.PENDING,
        customerEmail: 'buyer@outside.vip',
        customerName: 'Valid Buyer',
        totalInCents: 5000,
        currency: 'USD',
        platformFeeInCents: 250,
        organizerNetInCents: 4750,
        paymentReference: 'pi_valid_plat_1',
        orderAccessToken: 'oat_existing_valid_token_123456',
        stripeSettledChargeId: null,
        stripeFundsAvailableAt: null,
        stripeActualFeeInCents: null,
        stripeActualFeeRecordedAt: null,
        expiresAt: new Date(Date.now() + 900_000),
        event: {
          id: 'evt_pub_1',
          title: 'Valid Event',
          status: EventStatus.PUBLISHED,
          endAt: new Date(Date.now() + 86_400_000),
          isManuallySoldOut: false,
          organizer: { name: 'Org', organizer: { displayName: 'Org Studio' } },
        },
        items: [
          {
            ticketTierId: 'tier_1',
            quantity: 1,
            unitPriceInCents: 5000,
            subtotalInCents: 5000,
            ticketTier: { id: 'tier_1', name: 'GA' },
          },
        ],
        reservations: [{ id: 'res_1', ticketTierId: 'tier_1', quantity: 1, status: ReservationStatus.ACTIVE }],
        tickets: [],
      };

      const orderUpdateManyMock = vi.fn().mockImplementation(async (args: any) => {
        expect(args.where).toMatchObject({
          id: 'ord_valid_plat_1',
          OR: [{ paymentReference: null }, { paymentReference: 'pi_valid_plat_1' }],
        });
        pendingOrder.status = OrderStatus.COMPLETED;
        return { count: 1 };
      });

      const txMock: any = {
        processedWebhookEvent: {
          findUnique: vi.fn().mockResolvedValueOnce(null),
          create: vi.fn().mockResolvedValueOnce({ id: 'pwe_valid_1' }),
        },
        $queryRaw: vi
          .fn()
          .mockResolvedValueOnce([{ id: 'ord_valid_plat_1' }])
          .mockResolvedValueOnce([
            { id: 'res_1', ticketTierId: 'tier_1', quantity: 1, status: ReservationStatus.ACTIVE },
          ])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'tier_1',
              totalCapacity: 100,
              soldQuantity: 0,
              reservedQuantity: 1,
              status: TicketTierStatus.ACTIVE,
              isHidden: false,
              salesDisabled: false,
              salesStartAt: null,
              salesEndAt: null,
            },
          ]),
        order: {
          findUnique: vi.fn().mockResolvedValueOnce(pendingOrder),
          updateMany: orderUpdateManyMock,
        },
        orderRefund: {
          findUnique: vi.fn().mockResolvedValueOnce(null),
        },
        paymentTransaction: {
          findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null),
          create: vi.fn().mockResolvedValueOnce({ id: 'ptx_1' }),
        },
        ticketReservation: {
          updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }),
        },
        ticketTier: {
          update: vi.fn().mockResolvedValueOnce({ id: 'tier_1' }),
        },
      };

      vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMock));
      const fulfillSpy = vi
        .spyOn(orderFulfillmentService, 'fulfillOrderCompletionInTx')
        .mockResolvedValueOnce({ issuedTicketCount: 1, enqueuedEmail: false });
      const salePendingSpy = vi
        .spyOn(ledgerService, 'recordTicketSalePending')
        .mockResolvedValueOnce(undefined as any);

      const piReq = buildSignedWebhookRequest(
        '/stripe',
        {
          id: 'evt_valid_pi_1',
          object: 'event',
          type: 'payment_intent.succeeded',
          data: {
            object: {
              id: 'pi_valid_plat_1',
              object: 'payment_intent',
              status: 'succeeded',
              amount: 5000,
              currency: 'usd',
              latest_charge: 'ch_valid_1',
              metadata: { orderId: 'ord_valid_plat_1' },
            },
          },
        },
        PLATFORM_SECRET
      );
      const piRes = createMockRes();
      await handleStripeWebhook(piReq, piRes);

      expect(piRes.statusCode).toBe(200);
      expect(piRes.body).toEqual({ received: true, handled: true });
      expect(orderUpdateManyMock).toHaveBeenCalledTimes(1);
      expect(fulfillSpy).toHaveBeenCalledTimes(1);
      expect(salePendingSpy).toHaveBeenCalledTimes(1);

      // Platform charge.refunded also routes through /stripe cleanly
      const refundTxMock: any = {
        processedWebhookEvent: {
          findUnique: vi.fn().mockResolvedValueOnce(null),
          create: vi.fn().mockResolvedValueOnce({ id: 'pwe_valid_ref_1' }),
        },
        $queryRaw: vi.fn().mockResolvedValueOnce([{ id: 'ord_valid_plat_1' }]),
        order: {
          findUnique: vi.fn().mockResolvedValueOnce(pendingOrder),
        },
        orderRefund: {
          findFirst: vi.fn().mockResolvedValueOnce(null),
        },
        financialLedgerEntry: {
          findFirst: vi.fn().mockResolvedValueOnce({ id: 'sale_1' }),
        },
      };
      vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(refundTxMock));
      vi.spyOn(orderRefundService, 'reconcileOrderRefundFromStripeWebhookWithTrackedIds').mockResolvedValueOnce({
        matchedLatePaymentRefund: false,
        matchedStripeRefundIds: [],
        enqueuedEmail: false,
      } as any);
      vi.spyOn(orderRefundService, 'reconcileBuyerRefundsFromStripeWebhook').mockResolvedValueOnce({
        matchedBuyerRefund: true,
        matchedStripeRefundIds: ['re_valid_1'],
        enqueuedEmail: false,
        tiersToAdvanceWaitlist: [],
      } as any);

      const refReq = buildSignedWebhookRequest(
        '/stripe',
        {
          id: 'evt_valid_ch_ref_1',
          object: 'event',
          type: 'charge.refunded',
          data: {
            object: {
              id: 'ch_valid_1',
              object: 'charge',
              payment_intent: 'pi_valid_plat_1',
              amount_refunded: 5000,
              currency: 'usd',
              metadata: { orderId: 'ord_valid_plat_1' },
              refunds: {
                has_more: false,
                data: [{ id: 're_valid_1', amount: 5000, currency: 'usd', status: 'succeeded' }],
              },
            },
          },
        },
        PLATFORM_SECRET
      );
      const refRes = createMockRes();
      await handleStripeWebhook(refReq, refRes);
      expect(refRes.statusCode).toBe(200);
      expect(refRes.body).toEqual({ received: true, handled: true });
    });
  });

  describe('5-7. Pending Order PaymentReference Immutability & Concurrency', () => {
    it('5. rejects a conflicting PaymentIntent ID against a PENDING order without overwriting paymentReference or fulfilling tickets', async () => {
      const pendingOrder = {
        id: 'ord_pending_immutable_1',
        orderNumber: 'OUT-PEND-IMM-1',
        status: OrderStatus.PENDING,
        currency: 'USD',
        totalInCents: 7500,
        paymentReference: 'pi_original_owner',
        customerEmail: 'buyer@outside.vip',
        customerName: 'Pending Buyer',
        event: { title: 'Test Event', organizer: { name: 'Org', organizer: { displayName: 'Org' } } },
        items: [{ ticketTierId: 'tier_1', quantity: 1, ticketTier: { id: 'tier_1' } }],
        reservations: [{ id: 'res_1', ticketTierId: 'tier_1', quantity: 1, status: ReservationStatus.ACTIVE }],
        tickets: [],
      };

      const orderUpdateMock = vi.fn();
      const orderUpdateManyMock = vi.fn();
      const fulfillSpy = vi.spyOn(orderFulfillmentService, 'fulfillOrderCompletionInTx');
      const enqueueRefundSpy = vi
        .spyOn(orderRefundService, 'enqueueOrderRefund')
        .mockResolvedValueOnce({
          created: true,
          enqueuedEmail: true,
          orderRefund: { id: 'or_conflict_1', status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED } as any,
        });

      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValueOnce([{ id: pendingOrder.id }]),
        order: {
          findUnique: vi.fn().mockResolvedValueOnce(pendingOrder),
          update: orderUpdateMock,
          updateMany: orderUpdateManyMock,
        },
        orderRefund: {
          findUnique: vi.fn().mockResolvedValueOnce(null),
        },
        paymentTransaction: {
          findFirst: vi.fn().mockResolvedValueOnce(null),
        },
      };

      const res = await handlePaymentIntentSucceeded(txMock, {
        id: 'pi_conflicting_replacement',
        object: 'payment_intent',
        status: 'succeeded',
        amount: 7500,
        currency: 'usd',
        latest_charge: 'ch_conflict_1',
        metadata: { orderId: pendingOrder.id },
      } as any);

      expect(res.fulfilled).toBe(false);
      expect(pendingOrder.paymentReference).toBe('pi_original_owner');
      expect(pendingOrder.status).toBe(OrderStatus.PENDING);
      expect(orderUpdateMock).not.toHaveBeenCalled();
      expect(orderUpdateManyMock).not.toHaveBeenCalled();
      expect(fulfillSpy).not.toHaveBeenCalled();
      expect(enqueueRefundSpy).toHaveBeenCalledWith(
        txMock,
        expect.objectContaining({
          orderId: pendingOrder.id,
          stripePaymentIntentId: 'pi_conflicting_replacement',
          reason: 'CONFLICTING_PAYMENT_REFERENCE',
          initialStatus: 'MANUAL_REVIEW_REQUIRED',
          errorCode: 'CONFLICTING_PAYMENT_REFERENCE',
        })
      );
    });

    it('6. preserves idempotency for repeated webhook delivery and repeated same PaymentIntent on COMPLETED order', async () => {
      // Case A: Exact duplicate Stripe event ID returns duplicate: true before opening transaction
      const txSpy = vi.spyOn(prisma, '$transaction');
      vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce({
        id: 'pwe_already_done',
      } as any);

      const dupEventResult = await processStripeWebhookEvent({
        id: 'evt_already_processed_1',
        object: 'event',
        type: 'payment_intent.succeeded',
        data: { object: { id: 'pi_same_1', status: 'succeeded' } },
      } as any);

      expect(dupEventResult).toEqual({ handled: true, duplicate: true });
      expect(txSpy).not.toHaveBeenCalled();

      // Case B: Distinct event ID with the SAME PaymentIntent on an already-COMPLETED order is a safe no-op
      const completedOrder = {
        id: 'ord_completed_same_pi',
        orderNumber: 'OUT-DONE-1',
        status: OrderStatus.COMPLETED,
        currency: 'USD',
        totalInCents: 5000,
        paymentReference: 'pi_same_1',
        items: [],
        reservations: [],
        tickets: [],
      };
      const txMockSamePi: any = {
        $queryRaw: vi.fn().mockResolvedValueOnce([{ id: completedOrder.id }]),
        order: {
          findUnique: vi.fn().mockResolvedValueOnce(completedOrder),
          update: vi.fn(),
          updateMany: vi.fn(),
        },
        orderRefund: {
          findUnique: vi.fn().mockResolvedValueOnce(null),
        },
        paymentTransaction: {
          findFirst: vi.fn().mockResolvedValueOnce(null),
        },
      };
      const enqueueRefundSpy = vi.spyOn(orderRefundService, 'enqueueOrderRefund');

      const repeatResult = await handlePaymentIntentSucceeded(txMockSamePi, {
        id: 'pi_same_1',
        object: 'payment_intent',
        status: 'succeeded',
        amount: 5000,
        currency: 'usd',
        metadata: { orderId: completedOrder.id },
      } as any);

      expect(repeatResult).toEqual({
        fulfilled: false,
        enqueuedEmail: false,
        enqueuedRefund: false,
      });
      expect(enqueueRefundSpy).not.toHaveBeenCalled();
      expect(txMockSamePi.order.update).not.toHaveBeenCalled();
      expect(txMockSamePi.order.updateMany).not.toHaveBeenCalled();
    });

    it('7. atomic conditional updateMany prevents concurrent conflicting PaymentIntent updates from overwriting paymentReference', async () => {
      // Simulate atomic SQL state where order row in DB already acquired paymentReference = 'pi_winner'
      // concurrently before updateMany executes inside fulfillment
      const orderState = {
        id: 'ord_race_1',
        status: OrderStatus.PENDING as OrderStatus,
        paymentReference: null as string | null,
      };

      const orderViewBeforeRace = {
        id: 'ord_race_1',
        orderNumber: 'OUT-RACE-1',
        eventId: 'evt_pub_1',
        status: OrderStatus.PENDING,
        currency: 'USD',
        totalInCents: 5000,
        paymentReference: null,
        customerEmail: 'racer@outside.vip',
        customerName: 'Racer',
        event: {
          id: 'evt_pub_1',
          title: 'Race Event',
          status: EventStatus.PUBLISHED,
          endAt: new Date(Date.now() + 86_400_000),
          isManuallySoldOut: false,
        },
        items: [{ ticketTierId: 'tier_1', quantity: 1, ticketTier: { id: 'tier_1' } }],
        reservations: [{ id: 'res_1', ticketTierId: 'tier_1', quantity: 1, status: ReservationStatus.ACTIVE }],
        tickets: [],
      };

      const txRaceMock: any = {
        $queryRaw: vi
          .fn()
          .mockResolvedValueOnce([{ id: 'ord_race_1' }])
          .mockResolvedValueOnce([
            { id: 'res_1', ticketTierId: 'tier_1', quantity: 1, status: ReservationStatus.ACTIVE },
          ])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'tier_1',
              totalCapacity: 50,
              soldQuantity: 0,
              reservedQuantity: 1,
              status: TicketTierStatus.ACTIVE,
              isHidden: false,
              salesDisabled: false,
              salesStartAt: null,
              salesEndAt: null,
            },
          ]),
        order: {
          findUnique: vi.fn().mockResolvedValueOnce(orderViewBeforeRace),
          findFirst: vi.fn().mockImplementationOnce(async () => {
            // Concurrent writer won between read and updateMany
            orderState.paymentReference = 'pi_winner';
            orderState.status = OrderStatus.COMPLETED;
            return null;
          }),
          updateMany: vi.fn().mockImplementationOnce(async (args: any) => {
            const matchesWhere =
              args.where?.id === orderState.id &&
              (orderState.paymentReference === null ||
                orderState.paymentReference === args.where?.OR?.[1]?.paymentReference) &&
              !args.where?.status?.notIn?.includes(orderState.status);
            if (!matchesWhere) {
              return { count: 0 };
            }
            orderState.paymentReference = args.data.paymentReference;
            orderState.status = args.data.status;
            return { count: 1 };
          }),
        },
        orderRefund: {
          findUnique: vi.fn().mockResolvedValueOnce(null),
        },
        paymentTransaction: {
          findFirst: vi.fn().mockResolvedValueOnce(null),
        },
        ticketTier: { update: vi.fn() },
      };

      const fulfillSpy = vi.spyOn(orderFulfillmentService, 'fulfillOrderCompletionInTx');

      await expect(
        handlePaymentIntentSucceeded(txRaceMock, {
          id: 'pi_loser',
          object: 'payment_intent',
          status: 'succeeded',
          amount: 5000,
          currency: 'usd',
          metadata: { orderId: 'ord_race_1' },
        } as any)
      ).rejects.toThrowError(PaymentValidationError);

      // Winning authoritative PaymentIntent remains intact and tickets were never issued for loser
      expect(orderState.paymentReference).toBe('pi_winner');
      expect(txRaceMock.ticketTier.update).not.toHaveBeenCalled();
      expect(fulfillSpy).not.toHaveBeenCalled();
    });
  });

  describe('8-9. Connect account.updated Ownership Verification', () => {
    it('8. prevents account.updated for account A (or mismatched/unknown/unscoped events) from updating account B', async () => {
      const accountB = {
        id: 'user_B',
        stripeAccountId: 'acct_organizer_B',
        stripeAccountCountry: 'US',
        stripeAccountEventCreatedAt: 1_750_000_000,
        stripeAccountCapabilities: { transfers: 'inactive' },
        stripeAccountPayoutsEnabled: false,
      };

      const userUpdateSpy = vi.fn();
      const userUpdateManySpy = vi.fn();
      const payoutDetailsUpdateSpy = vi.fn();

      // Case 8A: Mismatched event.account (acct_organizer_A) vs payload data.object.id (acct_organizer_B)
      vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          processedWebhookEvent: {
            findUnique: vi.fn().mockResolvedValueOnce(null),
            create: vi.fn(),
          },
          $queryRaw: vi.fn().mockResolvedValueOnce([accountB]),
          user: { update: userUpdateSpy, updateMany: userUpdateManySpy },
          organizerPayoutDetails: { update: payoutDetailsUpdateSpy },
        })
      );

      await expect(
        processStripeWebhookEvent(
          {
            id: 'evt_mismatch_acct_1',
            object: 'event',
            account: 'acct_organizer_A',
            created: 1_750_000_500,
            type: 'account.updated',
            data: {
              object: {
                id: 'acct_organizer_B',
                object: 'account',
                payouts_enabled: true,
                charges_enabled: true,
                metadata: { userId: 'user_B' },
              } as any,
            },
          } as any,
          { scope: 'connect' }
        )
      ).rejects.toThrowError(WebhookScopeError);

      expect(userUpdateSpy).not.toHaveBeenCalled();
      expect(userUpdateManySpy).not.toHaveBeenCalled();
      expect(payoutDetailsUpdateSpy).not.toHaveBeenCalled();
      expect(accountB.stripeAccountPayoutsEnabled).toBe(false);

      // Case 8B: Valid HTTP Connect webhook with mismatch returns 400 and never mutates account B
      vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          processedWebhookEvent: {
            findUnique: vi.fn().mockResolvedValueOnce(null),
            create: vi.fn(),
          },
          $queryRaw: vi.fn().mockResolvedValueOnce([accountB]),
          user: { update: userUpdateSpy, updateMany: userUpdateManySpy },
          organizerPayoutDetails: { update: payoutDetailsUpdateSpy },
        })
      );
      const mismatchHttpReq = buildSignedWebhookRequest(
        '/stripe/connect',
        {
          id: 'evt_mismatch_http_1',
          object: 'event',
          account: 'acct_organizer_A',
          created: 1_750_000_600,
          type: 'account.updated',
          data: {
            object: {
              id: 'acct_organizer_B',
              object: 'account',
              payouts_enabled: true,
            },
          },
        },
        CONNECT_SECRET
      );
      const mismatchHttpRes = createMockRes();
      await handleStripeConnectWebhook(mismatchHttpReq, mismatchHttpRes);
      expect(mismatchHttpRes.statusCode).toBe(400);
      expect(mismatchHttpRes.body?.error?.code).toBe('CONNECT_ACCOUNT_ID_MISMATCH');
      expect(userUpdateManySpy).not.toHaveBeenCalled();

      // Case 8C: Unknown Stripe account ID is handled cleanly (200) without creating/updating unrelated accounts
      vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          processedWebhookEvent: {
            findUnique: vi.fn().mockResolvedValueOnce(null),
            create: vi.fn().mockResolvedValueOnce({ id: 'pwe_unknown_acct' }),
          },
          $queryRaw: vi.fn().mockResolvedValueOnce([]),
          user: { update: userUpdateSpy, updateMany: userUpdateManySpy },
        })
      );
      const unknownReq = buildSignedWebhookRequest(
        '/stripe/connect',
        {
          id: 'evt_unknown_acct_1',
          object: 'event',
          account: 'acct_unknown_999',
          created: 1_750_000_700,
          type: 'account.updated',
          data: {
            object: {
              id: 'acct_unknown_999',
              object: 'account',
              payouts_enabled: true,
            },
          },
        },
        CONNECT_SECRET
      );
      const unknownRes = createMockRes();
      await handleStripeConnectWebhook(unknownReq, unknownRes);
      expect(unknownRes.statusCode).toBe(200);
      expect(unknownRes.body).toEqual({ received: true, handled: true });
      expect(userUpdateManySpy).not.toHaveBeenCalled();
    });

    it('9. legitimate account.updated with matching event.account updates the matching organizer and payout details', async () => {
      const organizerA = {
        id: 'user_A',
        stripeAccountId: 'acct_organizer_A',
        stripeAccountCountry: 'US',
        stripeAccountEventCreatedAt: 1_750_000_000,
        stripeAccountCapabilities: { transfers: 'inactive' },
        payoutsEnabled: false,
      };
      const organizerB = {
        id: 'user_B',
        stripeAccountId: 'acct_organizer_B',
        payoutsEnabled: false,
      };

      const userUpdateManySpy = vi.fn().mockImplementationOnce(async (args: any) => {
        expect(args.where).toEqual({
          id: 'user_A',
          stripeAccountId: 'acct_organizer_A',
        });
        organizerA.payoutsEnabled = Boolean(args.data.stripeAccountPayoutsEnabled);
        return { count: 1 };
      });
      const payoutUpdateSpy = vi.fn().mockResolvedValueOnce({ userId: 'user_A' });

      vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          processedWebhookEvent: {
            findUnique: vi.fn().mockResolvedValueOnce(null),
            create: vi.fn().mockResolvedValueOnce({ id: 'pwe_acct_a_ok' }),
          },
          $queryRaw: vi.fn().mockResolvedValueOnce([organizerA]),
          user: { updateMany: userUpdateManySpy },
          organizerPayoutDetails: {
            findUnique: vi.fn().mockResolvedValueOnce({
              userId: 'user_A',
              accountHolderName: 'Old Name',
              bankName: 'Old Bank',
              bankCountry: 'US',
              accountCurrency: 'USD',
              routingCode: '••••0000',
            }),
            update: payoutUpdateSpy,
          },
        })
      );

      const validConnectReq = buildSignedWebhookRequest(
        '/stripe/connect',
        {
          id: 'evt_valid_acct_a_1',
          object: 'event',
          account: 'acct_organizer_A',
          created: 1_750_000_800,
          type: 'account.updated',
          data: {
            object: {
              id: 'acct_organizer_A',
              object: 'account',
              country: 'US',
              default_currency: 'usd',
              details_submitted: true,
              charges_enabled: true,
              payouts_enabled: true,
              capabilities: {
                transfers: 'active',
                card_payments: 'active',
              },
              requirements: {
                currently_due: [],
                past_due: [],
                eventually_due: [],
                pending_verification: [],
                disabled_reason: null,
              },
              external_accounts: {
                object: 'list',
                data: [
                  {
                    id: 'ba_ok_1',
                    object: 'bank_account',
                    account_holder_name: 'Organizer A LLC',
                    bank_name: 'Mercury Bank',
                    country: 'US',
                    currency: 'usd',
                    last4: '4321',
                    routing_number: '121000358',
                    default_for_currency: true,
                  },
                ],
              },
            },
          },
        },
        CONNECT_SECRET
      );
      const validConnectRes = createMockRes();
      await handleStripeConnectWebhook(validConnectReq, validConnectRes);

      expect(validConnectRes.statusCode).toBe(200);
      expect(validConnectRes.body).toEqual({ received: true, handled: true });
      expect(userUpdateManySpy).toHaveBeenCalledTimes(1);
      expect(payoutUpdateSpy).toHaveBeenCalledWith({
        where: { userId: 'user_A' },
        data: expect.objectContaining({
          bankName: 'Mercury Bank',
          accountNumberLast4: '4321',
          routingCode: '••••0358',
        }),
      });
      expect(organizerA.payoutsEnabled).toBe(true);
      expect(organizerB.payoutsEnabled).toBe(false);
    });
  });

  describe('10-12. Global PaymentIntent Uniqueness Conflict Handling (Checkout & Fresh-Tx Webhook Recovery)', () => {
    it('10. checkout handles P2002 Order_paymentReference_key violation by rolling back reservation and throwing PAYMENT_REFERENCE_CONFLICT without exposing internals', async () => {
      const eventObj = {
        id: 'evt_chk_1',
        title: 'Global Unique Event',
        organizerId: 'org_1',
        status: EventStatus.PUBLISHED,
        isPrivate: false,
        isPasswordProtected: false,
        accessPasswordHash: null,
        isManuallySoldOut: false,
        startAt: new Date(Date.now() + 86_400_000),
        endAt: new Date(Date.now() + 172_800_000),
        organizer: {
          name: 'Org',
          organizer: { displayName: 'Org Studio' },
        },
        ticketTiers: [
          {
            id: 'tier_chk_1',
            name: 'GA',
            priceInCents: 2500,
            currency: 'USD',
            totalCapacity: 100,
            soldQuantity: 0,
            reservedQuantity: 0,
            status: TicketTierStatus.ACTIVE,
            isHidden: false,
            salesDisabled: false,
            salesStartAt: null,
            salesEndAt: null,
          },
        ],
      };

      const createdOrder = {
        id: 'ord_chk_p2002',
        orderNumber: 'OUT-CHK-P2002',
        status: OrderStatus.PENDING,
        paymentProvider: PaymentProvider.STRIPE,
        totalInCents: 2800,
        currency: 'USD',
        items: [{ ticketTierId: 'tier_chk_1', quantity: 1, ticketTier: eventObj.ticketTiers[0] }],
      };

      vi.spyOn(prisma.event, 'findUnique').mockResolvedValueOnce(eventObj as any);
      vi.spyOn(prisma.order, 'findUnique').mockResolvedValueOnce(null);

      // Tx 1: releaseExpiredReservationBatch -> no expired holds
      // Tx 2: reservation creation succeeds with paymentReference = null
      // Tx 3: rollback transaction after P2002 releases reservation cleanly
      const rollbackOrderUpdateManySpy = vi.fn().mockResolvedValueOnce({ count: 1 });
      vi.spyOn(prisma, '$transaction')
        .mockImplementationOnce(async (cb: any) =>
          cb({
            $queryRaw: vi.fn().mockResolvedValueOnce([]),
          })
        )
        .mockImplementationOnce(async (cb: any) =>
          cb({
            $queryRaw: vi
              .fn()
              .mockResolvedValueOnce([
                {
                  status: EventStatus.PUBLISHED,
                  endAt: eventObj.endAt,
                  isManuallySoldOut: false,
                },
              ])
              .mockResolvedValueOnce([eventObj.ticketTiers[0]]),
            ticketTier: { update: vi.fn().mockResolvedValueOnce({}) },
            order: { create: vi.fn().mockResolvedValueOnce(createdOrder) },
          })
        )
        .mockImplementationOnce(async (cb: any) =>
          cb({
            $queryRaw: vi
              .fn()
              .mockResolvedValueOnce([{ id: createdOrder.id, status: OrderStatus.PENDING }])
              .mockResolvedValueOnce([{ id: 'res_1', ticketTierId: 'tier_chk_1', quantity: 1 }])
              .mockResolvedValueOnce([{ id: 'tier_chk_1', reservedQuantity: 1 }]),
            ticketTier: { update: vi.fn().mockResolvedValueOnce({}) },
            ticketReservation: { updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }) },
            order: { updateMany: rollbackOrderUpdateManySpy },
          })
        );

      vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValueOnce({
        id: 'pi_duplicate_global_owner',
        client_secret: 'pi_duplicate_global_owner_secret_xyz',
      } as any);

      const p2002Err = Object.assign(
        new Error('Unique constraint failed on the constraint: `Order_paymentReference_key`'),
        {
          code: 'P2002',
          meta: { target: ['paymentReference'] },
        }
      );
      expect(isPaymentReferenceUniqueViolation(p2002Err)).toBe(true);
      vi.spyOn(prisma.order, 'updateMany').mockRejectedValueOnce(p2002Err);

      let caughtError: any;
      try {
        await createCheckoutSession({
          eventId: eventObj.id,
          items: [{ ticketTierId: 'tier_chk_1', quantity: 1 }],
          customerEmail: 'buyer@outside.vip',
          customerName: 'Buyer One',
          customerPhone: '+15551234567',
          marketingConsent: false,
          idempotencyKey: 'idem_chk_p2002_test',
        });
      } catch (err) {
        caughtError = err;
      }

      expect(rollbackOrderUpdateManySpy).toHaveBeenCalledTimes(1);
      expect(caughtError).toBeInstanceOf(ConflictError);
      expect(caughtError.statusCode).toBe(409);
      expect(caughtError.code).toBe('PAYMENT_REFERENCE_CONFLICT');
      expect(caughtError.message).not.toMatch(/Order_paymentReference_key|P2002|pi_duplicate/i);
    });

    it('11. webhook P2002 aborts failed tx without writing on it, records MANUAL_REVIEW_REQUIRED in a fresh tx, and deduplicates retries', async () => {
      const targetOrder = {
        id: 'ord_wh_loser',
        orderNumber: 'OUT-WH-LOSER',
        eventId: 'evt_pub_1',
        status: OrderStatus.PENDING,
        customerEmail: 'loser@outside.vip',
        customerName: 'Loser Buyer',
        totalInCents: 5000,
        currency: 'USD',
        platformFeeInCents: 250,
        organizerNetInCents: 4750,
        paymentReference: null,
        orderAccessToken: null,
        stripeSettledChargeId: null,
        stripeFundsAvailableAt: null,
        stripeActualFeeInCents: null,
        stripeActualFeeRecordedAt: null,
        expiresAt: new Date(Date.now() + 900_000),
        event: {
          id: 'evt_pub_1',
          title: 'Global Event',
          status: EventStatus.PUBLISHED,
          endAt: new Date(Date.now() + 86_400_000),
          isManuallySoldOut: false,
          organizer: { name: 'Org', organizer: { displayName: 'Org' } },
        },
        items: [{ ticketTierId: 'tier_1', quantity: 1, ticketTier: { id: 'tier_1' } }],
        reservations: [{ id: 'res_1', ticketTierId: 'tier_1', quantity: 1, status: ReservationStatus.ACTIVE }],
        tickets: [],
      };

      const abortedTxProcessedCreateSpy = vi.fn();
      const abortedTxTicketTierUpdateSpy = vi.fn();
      const fulfillSpy = vi.spyOn(orderFulfillmentService, 'fulfillOrderCompletionInTx');

      const p2002Err = Object.assign(
        new Error('Unique constraint failed on index Order_paymentReference_key'),
        { code: 'P2002', meta: { target: 'Order_paymentReference_key' } }
      );

      const freshTxProcessedCreateSpy = vi.fn().mockResolvedValueOnce({ id: 'pwe_fresh_1' });
      const persistedRefunds = new Map<string, any>();

      const enqueueMockInFreshTx = async (txArg: any, params: any) => {
        expect(txArg.__isFreshRecoveryTx).toBe(true);
        const key = `late_payment_refund:${params.stripePaymentIntentId}`;
        if (persistedRefunds.has(key)) {
          return {
            created: false,
            enqueuedEmail: false,
            orderRefund: persistedRefunds.get(key),
          };
        }
        const row = {
          id: 'or_fresh_1',
          ...params,
          idempotencyKey: key,
          status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED,
          requiresManualResolution: true,
        };
        persistedRefunds.set(key, row);
        return { created: true, enqueuedEmail: false, orderRefund: row };
      };
      const enqueueSpy = vi
        .spyOn(orderRefundService, 'enqueueOrderRefund')
        .mockImplementation(enqueueMockInFreshTx);

      // Delivery 1: Failed primary tx throws P2002 on updateMany -> rolled back -> fresh tx records audit & ProcessedWebhookEvent
      vi.spyOn(prisma.processedWebhookEvent, 'findUnique')
        .mockResolvedValueOnce(null as any) // Delivery 1 pre-check
        .mockResolvedValueOnce({ id: 'pwe_fresh_1' } as any); // Delivery 2 exact-event retry

      vi.spyOn(prisma, '$transaction')
        .mockImplementationOnce(async (cb: any) =>
          cb({
            __isFailedPrimaryTx: true,
            processedWebhookEvent: {
              findUnique: vi.fn().mockResolvedValueOnce(null),
              create: abortedTxProcessedCreateSpy,
            },
            $queryRaw: vi
              .fn()
              .mockResolvedValueOnce([{ id: targetOrder.id }])
              .mockResolvedValueOnce([
                { id: 'res_1', ticketTierId: 'tier_1', quantity: 1, status: ReservationStatus.ACTIVE },
              ])
              .mockResolvedValueOnce([])
              .mockResolvedValueOnce([
                {
                  id: 'tier_1',
                  totalCapacity: 50,
                  soldQuantity: 0,
                  reservedQuantity: 1,
                  status: TicketTierStatus.ACTIVE,
                  isHidden: false,
                  salesDisabled: false,
                  salesStartAt: null,
                  salesEndAt: null,
                },
              ]),
            order: {
              findUnique: vi.fn().mockResolvedValueOnce(targetOrder),
              findFirst: vi.fn().mockResolvedValueOnce(null), // Missed under concurrent ReadCommitted race
              updateMany: vi.fn().mockRejectedValueOnce(p2002Err),
            },
            orderRefund: { findUnique: vi.fn().mockResolvedValueOnce(null) },
            paymentTransaction: { findFirst: vi.fn().mockResolvedValueOnce(null) },
            ticketTier: { update: abortedTxTicketTierUpdateSpy },
          })
        )
        .mockImplementationOnce(async (cb: any) =>
          cb({
            __isFreshRecoveryTx: true,
            processedWebhookEvent: {
              findUnique: vi.fn().mockResolvedValueOnce(null),
              create: freshTxProcessedCreateSpy,
            },
            order: {
              findUnique: vi.fn().mockResolvedValueOnce(targetOrder),
              findFirst: vi.fn().mockResolvedValueOnce({ id: 'ord_winner', orderNumber: 'OUT-WINNER' }),
            },
          })
        );

      const firstEvt: Stripe.Event = {
        id: 'evt_p2002_race_1',
        object: 'event',
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_shared_winner',
            object: 'payment_intent',
            status: 'succeeded',
            amount: 5000,
            currency: 'usd',
            metadata: { orderId: targetOrder.id },
          } as any,
        },
      } as any;

      const res1 = await processStripeWebhookEvent(firstEvt);
      expect(res1).toEqual({ handled: true });
      expect(abortedTxTicketTierUpdateSpy).not.toHaveBeenCalled();
      expect(fulfillSpy).not.toHaveBeenCalled();
      expect(abortedTxProcessedCreateSpy).not.toHaveBeenCalled();
      expect(freshTxProcessedCreateSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(persistedRefunds.size).toBe(1);

      // Delivery 2: retry of exact same eventId returns duplicate without creating any second review row
      const resRetry = await processStripeWebhookEvent(firstEvt);
      expect(resRetry).toEqual({ handled: true, duplicate: true });
      expect(persistedRefunds.size).toBe(1);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
    });
  });
});
