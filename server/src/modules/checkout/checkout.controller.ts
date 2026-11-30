import { Request, Response, NextFunction } from 'express';
import { createCheckoutSessionSchema } from './checkout.schema.js';
import {
  CHECKOUT_RATE_LIMIT_WINDOW_MS,
  CHECKOUT_REQ_AUTH_USER_MAX,
  CHECKOUT_REQ_IP_MAX,
  CHECKOUT_REQ_IP_PREFIX,
  CHECKOUT_REQ_USER_PREFIX,
  createCheckoutSession,
  releaseExpiredReservations,
} from './checkout.service.js';
import { requireMaintenanceAuth } from '../../middleware/maintenanceAuth.js';
import {
  enforceRedisSlidingWindowLimit,
  extractClientIpForRateLimit,
  hashRateLimitIdentifier,
} from '../../lib/session.service.js';

export async function handleCreateCheckoutSession(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const headerToken = req.headers['x-event-access-token'] as string | undefined;
    const input = createCheckoutSessionSchema.parse({
      ...req.body,
      eventAccessToken: req.body.eventAccessToken || headerToken,
    });
    const userId = req.user?.userId;
    const clientIp = extractClientIpForRateLimit(req);
    const ipHash = hashRateLimitIdentifier(clientIp);

    if (userId) {
      await enforceRedisSlidingWindowLimit({
        key: `${CHECKOUT_REQ_USER_PREFIX}${hashRateLimitIdentifier(userId)}`,
        maxRequests: CHECKOUT_REQ_AUTH_USER_MAX,
        windowMs: CHECKOUT_RATE_LIMIT_WINDOW_MS,
        message: 'Too many checkout requests. Please wait before trying again.',
        code: 'CHECKOUT_RATE_LIMIT',
      });
    }

    await enforceRedisSlidingWindowLimit({
      key: `${CHECKOUT_REQ_IP_PREFIX}${ipHash}`,
      maxRequests: CHECKOUT_REQ_IP_MAX,
      windowMs: CHECKOUT_RATE_LIMIT_WINDOW_MS,
      message: 'Too many checkout requests from your network. Please wait before trying again.',
      code: 'CHECKOUT_RATE_LIMIT',
    });

    const result = await createCheckoutSession(input, userId, { clientIp });

    res.status(201).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleCleanupReservations(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const releasedCount = await releaseExpiredReservations();
    res.json({
      success: true,
      data: { releasedCount },
    });
  } catch (error) {
    next(error);
  }
}
