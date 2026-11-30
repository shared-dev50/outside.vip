import crypto from 'crypto';
import { env } from '../../config/env.js';
import { sanitizeUrlForLog, summarizeSafeErrorForLog } from '../../utils/logRedaction.js';
import { maskEmailForLog } from '../../lib/email.service.js';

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
}

export interface SentEmailRecord {
  id: string;
  to: string;
  customerName: string;
  eventTitle: string;
  tierName: string;
  quantity: number;
  claimUrl: string;
  expiresAt: Date;
  sentAt: Date;
}

// Non-production bounded capture of waitlist emails for automated test inspection.
export const sentWaitlistEmails: SentEmailRecord[] = [];

export function resetSentWaitlistEmails(): void {
  sentWaitlistEmails.length = 0;
}

function isWaitlistEmailCaptureEnabled(): boolean {
  if (env.NODE_ENV === 'production') {
    return false;
  }
  const activeNodeEnv = (process.env.NODE_ENV || env.NODE_ENV || 'development').trim().toLowerCase();
  return activeNodeEnv === 'test' || activeNodeEnv === 'development';
}

export async function sendWaitlistOfferEmail(
  payload: WaitlistOfferEmailPayload
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  try {
    const expiresAtIso = payload.expiresAt.toISOString();
    const messageId = `mail_wlot_${crypto.randomUUID()}`;

    if (isWaitlistEmailCaptureEnabled()) {
      const emailRecord: SentEmailRecord = {
        id: messageId,
        to: payload.to,
        customerName: payload.customerName,
        eventTitle: payload.eventTitle,
        tierName: payload.tierName,
        quantity: payload.quantity,
        claimUrl: payload.claimUrl,
        expiresAt: payload.expiresAt,
        sentAt: new Date(),
      };
      while (sentWaitlistEmails.length >= MAX_CAPTURED_WAITLIST_EMAILS) {
        sentWaitlistEmails.shift();
      }
      sentWaitlistEmails.push(emailRecord);
    }

    const activeNodeEnv = (process.env.NODE_ENV || env.NODE_ENV || 'development').trim().toLowerCase();
    if (activeNodeEnv !== 'test') {
      console.info(
        `[WaitlistEmail] Dispatched waitlist offer id=${messageId} event=${payload.eventSlug} tier="${payload.tierName}" qty=${payload.quantity} recipient=${maskEmailForLog(payload.to)} claimPath=${sanitizeUrlForLog(payload.claimUrl)} expiresAt=${expiresAtIso}`
      );
    }

    return {
      success: true,
      messageId,
    };
  } catch (error: unknown) {
    const safeError = summarizeSafeErrorForLog(error, [payload.claimUrl, payload.declineUrl]);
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
