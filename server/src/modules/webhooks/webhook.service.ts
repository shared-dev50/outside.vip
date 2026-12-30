import Stripe from 'stripe';
import {
  Prisma,
  OrderRefundKind,
  PaymentProvider,
  PaymentStatus,
  OrderStatus,
  ReservationStatus,
  TicketTierStatus,
  EventStatus,
  WaitlistOfferStatus,
  WaitlistEntryStatus,
  TransferStatus,
  PayoutStatus,
  LedgerEntryType,
  LedgerBalanceType,
  StripeSettlementStatus,
} from '@prisma/client';
import { nanoid } from 'nanoid';
import { prisma } from '../../db/prisma.js';
import { stripe } from '../../lib/stripe.js';
import { env } from '../../config/env.js';
import { isTicketTierHidden, isTicketTierSalesDisabled } from '../../utils/ticketTierState.js';
import {
  getOrCreateOrganizerBalance,
  hasOpenDisputeForOrder,
  recordTicketSalePending,
  settleOrderEarnings,
  recordActualStripeFee,
  reconcileChargeRefundBeforeSettlement,
  recordRefundLedger,
  recordDisputeLedger,
} from '../finance/ledger.service.js';
import {
  emitTransferCriticalAlert,
  finalizeTransferSucceededInTx,
  sanitizeTransferDiagnosticMessage,
} from '../finance/transferReconciliation.service.js';
import { logStripeDiagnostic } from '../finance/stripeError.js';
import { isPaymentReferenceUniqueViolation } from '../../utils/errors.js';
import {
  classifyStripeSettlementRetrievalError,
  emitSettlementCriticalAlert,
  handleBalanceAvailableWebhook,
  sanitizeSettlementDiagnosticMessage,
  SettlementErrorClassification,
} from '../finance/settlementRecovery.service.js';
import { triggerSettlementRecoveryDispatch } from '../finance/settlementRecoveryWorker.js';
import { fulfillOrderCompletionInTx } from '../orders/orderFulfillment.service.js';
import { triggerEmailOutboxDispatch } from '../notifications/emailOutboxWorker.js';
import { processWaitlistForTier } from '../waitlist/waitlist.service.js';
import {
  buildLatePaymentRefundIdempotencyKey,
  enqueueOrderRefund,
  reconcileBuyerRefundsFromStripeWebhook,
  reconcileOrderRefundFromStripeWebhookWithTrackedIds,
} from '../refunds/orderRefund.service.js';
import { triggerOrderRefundDispatch } from '../refunds/orderRefundWorker.js';

export type StripeWebhookScope = 'platform' | 'connect';

export class WebhookScopeError extends Error {
  public readonly statusCode = 400;
  public readonly code: string;
  constructor(message: string, code = 'WEBHOOK_SCOPE_MISMATCH') {
    super(message);
    this.name = 'WebhookScopeError';
    this.code = code;
  }
}

export const PLATFORM_ONLY_EVENT_TYPES = new Set<string>([
  'checkout.session.completed',
  'checkout.session.expired',
  'payment_intent.succeeded',
  'payment_intent.processing',
  'payment_intent.canceled',
  'payment_intent.payment_failed',
  'charge.updated',
  'charge.refunded',
  'refund.created',
  'refund.updated',
  'refund.failed',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
  'balance.available',
  'transfer.created',
  'transfer.updated',
  'transfer.reversed',
]);

export const CONNECT_ONLY_EVENT_TYPES = new Set<string>([
  'account.updated',
  'capability.updated',
  'payout.created',
  'payout.updated',
  'payout.paid',
  'payout.failed',
  'payout.canceled',
]);

type StripeWebhookBoundaryDecision =
  | {
      action: 'process';
      channel: 'platform' | 'connect' | 'other';
      eventAccountId: string;
      hasEventAccount: boolean;
    }
  | {
      action: 'ignore';
      reason: string;
      eventAccountId: string;
      hasEventAccount: boolean;
    };

function extractEventAccountId(event: Stripe.Event): {
  eventAccountId: string;
  hasEventAccount: boolean;
} {
  const rawAccount = (event as { account?: unknown }).account;
  if (rawAccount !== undefined && rawAccount !== null && typeof rawAccount !== 'string') {
    throw new WebhookScopeError(
      'Webhook rejected: malformed Stripe event account context.',
      'INVALID_WEBHOOK_ACCOUNT_CONTEXT'
    );
  }
  const eventAccountId = typeof rawAccount === 'string' ? rawAccount.trim() : '';
  return {
    eventAccountId,
    hasEventAccount: eventAccountId.length > 0,
  };
}

function evaluateStripeWebhookBoundary(
  event: Stripe.Event,
  expectedScope?: StripeWebhookScope
): StripeWebhookBoundaryDecision {
  const { eventAccountId, hasEventAccount } = extractEventAccountId(event);

  if (expectedScope === 'platform' && hasEventAccount) {
    throw new WebhookScopeError(
      'Platform webhook endpoint does not accept connected-account events.',
      'PLATFORM_ENDPOINT_CONNECT_EVENT'
    );
  }

  if (expectedScope === 'connect' && !hasEventAccount) {
    throw new WebhookScopeError(
      'Connect webhook endpoint requires a connected-account event.',
      'CONNECT_ENDPOINT_MISSING_ACCOUNT'
    );
  }

  if (PLATFORM_ONLY_EVENT_TYPES.has(event.type)) {
    if (expectedScope === 'connect' || hasEventAccount) {
      return {
        action: 'ignore',
        reason: 'PLATFORM_EVENT_BLOCKED_IN_CONNECT_CONTEXT',
        eventAccountId,
        hasEventAccount,
      };
    }
    return {
      action: 'process',
      channel: 'platform',
      eventAccountId,
      hasEventAccount,
    };
  }

  if (CONNECT_ONLY_EVENT_TYPES.has(event.type)) {
    if (expectedScope === 'platform' || !hasEventAccount) {
      return {
        action: 'ignore',
        reason: hasEventAccount
          ? 'CONNECT_EVENT_BLOCKED_IN_PLATFORM_SCOPE'
          : 'CONNECT_EVENT_MISSING_ACCOUNT_CONTEXT',
        eventAccountId,
        hasEventAccount,
      };
    }
    return {
      action: 'process',
      channel: 'connect',
      eventAccountId,
      hasEventAccount,
    };
  }

  return {
    action: 'process',
    channel: 'other',
    eventAccountId,
    hasEventAccount,
  };
}

export class PaymentValidationError extends Error {
  public readonly anomalyCode: string;
  constructor(message: string, anomalyCode = 'PAYMENT_AMOUNT_OR_CURRENCY_MISMATCH') {
    super(message);
    this.name = 'PaymentValidationError';
    this.anomalyCode = anomalyCode;
  }
}

interface ChargeBalanceResolution {
  balanceTx: Stripe.BalanceTransaction | null;
  retrievalFailure: SettlementErrorClassification | null;
  rawError?: any;
}

async function resolveChargeBalanceTransaction(
  charge: Stripe.Charge
): Promise<ChargeBalanceResolution> {
  if (typeof charge.balance_transaction === 'object' && charge.balance_transaction !== null) {
    return {
      balanceTx: charge.balance_transaction as Stripe.BalanceTransaction,
      retrievalFailure: null,
    };
  }

  const effectiveStripeKey = process.env.STRIPE_SECRET_KEY ?? env.STRIPE_SECRET_KEY;
  if (
    typeof charge.balance_transaction === 'string' &&
    effectiveStripeKey &&
    effectiveStripeKey !== 'sk_test_placeholder'
  ) {
    try {
      const balanceTx = await stripe.balanceTransactions.retrieve(charge.balance_transaction);
      return { balanceTx, retrievalFailure: null };
    } catch (err: any) {
      logStripeDiagnostic('resolveChargeBalanceTransaction', err, {
        chargeId: charge.id,
        balanceTransactionId: charge.balance_transaction,
      });
      return {
        balanceTx: null,
        retrievalFailure: classifyStripeSettlementRetrievalError(err),
        rawError: err,
      };
    }
  }

  return { balanceTx: null, retrievalFailure: null };
}

interface SessionPaymentIntentResolution {
  paymentIntent: Stripe.PaymentIntent | null;
  retrievalFailure: SettlementErrorClassification | null;
  rawError?: any;
}

async function resolveCheckoutSessionPaymentIntent(
  session: Stripe.Checkout.Session
): Promise<SessionPaymentIntentResolution> {
  if (session.payment_status !== 'paid') {
    return { paymentIntent: null, retrievalFailure: null };
  }

  const sessionOrderId = session.metadata?.orderId;
  if (typeof session.payment_intent === 'object' && session.payment_intent !== null) {
    const piObj = session.payment_intent as Stripe.PaymentIntent;
    return {
      paymentIntent: {
        ...piObj,
        metadata: {
          ...(session.metadata || {}),
          ...(piObj.metadata || {}),
          ...(piObj.metadata?.orderId ? {} : sessionOrderId ? { orderId: sessionOrderId } : {}),
        },
      },
      retrievalFailure: null,
    };
  }

  const piId = typeof session.payment_intent === 'string' ? session.payment_intent : null;
  const effectiveStripeKey = process.env.STRIPE_SECRET_KEY ?? env.STRIPE_SECRET_KEY;
  if (piId && effectiveStripeKey && effectiveStripeKey !== 'sk_test_placeholder') {
    try {
      const piObj = await stripe.paymentIntents.retrieve(piId);
      return {
        paymentIntent: {
          ...piObj,
          metadata: {
            ...(session.metadata || {}),
            ...(piObj.metadata || {}),
            ...(piObj.metadata?.orderId ? {} : sessionOrderId ? { orderId: sessionOrderId } : {}),
          },
        },
        retrievalFailure: null,
      };
    } catch (err: any) {
      logStripeDiagnostic('resolveCheckoutSessionPaymentIntent', err, {
        sessionId: session.id,
        paymentIntentId: piId,
      });
      return {
        paymentIntent: null,
        retrievalFailure: classifyStripeSettlementRetrievalError(err),
        rawError: err,
      };
    }
  }

  return { paymentIntent: null, retrievalFailure: null };
}

interface DisputeOrderHints {
  metaOrderId: string | null;
  paymentIntentId: string | null;
  retrievalFailure: SettlementErrorClassification | null;
  rawError?: any;
}

async function resolveDisputeOrderHints(dispute: Stripe.Dispute): Promise<DisputeOrderHints> {
  const chargeObj =
    typeof dispute.charge === 'object' && dispute.charge !== null
      ? (dispute.charge as Stripe.Charge)
      : null;
  const chargeId =
    typeof dispute.charge === 'string' ? dispute.charge : chargeObj?.id ?? null;

  if (chargeObj) {
    const piId =
      typeof chargeObj.payment_intent === 'string'
        ? chargeObj.payment_intent
        : (chargeObj.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;
    return {
      metaOrderId: (chargeObj.metadata?.orderId as string | undefined) ?? null,
      paymentIntentId: piId,
      retrievalFailure: null,
    };
  }

  const disputePiId =
    typeof dispute.payment_intent === 'string'
      ? dispute.payment_intent
      : (dispute.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;

  if (!chargeId) {
    return {
      metaOrderId: null,
      paymentIntentId: disputePiId,
      retrievalFailure: null,
    };
  }

  // Non-locking local linkage check before falling back to Stripe API outside any DB lock
  const [ledgerMatch, settledOrderMatch, txMatch] = await Promise.all([
    prisma.financialLedgerEntry.findFirst({
      where: { stripeReferenceId: chargeId },
      select: { orderId: true },
    }),
    prisma.order.findFirst({
      where: { stripeSettledChargeId: chargeId },
      select: { id: true },
    }),
    prisma.paymentTransaction.findFirst({
      where: { providerTransactionId: chargeId },
      select: { orderId: true },
    }),
  ]);

  const localOrderId =
    ledgerMatch?.orderId || settledOrderMatch?.id || txMatch?.orderId || null;
  if (localOrderId) {
    return { metaOrderId: localOrderId, paymentIntentId: disputePiId, retrievalFailure: null };
  }

  const effectiveStripeKey = process.env.STRIPE_SECRET_KEY ?? env.STRIPE_SECRET_KEY;
  if (effectiveStripeKey && effectiveStripeKey !== 'sk_test_placeholder') {
    try {
      const stripeCharge = await stripe.charges.retrieve(chargeId);
      const piId =
        typeof stripeCharge.payment_intent === 'string'
          ? stripeCharge.payment_intent
          : (stripeCharge.payment_intent as Stripe.PaymentIntent | null)?.id ?? disputePiId;
      return {
        metaOrderId: (stripeCharge.metadata?.orderId as string | undefined) ?? null,
        paymentIntentId: piId,
        retrievalFailure: null,
      };
    } catch (err: any) {
      logStripeDiagnostic('resolveDisputeOrderHints', err, {
        disputeId: dispute.id,
        chargeId,
      });
      return {
        metaOrderId: null,
        paymentIntentId: disputePiId,
        retrievalFailure: classifyStripeSettlementRetrievalError(err),
        rawError: err,
      };
    }
  }

  return { metaOrderId: null, paymentIntentId: disputePiId, retrievalFailure: null };
}

export async function processStripeWebhookEvent(
  event: Stripe.Event,
  options?: { scope?: StripeWebhookScope }
): Promise<{
  handled: boolean;
  duplicate?: boolean;
  ignored?: boolean;
  reason?: string;
  manualReviewRequired?: boolean;
  financiallyProtected?: boolean;
}> {
  const boundary = evaluateStripeWebhookBoundary(event, options?.scope);
  if (boundary.action === 'ignore') {
    console.warn('[StripeWebhook][CrossBoundaryIgnored]', {
      eventId: event.id,
      eventType: event.type,
      configuredScope: options?.scope ?? 'unspecified',
      hasEventAccount: boundary.hasEventAccount,
      reason: boundary.reason,
    });
    return {
      handled: false,
      ignored: true,
      reason: boundary.reason,
    };
  }

  // Fast non-locking duplicate check before any external Stripe HTTP pre-fetch
  const alreadyProcessed = await prisma.processedWebhookEvent.findUnique({
    where: { eventId: event.id },
    select: { id: true },
  });
  if (alreadyProcessed) {
    return { handled: true, duplicate: true };
  }

  // Retrieve external Stripe objects strictly OUTSIDE Prisma transactions / row locks
  let balanceResolution: ChargeBalanceResolution = {
    balanceTx: null,
    retrievalFailure: null,
  };
  let sessionResolution: SessionPaymentIntentResolution = {
    paymentIntent: null,
    retrievalFailure: null,
  };
  let disputeHints: DisputeOrderHints = {
    metaOrderId: null,
    paymentIntentId: null,
    retrievalFailure: null,
  };

  if (boundary.channel === 'platform' && event.type === 'charge.updated') {
    balanceResolution = await resolveChargeBalanceTransaction(
      event.data.object as Stripe.Charge
    );
    // Transient Stripe API/network failures must NOT acknowledge the webhook as processed;
    // throwing before ProcessedWebhookEvent write allows Stripe retries and recovery worker fallback.
    if (balanceResolution.retrievalFailure?.disposition === 'RETRY') {
      throw (
        balanceResolution.rawError ??
        new Error(balanceResolution.retrievalFailure.message)
      );
    }
  } else if (boundary.channel === 'platform' && event.type === 'checkout.session.completed') {
    sessionResolution = await resolveCheckoutSessionPaymentIntent(
      event.data.object as Stripe.Checkout.Session
    );
    if (sessionResolution.retrievalFailure?.disposition === 'RETRY') {
      throw (
        sessionResolution.rawError ??
        new Error(sessionResolution.retrievalFailure.message)
      );
    }
  } else if (
    boundary.channel === 'platform' &&
    (event.type === 'charge.dispute.created' ||
      event.type === 'charge.dispute.updated' ||
      event.type === 'charge.dispute.closed')
  ) {
    disputeHints = await resolveDisputeOrderHints(event.data.object as Stripe.Dispute);
    if (disputeHints.retrievalFailure?.disposition === 'RETRY') {
      throw (
        disputeHints.rawError ??
        new Error(disputeHints.retrievalFailure.message)
      );
    }
  }

  let txResult: {
    handled: boolean;
    duplicate?: boolean;
    shouldWakeOutbox?: boolean;
    shouldWakeRefund?: boolean;
    shouldWakeSettlement?: boolean;
    releasedWaitlistTierIds?: string[];
    manualReviewRequired?: boolean;
    financiallyProtected?: boolean;
  };

  try {
    txResult = await prisma.$transaction(
      async (tx) => {
        // Re-check inside transaction in case of concurrent duplicate delivery
        const existing = await tx.processedWebhookEvent.findUnique({
          where: { eventId: event.id },
        });

        if (existing) {
          return {
            handled: true,
            duplicate: true,
            shouldWakeOutbox: false,
            shouldWakeRefund: false,
            shouldWakeSettlement: false,
          };
        }

        let shouldWakeOutbox = false;
        let shouldWakeRefund = false;
        let shouldWakeSettlement = false;
        let manualReviewRequired = false;
        let financiallyProtected: boolean | undefined;
        let releasedWaitlistTierIds: string[] = [];

        if (boundary.channel === 'platform') {
          switch (event.type) {
            case 'checkout.session.completed': {
              const session = event.data.object as Stripe.Checkout.Session;
              if (sessionResolution.paymentIntent) {
                const fulfillment = await handlePaymentIntentSucceeded(
                  tx,
                  sessionResolution.paymentIntent,
                  { throwOnAmountOrCurrencyMismatch: false }
                );
                shouldWakeOutbox = fulfillment.enqueuedEmail;
                shouldWakeRefund = fulfillment.enqueuedRefund;
              } else {
                console.info('[StripeWebhook] checkout.session.completed ignored (unpaid or missing PaymentIntent)', {
                  eventId: event.id,
                  sessionId: session.id,
                  paymentStatus: session.payment_status,
                  orderId: session.metadata?.orderId || null,
                });
              }
              break;
            }

            case 'checkout.session.expired': {
              const session = event.data.object as Stripe.Checkout.Session;
              const cancelResult = await handleCheckoutSessionExpired(tx, session);
              releasedWaitlistTierIds = cancelResult.releasedTierIds;
              break;
            }

            case 'payment_intent.succeeded': {
              const paymentIntent = event.data.object as Stripe.PaymentIntent;
              const fulfillment = await handlePaymentIntentSucceeded(tx, paymentIntent, {
                throwOnAmountOrCurrencyMismatch: false,
              });
              shouldWakeOutbox = fulfillment.enqueuedEmail;
              shouldWakeRefund = fulfillment.enqueuedRefund;
              break;
            }

            case 'payment_intent.processing': {
              const paymentIntent = event.data.object as Stripe.PaymentIntent;
              await handlePaymentIntentProcessing(tx, paymentIntent);
              break;
            }

            case 'payment_intent.canceled': {
              const paymentIntent = event.data.object as Stripe.PaymentIntent;
              const cancelResult = await handlePaymentIntentCanceled(tx, paymentIntent);
              releasedWaitlistTierIds = cancelResult.releasedTierIds;
              break;
            }

            case 'payment_intent.payment_failed': {
              const paymentIntent = event.data.object as Stripe.PaymentIntent;
              await handlePaymentIntentFailed(tx, paymentIntent);
              break;
            }

            case 'charge.updated': {
              const charge = event.data.object as Stripe.Charge;
              await handleChargeUpdated(tx, charge, {
                balanceTx: balanceResolution.balanceTx,
                permanentRetrievalFailure:
                  balanceResolution.retrievalFailure?.disposition === 'PERMANENT'
                    ? balanceResolution.retrievalFailure
                    : null,
              });
              break;
            }

            case 'balance.available': {
              shouldWakeSettlement = await handleBalanceAvailableWebhook(tx);
              break;
            }

            case 'charge.refunded': {
              const charge = event.data.object as Stripe.Charge;
              const res = await handleChargeRefunded(tx, charge);
              shouldWakeOutbox = shouldWakeOutbox || res.enqueuedEmail;
              if (res.releasedWaitlistTierIds.length > 0) {
                releasedWaitlistTierIds.push(...res.releasedWaitlistTierIds);
              }
              break;
            }

            case 'refund.created':
            case 'refund.updated':
            case 'refund.failed': {
              const refund = event.data.object as Stripe.Refund;
              const res = await handleRefundEvent(tx, refund);
              shouldWakeOutbox = shouldWakeOutbox || res.enqueuedEmail;
              if (res.releasedWaitlistTierIds.length > 0) {
                releasedWaitlistTierIds.push(...res.releasedWaitlistTierIds);
              }
              break;
            }

            case 'charge.dispute.created':
            case 'charge.dispute.updated':
            case 'charge.dispute.closed': {
              const dispute = event.data.object as Stripe.Dispute;
              const dispRes = await handleDisputeEvent(tx, event.type, dispute, disputeHints);
              shouldWakeSettlement = shouldWakeSettlement || dispRes.shouldWakeSettlement;
              if (dispRes.unlinkedManualReview) {
                manualReviewRequired = true;
                financiallyProtected = false;
              }
              break;
            }

            case 'transfer.created':
            case 'transfer.updated':
            case 'transfer.reversed': {
              const transfer = event.data.object as Stripe.Transfer;
              await handleTransferEvent(tx, event.type, transfer);
              break;
            }

            default:
              break;
          }
        } else if (boundary.channel === 'connect') {
          switch (event.type) {
            case 'account.updated': {
              const account = event.data.object as Stripe.Account;
              await handleAccountUpdated(tx, account, event.created, boundary.eventAccountId);
              break;
            }

            case 'capability.updated': {
              const capability = event.data.object as Stripe.Capability;
              await handleCapabilityUpdated(tx, capability, boundary.eventAccountId, event.created);
              break;
            }

            case 'payout.created':
            case 'payout.updated':
            case 'payout.paid':
            case 'payout.failed':
            case 'payout.canceled': {
              const payout = event.data.object as Stripe.Payout;
              await handlePayoutEvent(tx, event.type, payout, boundary.eventAccountId);
              break;
            }

            default:
              break;
          }
        }

        // Record processed event to guarantee idempotent retries
        await tx.processedWebhookEvent.create({
          data: {
            provider: PaymentProvider.STRIPE,
            eventId: event.id,
          },
        });

        return {
          handled: true,
          shouldWakeOutbox,
          shouldWakeRefund,
          shouldWakeSettlement,
          releasedWaitlistTierIds,
          manualReviewRequired,
          financiallyProtected,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 10000,
      }
    );
  } catch (error: any) {
    // Handle concurrent duplicate delivery of the exact same Stripe event ID cleanly
    if (error?.code === 'P2002') {
      const target = error?.meta?.target;
      const isEventIdUnique =
        (Array.isArray(target) && target.includes('eventId')) ||
        (typeof target === 'string' && target.includes('eventId'));
      if (isEventIdUnique) {
        return { handled: true, duplicate: true };
      }
    }

    const isPaymentRefConflict =
      isPaymentReferenceUniqueViolation(error) ||
      (error instanceof PaymentValidationError &&
        error.anomalyCode === 'CONFLICTING_PAYMENT_REFERENCE');

    if (isPaymentRefConflict) {
      const conflictPaymentIntent =
        event.type === 'payment_intent.succeeded'
          ? (event.data.object as Stripe.PaymentIntent)
          : event.type === 'checkout.session.completed'
            ? sessionResolution.paymentIntent
            : null;

      try {
        const recovery = await prisma.$transaction(
          async (freshTx) => {
            const existingProcessed = await freshTx.processedWebhookEvent.findUnique({
              where: { eventId: event.id },
              select: { id: true },
            });
            if (existingProcessed) {
              return { duplicate: true, enqueuedEmail: false };
            }

            let enqueuedEmail = false;
            if (conflictPaymentIntent?.id) {
              const conflictRec = await recordPaymentReferenceConflictInFreshTx(
                freshTx,
                conflictPaymentIntent
              );
              enqueuedEmail = conflictRec.enqueuedEmail;
            }

            await freshTx.processedWebhookEvent.create({
              data: {
                provider: PaymentProvider.STRIPE,
                eventId: event.id,
              },
            });

            return { duplicate: false, enqueuedEmail };
          },
          {
            isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
            timeout: 10000,
          }
        );

        if (recovery.enqueuedEmail) {
          triggerEmailOutboxDispatch();
        }

        return recovery.duplicate
          ? { handled: true, duplicate: true }
          : { handled: true };
      } catch (recoveryErr: any) {
        if (recoveryErr?.code === 'P2002') {
          const target = recoveryErr?.meta?.target;
          const isEventIdUnique =
            (Array.isArray(target) && target.includes('eventId')) ||
            (typeof target === 'string' && target.includes('eventId'));
          if (isEventIdUnique) {
            return { handled: true, duplicate: true };
          }
        }
        throw recoveryErr;
      }
    }

    throw error;
  }

  // Strictly post-commit, non-blocking wake-ups: never affect webhook response or durability
  if (txResult.shouldWakeOutbox) {
    triggerEmailOutboxDispatch();
  }
  if (txResult.shouldWakeRefund) {
    triggerOrderRefundDispatch();
  }
  if (txResult.shouldWakeSettlement) {
    triggerSettlementRecoveryDispatch();
  }
  if (txResult.releasedWaitlistTierIds && txResult.releasedWaitlistTierIds.length > 0) {
    for (const tierId of txResult.releasedWaitlistTierIds) {
      processWaitlistForTier(tierId).catch(() => {});
    }
  }

  if (txResult.duplicate) {
    return { handled: txResult.handled, duplicate: true };
  }
  if (txResult.manualReviewRequired) {
    return {
      handled: txResult.handled,
      manualReviewRequired: true,
      financiallyProtected: false,
      reason: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
    };
  }
  return { handled: txResult.handled };
}

export async function fulfillPaidOrder(
  paymentIntent: Stripe.PaymentIntent
): Promise<boolean> {
  let txResult: { fulfilled: boolean; enqueuedEmail: boolean; enqueuedRefund: boolean };

  try {
    txResult = await prisma.$transaction(
      async (tx) => {
        return await handlePaymentIntentSucceeded(tx, paymentIntent, {
          throwOnAmountOrCurrencyMismatch: true,
        });
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 10000,
      }
    );
  } catch (err) {
    if (isPaymentReferenceUniqueViolation(err) && paymentIntent.id) {
      await prisma
        .$transaction(
          async (freshTx) =>
            recordPaymentReferenceConflictInFreshTx(freshTx, paymentIntent),
          {
            isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
            timeout: 10000,
          }
        )
        .catch(() => {});
      throw new PaymentValidationError(
        'Conflicting PaymentIntent reference rejected.',
        'CONFLICTING_PAYMENT_REFERENCE'
      );
    }
    if (err instanceof PaymentValidationError && paymentIntent.id) {
      if (err.anomalyCode === 'CONFLICTING_PAYMENT_REFERENCE') {
        await prisma
          .$transaction(
            async (freshTx) =>
              recordPaymentReferenceConflictInFreshTx(freshTx, paymentIntent, err.message),
            {
              isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
              timeout: 10000,
            }
          )
          .catch(() => {});
      } else {
        // Persist anomalous manual-review record outside the rolled-back tx (without queueing buyer email)
        // while preserving the thrown validation error for reconciliation callers.
        await recordPaymentMismatchAnomalyOutOfBand(paymentIntent, err).catch(() => {});
      }
    }
    throw err;
  }

  // Strictly post-commit, non-blocking wake-ups: never affect reconciliation response
  if (txResult.enqueuedEmail) {
    triggerEmailOutboxDispatch();
  }
  if (txResult.enqueuedRefund) {
    triggerOrderRefundDispatch();
  }

  return true;
}

export async function cancelOrderFromPaymentIntent(
  paymentIntent: Stripe.PaymentIntent
): Promise<boolean> {
  const result = await prisma.$transaction(
    async (tx) => handlePaymentIntentCanceled(tx, paymentIntent),
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 10000,
    }
  );

  if (result.cancelled && result.releasedTierIds.length > 0) {
    for (const tierId of result.releasedTierIds) {
      processWaitlistForTier(tierId).catch(() => {});
    }
  }

  return result.cancelled;
}

async function recordPaymentReferenceConflictInFreshTx(
  tx: Prisma.TransactionClient,
  paymentIntent: Stripe.PaymentIntent,
  errorMessage = 'Conflicting PaymentIntent reference rejected.'
): Promise<{ enqueuedEmail: boolean }> {
  const metaOrderId = paymentIntent.metadata?.orderId as string | undefined;
  const targetOrder = metaOrderId
    ? await tx.order.findUnique({
        where: { id: metaOrderId },
        select: {
          id: true,
          orderNumber: true,
          totalInCents: true,
          currency: true,
          paymentReference: true,
        },
      })
    : null;

  const latestChargeId =
    typeof paymentIntent.latest_charge === 'string'
      ? paymentIntent.latest_charge
      : (paymentIntent.latest_charge as Stripe.Charge | undefined)?.id ?? null;

  const existingOwner = paymentIntent.id
    ? await tx.order.findFirst({
        where: {
          paymentReference: paymentIntent.id,
          ...(targetOrder ? { id: { not: targetOrder.id } } : {}),
        },
        select: { id: true, orderNumber: true },
      })
    : null;

  console.warn('[StripeWebhook][PaymentReferenceConflict]', {
    orderId: targetOrder?.id ?? metaOrderId ?? null,
    orderNumber: targetOrder?.orderNumber ?? null,
    existingPaymentReference: targetOrder?.paymentReference ?? null,
    conflictingOwnerOrderId: existingOwner?.id ?? null,
    incomingPaymentIntentId: paymentIntent.id,
    conflictCode: 'CONFLICTING_PAYMENT_REFERENCE',
  });

  const amountInCents =
    typeof paymentIntent.amount === 'number' && paymentIntent.amount > 0
      ? paymentIntent.amount
      : (targetOrder?.totalInCents ?? 0);
  const currency = (paymentIntent.currency || targetOrder?.currency || 'USD').toUpperCase();

  const conflictMessage = existingOwner
    ? `PaymentIntent ${paymentIntent.id} is already assigned to order ${existingOwner.orderNumber} and cannot fulfill ${targetOrder?.orderNumber || 'target order'}.`
    : errorMessage;

  const enqueueRes = await enqueueOrderRefund(tx, {
    orderId: targetOrder?.id ?? null,
    stripePaymentIntentId: paymentIntent.id,
    stripeChargeId: latestChargeId,
    amountInCents,
    currency,
    reason: 'CONFLICTING_PAYMENT_REFERENCE',
    initialStatus: 'MANUAL_REVIEW_REQUIRED',
    errorCategory: 'ANOMALY',
    errorCode: 'CONFLICTING_PAYMENT_REFERENCE',
    errorMessage: conflictMessage,
    metadata: {
      targetOrderId: targetOrder?.id ?? metaOrderId ?? null,
      existingPaymentReference: targetOrder?.paymentReference ?? null,
      conflictingOwnerOrderId: existingOwner?.id ?? null,
    },
  });

  return { enqueuedEmail: enqueueRes.enqueuedEmail };
}

async function recordPaymentMismatchAnomalyOutOfBand(
  paymentIntent: Stripe.PaymentIntent,
  err: PaymentValidationError
): Promise<void> {
  const metaOrderId = paymentIntent.metadata?.orderId as string | undefined;
  let order = metaOrderId
    ? await prisma.order.findUnique({ where: { id: metaOrderId }, select: { id: true, totalInCents: true, currency: true } })
    : null;
  if (!order && paymentIntent.id) {
    order = await prisma.order.findFirst({
      where: { paymentReference: paymentIntent.id },
      select: { id: true, totalInCents: true, currency: true },
    });
  }
  const latestChargeId = typeof paymentIntent.latest_charge === 'string'
    ? paymentIntent.latest_charge
    : (paymentIntent.latest_charge as Stripe.Charge)?.id;

  await enqueueOrderRefund(prisma, {
    orderId: order?.id ?? null,
    stripePaymentIntentId: paymentIntent.id,
    stripeChargeId: latestChargeId ?? null,
    amountInCents: typeof paymentIntent.amount === 'number' ? paymentIntent.amount : (order?.totalInCents ?? 0),
    currency: (paymentIntent.currency || order?.currency || 'USD').toUpperCase(),
    reason: 'PAYMENT_AMOUNT_OR_CURRENCY_MISMATCH',
    initialStatus: 'MANUAL_REVIEW_REQUIRED',
    errorCategory: 'ANOMALY',
    errorCode: err.anomalyCode,
    errorMessage: err.message,
    metadata: {
      expectedAmountInCents: order?.totalInCents ?? null,
      receivedAmountInCents: paymentIntent.amount ?? null,
      expectedCurrency: order?.currency ?? null,
      receivedCurrency: paymentIntent.currency ?? null,
    },
  });
}

async function ensureSucceededPaymentTransaction(
  tx: Prisma.TransactionClient,
  orderId: string,
  orderCurrency: string,
  orderTotalInCents: number,
  paymentIntent: Stripe.PaymentIntent
): Promise<void> {
  const existingTx = await tx.paymentTransaction.findFirst({
    where: {
      orderId,
      providerTransactionId: paymentIntent.id,
      status: PaymentStatus.SUCCEEDED,
    },
  });
  if (!existingTx) {
    await tx.paymentTransaction.create({
      data: {
        orderId,
        provider: PaymentProvider.STRIPE,
        providerTransactionId: paymentIntent.id,
        status: PaymentStatus.SUCCEEDED,
        amountInCents: paymentIntent.amount || orderTotalInCents,
        currency: (paymentIntent.currency || orderCurrency).toUpperCase(),
        rawResponse: paymentIntent as any,
      },
    });
  }
}

export async function handlePaymentIntentSucceeded(
  tx: Prisma.TransactionClient,
  paymentIntent: Stripe.PaymentIntent,
  options?: { throwOnAmountOrCurrencyMismatch?: boolean }
): Promise<{ fulfilled: boolean; enqueuedEmail: boolean; enqueuedRefund: boolean }> {
  // Fulfill ONLY when payment is verified as succeeded
  if (paymentIntent.status !== 'succeeded') {
    console.info(`Stripe PaymentIntent ${paymentIntent.id} status is '${paymentIntent.status}', deferring fulfillment.`);
    return { fulfilled: false, enqueuedEmail: false, enqueuedRefund: false };
  }

  const orderId = paymentIntent.metadata?.orderId as string | undefined;
  const latestChargeId = typeof paymentIntent.latest_charge === 'string'
    ? paymentIntent.latest_charge
    : (paymentIntent.latest_charge as Stripe.Charge)?.id;

  // Acquire an exclusive row-level lock on the target Order BEFORE reading its completion state.
  // Canonical lock order: Order -> TicketReservation -> TicketWaitlistOffer -> TicketWaitlistEntry -> TicketTier (sorted id ASC) -> OrderRefund
  let lockedOrderId: string | undefined;
  if (orderId) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE
    `;
    lockedOrderId = locked[0]?.id;
  }

  if (!lockedOrderId && paymentIntent.id) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order" WHERE "paymentReference" = ${paymentIntent.id} ORDER BY "createdAt" ASC LIMIT 1 FOR UPDATE
    `;
    lockedOrderId = locked[0]?.id;
  }

  if (!lockedOrderId) {
    console.warn(`Order referenced by Stripe PaymentIntent ${paymentIntent.id} not found.`);
    if (paymentIntent.id) {
      const anomalyRefund = await enqueueOrderRefund(tx, {
        orderId: null,
        stripePaymentIntentId: paymentIntent.id,
        stripeChargeId: latestChargeId ?? null,
        amountInCents: typeof paymentIntent.amount === 'number' ? paymentIntent.amount : 0,
        currency: (paymentIntent.currency || 'USD').toUpperCase(),
        reason: 'ORDER_NOT_FOUND',
        initialStatus: 'MANUAL_REVIEW_REQUIRED',
        errorCategory: 'ANOMALY',
        errorCode: 'ORDER_NOT_FOUND',
        errorMessage: `No Order matched metadata.orderId (${orderId || 'none'}) or paymentReference (${paymentIntent.id}).`,
        metadata: {
          metadataOrderId: orderId || null,
        },
        buyerNotification: paymentIntent.receipt_email
          ? {
              customerEmail: paymentIntent.receipt_email,
              customerName: 'Customer',
              orderNumber: (paymentIntent.metadata?.orderNumber as string) || 'UNKNOWN',
              eventTitle: 'Outside.vip Event',
            }
          : undefined,
      });
      return {
        fulfilled: false,
        enqueuedEmail: anomalyRefund.enqueuedEmail,
        enqueuedRefund: false,
      };
    }
    return { fulfilled: false, enqueuedEmail: false, enqueuedRefund: false };
  }

  const order = await tx.order.findUnique({
    where: { id: lockedOrderId },
    include: {
      event: {
        include: {
          organizer: {
            select: {
              name: true,
              organizer: {
                select: {
                  displayName: true,
                },
              },
            },
          },
        },
      },
      items: { include: { ticketTier: true } },
      reservations: true,
      tickets: true,
    },
  });

  if (!order) {
    console.warn(`Order referenced by Stripe PaymentIntent ${paymentIntent.id} not found after lock.`);
    return { fulfilled: false, enqueuedEmail: false, enqueuedRefund: false };
  }

  // Idempotency guard: if a late-payment OrderRefund already exists for this PaymentIntent, do not re-process
  const existingRefundForPi = await tx.orderRefund.findUnique({
    where: { idempotencyKey: buildLatePaymentRefundIdempotencyKey(paymentIntent.id) },
  });
  if (existingRefundForPi) {
    return { fulfilled: false, enqueuedEmail: false, enqueuedRefund: false };
  }

  // Reject conflicting PaymentIntent references across ALL order states (including PENDING)
  // and detect any duplicate PaymentIntent succeeded for the same Order.
  const otherSucceededTx = await tx.paymentTransaction.findFirst({
    where: {
      orderId: order.id,
      status: PaymentStatus.SUCCEEDED,
      providerTransactionId: { not: paymentIntent.id },
    },
  });
  const hasConflictingPiReference =
    Boolean(order.paymentReference) &&
    Boolean(paymentIntent.id) &&
    order.paymentReference !== paymentIntent.id;
  const conflictingOwnerOrder =
    !hasConflictingPiReference && paymentIntent.id && !order.paymentReference
      ? await tx.order.findFirst({
          where: {
            paymentReference: paymentIntent.id,
            id: { not: order.id },
          },
          select: { id: true, orderNumber: true },
        })
      : null;

  if (otherSucceededTx || hasConflictingPiReference || conflictingOwnerOrder) {
    const isPostCompletionDup =
      order.status === OrderStatus.COMPLETED || Boolean(otherSucceededTx);
    const conflictCode = isPostCompletionDup
      ? 'DUPLICATE_PAYMENT_INTENT'
      : 'CONFLICTING_PAYMENT_REFERENCE';
    console.warn('[StripeWebhook][PaymentReferenceConflict]', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      orderStatus: order.status,
      existingPaymentReference: order.paymentReference,
      incomingPaymentIntentId: paymentIntent.id,
      conflictingOwnerOrderId: conflictingOwnerOrder?.id ?? null,
      conflictCode,
    });
    const conflictMessage = conflictingOwnerOrder
      ? `PaymentIntent ${paymentIntent.id} is already assigned to another order (${conflictingOwnerOrder.orderNumber}) and cannot fulfill order ${order.orderNumber}.`
      : isPostCompletionDup
        ? `Order ${order.orderNumber} already has a distinct succeeded PaymentIntent (${otherSucceededTx?.providerTransactionId || order.paymentReference}).`
        : `Order ${order.orderNumber} (status=${order.status}) already has an assigned PaymentIntent (${order.paymentReference}); conflicting PaymentIntent (${paymentIntent.id}) rejected.`;
    const dupRefund = await enqueueOrderRefund(tx, {
      orderId: order.id,
      stripePaymentIntentId: paymentIntent.id,
      stripeChargeId: latestChargeId ?? null,
      amountInCents:
        typeof paymentIntent.amount === 'number' ? paymentIntent.amount : order.totalInCents,
      currency: (paymentIntent.currency || order.currency).toUpperCase(),
      reason: conflictCode,
      initialStatus: 'MANUAL_REVIEW_REQUIRED',
      errorCategory: 'ANOMALY',
      errorCode: conflictCode,
      errorMessage: conflictMessage,
      metadata: {
        orderStatus: order.status,
        existingPaymentReference: order.paymentReference,
        otherSucceededTxId: otherSucceededTx?.providerTransactionId ?? null,
        conflictingOwnerOrderId: conflictingOwnerOrder?.id ?? null,
      },
      buyerNotification: {
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        orderNumber: order.orderNumber,
        eventTitle: order.event?.title || 'Outside.vip Event',
      },
    });
    return {
      fulfilled: false,
      enqueuedEmail: dupRefund.enqueuedEmail,
      enqueuedRefund: false,
    };
  }

  if (order.status === OrderStatus.COMPLETED) {
    return { fulfilled: false, enqueuedEmail: false, enqueuedRefund: false };
  }

  if (order.status === OrderStatus.REFUNDED) {
    const refundedAnomaly = await enqueueOrderRefund(tx, {
      orderId: order.id,
      stripePaymentIntentId: paymentIntent.id,
      stripeChargeId: latestChargeId ?? null,
      amountInCents:
        typeof paymentIntent.amount === 'number' ? paymentIntent.amount : order.totalInCents,
      currency: (paymentIntent.currency || order.currency).toUpperCase(),
      reason: 'PAYMENT_ON_REFUNDED_ORDER',
      initialStatus: 'MANUAL_REVIEW_REQUIRED',
      errorCategory: 'ANOMALY',
      errorCode: 'ORDER_ALREADY_REFUNDED',
      errorMessage: `Received payment_intent.succeeded (${paymentIntent.id}) for already REFUNDED order ${order.orderNumber}.`,
      buyerNotification: {
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        orderNumber: order.orderNumber,
        eventTitle: order.event?.title || 'Outside.vip Event',
      },
    });
    return {
      fulfilled: false,
      enqueuedEmail: refundedAnomaly.enqueuedEmail,
      enqueuedRefund: false,
    };
  }

  // Validate amount and currency strictly before any fulfillment or refund amount decision
  const receivedAmount = paymentIntent.amount;
  const amountInvalid =
    receivedAmount === null ||
    receivedAmount === undefined ||
    !Number.isInteger(receivedAmount) ||
    receivedAmount <= 0 ||
    order.totalInCents <= 0 ||
    receivedAmount !== order.totalInCents;

  if (amountInvalid) {
    const msg = `Amount mismatch for order ${order.orderNumber}: expected ${order.totalInCents}, received ${receivedAmount}`;
    if (options?.throwOnAmountOrCurrencyMismatch !== false) {
      throw new PaymentValidationError(msg, 'AMOUNT_MISMATCH');
    }
    const anomaly = await enqueueOrderRefund(tx, {
      orderId: order.id,
      stripePaymentIntentId: paymentIntent.id,
      stripeChargeId: latestChargeId ?? null,
      amountInCents: typeof receivedAmount === 'number' && receivedAmount > 0 ? receivedAmount : order.totalInCents,
      currency: (paymentIntent.currency || order.currency).toUpperCase(),
      reason: 'PAYMENT_AMOUNT_OR_CURRENCY_MISMATCH',
      initialStatus: 'MANUAL_REVIEW_REQUIRED',
      errorCategory: 'ANOMALY',
      errorCode: 'AMOUNT_MISMATCH',
      errorMessage: msg,
      metadata: {
        expectedAmountInCents: order.totalInCents,
        receivedAmountInCents: receivedAmount ?? null,
      },
    });
    return {
      fulfilled: false,
      enqueuedEmail: anomaly.enqueuedEmail,
      enqueuedRefund: false,
    };
  }

  if (
    paymentIntent.currency &&
    paymentIntent.currency.toUpperCase() !== order.currency.toUpperCase()
  ) {
    const msg = `Currency mismatch for order ${order.orderNumber}: expected ${order.currency}, received ${paymentIntent.currency}`;
    if (options?.throwOnAmountOrCurrencyMismatch !== false) {
      throw new PaymentValidationError(msg, 'CURRENCY_MISMATCH');
    }
    const anomaly = await enqueueOrderRefund(tx, {
      orderId: order.id,
      stripePaymentIntentId: paymentIntent.id,
      stripeChargeId: latestChargeId ?? null,
      amountInCents: order.totalInCents,
      currency: paymentIntent.currency.toUpperCase(),
      reason: 'PAYMENT_AMOUNT_OR_CURRENCY_MISMATCH',
      initialStatus: 'MANUAL_REVIEW_REQUIRED',
      errorCategory: 'ANOMALY',
      errorCode: 'CURRENCY_MISMATCH',
      errorMessage: msg,
      metadata: {
        expectedCurrency: order.currency,
        receivedCurrency: paymentIntent.currency,
      },
    });
    return {
      fulfilled: false,
      enqueuedEmail: anomaly.enqueuedEmail,
      enqueuedRefund: false,
    };
  }

  // Detect inconsistent non-completed order with already-issued tickets or missing items
  if (order.tickets.length > 0 || order.items.length === 0) {
    await ensureSucceededPaymentTransaction(
      tx,
      order.id,
      order.currency,
      order.totalInCents,
      paymentIntent
    );
    const anomaly = await enqueueOrderRefund(tx, {
      orderId: order.id,
      stripePaymentIntentId: paymentIntent.id,
      stripeChargeId: latestChargeId ?? null,
      amountInCents: order.totalInCents,
      currency: order.currency,
      reason: 'INCONSISTENT_ORDER_STATE',
      initialStatus: 'MANUAL_REVIEW_REQUIRED',
      errorCategory: 'ANOMALY',
      errorCode: order.tickets.length > 0 ? 'NON_COMPLETED_ORDER_HAS_TICKETS' : 'ORDER_HAS_NO_ITEMS',
      errorMessage: `Order ${order.orderNumber} (status=${order.status}) has ${order.tickets.length} tickets and ${order.items.length} items.`,
      buyerNotification: {
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        orderNumber: order.orderNumber,
        eventTitle: order.event?.title || 'Outside.vip Event',
      },
    });
    return {
      fulfilled: false,
      enqueuedEmail: anomaly.enqueuedEmail,
      enqueuedRefund: false,
    };
  }

  // Canonical lock step 2: TicketReservation
  const lockedReservations = await tx.$queryRaw<
    Array<{ id: string; ticketTierId: string; quantity: number; status: ReservationStatus }>
  >`
    SELECT id, "ticketTierId", quantity, status
    FROM "TicketReservation"
    WHERE "orderId" = ${order.id}
    ORDER BY id ASC
    FOR UPDATE
  `;

  // Canonical lock step 3: TicketWaitlistOffer (before TicketTier to preserve Offer -> Tier ordering)
  const linkedOffers = await tx.$queryRaw<
    Array<{ id: string; entryId: string; status: WaitlistOfferStatus }>
  >`
    SELECT id, "entryId", status
    FROM "TicketWaitlistOffer"
    WHERE "orderId" = ${order.id}
    ORDER BY id ASC
    FOR UPDATE
  `;

  const tierQuantityMap = new Map<string, number>();
  for (const item of order.items) {
    tierQuantityMap.set(
      item.ticketTierId,
      (tierQuantityMap.get(item.ticketTierId) || 0) + item.quantity
    );
  }
  const sortedTierIds = Array.from(tierQuantityMap.keys()).sort();

  // Canonical lock step 5: TicketTier (sorted id ASC)
  const lockedTiers =
    sortedTierIds.length > 0
      ? await tx.$queryRaw<
          Array<{
            id: string;
            totalCapacity: number;
            soldQuantity: number;
            reservedQuantity: number;
            status: TicketTierStatus;
            isHidden: boolean;
            salesDisabled: boolean;
            isManuallySoldOut: boolean;
            salesStartAt: Date | null;
            salesEndAt: Date | null;
          }>
        >`
          SELECT
            id,
            "totalCapacity",
            "soldQuantity",
            "reservedQuantity",
            status,
            "isHidden",
            "salesDisabled",
            "isManuallySoldOut",
            "salesStartAt",
            "salesEndAt"
          FROM "TicketTier"
          WHERE id = ANY(${sortedTierIds})
          ORDER BY id ASC
          FOR UPDATE
        `
      : [];
  const lockedTierMap = new Map(lockedTiers.map((t) => [t.id, t]));

  const now = new Date();

  // Check active reservations covering the order
  const activeReservedByTier = new Map<string, number>();
  for (const res of lockedReservations) {
    if (res.status === ReservationStatus.ACTIVE) {
      activeReservedByTier.set(
        res.ticketTierId,
        (activeReservedByTier.get(res.ticketTierId) || 0) + res.quantity
      );
    }
  }
  const hasActiveReservations = lockedReservations.some(
    (r) => r.status === ReservationStatus.ACTIVE
  );
  const allItemsCoveredByActiveReservations =
    hasActiveReservations &&
    sortedTierIds.every(
      (tierId) => (activeReservedByTier.get(tierId) || 0) >= (tierQuantityMap.get(tierId) || 0)
    );

  // Rule 2D: Cancelled order, cancelled/ended event, or explicitly closed tier/sales window cannot fulfill
  const isEventCancelledOrEnded =
    !order.event ||
    order.event.status === EventStatus.CANCELLED ||
    order.event.endAt < now;

  let refundReason: string | null = null;
  let refundDiagnostic: string | null = null;

  if (order.status === OrderStatus.CANCELLED) {
    refundReason = 'ORDER_CANCELLED_LATE_PAYMENT';
    refundDiagnostic = `Order ${order.orderNumber} was CANCELLED before PaymentIntent ${paymentIntent.id} succeeded.`;
  } else if (isEventCancelledOrEnded) {
    refundReason = 'EVENT_OR_SALES_CLOSED';
    refundDiagnostic = `Event for order ${order.orderNumber} is cancelled or has already ended.`;
  } else if (order.status === OrderStatus.PENDING && allItemsCoveredByActiveReservations) {
    // Rule 2A: PENDING order with intact ACTIVE reservations fulfills normally unless tier sales were closed
    for (const tierId of sortedTierIds) {
      const tier = lockedTierMap.get(tierId);
      if (!tier) {
        refundReason = 'LATE_PAYMENT_CAPACITY_REALLOCATED';
        refundDiagnostic = `Ticket tier ${tierId} no longer exists.`;
        break;
      }
      if (
        isTicketTierSalesDisabled(tier) ||
        (tier.salesEndAt && tier.salesEndAt < now)
      ) {
        refundReason = 'EVENT_OR_SALES_CLOSED';
        refundDiagnostic = `Ticket sales window for tier ${tierId} has closed.`;
        break;
      }
    }
  } else if (
    order.status === OrderStatus.PENDING &&
    lockedReservations.length === 0 &&
    order.expiresAt > now
  ) {
    // Legacy non-reserved PENDING order created within hold window: preserve compatibility while enforcing tier existence & capacity
    for (const tierId of sortedTierIds) {
      const neededQty = tierQuantityMap.get(tierId) || 0;
      const tier = lockedTierMap.get(tierId);
      if (!tier) {
        refundReason = 'LATE_PAYMENT_CAPACITY_REALLOCATED';
        refundDiagnostic = `Ticket tier ${tierId} no longer exists.`;
        break;
      }
      if (isTicketTierSalesDisabled(tier) || (tier.salesEndAt && tier.salesEndAt < now)) {
        refundReason = 'EVENT_OR_SALES_CLOSED';
        refundDiagnostic = `Ticket sales window for tier ${tierId} has closed.`;
        break;
      }
      const available = tier.totalCapacity - tier.soldQuantity - tier.reservedQuantity;
      if (available < neededQty) {
        refundReason = 'LATE_PAYMENT_CAPACITY_REALLOCATED';
        refundDiagnostic = `Insufficient capacity for tier ${tierId}: needed ${neededQty}, available ${available}.`;
        break;
      }
    }
  } else {
    // Rule 2B, 2C, 2D, 2E: EXPIRED order (or PENDING whose reservations were released / expired without active hold)
    if (
      order.event.status !== EventStatus.PUBLISHED ||
      order.event.endAt < now ||
      order.event.isManuallySoldOut
    ) {
      refundReason = 'EVENT_OR_SALES_CLOSED';
      refundDiagnostic = order.event.isManuallySoldOut
        ? `Event for expired order ${order.orderNumber} is currently marked sold out.`
        : `Event status is ${order.event.status} (must be PUBLISHED and ongoing/upcoming) for expired order ${order.orderNumber}.`;
    } else {
      for (const tierId of sortedTierIds) {
        const neededQty = tierQuantityMap.get(tierId) || 0;
        const tier = lockedTierMap.get(tierId);
        if (!tier) {
          refundReason = 'LATE_PAYMENT_CAPACITY_REALLOCATED';
          refundDiagnostic = `Ticket tier ${tierId} no longer exists.`;
          break;
        }
        if (
          isTicketTierHidden(tier) ||
          isTicketTierSalesDisabled(tier) ||
          tier.isManuallySoldOut ||
          tier.status !== TicketTierStatus.ACTIVE ||
          (tier.salesStartAt && tier.salesStartAt > now) ||
          (tier.salesEndAt && tier.salesEndAt < now)
        ) {
          refundReason = 'EVENT_OR_SALES_CLOSED';
          refundDiagnostic = tier.isManuallySoldOut
            ? `Ticket tier ${tierId} for expired order ${order.orderNumber} is currently marked sold out.`
            : `Ticket tier ${tierId} is not active/open for online sales.`;
          break;
        }
        // Account for any partial ACTIVE reservation still held by this order vs unallocated capacity
        const ownActiveQty = activeReservedByTier.get(tierId) || 0;
        const unallocated = tier.totalCapacity - tier.soldQuantity - tier.reservedQuantity;
        const totalAvailableForOrder = unallocated + ownActiveQty;
        if (totalAvailableForOrder < neededQty) {
          refundReason = 'LATE_PAYMENT_CAPACITY_REALLOCATED';
          refundDiagnostic = `Capacity reallocated for tier ${tierId}: requested ${neededQty}, genuinely unallocated ${Math.max(0, totalAvailableForOrder)}.`;
          break;
        }
      }
    }
  }

  // Automatic Refund Path (Rule 2C / 2D / 2E fallback when cannot safely fulfill)
  if (refundReason) {
    // If an un-swept PENDING order still had ACTIVE reservations before rejection, release them cleanly
    if (hasActiveReservations) {
      const releaseIds: string[] = [];
      for (const res of lockedReservations) {
        if (res.status !== ReservationStatus.ACTIVE) continue;
        releaseIds.push(res.id);
        const tier = lockedTierMap.get(res.ticketTierId);
        if (tier) {
          const nextReserved = Math.max(0, tier.reservedQuantity - res.quantity);
          tier.reservedQuantity = nextReserved;
          await tx.ticketTier.update({
            where: { id: res.ticketTierId },
            data: { reservedQuantity: nextReserved },
          });
        }
      }
      if (releaseIds.length > 0) {
        await tx.ticketReservation.updateMany({
          where: { id: { in: releaseIds }, status: ReservationStatus.ACTIVE },
          data: { status: ReservationStatus.RELEASED },
        });
      }
    }

    // Never leave an unfulfilled late-paid order as PENDING (prevents order-lookup reconciliation retries)
    if (order.status === OrderStatus.PENDING) {
      await tx.order.update({
        where: { id: order.id },
        data: { status: OrderStatus.EXPIRED },
      });
    }

    await ensureSucceededPaymentTransaction(
      tx,
      order.id,
      order.currency,
      order.totalInCents,
      paymentIntent
    );

    const refundEnqueue = await enqueueOrderRefund(tx, {
      orderId: order.id,
      stripePaymentIntentId: paymentIntent.id,
      stripeChargeId: latestChargeId ?? null,
      amountInCents: order.totalInCents,
      currency: order.currency,
      reason: refundReason,
      initialStatus: 'PENDING',
      metadata: {
        orderNumber: order.orderNumber,
        originalOrderStatus: order.status,
        diagnostic: refundDiagnostic,
      },
    });

    return {
      fulfilled: false,
      enqueuedEmail: refundEnqueue.enqueuedEmail,
      enqueuedRefund: refundEnqueue.created || refundEnqueue.orderRefund.status === 'PENDING',
    };
  }

  // Normal Fulfillment Path (Rule 2A or Rule 2B with genuinely unallocated capacity)
  const ensuredOrderAccessToken = order.orderAccessToken || `oat_${nanoid(32)}`;
  const settlementChargeId = latestChargeId || order.stripeSettledChargeId || undefined;

  const orderUpdateResult = await tx.order.updateMany({
    where: {
      id: order.id,
      status: {
        notIn: [OrderStatus.COMPLETED, OrderStatus.REFUNDED, OrderStatus.CANCELLED],
      },
      OR: [
        { paymentReference: null },
        { paymentReference: paymentIntent.id },
      ],
    },
    data: {
      status: OrderStatus.COMPLETED,
      paymentReference: paymentIntent.id,
      ...(order.orderAccessToken ? {} : { orderAccessToken: ensuredOrderAccessToken }),
      ...(settlementChargeId && !order.stripeSettledChargeId
        ? { stripeSettledChargeId: settlementChargeId }
        : {}),
    },
  });
  if (orderUpdateResult.count !== 1) {
    throw new PaymentValidationError(
      `Atomic order fulfillment guard rejected conflicting update for order ${order.orderNumber}.`,
      'CONFLICTING_PAYMENT_REFERENCE'
    );
  }

  if (hasActiveReservations) {
    await tx.ticketReservation.updateMany({
      where: { orderId: order.id, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.CONFIRMED },
    });
  }

  for (const tierId of sortedTierIds) {
    const qty = tierQuantityMap.get(tierId) || 0;
    const lockedTier = lockedTierMap.get(tierId);
    if (!lockedTier || qty <= 0) continue;

    // Only decrement reservedQuantity by the portion actively reserved by this order
    const releaseReservedQty = Math.min(qty, activeReservedByTier.get(tierId) || 0);
    let nextReservedUpdate: { reservedQuantity?: number } = {};
    if (releaseReservedQty > 0) {
      if (lockedTier.reservedQuantity < releaseReservedQty) {
        console.warn('[InventoryUnderflow]', {
          context: 'handlePaymentIntentSucceeded',
          ticketTierId: tierId,
          expectedReleaseQty: releaseReservedQty,
          observedReservedQty: lockedTier.reservedQuantity,
          clampedReservedQty: 0,
        });
      }
      nextReservedUpdate = {
        reservedQuantity: Math.max(0, lockedTier.reservedQuantity - releaseReservedQty),
      };
    }

    await tx.ticketTier.update({
      where: { id: tierId },
      data: {
        ...nextReservedUpdate,
        soldQuantity: { increment: qty },
      },
    });
  }

  const coreFulfillment = await fulfillOrderCompletionInTx(tx, {
    order,
    existingTicketCount: order.tickets.length,
    linkedOffers,
    now,
    paymentIntentMetadata: paymentIntent.metadata,
  });

  await ensureSucceededPaymentTransaction(
    tx,
    order.id,
    order.currency,
    order.totalInCents,
    paymentIntent
  );

  // If charge.updated(available) arrived out-of-order BEFORE payment_intent.succeeded,
  // settle immediately via autoSettle (unless an open dispute already exists on the order)
  const expandedLatestCharge =
    typeof paymentIntent.latest_charge === 'object' && paymentIntent.latest_charge !== null
      ? (paymentIntent.latest_charge as Stripe.Charge)
      : null;
  const shouldAutoSettleFromPriorCharge =
    Boolean(order.stripeFundsAvailableAt) &&
    !(await hasOpenDisputeForOrder(tx, order.id, expandedLatestCharge));

  await recordTicketSalePending(tx, {
    orderId: order.id,
    paymentIntentId: paymentIntent.id,
    stripeChargeId: settlementChargeId,
    autoSettle: shouldAutoSettleFromPriorCharge,
    paymentIntentMetadata: paymentIntent.metadata,
  });

  // If charge.updated arrived out-of-order BEFORE payment_intent.succeeded and buffered the actual Stripe fee,
  // record the reconciled Stripe fee entry once now that the sale is fulfilled.
  if (
    typeof order.stripeActualFeeInCents === 'number' &&
    !order.stripeActualFeeRecordedAt &&
    settlementChargeId
  ) {
    await recordActualStripeFee(tx, {
      stripeChargeId: settlementChargeId,
      actualFeeInCents: order.stripeActualFeeInCents,
      currency: order.stripeActualFeeCurrency || order.currency,
      orderId: order.id,
    });
    await tx.order.update({
      where: { id: order.id },
      data: {
        stripeActualFeeRecordedAt: new Date(),
        stripeActualFeeInCents: null,
      },
    });
  }

  return { fulfilled: true, enqueuedEmail: coreFulfillment.enqueuedEmail, enqueuedRefund: false };
}

export async function handlePaymentIntentFailed(
  tx: Prisma.TransactionClient,
  paymentIntent: Stripe.PaymentIntent
): Promise<void> {
  const orderId = paymentIntent.metadata?.orderId as string | undefined;
  const order = await lockOrderByIdentifier(tx, orderId, paymentIntent.id);

  if (!order || order.status === OrderStatus.COMPLETED) {
    return;
  }

  if (order.paymentReference && paymentIntent.id && order.paymentReference !== paymentIntent.id) {
    console.warn('[StripeWebhook][PaymentReferenceConflict]', {
      handler: 'handlePaymentIntentFailed',
      orderId: order.id,
      orderNumber: order.orderNumber,
      existingPaymentReference: order.paymentReference,
      incomingPaymentIntentId: paymentIntent.id,
    });
    return;
  }

  // Record failed transaction for auditing while allowing the attendee to retry
  const failureReason = paymentIntent.last_payment_error?.message || 'Payment attempt failed';
  await tx.paymentTransaction.create({
    data: {
      orderId: order.id,
      provider: PaymentProvider.STRIPE,
      providerTransactionId: paymentIntent.id,
      status: PaymentStatus.FAILED,
      amountInCents: paymentIntent.amount || order.totalInCents,
      currency: order.currency,
      rawResponse: {
        ...(paymentIntent as any),
        failureReason,
      },
    },
  });
}

export async function handlePaymentIntentProcessing(
  tx: Prisma.TransactionClient,
  paymentIntent: Stripe.PaymentIntent
): Promise<void> {
  const metaOrderId = paymentIntent.metadata?.orderId as string | undefined;
  const order = await lockOrderByIdentifier(tx, metaOrderId, paymentIntent.id);

  if (!order) {
    console.warn(`[StripeWebhook] Order for processing PaymentIntent ${paymentIntent.id} not found.`);
    return;
  }

  console.info('[StripeWebhook] PaymentIntent processing', {
    orderId: order.id,
    orderNumber: order.orderNumber,
    paymentIntentId: paymentIntent.id,
    orderStatus: order.status,
  });

  if (order.status !== OrderStatus.PENDING) {
    return;
  }

  if (order.paymentReference && paymentIntent.id && order.paymentReference !== paymentIntent.id) {
    console.warn('[StripeWebhook][PaymentReferenceConflict]', {
      handler: 'handlePaymentIntentProcessing',
      orderId: order.id,
      orderNumber: order.orderNumber,
      existingPaymentReference: order.paymentReference,
      incomingPaymentIntentId: paymentIntent.id,
    });
    return;
  }

  const existingInitiatedTx = await tx.paymentTransaction.findFirst({
    where: {
      orderId: order.id,
      provider: PaymentProvider.STRIPE,
      providerTransactionId: paymentIntent.id,
      status: PaymentStatus.INITIATED,
    },
  });

  if (!existingInitiatedTx) {
    await tx.paymentTransaction.create({
      data: {
        orderId: order.id,
        provider: PaymentProvider.STRIPE,
        providerTransactionId: paymentIntent.id,
        status: PaymentStatus.INITIATED,
        amountInCents: paymentIntent.amount || order.totalInCents,
        currency: order.currency,
        rawResponse: {
          ...(paymentIntent as any),
          processingState: 'processing',
        },
      },
    });
  }
}

export async function handlePaymentIntentCanceled(
  tx: Prisma.TransactionClient,
  paymentIntent: Stripe.PaymentIntent
): Promise<{ cancelled: boolean; releasedTierIds: string[] }> {
  const metaOrderId = paymentIntent.metadata?.orderId as string | undefined;
  const order = await lockOrderByIdentifier(tx, metaOrderId, paymentIntent.id);

  if (!order) {
    console.warn(`[StripeWebhook] Order for canceled PaymentIntent ${paymentIntent.id} not found.`);
    return { cancelled: false, releasedTierIds: [] };
  }

  // Only cancel PENDING orders matching this PaymentIntent; preserve COMPLETED, REFUNDED, CANCELLED,
  // and EXPIRED orders (so P2-04 late-payment handling and terminal states stay intact).
  if (order.status !== OrderStatus.PENDING) {
    return { cancelled: false, releasedTierIds: [] };
  }

  if (order.paymentReference && paymentIntent.id && order.paymentReference !== paymentIntent.id) {
    return { cancelled: false, releasedTierIds: [] };
  }

  // Canonical lock step 2: TicketReservation
  const activeReservations = await tx.$queryRaw<
    Array<{ id: string; ticketTierId: string; quantity: number }>
  >`
    SELECT id, "ticketTierId", quantity
    FROM "TicketReservation"
    WHERE "orderId" = ${order.id}
      AND status = 'ACTIVE'::"ReservationStatus"
    ORDER BY id ASC
    FOR UPDATE
  `;

  // Canonical lock step 3: TicketWaitlistOffer
  const linkedOffers = await tx.$queryRaw<
    Array<{ id: string; entryId: string; status: WaitlistOfferStatus }>
  >`
    SELECT id, "entryId", status
    FROM "TicketWaitlistOffer"
    WHERE "orderId" = ${order.id}
    ORDER BY id ASC
    FOR UPDATE
  `;

  const tierQuantityMap = new Map<string, number>();
  for (const res of activeReservations) {
    tierQuantityMap.set(
      res.ticketTierId,
      (tierQuantityMap.get(res.ticketTierId) || 0) + res.quantity
    );
  }
  const sortedTierIds = Array.from(tierQuantityMap.keys()).sort();

  // Canonical lock step 4: TicketTier (sorted id ASC)
  if (sortedTierIds.length > 0) {
    const lockedTiers = await tx.$queryRaw<
      Array<{ id: string; reservedQuantity: number }>
    >`
      SELECT id, "reservedQuantity"
      FROM "TicketTier"
      WHERE id = ANY(${sortedTierIds})
      ORDER BY id ASC
      FOR UPDATE
    `;
    const lockedTierMap = new Map(lockedTiers.map((t) => [t.id, t]));

    for (const tierId of sortedTierIds) {
      const releaseQty = tierQuantityMap.get(tierId) || 0;
      const lockedTier = lockedTierMap.get(tierId);
      if (!lockedTier || releaseQty <= 0) continue;

      if (lockedTier.reservedQuantity < releaseQty) {
        console.warn('[InventoryUnderflow]', {
          context: 'handlePaymentIntentCanceled',
          ticketTierId: tierId,
          expectedReleaseQty: releaseQty,
          observedReservedQty: lockedTier.reservedQuantity,
          clampedReservedQty: 0,
        });
      }

      await tx.ticketTier.update({
        where: { id: tierId },
        data: {
          reservedQuantity: Math.max(0, lockedTier.reservedQuantity - releaseQty),
        },
      });
    }
  }

  if (activeReservations.length > 0) {
    await tx.ticketReservation.updateMany({
      where: {
        id: { in: activeReservations.map((r) => r.id) },
        status: ReservationStatus.ACTIVE,
      },
      data: { status: ReservationStatus.RELEASED },
    });
  }

  const pendingOfferIds = linkedOffers
    .filter((offer) => offer.status === WaitlistOfferStatus.PENDING)
    .map((offer) => offer.id);
  const pendingEntryIds = Array.from(
    new Set(
      linkedOffers
        .filter((offer) => offer.status === WaitlistOfferStatus.PENDING)
        .map((offer) => offer.entryId)
    )
  );

  if (pendingOfferIds.length > 0) {
    await tx.ticketWaitlistOffer.updateMany({
      where: {
        id: { in: pendingOfferIds },
        status: WaitlistOfferStatus.PENDING,
      },
      data: { status: WaitlistOfferStatus.EXPIRED },
    });
    await tx.ticketWaitlistEntry.updateMany({
      where: {
        id: { in: pendingEntryIds },
        status: WaitlistEntryStatus.OFFERED,
      },
      data: { status: WaitlistEntryStatus.EXPIRED },
    });
  }

  await tx.order.updateMany({
    where: {
      id: order.id,
      status: OrderStatus.PENDING,
    },
    data: { status: OrderStatus.CANCELLED },
  });

  const existingCanceledTx = await tx.paymentTransaction.findFirst({
    where: {
      orderId: order.id,
      provider: PaymentProvider.STRIPE,
      providerTransactionId: paymentIntent.id,
      status: PaymentStatus.FAILED,
    },
  });

  if (!existingCanceledTx) {
    const cancellationReason =
      paymentIntent.cancellation_reason || 'PaymentIntent canceled';
    await tx.paymentTransaction.create({
      data: {
        orderId: order.id,
        provider: PaymentProvider.STRIPE,
        providerTransactionId: paymentIntent.id,
        status: PaymentStatus.FAILED,
        amountInCents: paymentIntent.amount || order.totalInCents,
        currency: order.currency,
        rawResponse: {
          ...(paymentIntent as any),
          failureReason: cancellationReason,
        },
      },
    });
  }

  return { cancelled: true, releasedTierIds: sortedTierIds };
}

async function handleCheckoutSessionExpired(
  tx: Prisma.TransactionClient,
  session: Stripe.Checkout.Session
): Promise<{ cancelled: boolean; releasedTierIds: string[] }> {
  const piId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : (session.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;
  const metaOrderId = session.metadata?.orderId;

  const syntheticPi = {
    id: piId || `cs_expired_${session.id}`,
    amount: session.amount_total ?? 0,
    currency: session.currency || 'usd',
    cancellation_reason: 'checkout_session_expired',
    metadata: metaOrderId ? { orderId: metaOrderId } : {},
  } as unknown as Stripe.PaymentIntent;

  return handlePaymentIntentCanceled(tx, syntheticPi);
}

async function lockOrderByIdentifier(
  tx: Prisma.TransactionClient,
  orderId?: string | null,
  paymentIntentId?: string | null
) {
  let lockedOrderId: string | undefined;
  if (orderId) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE
    `;
    lockedOrderId = locked[0]?.id;
  }

  if (!lockedOrderId && paymentIntentId) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order" WHERE "paymentReference" = ${paymentIntentId} ORDER BY "createdAt" ASC LIMIT 1 FOR UPDATE
    `;
    lockedOrderId = locked[0]?.id;
  }

  if (!lockedOrderId) {
    return null;
  }

  return tx.order.findUnique({
    where: { id: lockedOrderId },
    include: {
      event: { select: { title: true } },
    },
  });
}

async function handleChargeUpdated(
  tx: Prisma.TransactionClient,
  charge: Stripe.Charge,
  resolution?:
    | Stripe.BalanceTransaction
    | null
    | {
        balanceTx?: Stripe.BalanceTransaction | null;
        permanentRetrievalFailure?: SettlementErrorClassification | null;
      }
): Promise<void> {
  const paymentIntentId = typeof charge.payment_intent === 'string'
    ? charge.payment_intent
    : (charge.payment_intent as Stripe.PaymentIntent)?.id;

  const preloadedBalanceTx =
    resolution && 'balanceTx' in resolution
      ? (resolution.balanceTx ?? null)
      : ((resolution as Stripe.BalanceTransaction | null | undefined) ?? null);
  const permanentRetrievalFailure =
    resolution && 'permanentRetrievalFailure' in resolution
      ? (resolution.permanentRetrievalFailure ?? null)
      : null;

  // Balance transaction was retrieved strictly outside this DB transaction / Order lock
  const balanceTx: Stripe.BalanceTransaction | null =
    preloadedBalanceTx ??
    (typeof charge.balance_transaction === 'object' && charge.balance_transaction !== null
      ? (charge.balance_transaction as Stripe.BalanceTransaction)
      : null);

  const rawBalanceTxId =
    balanceTx?.id ||
    (typeof charge.balance_transaction === 'string' ? charge.balance_transaction : null);
  const availableOnDate =
    balanceTx && typeof balanceTx.available_on === 'number'
      ? new Date(balanceTx.available_on * 1000)
      : null;

  const orderId = charge.metadata?.orderId as string | undefined;
  const order = await lockOrderByIdentifier(tx, orderId, paymentIntentId);

  if (!order) {
    return;
  }

  // Scope OrderRefund check by PaymentIntent when available so a duplicate PI's OrderRefund
  // does not block legitimate settlement for the original PI on the same Order.
  const hasLatePaymentRefundForPi = paymentIntentId
    ? Boolean(
        await tx.orderRefund.findUnique({
          where: { idempotencyKey: buildLatePaymentRefundIdempotencyKey(paymentIntentId) },
          select: { id: true },
        })
      )
    : Boolean(
        await tx.orderRefund.findFirst({
          where: {
            orderId: order.id,
            refundKind: OrderRefundKind.LATE_PAYMENT,
          },
          select: { id: true },
        })
      );

  const isDifferentPiFromOrder = Boolean(
    paymentIntentId &&
      order.paymentReference &&
      order.paymentReference !== paymentIntentId
  );

  const existingSaleLedger = await tx.financialLedgerEntry.findFirst({
    where: {
      orderId: order.id,
      type: { in: [LedgerEntryType.TICKET_SALE_PENDING, LedgerEntryType.TICKET_SALE_CLEARED] },
    },
    select: { id: true },
  });

  const existingClearedLedger = await tx.financialLedgerEntry.findFirst({
    where: {
      orderId: order.id,
      type: LedgerEntryType.TICKET_SALE_CLEARED,
    },
    select: { id: true },
  });

  if (permanentRetrievalFailure) {
    if (
      !hasLatePaymentRefundForPi &&
      !isDifferentPiFromOrder &&
      !existingClearedLedger &&
      order.stripeSettlementStatus !== StripeSettlementStatus.SETTLED
    ) {
      const safeMsg = sanitizeSettlementDiagnosticMessage(permanentRetrievalFailure.message);
      await tx.order.update({
        where: { id: order.id },
        data: {
          stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT,
          stripeSettlementFailedAt: order.stripeSettlementFailedAt ?? new Date(),
          stripeSettlementLockedBy: null,
          stripeSettlementLockedUntil: null,
          stripeSettlementNextAttemptAt: null,
          stripeSettlementLastAttemptAt: new Date(),
          stripeSettlementLastErrorCategory: 'PERMANENT',
          stripeSettlementLastErrorCode: permanentRetrievalFailure.code,
          stripeSettlementLastErrorMessage: safeMsg,
          ...(order.stripeSettledChargeId ? {} : { stripeSettledChargeId: charge.id }),
          ...(rawBalanceTxId && !order.stripeBalanceTransactionId
            ? { stripeBalanceTransactionId: rawBalanceTxId }
            : {}),
        },
      });

      emitSettlementCriticalAlert({
        orderId: order.id,
        orderNumber: order.orderNumber,
        stripeChargeId: charge.id,
        stripeBalanceTransactionId: rawBalanceTxId,
        code: permanentRetrievalFailure.code,
        message: safeMsg,
      });
    }
    return;
  }

  // Financially correct settlement detection:
  // Only transition organizer earnings from PENDING to AVAILABLE if the underlying
  // Stripe BalanceTransaction has actually become available in the platform Stripe balance
  // (status === 'available').
  const isFundsAvailable = Boolean(
    balanceTx &&
      balanceTx.status === 'available' &&
      (typeof balanceTx.available_on !== 'number' || balanceTx.available_on * 1000 <= Date.now())
  );

  const isCompletedSale =
    !hasLatePaymentRefundForPi &&
    !isDifferentPiFromOrder &&
    (order.status === OrderStatus.COMPLETED || Boolean(existingSaleLedger));

  const hasFeeNumber = Boolean(balanceTx && typeof balanceTx.fee === 'number');
  if (isCompletedSale && hasFeeNumber && !order.stripeActualFeeRecordedAt) {
    await recordActualStripeFee(tx, {
      stripeChargeId: charge.id,
      actualFeeInCents: balanceTx!.fee,
      currency: balanceTx!.currency || charge.currency || order.currency,
      orderId: order.id,
    });
    await tx.order.update({
      where: { id: order.id },
      data: {
        stripeActualFeeRecordedAt: new Date(),
        stripeActualFeeInCents: null,
      },
    });
  }

  if (isCompletedSale) {
    if (charge.status === 'succeeded' && isFundsAvailable) {
      if (order.status === OrderStatus.COMPLETED) {
        await reconcileChargeRefundBeforeSettlement(tx, {
          orderId: order.id,
          paymentReference: order.paymentReference,
          charge,
        });
      }

      if (await hasOpenDisputeForOrder(tx, order.id, charge)) {
        await tx.order.update({
          where: { id: order.id },
          data: {
            stripeSettlementStatus: StripeSettlementStatus.PENDING,
            stripeFundsAvailableAt: order.stripeFundsAvailableAt ?? new Date(),
            ...(order.stripeSettledChargeId ? {} : { stripeSettledChargeId: charge.id }),
            ...(rawBalanceTxId && !order.stripeBalanceTransactionId
              ? { stripeBalanceTransactionId: rawBalanceTxId }
              : {}),
            ...(availableOnDate && !order.stripeAvailableOn
              ? { stripeAvailableOn: availableOnDate }
              : {}),
            stripeSettlementNextAttemptAt: new Date(Date.now() + 3_600_000),
          },
        });
      } else {
        await settleOrderEarnings(tx, {
          orderId: order.id,
          stripeChargeId: charge.id,
          stripeBalanceTransactionId: balanceTx?.id,
          availableOn: availableOnDate,
        });
      }
    } else if (
      charge.status === 'failed' &&
      !existingClearedLedger &&
      order.stripeSettlementStatus !== StripeSettlementStatus.SETTLED
    ) {
      await tx.order.update({
        where: { id: order.id },
        data: {
          stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT,
          stripeSettlementFailedAt: order.stripeSettlementFailedAt ?? new Date(),
          stripeSettlementLockedBy: null,
          stripeSettlementLockedUntil: null,
          stripeSettlementNextAttemptAt: null,
          stripeSettlementLastErrorCategory: 'PERMANENT',
          stripeSettlementLastErrorCode: 'CHARGE_NOT_SUCCEEDED',
          stripeSettlementLastErrorMessage: `Stripe charge ${charge.id} status is '${charge.status}'.`,
          ...(order.stripeSettledChargeId ? {} : { stripeSettledChargeId: charge.id }),
        },
      });
    } else if (!existingClearedLedger && order.stripeSettlementStatus !== StripeSettlementStatus.SETTLED) {
      // Persist Stripe identifiers and expected clearing timestamp for recovery worker
      const nowMs = Date.now();
      const nextCheckAt =
        availableOnDate && availableOnDate.getTime() > nowMs
          ? new Date(Math.max(nowMs + 60_000, availableOnDate.getTime()))
          : new Date(nowMs + 5 * 60_000);
      await tx.order.update({
        where: { id: order.id },
        data: {
          ...(order.stripeSettledChargeId ? {} : { stripeSettledChargeId: charge.id }),
          ...(rawBalanceTxId && !order.stripeBalanceTransactionId
            ? { stripeBalanceTransactionId: rawBalanceTxId }
            : {}),
          ...(availableOnDate ? { stripeAvailableOn: availableOnDate } : {}),
          ...(order.organizerNetInCents > 0 && order.paymentProvider === PaymentProvider.STRIPE
            ? {
                stripeSettlementStatus: StripeSettlementStatus.PENDING,
                stripeSettlementNextAttemptAt: nextCheckAt,
              }
            : {}),
        },
      });
    }
  } else if (
    order.status === OrderStatus.PENDING &&
    !hasLatePaymentRefundForPi &&
    !isDifferentPiFromOrder
  ) {
    // Out-of-order charge.updated arrived BEFORE payment_intent.succeeded:
    // Persist funds-available + actual fee metadata on Order without crediting balances yet.
    // Never set stripeFundsAvailableAt if the charge already shows disputed=true or an open dispute exists.
    const updateData: Prisma.OrderUpdateInput = {};
    const disputedOutOfOrder =
      Boolean(charge.disputed) || (await hasOpenDisputeForOrder(tx, order.id, charge));
    if (
      charge.status === 'succeeded' &&
      isFundsAvailable &&
      !disputedOutOfOrder &&
      !order.stripeFundsAvailableAt
    ) {
      updateData.stripeFundsAvailableAt = new Date();
      updateData.stripeSettledChargeId = charge.id;
    }
    if (rawBalanceTxId && !order.stripeBalanceTransactionId) {
      updateData.stripeBalanceTransactionId = rawBalanceTxId;
    }
    if (availableOnDate && !order.stripeAvailableOn) {
      updateData.stripeAvailableOn = availableOnDate;
    }
    if (hasFeeNumber && !order.stripeActualFeeRecordedAt) {
      updateData.stripeActualFeeInCents = balanceTx!.fee;
      updateData.stripeActualFeeCurrency = (
        balanceTx!.currency ||
        charge.currency ||
        order.currency
      ).toUpperCase();
      if (!updateData.stripeSettledChargeId && !order.stripeSettledChargeId) {
        updateData.stripeSettledChargeId = charge.id;
      }
    }
    if (!order.stripeSettledChargeId && !updateData.stripeSettledChargeId) {
      updateData.stripeSettledChargeId = charge.id;
    }
    if (Object.keys(updateData).length > 0) {
      await tx.order.update({
        where: { id: order.id },
        data: updateData,
      });
    }
  }
}

async function handleChargeRefunded(
  tx: Prisma.TransactionClient,
  charge: Stripe.Charge
): Promise<{ enqueuedEmail: boolean; releasedWaitlistTierIds: string[] }> {
  const paymentIntentId = typeof charge.payment_intent === 'string'
    ? charge.payment_intent
    : (charge.payment_intent as Stripe.PaymentIntent)?.id;

  const orderId = charge.metadata?.orderId as string | undefined;

  let order = await lockOrderByIdentifier(tx, orderId, paymentIntentId);

  const hasMoreRefunds = Boolean(charge.refunds?.has_more);
  const chargeRefunds = (charge.refunds?.data || []).map((r) => ({
    id: r.id,
    amount: typeof r.amount === 'number' ? r.amount : -1,
    currency: (r.currency || charge.currency || order?.currency || 'USD').toUpperCase(),
    status: typeof (r as any).status === 'string' ? (r as any).status : null,
    failure_reason: r.failure_reason,
    payment_intent:
      typeof r.payment_intent === 'string'
        ? r.payment_intent
        : (r.payment_intent as Stripe.PaymentIntent)?.id ?? paymentIntentId ?? null,
    metadata: (r.metadata || null) as Record<string, string> | null,
  }));

  const refundIds = chargeRefunds.map((r) => r.id).filter(Boolean);
  const metaOrderRefundIds = chargeRefunds
    .map((r) => r.metadata?.orderRefundId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  // Resolve Order strictly via trustworthy refund/PaymentIntent evidence if charge metadata missed it
  if (!order && (paymentIntentId || refundIds.length > 0 || metaOrderRefundIds.length > 0)) {
    const linkedRefund = await tx.orderRefund.findFirst({
      where: {
        OR: [
          ...(paymentIntentId ? [{ stripePaymentIntentId: paymentIntentId }] : []),
          ...(refundIds.length > 0 ? [{ stripeRefundId: { in: refundIds } }] : []),
          ...(metaOrderRefundIds.length > 0 ? [{ id: { in: metaOrderRefundIds } }] : []),
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: { orderId: true },
    });
    if (linkedRefund?.orderId) {
      order = await lockOrderByIdentifier(tx, linkedRefund.orderId, null);
    }
  }

  const lockedOrderSummary = order
    ? {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        eventTitle: order.event?.title || 'Outside.vip Event',
      }
    : null;

  const lateReconcile = await reconcileOrderRefundFromStripeWebhookWithTrackedIds(tx, {
    lockedOrder: lockedOrderSummary,
    paymentIntentId: paymentIntentId ?? null,
    hasMoreRefunds,
    refunds: chargeRefunds,
  });

  const buyerReconcile = await reconcileBuyerRefundsFromStripeWebhook(tx, {
    lockedOrder: lockedOrderSummary,
    paymentIntentId: paymentIntentId ?? null,
    stripeChargeId: charge.id,
    hasMoreRefunds,
    refunds: chargeRefunds,
  });

  if (!order) {
    if (lateReconcile.matchedLatePaymentRefund || buyerReconcile.matchedBuyerRefund) {
      return {
        enqueuedEmail: lateReconcile.enqueuedEmail || buyerReconcile.enqueuedEmail,
        releasedWaitlistTierIds: buyerReconcile.tiersToAdvanceWaitlist,
      };
    }
    throw new Error(`[ChargeRefunded] Order not found for charge ${charge.id}; throwing to trigger Stripe webhook retry`);
  }

  // Isolate refund ledger effects by PaymentIntent and refundKind:
  // Only a matching LATE_PAYMENT OrderRefund suppresses recordRefundLedger; buyer/partial
  // ticket refunds sharing a PaymentIntent must never be mistaken for late-payment refunds.
  const orderRefundForIncomingCharge =
    paymentIntentId || refundIds.length > 0 || metaOrderRefundIds.length > 0
      ? await tx.orderRefund.findFirst({
          where: {
            refundKind: OrderRefundKind.LATE_PAYMENT,
            OR: [
              ...(paymentIntentId ? [{ stripePaymentIntentId: paymentIntentId }] : []),
              ...(refundIds.length > 0 ? [{ stripeRefundId: { in: refundIds } }] : []),
              ...(metaOrderRefundIds.length > 0 ? [{ id: { in: metaOrderRefundIds } }] : []),
            ],
          },
          select: { id: true },
        })
      : null;

  const isDifferentPiFromCompletedOrder = Boolean(
    paymentIntentId &&
      order.paymentReference &&
      order.paymentReference !== paymentIntentId
  );

  const saleLedgerEvidence = await tx.financialLedgerEntry.findFirst({
    where: {
      orderId: order.id,
      type: { in: [LedgerEntryType.TICKET_SALE_PENDING, LedgerEntryType.TICKET_SALE_CLEARED] },
    },
    select: { id: true },
  });

  const knownTrackedStripeRefundIds = new Set<string>([
    ...lateReconcile.matchedStripeRefundIds,
    ...buyerReconcile.matchedStripeRefundIds,
  ]);
  const unmatchedExternalRefunds = chargeRefunds.filter(
    (r) =>
      r.id &&
      !knownTrackedStripeRefundIds.has(r.id) &&
      r.status !== 'failed' &&
      r.status !== 'canceled'
  );
  const hasUntrackedExternalRefund =
    chargeRefunds.length > 0
      ? unmatchedExternalRefunds.length > 0
      : !lateReconcile.matchedLatePaymentRefund && !buyerReconcile.matchedBuyerRefund;

  const isLegitimateSaleRefund =
    !orderRefundForIncomingCharge &&
    !isDifferentPiFromCompletedOrder &&
    (Boolean(saleLedgerEvidence) || order.status === OrderStatus.COMPLETED);

  if (isLegitimateSaleRefund && hasUntrackedExternalRefund) {
    if (knownTrackedStripeRefundIds.size > 0 && unmatchedExternalRefunds.length > 0) {
      for (const ext of unmatchedExternalRefunds) {
        const extAmount = ext.amount > 0 ? ext.amount : charge.amount_refunded;
        await recordRefundLedger(tx, {
          orderId: order.id,
          amountInCents: extAmount,
          stripeRefundId: ext.id,
          stripeChargeId: charge.id,
          reason: 'External Stripe refund reconciled',
        });
      }
      if (typeof charge.amount_refunded === 'number' && charge.amount_refunded > 0) {
        const syncedRefunded = Math.max(
          order.refundedAmountInCents ?? 0,
          Math.min(order.totalInCents, charge.amount_refunded)
        );
        const fullyRefundedExternally = syncedRefunded >= order.totalInCents;
        await tx.order.update({
          where: { id: order.id },
          data: {
            refundedAmountInCents: syncedRefunded,
            ...(fullyRefundedExternally ? { status: OrderStatus.REFUNDED } : {}),
          },
        });
      }
    } else {
      const stripeRefundId = unmatchedExternalRefunds[0]?.id ?? charge.refunds?.data?.[0]?.id;
      await recordRefundLedger(tx, {
        orderId: order.id,
        amountInCents: charge.amount_refunded,
        stripeRefundId,
        stripeChargeId: charge.id,
        reason: 'Stripe charge refunded',
      });
    }
  }

  return {
    enqueuedEmail: lateReconcile.enqueuedEmail || buyerReconcile.enqueuedEmail,
    releasedWaitlistTierIds: buyerReconcile.tiersToAdvanceWaitlist,
  };
}

async function handleRefundEvent(
  tx: Prisma.TransactionClient,
  refund: Stripe.Refund
): Promise<{ enqueuedEmail: boolean; releasedWaitlistTierIds: string[] }> {
  const paymentIntentId = typeof refund.payment_intent === 'string'
    ? refund.payment_intent
    : (refund.payment_intent as Stripe.PaymentIntent)?.id;

  const metaOrderId = refund.metadata?.orderId as string | undefined;
  const metaOrderRefundId = refund.metadata?.orderRefundId as string | undefined;
  let order = await lockOrderByIdentifier(tx, metaOrderId, paymentIntentId);

  if (!order) {
    const linked = await tx.orderRefund.findFirst({
      where: {
        OR: [
          ...(refund.id ? [{ stripeRefundId: refund.id }] : []),
          ...(paymentIntentId ? [{ stripePaymentIntentId: paymentIntentId }] : []),
          ...(metaOrderRefundId ? [{ id: metaOrderRefundId }] : []),
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: { orderId: true },
    });
    if (linked?.orderId) {
      order = await lockOrderByIdentifier(tx, linked.orderId, null);
    }
  }

  const lockedOrderSummary = order
    ? {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        eventTitle: order.event?.title || 'Outside.vip Event',
      }
    : null;

  const refundPayload = [
    {
      id: refund.id,
      amount: refund.amount,
      currency: (refund.currency || order?.currency || 'USD').toUpperCase(),
      status: typeof refund.status === 'string' ? refund.status : null,
      failure_reason: refund.failure_reason,
      payment_intent: paymentIntentId ?? null,
      metadata: (refund.metadata || null) as Record<string, string> | null,
    },
  ];

  const lateRes = await reconcileOrderRefundFromStripeWebhookWithTrackedIds(tx, {
    lockedOrder: lockedOrderSummary,
    paymentIntentId: paymentIntentId ?? null,
    hasMoreRefunds: false,
    refunds: refundPayload,
  });

  const chargeId =
    typeof refund.charge === 'string'
      ? refund.charge
      : (refund.charge as Stripe.Charge)?.id ?? null;

  const buyerRes = await reconcileBuyerRefundsFromStripeWebhook(tx, {
    lockedOrder: lockedOrderSummary,
    paymentIntentId: paymentIntentId ?? null,
    stripeChargeId: chargeId,
    hasMoreRefunds: false,
    refunds: refundPayload,
  });

  // External Stripe Dashboard refund arriving via refund.created/refund.updated
  const matchedTracked = lateRes.matchedLatePaymentRefund || buyerRes.matchedBuyerRefund;
  if (!matchedTracked && order && refund.status === 'succeeded' && refund.amount > 0) {
    const isDifferentPi = Boolean(
      paymentIntentId && order.paymentReference && order.paymentReference !== paymentIntentId
    );
    if (!isDifferentPi && order.status === OrderStatus.COMPLETED) {
      const saleEvidence = await tx.financialLedgerEntry.findFirst({
        where: {
          orderId: order.id,
          type: { in: [LedgerEntryType.TICKET_SALE_PENDING, LedgerEntryType.TICKET_SALE_CLEARED] },
        },
        select: { id: true },
      });
      if (saleEvidence) {
        await recordRefundLedger(tx, {
          orderId: order.id,
          amountInCents: refund.amount,
          stripeRefundId: refund.id,
          stripeChargeId: chargeId ?? undefined,
          reason: 'External Stripe refund reconciled',
        });
      }
    }
  }

  return {
    enqueuedEmail: lateRes.enqueuedEmail || buyerRes.enqueuedEmail,
    releasedWaitlistTierIds: buyerRes.tiersToAdvanceWaitlist,
  };
}

async function handleDisputeEvent(
  tx: Prisma.TransactionClient,
  eventType: string,
  dispute: Stripe.Dispute,
  preloadedHints?: Pick<DisputeOrderHints, 'metaOrderId' | 'paymentIntentId'>
): Promise<{ shouldWakeSettlement: boolean; unlinkedManualReview?: boolean }> {
  const chargeId = typeof dispute.charge === 'string'
    ? dispute.charge
    : (dispute.charge as Stripe.Charge)?.id;

  // Non-locking order discovery so Event FOR SHARE -> Order FOR UPDATE -> OrganizerBalance FOR UPDATE
  // is strictly preserved inside recordDisputeLedger before any Order row lock or update occurs.
  let order: any = null;

  if (chargeId) {
    // 1. Try finding by existing financial ledger entry or settledChargeId for this charge
    const existingLedger = await tx.financialLedgerEntry.findFirst({
      where: { stripeReferenceId: chargeId },
    });
    if (existingLedger?.orderId) {
      order = await tx.order.findUnique({
        where: { id: existingLedger.orderId },
      });
    }

    if (!order) {
      order = await tx.order.findFirst({
        where: { stripeSettledChargeId: chargeId },
      });
    }

    // 2. Try finding by payment transaction
    if (!order) {
      order = await tx.order.findFirst({
        where: {
          transactions: {
            some: { providerTransactionId: chargeId },
          },
        },
      });
    }
  }

  const directDisputePiId =
    typeof dispute.payment_intent === 'string'
      ? dispute.payment_intent
      : (dispute.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;
  const fallbackPiId = preloadedHints?.paymentIntentId || directDisputePiId;

  // 3. Fall back to preloaded outside-transaction Stripe Charge / PaymentIntent hints (still non-locking)
  if (!order && preloadedHints?.metaOrderId) {
    order = await tx.order.findUnique({
      where: { id: preloadedHints.metaOrderId },
    });
  }

  if (!order && fallbackPiId) {
    order = await tx.order.findFirst({
      where: { paymentReference: fallbackPiId },
      orderBy: { createdAt: 'asc' },
    });
  }

  let status:
    | 'needs_response'
    | 'under_review'
    | 'won'
    | 'lost'
    | 'warning_needs_response'
    | 'warning_closed' = 'needs_response';
  if (dispute.status === 'won') {
    status = 'won';
  } else if (dispute.status === 'warning_closed') {
    status = 'warning_closed';
  } else if (dispute.status === 'lost') {
    status = 'lost';
  } else if (dispute.status === 'under_review' || dispute.status === 'warning_under_review') {
    status = 'under_review';
  } else if (dispute.status === 'warning_needs_response') {
    status = 'warning_needs_response';
  }

  const disputeResult = await recordDisputeLedger(tx, {
    stripeDisputeId: dispute.id,
    stripeChargeId: chargeId,
    orderId: order?.id,
    amountInCents: dispute.amount,
    currency: typeof dispute.currency === 'string' ? dispute.currency : undefined,
    status,
    reason: dispute.reason,
  });

  if (disputeResult.unlinkedManualReview) {
    return { shouldWakeSettlement: false, unlinkedManualReview: true };
  }

  // Event FOR SHARE -> Order FOR UPDATE -> OrganizerBalance FOR UPDATE locks are now held;
  // safe to apply conditional Order metadata/recovery updates.
  const effectiveOrder =
    disputeResult.orderId && order?.id === disputeResult.orderId
      ? order
      : disputeResult.orderId
      ? await tx.order.findUnique({ where: { id: disputeResult.orderId } })
      : null;

  if (effectiveOrder?.id && chargeId && !effectiveOrder.stripeSettledChargeId) {
    await tx.order.update({
      where: { id: effectiveOrder.id },
      data: { stripeSettledChargeId: chargeId },
    });
  }

  // When a dispute closes without loss or as lost on a settlement-pending order, nudge recovery check
  if (
    effectiveOrder?.id &&
    (status === 'won' || status === 'warning_closed' || status === 'lost') &&
    effectiveOrder.status === OrderStatus.COMPLETED &&
    effectiveOrder.stripeSettlementStatus === StripeSettlementStatus.PENDING
  ) {
    await tx.order.update({
      where: { id: effectiveOrder.id },
      data: {
        stripeSettlementNextAttemptAt: new Date(),
      },
    });
    return { shouldWakeSettlement: true };
  }

  return { shouldWakeSettlement: false };
}

async function handleTransferEvent(
  tx: Prisma.TransactionClient,
  eventType: string,
  transfer: Stripe.Transfer
): Promise<void> {
  const destId =
    typeof transfer.destination === 'string'
      ? transfer.destination
      : (transfer.destination as Stripe.Account | null)?.id || null;
  const metaTransferId = transfer.metadata?.transferId || null;
  const transferGroup = transfer.transfer_group || transfer.metadata?.transferNumber || null;

  // Lock OrganizerTransfer FOR UPDATE first: lookup by stripeTransferId, then durable metadata/transfer_group fallback
  let lockedTransfers = await tx.$queryRaw<
    Array<{
      id: string;
      organizerId: string;
      stripeAccountId: string;
      status: TransferStatus;
      amountInCents: number;
      reversedAmountInCents: number;
      currency: string;
      transferNumber: string;
      stripeTransferId: string | null;
    }>
  >`
    SELECT id, "organizerId", "stripeAccountId", status, "amountInCents", "reversedAmountInCents", currency, "transferNumber", "stripeTransferId"
    FROM "OrganizerTransfer"
    WHERE "stripeTransferId" = ${transfer.id}
    FOR UPDATE
  `;

  if (!lockedTransfers[0] && (metaTransferId || transferGroup)) {
    lockedTransfers = await tx.$queryRaw<
      Array<{
        id: string;
        organizerId: string;
        stripeAccountId: string;
        status: TransferStatus;
        amountInCents: number;
        reversedAmountInCents: number;
        currency: string;
        transferNumber: string;
        stripeTransferId: string | null;
      }>
    >`
      SELECT id, "organizerId", "stripeAccountId", status, "amountInCents", "reversedAmountInCents", currency, "transferNumber", "stripeTransferId"
      FROM "OrganizerTransfer"
      WHERE (
        (${metaTransferId}::text IS NOT NULL AND id = ${metaTransferId})
        OR (${metaTransferId}::text IS NULL AND ${transferGroup}::text IS NOT NULL AND "transferNumber" = ${transferGroup})
      )
      AND "amountInCents" = ${transfer.amount}
      AND UPPER(currency) = ${String(transfer.currency || 'USD').toUpperCase()}
      ${destId ? Prisma.sql`AND "stripeAccountId" = ${destId}` : Prisma.empty}
      FOR UPDATE
    `;
  }

  let existing = lockedTransfers[0];
  if (!existing) {
    return;
  }

  const webhookAmount = transfer.amount;
  const webhookCurrency = String(transfer.currency || '').trim().toUpperCase();
  const existingCurrency = existing.currency.trim().toUpperCase();
  if (
    typeof webhookAmount !== 'number' ||
    webhookAmount !== existing.amountInCents ||
    !webhookCurrency ||
    webhookCurrency !== existingCurrency
  ) {
    emitTransferCriticalAlert({
      transferId: existing.id,
      transferNumber: existing.transferNumber,
      organizerId: existing.organizerId,
      stripeTransferId: transfer.id,
      code: 'TRANSFER_AMOUNT_CURRENCY_MISMATCH',
      message: `Webhook ${eventType} amount/currency (${String(webhookAmount)} ${webhookCurrency || 'UNKNOWN'}) mismatches local transfer #${existing.transferNumber} (${existing.amountInCents} ${existingCurrency}).`,
    });
    return;
  }

  // Reconcile pending/ambiguous transfers when transfer.created arrives (or if transfer.updated/reversed beats API commit)
  if (existing.status === TransferStatus.PENDING) {
    const finalized = await finalizeTransferSucceededInTx(tx, {
      transferId: existing.id,
      stripeTransfer: transfer,
    });
    if (
      finalized.outcome === 'conflictAfterFailure' ||
      finalized.outcome === 'amountCurrencyMismatch' ||
      !finalized.transfer
    ) {
      return;
    }
    existing = {
      ...existing,
      status: finalized.transfer.status,
      stripeTransferId: finalized.transfer.stripeTransferId,
      reversedAmountInCents: finalized.transfer.reversedAmountInCents ?? 0,
    };
  }

  if (existing.status === TransferStatus.FAILED) {
    return;
  }

  // Reversal handling for both transfer.reversed and transfer.updated
  const rawAmountReversed = (transfer as any).amount_reversed;
  const hasNumericAmountReversed =
    typeof rawAmountReversed === 'number' && Number.isFinite(rawAmountReversed);

  let authoritativeCumulativeReversed: number;
  if (hasNumericAmountReversed) {
    authoritativeCumulativeReversed = Math.max(
      0,
      Math.min(existing.amountInCents, Math.trunc(rawAmountReversed))
    );
  } else if (eventType === 'transfer.reversed') {
    // Explicit legacy fixture compatibility: older tests send { id, amount, currency } without amount_reversed
    authoritativeCumulativeReversed =
      (transfer as any).reversed === false ? 0 : existing.amountInCents;
  } else if (eventType === 'transfer.updated' && (transfer as any).reversed === true) {
    authoritativeCumulativeReversed = existing.amountInCents;
  } else {
    return;
  }

  const prevReversed = Math.max(0, existing.reversedAmountInCents ?? 0);
  const delta = Math.min(
    authoritativeCumulativeReversed - prevReversed,
    existing.amountInCents - prevReversed
  );

  // Ignore duplicates, zero-delta updates, and out-of-order stale smaller cumulative events
  if (delta <= 0) {
    return;
  }

  const newCumulativeReversed = prevReversed + delta;
  const reversalStepKey = `tr_rev_${existing.id}_${prevReversed}_${newCumulativeReversed}`;

  // Canonical lock order preserved: OrganizerTransfer was locked above; now lock OrganizerBalance FOR UPDATE
  await getOrCreateOrganizerBalance(tx, existing.organizerId, existing.currency);

  await tx.organizerTransfer.update({
    where: { id: existing.id },
    data: {
      reversedAmountInCents: newCumulativeReversed,
      status:
        newCumulativeReversed >= existing.amountInCents
          ? TransferStatus.REVERSED
          : TransferStatus.SUCCEEDED,
    },
  });

  // Restore exact reversal delta: decrement transferred balance, increment available balance
  await tx.organizerBalance.update({
    where: { userId: existing.organizerId },
    data: {
      transferredBalanceInCents: { decrement: delta },
      availableBalanceInCents: { increment: delta },
    },
  });

  const isPartial = newCumulativeReversed < existing.amountInCents;
  const revLabel = isPartial ? 'partially reversed' : 'reversed';

  await tx.financialLedgerEntry.create({
    data: {
      type: LedgerEntryType.ADJUSTMENT,
      balanceType: LedgerBalanceType.TRANSFERRED,
      amountInCents: -delta,
      currency: existing.currency.toUpperCase(),
      organizerId: existing.organizerId,
      transferId: existing.id,
      stripeReferenceId: transfer.id,
      description: `Stripe transfer ${revLabel} ($${(delta / 100).toFixed(2)}, cumulative $${(newCumulativeReversed / 100).toFixed(2)}) for transfer #${existing.transferNumber}`,
      metadata: {
        transferId: existing.id,
        transferNumber: existing.transferNumber,
        stripeTransferId: transfer.id,
        reversalStepKey,
        previousReversedAmountInCents: prevReversed,
        cumulativeReversedAmountInCents: newCumulativeReversed,
        deltaInCents: delta,
      },
    },
  });

  await tx.financialLedgerEntry.create({
    data: {
      type: LedgerEntryType.ADJUSTMENT,
      balanceType: LedgerBalanceType.AVAILABLE,
      amountInCents: delta,
      currency: existing.currency.toUpperCase(),
      organizerId: existing.organizerId,
      transferId: existing.id,
      stripeReferenceId: transfer.id,
      description: `Restored available balance ($${(delta / 100).toFixed(2)}) for ${revLabel} transfer #${existing.transferNumber}`,
      metadata: {
        transferId: existing.id,
        transferNumber: existing.transferNumber,
        stripeTransferId: transfer.id,
        reversalStepKey,
        previousReversedAmountInCents: prevReversed,
        cumulativeReversedAmountInCents: newCumulativeReversed,
        deltaInCents: delta,
      },
    },
  });
}

async function handlePayoutEvent(
  tx: Prisma.TransactionClient,
  eventType: string,
  payout: Stripe.Payout,
  stripeAccountId?: string
): Promise<void> {
  const authoritativeAccountId = typeof stripeAccountId === 'string' ? stripeAccountId.trim() : '';
  if (!authoritativeAccountId || !authoritativeAccountId.startsWith('acct_')) {
    return;
  }

  const user = await tx.user.findUnique({
    where: { stripeAccountId: authoritativeAccountId },
  });

  if (!user || user.stripeAccountId !== authoritativeAccountId) {
    return;
  }

  let status: PayoutStatus = PayoutStatus.PENDING;
  if (payout.status === 'paid') {
    status = PayoutStatus.PAID;
  } else if (payout.status === 'failed') {
    status = PayoutStatus.FAILED;
  } else if (payout.status === 'canceled') {
    status = PayoutStatus.CANCELLED;
  }

  const arrivalDate = payout.arrival_date ? new Date(payout.arrival_date * 1000) : null;
  const failureCode = payout.failure_code || null;
  const failureMessage = payout.failure_message || null;

  // Masked bank account details from payout destination where available
  const destinationBankMasked = (payout as any).destination_details?.card?.last4
    ? `•••• ${(payout as any).destination_details?.card?.last4}`
    : null;

  await tx.connectedPayout.upsert({
    where: { stripePayoutId: payout.id },
    update: {
      status,
      arrivalDate,
      failureCode,
      failureMessage,
      destinationBankMasked,
    },
    create: {
      stripePayoutId: payout.id,
      organizerId: user.id,
      stripeAccountId: authoritativeAccountId,
      amountInCents: payout.amount,
      currency: payout.currency.toUpperCase(),
      status,
      arrivalDate,
      failureCode,
      failureMessage,
      destinationBankMasked,
    },
  });
}

async function handleAccountUpdated(
  tx: Prisma.TransactionClient,
  account: Stripe.Account,
  eventCreated?: number,
  expectedEventAccountId?: string
): Promise<void> {
  const authoritativeAccountId =
    typeof expectedEventAccountId === 'string' ? expectedEventAccountId.trim() : '';
  if (!authoritativeAccountId || !authoritativeAccountId.startsWith('acct_')) {
    console.warn('[StripeWebhook][AccountOwnershipMismatch]', {
      eventType: 'account.updated',
      reason: 'MISSING_OR_INVALID_EVENT_ACCOUNT',
    });
    throw new WebhookScopeError(
      'Connect account.updated event is missing a valid connected-account context.',
      'INVALID_CONNECT_ACCOUNT_CONTEXT'
    );
  }

  const payloadAccountId = typeof account?.id === 'string' ? account.id.trim() : '';
  if (!payloadAccountId || payloadAccountId !== authoritativeAccountId) {
    console.warn('[StripeWebhook][AccountOwnershipMismatch]', {
      eventType: 'account.updated',
      expectedAccountId: authoritativeAccountId,
      payloadAccountId: payloadAccountId || null,
      reason: 'EVENT_ACCOUNT_OBJECT_ID_MISMATCH',
    });
    throw new WebhookScopeError(
      'Connect account.updated account ID does not match authoritative Stripe event account context.',
      'CONNECT_ACCOUNT_ID_MISMATCH'
    );
  }

  const lockedUsers = await tx.$queryRaw<
    Array<{
      id: string;
      stripeAccountId: string | null;
      stripeAccountCountry: string | null;
      stripeAccountEventCreatedAt: number | null;
      stripeAccountCapabilities: Prisma.JsonValue | null;
    }>
  >`
    SELECT id, "stripeAccountId", "stripeAccountCountry", "stripeAccountEventCreatedAt", "stripeAccountCapabilities"
    FROM "User"
    WHERE "stripeAccountId" = ${authoritativeAccountId}
    FOR UPDATE
  `;
  const user = lockedUsers[0];

  if (!user) {
    console.info('[StripeWebhook][ConnectAccountUnknown]', {
      eventType: 'account.updated',
      stripeAccountId: authoritativeAccountId,
    });
    return;
  }

  if (user.stripeAccountId !== authoritativeAccountId) {
    console.warn('[StripeWebhook][AccountOwnershipMismatch]', {
      eventType: 'account.updated',
      userId: user.id,
      expectedAccountId: authoritativeAccountId,
      userStripeAccountId: user.stripeAccountId,
      reason: 'LOCKED_USER_ACCOUNT_MISMATCH',
    });
    throw new WebhookScopeError(
      'Locked organizer record does not match authoritative Stripe event account.',
      'CONNECT_ACCOUNT_ID_MISMATCH'
    );
  }

  // Prevent stale out-of-order webhooks from overwriting newer capability or restriction state
  const isStaleEvent =
    typeof eventCreated === 'number' &&
    typeof user.stripeAccountEventCreatedAt === 'number' &&
    eventCreated < user.stripeAccountEventCreatedAt;

  if (!isStaleEvent) {
    const existingCaps =
      user.stripeAccountCapabilities && typeof user.stripeAccountCapabilities === 'object'
        ? (user.stripeAccountCapabilities as Record<string, string>)
        : {};
    const incomingCaps = account.capabilities
      ? {
          ...existingCaps,
          ...(account.capabilities.transfers ? { transfers: account.capabilities.transfers } : {}),
          ...(account.capabilities.card_payments
            ? { card_payments: account.capabilities.card_payments }
            : {}),
        }
      : existingCaps;

    const transfersCap =
      account.capabilities?.transfers ??
      (incomingCaps.transfers || null);

    const updatedUsers = await tx.user.updateMany({
      where: {
        id: user.id,
        stripeAccountId: authoritativeAccountId,
      },
      data: {
        ...(account.country ? { stripeAccountCountry: account.country.toUpperCase() } : {}),
        ...(account.default_currency
          ? { stripeAccountDefaultCurrency: account.default_currency.toUpperCase() }
          : {}),
        stripeAccountDetailsSubmitted: Boolean(account.details_submitted),
        stripeAccountChargesEnabled: Boolean(account.charges_enabled),
        stripeAccountPayoutsEnabled: Boolean(account.payouts_enabled),
        stripeAccountTransfersCapability: transfersCap,
        stripeAccountDisabledReason: account.requirements?.disabled_reason || null,
        stripeAccountCapabilities: incomingCaps,
        stripeAccountRequirements: {
          currentlyDue: account.requirements?.currently_due || [],
          pastDue: account.requirements?.past_due || [],
          eventuallyDue: account.requirements?.eventually_due || [],
          pendingVerification: account.requirements?.pending_verification || [],
          disabledReason: account.requirements?.disabled_reason || null,
        },
        stripeAccountEventCreatedAt:
          typeof eventCreated === 'number' ? eventCreated : user.stripeAccountEventCreatedAt,
        stripeAccountSyncedAt: new Date(),
      },
    });
    if (updatedUsers.count !== 1) {
      throw new WebhookScopeError(
        'Connected-account ownership changed concurrently during account.updated sync.',
        'CONNECT_ACCOUNT_ID_MISMATCH'
      );
    }
  }

  // If Stripe account has bank account, reflect safe masked details in OrganizerPayoutDetails
  const bankAccounts = (account.external_accounts?.data || []).filter(
    (e) => e.object === 'bank_account'
  ) as Stripe.BankAccount[];

  if (bankAccounts.length > 0 && !isStaleEvent) {
    const defaultBank =
      bankAccounts.find((b) => (b as any).default_for_currency) || bankAccounts[0];

    const masked = `•••• •••• •••• ${defaultBank.last4 || '••••'}`;
    const last4 = defaultBank.last4 || '';

    const existingPayout = await tx.organizerPayoutDetails.findUnique({
      where: { userId: user.id },
    });

    if (existingPayout) {
      await tx.organizerPayoutDetails.update({
        where: { userId: user.id },
        data: {
          accountHolderName: defaultBank.account_holder_name || existingPayout.accountHolderName,
          bankName: defaultBank.bank_name || existingPayout.bankName,
          bankCountry: defaultBank.country || existingPayout.bankCountry,
          accountCurrency: defaultBank.currency
            ? defaultBank.currency.toUpperCase()
            : existingPayout.accountCurrency,
          accountNumberMasked: masked,
          accountNumberLast4: last4,
          routingCode: defaultBank.routing_number
            ? `••••${defaultBank.routing_number.slice(-4)}`
            : existingPayout.routingCode,
        },
      });
    }
  }
}

async function handleCapabilityUpdated(
  tx: Prisma.TransactionClient,
  capability: Stripe.Capability,
  stripeAccountId?: string,
  eventCreated?: number
): Promise<void> {
  const authoritativeAccountId = typeof stripeAccountId === 'string' ? stripeAccountId.trim() : '';
  if (!authoritativeAccountId || !authoritativeAccountId.startsWith('acct_')) {
    return;
  }

  const capabilityAccountId =
    typeof capability.account === 'string'
      ? capability.account.trim()
      : capability.account?.id?.trim() || '';
  if (capabilityAccountId && capabilityAccountId !== authoritativeAccountId) {
    console.warn('[StripeWebhook][AccountOwnershipMismatch]', {
      eventType: 'capability.updated',
      expectedAccountId: authoritativeAccountId,
      payloadAccountId: capabilityAccountId,
      reason: 'EVENT_ACCOUNT_CAPABILITY_MISMATCH',
    });
    throw new WebhookScopeError(
      'Connect capability.updated account ID does not match authoritative Stripe event account context.',
      'CONNECT_ACCOUNT_ID_MISMATCH'
    );
  }

  const lockedUsers = await tx.$queryRaw<
    Array<{
      id: string;
      stripeAccountId: string | null;
      stripeAccountEventCreatedAt: number | null;
      stripeAccountCapabilities: Prisma.JsonValue | null;
      stripeAccountDisabledReason: string | null;
      stripeAccountRequirements: Prisma.JsonValue | null;
    }>
  >`
    SELECT id, "stripeAccountId", "stripeAccountEventCreatedAt", "stripeAccountCapabilities", "stripeAccountDisabledReason", "stripeAccountRequirements"
    FROM "User"
    WHERE "stripeAccountId" = ${authoritativeAccountId}
    FOR UPDATE
  `;
  const user = lockedUsers[0];
  if (!user) {
    return;
  }

  if (user.stripeAccountId !== authoritativeAccountId) {
    throw new WebhookScopeError(
      'Locked organizer record does not match authoritative Stripe event account.',
      'CONNECT_ACCOUNT_ID_MISMATCH'
    );
  }

  if (
    typeof eventCreated === 'number' &&
    typeof user.stripeAccountEventCreatedAt === 'number' &&
    eventCreated < user.stripeAccountEventCreatedAt
  ) {
    return;
  }

  const existingCaps =
    user.stripeAccountCapabilities && typeof user.stripeAccountCapabilities === 'object'
      ? { ...(user.stripeAccountCapabilities as Record<string, string>) }
      : {};
  existingCaps[capability.id] = capability.status;

  const capReqs = capability.requirements;
  const existingReqs =
    user.stripeAccountRequirements && typeof user.stripeAccountRequirements === 'object'
      ? { ...(user.stripeAccountRequirements as Record<string, any>) }
      : {};

  if (capReqs) {
    existingReqs.currentlyDue = capReqs.currently_due || existingReqs.currentlyDue || [];
    existingReqs.pastDue = capReqs.past_due || existingReqs.pastDue || [];
    existingReqs.eventuallyDue = capReqs.eventually_due || existingReqs.eventuallyDue || [];
    existingReqs.pendingVerification =
      capReqs.pending_verification || existingReqs.pendingVerification || [];
    existingReqs.disabledReason = capReqs.disabled_reason ?? null;
  }

  const updatedUsers = await tx.user.updateMany({
    where: {
      id: user.id,
      stripeAccountId: authoritativeAccountId,
    },
    data: {
      stripeAccountCapabilities: existingCaps,
      ...(capability.id === 'transfers'
        ? { stripeAccountTransfersCapability: capability.status }
        : {}),
      ...(capReqs
        ? {
            stripeAccountDisabledReason: capReqs.disabled_reason ?? null,
            stripeAccountRequirements: existingReqs,
          }
        : {}),
      stripeAccountEventCreatedAt:
        typeof eventCreated === 'number' ? eventCreated : user.stripeAccountEventCreatedAt,
      stripeAccountSyncedAt: new Date(),
    },
  });
  if (updatedUsers.count !== 1) {
    throw new WebhookScopeError(
      'Connected-account ownership changed concurrently during capability.updated sync.',
      'CONNECT_ACCOUNT_ID_MISMATCH'
    );
  }

  if (capability.id === 'transfers' && capability.status !== 'active') {
    console.warn('[StripeConnect][CapabilityRestricted]', {
      userId: user.id,
      capability: capability.id,
      status: capability.status,
      disabledReason: sanitizeTransferDiagnosticMessage(capReqs?.disabled_reason || 'none'),
    });
  }
}
