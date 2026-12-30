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
  enforceEventPasswordRateLimit,
  verifyEventPasswordMatch,
  signEventAccessToken,
  verifyEventAccessToken,
} from './passwordAccess.service.js';
import { extractClientIpForRateLimit } from '../../lib/session.service.js';
import { calculateDisplayPriceFromGross } from '../checkout/checkout.financials.js';
import { env } from '../../config/env.js';
import {
  buildEventSocialMetadata,
  isEventPubliclyVisible,
  renderCrawlerHtml,
} from './eventMetadata.service.js';
import { sanitizePersistedHttpUrl } from '../../utils/safeUrl.js';

function resolveReferenceNow(req: Request): Date {
  if (process.env.NODE_ENV !== 'production' && req.headers['x-simulated-now']) {
    const parsed = new Date(req.headers['x-simulated-now'] as string);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date();
}

function sanitizeOrganizerContactUrls<
  T extends {
    avatarUrl?: string | null;
    organizer?: {
      websiteUrl?: string | null;
      logoUrl?: string | null;
      [key: string]: any;
    } | null;
    [key: string]: any;
  } | null | undefined,
>(organizerUser: T): T {
  if (!organizerUser) return organizerUser;
  return {
    ...organizerUser,
    ...(organizerUser.avatarUrl !== undefined && {
      avatarUrl: sanitizePersistedHttpUrl(organizerUser.avatarUrl),
    }),
    ...(organizerUser.organizer !== undefined && {
      organizer: organizerUser.organizer
        ? {
            ...organizerUser.organizer,
            ...(organizerUser.organizer.websiteUrl !== undefined && {
              websiteUrl: sanitizePersistedHttpUrl(organizerUser.organizer.websiteUrl),
            }),
            ...(organizerUser.organizer.logoUrl !== undefined && {
              logoUrl: sanitizePersistedHttpUrl(organizerUser.organizer.logoUrl),
            }),
          }
        : null,
    }),
  };
}

/**
 * Shared public discovery serializer used by listEvents and getFeaturedEvents.
 * Enforces strict confidentiality for password-protected events by redacting
 * protected details, ticket tiers, pricing, and availability status.
 */
function sanitizePublicDiscoveryEvent<
  T extends {
    isPasswordProtected?: boolean;
    passwordHash?: string | null;
    coverImagePublicId?: string | null;
    isManuallySoldOut?: boolean;
    manuallySoldOutAt?: Date | null;
    manuallySoldOutByUserId?: string | null;
    preLaunchNotifiedAt?: Date | null;
    preLaunchNotifiedByUserId?: string | null;
    preLaunchBroadcastStatus?: string | null;
    preLaunchBroadcastEnqueuedAt?: Date | null;
    preLaunchBroadcastLeaseUntil?: Date | null;
    preLaunchBroadcastRecipientCount?: number | null;
    preLaunchBroadcastError?: string | null;
    payoutDetailsId?: string | null;
    cancelledByUserId?: string | null;
    status?: EventStatus | string;
    hideGuestCount?: boolean;
    coverImageUrl?: string | null;
    thumbnailUrl?: string | null;
    organizer?: {
      avatarUrl?: string | null;
      organizer?: {
        websiteUrl?: string | null;
        logoUrl?: string | null;
        [key: string]: any;
      } | null;
      [key: string]: any;
    } | null;
    ticketTiers: Array<{
      priceInCents: number;
      currency: string;
      totalCapacity: number;
      soldQuantity: number;
      reservedQuantity?: number;
      status: TicketTierStatus | string;
      isHidden: boolean;
      salesDisabled: boolean;
      isManuallySoldOut?: boolean;
      manuallySoldOutAt?: Date | null;
      manuallySoldOutByUserId?: string | null;
    }>;
  },
>(event: T, options?: { includeTierCount?: boolean }) {
  const {
    passwordHash: _passwordHash,
    coverImagePublicId: _coverImagePublicId,
    isManuallySoldOut: rawManualSoldOut,
    manuallySoldOutAt: _manuallySoldOutAt,
    manuallySoldOutByUserId: _manuallySoldOutByUserId,
    preLaunchNotifiedAt: _preLaunchNotifiedAt,
    preLaunchNotifiedByUserId: _preLaunchNotifiedByUserId,
    preLaunchBroadcastStatus: _preLaunchBroadcastStatus,
    preLaunchBroadcastEnqueuedAt: _preLaunchBroadcastEnqueuedAt,
    preLaunchBroadcastLeaseUntil: _preLaunchBroadcastLeaseUntil,
    preLaunchBroadcastRecipientCount: _preLaunchBroadcastRecipientCount,
    preLaunchBroadcastError: _preLaunchBroadcastError,
    payoutDetailsId: _payoutDetailsId,
    cancelledByUserId: _cancelledByUserId,
    ...clean
  } = event;

  const isPreLaunch = clean.status === EventStatus.PRE_LAUNCH;

  if (clean.isPasswordProtected) {
    return {
      ...clean,
      isPreLaunch,
      coverImageUrl: sanitizePersistedHttpUrl(clean.coverImageUrl) ?? '',
      thumbnailUrl: sanitizePersistedHttpUrl(clean.thumbnailUrl),
      organizer: sanitizeOrganizerContactUrls(clean.organizer),
      description: null,
      venueAddress: null,
      youtubeVideoId: null,
      youtubeVideoUrl: null,
      ticketTiers: [],
      minPriceInCents: null as number | null,
      currency: null as string | null,
      isSoldOut: null as boolean | null,
      isLocked: true,
      hasAccess: false,
      ...(options?.includeTierCount ? { tierCount: 0 } : {}),
    };
  }

  const hideCounts = Boolean(clean.hideGuestCount);

  const isSoldOut = isPreLaunch
    ? false
    : computeEffectiveSoldOut({
        status: clean.status,
        isManuallySoldOut: rawManualSoldOut,
        ticketTiers: clean.ticketTiers.map((t) => ({
          ...t,
          isHidden: false,
          salesDisabled: isTicketTierSalesDisabled(t),
        })),
      });

  const tiersWithDisplay = clean.ticketTiers.map((t) => {
    const {
      isManuallySoldOut: rawTierManualSoldOut,
      manuallySoldOutAt: _tierManuallySoldOutAt,
      manuallySoldOutByUserId: _tierManuallySoldOutByUserId,
      ...publicTierBase
    } = t;
    const salesDisabled = isTicketTierSalesDisabled(t);
    const grossPriceInCents = t.priceInCents;
    const displayPriceInCents = calculateDisplayPriceFromGross(t.priceInCents);
    const tierRemaining = Math.max(0, t.totalCapacity - t.soldQuantity - (t.reservedQuantity ?? 0));
    const tierSoldOut = isPreLaunch
      ? false
      : Boolean(rawManualSoldOut) ||
        Boolean(rawTierManualSoldOut) ||
        t.status === TicketTierStatus.SOLD_OUT ||
        tierRemaining <= 0;

    if (hideCounts) {
      const {
        totalCapacity: _totalCapacity,
        soldQuantity: _soldQuantity,
        reservedQuantity: _reservedQuantity,
        ...tierWithoutCounts
      } = publicTierBase;
      return {
        ...tierWithoutCounts,
        isHidden: false,
        salesDisabled,
        isSoldOut: tierSoldOut,
        grossPriceInCents,
        displayPriceInCents,
      };
    }

    return {
      ...publicTierBase,
      isHidden: false,
      salesDisabled,
      isSoldOut: tierSoldOut,
      grossPriceInCents,
      displayPriceInCents,
    };
  });

  const purchasablePriceCandidates = tiersWithDisplay.filter((t) => !t.salesDisabled);
  const priceSourceTiers =
    purchasablePriceCandidates.length > 0 ? purchasablePriceCandidates : tiersWithDisplay;

  const minPriceInCents =
    priceSourceTiers.length > 0
      ? Math.min(...priceSourceTiers.map((t) => t.displayPriceInCents))
      : isPreLaunch
        ? null
        : 0;

  const currency = clean.ticketTiers[0]?.currency || 'USD';

  return {
    ...clean,
    isPreLaunch,
    coverImageUrl: sanitizePersistedHttpUrl(clean.coverImageUrl) ?? '',
    thumbnailUrl: sanitizePersistedHttpUrl(clean.thumbnailUrl),
    organizer: sanitizeOrganizerContactUrls(clean.organizer),
    ticketTiers: tiersWithDisplay,
    minPriceInCents,
    currency,
    isSoldOut,
    ...(options?.includeTierCount ? { tierCount: tiersWithDisplay.length } : {}),
  };
}

export async function listEvents(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const query = listEventsQuerySchema.parse(req.query);
    const { search, category, city, featuredOnly, timeFilter, sortBy = 'date_asc', page, limit } = query;

    const where: Prisma.EventWhereInput = {
      status: { in: [EventStatus.PUBLISHED, EventStatus.PRE_LAUNCH] },
      showOnExplore: true,
    };

    if (search && search.trim().length > 0) {
      const trimmedSearch = search.trim();
      where.AND = [
        {
          OR: [
            { title: { contains: trimmedSearch, mode: 'insensitive' } },
            { tagline: { contains: trimmedSearch, mode: 'insensitive' } },
            { venueName: { contains: trimmedSearch, mode: 'insensitive' } },
            { city: { contains: trimmedSearch, mode: 'insensitive' } },
            // Never allow search queries against description/venueAddress to match password-protected events
            {
              AND: [
                { isPasswordProtected: false },
                {
                  OR: [
                    { description: { contains: trimmedSearch, mode: 'insensitive' } },
                    { venueAddress: { contains: trimmedSearch, mode: 'insensitive' } },
                  ],
                },
              ],
            },
          ],
        },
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
    const now = resolveReferenceNow(req);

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
          WHERE status IN ('PUBLISHED', 'PRE_LAUNCH')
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
              isManuallySoldOut: true,
            },
          },
        },
      }),
      prisma.event.count({ where }),
    ]);

    // Enhance events with lowest display price and availability status, ensuring passwordHash and internal/protected fields are redacted
    let enhancedEvents = events.map((event) =>
      sanitizePublicDiscoveryEvent(event, { includeTierCount: true })
    );

    if (sortBy === 'price_asc') {
      enhancedEvents = enhancedEvents.sort((a, b) => {
        if (a.minPriceInCents === null && b.minPriceInCents === null) return 0;
        if (a.minPriceInCents === null) return 1;
        if (b.minPriceInCents === null) return -1;
        return a.minPriceInCents - b.minPriceInCents;
      });
    } else if (sortBy === 'price_desc') {
      enhancedEvents = enhancedEvents.sort((a, b) => {
        if (a.minPriceInCents === null && b.minPriceInCents === null) return 0;
        if (a.minPriceInCents === null) return 1;
        if (b.minPriceInCents === null) return -1;
        return b.minPriceInCents - a.minPriceInCents;
      });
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
            isManuallySoldOut: true,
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
                status: { in: [EventStatus.PUBLISHED, EventStatus.PRE_LAUNCH] },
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

    if (!event || !isEventPubliclyVisible(event)) {
      throw new NotFoundError(`Event with slug '${slug}' was not found`);
    }

    const isPreLaunch = event.status === EventStatus.PRE_LAUNCH;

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
            coverImageUrl: sanitizePersistedHttpUrl(event.coverImageUrl) ?? '',
            thumbnailUrl: sanitizePersistedHttpUrl(event.thumbnailUrl),
            category: event.category,
            city: event.city,
            country: event.country,
            startAt: event.startAt,
            endAt: event.endAt,
            timezone: event.timezone,
            isPasswordProtected: true,
            isLocked: true,
            hasAccess: false,
            status: event.status,
            isPreLaunch,
            organizer: sanitizeOrganizerContactUrls(event.organizer),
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
    const isManuallySoldOut = isPreLaunch ? false : Boolean(event.isManuallySoldOut);
    const isEventEnded = Boolean(event.endAt && new Date(event.endAt) < now);
    const shouldHideGuestCounts = Boolean(event.hideGuestCount) && !isOwner;
    const tiersWithAvailability = event.ticketTiers.map((tier) => {
      const {
        isManuallySoldOut: rawTierManuallySoldOut,
        ...publicTierFields
      } = tier;
      const isTierManuallySoldOut = isPreLaunch ? false : Boolean(rawTierManuallySoldOut);
      const rawRemaining = Math.max(0, tier.totalCapacity - tier.soldQuantity - tier.reservedQuantity);
      const remaining = isManuallySoldOut || isTierManuallySoldOut ? 0 : rawRemaining;
      const displayPriceInCents = calculateDisplayPriceFromGross(tier.priceInCents);
      const isSalesPending = Boolean(tier.salesStartAt && new Date(tier.salesStartAt) > now);
      const isSalesEnded = Boolean(tier.salesEndAt && new Date(tier.salesEndAt) < now);
      const salesDisabled = isTicketTierSalesDisabled(tier);
      const isTierSoldOut = isPreLaunch
        ? false
        : isManuallySoldOut ||
          isTierManuallySoldOut ||
          tier.status === TicketTierStatus.SOLD_OUT ||
          remaining <= 0;
      const isAvailable =
        !isPreLaunch &&
        !isManuallySoldOut &&
        !isTierManuallySoldOut &&
        !salesDisabled &&
        tier.status === 'ACTIVE' &&
        remaining > 0 &&
        !isSalesPending &&
        !isSalesEnded;
      const canJoinWaitlist =
        !isPreLaunch &&
        event.status === EventStatus.PUBLISHED &&
        !isEventEnded &&
        !isManuallySoldOut &&
        !isTierManuallySoldOut &&
        !salesDisabled &&
        !isSalesPending &&
        !isSalesEnded &&
        Boolean(tier.waitlistEnabled) &&
        (tier.status === TicketTierStatus.ACTIVE || tier.status === TicketTierStatus.SOLD_OUT) &&
        (tier.status === TicketTierStatus.SOLD_OUT || rawRemaining <= 0);
      const publicWaitlistEnabled =
        isManuallySoldOut || isTierManuallySoldOut ? false : Boolean(tier.waitlistEnabled);

      if (shouldHideGuestCounts) {
        const {
          totalCapacity: _totalCapacity,
          soldQuantity: _soldQuantity,
          reservedQuantity: _reservedQuantity,
          ...safeTier
        } = publicTierFields;
        return {
          ...safeTier,
          isHidden: false,
          salesDisabled,
          waitlistEnabled: publicWaitlistEnabled,
          canJoinWaitlist,
          isSoldOut: isTierSoldOut,
          grossPriceInCents: tier.priceInCents,
          displayPriceInCents,
          isSalesPending,
          isSalesEnded,
          isAvailable,
        };
      }

      return {
        ...publicTierFields,
        isHidden: false,
        salesDisabled,
        waitlistEnabled: publicWaitlistEnabled,
        canJoinWaitlist,
        isSoldOut: isTierSoldOut,
        grossPriceInCents: tier.priceInCents,
        displayPriceInCents,
        remainingCapacity: remaining,
        isSalesPending,
        isSalesEnded,
        isAvailable,
      };
    });

    const isSoldOut = isPreLaunch
      ? false
      : computeEffectiveSoldOut({
          status: event.status,
          isManuallySoldOut,
          ticketTiers: event.ticketTiers,
        });

    const activePriceTiers = tiersWithAvailability.filter((t) => !t.salesDisabled);
    const priceSourceTiers =
      activePriceTiers.length > 0 ? activePriceTiers : tiersWithAvailability;
    const minPriceInCents =
      priceSourceTiers.length > 0
        ? Math.min(...priceSourceTiers.map((t) => t.displayPriceInCents))
        : isPreLaunch
          ? null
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
      preLaunchNotifiedAt: _preLaunchNotifiedAt,
      preLaunchNotifiedByUserId: _preLaunchNotifiedByUserId,
      preLaunchBroadcastStatus: _preLaunchBroadcastStatus,
      preLaunchBroadcastEnqueuedAt: _preLaunchBroadcastEnqueuedAt,
      preLaunchBroadcastLeaseUntil: _preLaunchBroadcastLeaseUntil,
      preLaunchBroadcastRecipientCount: _preLaunchBroadcastRecipientCount,
      preLaunchBroadcastError: _preLaunchBroadcastError,
      payoutDetailsId: _payoutDetailsId,
      cancelledByUserId: _cancelledByUserId,
      ...eventWithoutHash
    } = event;

    res.json({
      success: true,
      data: {
        event: {
          ...eventWithoutHash,
          isPreLaunch,
          coverImageUrl: sanitizePersistedHttpUrl(eventWithoutHash.coverImageUrl) ?? '',
          thumbnailUrl: sanitizePersistedHttpUrl(eventWithoutHash.thumbnailUrl),
          organizer: sanitizeOrganizerContactUrls(eventWithoutHash.organizer),
          galleryImages: eventWithoutHash.galleryImages.map((img) => ({
            ...img,
            imageUrl: sanitizePersistedHttpUrl(img.imageUrl) ?? '',
          })),
          features: eventWithoutHash.features.map((feat) => ({
            ...feat,
            imageUrl: sanitizePersistedHttpUrl(feat.imageUrl),
          })),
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
        status: true,
        isPasswordProtected: true,
        passwordHash: true,
      },
    });

    if (!event || !isEventPubliclyVisible(event)) {
      throw new NotFoundError(`Event with slug '${slug}' was not found`);
    }

    if (!event.isPasswordProtected) {
      res.json({
        success: true,
        data: {
          hasAccess: true,
          message: 'Event is not password protected',
        },
      });
      return;
    }

    if (!event.passwordHash) {
      throw new UnauthorizedError('Incorrect password');
    }

    const clientIp = extractClientIpForRateLimit(req);
    await enforceEventPasswordRateLimit({
      eventId: event.id,
      clientIp,
    });

    const isMatch = await verifyEventPasswordMatch(password, event.passwordHash);
    if (!isMatch) {
      throw new UnauthorizedError('Incorrect password');
    }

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
        status: { in: [EventStatus.PUBLISHED, EventStatus.PRE_LAUNCH] },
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
            isManuallySoldOut: true,
          },
        },
      },
    });

    const enhanced = events.map((e) => sanitizePublicDiscoveryEvent(e));

    res.json({
      success: true,
      data: { events: enhanced },
    });
  } catch (error) {
    next(error);
  }
}

export async function getCities(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const now = resolveReferenceNow(req);
    const cities = await prisma.event.findMany({
      where: {
        status: { in: [EventStatus.PUBLISHED, EventStatus.PRE_LAUNCH] },
        showOnExplore: true,
        endAt: { gte: now },
      },
      select: { city: true },
      distinct: ['city'],
      orderBy: { city: 'asc' },
    });

    const uniqueCities: string[] = [];
    const seen = new Set<string>();
    for (const entry of cities) {
      const trimmed = typeof entry.city === 'string' ? entry.city.trim() : '';
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueCities.push(trimmed);
    }
    uniqueCities.sort((a, b) => a.localeCompare(b));

    res.json({
      success: true,
      data: { cities: uniqueCities },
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

  if (!isEventPubliclyVisible(event)) {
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
