import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma.js';
import { stripe } from '../../lib/stripe.js';
import { fulfillPaidOrder, cancelOrderFromPaymentIntent } from '../webhooks/webhook.service.js';
import { verifyScopedTicketAccessToken } from '../../lib/email.service.js';
import { resolveEventAuthorization } from '../eventTeam/eventTeam.permissions.js';
import { NotFoundError, ForbiddenError, UnauthorizedError, BadRequestError } from '../../utils/errors.js';
import { redactLogString } from '../../utils/logRedaction.js';
import {
  enforceRedisSlidingWindowLimit,
  extractClientIpForRateLimit,
  hashRateLimitIdentifier,
  resetSlidingWindowRateLimitsByPrefixForTests,
} from '../../lib/session.service.js';
import {
  filterEligiblePdfTickets,
  generateTicketsPdf,
  isTicketAdmissionEligible,
} from './ticketPdf.service.js';

export const TICKET_PDF_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const TICKET_PDF_REQ_AUTH_USER_MAX = 30;
export const TICKET_PDF_REQ_IP_MAX = 60;
export const TICKET_PDF_REQ_ANON_IP_MAX = 30;
export const TICKET_PDF_RENDER_AUTH_USER_MAX = 15;
export const TICKET_PDF_RENDER_AUTH_IP_MAX = 30;
export const TICKET_PDF_RENDER_GUEST_ORDER_MAX = 10;
export const TICKET_PDF_RENDER_GUEST_IP_MAX = 20;

const TICKET_PDF_REQ_USER_PREFIX = 'ticket_pdf_req_user:';
const TICKET_PDF_REQ_IP_PREFIX = 'ticket_pdf_req_ip:';
const TICKET_PDF_RENDER_USER_PREFIX = 'ticket_pdf_render_user:';
const TICKET_PDF_RENDER_ORDER_PREFIX = 'ticket_pdf_render_order:';
const TICKET_PDF_RENDER_IP_PREFIX = 'ticket_pdf_render_ip:';

export async function resetTicketPdfRateLimits(): Promise<void> {
  await Promise.all([
    resetSlidingWindowRateLimitsByPrefixForTests(TICKET_PDF_REQ_USER_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(TICKET_PDF_REQ_IP_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(TICKET_PDF_RENDER_USER_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(TICKET_PDF_RENDER_ORDER_PREFIX),
    resetSlidingWindowRateLimitsByPrefixForTests(TICKET_PDF_RENDER_IP_PREFIX),
  ]);
}

const orderInclude = {
  event: {
    select: {
      id: true,
      slug: true,
      title: true,
      status: true,
      tagline: true,
      description: true,
      category: true,
      startAt: true,
      endAt: true,
      venueName: true,
      venueAddress: true,
      city: true,
      country: true,
      timezone: true,
      ageRestriction: true,
      coverImageUrl: true,
      organizerId: true,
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
  items: {
    include: {
      ticketTier: {
        select: {
          id: true,
          name: true,
          priceInCents: true,
          currency: true,
        },
      },
    },
  },
  tickets: {
    orderBy: { createdAt: 'asc' as const },
    select: {
      id: true,
      ticketToken: true,
      attendeeName: true,
      attendeeEmail: true,
      status: true,
      checkedInAt: true,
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
};

/**
 * Common order loader with reconciliation and strict access authorization.
 */
async function fetchAndAuthorizeOrder(req: Request, orderNumber: string) {
  const rawQueryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
  const rawHeaderToken =
    typeof req.headers['x-order-token'] === 'string' ? req.headers['x-order-token'] : undefined;
  const providedToken = rawQueryToken || rawHeaderToken;
  const rawTicketAccess =
    typeof req.query.ticketAccess === 'string'
      ? req.query.ticketAccess
      : typeof req.headers['x-ticket-access-token'] === 'string'
        ? req.headers['x-ticket-access-token']
        : undefined;
  const paramTicketId = typeof req.params.ticketId === 'string' ? req.params.ticketId : undefined;
  const queryTicketId = typeof req.query.ticketId === 'string' ? req.query.ticketId : undefined;
  if (req.query.ticketId !== undefined && typeof req.query.ticketId !== 'string') {
    throw new BadRequestError('Invalid ticketId query parameter');
  }
  if (paramTicketId && queryTicketId && paramTicketId !== queryTicketId) {
    throw new ForbiddenError('Conflicting ticket identifier parameters.');
  }
  const requestedTicketId = paramTicketId || queryTicketId;
  const hasSuppliedTokenInput =
    req.query.token !== undefined ||
    req.headers['x-order-token'] !== undefined ||
    req.query.ticketAccess !== undefined ||
    req.headers['x-ticket-access-token'] !== undefined;

  let order = await prisma.order.findUnique({
    where: { orderNumber },
    include: orderInclude,
  });

  if (!order) {
    throw new NotFoundError(`Order with number '${orderNumber}' not found`);
  }

  // Access authorization check:
  // 1. Valid order access token provided in query or header (guest checkout link)
  // 2. OR authenticated user who owns the order
  // 3. OR admin user
  // 4. OR organizer of the event / delegated Event Admin with canViewOrders
  // 5. OR scoped single-ticket recovery bearer credential bound strictly to (orderId, ticketId)
  const hasValidAccessToken = (() => {
    if (
      typeof order.orderAccessToken !== 'string' ||
      order.orderAccessToken.length === 0 ||
      typeof providedToken !== 'string' ||
      providedToken.length === 0
    ) {
      return false;
    }
    const expected = Buffer.from(order.orderAccessToken, 'utf8');
    const supplied = Buffer.from(providedToken, 'utf8');
    if (expected.length !== supplied.length) return false;
    return crypto.timingSafeEqual(expected, supplied);
  })();

  const isOwner =
    Boolean(req.user?.userId) && Boolean(order.userId) && req.user?.userId === order.userId;

  const isAdmin = req.user?.role === 'ADMIN';

  const isOrganizer =
    Boolean(req.user?.userId) && order.event?.organizerId === req.user?.userId;

  let isTeamOrderViewer = false;
  if (!hasValidAccessToken && !isOwner && !isAdmin && !isOrganizer && req.user && order.event?.id) {
    try {
      await resolveEventAuthorization(order.event.id, req.user, 'canViewOrders');
      isTeamOrderViewer = true;
    } catch {
      isTeamOrderViewer = false;
    }
  }

  const hasValidScopedTicketAccess = Boolean(
    !hasValidAccessToken &&
      typeof order.orderAccessToken === 'string' &&
      order.orderAccessToken.length > 0 &&
      typeof rawTicketAccess === 'string' &&
      rawTicketAccess.length > 0 &&
      typeof requestedTicketId === 'string' &&
      requestedTicketId.length > 0 &&
      order.tickets.some((t) => t.id === requestedTicketId) &&
      verifyScopedTicketAccessToken({
        orderId: order.id,
        ticketId: requestedTicketId,
        orderAccessToken: order.orderAccessToken,
        suppliedToken: rawTicketAccess,
      })
  );

  if (
    !hasValidAccessToken &&
    !isOwner &&
    !isAdmin &&
    !isOrganizer &&
    !isTeamOrderViewer &&
    !hasValidScopedTicketAccess
  ) {
    if (!hasSuppliedTokenInput && !req.user) {
      throw new UnauthorizedError('Order access token or authentication required to access this order');
    }
    throw new ForbiddenError('You do not have permission to access details for this order');
  }

  // Resilient reconciliation fallback:
  // If order is still PENDING and has a Stripe PaymentIntent ID,
  // verify with Stripe whether payment completed and fulfill idempotently.
  if (order.status === 'PENDING' && order.paymentReference) {
    try {
      const paymentIntent = await stripe.paymentIntents.retrieve(order.paymentReference);
      if (paymentIntent.status === 'succeeded') {
        await fulfillPaidOrder(paymentIntent);
        const refreshed = await prisma.order.findUnique({
          where: { orderNumber },
          include: orderInclude,
        });
        if (refreshed) {
          order = refreshed;
        }
      } else if (paymentIntent.status === 'canceled') {
        await cancelOrderFromPaymentIntent(paymentIntent);
        const refreshed = await prisma.order.findUnique({
          where: { orderNumber },
          include: orderInclude,
        });
        if (refreshed) {
          order = refreshed;
        }
      }
    } catch (err: any) {
      console.warn(`Payment reconciliation fallback failed for order ${orderNumber}:`, redactLogString(String(err?.message || 'Unknown error')));
    }
  }

  const scopedTicketId =
    !hasValidAccessToken && !isOwner && !isAdmin && !isOrganizer && !isTeamOrderViewer && hasValidScopedTicketAccess
      ? requestedTicketId!
      : null;

  return { order, scopedTicketId };
}

export async function getOrderByOrderNumber(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { orderNumber } = req.params;
    const { order, scopedTicketId } = await fetchAndAuthorizeOrder(req, orderNumber);

    const visibleTickets = scopedTicketId
      ? (order.tickets || []).filter((t) => t.id === scopedTicketId)
      : order.tickets || [];

    const itemUnitPriceByTierId = new Map<string, number>();
    for (const item of order.items || []) {
      itemUnitPriceByTierId.set(item.ticketTierId, item.unitPriceInCents);
    }

    const isComplimentaryOrder = Boolean(order.isComplimentary);
    const isZeroValueOrder = isComplimentaryOrder || order.totalInCents === 0;

    const visibleItems = scopedTicketId
      ? visibleTickets.map((t) => {
          const tierId = t.ticketTier?.id || '';
          const unitPriceInCents = isZeroValueOrder
            ? 0
            : itemUnitPriceByTierId.get(tierId) ?? t.ticketTier?.priceInCents ?? 0;
          return {
            id: `scoped_${t.id}`,
            orderId: order.id,
            ticketTierId: tierId,
            quantity: 1,
            unitPriceInCents,
            subtotalInCents: unitPriceInCents,
            ticketTier: t.ticketTier,
          };
        })
      : order.items;

    res.json({
      success: true,
      data: {
        order: {
          id: order.id,
          orderNumber: order.orderNumber,
          status: order.status,
          isComplimentary: isComplimentaryOrder,
          customerName: order.customerName,
          customerEmail: order.customerEmail,
          customerPhone: order.customerPhone,
          marketingConsent: order.marketingConsent,
          marketingConsentAt: order.marketingConsentAt,
          totalInCents: scopedTicketId
            ? isZeroValueOrder
              ? 0
              : visibleItems[0]?.subtotalInCents ?? 0
            : order.totalInCents,
          currency: order.currency,
          platformFeeInCents: scopedTicketId ? null : order.platformFeeInCents,
          organizerNetInCents: scopedTicketId ? null : order.organizerNetInCents,
          createdAt: order.createdAt,
          expiresAt: order.expiresAt,
          event: order.event,
          items: visibleItems,
          tickets: visibleTickets.map((t) => {
            const admissionEligible =
              order.status === 'COMPLETED' &&
              order.event?.status !== 'CANCELLED' &&
              isTicketAdmissionEligible(t.status);
            return {
              ...t,
              admissionEligible,
              ticketToken: admissionEligible ? t.ticketToken : null,
            };
          }),
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Stream/Download PDF for all tickets in the order (or a specific ticket if ticketId is passed).
 */
export async function downloadOrderTicketsPdf(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { orderNumber } = req.params;
    if (req.query.ticketId !== undefined && typeof req.query.ticketId !== 'string') {
      throw new BadRequestError('Invalid ticketId query parameter');
    }
    const paramTicketId = typeof req.params.ticketId === 'string' ? req.params.ticketId : undefined;
    const queryTicketId = typeof req.query.ticketId === 'string' ? req.query.ticketId : undefined;
    if (paramTicketId && queryTicketId && paramTicketId !== queryTicketId) {
      throw new ForbiddenError('Conflicting ticket identifier parameters.');
    }
    const specificTicketId = paramTicketId || queryTicketId;
    const authenticatedUserId = req.user?.userId;
    const ipHash = hashRateLimitIdentifier(extractClientIpForRateLimit(req));

    // 1. Outer request guard BEFORE DB lookup / Stripe reconciliation to prevent probing floods.
    if (authenticatedUserId) {
      await enforceRedisSlidingWindowLimit({
        key: `${TICKET_PDF_REQ_USER_PREFIX}${hashRateLimitIdentifier(authenticatedUserId)}`,
        maxRequests: TICKET_PDF_REQ_AUTH_USER_MAX,
        windowMs: TICKET_PDF_RATE_LIMIT_WINDOW_MS,
        message: 'Too many ticket PDF requests. Please wait before trying again.',
        code: 'TICKET_PDF_RATE_LIMIT',
      });
      await enforceRedisSlidingWindowLimit({
        key: `${TICKET_PDF_REQ_IP_PREFIX}${ipHash}`,
        maxRequests: TICKET_PDF_REQ_IP_MAX,
        windowMs: TICKET_PDF_RATE_LIMIT_WINDOW_MS,
        message: 'Too many ticket PDF requests from your network. Please wait before trying again.',
        code: 'TICKET_PDF_RATE_LIMIT',
      });
    } else {
      await enforceRedisSlidingWindowLimit({
        key: `${TICKET_PDF_REQ_IP_PREFIX}${ipHash}`,
        maxRequests: TICKET_PDF_REQ_ANON_IP_MAX,
        windowMs: TICKET_PDF_RATE_LIMIT_WINDOW_MS,
        message: 'Too many ticket PDF requests from your network. Please wait before trying again.',
        code: 'TICKET_PDF_RATE_LIMIT',
      });
    }

    const { order, scopedTicketId } = await fetchAndAuthorizeOrder(req, orderNumber);

    if (scopedTicketId && specificTicketId !== scopedTicketId) {
      throw new ForbiddenError('Access is restricted to the authorized ticket pass only.');
    }

    if (order.status !== 'COMPLETED') {
      throw new BadRequestError(
        `Tickets are only downloadable for confirmed and paid orders. Current order status: ${order.status}`
      );
    }

    if (order.event?.status === 'CANCELLED') {
      throw new BadRequestError(
        'This event has been cancelled. Admission passes are no longer valid or downloadable.',
        'EVENT_CANCELLED_NO_ADMISSION_PASSES'
      );
    }

    if (!order.tickets || order.tickets.length === 0) {
      throw new NotFoundError('No issued tickets found for this order.');
    }

    if (specificTicketId) {
      const targetTicket = order.tickets.find((t) => t.id === specificTicketId);
      if (!targetTicket) {
        throw new NotFoundError(`Ticket '${specificTicketId}' not found in order ${orderNumber}`);
      }
      if (!isTicketAdmissionEligible(targetTicket.status)) {
        throw new BadRequestError(
          `Ticket '${specificTicketId}' is not eligible for admission PDF download (status: ${targetTicket.status}).`,
          'TICKET_NOT_ELIGIBLE_FOR_PDF'
        );
      }
    }

    const eligibleTickets = filterEligiblePdfTickets(order.tickets, specificTicketId);
    if (eligibleTickets.length === 0) {
      throw new BadRequestError(
        'No eligible admission tickets remain for this order (all passes are cancelled, refunded, or refund pending).',
        'NO_ELIGIBLE_TICKETS_FOR_PDF'
      );
    }

    // 2. Authoritative render rate limit AFTER authorization & eligibility checks,
    // immediately BEFORE expensive PDF rendering and remote cover-image fetching.
    if (authenticatedUserId) {
      await enforceRedisSlidingWindowLimit({
        key: `${TICKET_PDF_RENDER_USER_PREFIX}${hashRateLimitIdentifier(authenticatedUserId)}`,
        maxRequests: TICKET_PDF_RENDER_AUTH_USER_MAX,
        windowMs: TICKET_PDF_RATE_LIMIT_WINDOW_MS,
        message: 'Too many ticket PDF downloads. Please wait before downloading again.',
        code: 'TICKET_PDF_RATE_LIMIT',
      });
      await enforceRedisSlidingWindowLimit({
        key: `${TICKET_PDF_RENDER_IP_PREFIX}${ipHash}`,
        maxRequests: TICKET_PDF_RENDER_AUTH_IP_MAX,
        windowMs: TICKET_PDF_RATE_LIMIT_WINDOW_MS,
        message: 'Too many ticket PDF downloads from your network. Please wait before downloading again.',
        code: 'TICKET_PDF_RATE_LIMIT',
      });
    } else {
      await enforceRedisSlidingWindowLimit({
        key: `${TICKET_PDF_RENDER_ORDER_PREFIX}${hashRateLimitIdentifier(order.id)}`,
        maxRequests: TICKET_PDF_RENDER_GUEST_ORDER_MAX,
        windowMs: TICKET_PDF_RATE_LIMIT_WINDOW_MS,
        message: 'Too many ticket PDF downloads for this order. Please wait before downloading again.',
        code: 'TICKET_PDF_RATE_LIMIT',
      });
      await enforceRedisSlidingWindowLimit({
        key: `${TICKET_PDF_RENDER_IP_PREFIX}${ipHash}`,
        maxRequests: TICKET_PDF_RENDER_GUEST_IP_MAX,
        windowMs: TICKET_PDF_RATE_LIMIT_WINDOW_MS,
        message: 'Too many ticket PDF downloads from your network. Please wait before downloading again.',
        code: 'TICKET_PDF_RATE_LIMIT',
      });
    }

    const pdfBuffer = await generateTicketsPdf(order as any, specificTicketId);

    const safeTitle = (order.event?.title || 'event')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 35);

    const filename = specificTicketId
      ? `outside-ticket-${safeTitle}-${order.orderNumber}.pdf`
      : `outside-passes-${safeTitle}-${order.orderNumber}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');

    res.send(pdfBuffer);
  } catch (error) {
    next(error);
  }
}

/**
 * Stream/Download PDF for a single specific ticket.
 */
export async function downloadSingleTicketPdf(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  return downloadOrderTicketsPdf(req, res, next);
}
