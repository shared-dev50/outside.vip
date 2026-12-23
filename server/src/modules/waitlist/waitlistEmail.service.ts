import crypto from 'crypto';
import { env } from '../../config/env.js';
import { sanitizeUrlForLog, summarizeSafeErrorForLog } from '../../utils/logRedaction.js';
import {
  maskEmailForLog,
  normalizeClientOrigin,
  resetSentWaitlistOfferEmails,
  resolveEmailFrom,
  sendWaitlistOfferResendEmail,
  WAITLIST_OFFER_TEMPLATE_VERSION,
} from '../../lib/email.service.js';

export const MAX_CAPTURED_WAITLIST_EMAILS = 200;

export interface WaitlistOfferEmailPayload {
  to: string;
  customerName: string;
  eventTitle: string;
  eventSlug: string;
  tierName: string;
  quantity: number;
  claimUrl: string;
  declineUrl: string;
  expiresAt: Date;
  offerId?: string;
  eventId?: string;
  offerToken?: string;
  idempotencyKey?: string;
  expiresInMinutes?: number;
}

export interface SentEmailRecord {
  id: string;
  to: string;
  customerName: string;
  eventTitle: string;
  tierName: string;
  quantity: number;
  claimUrl: string;
  declineUrl: string;
  expiresAt: Date;
  sentAt: Date;
}

// Test-only bounded capture mirror for automated test inspection. Never populated in production.
export const sentWaitlistEmails: SentEmailRecord[] = [];

export function resetSentWaitlistEmails(): void {
  sentWaitlistEmails.length = 0;
  resetSentWaitlistOfferEmails();
}

function isWaitlistEmailCaptureEnabled(): boolean {
  if (env.NODE_ENV === 'production') {
    return false;
  }
  const activeNodeEnv = (process.env.NODE_ENV || env.NODE_ENV || 'development')
    .trim()
    .toLowerCase();
  return activeNodeEnv === 'test';
}

export function recordCapturedWaitlistEmailForTest(record: SentEmailRecord): void {
  if (!isWaitlistEmailCaptureEnabled()) {
    return;
  }
  while (sentWaitlistEmails.length >= MAX_CAPTURED_WAITLIST_EMAILS) {
    sentWaitlistEmails.shift();
  }
  sentWaitlistEmails.push(record);
}

function extractOfferTokenForRedaction(payload: WaitlistOfferEmailPayload): string {
  if (payload.offerToken) return payload.offerToken;
  try {
    const parsed = new URL(payload.claimUrl);
    return (
      parsed.searchParams.get('offerToken') ||
      parsed.searchParams.get('waitlistToken') ||
      parsed.searchParams.get('declineOffer') ||
      ''
    );
  } catch {
    return '';
  }
}

/**
 * Direct Resend dispatch wrapper for waitlist offer emails.
 * Production waitlist offer notifications are durably queued and dispatched via EmailOutbox
 * (`WAITLIST_OFFER`), which calls `sendWaitlistOfferResendEmail` directly.
 */
export async function sendWaitlistOfferEmail(
  payload: WaitlistOfferEmailPayload
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const offerToken = extractOfferTokenForRedaction(payload);
  const expiresInMinutes =
    payload.expiresInMinutes ??
    Math.max(1, Math.round((payload.expiresAt.getTime() - Date.now()) / 60_000));
  const idempotencyKey =
    payload.idempotencyKey ||
    (payload.offerId
      ? `waitlist-offer:${payload.offerId}`
      : `waitlist-offer:${crypto.randomUUID()}`);

  try {
    const result = await sendWaitlistOfferResendEmail({
      to: payload.to,
      snapshot: {
        templateVersion: WAITLIST_OFFER_TEMPLATE_VERSION,
        waitlistOfferId: payload.offerId || idempotencyKey,
        eventId: payload.eventId || '',
        clientOrigin: normalizeClientOrigin(),
        fromEmail: resolveEmailFrom(),
        customerName: payload.customerName,
        eventTitle: payload.eventTitle,
        eventSlug: payload.eventSlug,
        tierName: payload.tierName,
        quantity: payload.quantity,
        expiresInMinutes,
        expiresAtIso: payload.expiresAt.toISOString(),
      },
      claimUrl: payload.claimUrl,
      declineUrl: payload.declineUrl,
      offerToken,
      idempotencyKey,
    });

    if (result.provider === 'test-recorder') {
      recordCapturedWaitlistEmailForTest({
        id: result.messageId,
        to: payload.to,
        customerName: payload.customerName,
        eventTitle: payload.eventTitle,
        tierName: payload.tierName,
        quantity: payload.quantity,
        claimUrl: payload.claimUrl,
        declineUrl: payload.declineUrl,
        expiresAt: payload.expiresAt,
        sentAt: result.sentAt,
      });
    } else {
      console.info(
        `[WaitlistEmail] Dispatched waitlist offer provider=${result.provider} id=${result.messageId} event=${payload.eventSlug} tier="${payload.tierName}" qty=${payload.quantity} recipient=${maskEmailForLog(payload.to)} claimPath=${sanitizeUrlForLog(payload.claimUrl)} expiresAt=${payload.expiresAt.toISOString()}`
      );
    }

    return {
      success: true,
      messageId: result.messageId,
    };
  } catch (error: unknown) {
    const sensitive = [payload.claimUrl, payload.declineUrl, offerToken].filter(Boolean);
    const safeError = summarizeSafeErrorForLog(error, sensitive);
    console.error(
      `[WaitlistEmail] Failed to dispatch waitlist offer email recipient=${maskEmailForLog(payload.to)}:`,
      safeError
    );
    return {
      success: false,
      error: safeError.message || 'Failed to dispatch waitlist notification email',
    };
  }
}
