import { Request, Response, NextFunction } from 'express';
import { EventStatus, OrderStatus, TicketStatus, TicketTierStatus, Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import {
  isTicketTierSalesDisabled,
} from '../../utils/ticketTierState.js';
import { computeEffectiveSoldOut } from '../../utils/eventSoldOut.js';
import { listEventsQuerySchema, verifyEventPasswordSchema } from './events.schema.js';
import { NotFoundError, UnauthorizedError } from '../../utils/errors.js';
import {
  checkPasswordRateLimit,
  recordFailedPasswordAttempt,
  clearPasswordRateLimit,
  verifyEventPasswordMatch,
  signEventAccessToken,
  verifyEventAccessToken,
} from './passwordAccess.service.js';
import { calculateDisplayPriceFromGross } from '../checkout/checkout.financials.js';
import { env } from '../../config/env.js';
import {
  buildEventSocialMetadata,
  isEventPubliclyPublished,
  renderCrawlerHtml,
} from './eventMetadata.service.js';

export async function listEvents(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const query = listEventsQuerySchema.parse(req.query);
    const { search, category, city, featuredOnly, timeFilter, sortBy = 'date_asc', page, limit } = query;

    const where: Prisma.EventWhereInput = {
      status: EventStatus.PUBLISHED,
      showOnExplore: true,
    };

    if (search && search.trim().length > 0) {
      where.OR = [
        { title: { contains: search.trim(), mode: 'insensitive' } },
        { tagline: { contains: search.trim(), mode: 'insensitive' } },
        { description: { contains: search.trim(), mode: 'insensitive' } },
        { venueName: { contains: search.trim(), mode: 'insensitive' } },
        { city: { contains: search.trim(), mode: 'insensitive' } },
      ];
    }

    if (category) {
      where.category = category;
    }

    if (city) {
      where.city = { equals: city.trim(), mode: 'insensitive' };
    }

    if (featuredOnly) {
      where.isFeatured = true;
    }

    // Support simulated reference time in non-production environments for automated time testing
    const now =
      process.env.NODE_ENV !== 'production' && req.headers['x-simulated-now']
        ? new Date(req.headers['x-simulated-now'] as string)
        : new Date();

    if (timeFilter === 'today') {
      // Find events whose duration overlaps today according to their configured IANA timezone.
      // Note: startAt and endAt are stored as TIMESTAMP WITHOUT TIME ZONE in UTC.
      // (startAt AT TIME ZONE 'UTC') produces TIMESTAMPTZ, then (AT TIME ZONE tz) converts to the local timestamp.
      const todayMatching = await prisma.$queryRaw<{ id: string }[]>`
        WITH valid_tz_events AS (
          SELECT
            id,
            CASE WHEN timezone IN (SELECT name FROM pg_timezone_names) THEN timezone ELSE 'UTC' END AS tz,
            ("startAt" AT TIME ZONE 'UTC') AS start_utc,
            ("endAt" AT TIME ZONE 'UTC') AS end_utc
          FROM "Event"
          WHERE status = 'PUBLISHED'
            AND "showOnExplore" = true
        )
        SELECT id
        FROM valid_tz_events
        WHERE
          (start_utc AT TIME ZONE tz) < (date_trunc('day', ${now}::timestamptz AT TIME ZONE tz) + interval '1 day')
          AND (
            (end_utc AT TIME ZONE tz) > date_trunc('day', ${now}::timestamptz AT TIME ZONE tz)
            OR
            (start_utc = end_utc AND (start_utc AT TIME ZONE tz) >= date_trunc('day', ${now}::timestamptz AT TIME ZONE tz))
          )
      `;
      where.id = { in: todayMatching.map((e) => e.id) };
    } else if (timeFilter === 'upcoming') {
      where.endAt = { gte: now };
    } else if (timeFilter === 'this_weekend') {
      const today = new Date();
      const dayOfWeek = today.getDay(); // 0 is Sunday, 5 is Friday, 6 is Saturday
      let daysUntilFriday: number;
      if (dayOfWeek === 0) {
        daysUntilFriday = -2; // Sunday: current weekend started Friday 2 days ago
      } else if (dayOfWeek === 6) {
        daysUntilFriday = -1; // Saturday: current weekend started yesterday
      } else {
        daysUntilFriday = 5 - dayOfWeek; // Mon-Fri: Friday of this week
      }

      const friday = new Date(today);
      friday.setDate(today.getDate() + daysUntilFriday);
      friday.setHours(12, 0, 0, 0);

      const sunday = new Date(friday);
      sunday.setDate(friday.getDate() + 2);
      sunday.setHours(23, 59, 59, 999);

      // Event belongs to this weekend if it overlaps [friday, sunday] and hasn't already ended
      where.startAt = { lte: sunday };
      where.endAt = { gte: now < friday ? friday : now };
    } else if (timeFilter === 'this_month') {
      const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
      where.startAt = { gte: now, lte: endOfMonth };
    }

    const skip = (page - 1) * limit;

    const dateOrder: Prisma.EventOrderByWithRelationInput =
      sortBy === 'date_desc' ? { startAt: 'desc' } : { startAt: 'asc' };

    const [events, total] = await Promise.all([
      prisma.event.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ isFeatured: 'desc' }, dateOrder],
        include: {
          organizer: {
            select: {
              id: true,
              name: true,
              avatarUrl: true,
              organizer: {
                select: {
                  displayName: true,
                  slug: true,
                  logoUrl: true,
                },
              },
            },
          },
          ticketTiers: {
            where: {
              isHidden: false,
              status: { not: TicketTierStatus.HIDDEN },
            },
            select: {
              id: true,
              name: true,
              priceInCents: true,
              currency: true,
              totalCapacity: true,
              soldQuantity: true,
              status: true,
              isHidden: true,
              salesDisabled: true,
            },
          },
        },
      }),
      prisma.event.count({ where }),
    ]);

    // Enhance events with lowest display price and availability status, ensuring passwordHash and internal override/asset metadata are stripped
    let enhancedEvents = events.map((event) => {
      const {
        passwordHash: _,
        coverImagePublicId: _coverImagePublicId,
        isManuallySoldOut: _manualSoldOut,
        manuallySoldOutAt: _manualSoldOutAt,
        manuallySoldOutByUserId: _manualSoldOutByUserId,
        ...eventWithoutHash
      } = event;
      const tiersWithDisplay = event.ticketTiers.map((t) => ({
        ...t,
        isHidden: false,
        salesDisabled: isTicketTierSalesDisabled(t),
        grossPriceInCents: t.priceInCents,
        displayPriceInCents: calculateDisplayPriceFromGross(t.priceInCents),
      }));

      const purchasablePriceCandidates = tiersWithDisplay.filter((t) => !t.salesDisabled);
      const priceSourceTiers =
        purchasablePriceCandidates.length > 0 ? purchasablePriceCandidates : tiersWithDisplay;

      const minPrice =
        priceSourceTiers.length > 0
          ? Math.min(...priceSourceTiers.map((t) => t.displayPriceInCents))
          : 0;

      const currency = event.ticketTiers[0]?.currency || 'USD';
      const isSoldOut = computeEffectiveSoldOut({
        isManuallySoldOut: event.isManuallySoldOut,
        ticketTiers: tiersWithDisplay,
      });

      return {
        ...eventWithoutHash,
        ticketTiers: tiersWithDisplay,
        minPriceInCents: minPrice,
        currency,
        isSoldOut,
        tierCount: tiersWithDisplay.length,
      };
    });

    if (sortBy === 'price_asc') {
      enhancedEvents = enhancedEvents.sort((a, b) => (a.minPriceInCents || 0) - (b.minPriceInCents || 0));
    } else if (sortBy === 'price_desc') {
      enhancedEvents = enhancedEvents.sort((a, b) => (b.minPriceInCents || 0) - (a.minPriceInCents || 0));
    }

    res.json({
      success: true,
      data: {
        events: enhancedEvents,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          hasMore: skip + events.length < total,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getEventBySlug(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { slug } = req.params;

    const event = await prisma.event.findUnique({
      where: { slug },
      include: {
        organizer: {
          select: {
            id: true,
            name: true,
            avatarUrl: true,
            organizer: {
              select: {
                displayName: true,
                slug: true,
                bio: true,
                websiteUrl: true,
                instagramHandle: true,
                twitterHandle: true,
                logoUrl: true,
              },
            },
          },
        },
        ticketTiers: {
          where: {
            isHidden: false,
            status: { not: TicketTierStatus.HIDDEN },
          },
          orderBy: { priceInCents: 'asc' },
          select: {
            id: true,
            name: true,
            description: true,
            priceInCents: true,
            currency: true,
            totalCapacity: true,
            reservedQuantity: true,
            soldQuantity: true,
            minPerOrder: true,
            maxPerOrder: true,
            salesStartAt: true,
            salesEndAt: true,
            validityStartAt: true,
            validityEndAt: true,
            status: true,
            isHidden: true,
            salesDisabled: true,
            waitlistEnabled: true,
          },
        },
        galleryImages: {
          orderBy: { displayOrder: 'asc' },
          select: {
            id: true,
            imageUrl: true,
            displayOrder: true,
          },
        },
        features: {
          orderBy: { displayOrder: 'asc' },
          select: {
            id: true,
            name: true,
            type: true,
            imageUrl: true,
            description: true,
            displayOrder: true,
          },
        },
        series: {
          select: {
            id: true,
            title: true,
            frequency: true,
            interval: true,
            byWeekday: true,
            events: {
              where: {
                status: EventStatus.PUBLISHED,
                endAt: { gte: new Date() },
              },
              orderBy: { startAt: 'asc' },
              take: 6,
              select: {
                id: true,
                slug: true,
                occurrenceIndex: true,
                startAt: true,
                endAt: true,
              },
            },
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundError(`Event with slug '${slug}' was not found`);
    }

    const accessToken =
      (req.headers['x-event-access-token'] as string) ||
      (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.substring(7)
        : undefined);

    const hasTokenAccess = accessToken ? verifyEventAccessToken(accessToken, event.id, event.passwordHash) : false;
    const isOwner = req.user && (req.user.userId === event.organizerId || req.user.role === 'ADMIN');
    const hasAccess = !event.isPasswordProtected || hasTokenAccess || Boolean(isOwner);

    // If password-protected and unauthenticated, return sanitized teaser without sensitive content
    if (event.isPasswordProtected && !hasAccess) {
      res.json({
        success: true,
        data: {
          event: {
            id: event.id,
            slug: event.slug,
            title: event.title,
            tagline: event.tagline,
            coverImageUrl: event.coverImageUrl,
            thumbnailUrl: event.thumbnailUrl,
            category: event.category,
            city: event.city,
            country: event.country,
            startAt: event.startAt,
            endAt: event.endAt,
            timezone: event.timezone,
            isPasswordProtected: true,
            isLocked: true,
            hasAccess: false,
            organizer: event.organizer,
            ticketTiers: [],
            galleryImages: [],
            features: [],
            youtubeVideoId: null,
            youtubeVideoUrl: null,
            guestCount: null,
            description: null,
            venueName: event.venueName,
            venueAddress: null,
          },
        },
      });
      return;
    }

    // Calculate available remaining tickets per tier and all-in display prices
    const now = new Date();
    const isManuallySoldOut = Boolean(event.isManuallySoldOut);
    const tiersWithAvailability = event.ticketTiers.map((tier) => {
      const rawRemaining = Math.max(0, tier.totalCapacity - tier.soldQuantity - tier.reservedQuantity);
      const remaining = isManuallySoldOut ? 0 : rawRemaining;
      const displayPriceInCents = calculateDisplayPriceFromGross(tier.priceInCents);
      const isSalesPending = Boolean(tier.salesStartAt && new Date(tier.salesStartAt) > now);
      const isSalesEnded = Boolean(tier.salesEndAt && new Date(tier.salesEndAt) < now);
      const salesDisabled = isTicketTierSalesDisabled(tier);

      return {
        ...tier,
        isHidden: false,
        salesDisabled,
        grossPriceInCents: tier.priceInCents,
        displayPriceInCents,
        remainingCapacity: remaining,
        isSalesPending,
        isSalesEnded,
        isAvailable:
          !isManuallySoldOut &&
          !salesDisabled &&
          tier.status === 'ACTIVE' &&
          remaining > 0 &&
          !isSalesPending &&
          !isSalesEnded,
      };
    });

    const isSoldOut = computeEffectiveSoldOut({
      isManuallySoldOut,
      ticketTiers: event.ticketTiers,
    });

    const activePriceTiers = tiersWithAvailability.filter((t) => !t.salesDisabled);
    const priceSourceTiers =
      activePriceTiers.length > 0 ? activePriceTiers : tiersWithAvailability;
    const minPriceInCents =
      priceSourceTiers.length > 0
        ? Math.min(...priceSourceTiers.map((t) => t.displayPriceInCents))
        : 0;

    // Compute verified attendee count if guest count is not hidden
    let guestCount: number | null = null;
    if (!event.hideGuestCount) {
      guestCount = await prisma.ticket.count({
        where: {
          eventId: event.id,
          status: { in: [TicketStatus.ISSUED, TicketStatus.CHECKED_IN] },
          order: {
            status: OrderStatus.COMPLETED,
          },
        },
      });
    }

    const {
      passwordHash: _,
      coverImagePublicId: _coverImagePublicId,
      isManuallySoldOut: _manualSoldOut,
      manuallySoldOutAt: _manualSoldOutAt,
      manuallySoldOutByUserId: _manualSoldOutByUserId,
      ...eventWithoutHash
    } = event;

    res.json({
      success: true,
      data: {
        event: {
          ...eventWithoutHash,
          minPriceInCents,
          isSoldOut,
          isLocked: false,
          hasAccess: true,
          guestCount,
          ticketTiers: tiersWithAvailability,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function verifyEventPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { slug } = req.params;
    const { password } = verifyEventPasswordSchema.parse(req.body);

    const event = await prisma.event.findUnique({
      where: { slug },
      select: {
        id: true,
        slug: true,
        isPasswordProtected: true,
        passwordHash: true,
      },
    });

    if (!event) {
      throw new NotFoundError(`Event with slug '${slug}' was not found`);
    }

    if (!event.isPasswordProtected || !event.passwordHash) {
      res.json({
        success: true,
        data: {
          hasAccess: true,
          message: 'Event is not password protected',
        },
      });
      return;
    }

    const clientIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      req.ip ||
      'unknown';
    const rateLimitKey = `${clientIp}:${event.id}`;

    checkPasswordRateLimit(rateLimitKey);

    const isMatch = await verifyEventPasswordMatch(password, event.passwordHash);
    if (!isMatch) {
      recordFailedPasswordAttempt(rateLimitKey);
      throw new UnauthorizedError('Incorrect password');
    }

    clearPasswordRateLimit(rateLimitKey);
    const eventAccessToken = signEventAccessToken(event.id, event.passwordHash);

    res.json({
      success: true,
      data: {
        eventAccessToken,
        eventId: event.id,
        hasAccess: true,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getFeaturedEvents(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const events = await prisma.event.findMany({
      where: {
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
        isFeatured: true,
        endAt: { gte: new Date() },
      },
      take: 4,
      orderBy: { startAt: 'asc' },
      include: {
        ticketTiers: {
          where: {
            isHidden: false,
            status: { not: TicketTierStatus.HIDDEN },
          },
          select: {
            priceInCents: true,
            currency: true,
            totalCapacity: true,
            soldQuantity: true,
            status: true,
            isHidden: true,
            salesDisabled: true,
          },
        },
      },
    });

    const enhanced = events.map((e) => {
      const {
        passwordHash: _,
        coverImagePublicId: _coverImagePublicId,
        isManuallySoldOut: _manualSoldOut,
        manuallySoldOutAt: _manualSoldOutAt,
        manuallySoldOutByUserId: _manualSoldOutByUserId,
        ...clean
      } = e;
      const tiersWithDisplay = clean.ticketTiers.map((t) => ({
        ...t,
        isHidden: false,
        salesDisabled: isTicketTierSalesDisabled(t),
        grossPriceInCents: t.priceInCents,
        displayPriceInCents: calculateDisplayPriceFromGross(t.priceInCents),
      }));
      const activePriceTiers = tiersWithDisplay.filter((t) => !t.salesDisabled);
      const priceSourceTiers =
        activePriceTiers.length > 0 ? activePriceTiers : tiersWithDisplay;
      const isSoldOut = computeEffectiveSoldOut({
        isManuallySoldOut: e.isManuallySoldOut,
        ticketTiers: tiersWithDisplay,
      });
      return {
        ...clean,
        ticketTiers: tiersWithDisplay,
        minPriceInCents: priceSourceTiers.length > 0 ? Math.min(...priceSourceTiers.map((t) => t.displayPriceInCents)) : 0,
        currency: clean.ticketTiers[0]?.currency || 'USD',
        isSoldOut,
      };
    });

    res.json({
      success: true,
      data: { events: enhanced },
    });
  } catch (error) {
    next(error);
  }
}

export async function getCities(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const cities = await prisma.event.findMany({
      where: {
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
      },
      select: { city: true },
      distinct: ['city'],
    });

    res.json({
      success: true,
      data: { cities: cities.map((c) => c.city) },
    });
  } catch (error) {
    next(error);
  }
}

const PUBLIC_METADATA_EVENT_SELECT = {
  id: true,
  slug: true,
  title: true,
  tagline: true,
  description: true,
  coverImageUrl: true,
  isPasswordProtected: true,
  status: true,
} as const;

async function findPublishedEventForMetadata(rawSlug: string) {
  const event = await prisma.event.findFirst({
    where: {
      OR: [{ slug: rawSlug }, { id: rawSlug }],
    },
    select: PUBLIC_METADATA_EVENT_SELECT,
  });

  if (!isEventPubliclyPublished(event)) {
    return null;
  }

  return event;
}

/**
 * Serves crawler-readable Open Graph and Twitter Card HTML for published event pages.
 * Never emits a self-refresh meta tag or HTTP redirect on /events/:slug.
 */
export async function handlePublicEventCrawler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (typeof res.set === 'function') {
      res.set('Vary', 'User-Agent');
    }

    const rawSlug = req.params.slug;
    if (!rawSlug) {
      res.status(404).type('html').send(
        '<!DOCTYPE html><html><head><title>Event Not Found | Outside.vip</title></head><body><h1>Event Not Found</h1></body></html>'
      );
      return;
    }

    // Only PUBLISHED events are publicly discoverable and expose crawler metadata
    const event = await findPublishedEventForMetadata(rawSlug);
    if (!event) {
      res.status(404).type('html').send(
        '<!DOCTYPE html><html><head><title>Event Not Found | Outside.vip</title></head><body><h1>Event Not Found</h1></body></html>'
      );
      return;
    }

    const baseUrl = (env.CLIENT_URL || 'https://outside.vip').replace(/\/+$/, '');

    // Build social preview metadata
    const metadata = buildEventSocialMetadata(event, { baseUrl });

    // Render loop-free crawler HTML (no self-refresh tag or redirect on /events/:slug)
    res.status(200).type('html').send(renderCrawlerHtml(metadata));
  } catch (err) {
    next(err);
  }
}

/**
 * Returns JSON social preview metadata for a PUBLISHED event.
 */
export async function getEventSocialMetadata(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const rawSlug = req.params.slug;
    const event = rawSlug ? await findPublishedEventForMetadata(rawSlug) : null;

    // Only PUBLISHED events expose public social preview metadata
    if (!event) {
      throw new NotFoundError('Event not found');
    }

    const baseUrl = (env.CLIENT_URL || 'https://outside.vip').replace(/\/+$/, '');
    const metadata = buildEventSocialMetadata(event, { baseUrl });

    res.json({
      success: true,
      metadata,
    });
  } catch (err) {
    next(err);
  }
}
