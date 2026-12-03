import { Request, Response, NextFunction } from 'express';
import { BadRequestError, UnauthorizedError } from '../../utils/errors.js';
import { extractClientIpForRateLimit } from '../../lib/session.service.js';
import {
  COMPLIMENTARY_IDEMPOTENCY_KEY_REGEX,
  issueComplimentaryTicketsBodySchema,
} from './complimentaryTickets.schemas.js';
import { issueComplimentaryTickets } from './complimentaryTickets.service.js';

export async function handleIssueComplimentaryTickets(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to issue complimentary tickets.');
    }

    const eventId = typeof req.params.eventId === 'string' ? req.params.eventId.trim() : '';
    if (!eventId) {
      throw new BadRequestError('Event ID is required.');
    }

    const parsed = issueComplimentaryTicketsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError(
        parsed.error.errors[0]?.message || 'Invalid complimentary ticket request payload.'
      );
    }

    const rawHeaderKey =
      typeof req.headers['idempotency-key'] === 'string'
        ? req.headers['idempotency-key'].trim()
        : undefined;

    if (rawHeaderKey !== undefined) {
      if (rawHeaderKey.length < 8 || rawHeaderKey.length > 128 || !COMPLIMENTARY_IDEMPOTENCY_KEY_REGEX.test(rawHeaderKey)) {
        throw new BadRequestError(
          'Idempotency-Key header must be 8-128 characters using letters, numbers, dots, underscores, colons, or hyphens.'
        );
      }
    }

    if (rawHeaderKey && parsed.data.idempotencyKey && rawHeaderKey !== parsed.data.idempotencyKey) {
      throw new BadRequestError('Conflicting Idempotency-Key header and body idempotencyKey.');
    }

    const clientIdempotencyKey = rawHeaderKey || parsed.data.idempotencyKey;

    const result = await issueComplimentaryTickets({
      eventId,
      actor: {
        userId: req.user.userId,
        role: req.user.role,
        email: req.user.email,
      },
      input: parsed.data,
      clientIdempotencyKey,
      ipAddress: extractClientIpForRateLimit(req),
    });

    res.status(result.replayed ? 200 : 201).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
