import { NextFunction, Request, Response } from 'express';
import { maskEmailForLog, sendContactFormEmail } from '../../lib/email.service.js';
import {
  enforceRedisSlidingWindowLimit,
  extractClientIpForRateLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';
import { BadRequestError, ServiceUnavailableError } from '../../utils/errors.js';
import { contactSubmissionSchema } from './contact.schema.js';

export const CONTACT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const CONTACT_IP_MAX_REQUESTS = 5;

const CONTACT_IP_LIMIT_PREFIX = 'contact_form_ip:';

export async function resetContactRateLimits(): Promise<void> {
  await resetSlidingWindowRateLimitsByPrefixForTests(CONTACT_IP_LIMIT_PREFIX);
}

/**
 * Public visitor contact form endpoint (`POST /api/contact`).
 * Enforces IP rate limiting, schema validation/header-injection rejection,
 * honeypot spam checks, and fixed-recipient delivery to outsidevip.events@gmail.com.
 */
export async function handleSubmitContactForm(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const clientIp = extractClientIpForRateLimit(req);
    await enforceRedisSlidingWindowLimit({
      key: `${CONTACT_IP_LIMIT_PREFIX}${hashRateLimitIdentifier(clientIp)}`,
      maxRequests: CONTACT_IP_MAX_REQUESTS,
      windowMs: CONTACT_RATE_LIMIT_WINDOW_MS,
      message: 'Too many contact requests from your network. Please wait a few minutes before trying again.',
      code: 'CONTACT_RATE_LIMIT',
    });

    const parsed = contactSubmissionSchema.parse(req.body ?? {});

    if (typeof parsed.website === 'string' && parsed.website.trim().length > 0) {
      throw new BadRequestError(
        'Unable to process your submission.',
        'CONTACT_SPAM_DETECTED'
      );
    }

    try {
      await sendContactFormEmail({
        name: parsed.name,
        senderEmail: parsed.email,
        subject: parsed.subject,
        message: parsed.message,
      });
    } catch {
      console.warn(
        `[Contact] Delivery failed for inquiry from ${maskEmailForLog(parsed.email)}`
      );
      throw new ServiceUnavailableError(
        'Unable to send your message right now. Please try again shortly.',
        'CONTACT_DELIVERY_FAILED'
      );
    }

    res.status(200).json({
      success: true,
      data: {
        submitted: true,
        message: 'Your message has been sent. Our team will follow up via email.',
      },
    });
  } catch (error) {
    next(error);
  }
}
