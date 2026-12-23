import crypto from 'crypto';
import os from 'os';
import {
  EmailOutbox,
  EmailOutboxStatus,
  EmailOutboxType,
  EventStatus,
  OrderRefundStatus,
  OrderStatus,
  PreLaunchWaitlistEntryStatus,
  Prisma,
  TicketTierStatus,
  WaitlistOfferStatus,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { env, normalizeEmail } from '../../config/env.js';
import { getRedisClient } from '../../lib/redis.js';
import { isTicketTierHidden, isTicketTierSalesDisabled } from '../../utils/ticketTierState.js';
import { recordCapturedWaitlistEmailForTest } from '../waitlist/waitlistEmail.service.js';
import {
  buildOrderTicketAccessUrl,
  buildPasswordResetUrl,
  buildPreLaunchUnsubscribeUrl,
  buildPublicEventUrl,
  buildSingleTicketAccessUrl,
  buildWaitlistOfferClaimUrl,
  buildWaitlistOfferDeclineUrl,
  BUYER_REFUND_TEMPLATE_VERSION,
  BuyerRefundContentSnapshot,
  BuyerRefundNotificationKind,
  computeScopedTicketAccessToken,
  EmailAttachment,
  EmailDeliveryError,
  EVENT_CANCELLED_TEMPLATE_VERSION,
  EventCancelledBuyerContentSnapshot,
  EventCancelledOrganizerContentSnapshot,
  LATE_PAYMENT_REFUND_TEMPLATE_VERSION,
  LatePaymentRefundContentSnapshot,
  LatePaymentRefundNotificationKind,
  maskEmailForLog,
  normalizeClientOrigin,
  ORDER_CONFIRMATION_TEMPLATE_VERSION,
  OrderConfirmationContentSnapshot,
  OrderConfirmationSnapshotItem,
  PASSWORD_RESET_TEMPLATE_VERSION,
  PasswordResetContentSnapshot,
  PRE_LAUNCH_CONFIRMATION_TEMPLATE_VERSION,
  PRE_LAUNCH_TICKETS_LIVE_TEMPLATE_VERSION,
  PreLaunchConfirmationContentSnapshot,
  PreLaunchTicketsLiveContentSnapshot,
  resolveEmailFrom,
  sanitizeEmailLogMessage,
  sendBuyerRefundEmail,
  sendEventCancelledBuyerEmail,
  sendEventCancelledOrganizerEmail,
  sendLatePaymentRefundEmail,
  sendOrderConfirmationEmail,
  sendPasswordResetEmail,
  sendPreLaunchConfirmationEmail,
  sendPreLaunchTicketsLiveEmail,
  sendTicketCancelledEmail,
  sendWaitlistOfferResendEmail,
  TICKET_CANCELLED_TEMPLATE_VERSION,
  TicketCancelledContentSnapshot,
  WAITLIST_OFFER_TEMPLATE_VERSION,
  WaitlistOfferContentSnapshot,
} from '../../lib/email.service.js';
import { signPreLaunchUnsubscribeToken } from '../preLaunchWaitlist/preLaunchWaitlist.tokens.js';
import {
  filterEligiblePdfTickets,
  generateTicketsPdf,
  isTicketAdmissionEligible,
} from '../orders/ticketPdf.service.js';

export const EMAIL_OUTBOX_MAX_ATTEMPTS = 8;
export const EMAIL_OUTBOX_LEASE_MS = 90_000; // 90s lease (comfortably > 5 * 10s worst-case sequential batch timeouts)
export const EMAIL_OUTBOX_BATCH_SIZE = 5;

// Exponential backoff base delays (ms) for retries after attempts 1..7.
// Total retry window (~4.25h) remains comfortably inside Resend's 24-hour idempotency retention window.
export const EMAIL_OUTBOX_RETRY_DELAYS_MS = [
  30_000, // Retry 1: 30s
  120_000, // Retry 2: 2m
  300_000, // Retry 3: 5m
  900_000, // Retry 4: 15m
  1_800_000, // Retry 5: 30m
  3_600_000, // Retry 6: 1h
  7_200_000, // Retry 7: 2h
] as const;

export type OutboxFailureDisposition =
  | 'RETRY'
  | 'PERMANENT'
  | 'CONFIG_FAILURE'
  | 'PAYLOAD_CONFLICT';

export interface OutboxFailureClassification {
  disposition: OutboxFailureDisposition;
  code: string;
  message: string;
}

export interface EmailOutboxPassStats {
  claimed: number;
  accepted: number;
  retried: number;
  failedPermanent: number;
  cancelled: number;
  leaseLost: number;
  reapedExhausted: number;
}

export interface OrderSnapshotSource {
  id: string;
  orderNumber: string;
  customerEmail: string;
  customerName: string;
  totalInCents: number;
  currency: string;
  isComplimentary?: boolean;
  complimentaryNote?: string | null;
  createdAt: Date;
  event: {
    title: string;
    startAt: Date;
    endAt: Date | null;
    timezone: string | null;
    venueName: string;
    venueAddress: string;
    city: string;
    country: string;
    organizer?: {
      name?: string | null;
      organizer?: {
        displayName?: string | null;
      } | null;
    } | null;
  };
  items: Array<{
    quantity: number;
    unitPriceInCents: number;
    subtotalInCents: number;
    ticketTier: {
      name: string;
      currency: string;
      validityStartAt: Date | null;
      validityEndAt: Date | null;
    };
  }>;
}

export function generateEmailOutboxWorkerId(): string {
  const host = os.hostname().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'host';
  const suffix = crypto.randomBytes(4).toString('hex');
  return `${host}:${process.pid}:${suffix}`;
}

export function buildOrderConfirmationDedupeKey(orderId: string): string {
  return `order_confirmation:${orderId}`;
}

export function buildOrderConfirmationIdempotencyKey(orderId: string): string {
  return `order-confirmation:${orderId}`;
}

export const PASSWORD_RESET_DELIVERY_SECRET_PREFIX = 'pwreset_delivery:';

function derivePasswordResetDeliveryKey(): Buffer {
  const secret =
    process.env.SESSION_SECRET?.trim() ||
    env.SESSION_SECRET.trim() ||
    env.JWT_SECRET.trim();
  return crypto
    .createHash('sha256')
    .update(`outside_pwreset_delivery_v1:${secret}`, 'utf8')
    .digest();
}

export function encryptPasswordResetDeliveryToken(rawToken: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', derivePasswordResetDeliveryKey(), iv);
  const encrypted = Buffer.concat([cipher.update(rawToken, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptPasswordResetDeliveryToken(cipherPayload: string): string | null {
  try {
    const parts = cipherPayload.split(':');
    if (parts.length !== 3) return null;
    const [ivHex, authTagHex, encryptedHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', derivePasswordResetDeliveryKey(), iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encryptedHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

export function buildPasswordResetDedupeKey(passwordResetTokenId: string): string {
  return `password_reset:${passwordResetTokenId}`;
}

export function buildPasswordResetIdempotencyKey(passwordResetTokenId: string): string {
  return `password-reset:${passwordResetTokenId}`;
}

export const WAITLIST_OFFER_DELIVERY_SECRET_PREFIX = 'wlot_delivery:';

function deriveWaitlistOfferDeliveryKey(): Buffer {
  const secret =
    process.env.SESSION_SECRET?.trim() ||
    env.SESSION_SECRET.trim() ||
    env.JWT_SECRET.trim();
  return crypto
    .createHash('sha256')
    .update(`outside_waitlist_offer_delivery_v1:${secret}`, 'utf8')
    .digest();
}

export function encryptWaitlistOfferDeliveryToken(rawToken: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveWaitlistOfferDeliveryKey(), iv);
  const encrypted = Buffer.concat([cipher.update(rawToken, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptWaitlistOfferDeliveryToken(cipherPayload: string): string | null {
  try {
    const parts = cipherPayload.split(':');
    if (parts.length !== 3) return null;
    const [ivHex, authTagHex, encryptedHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveWaitlistOfferDeliveryKey(), iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encryptedHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

export function buildWaitlistOfferDedupeKey(offerId: string): string {
  return `waitlist_offer:${offerId}`;
}

export function buildWaitlistOfferIdempotencyKey(offerId: string): string {
  return `waitlist-offer:${offerId}`;
}

/**
 * Enqueues a durable WAITLIST_OFFER EmailOutbox record inside the caller's PostgreSQL
 * transaction. Intentionally excludes raw offer tokens and token-bearing URLs from the snapshot.
 */
export async function enqueueWaitlistOfferEmail(
  tx: Prisma.TransactionClient,
  params: {
    outboxId?: string;
    offerId: string;
    eventId: string;
    eventTitle: string;
    eventSlug: string;
    tierName: string;
    quantity: number;
    recipientEmail: string;
    customerName: string;
    expiresInMinutes: number;
    expiresAt: Date;
    clientOrigin?: string | null;
    fromEmail?: string | null;
  }
): Promise<{ outboxId: string; dedupeKey: string; idempotencyKey: string }> {
  const dedupeKey = buildWaitlistOfferDedupeKey(params.offerId);
  const idempotencyKey = buildWaitlistOfferIdempotencyKey(params.offerId);
  const resolvedFromEmail =
    (typeof params.fromEmail === 'string'
      ? params.fromEmail.replace(/[\r\n]+/g, ' ').trim().replace(/^["']+|["']+$/g, '').trim()
      : '') || resolveEmailFrom();

  const snapshot: WaitlistOfferContentSnapshot = {
    templateVersion: WAITLIST_OFFER_TEMPLATE_VERSION,
    waitlistOfferId: params.offerId,
    eventId: params.eventId,
    clientOrigin: normalizeClientOrigin(params.clientOrigin),
    fromEmail: resolvedFromEmail,
    customerName: params.customerName,
    eventTitle: params.eventTitle,
    eventSlug: params.eventSlug,
    tierName: params.tierName,
    quantity: params.quantity,
    expiresInMinutes: params.expiresInMinutes,
    expiresAtIso: params.expiresAt.toISOString(),
  };

  const created = await tx.emailOutbox.create({
    data: {
      ...(params.outboxId ? { id: params.outboxId } : {}),
      dedupeKey,
      type: EmailOutboxType.WAITLIST_OFFER,
      status: EmailOutboxStatus.PENDING,
      orderId: null,
      eventId: params.eventId,
      recipientEmail: normalizeEmail(params.recipientEmail),
      idempotencyKey,
      templateVersion: snapshot.templateVersion,
      contentSnapshot: snapshot as unknown as Prisma.InputJsonValue,
      attempts: 0,
      maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
      nextAttemptAt: new Date(),
    },
    select: { id: true },
  });

  return {
    outboxId: created.id,
    dedupeKey,
    idempotencyKey,
  };
}

/**
 * Cancels pending WAITLIST_OFFER outbox items for inactive/expired/declined/cancelled offers
 * and best-effort deletes their staged Redis delivery secrets.
 */
export async function cancelPendingWaitlistOfferEmails(
  offerIds: string[],
  reasonCode: string,
  reasonMessage: string,
  tx?: Prisma.TransactionClient
): Promise<string[]> {
  if (offerIds.length === 0) return [];
  const dedupeKeys = Array.from(new Set(offerIds)).map(buildWaitlistOfferDedupeKey);
  const db = tx ?? prisma;

  const pendingItems = await db.emailOutbox.findMany({
    where: {
      type: EmailOutboxType.WAITLIST_OFFER,
      dedupeKey: { in: dedupeKeys },
      status: EmailOutboxStatus.PENDING,
    },
    select: { id: true },
  });

  if (pendingItems.length === 0) {
    return [];
  }

  const outboxIds = pendingItems.map((p) => p.id);
  await db.emailOutbox.updateMany({
    where: {
      id: { in: outboxIds },
      status: EmailOutboxStatus.PENDING,
    },
    data: {
      status: EmailOutboxStatus.CANCELLED,
      lastErrorCode: reasonCode,
      lastErrorMessage: reasonMessage,
    },
  });

  const deliveryKeys = outboxIds.map((id) => `${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${id}`);
  if (!tx) {
    try {
      await getRedisClient().del(...deliveryKeys);
    } catch {
      // Best-effort cleanup; Redis TTL bounds lifetime cleanly
    }
  }
  return deliveryKeys;
}

/**
 * Enqueues a durable PASSWORD_RESET EmailOutbox record inside the caller's PostgreSQL
 * transaction. Intentionally excludes any raw token or reset URL from the snapshot.
 */
export async function enqueuePasswordResetEmail(
  tx: Prisma.TransactionClient,
  params: {
    outboxId?: string;
    passwordResetTokenId: string;
    recipientEmail: string;
    recipientName: string;
    expiresInMinutes: number;
    expiresAt: Date;
    clientOrigin?: string | null;
    fromEmail?: string | null;
  }
): Promise<{ outboxId: string; dedupeKey: string; idempotencyKey: string }> {
  const dedupeKey = buildPasswordResetDedupeKey(params.passwordResetTokenId);
  const idempotencyKey = buildPasswordResetIdempotencyKey(params.passwordResetTokenId);
  const resolvedFromEmail =
    (typeof params.fromEmail === 'string'
      ? params.fromEmail.replace(/[\r\n]+/g, ' ').trim().replace(/^["']+|["']+$/g, '').trim()
      : '') || resolveEmailFrom();

  const snapshot: PasswordResetContentSnapshot = {
    templateVersion: PASSWORD_RESET_TEMPLATE_VERSION,
    clientOrigin: normalizeClientOrigin(params.clientOrigin),
    fromEmail: resolvedFromEmail,
    recipientName: params.recipientName,
    passwordResetTokenId: params.passwordResetTokenId,
    expiresInMinutes: params.expiresInMinutes,
    expiresAtIso: params.expiresAt.toISOString(),
  };

  const created = await tx.emailOutbox.create({
    data: {
      ...(params.outboxId ? { id: params.outboxId } : {}),
      dedupeKey,
      type: EmailOutboxType.PASSWORD_RESET,
      status: EmailOutboxStatus.PENDING,
      orderId: null,
      recipientEmail: normalizeEmail(params.recipientEmail),
      idempotencyKey,
      templateVersion: snapshot.templateVersion,
      contentSnapshot: snapshot as unknown as Prisma.InputJsonValue,
      attempts: 0,
      maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
      nextAttemptAt: new Date(),
    },
    select: { id: true },
  });

  return {
    outboxId: created.id,
    dedupeKey,
    idempotencyKey,
  };
}

export function buildLatePaymentRefundConfirmedDedupeKey(orderRefundId: string): string {
  return `late_payment_refund_confirmed:${orderRefundId}`;
}

export function buildLatePaymentRefundConfirmedIdempotencyKey(orderRefundId: string): string {
  return `late-payment-refund-confirmed:${orderRefundId}`;
}

export function buildLatePaymentRefundManualReviewDedupeKey(orderRefundId: string): string {
  return `late_payment_refund_manual_review:${orderRefundId}`;
}

export function buildLatePaymentRefundManualReviewIdempotencyKey(orderRefundId: string): string {
  return `late-payment-refund-manual-review:${orderRefundId}`;
}

export async function enqueueLatePaymentRefundEmail(
  tx: Prisma.TransactionClient,
  params: {
    kind: LatePaymentRefundNotificationKind;
    orderRefundId: string;
    orderId: string | null;
    recipientEmail: string;
    snapshot: Omit<LatePaymentRefundContentSnapshot, 'templateVersion' | 'fromEmail'> & {
      fromEmail?: string;
    };
  }
): Promise<{ enqueued: boolean; dedupeKey: string; idempotencyKey: string }> {
  const dedupeKey =
    params.kind === 'CONFIRMED'
      ? buildLatePaymentRefundConfirmedDedupeKey(params.orderRefundId)
      : buildLatePaymentRefundManualReviewDedupeKey(params.orderRefundId);
  const idempotencyKey =
    params.kind === 'CONFIRMED'
      ? buildLatePaymentRefundConfirmedIdempotencyKey(params.orderRefundId)
      : buildLatePaymentRefundManualReviewIdempotencyKey(params.orderRefundId);
  const type =
    params.kind === 'CONFIRMED'
      ? EmailOutboxType.LATE_PAYMENT_REFUND_CONFIRMED
      : EmailOutboxType.LATE_PAYMENT_REFUND_MANUAL_REVIEW;

  const fullSnapshot: LatePaymentRefundContentSnapshot = {
    templateVersion: LATE_PAYMENT_REFUND_TEMPLATE_VERSION,
    orderRefundId: params.snapshot.orderRefundId,
    fromEmail: params.snapshot.fromEmail || resolveEmailFrom(),
    orderNumber: params.snapshot.orderNumber,
    refundAmountInCents: params.snapshot.refundAmountInCents,
    currency: params.snapshot.currency.toUpperCase(),
    buyerName: params.snapshot.buyerName,
    eventTitle: params.snapshot.eventTitle,
    stripeRefundId: params.snapshot.stripeRefundId ?? null,
    confirmedAtIso: params.snapshot.confirmedAtIso ?? null,
    reasonSummary: params.snapshot.reasonSummary,
  };

  const result = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey,
        type,
        status: EmailOutboxStatus.PENDING,
        orderId: params.orderId,
        recipientEmail: normalizeEmail(params.recipientEmail),
        idempotencyKey,
        templateVersion: fullSnapshot.templateVersion,
        contentSnapshot: fullSnapshot as unknown as Prisma.InputJsonValue,
        attempts: 0,
        maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
        nextAttemptAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

    return {
      enqueued: result.count > 0,
      dedupeKey,
      idempotencyKey,
    };
}

export function buildBuyerRefundConfirmedDedupeKey(orderRefundId: string): string {
  return `buyer_refund_confirmed:${orderRefundId}`;
}

export function buildBuyerRefundConfirmedIdempotencyKey(orderRefundId: string): string {
  return `buyer-refund-confirmed:${orderRefundId}`;
}

export function buildBuyerRefundManualReviewDedupeKey(orderRefundId: string): string {
  return `buyer_refund_manual_review:${orderRefundId}`;
}

export function buildBuyerRefundManualReviewIdempotencyKey(orderRefundId: string): string {
  return `buyer-refund-manual-review:${orderRefundId}`;
}

export async function enqueueBuyerRefundEmail(
  tx: Prisma.TransactionClient,
  params: {
    kind: BuyerRefundNotificationKind;
    orderRefundId: string;
    orderId: string | null;
    recipientEmail: string;
    snapshot: Omit<BuyerRefundContentSnapshot, 'templateVersion' | 'fromEmail'> & {
      fromEmail?: string;
    };
  }
): Promise<{ enqueued: boolean; dedupeKey: string; idempotencyKey: string }> {
  const dedupeKey =
    params.kind === 'CONFIRMED'
      ? buildBuyerRefundConfirmedDedupeKey(params.orderRefundId)
      : buildBuyerRefundManualReviewDedupeKey(params.orderRefundId);
  const idempotencyKey =
    params.kind === 'CONFIRMED'
      ? buildBuyerRefundConfirmedIdempotencyKey(params.orderRefundId)
      : buildBuyerRefundManualReviewIdempotencyKey(params.orderRefundId);
  const type =
    params.kind === 'CONFIRMED'
      ? EmailOutboxType.BUYER_REFUND_CONFIRMED
      : EmailOutboxType.BUYER_REFUND_MANUAL_REVIEW;

  const fullSnapshot: BuyerRefundContentSnapshot = {
    templateVersion: BUYER_REFUND_TEMPLATE_VERSION,
    orderRefundId: params.snapshot.orderRefundId,
    fromEmail: params.snapshot.fromEmail || resolveEmailFrom(),
    orderNumber: params.snapshot.orderNumber,
    refundAmountInCents: params.snapshot.refundAmountInCents,
    currency: params.snapshot.currency.toUpperCase(),
    buyerName: params.snapshot.buyerName,
    eventTitle: params.snapshot.eventTitle,
    ticketCount: params.snapshot.ticketCount,
    isPartialRefund: Boolean(params.snapshot.isPartialRefund),
    stripeRefundId: params.snapshot.stripeRefundId ?? null,
    confirmedAtIso: params.snapshot.confirmedAtIso ?? null,
    reasonSummary: params.snapshot.reasonSummary,
  };

  const result = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey,
        type,
        status: EmailOutboxStatus.PENDING,
        orderId: params.orderId,
        recipientEmail: normalizeEmail(params.recipientEmail),
        idempotencyKey,
        templateVersion: fullSnapshot.templateVersion,
        contentSnapshot: fullSnapshot as unknown as Prisma.InputJsonValue,
        attempts: 0,
        maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
        nextAttemptAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

  return {
    enqueued: result.count > 0,
    dedupeKey,
    idempotencyKey,
  };
}

/**
 * Builds the immutable fulfillment-time snapshot stored in EmailOutbox.contentSnapshot.
 * Intentionally excludes orderAccessToken and individual ticket QR tokens so secrets are
 * never duplicated into outbox JSON payloads.
 */
export function buildOrderConfirmationSnapshot(
  order: OrderSnapshotSource,
  clientOrigin?: string | null,
  fromEmail?: string | null
): OrderConfirmationContentSnapshot {
  const items: OrderConfirmationSnapshotItem[] = order.items.map((item) => ({
    tierName: item.ticketTier.name,
    quantity: item.quantity,
    unitPriceInCents: item.unitPriceInCents,
    subtotalInCents: item.subtotalInCents,
    currency: (item.ticketTier.currency || order.currency || 'USD').toUpperCase(),
    validityStartAtIso: item.ticketTier.validityStartAt
      ? item.ticketTier.validityStartAt.toISOString()
      : null,
    validityEndAtIso: item.ticketTier.validityEndAt
      ? item.ticketTier.validityEndAt.toISOString()
      : null,
  }));

  const totalTickets = items.reduce((sum, item) => sum + item.quantity, 0);
  const organizerName =
    order.event.organizer?.organizer?.displayName ||
    order.event.organizer?.name ||
    'Outside.vip';

  const resolvedFromEmail =
    (typeof fromEmail === 'string'
      ? fromEmail.replace(/[\r\n]+/g, ' ').trim().replace(/^["']+|["']+$/g, '').trim()
      : '') || resolveEmailFrom();

  return {
    templateVersion: ORDER_CONFIRMATION_TEMPLATE_VERSION,
    clientOrigin: normalizeClientOrigin(clientOrigin),
    fromEmail: resolvedFromEmail,
    orderNumber: order.orderNumber,
    purchaseDateIso: order.createdAt.toISOString(),
    totalInCents: order.totalInCents,
    currency: (order.currency || 'USD').toUpperCase(),
    buyerName: order.customerName,
    eventTitle: order.event.title,
    eventStartAtIso: order.event.startAt.toISOString(),
    eventEndAtIso: order.event.endAt ? order.event.endAt.toISOString() : null,
    eventTimezone: order.event.timezone || 'UTC',
    venueName: order.event.venueName,
    venueAddress: order.event.venueAddress,
    city: order.event.city,
    country: order.event.country,
    organizerName,
    totalTickets,
    items,
    ...(order.isComplimentary
      ? {
          isComplimentary: true,
          complimentaryNote: order.complimentaryNote?.trim() || null,
        }
      : {}),
  };
}

/**
 * Computes retry delay (ms) with ±20% jitter for a completed attempt count (1-based).
 */
export function computeNextRetryDelayMs(
  completedAttempt: number,
  randomFn: () => number = Math.random
): number {
  const idx = Math.max(
    0,
    Math.min(completedAttempt - 1, EMAIL_OUTBOX_RETRY_DELAYS_MS.length - 1)
  );
  const baseMs = EMAIL_OUTBOX_RETRY_DELAYS_MS[idx];
  const clampedRandom = Math.max(0, Math.min(1, randomFn()));
  const jitterFactor = 0.8 + clampedRandom * 0.4; // [0.8, 1.2]
  return Math.max(1_000, Math.round(baseMs * jitterFactor));
}

/**
 * Classifies email dispatch errors for durable outbox handling:
 * - Missing RESEND_API_KEY and HTTP 401/403 => CONFIG_FAILURE (permanent, immediate alert)
 * - HTTP 409 payload mismatch => PAYLOAD_CONFLICT (permanent implementation error, immediate alert)
 * - HTTP 400/422 => PERMANENT (invalid recipient or rejected payload)
 * - HTTP 409 concurrent identical request, HTTP 429, HTTP 5xx, network, timeout => RETRY
 */
export function classifyOutboxFailure(
  error: unknown,
  sensitiveValues: string[] = []
): OutboxFailureClassification {
  if (error instanceof EmailDeliveryError) {
    const safeMsg = sanitizeEmailLogMessage(
      error.providerDetail || error.message,
      sensitiveValues
    );

    if (
      error.code === 'EMAIL_SERVICE_UNCONFIGURED' ||
      error.code === 'EMAIL_PROVIDER_AUTH_FAILED' ||
      error.providerStatusCode === 401 ||
      error.providerStatusCode === 403
    ) {
      return {
        disposition: 'CONFIG_FAILURE',
        code: error.code || 'EMAIL_PROVIDER_AUTH_FAILED',
        message: safeMsg,
      };
    }

    if (error.code === 'EMAIL_IDEMPOTENCY_PAYLOAD_CONFLICT') {
      return {
        disposition: 'PAYLOAD_CONFLICT',
        code: 'EMAIL_IDEMPOTENCY_PAYLOAD_CONFLICT',
        message: safeMsg,
      };
    }

    if (error.code === 'EMAIL_IDEMPOTENCY_CONCURRENT') {
      return {
        disposition: 'RETRY',
        code: 'EMAIL_IDEMPOTENCY_CONCURRENT',
        message: safeMsg,
      };
    }

    if (error.code === 'EMAIL_PROVIDER_RATE_LIMITED' || error.providerStatusCode === 429) {
      return {
        disposition: 'RETRY',
        code: 'EMAIL_PROVIDER_RATE_LIMITED',
        message: safeMsg,
      };
    }

    if (
      error.providerStatusCode === 400 ||
      error.providerStatusCode === 422 ||
      error.code === 'EMAIL_DELIVERY_REJECTED'
    ) {
      return {
        disposition: 'PERMANENT',
        code: error.code || 'EMAIL_DELIVERY_REJECTED',
        message: safeMsg,
      };
    }

    if (
      error.retryable ||
      error.timedOut ||
      (error.providerStatusCode !== null && error.providerStatusCode >= 500) ||
      error.code === 'EMAIL_DELIVERY_TIMEOUT' ||
      error.code === 'EMAIL_NETWORK_ERROR' ||
      error.code === 'EMAIL_PROVIDER_UNAVAILABLE' ||
      error.code === 'EMAIL_INVALID_PROVIDER_RESPONSE'
    ) {
      return {
        disposition: 'RETRY',
        code: error.code || 'EMAIL_TRANSIENT_ERROR',
        message: safeMsg,
      };
    }

    return {
      disposition: 'PERMANENT',
      code: error.code || 'EMAIL_DELIVERY_FAILED',
      message: safeMsg,
    };
  }

  const rawMessage = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  return {
    disposition: 'RETRY',
    code: 'EMAIL_UNEXPECTED_ERROR',
    message: sanitizeEmailLogMessage(rawMessage, sensitiveValues),
  };
}

/**
 * Idempotently inserts the durable ORDER_CONFIRMATION outbox row inside the caller's
 * PostgreSQL fulfillment transaction. Never performs external HTTP calls.
 */
export async function enqueueOrderConfirmationEmail(
  tx: Prisma.TransactionClient,
  order: OrderSnapshotSource
): Promise<{ enqueued: boolean; dedupeKey: string; idempotencyKey: string }> {
  const dedupeKey = buildOrderConfirmationDedupeKey(order.id);
  const idempotencyKey = buildOrderConfirmationIdempotencyKey(order.id);
  const snapshot = buildOrderConfirmationSnapshot(order);

  const result = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey,
        type: EmailOutboxType.ORDER_CONFIRMATION,
        status: EmailOutboxStatus.PENDING,
        orderId: order.id,
        recipientEmail: normalizeEmail(order.customerEmail),
        idempotencyKey,
        templateVersion: snapshot.templateVersion,
        contentSnapshot: snapshot as unknown as Prisma.InputJsonValue,
        attempts: 0,
        maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
        nextAttemptAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

  return {
    enqueued: result.count > 0,
    dedupeKey,
    idempotencyKey,
  };
}

/**
 * Enqueues a durable ticket-recovery ORDER_CONFIRMATION EmailOutbox row inside
 * the caller's transaction. Never stores bearer tokens or QR tokens inside snapshots.
 */
export async function enqueueOrderConfirmationRecoveryEmail(
  tx: Prisma.TransactionClient,
  params: {
    orderId: string;
    recipientEmail: string;
    dedupeKey: string;
    idempotencyKey: string;
    snapshot: OrderConfirmationContentSnapshot;
  }
): Promise<{ enqueued: boolean; outboxId: string | null }> {
  const result = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey: params.dedupeKey,
        type: EmailOutboxType.ORDER_CONFIRMATION,
        status: EmailOutboxStatus.PENDING,
        orderId: params.orderId,
        recipientEmail: normalizeEmail(params.recipientEmail),
        idempotencyKey: params.idempotencyKey,
        templateVersion: params.snapshot.templateVersion,
        contentSnapshot: params.snapshot as unknown as Prisma.InputJsonValue,
        attempts: 0,
        maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
        nextAttemptAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

  const row = await tx.emailOutbox.findUnique({
    where: { dedupeKey: params.dedupeKey },
    select: { id: true },
  });

  return {
    enqueued: result.count > 0,
    outboxId: row?.id ?? null,
  };
}

export function buildEventCancelledBuyerDedupeKey(eventId: string, orderId: string): string {
  return `event_cancelled_buyer:${eventId}:${orderId}`;
}

export function buildEventCancelledBuyerIdempotencyKey(eventId: string, orderId: string): string {
  return `event-cancelled-buyer:${eventId}:${orderId}`;
}

export function buildEventCancelledOrganizerDedupeKey(eventId: string): string {
  return `event_cancelled_organizer:${eventId}`;
}

export function buildEventCancelledOrganizerIdempotencyKey(eventId: string): string {
  return `event-cancelled-organizer:${eventId}`;
}

function buildTicketCancelledBatchDigest(
  orderId: string,
  recipientEmail: string,
  cancelledTicketIds: string[]
): string {
  const normalizedRecipient = normalizeEmail(recipientEmail);
  const sortedIds = Array.from(new Set(cancelledTicketIds)).sort();
  return crypto
    .createHash('sha256')
    .update(`ticket_cancelled_v1:${orderId}:${normalizedRecipient}:${sortedIds.join(',')}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

export function buildTicketCancelledDedupeKey(
  orderId: string,
  recipientEmail: string,
  cancelledTicketIds: string[]
): string {
  return `ticket_cancelled:${orderId}:${buildTicketCancelledBatchDigest(orderId, recipientEmail, cancelledTicketIds)}`;
}

export function buildTicketCancelledIdempotencyKey(
  orderId: string,
  recipientEmail: string,
  cancelledTicketIds: string[]
): string {
  return `ticket-cancelled:${orderId}:${buildTicketCancelledBatchDigest(orderId, recipientEmail, cancelledTicketIds)}`;
}

/**
 * Enqueues a durable TICKET_CANCELLED EmailOutbox notification inside the caller's
 * PostgreSQL transaction for locally cancelled free/complimentary tickets.
 * Uses deterministic per-(orderId, recipient, cancelledTicketIds) deduplication.
 */
export async function enqueueTicketCancelledEmail(
  tx: Prisma.TransactionClient,
  params: {
    eventId: string;
    orderId: string;
    recipientEmail: string;
    cancelledTicketIds: string[];
    snapshot: Omit<
      TicketCancelledContentSnapshot,
      'templateVersion' | 'fromEmail' | 'eventId' | 'orderId'
    > & {
      fromEmail?: string;
    };
  }
): Promise<{ enqueued: boolean; dedupeKey: string; idempotencyKey: string }> {
  const normalizedRecipient = normalizeEmail(params.recipientEmail);
  const dedupeKey = buildTicketCancelledDedupeKey(
    params.orderId,
    normalizedRecipient,
    params.cancelledTicketIds
  );
  const idempotencyKey = buildTicketCancelledIdempotencyKey(
    params.orderId,
    normalizedRecipient,
    params.cancelledTicketIds
  );

  const fullSnapshot: TicketCancelledContentSnapshot = {
    templateVersion: TICKET_CANCELLED_TEMPLATE_VERSION,
    eventId: params.eventId,
    orderId: params.orderId,
    fromEmail: params.snapshot.fromEmail || resolveEmailFrom(),
    orderNumber: params.snapshot.orderNumber,
    recipientName: params.snapshot.recipientName,
    eventTitle: params.snapshot.eventTitle,
    eventStartAtIso: params.snapshot.eventStartAtIso ?? null,
    eventTimezone: params.snapshot.eventTimezone ?? null,
    venueName: params.snapshot.venueName ?? null,
    cancelledQuantity: Math.max(1, params.snapshot.cancelledQuantity),
    isPartialCancellation: Boolean(params.snapshot.isPartialCancellation),
    recipientRemainingActiveCount: Math.max(0, params.snapshot.recipientRemainingActiveCount),
    orderRemainingActiveCount: Math.max(0, params.snapshot.orderRemainingActiveCount),
    isComplimentary: Boolean(params.snapshot.isComplimentary),
    cancellationReason: params.snapshot.cancellationReason ?? null,
    cancelledAtIso: params.snapshot.cancelledAtIso,
    items: params.snapshot.items,
  };

  const result = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey,
        type: EmailOutboxType.TICKET_CANCELLED,
        status: EmailOutboxStatus.PENDING,
        orderId: params.orderId,
        eventId: params.eventId,
        recipientEmail: normalizedRecipient,
        idempotencyKey,
        templateVersion: fullSnapshot.templateVersion,
        contentSnapshot: fullSnapshot as unknown as Prisma.InputJsonValue,
        attempts: 0,
        maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
        nextAttemptAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

  return {
    enqueued: result.count > 0,
    dedupeKey,
    idempotencyKey,
  };
}

export async function enqueueEventCancelledBuyerEmail(
  tx: Prisma.TransactionClient,
  params: {
    eventId: string;
    orderId: string;
    recipientEmail: string;
    snapshot: Omit<
      EventCancelledBuyerContentSnapshot,
      'templateVersion' | 'fromEmail' | 'eventId' | 'orderId'
    > & {
      fromEmail?: string;
    };
  }
): Promise<{ enqueued: boolean; dedupeKey: string; idempotencyKey: string }> {
  const dedupeKey = buildEventCancelledBuyerDedupeKey(params.eventId, params.orderId);
  const idempotencyKey = buildEventCancelledBuyerIdempotencyKey(params.eventId, params.orderId);

  const fullSnapshot: EventCancelledBuyerContentSnapshot = {
    templateVersion: EVENT_CANCELLED_TEMPLATE_VERSION,
    eventId: params.eventId,
    orderId: params.orderId,
    fromEmail: params.snapshot.fromEmail || resolveEmailFrom(),
    orderNumber: params.snapshot.orderNumber,
    buyerName: params.snapshot.buyerName,
    eventTitle: params.snapshot.eventTitle,
    eventStartAtIso: params.snapshot.eventStartAtIso ?? null,
    cancelledAtIso: params.snapshot.cancelledAtIso,
    cancellationReason: params.snapshot.cancellationReason,
    ticketCount: Math.max(1, params.snapshot.ticketCount),
    orderTotalInCents: Math.max(0, params.snapshot.orderTotalInCents),
    currency: (params.snapshot.currency || 'USD').toUpperCase(),
  };

  const result = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey,
        type: EmailOutboxType.EVENT_CANCELLED_BUYER,
        status: EmailOutboxStatus.PENDING,
        orderId: params.orderId,
        recipientEmail: normalizeEmail(params.recipientEmail),
        idempotencyKey,
        templateVersion: fullSnapshot.templateVersion,
        contentSnapshot: fullSnapshot as unknown as Prisma.InputJsonValue,
        attempts: 0,
        maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
        nextAttemptAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

  return {
    enqueued: result.count > 0,
    dedupeKey,
    idempotencyKey,
  };
}

export async function enqueueEventCancelledOrganizerEmail(
  tx: Prisma.TransactionClient,
  params: {
    eventId: string;
    recipientEmail: string;
    snapshot: Omit<
      EventCancelledOrganizerContentSnapshot,
      'templateVersion' | 'fromEmail' | 'eventId'
    > & {
      fromEmail?: string;
    };
  }
): Promise<{ enqueued: boolean; dedupeKey: string; idempotencyKey: string }> {
  const dedupeKey = buildEventCancelledOrganizerDedupeKey(params.eventId);
  const idempotencyKey = buildEventCancelledOrganizerIdempotencyKey(params.eventId);

  const fullSnapshot: EventCancelledOrganizerContentSnapshot = {
    templateVersion: EVENT_CANCELLED_TEMPLATE_VERSION,
    eventId: params.eventId,
    fromEmail: params.snapshot.fromEmail || resolveEmailFrom(),
    organizerName: params.snapshot.organizerName,
    eventTitle: params.snapshot.eventTitle,
    eventStartAtIso: params.snapshot.eventStartAtIso ?? null,
    cancelledAtIso: params.snapshot.cancelledAtIso,
    actorEmail: params.snapshot.actorEmail,
    cancellationReason: params.snapshot.cancellationReason,
    affectedOrdersCount: Math.max(0, params.snapshot.affectedOrdersCount),
    cancelledPendingOrdersCount: Math.max(0, params.snapshot.cancelledPendingOrdersCount),
  };

  const result = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey,
        type: EmailOutboxType.EVENT_CANCELLED_ORGANIZER,
        status: EmailOutboxStatus.PENDING,
        orderId: null,
        recipientEmail: normalizeEmail(params.recipientEmail),
        idempotencyKey,
        templateVersion: fullSnapshot.templateVersion,
        contentSnapshot: fullSnapshot as unknown as Prisma.InputJsonValue,
        attempts: 0,
        maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
        nextAttemptAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

  return {
    enqueued: result.count > 0,
    dedupeKey,
    idempotencyKey,
  };
}

function isValidEventCancelledBuyerSnapshot(
  raw: unknown
): raw is EventCancelledBuyerContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    c.templateVersion === EVENT_CANCELLED_TEMPLATE_VERSION &&
    typeof c.eventId === 'string' &&
    typeof c.orderId === 'string' &&
    typeof c.fromEmail === 'string' &&
    typeof c.orderNumber === 'string' &&
    typeof c.buyerName === 'string' &&
    typeof c.eventTitle === 'string' &&
    typeof c.cancelledAtIso === 'string' &&
    typeof c.cancellationReason === 'string' &&
    typeof c.ticketCount === 'number' &&
    typeof c.orderTotalInCents === 'number' &&
    typeof c.currency === 'string'
  );
}

function isValidEventCancelledOrganizerSnapshot(
  raw: unknown
): raw is EventCancelledOrganizerContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    c.templateVersion === EVENT_CANCELLED_TEMPLATE_VERSION &&
    typeof c.eventId === 'string' &&
    typeof c.fromEmail === 'string' &&
    typeof c.organizerName === 'string' &&
    typeof c.eventTitle === 'string' &&
    typeof c.cancelledAtIso === 'string' &&
    typeof c.actorEmail === 'string' &&
    typeof c.cancellationReason === 'string' &&
    typeof c.affectedOrdersCount === 'number' &&
    typeof c.cancelledPendingOrdersCount === 'number'
  );
}

function isValidOrderConfirmationSnapshot(
  raw: unknown
): raw is OrderConfirmationContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  if (
    candidate.templateVersion !== ORDER_CONFIRMATION_TEMPLATE_VERSION ||
    typeof candidate.clientOrigin !== 'string' ||
    candidate.clientOrigin.trim().length === 0 ||
    typeof candidate.fromEmail !== 'string' ||
    candidate.fromEmail.trim().length === 0 ||
    typeof candidate.orderNumber !== 'string' ||
    candidate.orderNumber.length === 0 ||
    typeof candidate.eventTitle !== 'string' ||
    typeof candidate.purchaseDateIso !== 'string' ||
    typeof candidate.totalInCents !== 'number' ||
    typeof candidate.currency !== 'string' ||
    !Array.isArray(candidate.items)
  ) {
    return false;
  }
  try {
    normalizeClientOrigin(candidate.clientOrigin);
    return true;
  } catch {
    return false;
  }
}

function isValidLatePaymentRefundSnapshot(
  raw: unknown
): raw is LatePaymentRefundContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  return (
    candidate.templateVersion === LATE_PAYMENT_REFUND_TEMPLATE_VERSION &&
    typeof candidate.orderRefundId === 'string' &&
    candidate.orderRefundId.length > 0 &&
    typeof candidate.fromEmail === 'string' &&
    candidate.fromEmail.trim().length > 0 &&
    typeof candidate.orderNumber === 'string' &&
    candidate.orderNumber.length > 0 &&
    typeof candidate.refundAmountInCents === 'number' &&
    typeof candidate.currency === 'string' &&
    typeof candidate.buyerName === 'string' &&
    typeof candidate.eventTitle === 'string' &&
    typeof candidate.reasonSummary === 'string'
  );
}

function isValidBuyerRefundSnapshot(
  raw: unknown
): raw is BuyerRefundContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  return (
    candidate.templateVersion === BUYER_REFUND_TEMPLATE_VERSION &&
    typeof candidate.orderRefundId === 'string' &&
    candidate.orderRefundId.length > 0 &&
    typeof candidate.fromEmail === 'string' &&
    candidate.fromEmail.trim().length > 0 &&
    typeof candidate.orderNumber === 'string' &&
    candidate.orderNumber.length > 0 &&
    typeof candidate.refundAmountInCents === 'number' &&
    typeof candidate.currency === 'string' &&
    typeof candidate.buyerName === 'string' &&
    typeof candidate.eventTitle === 'string' &&
    typeof candidate.ticketCount === 'number' &&
    typeof candidate.reasonSummary === 'string'
  );
}

export function buildPreLaunchConfirmationDedupeKey(entryId: string): string {
  return `pre_launch_confirmation:${entryId}`;
}

export function buildPreLaunchConfirmationIdempotencyKey(entryId: string): string {
  return `pre-launch-confirmation:${entryId}`;
}

export function buildPreLaunchTicketsLiveDedupeKey(eventId: string, entryId: string): string {
  return `pre_launch_tickets_live:${eventId}:${entryId}`;
}

export function buildPreLaunchTicketsLiveIdempotencyKey(
  eventId: string,
  entryId: string
): string {
  return `pre-launch-tickets-live:${eventId}:${entryId}`;
}

export async function enqueuePreLaunchConfirmationEmail(
  tx: Prisma.TransactionClient,
  params: {
    eventId: string;
    entryId: string;
    recipientEmail: string;
    recipientName: string;
    eventTitle: string;
    eventSlug: string;
    eventStartAtIso: string | null;
    eventTimezone: string;
    venueName: string;
    city: string;
    organizerName: string;
    fromEmail?: string | null;
  }
): Promise<{ enqueued: boolean; dedupeKey: string; idempotencyKey: string }> {
  const dedupeKey = buildPreLaunchConfirmationDedupeKey(params.entryId);
  const idempotencyKey = buildPreLaunchConfirmationIdempotencyKey(params.entryId);
  const resolvedFromEmail =
    (typeof params.fromEmail === 'string'
      ? params.fromEmail.replace(/[\r\n]+/g, ' ').trim().replace(/^["']+|["']+$/g, '').trim()
      : '') || resolveEmailFrom();

  // S-1: Always anchor outbound email URLs to server-configured canonical env.CLIENT_URL.
  const snapshot: PreLaunchConfirmationContentSnapshot = {
    templateVersion: PRE_LAUNCH_CONFIRMATION_TEMPLATE_VERSION,
    eventId: params.eventId,
    entryId: params.entryId,
    clientOrigin: normalizeClientOrigin(),
    fromEmail: resolvedFromEmail,
    recipientName: params.recipientName,
    eventTitle: params.eventTitle,
    eventSlug: params.eventSlug,
    eventStartAtIso: params.eventStartAtIso,
    eventTimezone: params.eventTimezone || 'UTC',
    venueName: params.venueName,
    city: params.city,
    organizerName: params.organizerName,
  };

  const result = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey,
        type: EmailOutboxType.PRE_LAUNCH_CONFIRMATION,
        status: EmailOutboxStatus.PENDING,
        orderId: null,
        eventId: params.eventId,
        preLaunchEntryId: params.entryId,
        recipientEmail: normalizeEmail(params.recipientEmail),
        idempotencyKey,
        templateVersion: snapshot.templateVersion,
        contentSnapshot: snapshot as unknown as Prisma.InputJsonValue,
        attempts: 0,
        maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
        nextAttemptAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

  return {
    enqueued: result.count > 0,
    dedupeKey,
    idempotencyKey,
  };
}

export async function enqueuePreLaunchTicketsLiveEmails(
  db: Pick<Prisma.TransactionClient, 'emailOutbox'>,
  params: {
    eventId: string;
    eventTitle: string;
    eventSlug: string;
    eventStartAtIso: string | null;
    eventTimezone: string;
    venueName: string;
    city: string;
    organizerName: string;
    fromEmail?: string | null;
    entries: Array<{
      id: string;
      fullName: string;
      email: string;
    }>;
  }
): Promise<{ enqueuedCount: number }> {
  if (params.entries.length === 0) {
    return { enqueuedCount: 0 };
  }

  // S-1: Always anchor outbound email URLs to server-configured canonical env.CLIENT_URL.
  const normalizedOrigin = normalizeClientOrigin();
  const resolvedFromEmail =
    (typeof params.fromEmail === 'string'
      ? params.fromEmail.replace(/[\r\n]+/g, ' ').trim().replace(/^["']+|["']+$/g, '').trim()
      : '') || resolveEmailFrom();
  const now = new Date();

  const rows = params.entries.map((entry) => {
    const snapshot: PreLaunchTicketsLiveContentSnapshot = {
      templateVersion: PRE_LAUNCH_TICKETS_LIVE_TEMPLATE_VERSION,
      eventId: params.eventId,
      entryId: entry.id,
      clientOrigin: normalizedOrigin,
      fromEmail: resolvedFromEmail,
      recipientName: entry.fullName,
      eventTitle: params.eventTitle,
      eventSlug: params.eventSlug,
      eventStartAtIso: params.eventStartAtIso,
      eventTimezone: params.eventTimezone || 'UTC',
      venueName: params.venueName,
      city: params.city,
      organizerName: params.organizerName,
    };

    return {
      dedupeKey: buildPreLaunchTicketsLiveDedupeKey(params.eventId, entry.id),
      type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
      status: EmailOutboxStatus.PENDING,
      orderId: null,
      eventId: params.eventId,
      preLaunchEntryId: entry.id,
      recipientEmail: normalizeEmail(entry.email),
      idempotencyKey: buildPreLaunchTicketsLiveIdempotencyKey(params.eventId, entry.id),
      templateVersion: snapshot.templateVersion,
      contentSnapshot: snapshot as unknown as Prisma.InputJsonValue,
      attempts: 0,
      maxAttempts: EMAIL_OUTBOX_MAX_ATTEMPTS,
      nextAttemptAt: now,
    };
  });

  const result = await db.emailOutbox.createMany({
    data: rows,
    skipDuplicates: true,
  });

  return { enqueuedCount: result.count };
}

/**
 * Cancels PENDING pre-launch outbox emails for the specified event IDs.
 * Never alters SENT records so previously delivered emails remain recorded as SENT.
 */
export async function cancelPendingPreLaunchEmailsForEventIds(
  tx: Prisma.TransactionClient,
  eventIds: string[],
  options?: {
    types?: EmailOutboxType[];
    code?: string;
    message?: string;
  }
): Promise<number> {
  const uniqueIds = Array.from(new Set(eventIds.filter(Boolean)));
  if (uniqueIds.length === 0) return 0;

  const types = options?.types ?? [EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE];
  const result = await tx.emailOutbox.updateMany({
    where: {
      eventId: { in: uniqueIds },
      type: { in: types },
      status: EmailOutboxStatus.PENDING,
    },
    data: {
      status: EmailOutboxStatus.CANCELLED,
      lockedBy: null,
      lockedUntil: null,
      lastErrorCode: options?.code ?? 'EVENT_STATE_CHANGED',
      lastErrorMessage:
        options?.message ??
        'Cancelled pending pre-launch notification because event state changed.',
    },
  });

  return result.count;
}

/**
 * Cancels PENDING pre-launch outbox emails for a specific registration entry (e.g. on unsubscribe).
 * Preserves previously SENT records untouched.
 */
export async function cancelPendingPreLaunchEmailsForEntryId(
  tx: Prisma.TransactionClient,
  entryId: string,
  reason = 'Registration was unsubscribed before email dispatch.'
): Promise<number> {
  const result = await tx.emailOutbox.updateMany({
    where: {
      preLaunchEntryId: entryId,
      type: {
        in: [
          EmailOutboxType.PRE_LAUNCH_CONFIRMATION,
          EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
        ],
      },
      status: EmailOutboxStatus.PENDING,
    },
    data: {
      status: EmailOutboxStatus.CANCELLED,
      lockedBy: null,
      lockedUntil: null,
      lastErrorCode: 'ENTRY_UNSUBSCRIBED',
      lastErrorMessage: reason,
    },
  });

  return result.count;
}

function isValidPreLaunchContentSnapshot(
  raw: unknown,
  expectedTemplateVersion: number = PRE_LAUNCH_CONFIRMATION_TEMPLATE_VERSION
): raw is PreLaunchConfirmationContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  if (
    c.templateVersion !== expectedTemplateVersion ||
    typeof c.eventId !== 'string' ||
    c.eventId.length === 0 ||
    typeof c.entryId !== 'string' ||
    c.entryId.length === 0 ||
    typeof c.clientOrigin !== 'string' ||
    c.clientOrigin.trim().length === 0 ||
    typeof c.fromEmail !== 'string' ||
    c.fromEmail.trim().length === 0 ||
    typeof c.recipientName !== 'string' ||
    typeof c.eventTitle !== 'string' ||
    c.eventTitle.length === 0 ||
    typeof c.eventSlug !== 'string' ||
    c.eventSlug.length === 0
  ) {
    return false;
  }

  try {
    normalizeClientOrigin(c.clientOrigin);
    return true;
  } catch {
    return false;
  }
}

function isValidTicketCancelledSnapshot(
  raw: unknown
): raw is TicketCancelledContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  return (
    candidate.templateVersion === TICKET_CANCELLED_TEMPLATE_VERSION &&
    typeof candidate.eventId === 'string' &&
    candidate.eventId.length > 0 &&
    typeof candidate.orderId === 'string' &&
    candidate.orderId.length > 0 &&
    typeof candidate.fromEmail === 'string' &&
    candidate.fromEmail.trim().length > 0 &&
    typeof candidate.orderNumber === 'string' &&
    typeof candidate.recipientName === 'string' &&
    typeof candidate.eventTitle === 'string' &&
    typeof candidate.cancelledQuantity === 'number' &&
    candidate.cancelledQuantity >= 1 &&
    typeof candidate.isPartialCancellation === 'boolean' &&
    typeof candidate.recipientRemainingActiveCount === 'number' &&
    typeof candidate.orderRemainingActiveCount === 'number' &&
    typeof candidate.cancelledAtIso === 'string' &&
    Array.isArray(candidate.items)
  );
}

function isValidPasswordResetSnapshot(
  raw: unknown
): raw is PasswordResetContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  if (
    candidate.templateVersion !== PASSWORD_RESET_TEMPLATE_VERSION ||
    typeof candidate.clientOrigin !== 'string' ||
    candidate.clientOrigin.trim().length === 0 ||
    typeof candidate.fromEmail !== 'string' ||
    candidate.fromEmail.trim().length === 0 ||
    typeof candidate.recipientName !== 'string' ||
    typeof candidate.passwordResetTokenId !== 'string' ||
    candidate.passwordResetTokenId.length === 0 ||
    typeof candidate.expiresInMinutes !== 'number' ||
    typeof candidate.expiresAtIso !== 'string'
  ) {
    return false;
  }
  try {
    normalizeClientOrigin(candidate.clientOrigin);
    return true;
  } catch {
    return false;
  }
}

function isValidWaitlistOfferSnapshot(
  raw: unknown
): raw is WaitlistOfferContentSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  if (
    candidate.templateVersion !== WAITLIST_OFFER_TEMPLATE_VERSION ||
    typeof candidate.waitlistOfferId !== 'string' ||
    candidate.waitlistOfferId.length === 0 ||
    typeof candidate.eventId !== 'string' ||
    candidate.eventId.length === 0 ||
    typeof candidate.clientOrigin !== 'string' ||
    candidate.clientOrigin.trim().length === 0 ||
    typeof candidate.fromEmail !== 'string' ||
    candidate.fromEmail.trim().length === 0 ||
    typeof candidate.customerName !== 'string' ||
    typeof candidate.eventTitle !== 'string' ||
    typeof candidate.eventSlug !== 'string' ||
    candidate.eventSlug.trim().length === 0 ||
    typeof candidate.tierName !== 'string' ||
    typeof candidate.quantity !== 'number' ||
    candidate.quantity < 1 ||
    typeof candidate.expiresInMinutes !== 'number' ||
    typeof candidate.expiresAtIso !== 'string'
  ) {
    return false;
  }
  try {
    normalizeClientOrigin(candidate.clientOrigin);
    return true;
  } catch {
    return false;
  }
}

function emitOperationalAlert(
  severity: 'CRITICAL' | 'ERROR',
  category: string,
  details: {
    outboxId: string;
    orderId: string | null;
    recipientEmail: string;
    attempts: number;
    maxAttempts: number;
    code: string;
    message: string;
  }
): void {
  console.error(`[EmailOutbox][${severity}][${category}]`, {
    outboxId: details.outboxId,
    orderId: details.orderId,
    recipient: maskEmailForLog(details.recipientEmail),
    attempts: details.attempts,
    maxAttempts: details.maxAttempts,
    errorCode: details.code,
    errorMessage: details.message,
  });
}

/**
 * Transitions expired PROCESSING leases that already consumed all maxAttempts into
 * FAILED_PERMANENT so stuck records are surfaced rather than left leased indefinitely.
 */
export async function reapExpiredExhaustedLeases(): Promise<number> {
  const reaped = await prisma.$queryRaw<
    Array<{
      id: string;
      type: EmailOutboxType;
      orderId: string | null;
      recipientEmail: string;
      attempts: number;
      maxAttempts: number;
      lastErrorCode: string | null;
    }>
  >`
    UPDATE "EmailOutbox"
    SET
      status = 'FAILED_PERMANENT'::"EmailOutboxStatus",
      "lockedBy" = NULL,
      "lockedUntil" = NULL,
      "failedAt" = COALESCE("failedAt", NOW()),
      "lastErrorCode" = COALESCE("lastErrorCode", 'WORKER_LEASE_EXPIRED_MAX_ATTEMPTS'),
      "lastErrorMessage" = COALESCE(
        "lastErrorMessage",
        'Worker lease expired after reaching maximum delivery attempts'
      ),
      "updatedAt" = NOW()
    WHERE status = 'PROCESSING'::"EmailOutboxStatus"
      AND "lockedUntil" IS NOT NULL
      AND "lockedUntil" < NOW()
      AND attempts >= "maxAttempts"
    RETURNING id, type, "orderId", "recipientEmail", attempts, "maxAttempts", "lastErrorCode"
  `;

  const deliveryKeysToClean = [
    ...reaped
      .filter((row) => row.type === EmailOutboxType.PASSWORD_RESET)
      .map((row) => `${PASSWORD_RESET_DELIVERY_SECRET_PREFIX}${row.id}`),
    ...reaped
      .filter((row) => row.type === EmailOutboxType.WAITLIST_OFFER)
      .map((row) => `${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${row.id}`),
  ];

  if (deliveryKeysToClean.length > 0) {
    try {
      await getRedisClient().del(...deliveryKeysToClean);
    } catch {
      // Best-effort cleanup; Redis TTL bounds lifetime cleanly
    }
  }

  for (const row of reaped) {
    emitOperationalAlert('ERROR', 'LEASE_EXHAUSTED', {
      outboxId: row.id,
      orderId: row.orderId,
      recipientEmail: row.recipientEmail,
      attempts: row.attempts,
      maxAttempts: row.maxAttempts,
      code: row.lastErrorCode || 'WORKER_LEASE_EXPIRED_MAX_ATTEMPTS',
      message: 'Worker lease expired after reaching maximum delivery attempts',
    });
  }

  return reaped.length;
}

/**
 * Atomically claims due PENDING rows and expired PROCESSING leases using PostgreSQL
 * FOR UPDATE SKIP LOCKED so concurrent API instances never claim the same notification.
 */
export async function claimPendingEmailOutboxBatch(options?: {
  workerId?: string;
  batchSize?: number;
  leaseMs?: number;
}): Promise<{ workerId: string; claimed: EmailOutbox[]; reapedExhausted: number }> {
  const workerId = options?.workerId || generateEmailOutboxWorkerId();
  const batchSize = Math.max(1, Math.min(options?.batchSize ?? EMAIL_OUTBOX_BATCH_SIZE, 100));
  const leaseMs = Math.max(5_000, options?.leaseMs ?? EMAIL_OUTBOX_LEASE_MS);

  const reapedExhausted = await reapExpiredExhaustedLeases();

  const claimed = await prisma.$queryRaw<EmailOutbox[]>`
    WITH claimable AS (
      SELECT id
      FROM "EmailOutbox"
      WHERE (
        status = 'PENDING'::"EmailOutboxStatus"
        AND "nextAttemptAt" <= NOW()
        AND attempts < "maxAttempts"
      ) OR (
        status = 'PROCESSING'::"EmailOutboxStatus"
        AND "lockedUntil" IS NOT NULL
        AND "lockedUntil" < NOW()
        AND attempts < "maxAttempts"
      )
      ORDER BY
        CASE
          WHEN type = 'PRE_LAUNCH_TICKETS_LIVE'::"EmailOutboxType" THEN 1
          ELSE 0
        END ASC,
        "nextAttemptAt" ASC,
        "createdAt" ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "EmailOutbox" AS o
    SET
      status = 'PROCESSING'::"EmailOutboxStatus",
      "lockedBy" = ${workerId},
      "lockedUntil" = NOW() + (${leaseMs} * INTERVAL '1 millisecond'),
      attempts = o.attempts + 1,
      "lastAttemptAt" = NOW(),
      "updatedAt" = NOW()
    FROM claimable
    WHERE o.id = claimable.id
    RETURNING o.*
  `;

  return { workerId, claimed, reapedExhausted };
}

/**
 * Processes a single claimed EmailOutbox record with lease-guarded state transitions.
 * Never issues tickets and never throws unhandled errors into payment paths.
 */
export async function processClaimedEmailOutboxItem(
  item: EmailOutbox,
  workerId: string,
  options?: {
    randomFn?: () => number;
  }
): Promise<'accepted' | 'retried' | 'failedPermanent' | 'cancelled' | 'leaseLost'> {
  const markCancelledGuarded = async (
    code: string,
    message: string
  ): Promise<'cancelled' | 'leaseLost'> => {
    const updated = await prisma.emailOutbox.updateMany({
      where: {
        id: item.id,
        status: EmailOutboxStatus.PROCESSING,
        lockedBy: workerId,
      },
      data: {
        status: EmailOutboxStatus.CANCELLED,
        lockedBy: null,
        lockedUntil: null,
        lastErrorCode: code,
        lastErrorMessage: message,
      },
    });

    if (updated.count === 0) {
      console.warn(
        `[EmailOutbox] Lease lost before marking CANCELLED for outbox=${item.id} (worker=${workerId})`
      );
      return 'leaseLost';
    }

    return 'cancelled';
  };

  const markPermanentGuarded = async (
    code: string,
    message: string,
    severity: 'CRITICAL' | 'ERROR',
    category: string
  ): Promise<'failedPermanent' | 'leaseLost'> => {
    const updated = await prisma.emailOutbox.updateMany({
      where: {
        id: item.id,
        status: EmailOutboxStatus.PROCESSING,
        lockedBy: workerId,
      },
      data: {
        status: EmailOutboxStatus.FAILED_PERMANENT,
        failedAt: new Date(),
        lockedBy: null,
        lockedUntil: null,
        lastErrorCode: code,
        lastErrorMessage: message,
      },
    });

    if (updated.count === 0) {
      console.warn(
        `[EmailOutbox] Lease lost before recording permanent failure for outbox=${item.id} (worker=${workerId})`
      );
      return 'leaseLost';
    }

    emitOperationalAlert(severity, category, {
      outboxId: item.id,
      orderId: item.orderId,
      recipientEmail: item.recipientEmail,
      attempts: item.attempts,
      maxAttempts: item.maxAttempts,
      code,
      message,
    });
    return 'failedPermanent';
  };

  if (
    item.type === EmailOutboxType.LATE_PAYMENT_REFUND_CONFIRMED ||
    item.type === EmailOutboxType.LATE_PAYMENT_REFUND_MANUAL_REVIEW
  ) {
    const kind: LatePaymentRefundNotificationKind =
      item.type === EmailOutboxType.LATE_PAYMENT_REFUND_CONFIRMED ? 'CONFIRMED' : 'MANUAL_REVIEW';

    if (!isValidLatePaymentRefundSnapshot(item.contentSnapshot)) {
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored refund email content snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    const snapshot = item.contentSnapshot;
    const refundRecord = await prisma.orderRefund.findUnique({
      where: { id: snapshot.orderRefundId },
      select: {
        id: true,
        status: true,
        requiresManualResolution: true,
        stripeRefundId: true,
        order: {
          select: { status: true },
        },
      },
    });

    if (!refundRecord) {
      return markPermanentGuarded(
        'ORDER_REFUND_MISSING',
        'Associated OrderRefund record could not be found during notification dispatch.',
        'ERROR',
        'REFUND_STATE_MISMATCH'
      );
    }

    if (kind === 'CONFIRMED' && refundRecord.status !== OrderRefundStatus.SUCCEEDED) {
      return markPermanentGuarded(
        'REFUND_NOT_CONFIRMED',
        `Refund confirmation email blocked because OrderRefund status is ${refundRecord.status}, not SUCCEEDED.`,
        'CRITICAL',
        'REFUND_STATE_MISMATCH'
      );
    }

    if (
      kind === 'MANUAL_REVIEW' &&
      (refundRecord.status === OrderRefundStatus.MANUALLY_RESOLVED ||
        refundRecord.status === OrderRefundStatus.SUCCEEDED)
    ) {
      return markCancelledGuarded(
        'REFUND_ALREADY_RESOLVED',
        `Superseded stale manual-review notification because OrderRefund is already ${refundRecord.status}.`
      );
    }

    if (
      kind === 'MANUAL_REVIEW' &&
      refundRecord.status !== OrderRefundStatus.MANUAL_REVIEW_REQUIRED &&
      !refundRecord.requiresManualResolution
    ) {
      return markPermanentGuarded(
        'REFUND_NOT_MANUAL_REVIEW',
        `Manual-review refund email blocked because OrderRefund status is ${refundRecord.status}.`,
        'ERROR',
        'REFUND_STATE_MISMATCH'
      );
    }

    try {
      const result = await sendLatePaymentRefundEmail({
        kind,
        to: item.recipientEmail,
        snapshot,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      if (updated.count === 0) {
        console.warn(
          `[EmailOutbox] Lease lost before marking SENT for refund outbox=${item.id} (worker=${workerId})`
        );
        return 'leaseLost';
      }

      return 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err);

      if (classification.disposition === 'CONFIG_FAILURE') {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          'CRITICAL',
          'EMAIL_CONFIG_FAILURE'
        );
      }

      if (classification.disposition === 'PAYLOAD_CONFLICT') {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          'CRITICAL',
          'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
        );
      }

      if (classification.disposition === 'PERMANENT' || item.attempts >= item.maxAttempts) {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          'ERROR',
          item.attempts >= item.maxAttempts ? 'RETRIES_EXHAUSTED' : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: classification.code,
          lastErrorMessage: classification.message,
        },
      });

      if (updated.count === 0) {
        console.warn(
          `[EmailOutbox] Lease lost before scheduling retry for refund outbox=${item.id} (worker=${workerId})`
        );
        return 'leaseLost';
      }

      return 'retried';
    }
  }

  if (
    item.type === EmailOutboxType.BUYER_REFUND_CONFIRMED ||
    item.type === EmailOutboxType.BUYER_REFUND_MANUAL_REVIEW
  ) {
    const kind: BuyerRefundNotificationKind =
      item.type === EmailOutboxType.BUYER_REFUND_CONFIRMED ? 'CONFIRMED' : 'MANUAL_REVIEW';

    if (!isValidBuyerRefundSnapshot(item.contentSnapshot)) {
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored buyer refund email content snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    const snapshot = item.contentSnapshot;
    const refundRecord = await prisma.orderRefund.findUnique({
      where: { id: snapshot.orderRefundId },
      select: {
        id: true,
        status: true,
        requiresManualResolution: true,
        stripeRefundId: true,
      },
    });

    if (!refundRecord) {
      return markPermanentGuarded(
        'ORDER_REFUND_MISSING',
        'Associated OrderRefund record could not be found during buyer notification dispatch.',
        'ERROR',
        'REFUND_STATE_MISMATCH'
      );
    }

    if (kind === 'CONFIRMED' && refundRecord.status !== OrderRefundStatus.SUCCEEDED) {
      return markPermanentGuarded(
        'REFUND_NOT_CONFIRMED',
        `Buyer refund confirmation email blocked because OrderRefund status is ${refundRecord.status}, not SUCCEEDED.`,
        'CRITICAL',
        'REFUND_STATE_MISMATCH'
      );
    }

    if (
      kind === 'MANUAL_REVIEW' &&
      (refundRecord.status === OrderRefundStatus.MANUALLY_RESOLVED ||
        refundRecord.status === OrderRefundStatus.SUCCEEDED ||
        refundRecord.status === OrderRefundStatus.CANCELLED)
    ) {
      return markCancelledGuarded(
        'REFUND_ALREADY_RESOLVED',
        `Superseded stale manual-review buyer notification because OrderRefund is ${refundRecord.status}.`
      );
    }

    if (
      kind === 'MANUAL_REVIEW' &&
      refundRecord.status !== OrderRefundStatus.MANUAL_REVIEW_REQUIRED &&
      !refundRecord.requiresManualResolution
    ) {
      return markPermanentGuarded(
        'REFUND_NOT_MANUAL_REVIEW',
        `Manual-review buyer refund email blocked because OrderRefund status is ${refundRecord.status}.`,
        'ERROR',
        'REFUND_STATE_MISMATCH'
      );
    }

    try {
      const result = await sendBuyerRefundEmail({
        kind,
        to: item.recipientEmail,
        snapshot,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      if (updated.count === 0) {
        console.warn(
          `[EmailOutbox] Lease lost before marking SENT for buyer refund outbox=${item.id} (worker=${workerId})`
        );
        return 'leaseLost';
      }

      return 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err);

      if (classification.disposition === 'CONFIG_FAILURE') {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          'CRITICAL',
          'EMAIL_CONFIG_FAILURE'
        );
      }

      if (classification.disposition === 'PAYLOAD_CONFLICT') {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          'CRITICAL',
          'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
        );
      }

      if (classification.disposition === 'PERMANENT' || item.attempts >= item.maxAttempts) {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          'ERROR',
          item.attempts >= item.maxAttempts ? 'RETRIES_EXHAUSTED' : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: classification.code,
          lastErrorMessage: classification.message,
        },
      });

      if (updated.count === 0) {
        return 'leaseLost';
      }

      return 'retried';
    }
  }

  if (item.type === EmailOutboxType.EVENT_CANCELLED_BUYER) {
    if (!isValidEventCancelledBuyerSnapshot(item.contentSnapshot)) {
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored buyer event cancellation snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    try {
      const result = await sendEventCancelledBuyerEmail({
        to: item.recipientEmail,
        snapshot: item.contentSnapshot,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      return updated.count === 0 ? 'leaseLost' : 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err);
      if (classification.disposition === 'CONFIG_FAILURE' || classification.disposition === 'PAYLOAD_CONFLICT' || classification.disposition === 'PERMANENT' || item.attempts >= item.maxAttempts) {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          classification.disposition === 'CONFIG_FAILURE' || classification.disposition === 'PAYLOAD_CONFLICT' ? 'CRITICAL' : 'ERROR',
          classification.disposition === 'CONFIG_FAILURE'
            ? 'EMAIL_CONFIG_FAILURE'
            : classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
            : item.attempts >= item.maxAttempts
            ? 'RETRIES_EXHAUSTED'
            : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);
      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: classification.code,
          lastErrorMessage: classification.message,
        },
      });
      return updated.count === 0 ? 'leaseLost' : 'retried';
    }
  }

  if (item.type === EmailOutboxType.EVENT_CANCELLED_ORGANIZER) {
    if (!isValidEventCancelledOrganizerSnapshot(item.contentSnapshot)) {
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored organizer event cancellation snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    try {
      const result = await sendEventCancelledOrganizerEmail({
        to: item.recipientEmail,
        snapshot: item.contentSnapshot,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      return updated.count === 0 ? 'leaseLost' : 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err);
      if (classification.disposition === 'CONFIG_FAILURE' || classification.disposition === 'PAYLOAD_CONFLICT' || classification.disposition === 'PERMANENT' || item.attempts >= item.maxAttempts) {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          classification.disposition === 'CONFIG_FAILURE' || classification.disposition === 'PAYLOAD_CONFLICT' ? 'CRITICAL' : 'ERROR',
          classification.disposition === 'CONFIG_FAILURE'
            ? 'EMAIL_CONFIG_FAILURE'
            : classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
            : item.attempts >= item.maxAttempts
            ? 'RETRIES_EXHAUSTED'
            : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);
      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: classification.code,
          lastErrorMessage: classification.message,
        },
      });
      return updated.count === 0 ? 'leaseLost' : 'retried';
    }
  }

  if (item.type === EmailOutboxType.TICKET_CANCELLED) {
    if (!isValidTicketCancelledSnapshot(item.contentSnapshot)) {
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored ticket cancellation email snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    try {
      const result = await sendTicketCancelledEmail({
        to: item.recipientEmail,
        snapshot: item.contentSnapshot,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      return updated.count === 0 ? 'leaseLost' : 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err);
      if (
        classification.disposition === 'CONFIG_FAILURE' ||
        classification.disposition === 'PAYLOAD_CONFLICT' ||
        classification.disposition === 'PERMANENT' ||
        item.attempts >= item.maxAttempts
      ) {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          classification.disposition === 'CONFIG_FAILURE' ||
            classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'CRITICAL'
            : 'ERROR',
          classification.disposition === 'CONFIG_FAILURE'
            ? 'EMAIL_CONFIG_FAILURE'
            : classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
            : item.attempts >= item.maxAttempts
            ? 'RETRIES_EXHAUSTED'
            : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);
      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: classification.code,
          lastErrorMessage: classification.message,
        },
      });
      return updated.count === 0 ? 'leaseLost' : 'retried';
    }
  }

  if (item.type === EmailOutboxType.PASSWORD_RESET) {
    const deliveryKey = `${PASSWORD_RESET_DELIVERY_SECRET_PREFIX}${item.id}`;
    const clearDeliverySecretBestEffort = async () => {
      try {
        await getRedisClient().del(deliveryKey);
      } catch {
        // Best-effort cleanup; key has a 30m TTL bounded by token lifetime
      }
    };

    if (!isValidPasswordResetSnapshot(item.contentSnapshot)) {
      await clearDeliverySecretBestEffort();
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored password-reset email content snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    const snapshot = item.contentSnapshot;
    const tokenRecord = await prisma.passwordResetToken.findUnique({
      where: { id: snapshot.passwordResetTokenId },
      select: {
        id: true,
        usedAt: true,
        expiresAt: true,
        user: {
          select: {
            id: true,
            status: true,
          },
        },
      },
    });

    if (
      !tokenRecord ||
      tokenRecord.usedAt !== null ||
      tokenRecord.expiresAt.getTime() <= Date.now() ||
      tokenRecord.user.status !== 'ACTIVE'
    ) {
      await clearDeliverySecretBestEffort();
      return markCancelledGuarded(
        'PASSWORD_RESET_TOKEN_INACTIVE',
        'Superseded password-reset notification because the token is no longer active.'
      );
    }

    const scheduleRetryGuarded = async (
      code: string,
      message: string
    ): Promise<'retried' | 'leaseLost'> => {
      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);
      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: code,
          lastErrorMessage: message,
        },
      });

      if (updated.count === 0) {
        console.warn(
          `[EmailOutbox] Lease lost before scheduling retry for password-reset outbox=${item.id} (worker=${workerId})`
        );
        return 'leaseLost';
      }

      return 'retried';
    };

    let encryptedToken: string | null = null;
    try {
      encryptedToken = await getRedisClient().get(deliveryKey);
    } catch (redisErr) {
      const safeErr = sanitizeEmailLogMessage(
        redisErr instanceof Error ? redisErr.message : String(redisErr ?? 'Redis read failure')
      );

      if (item.attempts >= item.maxAttempts) {
        await clearDeliverySecretBestEffort();
        return markPermanentGuarded(
          'REDIS_DELIVERY_READ_FAILED',
          safeErr,
          'ERROR',
          'RETRIES_EXHAUSTED'
        );
      }

      return scheduleRetryGuarded('REDIS_DELIVERY_READ_FAILED', safeErr);
    }

    const rawToken = encryptedToken ? decryptPasswordResetDeliveryToken(encryptedToken) : null;
    if (!rawToken) {
      await clearDeliverySecretBestEffort();
      return markPermanentGuarded(
        'RESET_DELIVERY_SECRET_UNAVAILABLE',
        'Ephemeral password-reset delivery secret expired or is unavailable for dispatch.',
        'ERROR',
        'PASSWORD_RESET_DELIVERY_UNAVAILABLE'
      );
    }

    const resetUrl = buildPasswordResetUrl(rawToken, snapshot.clientOrigin);

    try {
      const result = await sendPasswordResetEmail({
        to: item.recipientEmail,
        snapshot,
        resetUrl,
        resetToken: rawToken,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      if (updated.count === 0) {
        console.warn(
          `[EmailOutbox] Lease lost before marking SENT for password-reset outbox=${item.id} (worker=${workerId})`
        );
        return 'leaseLost';
      }

      await clearDeliverySecretBestEffort();
      return 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err, [rawToken, resetUrl]);

      if (
        classification.disposition === 'CONFIG_FAILURE' ||
        classification.disposition === 'PAYLOAD_CONFLICT' ||
        classification.disposition === 'PERMANENT' ||
        item.attempts >= item.maxAttempts
      ) {
        await clearDeliverySecretBestEffort();
        return markPermanentGuarded(
          classification.code,
          classification.message,
          classification.disposition === 'CONFIG_FAILURE' ||
            classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'CRITICAL'
            : 'ERROR',
          classification.disposition === 'CONFIG_FAILURE'
            ? 'EMAIL_CONFIG_FAILURE'
            : classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
            : item.attempts >= item.maxAttempts
            ? 'RETRIES_EXHAUSTED'
            : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      return scheduleRetryGuarded(classification.code, classification.message);
    }
  }

  if (item.type === EmailOutboxType.WAITLIST_OFFER) {
    const deliveryKey = `${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${item.id}`;
    const clearDeliverySecretBestEffort = async () => {
      try {
        await getRedisClient().del(deliveryKey);
      } catch {
        // Best-effort cleanup; Redis TTL is bounded by offer expiry
      }
    };

    if (!isValidWaitlistOfferSnapshot(item.contentSnapshot)) {
      await clearDeliverySecretBestEffort();
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored waitlist offer email content snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    const snapshot = item.contentSnapshot;
    const now = new Date();

    const offer = await prisma.ticketWaitlistOffer.findUnique({
      where: { id: snapshot.waitlistOfferId },
      select: {
        id: true,
        status: true,
        expiresAt: true,
        event: {
          select: {
            id: true,
            status: true,
            endAt: true,
            isManuallySoldOut: true,
          },
        },
        ticketTier: {
          select: {
            id: true,
            status: true,
            isHidden: true,
            salesDisabled: true,
            waitlistEnabled: true,
            salesStartAt: true,
            salesEndAt: true,
          },
        },
      },
    });

    const isTerminalIneligible =
      !offer ||
      offer.status !== WaitlistOfferStatus.PENDING ||
      offer.expiresAt.getTime() <= now.getTime() ||
      offer.event.status !== EventStatus.PUBLISHED ||
      offer.event.endAt.getTime() < now.getTime() ||
      !offer.ticketTier.waitlistEnabled ||
      (offer.ticketTier.salesEndAt !== null &&
        offer.ticketTier.salesEndAt.getTime() < now.getTime());

    if (isTerminalIneligible) {
      await clearDeliverySecretBestEffort();
      return markCancelledGuarded(
        'WAITLIST_OFFER_INACTIVE',
        'Superseded waitlist offer notification because the offer, event, or tier is no longer eligible.'
      );
    }

    const scheduleWaitlistRetryGuarded = async (
      code: string,
      message: string
    ): Promise<'retried' | 'cancelled' | 'leaseLost'> => {
      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);

      // Never retry past the offer's expiry timestamp
      if (nextAttemptAt.getTime() >= offer.expiresAt.getTime()) {
        await clearDeliverySecretBestEffort();
        return markCancelledGuarded(
          'WAITLIST_OFFER_RETRY_PAST_EXPIRY',
          'Cancelled waitlist offer retry because the next retry window exceeds offer expiry.'
        );
      }

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: code,
          lastErrorMessage: message,
        },
      });

      if (updated.count === 0) {
        console.warn(
          `[EmailOutbox] Lease lost before scheduling retry for waitlist-offer outbox=${item.id} (worker=${workerId})`
        );
        return 'leaseLost';
      }

      return 'retried';
    };

    // Temporary/reversible holds preserve the active offer, reservation, and Redis delivery secret
    // while deferring dispatch within the offer's remaining expiry window and attempt cap.
    const reversibleHold = offer.event.isManuallySoldOut
      ? {
          code: 'WAITLIST_OFFER_DEFERRED_MANUAL_SOLD_OUT',
          message:
            'Deferred waitlist offer notification while event is temporarily manually marked sold out.',
        }
      : offer.ticketTier.salesStartAt !== null &&
          offer.ticketTier.salesStartAt.getTime() > now.getTime()
        ? {
            code: 'WAITLIST_OFFER_DEFERRED_SALES_NOT_STARTED',
            message:
              'Deferred waitlist offer notification because tier salesStartAt is temporarily in the future.',
          }
        : isTicketTierHidden(offer.ticketTier)
          ? {
              code: 'WAITLIST_OFFER_DEFERRED_TIER_HIDDEN',
              message:
                'Deferred waitlist offer notification while ticket tier is temporarily hidden.',
            }
          : isTicketTierSalesDisabled(offer.ticketTier)
            ? {
                code: 'WAITLIST_OFFER_DEFERRED_SALES_DISABLED',
                message:
                  'Deferred waitlist offer notification while ticket tier sales are temporarily disabled.',
              }
            : offer.ticketTier.status !== TicketTierStatus.ACTIVE &&
                offer.ticketTier.status !== TicketTierStatus.SOLD_OUT
              ? {
                  code: 'WAITLIST_OFFER_DEFERRED_TIER_UNAVAILABLE',
                  message:
                    'Deferred waitlist offer notification while ticket tier is temporarily unavailable.',
                }
              : null;

    if (reversibleHold) {
      if (item.attempts >= item.maxAttempts) {
        await clearDeliverySecretBestEffort();
        return markCancelledGuarded(
          'WAITLIST_OFFER_HOLD_EXHAUSTED',
          'Cancelled waitlist offer notification after maximum deferral attempts during a temporary hold.'
        );
      }
      return scheduleWaitlistRetryGuarded(reversibleHold.code, reversibleHold.message);
    }

    let encryptedToken: string | null = null;
    try {
      encryptedToken = await getRedisClient().get(deliveryKey);
    } catch (redisErr) {
      const safeErr = sanitizeEmailLogMessage(
        redisErr instanceof Error ? redisErr.message : String(redisErr ?? 'Redis read failure')
      );

      await prisma.ticketWaitlistOffer
        .update({
          where: { id: offer.id },
          data: {
            notificationAttempts: { increment: 1 },
            notificationError: safeErr,
          },
        })
        .catch(() => {});

      if (item.attempts >= item.maxAttempts) {
        await clearDeliverySecretBestEffort();
        return markPermanentGuarded(
          'REDIS_DELIVERY_READ_FAILED',
          safeErr,
          'ERROR',
          'RETRIES_EXHAUSTED'
        );
      }

      return scheduleWaitlistRetryGuarded('REDIS_DELIVERY_READ_FAILED', safeErr);
    }

    const rawToken = encryptedToken ? decryptWaitlistOfferDeliveryToken(encryptedToken) : null;
    if (!rawToken) {
      await clearDeliverySecretBestEffort();
      await prisma.ticketWaitlistOffer
        .update({
          where: { id: offer.id },
          data: {
            notificationAttempts: { increment: 1 },
            notificationError: 'Ephemeral waitlist offer delivery secret expired or is unavailable.',
          },
        })
        .catch(() => {});
      return markPermanentGuarded(
        'WAITLIST_OFFER_DELIVERY_SECRET_UNAVAILABLE',
        'Ephemeral waitlist offer delivery secret expired or is unavailable for dispatch.',
        'ERROR',
        'WAITLIST_OFFER_DELIVERY_UNAVAILABLE'
      );
    }

    const claimUrl = buildWaitlistOfferClaimUrl(
      snapshot.eventSlug,
      rawToken,
      snapshot.clientOrigin
    );
    const declineUrl = buildWaitlistOfferDeclineUrl(
      snapshot.eventSlug,
      rawToken,
      snapshot.clientOrigin
    );

    try {
      const result = await sendWaitlistOfferResendEmail({
        to: item.recipientEmail,
        snapshot,
        claimUrl,
        declineUrl,
        offerToken: rawToken,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      if (updated.count === 0) {
        console.warn(
          `[EmailOutbox] Lease lost before marking SENT for waitlist-offer outbox=${item.id} (worker=${workerId})`
        );
        return 'leaseLost';
      }

      if (result.provider === 'test-recorder') {
        recordCapturedWaitlistEmailForTest({
          id: result.messageId,
          to: item.recipientEmail,
          customerName: snapshot.customerName,
          eventTitle: snapshot.eventTitle,
          tierName: snapshot.tierName,
          quantity: snapshot.quantity,
          claimUrl,
          declineUrl,
          expiresAt: new Date(snapshot.expiresAtIso),
          sentAt: result.sentAt,
        });
      }

      await prisma.ticketWaitlistOffer
        .update({
          where: { id: offer.id },
          data: {
            notificationSentAt: result.sentAt,
            notificationAttempts: { increment: 1 },
            notificationError: null,
          },
        })
        .catch(() => {});

      await clearDeliverySecretBestEffort();
      return 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err, [rawToken, claimUrl, declineUrl]);

      await prisma.ticketWaitlistOffer
        .update({
          where: { id: offer.id },
          data: {
            notificationAttempts: { increment: 1 },
            notificationError: classification.message,
          },
        })
        .catch(() => {});

      if (
        classification.disposition === 'CONFIG_FAILURE' ||
        classification.disposition === 'PAYLOAD_CONFLICT' ||
        classification.disposition === 'PERMANENT' ||
        item.attempts >= item.maxAttempts
      ) {
        await clearDeliverySecretBestEffort();
        return markPermanentGuarded(
          classification.code,
          classification.message,
          classification.disposition === 'CONFIG_FAILURE' ||
            classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'CRITICAL'
            : 'ERROR',
          classification.disposition === 'CONFIG_FAILURE'
            ? 'EMAIL_CONFIG_FAILURE'
            : classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
            : item.attempts >= item.maxAttempts
            ? 'RETRIES_EXHAUSTED'
            : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      return scheduleWaitlistRetryGuarded(classification.code, classification.message);
    }
  }

  if (item.type === EmailOutboxType.PRE_LAUNCH_CONFIRMATION) {
    if (!isValidPreLaunchContentSnapshot(item.contentSnapshot)) {
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored pre-launch confirmation email content snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    const snapshot = item.contentSnapshot;
    const entry = await prisma.preLaunchWaitlistEntry.findUnique({
      where: { id: snapshot.entryId },
      select: {
        id: true,
        status: true,
        event: {
          select: {
            id: true,
            status: true,
          },
        },
      },
    });

    // Valid ACTIVE registrations remain valid even if an event is temporarily unpublished
    // back to DRAFT; only cancel confirmation emails if the registration itself is inactive
    // (UNSUBSCRIBED / CANCELLED) or the event has been CANCELLED.
    if (
      !entry ||
      entry.status !== PreLaunchWaitlistEntryStatus.ACTIVE ||
      entry.event.status === EventStatus.CANCELLED
    ) {
      return markCancelledGuarded(
        'PRE_LAUNCH_CONFIRMATION_SUPERSEDED',
        'Superseded pre-launch confirmation email because registration is inactive or event was cancelled.'
      );
    }

    const unsubscribeToken = signPreLaunchUnsubscribeToken(entry.id);
    const unsubscribeUrl = buildPreLaunchUnsubscribeUrl(
      unsubscribeToken,
      snapshot.clientOrigin
    );

    try {
      const result = await sendPreLaunchConfirmationEmail({
        to: item.recipientEmail,
        snapshot,
        unsubscribeUrl,
        unsubscribeToken,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      return updated.count === 0 ? 'leaseLost' : 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err, [unsubscribeToken, unsubscribeUrl]);
      if (
        classification.disposition === 'CONFIG_FAILURE' ||
        classification.disposition === 'PAYLOAD_CONFLICT' ||
        classification.disposition === 'PERMANENT' ||
        item.attempts >= item.maxAttempts
      ) {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          classification.disposition === 'CONFIG_FAILURE' ||
            classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'CRITICAL'
            : 'ERROR',
          classification.disposition === 'CONFIG_FAILURE'
            ? 'EMAIL_CONFIG_FAILURE'
            : classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
            : item.attempts >= item.maxAttempts
            ? 'RETRIES_EXHAUSTED'
            : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);
      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: classification.code,
          lastErrorMessage: classification.message,
        },
      });
      return updated.count === 0 ? 'leaseLost' : 'retried';
    }
  }

  if (item.type === EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE) {
    if (
      !isValidPreLaunchContentSnapshot(
        item.contentSnapshot,
        PRE_LAUNCH_TICKETS_LIVE_TEMPLATE_VERSION
      )
    ) {
      return markPermanentGuarded(
        'INVALID_CONTENT_SNAPSHOT',
        'Stored pre-launch tickets-live email content snapshot is invalid.',
        'CRITICAL',
        'SNAPSHOT_CORRUPT'
      );
    }

    const snapshot = item.contentSnapshot;
    const entry = await prisma.preLaunchWaitlistEntry.findUnique({
      where: { id: snapshot.entryId },
      select: {
        id: true,
        status: true,
        event: {
          select: {
            id: true,
            slug: true,
            status: true,
          },
        },
      },
    });

    if (!entry || entry.status !== PreLaunchWaitlistEntryStatus.ACTIVE) {
      return markCancelledGuarded(
        'ENTRY_INACTIVE',
        'Cancelled pre-launch tickets-live email because the registration is no longer active.'
      );
    }

    if (entry.event.status !== EventStatus.PUBLISHED) {
      return markCancelledGuarded(
        'EVENT_NOT_PUBLISHED',
        `Cancelled pre-launch tickets-live email because event status is ${entry.event.status}.`
      );
    }

    const unsubscribeToken = signPreLaunchUnsubscribeToken(entry.id);
    const unsubscribeUrl = buildPreLaunchUnsubscribeUrl(
      unsubscribeToken,
      snapshot.clientOrigin
    );
    const eventUrl = buildPublicEventUrl(
      entry.event.slug || snapshot.eventSlug,
      snapshot.clientOrigin
    );

    try {
      const result = await sendPreLaunchTicketsLiveEmail({
        to: item.recipientEmail,
        snapshot,
        eventUrl,
        unsubscribeUrl,
        unsubscribeToken,
        idempotencyKey: item.idempotencyKey,
      });

      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.SENT,
          provider: result.provider,
          providerMessageId: result.messageId,
          sentAt: result.sentAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      return updated.count === 0 ? 'leaseLost' : 'accepted';
    } catch (err) {
      const classification = classifyOutboxFailure(err, [unsubscribeToken, unsubscribeUrl]);
      if (
        classification.disposition === 'CONFIG_FAILURE' ||
        classification.disposition === 'PAYLOAD_CONFLICT' ||
        classification.disposition === 'PERMANENT' ||
        item.attempts >= item.maxAttempts
      ) {
        return markPermanentGuarded(
          classification.code,
          classification.message,
          classification.disposition === 'CONFIG_FAILURE' ||
            classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'CRITICAL'
            : 'ERROR',
          classification.disposition === 'CONFIG_FAILURE'
            ? 'EMAIL_CONFIG_FAILURE'
            : classification.disposition === 'PAYLOAD_CONFLICT'
            ? 'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
            : item.attempts >= item.maxAttempts
            ? 'RETRIES_EXHAUSTED'
            : 'PERMANENT_DELIVERY_FAILURE'
        );
      }

      const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
      const nextAttemptAt = new Date(Date.now() + delayMs);
      const updated = await prisma.emailOutbox.updateMany({
        where: {
          id: item.id,
          status: EmailOutboxStatus.PROCESSING,
          lockedBy: workerId,
        },
        data: {
          status: EmailOutboxStatus.PENDING,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastErrorCode: classification.code,
          lastErrorMessage: classification.message,
        },
      });
      return updated.count === 0 ? 'leaseLost' : 'retried';
    }
  }

  if (item.type !== EmailOutboxType.ORDER_CONFIRMATION) {
    return markPermanentGuarded(
      'UNSUPPORTED_OUTBOX_TYPE',
      `Unsupported outbox notification type: ${String(item.type)}`,
      'ERROR',
      'UNSUPPORTED_TYPE'
    );
  }

  if (!item.orderId) {
    return markPermanentGuarded(
      'ORDER_MISSING',
      'Associated order was deleted or detached before confirmation email dispatch.',
      'ERROR',
      'ORDER_MISSING'
    );
  }

  const order = await prisma.order.findUnique({
    where: { id: item.orderId },
    select: {
      id: true,
      orderNumber: true,
      status: true,
      orderAccessToken: true,
      _count: {
        select: { tickets: true },
      },
    },
  });

  if (!order) {
    return markPermanentGuarded(
      'ORDER_MISSING',
      'Associated order could not be found during confirmation email dispatch.',
      'ERROR',
      'ORDER_MISSING'
    );
  }

  if (order.status !== OrderStatus.COMPLETED) {
    return markPermanentGuarded(
      'ORDER_NOT_COMPLETED',
      `Confirmation email blocked because order status is ${order.status}, not COMPLETED.`,
      'ERROR',
      'ORDER_STATE_MISMATCH'
    );
  }

  if (order._count.tickets <= 0) {
    return markPermanentGuarded(
      'ORDER_NO_ISSUED_TICKETS',
      'Confirmation email blocked because completed order has zero issued tickets.',
      'ERROR',
      'ORDER_STATE_MISMATCH'
    );
  }

  if (!order.orderAccessToken) {
    return markPermanentGuarded(
      'ORDER_MISSING_ACCESS_TOKEN',
      'Confirmation email blocked because order has no orderAccessToken.',
      'CRITICAL',
      'ORDER_STATE_MISMATCH'
    );
  }

  if (!isValidOrderConfirmationSnapshot(item.contentSnapshot)) {
    return markPermanentGuarded(
      'INVALID_CONTENT_SNAPSHOT',
      'Stored email content snapshot is missing required fields or has an unsupported template version.',
      'CRITICAL',
      'SNAPSHOT_CORRUPT'
    );
  }

  const snapshot = item.contentSnapshot;
  const isTicketScopedRecovery = snapshot.recoveryScope === 'TICKET';
  const needsPdfOrTicketContext = isTicketScopedRecovery || Boolean(snapshot.attachPdf);

  let ticketAccessUrl = buildOrderTicketAccessUrl(
    snapshot.orderNumber,
    order.orderAccessToken,
    snapshot.clientOrigin
  );
  let attachments: EmailAttachment[] | undefined = undefined;
  let sensitiveScopedToken: string | null = null;

  if (needsPdfOrTicketContext) {
    const fullOrder = await prisma.order.findUnique({
      where: { id: order.id },
      select: {
        id: true,
        orderNumber: true,
        createdAt: true,
        customerName: true,
        customerEmail: true,
        event: {
          select: {
            title: true,
            status: true,
            tagline: true,
            description: true,
            category: true,
            coverImageUrl: true,
            venueName: true,
            venueAddress: true,
            city: true,
            country: true,
            startAt: true,
            endAt: true,
            timezone: true,
            ageRestriction: true,
            organizer: {
              select: {
                name: true,
                organizer: { select: { displayName: true } },
              },
            },
          },
        },
        tickets: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            ticketToken: true,
            status: true,
            attendeeName: true,
            attendeeEmail: true,
            ticketTier: {
              select: {
                id: true,
                name: true,
                description: true,
                priceInCents: true,
                currency: true,
                validityStartAt: true,
                validityEndAt: true,
              },
            },
          },
        },
      },
    });

    if (!fullOrder) {
      return markPermanentGuarded(
        'ORDER_MISSING',
        'Associated order could not be loaded during ticket recovery dispatch.',
        'ERROR',
        'ORDER_MISSING'
      );
    }

    if (fullOrder.event?.status === 'CANCELLED') {
      return markPermanentGuarded(
        'EVENT_CANCELLED',
        'Ticket dispatch blocked because the event has been cancelled.',
        'ERROR',
        'ORDER_STATE_MISMATCH'
      );
    }

    if (isTicketScopedRecovery) {
      if (!snapshot.targetTicketId) {
        return markPermanentGuarded(
          'TICKET_MISSING_ID',
          'Single-ticket recovery snapshot is missing targetTicketId.',
          'CRITICAL',
          'SNAPSHOT_CORRUPT'
        );
      }

      const targetTicket = fullOrder.tickets.find((t) => t.id === snapshot.targetTicketId);
      if (!targetTicket) {
        return markPermanentGuarded(
          'TICKET_MISSING',
          'Selected ticket could not be found on this order during dispatch.',
          'ERROR',
          'ORDER_STATE_MISMATCH'
        );
      }

      if (!isTicketAdmissionEligible(targetTicket.status)) {
        return markPermanentGuarded(
          'TICKET_NOT_ELIGIBLE',
          `Single-ticket dispatch blocked because ticket status is ${targetTicket.status}.`,
          'ERROR',
          'ORDER_STATE_MISMATCH'
        );
      }

      const scopedToken = computeScopedTicketAccessToken({
        orderId: order.id,
        ticketId: targetTicket.id,
        orderAccessToken: order.orderAccessToken,
      });
      sensitiveScopedToken = scopedToken;
      ticketAccessUrl = buildSingleTicketAccessUrl(
        snapshot.orderNumber,
        targetTicket.id,
        scopedToken,
        snapshot.clientOrigin
      );

      if (snapshot.attachPdf) {
        const pdfBuffer = await generateTicketsPdf(
          { ...fullOrder, tickets: [targetTicket] } as any,
          targetTicket.id,
          { skipCoverImageFetch: (process.env.NODE_ENV || env.NODE_ENV) === 'test' }
        );
        attachments = [
          {
            filename: `outside-ticket-${snapshot.orderNumber}-${targetTicket.id.slice(0, 8).toUpperCase()}.pdf`,
            content: pdfBuffer,
          },
        ];
      }
    } else if (snapshot.attachPdf) {
      const eligibleTickets = filterEligiblePdfTickets(fullOrder.tickets);
      if (eligibleTickets.length === 0) {
        return markPermanentGuarded(
          'NO_ELIGIBLE_TICKETS',
          'Ticket recovery blocked because no eligible admission tickets remain on this order.',
          'ERROR',
          'ORDER_STATE_MISMATCH'
        );
      }
      const pdfBuffer = await generateTicketsPdf(fullOrder as any, undefined, {
        skipCoverImageFetch: (process.env.NODE_ENV || env.NODE_ENV) === 'test',
      });
      attachments = [
        {
          filename: `outside-passes-${snapshot.orderNumber}.pdf`,
          content: pdfBuffer,
        },
      ];
    }
  }

  try {
    const result = await sendOrderConfirmationEmail({
      to: item.recipientEmail,
      snapshot,
      ticketAccessUrl,
      orderAccessToken: order.orderAccessToken,
      idempotencyKey: item.idempotencyKey,
      ...(attachments ? { attachments } : {}),
    });

    // Lease-guarded update: SENT means accepted by the email provider (Resend HTTP 200),
    // not confirmed delivery into the buyer's inbox.
    const updated = await prisma.emailOutbox.updateMany({
      where: {
        id: item.id,
        status: EmailOutboxStatus.PROCESSING,
        lockedBy: workerId,
      },
      data: {
        status: EmailOutboxStatus.SENT,
        provider: result.provider,
        providerMessageId: result.messageId,
        sentAt: result.sentAt,
        lockedBy: null,
        lockedUntil: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });

    if (updated.count === 0) {
      console.warn(
        `[EmailOutbox] Lease lost before marking SENT for outbox=${item.id} (worker=${workerId}, providerMessageId=${result.messageId})`
      );
      return 'leaseLost';
    }

    return 'accepted';
  } catch (err) {
    const classification = classifyOutboxFailure(err, [
      order.orderAccessToken,
      ...(sensitiveScopedToken ? [sensitiveScopedToken] : []),
      ticketAccessUrl,
    ]);

    if (classification.disposition === 'CONFIG_FAILURE') {
      return markPermanentGuarded(
        classification.code,
        classification.message,
        'CRITICAL',
        'EMAIL_CONFIG_FAILURE'
      );
    }

    if (classification.disposition === 'PAYLOAD_CONFLICT') {
      return markPermanentGuarded(
        classification.code,
        classification.message,
        'CRITICAL',
        'RESEND_IDEMPOTENCY_PAYLOAD_CONFLICT'
      );
    }

    if (classification.disposition === 'PERMANENT' || item.attempts >= item.maxAttempts) {
      return markPermanentGuarded(
        classification.code,
        classification.message,
        'ERROR',
        item.attempts >= item.maxAttempts ? 'RETRIES_EXHAUSTED' : 'PERMANENT_DELIVERY_FAILURE'
      );
    }

    const delayMs = computeNextRetryDelayMs(item.attempts, options?.randomFn);
    const nextAttemptAt = new Date(Date.now() + delayMs);

    const updated = await prisma.emailOutbox.updateMany({
      where: {
        id: item.id,
        status: EmailOutboxStatus.PROCESSING,
        lockedBy: workerId,
      },
      data: {
        status: EmailOutboxStatus.PENDING,
        nextAttemptAt,
        lockedBy: null,
        lockedUntil: null,
        lastErrorCode: classification.code,
        lastErrorMessage: classification.message,
      },
    });

    if (updated.count === 0) {
      console.warn(
        `[EmailOutbox] Lease lost before scheduling retry for outbox=${item.id} (worker=${workerId})`
      );
      return 'leaseLost';
    }

    return 'retried';
  }
}

/**
 * Claims and processes one batch of pending/expired EmailOutbox records.
 */
export async function runEmailOutboxPass(options?: {
  workerId?: string;
  batchSize?: number;
  leaseMs?: number;
  randomFn?: () => number;
}): Promise<EmailOutboxPassStats> {
  const { workerId, claimed, reapedExhausted } = await claimPendingEmailOutboxBatch(options);

  const stats: EmailOutboxPassStats = {
    claimed: claimed.length,
    accepted: 0,
    retried: 0,
    failedPermanent: 0,
    cancelled: 0,
    leaseLost: 0,
    reapedExhausted,
  };

  for (const item of claimed) {
    try {
      const outcome = await processClaimedEmailOutboxItem(item, workerId, {
        randomFn: options?.randomFn,
      });
      stats[outcome] += 1;
    } catch (unexpectedErr) {
      const safeErr = sanitizeEmailLogMessage(
        unexpectedErr instanceof Error ? unexpectedErr.message : String(unexpectedErr)
      );
      console.error(
        `[EmailOutbox] Unexpected error processing outbox=${item.id}: ${safeErr}`
      );
    }
  }

  return stats;
}

/**
 * Atomically claims and processes a single EmailOutbox record by ID using FOR UPDATE SKIP LOCKED.
 * Used when immediate post-commit dispatch is desired outside a background worker poll cycle.
 */
export async function dispatchEmailOutboxItemById(
  outboxId: string,
  options?: {
    workerId?: string;
    leaseMs?: number;
    randomFn?: () => number;
  }
): Promise<'accepted' | 'retried' | 'failedPermanent' | 'cancelled' | 'leaseLost' | 'notClaimed'> {
  const workerId = options?.workerId || generateEmailOutboxWorkerId();
  const leaseMs = Math.max(5_000, options?.leaseMs ?? EMAIL_OUTBOX_LEASE_MS);

  const claimed = await prisma.$queryRaw<EmailOutbox[]>`
    WITH claimable AS (
      SELECT id
      FROM "EmailOutbox"
      WHERE id = ${outboxId}
        AND status = 'PENDING'::"EmailOutboxStatus"
        AND "nextAttemptAt" <= NOW()
        AND attempts < "maxAttempts"
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "EmailOutbox" AS o
    SET
      status = 'PROCESSING'::"EmailOutboxStatus",
      "lockedBy" = ${workerId},
      "lockedUntil" = NOW() + (${leaseMs} * INTERVAL '1 millisecond'),
      attempts = o.attempts + 1,
      "lastAttemptAt" = NOW(),
      "updatedAt" = NOW()
    FROM claimable
    WHERE o.id = claimable.id
    RETURNING o.*
  `;

  if (claimed.length === 0) {
    return 'notClaimed';
  }

  return processClaimedEmailOutboxItem(claimed[0], workerId, {
    randomFn: options?.randomFn,
  });
}

