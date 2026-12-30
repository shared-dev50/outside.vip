import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { AccountStatus, EventStatus, TicketTierStatus, OrderStatus, PaymentProvider, TicketStatus, RecurrenceFrequency, Role, EventStaffStatus, Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import {
  createEventSchema,
  updateEventSchema,
  UpdateEventInput,
  payoutDetailsInputSchema,
  PayoutDetailsInput,
  earningsPreviewInputSchema,
  organizerWorkspaceSchema,
  organizerOrdersQuerySchema,
  organizerOrderAttendanceQuerySchema,
  type OrganizerOrderStatusFilter,
  organizerOrderParamsSchema,
  organizerOrderTicketParamsSchema,
  cancelEventBodySchema,
  manualSoldOutBodySchema,
  publishEventBodySchema,
  preLaunchEventBodySchema,
} from './organizer.schema.js';
import {
  getOrganizerOrderTickets,
  resendOrganizerOrderTickets,
  resendOrganizerSingleTicket,
} from './orderRecovery.service.js';
import { manualCheckInOrganizerOrderTicket } from './organizerOrdersCheckIn.service.js';
import { calculateCombinedEarnings } from '../checkout/checkout.financials.js';
import {
  cancelEventsTransactionally,
  cancelSeriesEventsTransactionally,
  executeEventCancellationInTx,
} from '../events/eventCancellation.service.js';
import { cancelPendingPreLaunchBroadcastOnUnpublish } from '../preLaunchWaitlist/preLaunchWaitlist.service.js';
import { triggerEmailOutboxDispatch } from '../notifications/emailOutboxWorker.js';
import { NotFoundError, ForbiddenError, BadRequestError, ConflictError, UnauthorizedError, TooManyRequestsError } from '../../utils/errors.js';
import { getRedisClient } from '../../lib/redis.js';
import {
  checkRedisSlidingWindowRateLimit,
  extractClientIpForRateLimit,
  invalidateUserAuthCache,
} from '../../lib/session.service.js';
import { calculateOccurrences, formatOccurrenceSlugSuffix } from '../events/recurrence.service.js';
import { assertStripeReadyForPaidPublishing } from '../finance/finance.service.js';
import {
  executeAtomicTicketCheckIn,
  validateTicketValidityWindow,
} from '../scanner/ticketCheckIn.service.js';
import { recordAdminAuditLog } from '../../lib/auditLogger.js';
import {
  isCloudinaryConfigured,
  generateSignedUploadParams,
  uploadImageBuffer,
  generateThumbnailUrl,
  getOrganizerCloudinaryFolder,
} from '../../lib/cloudinary.js';
import {
  acquireCloudinaryAssetLocksInTx,
  cleanupOrphanedCloudinaryAssets,
  normalizePublicIdValue,
  validateEventAssetPublicIds,
  withCloudinaryAssetAttachLocks,
} from '../../lib/cloudinaryCleanup.js';
import {
  maskAccountNumber,
  getAccountNumberLast4,
  encryptAccountNumber,
  sanitizePayoutDetails,
} from '../../lib/payoutCrypto.js';
import { extractYouTubeVideoId, normalizeYouTubeUrl } from '../../utils/youtube.js';
import { hashEventPassword } from '../events/passwordAccess.service.js';
import { sanitizePersistedHttpUrl } from '../../utils/safeUrl.js';
import { omitSecretFieldsFromEvent, sanitizePublicUser } from '../../lib/responseSanitizers.js';

function sanitizeOrganizerProfileUrls<
  T extends { websiteUrl?: string | null; logoUrl?: string | null; [key: string]: any } | null | undefined,
>(profile: T): T {
  if (!profile) return profile;
  return {
    ...profile,
    ...(profile.websiteUrl !== undefined && {
      websiteUrl: sanitizePersistedHttpUrl(profile.websiteUrl),
    }),
    ...(profile.logoUrl !== undefined && {
      logoUrl: sanitizePersistedHttpUrl(profile.logoUrl),
    }),
  };
}
import {
  isTicketTierHidden,
  isTicketTierSalesDisabled,
  normalizeTicketTierFlags,
  resolveTicketTierPersistenceState,
} from '../../utils/ticketTierState.js';
import { computeEffectiveSoldOut } from '../../utils/eventSoldOut.js';
import {
  cancelWaitlistForEventIds,
  clearWaitlistDeliveryKeysBestEffort,
  processWaitlistForTier,
} from '../waitlist/waitlist.service.js';
import { verifyAndNormalizeLocation } from '../places/places.service.js';
import {
  resolveEventAuthorization,
  hasEventPermission,
  parseAdminPermissions,
  EventAdminPermissions,
} from '../eventTeam/eventTeam.permissions.js';

async function saveOrganizerPayoutDetails(
  tx: any,
  userId: string,
  payoutInput: PayoutDetailsInput
) {
  const existingPayout = await tx.organizerPayoutDetails.findUnique({
    where: { userId },
  });

  let masked = existingPayout?.accountNumberMasked || '••••';
  let last4 = existingPayout?.accountNumberLast4 || '';
  let encrypted = existingPayout?.accountNumberEncrypted || null;

  if (payoutInput.accountNumber && !payoutInput.accountNumber.startsWith('••••')) {
    masked = maskAccountNumber(payoutInput.accountNumber);
    last4 = getAccountNumberLast4(payoutInput.accountNumber);
    encrypted = encryptAccountNumber(payoutInput.accountNumber);
  }

  return tx.organizerPayoutDetails.upsert({
    where: { userId },
    create: {
      userId,
      orgType: payoutInput.orgType,
      orgTypeOther: payoutInput.orgType === 'Other' ? payoutInput.orgTypeOther : null,
      registeredName: payoutInput.registeredName,
      registrationNumber: payoutInput.registrationNumber || null,
      country: payoutInput.country,
      address: payoutInput.address || null,
      contactPersonName: payoutInput.contactPersonName,
      contactEmail: payoutInput.contactEmail,
      accountHolderName: payoutInput.accountHolderName,
      bankName: payoutInput.bankName,
      bankCountry: payoutInput.bankCountry,
      accountCurrency: payoutInput.accountCurrency || 'USD',
      accountNumberMasked: masked,
      accountNumberLast4: last4,
      accountNumberEncrypted: encrypted,
      bankBranch: payoutInput.bankBranch || null,
      swiftBic: payoutInput.swiftBic || null,
      routingCode: payoutInput.routingCode || null,
    },
    update: {
      orgType: payoutInput.orgType,
      orgTypeOther: payoutInput.orgType === 'Other' ? payoutInput.orgTypeOther : null,
      registeredName: payoutInput.registeredName,
      registrationNumber: payoutInput.registrationNumber || null,
      country: payoutInput.country,
      address: payoutInput.address || null,
      contactPersonName: payoutInput.contactPersonName,
      contactEmail: payoutInput.contactEmail,
      accountHolderName: payoutInput.accountHolderName,
      bankName: payoutInput.bankName,
      bankCountry: payoutInput.bankCountry,
      accountCurrency: payoutInput.accountCurrency || 'USD',
      accountNumberMasked: masked,
      accountNumberLast4: last4,
      ...(encrypted ? { accountNumberEncrypted: encrypted } : {}),
      bankBranch: payoutInput.bankBranch || null,
      swiftBic: payoutInput.swiftBic || null,
      routingCode: payoutInput.routingCode || null,
    },
  });
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const MAX_SLUG_CONFLICT_RETRIES = 5;

function generateEventBaseSlug(title: string): string {
  const trimmedTitle = title.trim();
  if (trimmedTitle.length < 2) {
    throw new BadRequestError('Event title must be at least 2 non-whitespace characters.');
  }
  return slugify(trimmedTitle) || 'event';
}

function buildEventBaseSlug(params: {
  title: string;
  occurrenceIndex?: number | null;
  startAt: Date;
  timezone?: string | null;
}): string {
  const baseSlug = generateEventBaseSlug(params.title);
  if (params.occurrenceIndex && params.occurrenceIndex > 1) {
    return `${baseSlug}-${formatOccurrenceSlugSuffix(
      params.startAt,
      params.timezone || 'Africa/Nairobi'
    )}`;
  }
  return baseSlug;
}

function doesSlugMatchExpectedBase(currentSlug: string, expectedBase: string): boolean {
  if (currentSlug === expectedBase) return true;
  if (!currentSlug.startsWith(`${expectedBase}-`)) return false;
  const suffix = currentSlug.slice(expectedBase.length + 1);
  return /^\d+$/.test(suffix) && Number(suffix) >= 2;
}

async function findAvailableEventSlug(
  db: { event?: { findFirst?: (args: any) => Promise<{ id: string } | null> } },
  baseCandidate: string,
  excludeEventId?: string
): Promise<string> {
  if (typeof db.event?.findFirst !== 'function') {
    return baseCandidate;
  }

  let slug = baseCandidate;
  let counter = 1;
  while (
    await db.event.findFirst({
      where: {
        slug,
        ...(excludeEventId ? { id: { not: excludeEventId } } : {}),
      },
      select: { id: true },
    })
  ) {
    counter++;
    slug = `${baseCandidate}-${counter}`;
  }
  return slug;
}

function isSlugUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: string; meta?: { target?: unknown }; message?: string };
  if (err.code !== 'P2002') return false;
  const target = err.meta?.target;
  if (Array.isArray(target)) {
    return target.some((entry) => String(entry).toLowerCase().includes('slug'));
  }
  if (typeof target === 'string') {
    return target.toLowerCase().includes('slug');
  }
  return typeof err.message === 'string' && err.message.toLowerCase().includes('slug');
}

async function runWithSlugConflictRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= MAX_SLUG_CONFLICT_RETRIES; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (isSlugUniqueConstraintError(error) && attempt < MAX_SLUG_CONFLICT_RETRIES) {
        continue;
      }
      if (isSlugUniqueConstraintError(error)) {
        throw new ConflictError(
          'Unable to allocate a unique URL slug due to a concurrent update. Please try again.',
          'SLUG_CONFLICT'
        );
      }
      throw error;
    }
  }
  throw new ConflictError(
    'Unable to allocate a unique URL slug. Please try again.',
    'SLUG_CONFLICT'
  );
}

async function resolveUpdatedDraftSlug(params: {
  tx: any;
  eventId: string;
  currentStatus: EventStatus;
  nextStatus: EventStatus;
  currentTitle: string;
  currentSlug: string;
  nextTitleInput?: string;
  occurrenceIndex?: number | null;
  startAt: Date;
  timezone?: string | null;
}): Promise<string | undefined> {
  if (params.currentStatus !== EventStatus.DRAFT) {
    return undefined;
  }

  const targetTitle = (
    params.nextTitleInput !== undefined ? params.nextTitleInput : params.currentTitle
  ).trim();
  const hasTitleChanged =
    params.nextTitleInput !== undefined && targetTitle !== params.currentTitle.trim();
  const expectedBase = buildEventBaseSlug({
    title: targetTitle,
    occurrenceIndex: params.occurrenceIndex,
    startAt: params.startAt,
    timezone: params.timezone,
  });
  const isPublishingWithMismatchedSlug =
    (params.nextStatus === EventStatus.PUBLISHED || params.nextStatus === EventStatus.PRE_LAUNCH) &&
    !doesSlugMatchExpectedBase(params.currentSlug, expectedBase);

  if (!hasTitleChanged && !isPublishingWithMismatchedSlug) {
    return undefined;
  }

  return findAvailableEventSlug(params.tx, expectedBase, params.eventId);
}

/**
 * Ensures the verified user has an OrganizerProfile workspace and updates non-admin role to ORGANIZER.
 * Preserves all existing attendee capabilities and orders.
 */
export async function ensureOrganizerWorkspaceForUser(
  userId: string,
  preferredDisplayName?: string
) {
  try {
    if (!prisma.organizerProfile || typeof prisma.organizerProfile.findUnique !== 'function') {
      return null;
    }

    const existingProfile = await prisma.organizerProfile.findUnique({
      where: { userId },
    });

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, role: true },
    });

    if (!user) {
      return existingProfile ?? null;
    }

    let profile = existingProfile;

    if (!profile) {
      const displayName = (preferredDisplayName || user.name || 'Organizer').trim();
      const baseSlug = slugify(displayName) || 'organizer';
      let slug = baseSlug;
      let counter = 1;
      while (await prisma.organizerProfile.findUnique({ where: { slug } })) {
        counter++;
        slug = `${baseSlug}-${counter}`;
      }

      try {
        profile = await prisma.organizerProfile.create({
          data: {
            userId: user.id,
            displayName,
            slug,
          },
        });
      } catch (createErr: any) {
        if (createErr?.code === 'P2002') {
          profile = await prisma.organizerProfile.findUnique({
            where: { userId },
          });
        } else {
          throw createErr;
        }
      }
    }

    if (user.role === Role.ATTENDEE) {
      await prisma.user.update({
        where: { id: user.id },
        data: { role: Role.ORGANIZER },
      });
      await invalidateUserAuthCache(user.id).catch((cacheErr) => {
        console.warn('[Organizer] Failed to invalidate user auth cache after role promotion', {
          userId: user.id,
          context: 'ensureOrganizerWorkspaceForUser',
          error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
        });
      });
    }

    return profile;
  } catch {
    return null;
  }
}

export async function getOrganizerWorkspace(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const profile = await prisma.organizerProfile.findUnique({
      where: { userId },
    });

    res.json({
      success: true,
      data: {
        organizer: sanitizeOrganizerProfileUrls(profile),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function upsertOrganizerWorkspace(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const input = organizerWorkspaceSchema.parse(req.body);

    const existing = await prisma.organizerProfile.findUnique({
      where: { userId },
    });

    let profile;
    if (existing) {
      profile = await prisma.organizerProfile.update({
        where: { userId },
        data: {
          displayName: input.displayName,
          ...(input.bio !== undefined && { bio: input.bio }),
          ...(input.websiteUrl !== undefined && { websiteUrl: input.websiteUrl }),
          ...(input.instagramHandle !== undefined && { instagramHandle: input.instagramHandle }),
          ...(input.twitterHandle !== undefined && { twitterHandle: input.twitterHandle }),
          ...(input.logoUrl !== undefined && { logoUrl: input.logoUrl }),
        },
      });
    } else {
      const baseSlug = slugify(input.displayName) || 'organizer';
      let slug = baseSlug;
      let counter = 1;
      while (await prisma.organizerProfile.findUnique({ where: { slug } })) {
        counter++;
        slug = `${baseSlug}-${counter}`;
      }

      profile = await prisma.organizerProfile.create({
        data: {
          userId,
          displayName: input.displayName,
          slug,
          bio: input.bio ?? null,
          websiteUrl: input.websiteUrl ?? null,
          instagramHandle: input.instagramHandle ?? null,
          twitterHandle: input.twitterHandle ?? null,
          logoUrl: input.logoUrl ?? null,
        },
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true },
    });

    if (user && user.role === Role.ATTENDEE) {
      await prisma.user.update({
        where: { id: userId },
        data: { role: Role.ORGANIZER },
      });
      await invalidateUserAuthCache(userId).catch((cacheErr) => {
        console.warn('[Organizer] Failed to invalidate user auth cache after role promotion', {
          userId,
          context: 'upsertOrganizerWorkspace',
          error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
        });
      });
    }

    res.status(existing ? 200 : 201).json({
      success: true,
      data: {
        organizer: sanitizeOrganizerProfileUrls(profile),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getDashboardStats(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;

    const [totalEvents, publishedEvents, preLaunchEvents, draftEvents] = await Promise.all([
      prisma.event.count({ where: { organizerId } }),
      prisma.event.count({ where: { organizerId, status: EventStatus.PUBLISHED } }),
      prisma.event.count({ where: { organizerId, status: EventStatus.PRE_LAUNCH } }),
      prisma.event.count({ where: { organizerId, status: EventStatus.DRAFT } }),
    ]);

    const ticketsSoldCount = await prisma.ticket.count({
      where: {
        event: { organizerId },
        status: { in: [TicketStatus.ISSUED, TicketStatus.CHECKED_IN] },
      },
    });

    const completedOrders = await prisma.order.findMany({
      where: {
        event: { organizerId },
        status: OrderStatus.COMPLETED,
      },
      select: { totalInCents: true },
    });

    const grossRevenueInCents = completedOrders.reduce((sum, order) => sum + order.totalInCents, 0);

    res.json({
      success: true,
      data: {
        totalEvents,
        publishedEvents,
        preLaunchEvents,
        draftEvents,
        ticketsSold: ticketsSoldCount,
        grossRevenueInCents,
        grossRevenueFormatted: `$${(grossRevenueInCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        currency: 'USD',
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function listOrganizerEvents(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const isPlatformAdmin = req.user!.role === Role.ADMIN;

    // SEC-14 Part A: Include events where the user holds an active EventTeamMember ADMIN membership
    // without weakening authorization or exposing owner-only payout details.
    const adminMembershipsByEventId = new Map<string, EventAdminPermissions>();
    if (prisma.eventTeamMember && typeof prisma.eventTeamMember.findMany === 'function') {
      try {
        const memberships = await prisma.eventTeamMember.findMany({
          where: {
            userId: organizerId,
            role: 'ADMIN',
            status: 'ACTIVE',
          },
          select: {
            eventId: true,
            role: true,
            status: true,
            permissions: true,
          },
        });
        if (Array.isArray(memberships)) {
          for (const membership of memberships) {
            if (membership.role === 'ADMIN' && membership.status === 'ACTIVE') {
              adminMembershipsByEventId.set(
                membership.eventId,
                parseAdminPermissions(membership.permissions)
              );
            }
          }
        }
      } catch {
        // Ignore if eventTeamMember is unavailable in isolated unit test mocks
      }
    }

    const adminEventIds = Array.from(adminMembershipsByEventId.keys());
    const where: Prisma.EventWhereInput =
      adminEventIds.length > 0
        ? {
            OR: [{ organizerId }, { id: { in: adminEventIds } }],
          }
        : { organizerId };

    const events = await prisma.event.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      include: {
        ticketTiers: {
          orderBy: { priceInCents: 'asc' },
          select: {
            id: true,
            name: true,
            priceInCents: true,
            currency: true,
            totalCapacity: true,
            soldQuantity: true,
            reservedQuantity: true,
            salesStartAt: true,
            salesEndAt: true,
            status: true,
            isHidden: true,
            salesDisabled: true,
            isManuallySoldOut: true,
            manuallySoldOutAt: true,
          },
        },
        orders: {
          where: { status: OrderStatus.COMPLETED },
          select: { totalInCents: true },
        },
      },
    });

    const ownerEventIds = events
      .filter((ev) => ev.organizerId === organizerId || isPlatformAdmin)
      .map((ev) => ev.id);

    const preLaunchCountsByEvent = new Map<string, { active: number; total: number }>();
    if (
      ownerEventIds.length > 0 &&
      prisma.preLaunchWaitlistEntry &&
      typeof prisma.preLaunchWaitlistEntry.groupBy === 'function'
    ) {
      try {
        const grouped = await prisma.preLaunchWaitlistEntry.groupBy({
          by: ['eventId', 'status'],
          where: { eventId: { in: ownerEventIds } },
          _count: { _all: true },
        });
        for (const row of grouped) {
          const curr = preLaunchCountsByEvent.get(row.eventId) ?? { active: 0, total: 0 };
          curr.total += row._count._all;
          if (row.status === 'ACTIVE') {
            curr.active += row._count._all;
          }
          preLaunchCountsByEvent.set(row.eventId, curr);
        }
      } catch {
        // Ignore in isolated unit test mocks without preLaunchWaitlistEntry
      }
    }

    const seenEventIds = new Set<string>();
    const enhanced = [];

    for (const event of events) {
      if (seenEventIds.has(event.id)) {
        continue;
      }
      seenEventIds.add(event.id);

      const isOwner = event.organizerId === organizerId;
      const adminPerms = adminMembershipsByEventId.get(event.id);
      const canSeeOrderFinancials =
        isOwner || isPlatformAdmin || Boolean(adminPerms?.canViewOrders);

      const totalCapacity = event.ticketTiers.reduce((acc, t) => acc + t.totalCapacity, 0);
      const ticketsSold = event.ticketTiers.reduce((acc, t) => acc + t.soldQuantity, 0);
      const revenueInCents = canSeeOrderFinancials
        ? event.orders.reduce((acc, o) => acc + o.totalInCents, 0)
        : 0;

      // Clean orders array and sensitive/owner-only fields before returning
      const {
        orders: _,
        passwordHash: __,
        preLaunchNotifiedAt: rawPreLaunchNotifiedAt,
        preLaunchNotifiedByUserId: _rawPreLaunchNotifiedByUserId,
        preLaunchBroadcastStatus: rawPreLaunchBroadcastStatus,
        preLaunchBroadcastEnqueuedAt: rawPreLaunchBroadcastEnqueuedAt,
        preLaunchBroadcastLeaseUntil: _rawPreLaunchBroadcastLeaseUntil,
        preLaunchBroadcastRecipientCount: rawPreLaunchBroadcastRecipientCount,
        preLaunchBroadcastError: rawPreLaunchBroadcastError,
        ...rest
      } = event;
      const canSeePreLaunchWaitlist = isOwner || isPlatformAdmin;
      const preLaunchCounts = canSeePreLaunchWaitlist
        ? preLaunchCountsByEvent.get(event.id) ?? { active: 0, total: 0 }
        : undefined;
      const accessRole: 'OWNER' | 'ADMIN' = isOwner ? 'OWNER' : 'ADMIN';
      enhanced.push({
        ...rest,
        coverImageUrl: sanitizePersistedHttpUrl(rest.coverImageUrl) ?? '',
        thumbnailUrl: sanitizePersistedHttpUrl(rest.thumbnailUrl),
        isOwner,
        accessRole,
        permissions: isOwner ? null : (adminPerms ?? null),
        payoutDetails: null,
        payoutDetailsId: isOwner ? event.payoutDetailsId : null,
        ...(canSeePreLaunchWaitlist
          ? {
              preLaunchNotifiedAt: rawPreLaunchNotifiedAt,
              preLaunchBroadcastStatus: rawPreLaunchBroadcastStatus,
              preLaunchBroadcastEnqueuedAt: rawPreLaunchBroadcastEnqueuedAt,
              preLaunchBroadcastRecipientCount: rawPreLaunchBroadcastRecipientCount,
              preLaunchBroadcastError: rawPreLaunchBroadcastError,
              preLaunchWaitlistActiveCount: preLaunchCounts?.active ?? 0,
              preLaunchWaitlistTotalCount: preLaunchCounts?.total ?? 0,
            }
          : {}),
        totalCapacity,
        ticketsSold,
        isSoldOut: event.status === EventStatus.PRE_LAUNCH ? false : computeEffectiveSoldOut(event),
        isManuallySoldOut: Boolean(event.isManuallySoldOut),
        ticketTiers: event.ticketTiers.map((t) => normalizeTicketTierFlags(t)),
        revenueInCents,
        revenueFormatted: `$${(revenueInCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      });
    }

    res.json({
      success: true,
      data: { events: enhanced },
    });
  } catch (error) {
    next(error);
  }
}

export async function getOrganizerEventById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;

    const event = await prisma.event.findUnique({
      where: { id },
      include: {
        ticketTiers: {
          orderBy: { priceInCents: 'asc' },
        },
        galleryImages: {
          orderBy: { displayOrder: 'asc' },
        },
        features: {
          orderBy: { displayOrder: 'asc' },
        },
        payoutDetails: true,
        series: {
          include: {
            events: {
              orderBy: { startAt: 'asc' },
              select: {
                id: true,
                slug: true,
                occurrenceIndex: true,
                startAt: true,
                endAt: true,
                status: true,
                isCustomized: true,
              },
            },
          },
        },
        organizer: {
          select: {
            id: true,
            name: true,
            email: true,
            avatarUrl: true,
            organizer: true,
            payoutDetails: true,
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundError('Event not found');
    }

    const isOwner = event.organizerId === organizerId;
    const isPlatformAdmin = req.user!.role === 'ADMIN';
    let adminPermissions: EventAdminPermissions | null = null;

    if (!isOwner && !isPlatformAdmin) {
      const authCtx = await resolveEventAuthorization(id, req.user!);
      if (authCtx.isHost || (!authCtx.isOwner && !authCtx.isAdmin)) {
        throw new ForbiddenError(
          'Event hosts are restricted to personal promotional links and traffic and cannot access organizer event details.'
        );
      }

      adminPermissions = authCtx.permissions ?? null;
      const hasEventReadPermission = Boolean(
        adminPermissions?.canEditDetails ||
        adminPermissions?.canManageTickets ||
        adminPermissions?.canCancelEvent ||
        adminPermissions?.canDeleteEvent ||
        adminPermissions?.canViewOrders
      );

      if (!hasEventReadPermission) {
        throw new ForbiddenError(
          'You do not have sufficient event permissions to view organizer event details.'
        );
      }
    }

    const effectivePayout = isOwner ? (event.payoutDetails || event.organizer?.payoutDetails || null) : null;
    const sanitizedPayout = isOwner ? sanitizePayoutDetails(effectivePayout) : null;
    const safeOrganizerUser = sanitizePublicUser(event.organizer);
    const sanitizedOrganizer = {
      ...safeOrganizerUser,
      avatarUrl: sanitizePersistedHttpUrl(safeOrganizerUser?.avatarUrl),
      organizer: sanitizeOrganizerProfileUrls(safeOrganizerUser?.organizer),
      payoutDetails: isOwner ? sanitizePayoutDetails(safeOrganizerUser?.payoutDetails) : null,
    };

    const tierIds = event.ticketTiers.map((t) => t.id);
    let waitlistStats: Record<string, { waiting: number; offered: number }> = {};
    if (tierIds.length > 0) {
      const [waitingCounts, offeredCounts] = await Promise.all([
        prisma.ticketWaitlistEntry.groupBy({
          by: ['ticketTierId'],
          where: { ticketTierId: { in: tierIds }, status: 'WAITING' },
          _count: { id: true },
        }),
        prisma.ticketWaitlistEntry.groupBy({
          by: ['ticketTierId'],
          where: { ticketTierId: { in: tierIds }, status: 'OFFERED' },
          _count: { id: true },
        }),
      ]);
      for (const w of waitingCounts) {
        waitlistStats[w.ticketTierId] = {
          waiting: w._count.id,
          offered: waitlistStats[w.ticketTierId]?.offered ?? 0,
        };
      }
      for (const o of offeredCounts) {
        waitlistStats[o.ticketTierId] = {
          waiting: waitlistStats[o.ticketTierId]?.waiting ?? 0,
          offered: o._count.id,
        };
      }
    }

    const enrichedTicketTiers = event.ticketTiers.map((tier) => ({
      ...normalizeTicketTierFlags(tier),
      waitlistWaitingCount: waitlistStats[tier.id]?.waiting ?? 0,
      waitlistOfferedCount: waitlistStats[tier.id]?.offered ?? 0,
    }));

    const {
      passwordHash: _passwordHash,
      preLaunchNotifiedAt: rawPreLaunchNotifiedAt,
      preLaunchNotifiedByUserId: _rawPreLaunchNotifiedByUserId,
      preLaunchBroadcastStatus: rawPreLaunchBroadcastStatus,
      preLaunchBroadcastEnqueuedAt: rawPreLaunchBroadcastEnqueuedAt,
      preLaunchBroadcastLeaseUntil: _rawPreLaunchBroadcastLeaseUntil,
      preLaunchBroadcastRecipientCount: rawPreLaunchBroadcastRecipientCount,
      preLaunchBroadcastError: rawPreLaunchBroadcastError,
      ...eventWithoutSecret
    } = event;
    const canSeePreLaunchBroadcast = isOwner || req.user!.role === 'ADMIN';
    let preLaunchWaitlistActiveCount = 0;
    let preLaunchWaitlistTotalCount = 0;
    if (
      canSeePreLaunchBroadcast &&
      prisma.preLaunchWaitlistEntry &&
      typeof prisma.preLaunchWaitlistEntry.groupBy === 'function'
    ) {
      try {
        const preLaunchGrouped = await prisma.preLaunchWaitlistEntry.groupBy({
          by: ['status'],
          where: { eventId: event.id },
          _count: { id: true },
        });
        for (const row of preLaunchGrouped) {
          preLaunchWaitlistTotalCount += row._count.id;
          if (row.status === 'ACTIVE') {
            preLaunchWaitlistActiveCount += row._count.id;
          }
        }
      } catch {
        // Ignore in isolated unit test mocks without preLaunchWaitlistEntry
      }
    }

    const sanitizedEvent = {
      ...eventWithoutSecret,
      coverImageUrl: sanitizePersistedHttpUrl(event.coverImageUrl) ?? '',
      thumbnailUrl: sanitizePersistedHttpUrl(event.thumbnailUrl),
      galleryImages: event.galleryImages.map((img) => ({
        ...img,
        imageUrl: sanitizePersistedHttpUrl(img.imageUrl) ?? '',
      })),
      features: event.features.map((feat) => ({
        ...feat,
        imageUrl: sanitizePersistedHttpUrl(feat.imageUrl),
      })),
      isOwner,
      accessRole: (isOwner ? 'OWNER' : 'ADMIN') as 'OWNER' | 'ADMIN',
      permissions: isOwner ? null : adminPermissions,
      isSoldOut: computeEffectiveSoldOut(event),
      isManuallySoldOut: Boolean(event.isManuallySoldOut),
      ticketTiers: enrichedTicketTiers,
      payoutDetails: sanitizedPayout,
      payoutDetailsId: isOwner ? event.payoutDetailsId : null,
      organizer: sanitizedOrganizer,
      ...(canSeePreLaunchBroadcast
        ? {
            preLaunchNotifiedAt: rawPreLaunchNotifiedAt,
            preLaunchBroadcastStatus: rawPreLaunchBroadcastStatus,
            preLaunchBroadcastEnqueuedAt: rawPreLaunchBroadcastEnqueuedAt,
            preLaunchBroadcastRecipientCount: rawPreLaunchBroadcastRecipientCount,
            preLaunchBroadcastError: rawPreLaunchBroadcastError,
            preLaunchWaitlistActiveCount,
            preLaunchWaitlistTotalCount,
          }
        : {}),
    };

    res.json({
      success: true,
      data: {
        event: sanitizedEvent,
      },
    });
  } catch (error) {
    next(error);
  }
}

export const UPLOAD_SIGN_BURST_MAX = 25;
export const UPLOAD_SIGN_BURST_WINDOW_MS = 5 * 60 * 1000;
export const UPLOAD_SIGN_HOURLY_MAX = 60;
export const UPLOAD_SIGN_HOURLY_WINDOW_MS = 60 * 60 * 1000;

export const UPLOAD_DIRECT_BURST_MAX = 15;
export const UPLOAD_DIRECT_BURST_WINDOW_MS = 5 * 60 * 1000;
export const UPLOAD_DIRECT_HOURLY_MAX = 40;
export const UPLOAD_DIRECT_HOURLY_WINDOW_MS = 60 * 60 * 1000;

/**
 * Extracts an optional target event ID from upload request body or query parameters.
 */
function extractRequestedEventId(req: Request): string | null {
  const bodyEventId =
    req.body && typeof req.body === 'object' && typeof req.body.eventId === 'string'
      ? req.body.eventId.trim()
      : '';
  if (bodyEventId) return bodyEventId;

  const queryEventId =
    req.query && typeof req.query === 'object' && typeof req.query.eventId === 'string'
      ? req.query.eventId.trim()
      : '';
  return queryEventId || null;
}

/**
 * Authorizes organizer-studio media uploads for active, email-verified users:
 * - When `eventId` is supplied, enforces `canEditDetails` via `resolveEventAuthorization`.
 * - When no `eventId` is supplied (new-event draft creation), allows any active, email-verified user
 *   (`ATTENDEE`, `ORGANIZER`, or `ADMIN`) to upload to their own user-scoped Cloudinary folder,
 *   regardless of collaborator assignments on other events.
 */
export async function requireUploadAuthorization(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user?.userId) {
      throw new UnauthorizedError('Authentication required to upload event media.');
    }

    if (req.user.accountStatus && req.user.accountStatus !== AccountStatus.ACTIVE) {
      throw new ForbiddenError('Account is suspended or inactive.');
    }

    if (!req.user.emailVerified) {
      throw new ForbiddenError('Verified email address is required to upload event media.');
    }

    const requestedEventId = extractRequestedEventId(req);
    if (requestedEventId) {
      await resolveEventAuthorization(requestedEventId, req.user, 'canEditDetails');
      next();
      return;
    }

    if (
      req.user.role === Role.ORGANIZER ||
      req.user.role === Role.ADMIN ||
      req.user.role === Role.ATTENDEE
    ) {
      next();
      return;
    }

    throw new ForbiddenError(
      'Access denied. Organizer or authorized Event Admin privileges are required to upload event media.'
    );
  } catch (error) {
    next(error);
  }
}

function createUploadRateLimitMiddleware(params: {
  scope: string;
  burstMax: number;
  burstWindowMs: number;
  hourlyMax: number;
  hourlyWindowMs: number;
  actionLabel: string;
}) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new UnauthorizedError('Authentication required to upload event media.');
      }

      const burstLimit = await checkRedisSlidingWindowRateLimit(
        `${params.scope}:burst:user:${userId}`,
        params.burstMax,
        params.burstWindowMs
      );
      if (!burstLimit.allowed) {
        throw new TooManyRequestsError(
          `Too many ${params.actionLabel} requests. Please try again in ${burstLimit.retryAfterSeconds} seconds.`,
          'UPLOAD_RATE_LIMIT_EXCEEDED',
          burstLimit.retryAfterSeconds
        );
      }

      const hourlyLimit = await checkRedisSlidingWindowRateLimit(
        `${params.scope}:hourly:user:${userId}`,
        params.hourlyMax,
        params.hourlyWindowMs
      );
      if (!hourlyLimit.allowed) {
        throw new TooManyRequestsError(
          `Hourly ${params.actionLabel} limit exceeded. Please try again in ${hourlyLimit.retryAfterSeconds} seconds.`,
          'UPLOAD_RATE_LIMIT_EXCEEDED',
          hourlyLimit.retryAfterSeconds
        );
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

export const enforceUploadSignRateLimit = createUploadRateLimitMiddleware({
  scope: 'upload_sign',
  burstMax: UPLOAD_SIGN_BURST_MAX,
  burstWindowMs: UPLOAD_SIGN_BURST_WINDOW_MS,
  hourlyMax: UPLOAD_SIGN_HOURLY_MAX,
  hourlyWindowMs: UPLOAD_SIGN_HOURLY_WINDOW_MS,
  actionLabel: 'upload signature',
});

export const enforceDirectUploadRateLimit = createUploadRateLimitMiddleware({
  scope: 'upload_direct',
  burstMax: UPLOAD_DIRECT_BURST_MAX,
  burstWindowMs: UPLOAD_DIRECT_BURST_WINDOW_MS,
  hourlyMax: UPLOAD_DIRECT_HOURLY_MAX,
  hourlyWindowMs: UPLOAD_DIRECT_HOURLY_WINDOW_MS,
  actionLabel: 'image upload',
});

export async function getUploadSignature(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const requestedEventId = extractRequestedEventId(req);
    if (requestedEventId) {
      await resolveEventAuthorization(requestedEventId, req.user!, 'canEditDetails');
    }

    if (!isCloudinaryConfigured()) {
      throw new BadRequestError(
        'Cloudinary is not configured on the server. Please configure CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.'
      );
    }

    const userFolder = getOrganizerCloudinaryFolder(req.user!.userId);
    const signParams = generateSignedUploadParams(userFolder);
    res.json({
      success: true,
      data: signParams,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleDirectUpload(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const requestedEventId = extractRequestedEventId(req);
    if (requestedEventId) {
      await resolveEventAuthorization(requestedEventId, req.user!, 'canEditDetails');
    }

    if (!req.file || !req.file.buffer) {
      throw new BadRequestError('No image file uploaded.');
    }

    if (!isCloudinaryConfigured()) {
      throw new BadRequestError(
        'Cloudinary is not configured on the server. Please configure CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.'
      );
    }

    const userFolder = getOrganizerCloudinaryFolder(req.user!.userId);
    const uploadResult = await uploadImageBuffer(req.file.buffer, userFolder);

    res.json({
      success: true,
      data: {
        secure_url: uploadResult.secure_url,
        public_id: uploadResult.public_id,
        thumbnailUrl: uploadResult.thumbnailUrl,
        format: uploadResult.format,
        width: uploadResult.width,
        height: uploadResult.height,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function createOrganizerEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const input = createEventSchema.parse(req.body);

    const normalizedCoverPublicId = normalizePublicIdValue(input.coverImagePublicId) ?? null;
    const normalizedGalleryImages = (input.galleryImages || []).map((img, i) => ({
      imageUrl: img.imageUrl,
      publicId: normalizePublicIdValue(img.publicId) ?? null,
      displayOrder: img.displayOrder !== undefined ? img.displayOrder : i,
    }));
    const normalizedFeatures = (input.features || []).map((feat, i) => ({
      name: feat.name,
      type: feat.type,
      imageUrl: feat.imageUrl || null,
      imagePublicId: normalizePublicIdValue(feat.imagePublicId) ?? null,
      description: feat.description || null,
      displayOrder: feat.displayOrder !== undefined ? feat.displayOrder : i,
    }));

    const attachedAssetIds: Array<string | null> = [
      normalizedCoverPublicId,
      ...normalizedGalleryImages.map((g) => g.publicId),
      ...normalizedFeatures.map((f) => f.imagePublicId),
    ];

    validateEventAssetPublicIds({
      actorUserId: organizerId,
      publicIds: attachedAssetIds,
    });

    await ensureOrganizerWorkspaceForUser(organizerId);

    // Saving drafts or launching into PRE_LAUNCH does not require Stripe onboarding.
    // Publishing a paid event directly on creation requires a ready Stripe Connect Express account.
    if (input.status === EventStatus.PRE_LAUNCH) {
      if (!input.venueName || input.venueName.trim().length === 0) {
        throw new BadRequestError('Venue name is required before launching pre-launch');
      }
      if (!input.city || input.city.trim().length === 0) {
        throw new BadRequestError('City is required before launching pre-launch');
      }
      const visibleTiers = input.ticketTiers.filter((t) => {
        const resolved = resolveTicketTierPersistenceState(t);
        return !isTicketTierHidden(resolved) && t.totalCapacity > 0;
      });
      if (visibleTiers.length === 0) {
        throw new BadRequestError(
          'At least one visible ticket tier with positive capacity is required for pre-launch'
        );
      }
    } else if (input.status === EventStatus.PUBLISHED) {
      const visibleTiers = input.ticketTiers.filter((t) => {
        const resolved = resolveTicketTierPersistenceState(t);
        return !isTicketTierHidden(resolved) && t.totalCapacity > 0;
      });
      if (visibleTiers.length === 0) {
        throw new BadRequestError(
          'At least one active ticket tier with positive capacity is required to publish'
        );
      }
      const hasPaidTier = visibleTiers.some((t) => (t.priceInCents ?? 0) > 0);
      if (hasPaidTier) {
        await assertStripeReadyForPaidPublishing(organizerId);
      }
    }

    // Drafts default to private visibility (false); explicitly creating or announcing
    // into PRE_LAUNCH or PUBLISHED defaults showOnExplore to true unless opted out.
    const resolvedShowOnExplore =
      input.showOnExplore ??
      (input.status === EventStatus.PUBLISHED || input.status === EventStatus.PRE_LAUNCH);

    const baseSlug = generateEventBaseSlug(input.title);

    let youtubeVideoId: string | null = null;
    let youtubeVideoUrl: string | null = null;
    if (input.youtubeVideoUrl) {
      const vid = extractYouTubeVideoId(input.youtubeVideoUrl);
      if (vid) {
        youtubeVideoId = vid;
        youtubeVideoUrl = normalizeYouTubeUrl(vid);
      }
    }

    let passwordHash: string | null = null;
    if (input.isPasswordProtected && input.password) {
      passwordHash = await hashEventPassword(input.password);
    }

    const normalizedLocation = await verifyAndNormalizeLocation({
      venueName: input.venueName,
      venueAddress: input.venueAddress,
      city: input.city,
      country: input.country,
      latitude: input.latitude,
      longitude: input.longitude,
      placeId: input.placeId,
    });

    // Duplicate prevention: If the exact same organizer submitted an event with identical title and start time within the last 15 seconds, return existing event
    if (!input.recurrence) {
      const recentDuplicate = await prisma.event.findFirst({
        where: {
          organizerId,
          title: input.title,
          startAt: new Date(input.startAt),
          createdAt: {
            gte: new Date(Date.now() - 15000),
          },
        },
        include: {
          ticketTiers: true,
          galleryImages: { orderBy: { displayOrder: 'asc' } },
          features: { orderBy: { displayOrder: 'asc' } },
          payoutDetails: true,
        },
      });

      if (recentDuplicate) {
        res.status(200).json({
          success: true,
          data: {
            event: omitSecretFieldsFromEvent({
              ...recentDuplicate,
              ticketTiers: recentDuplicate.ticketTiers.map(normalizeTicketTierFlags),
            }),
          },
        });
        return;
      }
    }

    if (input.recurrence) {
      const occurrences = calculateOccurrences({
        baseStartAt: input.startAt,
        baseEndAt: input.endAt,
        timezone: input.timezone,
        rule: input.recurrence,
      });

      const result = await withCloudinaryAssetAttachLocks(attachedAssetIds, () =>
        runWithSlugConflictRetry(() =>
          prisma.$transaction(async (tx) => {
            await acquireCloudinaryAssetLocksInTx(tx, attachedAssetIds);

            let payoutDetailsId: string | null = null;
            if (input.payoutDetails) {
              const savedPayout = await saveOrganizerPayoutDetails(tx, organizerId, input.payoutDetails);
              payoutDetailsId = savedPayout.id;
            } else {
              const existingPayout = await tx.organizerPayoutDetails.findUnique({
                where: { userId: organizerId },
              });
              if (existingPayout) {
                payoutDetailsId = existingPayout.id;
              }
            }

            const series = await tx.eventSeries.create({
              data: {
                organizerId,
                title: input.title,
                frequency: input.recurrence!.frequency,
                interval: input.recurrence!.interval ?? 1,
                byWeekday: input.recurrence!.byWeekday ?? [],
                startDate: new Date(input.startAt),
                endDate: input.recurrence!.endDate ? new Date(input.recurrence!.endDate) : null,
                count: input.recurrence!.count ?? occurrences.length,
                timezone: input.timezone,
                showOnExplore: resolvedShowOnExplore,
                hideGuestCount: input.hideGuestCount,
                isPasswordProtected: input.isPasswordProtected,
                passwordHash,
                youtubeVideoId,
                youtubeVideoUrl,
              },
            });

            const createdEvents = [];
            for (const occ of occurrences) {
              const candidateBaseSlug = buildEventBaseSlug({
                title: input.title,
                occurrenceIndex: occ.occurrenceIndex,
                startAt: occ.startAt,
                timezone: input.timezone,
              });
              const occSlug = await findAvailableEventSlug(tx, candidateBaseSlug);

            const created = await tx.event.create({
              data: {
                slug: occSlug,
                seriesId: series.id,
                occurrenceIndex: occ.occurrenceIndex,
                isCustomized: false,
                organizerId,
                title: input.title,
                tagline: input.tagline,
                description: input.description,
                category: input.category,
                status: input.status,
                coverImageUrl: input.coverImageUrl,
                coverImagePublicId: normalizedCoverPublicId,
                thumbnailUrl:
                  input.thumbnailUrl ||
                  (normalizedCoverPublicId ? generateThumbnailUrl(input.coverImageUrl) : null),
                venueName: normalizedLocation.venueName,
                venueAddress: normalizedLocation.venueAddress,
                city: normalizedLocation.city,
                country: normalizedLocation.country,
                latitude: normalizedLocation.latitude,
                longitude: normalizedLocation.longitude,
                placeId: normalizedLocation.placeId,
                startAt: occ.startAt,
                endAt: occ.endAt,
                timezone: input.timezone,
                ageRestriction: input.ageRestriction,
                dressCode: input.dressCode,
                showOnExplore: resolvedShowOnExplore,
                hideGuestCount: input.hideGuestCount,
                isPasswordProtected: input.isPasswordProtected,
                passwordHash,
                youtubeVideoId,
                youtubeVideoUrl,
                payoutDetailsId,
                galleryImages: {
                  create: normalizedGalleryImages,
                },
                features: {
                  create: normalizedFeatures,
                },
                ticketTiers: {
                  create: input.ticketTiers.map((tier) => {
                    const shiftMs = occ.startAt.getTime() - occurrences[0].startAt.getTime();
                    const tierState = resolveTicketTierPersistenceState(tier);
                    return {
                      name: tier.name,
                      description: tier.description,
                      priceInCents: tier.priceInCents,
                      currency: tier.currency,
                      totalCapacity: tier.totalCapacity,
                      minPerOrder: tier.minPerOrder,
                      maxPerOrder: tier.maxPerOrder,
                      salesStartAt: tier.salesStartAt
                        ? new Date(new Date(tier.salesStartAt).getTime() + shiftMs)
                        : null,
                      salesEndAt: tier.salesEndAt
                        ? new Date(new Date(tier.salesEndAt).getTime() + shiftMs)
                        : null,
                      validityStartAt: tier.validityStartAt
                        ? new Date(new Date(tier.validityStartAt).getTime() + shiftMs)
                        : null,
                      validityEndAt: tier.validityEndAt
                        ? new Date(new Date(tier.validityEndAt).getTime() + shiftMs)
                        : null,
                      status: tierState.status,
                      isHidden: tierState.isHidden,
                      salesDisabled: tierState.salesDisabled,
                      waitlistEnabled: tier.waitlistEnabled ?? false,
                    };
                  }),
                },
              },
              include: {
                ticketTiers: true,
                galleryImages: { orderBy: { displayOrder: 'asc' } },
                features: { orderBy: { displayOrder: 'asc' } },
                payoutDetails: true,
              },
            });
            createdEvents.push(created);
          }

          return {
            primaryEvent: createdEvents[0],
            series,
            occurrences: createdEvents,
          };
        }))
      );

      res.status(201).json({
        success: true,
        data: {
          event: omitSecretFieldsFromEvent({
            ...result.primaryEvent,
            ticketTiers: result.primaryEvent.ticketTiers.map(normalizeTicketTierFlags),
            series: omitSecretFieldsFromEvent({
              ...result.series,
              occurrencesCount: result.occurrences.length,
              occurrences: result.occurrences.map((e) => ({
                id: e.id,
                slug: e.slug,
                startAt: e.startAt,
                endAt: e.endAt,
                occurrenceIndex: e.occurrenceIndex,
                status: e.status,
              })),
            }),
          }),
        },
      });
      return;
    }

    const event = await withCloudinaryAssetAttachLocks(attachedAssetIds, () =>
      runWithSlugConflictRetry(() =>
        prisma.$transaction(async (tx) => {
          await acquireCloudinaryAssetLocksInTx(tx, attachedAssetIds);

          const slug = await findAvailableEventSlug(tx, baseSlug);

          let payoutDetailsId: string | null = null;
          if (input.payoutDetails) {
            const savedPayout = await saveOrganizerPayoutDetails(tx, organizerId, input.payoutDetails);
            payoutDetailsId = savedPayout.id;
          } else {
            const existingPayout = await tx.organizerPayoutDetails.findUnique({
              where: { userId: organizerId },
            });
            if (existingPayout) {
              payoutDetailsId = existingPayout.id;
            }
          }

          return tx.event.create({
          data: {
            slug,
            organizerId,
            title: input.title,
            tagline: input.tagline,
            description: input.description,
            category: input.category,
            status: input.status,
            coverImageUrl: input.coverImageUrl,
            coverImagePublicId: normalizedCoverPublicId,
            thumbnailUrl:
              input.thumbnailUrl ||
              (normalizedCoverPublicId ? generateThumbnailUrl(input.coverImageUrl) : null),
            venueName: normalizedLocation.venueName,
            venueAddress: normalizedLocation.venueAddress,
            city: normalizedLocation.city,
            country: normalizedLocation.country,
            latitude: normalizedLocation.latitude,
            longitude: normalizedLocation.longitude,
            placeId: normalizedLocation.placeId,
            startAt: new Date(input.startAt),
            endAt: new Date(input.endAt),
            timezone: input.timezone,
            ageRestriction: input.ageRestriction,
            dressCode: input.dressCode,
            showOnExplore: resolvedShowOnExplore,
            hideGuestCount: input.hideGuestCount,
            isPasswordProtected: input.isPasswordProtected,
            passwordHash,
            youtubeVideoId,
            youtubeVideoUrl,
            payoutDetailsId,
            galleryImages: {
              create: normalizedGalleryImages,
            },
            features: {
              create: normalizedFeatures,
            },
            ticketTiers: {
              create: input.ticketTiers.map((tier) => {
                const tierState = resolveTicketTierPersistenceState(tier);
                return {
                  name: tier.name,
                  description: tier.description,
                  priceInCents: tier.priceInCents,
                  currency: tier.currency,
                  totalCapacity: tier.totalCapacity,
                  minPerOrder: tier.minPerOrder,
                  maxPerOrder: tier.maxPerOrder,
                  salesStartAt: tier.salesStartAt ? new Date(tier.salesStartAt) : null,
                  salesEndAt: tier.salesEndAt ? new Date(tier.salesEndAt) : null,
                  validityStartAt: tier.validityStartAt ? new Date(tier.validityStartAt) : null,
                  validityEndAt: tier.validityEndAt ? new Date(tier.validityEndAt) : null,
                  status: tierState.status,
                  isHidden: tierState.isHidden,
                  salesDisabled: tierState.salesDisabled,
                  waitlistEnabled: tier.waitlistEnabled ?? false,
                };
              }),
            },
          },
          include: {
            ticketTiers: true,
            galleryImages: { orderBy: { displayOrder: 'asc' } },
            features: { orderBy: { displayOrder: 'asc' } },
            payoutDetails: true,
          },
        });
      }))
    );

    res.status(201).json({
      success: true,
      data: {
        event: omitSecretFieldsFromEvent({
          ...event,
          ticketTiers: event.ticketTiers.map(normalizeTicketTierFlags),
        }),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function updateOrganizerEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
  let existingEvent: any = null;
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;

    existingEvent = await prisma.event.findUnique({
      where: { id },
      include: {
        ticketTiers: true,
        galleryImages: { orderBy: { displayOrder: 'asc' } },
        features: { orderBy: { displayOrder: 'asc' } },
      },
    });

    if (!existingEvent) {
      throw new NotFoundError('Event not found');
    }

    const isOwner = existingEvent.organizerId === organizerId;

    // SEC-02: Only the actual Event Owner may submit or modify payoutDetails or payoutDetailsId
    const hasPayoutPayload = Boolean(
      req.body &&
        typeof req.body === 'object' &&
        (Object.prototype.hasOwnProperty.call(req.body, 'payoutDetails') ||
          Object.prototype.hasOwnProperty.call(req.body, 'payoutDetailsId'))
    );

    if (!isOwner && hasPayoutPayload) {
      throw new ForbiddenError('Only the event owner can submit or modify payout details.');
    }

    const input = updateEventSchema.parse(req.body);

    const enforceStatusTransitionAuth = async (
      targetEventId: string,
      currentStatus: EventStatus,
      requestedStatus: EventStatus | undefined
    ) => {
      if (requestedStatus === undefined || requestedStatus === currentStatus) {
        return;
      }
      if (isOwner || req.user!.role === 'ADMIN') {
        return;
      }
      if (requestedStatus === EventStatus.CANCELLED) {
        await resolveEventAuthorization(targetEventId, req.user!, 'canCancelEvent');
      } else if (requestedStatus === EventStatus.ARCHIVED) {
        await resolveEventAuthorization(targetEventId, req.user!, 'canDeleteEvent');
      } else if (requestedStatus === EventStatus.PUBLISHED) {
        throw new ForbiddenError('You do not have permission to publish this event');
      } else if (requestedStatus === EventStatus.PRE_LAUNCH) {
        throw new ForbiddenError('You do not have permission to move this event to pre-launch');
      } else if (requestedStatus === EventStatus.DRAFT) {
        throw new ForbiddenError('You do not have permission to unpublish this event');
      }
    };

    const EVENT_DETAIL_UPDATE_FIELDS: ReadonlyArray<keyof UpdateEventInput> = [
      'title',
      'tagline',
      'description',
      'category',
      'coverImageUrl',
      'coverImagePublicId',
      'thumbnailUrl',
      'venueName',
      'venueAddress',
      'city',
      'country',
      'latitude',
      'longitude',
      'placeId',
      'startAt',
      'endAt',
      'timezone',
      'ageRestriction',
      'dressCode',
      'recurrence',
      'youtubeVideoUrl',
      'showOnExplore',
      'hideGuestCount',
      'isPasswordProtected',
      'password',
      'galleryImages',
      'features',
    ];

    const hasEventDetailUpdate = EVENT_DETAIL_UPDATE_FIELDS.some(
      (field) => input[field] !== undefined
    );
    const hasTicketTierUpdate = input.ticketTiers !== undefined;

    const enforceUpdatePermissionsForTarget = async (
      targetEventId: string,
      currentStatus: EventStatus
    ) => {
      const hasStatusTransition =
        input.status !== undefined && input.status !== currentStatus;

      if (hasEventDetailUpdate) {
        await resolveEventAuthorization(targetEventId, req.user!, 'canEditDetails');
      }
      if (hasTicketTierUpdate) {
        await resolveEventAuthorization(targetEventId, req.user!, 'canManageTickets');
      }
      if (hasStatusTransition) {
        await enforceStatusTransitionAuth(targetEventId, currentStatus, input.status);
      }
      // Fail closed for empty or unchanged-status-only payloads
      if (!hasEventDetailUpdate && !hasTicketTierUpdate && !hasStatusTransition) {
        await resolveEventAuthorization(targetEventId, req.user!, 'canEditDetails');
      }
    };

    if (!isOwner && req.user!.role !== 'ADMIN') {
      await enforceUpdatePermissionsForTarget(id, existingEvent.status);
    }

    // SEC-04: Validate that every supplied ticketTier.id belongs to existingEvent before any database writes
    if (input.ticketTiers !== undefined) {
      const existingTierIds = new Set(existingEvent.ticketTiers.map((t: any) => t.id));
      for (const tier of input.ticketTiers) {
        if (tier.id && !existingTierIds.has(tier.id)) {
          throw new ForbiddenError(
            `Ticket tier '${tier.id}' does not belong to this event.`
          );
        }
      }
    }

    // SEC-03: If applyToFuture is requested on a series, enforce lifecycle & edit permissions across future occurrences
    if (input.applyToFuture && existingEvent.seriesId && !isOwner && req.user!.role !== 'ADMIN') {
      if (input.status === EventStatus.PUBLISHED) {
        throw new ForbiddenError('You do not have permission to publish this event');
      }
      if (input.status === EventStatus.PRE_LAUNCH) {
        throw new ForbiddenError('You do not have permission to move this event to pre-launch');
      }
      if (input.status === EventStatus.DRAFT) {
        throw new ForbiddenError('You do not have permission to unpublish this event');
      }
      const futureOccurrencesForAuth = await prisma.event.findMany({
        where: {
          seriesId: existingEvent.seriesId,
          startAt: { gte: existingEvent.startAt },
          id: { not: id },
        },
        select: { id: true, status: true },
      });

      for (const occ of futureOccurrencesForAuth) {
        await enforceUpdatePermissionsForTarget(occ.id, occ.status);
      }
    }

    if (existingEvent.organizerId !== organizerId && req.user!.role === 'ADMIN') {
      await recordAdminAuditLog({
        actorUserId: organizerId,
        actorEmail: req.user!.email,
        action: 'ADMIN_EVENT_UPDATE_OVERRIDE',
        targetType: 'Event',
        targetId: existingEvent.id,
        metadata: { eventOrganizerId: existingEvent.organizerId },
        ipAddress: req.ip,
      });
    }

    // If transitioning to PUBLISHED or updating tiers on a PUBLISHED event, enforce Stripe readiness for paid tiers
    const nextStatus = input.status ?? existingEvent.status;
    if (
      existingEvent.status === EventStatus.CANCELLED &&
      input.status !== undefined &&
      input.status !== EventStatus.CANCELLED
    ) {
      throw new ConflictError(
        'Cancelled events cannot be reverted to an active or draft status.',
        'EVENT_CANCELLED'
      );
    }
    if (
      existingEvent.status === EventStatus.PUBLISHED &&
      nextStatus === EventStatus.PRE_LAUNCH
    ) {
      const [orderCount, ticketCount] = await Promise.all([
        prisma.order.count({ where: { eventId: id } }),
        prisma.ticket.count({ where: { eventId: id } }),
      ]);
      if (orderCount > 0 || ticketCount > 0) {
        throw new ConflictError(
          'A published event with existing orders or tickets cannot be moved back to pre-launch.',
          'EVENT_HAS_ORDERS'
        );
      }
    }
    if (
      nextStatus === EventStatus.PRE_LAUNCH &&
      (existingEvent.status !== EventStatus.PRE_LAUNCH || input.ticketTiers !== undefined)
    ) {
      const effectiveTitle = (input.title ?? existingEvent.title ?? '').trim();
      const effectiveVenue = (input.venueName ?? existingEvent.venueName ?? '').trim();
      const effectiveCity = (input.city ?? existingEvent.city ?? '').trim();
      const effectiveCover = (input.coverImageUrl ?? existingEvent.coverImageUrl ?? '').trim();
      if (effectiveTitle.length < 2) {
        throw new BadRequestError('Event title must be at least 2 characters for pre-launch');
      }
      if (!effectiveVenue) {
        throw new BadRequestError('Venue name is required before launching pre-launch');
      }
      if (!effectiveCity) {
        throw new BadRequestError('City is required before launching pre-launch');
      }
      if (!effectiveCover) {
        throw new BadRequestError('Cover artwork image is required before launching pre-launch');
      }
      const existingTierLookup = new Map<string, any>(
        existingEvent.ticketTiers.map((t: any) => [t.id, t])
      );
      const effectiveTiers = input.ticketTiers
        ? input.ticketTiers.map((t) => {
            const resolved = resolveTicketTierPersistenceState(
              t,
              t.id ? existingTierLookup.get(t.id) : undefined
            );
            return { ...t, ...resolved };
          })
        : existingEvent.ticketTiers;
      const visibleTiers = effectiveTiers.filter(
        (t: any) => !isTicketTierHidden(t) && t.totalCapacity > 0
      );
      if (visibleTiers.length === 0) {
        throw new BadRequestError(
          'At least one visible ticket tier with positive capacity is required for pre-launch'
        );
      }
    }
    if (
      nextStatus === EventStatus.PUBLISHED &&
      (existingEvent.status !== EventStatus.PUBLISHED || input.ticketTiers !== undefined)
    ) {
      const existingTierLookup = new Map<string, any>(
        existingEvent.ticketTiers.map((t: any) => [t.id, t])
      );
      const effectiveTiers = input.ticketTiers
        ? input.ticketTiers.map((t) => {
            const resolved = resolveTicketTierPersistenceState(
              t,
              t.id ? existingTierLookup.get(t.id) : undefined
            );
            return { ...t, ...resolved };
          })
        : existingEvent.ticketTiers;
      const visibleTiers = effectiveTiers.filter(
        (t: any) => !isTicketTierHidden(t) && t.totalCapacity > 0
      );
      if (visibleTiers.length === 0) {
        throw new BadRequestError(
          'At least one active ticket tier with positive capacity is required to publish'
        );
      }
      const hasPaidTier = visibleTiers.some((t: any) => (t.priceInCents ?? 0) > 0);
      if (hasPaidTier) {
        await assertStripeReadyForPaidPublishing(existingEvent.organizerId);
      }
    }

    // Preserve existing legacy Base64 if untouched, but reject newly uploaded Base64 strings
    if (input.coverImageUrl && input.coverImageUrl.startsWith('data:image/')) {
      if (input.coverImageUrl !== existingEvent.coverImageUrl) {
        throw new BadRequestError(
          'Base64 image data cannot be newly uploaded. Please use the Cloudinary upload flow.'
        );
      }
    }

    const startAtDate = input.startAt ? new Date(input.startAt) : existingEvent.startAt;
    const endAtDate = input.endAt ? new Date(input.endAt) : existingEvent.endAt;
    if (endAtDate.getTime() <= startAtDate.getTime()) {
      throw new BadRequestError('Event end time must be after the start time');
    }

    let youtubeVideoId: string | null | undefined = undefined;
    let youtubeVideoUrl: string | null | undefined = undefined;
    if (input.youtubeVideoUrl !== undefined) {
      if (!input.youtubeVideoUrl || input.youtubeVideoUrl.trim() === '') {
        youtubeVideoId = null;
        youtubeVideoUrl = null;
      } else {
        const videoId = extractYouTubeVideoId(input.youtubeVideoUrl.trim());
        if (!videoId) {
          throw new BadRequestError(
            'Invalid YouTube video URL. Please provide a valid YouTube watch, youtu.be, or embed link.'
          );
        }
        youtubeVideoId = videoId;
        youtubeVideoUrl = normalizeYouTubeUrl(videoId);
      }
    }

    let isPasswordProtected: boolean | undefined = undefined;
    let passwordHash: string | null | undefined = undefined;
    if (input.isPasswordProtected !== undefined) {
      if (input.isPasswordProtected) {
        if (input.password) {
          passwordHash = await hashEventPassword(input.password);
          isPasswordProtected = true;
        } else if (existingEvent.isPasswordProtected && existingEvent.passwordHash) {
          isPasswordProtected = true;
          // Keep existing password hash
        } else {
          throw new BadRequestError('Password is required when enabling password protection');
        }
      } else {
        isPasswordProtected = false;
        passwordHash = null;
      }
    } else if (input.password) {
      passwordHash = await hashEventPassword(input.password);
      isPasswordProtected = true;
    }

    if (input.galleryImages && input.galleryImages.length > 10) {
      throw new BadRequestError('A maximum of 10 gallery images is allowed');
    }
    if (input.features && input.features.length > 50) {
      throw new BadRequestError('A maximum of 50 features is allowed');
    }

    const normalizedCoverPublicId = normalizePublicIdValue(input.coverImagePublicId);
    const normalizedGalleryImages = input.galleryImages?.map((img, i) => ({
      imageUrl: img.imageUrl,
      publicId: normalizePublicIdValue(img.publicId) ?? null,
      displayOrder: img.displayOrder !== undefined ? img.displayOrder : i,
    }));
    const normalizedFeatures = input.features?.map((feat, i) => ({
      name: feat.name,
      type: feat.type,
      imageUrl: feat.imageUrl || null,
      imagePublicId: normalizePublicIdValue(feat.imagePublicId) ?? null,
      description: feat.description || null,
      displayOrder: feat.displayOrder !== undefined ? feat.displayOrder : i,
    }));

    const existingAllowedPublicIds = new Set<string>(
      [
        normalizePublicIdValue(existingEvent.coverImagePublicId),
        ...(existingEvent.galleryImages || []).map((g: any) => normalizePublicIdValue(g.publicId)),
        ...(existingEvent.features || []).map((f: any) => normalizePublicIdValue(f.imagePublicId)),
      ].filter((pid): pid is string => Boolean(pid))
    );

    const attachedAssetIds: Array<string | null> = [
      ...(normalizedCoverPublicId !== undefined ? [normalizedCoverPublicId] : []),
      ...(normalizedGalleryImages ? normalizedGalleryImages.map((g) => g.publicId) : []),
      ...(normalizedFeatures ? normalizedFeatures.map((f) => f.imagePublicId) : []),
    ];

    validateEventAssetPublicIds({
      actorUserId: organizerId,
      publicIds: attachedAssetIds,
      existingAllowedPublicIds,
    });

    // Track removed cover, gallery, and feature public IDs for post-commit cross-table cleanup
    const candidateRemovedPublicIds: string[] = [];
    const newGalleryPublicIds = new Set(
      (normalizedGalleryImages || []).map((g) => g.publicId).filter((pid): pid is string => Boolean(pid))
    );
    if (normalizedGalleryImages !== undefined) {
      for (const g of existingEvent.galleryImages || []) {
        const pid = normalizePublicIdValue(g.publicId);
        if (pid && !newGalleryPublicIds.has(pid)) {
          candidateRemovedPublicIds.push(pid);
        }
      }
    }

    const newFeaturePublicIds = new Set(
      (normalizedFeatures || []).map((f) => f.imagePublicId).filter((pid): pid is string => Boolean(pid))
    );
    if (normalizedFeatures !== undefined) {
      for (const f of existingEvent.features || []) {
        const pid = normalizePublicIdValue(f.imagePublicId);
        if (pid && !newFeaturePublicIds.has(pid)) {
          candidateRemovedPublicIds.push(pid);
        }
      }
    }

    const oldPublicId = normalizePublicIdValue(existingEvent.coverImagePublicId) ?? null;
    const isImageReplaced =
      (normalizedCoverPublicId !== undefined && normalizedCoverPublicId !== oldPublicId) ||
      (input.coverImageUrl !== undefined && input.coverImageUrl !== existingEvent.coverImageUrl && Boolean(oldPublicId));
    if (isImageReplaced && oldPublicId) {
      candidateRemovedPublicIds.push(oldPublicId);
    }

    const isLocationUpdated =
      input.venueName !== undefined ||
      input.venueAddress !== undefined ||
      input.city !== undefined ||
      input.country !== undefined ||
      input.latitude !== undefined ||
      input.longitude !== undefined ||
      input.placeId !== undefined;

    let normalizedLocation: {
      venueName?: string;
      venueAddress?: string;
      city?: string;
      country?: string;
      latitude?: number | null;
      longitude?: number | null;
      placeId?: string | null;
    } = {};

    if (isLocationUpdated) {
      if (input.placeId !== undefined) {
        // placeId explicitly provided (either new placeId string or null for manual mode)
        const verified = await verifyAndNormalizeLocation({
          venueName: input.venueName !== undefined ? input.venueName : existingEvent.venueName,
          venueAddress: input.venueAddress !== undefined ? input.venueAddress : existingEvent.venueAddress,
          city: input.city !== undefined ? input.city : existingEvent.city,
          country: input.country !== undefined ? input.country : existingEvent.country,
          latitude: input.latitude,
          longitude: input.longitude,
          placeId: input.placeId,
        });
        normalizedLocation = {
          venueName: verified.venueName,
          venueAddress: verified.venueAddress,
          city: verified.city,
          country: verified.country,
          latitude: verified.latitude,
          longitude: verified.longitude,
          placeId: verified.placeId,
        };
      } else {
        // Backward compatibility: placeId not specified in input (preserve existing coordinates/placeId)
        if (input.latitude !== undefined && input.latitude !== null) {
          if (typeof input.latitude !== 'number' || input.latitude < -90 || input.latitude > 90) {
            throw new BadRequestError('Latitude must be a valid number between -90 and 90');
          }
        }
        if (input.longitude !== undefined && input.longitude !== null) {
          if (typeof input.longitude !== 'number' || input.longitude < -180 || input.longitude > 180) {
            throw new BadRequestError('Longitude must be a valid number between -180 and 180');
          }
        }

        normalizedLocation = {
          ...(input.venueName !== undefined && { venueName: input.venueName.trim() }),
          ...(input.venueAddress !== undefined && { venueAddress: input.venueAddress.trim() }),
          ...(input.city !== undefined && { city: input.city.trim() }),
          ...(input.country !== undefined && { country: input.country.trim() }),
          ...(input.latitude !== undefined && { latitude: input.latitude }),
          ...(input.longitude !== undefined && { longitude: input.longitude }),
        };
      }
    }

    let cancelEmailsEnqueued = false;
    const cancelledWaitlistDeliveryKeys: string[] = [];

    const updatedEvent = await withCloudinaryAssetAttachLocks(attachedAssetIds, () =>
      runWithSlugConflictRetry(() =>
        prisma.$transaction(async (tx) => {
          // Acquire canonical locks upfront before any series, event, or tier mutations:
          // EventSeries (FOR UPDATE, if series update) -> Event (id ASC FOR UPDATE) -> Cloudinary asset locks.
          if (input.applyToFuture && existingEvent.seriesId) {
            await tx.$queryRaw<Array<{ id: string }>>`
              SELECT id
              FROM "EventSeries"
              WHERE id = ${existingEvent.seriesId}
              FOR UPDATE
            `;
          }

          const lockedEventRows =
            input.applyToFuture && existingEvent.seriesId
              ? await tx.$queryRaw<
                  Array<{
                    id: string;
                    status: EventStatus;
                    startAt: Date;
                    title?: string;
                    slug?: string;
                  }>
                >`
                  SELECT id, status, "startAt", title, slug
                  FROM "Event"
                  WHERE "seriesId" = ${existingEvent.seriesId}
                  ORDER BY id ASC
                  FOR UPDATE
                `
              : await tx.$queryRaw<
                  Array<{
                    id: string;
                    status: EventStatus;
                    startAt: Date;
                    title?: string;
                    slug?: string;
                  }>
                >`
                  SELECT id, status, "startAt", title, slug
                  FROM "Event"
                  WHERE id = ${id}
                  FOR UPDATE
                `;

        const lockedPrimary = lockedEventRows.find((r) => r.id === id);
      if (!lockedPrimary) {
        throw new NotFoundError('Event not found');
      }

      const isNonCancelStatusRequest =
        input.status !== undefined && input.status !== EventStatus.CANCELLED;

      if (lockedPrimary.status === EventStatus.CANCELLED && isNonCancelStatusRequest) {
        throw new ConflictError(
          'Cancelled events cannot be reverted to an active or draft status.',
          'EVENT_CANCELLED'
        );
      }

      let futureOccurrences: any[] = [];
      const futureRemovedAssetIds: string[] = [];
      if (input.applyToFuture && existingEvent.seriesId) {
        futureOccurrences = await tx.event.findMany({
          where: {
            seriesId: existingEvent.seriesId,
            startAt: { gte: lockedPrimary.startAt },
            id: { not: id },
          },
          include: {
            ticketTiers: true,
            galleryImages: { select: { publicId: true } },
            features: { select: { imagePublicId: true } },
          },
        });

        if (isNonCancelStatusRequest && futureOccurrences.some((occ) => occ.status === EventStatus.CANCELLED)) {
          throw new ConflictError(
            'One or more future occurrences in this series are cancelled and cannot be reverted to an active or draft status.',
            'EVENT_CANCELLED'
          );
        }

        for (const occ of futureOccurrences) {
          const occOldCover = normalizePublicIdValue(occ.coverImagePublicId);
          if (
            occOldCover &&
            ((normalizedCoverPublicId !== undefined && normalizedCoverPublicId !== occOldCover) ||
              (input.coverImageUrl !== undefined && input.coverImageUrl !== occ.coverImageUrl))
          ) {
            futureRemovedAssetIds.push(occOldCover);
          }
          if (normalizedGalleryImages !== undefined) {
            for (const g of occ.galleryImages || []) {
              const pid = normalizePublicIdValue(g.publicId);
              if (pid && !newGalleryPublicIds.has(pid)) {
                futureRemovedAssetIds.push(pid);
              }
            }
          }
          if (normalizedFeatures !== undefined) {
            for (const f of occ.features || []) {
              const pid = normalizePublicIdValue(f.imagePublicId);
              if (pid && !newFeaturePublicIds.has(pid)) {
                futureRemovedAssetIds.push(pid);
              }
            }
          }
        }
      }

      // Acquire ALL asset advisory locks ONCE in sorted global order before any mutations.
      await acquireCloudinaryAssetLocksInTx(tx, [
        ...attachedAssetIds,
        ...candidateRemovedPublicIds,
        ...futureRemovedAssetIds,
      ]);
      candidateRemovedPublicIds.push(...futureRemovedAssetIds);

      const targetIdsToCancel: string[] = [];
      if (
        input.status === EventStatus.CANCELLED &&
        lockedPrimary.status !== EventStatus.CANCELLED
      ) {
        targetIdsToCancel.push(id);
      }

      let payoutDetailsId = existingEvent.payoutDetailsId;
      if (isOwner && input.payoutDetails) {
        const savedPayout = await saveOrganizerPayoutDetails(tx, existingEvent.organizerId, input.payoutDetails);
        payoutDetailsId = savedPayout.id;
      }

      // If updating a series and applyToFuture is true, propagate changes to future occurrences
      if (input.applyToFuture && existingEvent.seriesId) {
        if (
          input.recurrence ||
          input.title ||
          youtubeVideoId !== undefined ||
          isPasswordProtected !== undefined ||
          input.showOnExplore !== undefined ||
          input.hideGuestCount !== undefined
        ) {
          await tx.eventSeries.update({
            where: { id: existingEvent.seriesId },
            data: {
              ...(input.title && { title: input.title }),
              ...(input.recurrence?.frequency && { frequency: input.recurrence.frequency }),
              ...(input.recurrence?.interval && { interval: input.recurrence.interval }),
              ...(input.recurrence?.byWeekday && { byWeekday: input.recurrence.byWeekday }),
              ...(input.recurrence?.endDate !== undefined && {
                endDate: input.recurrence.endDate ? new Date(input.recurrence.endDate) : null,
              }),
              ...(input.recurrence?.count !== undefined && { count: input.recurrence.count }),
              ...(input.timezone && { timezone: input.timezone }),
              ...(input.showOnExplore !== undefined && { showOnExplore: input.showOnExplore }),
              ...(input.hideGuestCount !== undefined && { hideGuestCount: input.hideGuestCount }),
              ...(isPasswordProtected !== undefined && { isPasswordProtected }),
              ...(passwordHash !== undefined && { passwordHash }),
              ...(youtubeVideoId !== undefined && { youtubeVideoId }),
              ...(youtubeVideoUrl !== undefined && { youtubeVideoUrl }),
            },
          });
        }

        for (const occ of futureOccurrences) {
          if (input.status === EventStatus.CANCELLED && occ.status !== EventStatus.CANCELLED) {
            targetIdsToCancel.push(occ.id);
          }

          const occNextStatus =
            input.status !== undefined &&
            input.status !== EventStatus.CANCELLED &&
            occ.status !== EventStatus.CANCELLED
              ? input.status
              : occ.status;

          const occNextSlug =
            typeof occ.title === 'string' && typeof occ.slug === 'string'
              ? await resolveUpdatedDraftSlug({
                  tx,
                  eventId: occ.id,
                  currentStatus: occ.status,
                  nextStatus: occNextStatus,
                  currentTitle: occ.title,
                  currentSlug: occ.slug,
                  nextTitleInput: input.title,
                  occurrenceIndex: occ.occurrenceIndex,
                  startAt: occ.startAt,
                  timezone: input.timezone ?? occ.timezone,
                })
              : undefined;

          const resolvedOccShowOnExplore =
            input.showOnExplore !== undefined
              ? input.showOnExplore
              : occ.status === EventStatus.DRAFT && occNextStatus === EventStatus.PRE_LAUNCH
                ? true
                : undefined;

          const occData = {
            ...(input.title !== undefined && { title: input.title }),
            ...(occNextSlug !== undefined && { slug: occNextSlug }),
            ...(input.tagline !== undefined && { tagline: input.tagline }),
            ...(input.description !== undefined && { description: input.description }),
            ...(input.category !== undefined && { category: input.category }),
            ...(input.coverImageUrl !== undefined && { coverImageUrl: input.coverImageUrl }),
            ...(normalizedCoverPublicId !== undefined && { coverImagePublicId: normalizedCoverPublicId }),
            ...(input.thumbnailUrl !== undefined && {
              thumbnailUrl:
                input.thumbnailUrl ||
                (normalizedCoverPublicId ? generateThumbnailUrl(input.coverImageUrl || occ.coverImageUrl) : null),
            }),
            ...(normalizedLocation.venueName !== undefined && { venueName: normalizedLocation.venueName }),
            ...(normalizedLocation.venueAddress !== undefined && { venueAddress: normalizedLocation.venueAddress }),
            ...(normalizedLocation.city !== undefined && { city: normalizedLocation.city }),
            ...(normalizedLocation.country !== undefined && { country: normalizedLocation.country }),
            ...(normalizedLocation.latitude !== undefined && { latitude: normalizedLocation.latitude }),
            ...(normalizedLocation.longitude !== undefined && { longitude: normalizedLocation.longitude }),
            ...(normalizedLocation.placeId !== undefined && { placeId: normalizedLocation.placeId }),
            ...(input.timezone !== undefined && { timezone: input.timezone }),
            ...(input.ageRestriction !== undefined && { ageRestriction: input.ageRestriction }),
            ...(input.dressCode !== undefined && { dressCode: input.dressCode }),
            ...(input.status !== undefined &&
              input.status !== EventStatus.CANCELLED &&
              occ.status !== EventStatus.CANCELLED && { status: input.status }),
            ...(resolvedOccShowOnExplore !== undefined && { showOnExplore: resolvedOccShowOnExplore }),
            ...(input.hideGuestCount !== undefined && { hideGuestCount: input.hideGuestCount }),
            ...(isPasswordProtected !== undefined && { isPasswordProtected }),
            ...(passwordHash !== undefined && { passwordHash }),
            ...(youtubeVideoId !== undefined && { youtubeVideoId }),
            ...(youtubeVideoUrl !== undefined && { youtubeVideoUrl }),
          };

          if (isNonCancelStatusRequest) {
            const occUpdated = await tx.event.updateMany({
              where: {
                id: occ.id,
                status: { not: EventStatus.CANCELLED },
              },
              data: occData,
            });
            if (occUpdated.count === 0) {
              throw new ConflictError(
                'Cancelled occurrences in this series cannot be reverted to an active or draft status.',
                'EVENT_CANCELLED'
              );
            }
          } else {
            await tx.event.update({
              where: { id: occ.id },
              data: occData,
            });
          }

          // Sync gallery on future occurrences if updated
          if (normalizedGalleryImages !== undefined) {
            await tx.eventGalleryImage.deleteMany({ where: { eventId: occ.id } });
            if (normalizedGalleryImages.length > 0) {
              await tx.eventGalleryImage.createMany({
                data: normalizedGalleryImages.map((img) => ({
                  eventId: occ.id,
                  ...img,
                })),
              });
            }
          }

          // Sync features on future occurrences if updated
          if (normalizedFeatures !== undefined) {
            await tx.eventFeature.deleteMany({ where: { eventId: occ.id } });
            if (normalizedFeatures.length > 0) {
              await tx.eventFeature.createMany({
                data: normalizedFeatures.map((feat) => ({
                  eventId: occ.id,
                  ...feat,
                })),
              });
            }
          }

          // Safely sync tiers on future non-cancelled occurrences with 0 sales; never churn tiers of CANCELLED occurrences
          if (input.ticketTiers && occ.status !== EventStatus.CANCELLED) {
            const occSales = occ.ticketTiers.reduce((acc: number, t: any) => acc + t.soldQuantity, 0);
            if (occSales === 0) {
              await tx.ticketTier.deleteMany({ where: { eventId: occ.id } });
              await tx.ticketTier.createMany({
                data: input.ticketTiers.map((tier) => {
                  const tierState = resolveTicketTierPersistenceState(tier);
                  return {
                    eventId: occ.id,
                    name: tier.name,
                    description: tier.description,
                    priceInCents: tier.priceInCents,
                    currency: tier.currency,
                    totalCapacity: tier.totalCapacity,
                    minPerOrder: tier.minPerOrder,
                    maxPerOrder: tier.maxPerOrder,
                    salesStartAt: tier.salesStartAt ? new Date(tier.salesStartAt) : null,
                    salesEndAt: tier.salesEndAt ? new Date(tier.salesEndAt) : null,
                    validityStartAt: tier.validityStartAt ? new Date(tier.validityStartAt) : null,
                    validityEndAt: tier.validityEndAt ? new Date(tier.validityEndAt) : null,
                    status: tierState.status,
                    isHidden: tierState.isHidden,
                    salesDisabled: tierState.salesDisabled,
                    waitlistEnabled: tier.waitlistEnabled ?? false,
                  };
                }),
              });
            }
          }
        }
      }

      const primaryNextSlug = await resolveUpdatedDraftSlug({
        tx,
        eventId: id,
        currentStatus: lockedPrimary.status,
        nextStatus,
        currentTitle: lockedPrimary.title ?? existingEvent.title,
        currentSlug: lockedPrimary.slug ?? existingEvent.slug,
        nextTitleInput: input.title,
        occurrenceIndex: existingEvent.occurrenceIndex,
        startAt: startAtDate,
        timezone: input.timezone ?? existingEvent.timezone,
      });

      const resolvedPrimaryShowOnExplore =
        input.showOnExplore !== undefined
          ? input.showOnExplore
          : lockedPrimary.status === EventStatus.DRAFT && input.status === EventStatus.PRE_LAUNCH
            ? true
            : undefined;

      const primaryData = {
        ...(input.title !== undefined && { title: input.title }),
        ...(primaryNextSlug !== undefined && { slug: primaryNextSlug }),
        ...(input.tagline !== undefined && { tagline: input.tagline }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.category !== undefined && { category: input.category }),
        ...(input.coverImageUrl !== undefined && { coverImageUrl: input.coverImageUrl }),
        ...(normalizedCoverPublicId !== undefined && { coverImagePublicId: normalizedCoverPublicId }),
        ...(input.thumbnailUrl !== undefined && {
          thumbnailUrl:
            input.thumbnailUrl ||
            (normalizedCoverPublicId
              ? generateThumbnailUrl(input.coverImageUrl || existingEvent.coverImageUrl)
              : null),
        }),
        ...(normalizedLocation.venueName !== undefined && { venueName: normalizedLocation.venueName }),
        ...(normalizedLocation.venueAddress !== undefined && { venueAddress: normalizedLocation.venueAddress }),
        ...(normalizedLocation.city !== undefined && { city: normalizedLocation.city }),
        ...(normalizedLocation.country !== undefined && { country: normalizedLocation.country }),
        ...(normalizedLocation.latitude !== undefined && { latitude: normalizedLocation.latitude }),
        ...(normalizedLocation.longitude !== undefined && { longitude: normalizedLocation.longitude }),
        ...(normalizedLocation.placeId !== undefined && { placeId: normalizedLocation.placeId }),
        ...(input.startAt !== undefined && { startAt: new Date(input.startAt) }),
        ...(input.endAt !== undefined && { endAt: new Date(input.endAt) }),
        ...(input.timezone !== undefined && { timezone: input.timezone }),
        ...(input.ageRestriction !== undefined && { ageRestriction: input.ageRestriction }),
        ...(input.dressCode !== undefined && { dressCode: input.dressCode }),
        ...(input.status !== undefined &&
          input.status !== EventStatus.CANCELLED && { status: input.status }),
        ...(resolvedPrimaryShowOnExplore !== undefined && {
          showOnExplore: resolvedPrimaryShowOnExplore,
        }),
        ...(input.hideGuestCount !== undefined && { hideGuestCount: input.hideGuestCount }),
        ...(isPasswordProtected !== undefined && { isPasswordProtected }),
        ...(passwordHash !== undefined && { passwordHash }),
        ...(youtubeVideoId !== undefined && { youtubeVideoId }),
        ...(youtubeVideoUrl !== undefined && { youtubeVideoUrl }),
        ...(existingEvent.seriesId && !input.applyToFuture ? { isCustomized: true } : {}),
        ...(isOwner && payoutDetailsId ? { payoutDetailsId } : {}),
      };

      if (isNonCancelStatusRequest) {
        const updatedPrimary = await tx.event.updateMany({
          where: {
            id,
            status: { not: EventStatus.CANCELLED },
          },
          data: primaryData,
        });
        if (updatedPrimary.count === 0) {
          throw new ConflictError(
            'Cancelled events cannot be reverted to an active or draft status.',
            'EVENT_CANCELLED'
          );
        }
      } else {
        await tx.event.update({
          where: { id },
          data: primaryData,
        });
      }

      // If transitioning to DRAFT or reverting from PUBLISHED -> PRE_LAUNCH via updateOrganizerEvent,
      // preserve pre-launch registrations and immediately cancel any pending launch notification emails
      // (never altering previously SENT records).
      const isMovingToDraft =
        input.status === EventStatus.DRAFT && lockedPrimary.status !== EventStatus.DRAFT;
      const isRevertingPublishedToPreLaunch =
        input.status === EventStatus.PRE_LAUNCH &&
        lockedPrimary.status === EventStatus.PUBLISHED;

      if (
        (isMovingToDraft || isRevertingPublishedToPreLaunch) &&
        typeof (tx as any)?.emailOutbox?.updateMany === 'function'
      ) {
        const affectedIds = [
          id,
          ...futureOccurrences
            .filter((occ) =>
              isMovingToDraft
                ? occ.status !== EventStatus.CANCELLED && occ.status !== EventStatus.DRAFT
                : occ.status === EventStatus.PUBLISHED
            )
            .map((occ) => occ.id),
        ];
        await cancelPendingPreLaunchBroadcastOnUnpublish(
          tx,
          affectedIds,
          isRevertingPublishedToPreLaunch
            ? {
                code: 'EVENT_REVERTED_TO_PRE_LAUNCH',
                message:
                  'Cancelled pending launch notification because the event was moved back to pre-launch.',
              }
            : undefined
        );
      }

      if (normalizedGalleryImages !== undefined) {
        await tx.eventGalleryImage.deleteMany({ where: { eventId: id } });
        if (normalizedGalleryImages.length > 0) {
          await tx.eventGalleryImage.createMany({
            data: normalizedGalleryImages.map((img) => ({
              eventId: id,
              ...img,
            })),
          });
        }
      }

      if (normalizedFeatures !== undefined) {
        await tx.eventFeature.deleteMany({ where: { eventId: id } });
        if (normalizedFeatures.length > 0) {
          await tx.eventFeature.createMany({
            data: normalizedFeatures.map((feat) => ({
              eventId: id,
              ...feat,
            })),
          });
        }
      }

      if (input.ticketTiers) {
        const incomingTierIds = new Set(input.ticketTiers.filter((t) => t.id).map((t) => t.id));
        const existingTierMap = new Map<string, any>(
          existingEvent.ticketTiers.map((t: any) => [t.id, t])
        );

        for (const existingTier of existingEvent.ticketTiers) {
          if (!incomingTierIds.has(existingTier.id)) {
            if (existingTier.soldQuantity > 0) {
              // Preserve historical sales! Hide and disable new sales instead of deleting
              await tx.ticketTier.update({
                where: { id: existingTier.id },
                data: {
                  status: TicketTierStatus.HIDDEN,
                  isHidden: true,
                  salesDisabled: true,
                },
              });
            } else {
              await tx.ticketTier.delete({ where: { id: existingTier.id } });
            }
          }
        }

        const existingTierIdsToUpdate = input.ticketTiers
          .map((t) => t.id)
          .filter((tid): tid is string => Boolean(tid))
          .sort();

        const lockedTierInventoryMap = new Map<
          string,
          { id: string; name: string; soldQuantity: number; reservedQuantity: number }
        >();
        if (existingTierIdsToUpdate.length > 0 && typeof tx.$queryRaw === 'function') {
          const lockedRows = await tx.$queryRaw<
            Array<{ id: string; name: string; soldQuantity: number; reservedQuantity: number }>
          >`
            SELECT id, name, "soldQuantity", "reservedQuantity"
            FROM "TicketTier"
            WHERE "eventId" = ${id}
              AND id = ANY(${existingTierIdsToUpdate})
            ORDER BY id ASC
            FOR UPDATE
          `;
          if (Array.isArray(lockedRows)) {
            for (const row of lockedRows) {
              lockedTierInventoryMap.set(row.id, row);
            }
          }
        }

        for (const tier of input.ticketTiers) {
          if (tier.id) {
            const existingTier = existingTierMap.get(tier.id);
            const lockedInv = lockedTierInventoryMap.get(tier.id);
            const committedQty =
              (lockedInv?.soldQuantity ?? existingTier?.soldQuantity ?? 0) +
              (lockedInv?.reservedQuantity ?? existingTier?.reservedQuantity ?? 0);
            if (tier.totalCapacity < committedQty) {
              throw new BadRequestError(
                `Capacity for '${tier.name}' cannot be less than ${committedQty} already sold or reserved ticket(s).`,
                'CAPACITY_BELOW_COMMITTED'
              );
            }
            const tierState = resolveTicketTierPersistenceState(tier, {
              ...existingTier,
              soldQuantity: lockedInv?.soldQuantity ?? existingTier?.soldQuantity,
              reservedQuantity: lockedInv?.reservedQuantity ?? existingTier?.reservedQuantity,
            });
            await tx.ticketTier.update({
              where: { id: tier.id, eventId: id },
              data: {
                name: tier.name,
                description: tier.description,
                priceInCents: tier.priceInCents,
                currency: tier.currency,
                totalCapacity: tier.totalCapacity,
                minPerOrder: tier.minPerOrder,
                maxPerOrder: tier.maxPerOrder,
                salesStartAt: tier.salesStartAt ? new Date(tier.salesStartAt) : null,
                salesEndAt: tier.salesEndAt ? new Date(tier.salesEndAt) : null,
                validityStartAt: tier.validityStartAt ? new Date(tier.validityStartAt) : null,
                validityEndAt: tier.validityEndAt ? new Date(tier.validityEndAt) : null,
                status: tierState.status,
                isHidden: tierState.isHidden,
                salesDisabled: tierState.salesDisabled,
                ...(tier.waitlistEnabled !== undefined && { waitlistEnabled: tier.waitlistEnabled }),
              },
            });
          } else {
            const tierState = resolveTicketTierPersistenceState(tier);
            await tx.ticketTier.create({
              data: {
                eventId: id,
                name: tier.name,
                description: tier.description,
                priceInCents: tier.priceInCents,
                currency: tier.currency,
                totalCapacity: tier.totalCapacity,
                minPerOrder: tier.minPerOrder,
                maxPerOrder: tier.maxPerOrder,
                salesStartAt: tier.salesStartAt ? new Date(tier.salesStartAt) : null,
                salesEndAt: tier.salesEndAt ? new Date(tier.salesEndAt) : null,
                validityStartAt: tier.validityStartAt ? new Date(tier.validityStartAt) : null,
                validityEndAt: tier.validityEndAt ? new Date(tier.validityEndAt) : null,
                status: tierState.status,
                isHidden: tierState.isHidden,
                salesDisabled: tierState.salesDisabled,
                waitlistEnabled: tier.waitlistEnabled ?? false,
              },
            });
          }
        }
      }

      if (targetIdsToCancel.length > 0) {
        const cancelResult = await executeEventCancellationInTx(tx, {
          eventIds: targetIdsToCancel,
          actorUserId: organizerId,
          actorEmail: req.user!.email,
          actorRole: req.user!.role,
          reason: input.cancellationReason ?? null,
          isAdminOverride: existingEvent.organizerId !== organizerId && req.user!.role === 'ADMIN',
          isSeriesCancellation: Boolean(input.applyToFuture && existingEvent.seriesId),
          seriesId: existingEvent.seriesId,
          ipAddress: req.ip,
        });
        cancelEmailsEnqueued = cancelResult.enqueuedEmailCount > 0;
        if (cancelResult.cancelledWaitlistDeliveryKeys?.length) {
          cancelledWaitlistDeliveryKeys.push(...cancelResult.cancelledWaitlistDeliveryKeys);
        }
      }

      return tx.event.findUnique({
        where: { id },
        include: {
          ticketTiers: {
            orderBy: { priceInCents: 'asc' },
          },
          galleryImages: {
            orderBy: { displayOrder: 'asc' },
          },
          features: {
            orderBy: { displayOrder: 'asc' },
          },
          payoutDetails: true,
          series: {
            include: {
              events: {
                orderBy: { startAt: 'asc' },
                select: {
                  id: true,
                  slug: true,
                  occurrenceIndex: true,
                  startAt: true,
                  endAt: true,
                  status: true,
                  isCustomized: true,
                },
              },
            },
          },
        },
      });
    }))
    );

    // Safely delete replaced/removed Cloudinary assets ONLY after DB commit, owner check,
    // and cross-table reference verification across Event, EventGalleryImage, and EventFeature.
    if (candidateRemovedPublicIds.length > 0) {
      await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: candidateRemovedPublicIds,
        authorizedOwnerIds: isOwner ? [organizerId] : [existingEvent.organizerId, organizerId],
      }).catch((err) =>
        console.error('Failed to cleanup orphaned Cloudinary assets after event update:', err)
      );
    }

    if (cancelledWaitlistDeliveryKeys.length > 0) {
      await clearWaitlistDeliveryKeysBestEffort(cancelledWaitlistDeliveryKeys);
    }

    if (cancelEmailsEnqueued) {
      triggerEmailOutboxDispatch();
    }

    if (
      updatedEvent?.status !== EventStatus.CANCELLED &&
      input.ticketTiers &&
      updatedEvent?.ticketTiers
    ) {
      const waitlistNow = new Date();
      for (const tier of updatedEvent.ticketTiers) {
        if (
          tier.waitlistEnabled &&
          !tier.isManuallySoldOut &&
          !isTicketTierHidden(tier) &&
          !isTicketTierSalesDisabled(tier) &&
          !(tier.salesStartAt && tier.salesStartAt > waitlistNow) &&
          !(tier.salesEndAt && tier.salesEndAt < waitlistNow)
        ) {
          processWaitlistForTier(tier.id).catch((err) =>
            console.error(`Failed to process waitlist after updating tier ${tier.id}:`, err)
          );
        }
      }
    }

    res.json({
      success: true,
      data: {
        event: omitSecretFieldsFromEvent({
          ...updatedEvent,
          ticketTiers: updatedEvent?.ticketTiers?.map(normalizeTicketTierFlags) ?? [],
          payoutDetails: isOwner ? sanitizePayoutDetails(updatedEvent?.payoutDetails) : null,
          payoutDetailsId: isOwner ? (updatedEvent?.payoutDetailsId ?? null) : null,
        }),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function preLaunchEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;
    const body = preLaunchEventBodySchema.parse(req.body ?? {});

    const event = await prisma.event.findUnique({
      where: { id },
      include: { ticketTiers: true },
    });

    if (!event) {
      throw new NotFoundError('Event not found');
    }

    if (event.status === EventStatus.CANCELLED) {
      throw new ConflictError('A cancelled event cannot be moved to pre-launch.', 'EVENT_CANCELLED');
    }

    if (event.organizerId !== organizerId && req.user!.role !== 'ADMIN') {
      throw new ForbiddenError('You do not have permission to launch this event into pre-launch');
    }

    if (event.status === EventStatus.PUBLISHED) {
      throw new ConflictError(
        'Published events cannot be moved directly to pre-launch. Unpublish to draft first if no orders exist.',
        'EVENT_ALREADY_PUBLISHED'
      );
    }

    if (event.organizerId !== organizerId && req.user!.role === 'ADMIN') {
      await recordAdminAuditLog({
        actorUserId: organizerId,
        actorEmail: req.user!.email,
        action: 'ADMIN_EVENT_PRE_LAUNCH_OVERRIDE',
        targetType: 'Event',
        targetId: event.id,
        metadata: { eventOrganizerId: event.organizerId },
        ipAddress: req.ip,
      });
    }

    if (!event.title || event.title.trim().length < 2) {
      throw new BadRequestError('Event title must be at least 2 characters for pre-launch');
    }

    if (!event.venueName || event.venueName.trim().length === 0) {
      throw new BadRequestError('Venue name is required before launching pre-launch');
    }

    if (!event.city || event.city.trim().length === 0) {
      throw new BadRequestError('City is required before launching pre-launch');
    }

    if (!event.coverImageUrl || event.coverImageUrl.trim().length === 0) {
      throw new BadRequestError('Cover artwork image is required before launching pre-launch');
    }

    if (new Date(event.endAt).getTime() <= new Date(event.startAt).getTime()) {
      throw new BadRequestError('Event end time must be after start time');
    }

    const visibleTiers = event.ticketTiers.filter(
      (t) => !isTicketTierHidden(t) && t.totalCapacity > 0
    );

    if (visibleTiers.length === 0) {
      throw new BadRequestError(
        'At least one visible ticket tier with positive capacity is required for pre-launch'
      );
    }

    const preLaunchSeries =
      req.query.preLaunchSeries === 'true' || body.preLaunchSeries === true;

    if (preLaunchSeries && event.seriesId) {
      const seriesOccurrences = await prisma.event.findMany({
        where: {
          seriesId: event.seriesId,
          startAt: { gte: new Date() },
          status: { in: [EventStatus.DRAFT, EventStatus.PRE_LAUNCH] },
        },
        include: { ticketTiers: true },
      });

      for (const occ of seriesOccurrences) {
        if (!occ.title || occ.title.trim().length < 2) {
          throw new BadRequestError(`Occurrence #${occ.occurrenceIndex || 1} has an invalid title`);
        }
        if (!occ.venueName || occ.venueName.trim().length === 0) {
          throw new BadRequestError(`Occurrence #${occ.occurrenceIndex || 1} requires venue name`);
        }
        if (!occ.city || occ.city.trim().length === 0) {
          throw new BadRequestError(`Occurrence #${occ.occurrenceIndex || 1} requires city`);
        }
        if (!occ.coverImageUrl || occ.coverImageUrl.trim().length === 0) {
          throw new BadRequestError(
            `Occurrence #${occ.occurrenceIndex || 1} requires a cover artwork image`
          );
        }
        if (new Date(occ.endAt).getTime() <= new Date(occ.startAt).getTime()) {
          throw new BadRequestError(
            `Occurrence #${occ.occurrenceIndex || 1} end time must be after start time`
          );
        }
        const occVisibleTiers = occ.ticketTiers.filter(
          (t) => !isTicketTierHidden(t) && t.totalCapacity > 0
        );
        if (occVisibleTiers.length === 0) {
          throw new BadRequestError(
            `Occurrence #${occ.occurrenceIndex || 1} requires at least one visible ticket tier`
          );
        }
      }

      await runWithSlugConflictRetry(() =>
        prisma.$transaction(async (tx) => {
          const txOccurrences = await tx.event.findMany({
            where: {
              seriesId: event.seriesId!,
              startAt: { gte: new Date() },
              status: { in: [EventStatus.DRAFT, EventStatus.PRE_LAUNCH] },
            },
            select: {
              id: true,
              status: true,
              title: true,
              slug: true,
              occurrenceIndex: true,
              startAt: true,
              timezone: true,
            },
            orderBy: { id: 'asc' },
          });

          for (const occ of txOccurrences) {
            const repairedSlug = await resolveUpdatedDraftSlug({
              tx,
              eventId: occ.id,
              currentStatus: occ.status,
              nextStatus: EventStatus.PRE_LAUNCH,
              currentTitle: occ.title,
              currentSlug: occ.slug,
              occurrenceIndex: occ.occurrenceIndex,
              startAt: occ.startAt,
              timezone: occ.timezone,
            });

            const resolvedSeriesPreLaunchShowOnExplore =
              body.showOnExplore !== undefined
                ? body.showOnExplore
                : occ.status === EventStatus.DRAFT
                  ? true
                  : undefined;

            const preLaunchData: Prisma.EventUpdateManyMutationInput = {
              status: EventStatus.PRE_LAUNCH,
              ...(resolvedSeriesPreLaunchShowOnExplore !== undefined
                ? { showOnExplore: resolvedSeriesPreLaunchShowOnExplore }
                : {}),
            };

            if (repairedSlug) {
              await tx.event.updateMany({
                where: {
                  id: occ.id,
                  status: EventStatus.DRAFT,
                },
                data: {
                  ...preLaunchData,
                  slug: repairedSlug,
                },
              });
            } else if (occ.status !== EventStatus.PRE_LAUNCH || body.showOnExplore !== undefined) {
              await tx.event.updateMany({
                where: {
                  id: occ.id,
                  status: { in: [EventStatus.DRAFT, EventStatus.PRE_LAUNCH] },
                },
                data: preLaunchData,
              });
            }
          }
        })
      );

      const updated = await prisma.event.findUnique({
        where: { id },
        include: { ticketTiers: { orderBy: { priceInCents: 'asc' } } },
      });

      res.json({
        success: true,
        data: {
          event: omitSecretFieldsFromEvent({
            ...updated,
            ticketTiers: updated?.ticketTiers?.map(normalizeTicketTierFlags) ?? [],
          }),
          message: `All ${seriesOccurrences.length} series occurrences announced! Public pre-launch previews are now live.`,
        },
      });
      return;
    }

    const preLaunchRes = await runWithSlugConflictRetry(() =>
      prisma.$transaction(async (tx) => {
        const fresh = await tx.event.findUnique({
          where: { id },
          select: {
            id: true,
            status: true,
            title: true,
            slug: true,
            occurrenceIndex: true,
            startAt: true,
            timezone: true,
          },
        });

        if (!fresh || fresh.status === EventStatus.CANCELLED) {
          return { count: 0, reason: 'CANCELLED' as const };
        }
        if (fresh.status === EventStatus.PUBLISHED) {
          return { count: 0, reason: 'PUBLISHED' as const };
        }
        if (fresh.status === EventStatus.PRE_LAUNCH) {
          if (body.showOnExplore !== undefined) {
            await tx.event.update({
              where: { id },
              data: { showOnExplore: body.showOnExplore },
            });
          }
          return { count: 1, reason: null };
        }

        const repairedSlug = await resolveUpdatedDraftSlug({
          tx,
          eventId: fresh.id,
          currentStatus: fresh.status,
          nextStatus: EventStatus.PRE_LAUNCH,
          currentTitle: fresh.title,
          currentSlug: fresh.slug,
          occurrenceIndex: fresh.occurrenceIndex,
          startAt: fresh.startAt,
          timezone: fresh.timezone,
        });

        const resolvedPreLaunchShowOnExplore =
          body.showOnExplore !== undefined
            ? body.showOnExplore
            : fresh.status === EventStatus.DRAFT
              ? true
              : undefined;

        const preLaunchData: Prisma.EventUpdateManyMutationInput = {
          status: EventStatus.PRE_LAUNCH,
          ...(resolvedPreLaunchShowOnExplore !== undefined
            ? { showOnExplore: resolvedPreLaunchShowOnExplore }
            : {}),
        };

        if (repairedSlug) {
          const repairedRes = await tx.event.updateMany({
            where: {
              id,
              status: EventStatus.DRAFT,
            },
            data: {
              ...preLaunchData,
              slug: repairedSlug,
            },
          });
          if (repairedRes.count > 0) {
            return { count: repairedRes.count, reason: null };
          }
        }

        const updatedRes = await tx.event.updateMany({
          where: {
            id,
            status: { notIn: [EventStatus.CANCELLED, EventStatus.PUBLISHED] },
          },
          data: preLaunchData,
        });
        return { count: updatedRes.count, reason: null };
      })
    );

    if (preLaunchRes.count === 0) {
      if (preLaunchRes.reason === 'PUBLISHED') {
        throw new ConflictError(
          'Published events cannot be moved directly to pre-launch.',
          'EVENT_ALREADY_PUBLISHED'
        );
      }
      throw new ConflictError('A cancelled event cannot be moved to pre-launch.', 'EVENT_CANCELLED');
    }

    const updated = await prisma.event.findUnique({
      where: { id },
      include: { ticketTiers: { orderBy: { priceInCents: 'asc' } } },
    });

    res.json({
      success: true,
      data: {
        event: omitSecretFieldsFromEvent({
          ...updated,
          ticketTiers: updated?.ticketTiers?.map(normalizeTicketTierFlags) ?? [],
        }),
        message: 'Event announced! Your public pre-launch preview page is now live.',
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function publishEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;
    const body = publishEventBodySchema.parse(req.body ?? {});

    const event = await prisma.event.findUnique({
      where: { id },
      include: { ticketTiers: true },
    });

    if (!event) {
      throw new NotFoundError('Event not found');
    }

    if (event.status === EventStatus.CANCELLED) {
      throw new ConflictError('A cancelled event cannot be republished.', 'EVENT_CANCELLED');
    }

    if (event.organizerId !== organizerId && req.user!.role !== 'ADMIN') {
      throw new ForbiddenError('You do not have permission to publish this event');
    }

    if (event.organizerId !== organizerId && req.user!.role === 'ADMIN') {
      await recordAdminAuditLog({
        actorUserId: organizerId,
        actorEmail: req.user!.email,
        action: 'ADMIN_EVENT_PUBLISH_OVERRIDE',
        targetType: 'Event',
        targetId: event.id,
        metadata: { eventOrganizerId: event.organizerId },
        ipAddress: req.ip,
      });
    }

    if (!event.title || event.title.trim().length < 2) {
      throw new BadRequestError('Event title must be at least 2 characters to publish');
    }

    if (!event.venueName || event.venueName.trim().length === 0) {
      throw new BadRequestError('Venue name is required before publishing');
    }

    if (!event.city || event.city.trim().length === 0) {
      throw new BadRequestError('City is required before publishing');
    }

    if (!event.coverImageUrl || event.coverImageUrl.trim().length === 0) {
      throw new BadRequestError('Cover artwork image is required before publishing');
    }

    if (new Date(event.endAt).getTime() <= new Date(event.startAt).getTime()) {
      throw new BadRequestError('Event end time must be after start time');
    }

    const publishSeries = req.query.publishSeries === 'true' || body.publishSeries === true;
    const tierOverrides = body.tierOverrides ?? [];

    if (publishSeries && tierOverrides.length > 0) {
      throw new BadRequestError(
        'Per-tier initial availability overrides cannot be combined with bulk series publishing.'
      );
    }

    // Validate submitted tierOverrides belong exclusively to this event and have no duplicate tierIds
    const eventTierById = new Map(event.ticketTiers.map((t) => [t.id, t]));
    const overrideMap = new Map<string, { totalCapacity?: number; salesDisabled?: boolean }>();
    for (const ov of tierOverrides) {
      if (overrideMap.has(ov.tierId)) {
        throw new BadRequestError(
          `Duplicate ticket tier override submitted for tier '${ov.tierId}'.`,
          'DUPLICATE_TIER_OVERRIDE'
        );
      }
      if (!eventTierById.has(ov.tierId)) {
        throw new BadRequestError(
          `Ticket tier '${ov.tierId}' does not belong to this event.`,
          'INVALID_TIER_OVERRIDE'
        );
      }
      overrideMap.set(ov.tierId, {
        totalCapacity: ov.totalCapacity,
        salesDisabled: ov.salesDisabled,
      });
    }

    const effectivePreviewTiers = event.ticketTiers.map((t) => {
      const ov = overrideMap.get(t.id);
      if (!ov) return t;
      const nextCapacity = ov.totalCapacity ?? t.totalCapacity;
      const resolvedState = resolveTicketTierPersistenceState(
        {
          totalCapacity: nextCapacity,
          salesDisabled: ov.salesDisabled,
        },
        t
      );
      return {
        ...t,
        totalCapacity: nextCapacity,
        ...resolvedState,
      };
    });

    const activeTiers = effectivePreviewTiers.filter(
      (t) => !isTicketTierHidden(t) && t.totalCapacity > 0
    );

    if (activeTiers.length === 0) {
      throw new BadRequestError('At least one active ticket tier with positive capacity is required to publish');
    }

    if (publishSeries && event.seriesId) {
      // Validate all occurrences before publishing
      const seriesOccurrences = await prisma.event.findMany({
        where: {
          seriesId: event.seriesId,
          startAt: { gte: new Date() },
        },
        include: { ticketTiers: true },
      });

      let seriesHasPaidTier = false;
      for (const occ of seriesOccurrences) {
        if (!occ.title || occ.title.trim().length < 2) {
          throw new BadRequestError(`Occurrence #${occ.occurrenceIndex || 1} has an invalid title`);
        }
        if (!occ.venueName) {
          throw new BadRequestError(`Occurrence #${occ.occurrenceIndex || 1} requires venue name`);
        }
        const occActiveTiers = occ.ticketTiers.filter(
          (t) => !isTicketTierHidden(t) && t.totalCapacity > 0
        );
        if (occActiveTiers.length === 0) {
          throw new BadRequestError(`Occurrence #${occ.occurrenceIndex || 1} requires at least one active ticket tier`);
        }
        if (occActiveTiers.some((t) => (t.priceInCents ?? 0) > 0)) {
          seriesHasPaidTier = true;
        }
      }

      if (seriesHasPaidTier) {
        await assertStripeReadyForPaidPublishing(event.organizerId);
      }

      await runWithSlugConflictRetry(() =>
        prisma.$transaction(async (tx) => {
          const txOccurrences = await tx.event.findMany({
            where: {
              seriesId: event.seriesId!,
              startAt: { gte: new Date() },
              status: { not: EventStatus.CANCELLED },
            },
            select: {
              id: true,
              status: true,
              title: true,
              slug: true,
              occurrenceIndex: true,
              startAt: true,
              timezone: true,
            },
            orderBy: { id: 'asc' },
          });

          for (const occ of txOccurrences) {
            const repairedSlug = await resolveUpdatedDraftSlug({
              tx,
              eventId: occ.id,
              currentStatus: occ.status,
              nextStatus: EventStatus.PUBLISHED,
              currentTitle: occ.title,
              currentSlug: occ.slug,
              occurrenceIndex: occ.occurrenceIndex,
              startAt: occ.startAt,
              timezone: occ.timezone,
            });

            if (repairedSlug) {
              await tx.event.updateMany({
                where: {
                  id: occ.id,
                  status: EventStatus.DRAFT,
                },
                data: {
                  status: EventStatus.PUBLISHED,
                  slug: repairedSlug,
                },
              });
            } else if (occ.status !== EventStatus.PUBLISHED) {
              await tx.event.updateMany({
                where: {
                  id: occ.id,
                  status: { not: EventStatus.CANCELLED },
                },
                data: { status: EventStatus.PUBLISHED },
              });
            }
          }
        })
      );

      const updated = await prisma.event.findUnique({
        where: { id },
        include: { ticketTiers: { orderBy: { priceInCents: 'asc' } } },
      });

      res.json({
        success: true,
        data: {
          event: omitSecretFieldsFromEvent({
            ...updated,
            ticketTiers: updated?.ticketTiers?.map(normalizeTicketTierFlags) ?? [],
          }),
          message: `All ${seriesOccurrences.length} series occurrences successfully published to Outside.vip public discovery!`,
        },
      });
      return;
    }

    // Free events (all active tiers have priceInCents === 0) can be published without Stripe onboarding.
    // Paid events (any active tier has priceInCents > 0) require Stripe Connect readiness.
    const hasPaidTier = activeTiers.some((t) => (t.priceInCents ?? 0) > 0);
    if (hasPaidTier) {
      await assertStripeReadyForPaidPublishing(event.organizerId);
    }

    const publishedRes = await runWithSlugConflictRetry(() =>
      prisma.$transaction(async (tx) => {
        const fresh = await tx.event.findUnique({
          where: { id },
          select: {
            id: true,
            status: true,
            title: true,
            slug: true,
            occurrenceIndex: true,
            startAt: true,
            timezone: true,
          },
        });

        if (!fresh || fresh.status === EventStatus.CANCELLED) {
          return { count: 0 };
        }

        // Apply optional initial ticket availability overrides atomically under TicketTier FOR UPDATE
        if (overrideMap.size > 0) {
          const sortedOverrideIds = Array.from(overrideMap.keys()).sort();
          const lockedTiers = await tx.$queryRaw<
            Array<{
              id: string;
              eventId: string;
              name: string;
              status: TicketTierStatus;
              isHidden: boolean;
              salesDisabled: boolean;
              totalCapacity: number;
              soldQuantity: number;
              reservedQuantity: number;
            }>
          >`
            SELECT id, "eventId", name, status, "isHidden", "salesDisabled", "totalCapacity", "soldQuantity", "reservedQuantity"
            FROM "TicketTier"
            WHERE id = ANY(${sortedOverrideIds})
              AND "eventId" = ${id}
            ORDER BY id ASC
            FOR UPDATE
          `;

          if (lockedTiers.length !== sortedOverrideIds.length) {
            throw new BadRequestError(
              'One or more submitted ticket tier overrides do not belong to this event.',
              'INVALID_TIER_OVERRIDE'
            );
          }

          for (const lockedTier of lockedTiers) {
            const ov = overrideMap.get(lockedTier.id)!;
            const nextCapacity = ov.totalCapacity ?? lockedTier.totalCapacity;
            const committedQty = lockedTier.soldQuantity + lockedTier.reservedQuantity;

            if (nextCapacity < committedQty) {
              throw new BadRequestError(
                `Capacity for '${lockedTier.name}' cannot be less than ${committedQty} already sold or reserved ticket(s).`,
                'CAPACITY_BELOW_COMMITTED'
              );
            }

            const resolvedState = resolveTicketTierPersistenceState(
              {
                totalCapacity: nextCapacity,
                salesDisabled: ov.salesDisabled,
              },
              lockedTier
            );

            await tx.ticketTier.update({
              where: { id: lockedTier.id },
              data: {
                totalCapacity: nextCapacity,
                status: resolvedState.status,
                isHidden: resolvedState.isHidden,
                salesDisabled: resolvedState.salesDisabled,
              },
            });
          }
        }

        const repairedSlug = await resolveUpdatedDraftSlug({
          tx,
          eventId: fresh.id,
          currentStatus: fresh.status,
          nextStatus: EventStatus.PUBLISHED,
          currentTitle: fresh.title,
          currentSlug: fresh.slug,
          occurrenceIndex: fresh.occurrenceIndex,
          startAt: fresh.startAt,
          timezone: fresh.timezone,
        });

        if (repairedSlug) {
          const repairedRes = await tx.event.updateMany({
            where: {
              id,
              status: EventStatus.DRAFT,
            },
            data: {
              status: EventStatus.PUBLISHED,
              slug: repairedSlug,
            },
          });

          if (repairedRes.count > 0) {
            return repairedRes;
          }
        }

        return tx.event.updateMany({
          where: {
            id,
            status: { not: EventStatus.CANCELLED },
          },
          data: { status: EventStatus.PUBLISHED },
        });
      })
    );

    if (publishedRes.count === 0) {
      throw new ConflictError('A cancelled event cannot be republished.', 'EVENT_CANCELLED');
    }

    const updated = await prisma.event.findUnique({
      where: { id },
      include: { ticketTiers: { orderBy: { priceInCents: 'asc' } } },
    });

    res.json({
      success: true,
      data: {
        event: omitSecretFieldsFromEvent({
          ...updated,
          ticketTiers: updated?.ticketTiers?.map(normalizeTicketTierFlags) ?? [],
        }),
        message: 'Event successfully published to Outside.vip public discovery!',
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function unpublishEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;

    const event = await prisma.event.findUnique({
      where: { id },
    });

    if (!event) {
      throw new NotFoundError('Event not found');
    }

    if (event.organizerId !== organizerId && req.user!.role !== 'ADMIN') {
      throw new ForbiddenError('You do not have permission to unpublish this event');
    }

    if (event.status === EventStatus.CANCELLED) {
      throw new ConflictError('Cancelled events cannot be reverted to draft status.', 'EVENT_CANCELLED');
    }

    if (event.organizerId !== organizerId && req.user!.role === 'ADMIN') {
      await recordAdminAuditLog({
        actorUserId: organizerId,
        actorEmail: req.user!.email,
        action: 'ADMIN_EVENT_UNPUBLISH_OVERRIDE',
        targetType: 'Event',
        targetId: event.id,
        metadata: { eventOrganizerId: event.organizerId },
        ipAddress: req.ip,
      });
    }

    const unpublishSeries = req.query.unpublishSeries === 'true' || req.body?.unpublishSeries === true;
    if (unpublishSeries && event.seriesId) {
      const seriesCutoff = new Date();
      await prisma.event.updateMany({
        where: {
          seriesId: event.seriesId,
          startAt: { gte: seriesCutoff },
          status: { in: [EventStatus.PUBLISHED, EventStatus.PRE_LAUNCH] },
        },
        data: { status: EventStatus.DRAFT },
      });

      if (
        typeof prisma.event.findMany === 'function' &&
        typeof prisma.emailOutbox?.updateMany === 'function'
      ) {
        const seriesEvents = await prisma.event
          .findMany({
            where: {
              seriesId: event.seriesId,
              startAt: { gte: seriesCutoff },
              status: EventStatus.DRAFT,
            },
            select: { id: true },
          })
          .catch(() => []);
        if (Array.isArray(seriesEvents) && seriesEvents.length > 0) {
          // Preserve pre-launch registrations; cancel only pending launch emails (SENT stays SENT)
          await cancelPendingPreLaunchBroadcastOnUnpublish(
            prisma,
            seriesEvents.map((e) => e.id)
          );
        }
      }

      const updated = await prisma.event.findUnique({
        where: { id },
        include: { ticketTiers: true },
      });

      res.json({
        success: true,
        data: {
          event: omitSecretFieldsFromEvent(updated),
          message: 'All future occurrences in the series reverted to draft status.',
        },
      });
      return;
    }

    const unpublishedRes = await prisma.event.updateMany({
      where: {
        id,
        status: { not: EventStatus.CANCELLED },
      },
      data: { status: EventStatus.DRAFT },
    });

    if (unpublishedRes.count === 0) {
      throw new ConflictError('Cancelled events cannot be reverted to draft status.', 'EVENT_CANCELLED');
    }

    if (typeof prisma.emailOutbox?.updateMany === 'function') {
      // Preserve pre-launch registrations; cancel only pending launch emails (SENT stays SENT)
      await cancelPendingPreLaunchBroadcastOnUnpublish(prisma, [id]);
    }

    const updated = await prisma.event.findUnique({
      where: { id },
      include: { ticketTiers: true },
    });

    res.json({
      success: true,
      data: {
        event: omitSecretFieldsFromEvent(updated),
        message: 'Event unpublished and reverted to draft status.',
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function setEventManualSoldOut(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const actorUserId = req.user!.userId;
    const { id } = req.params;
    const { isManuallySoldOut } = manualSoldOutBodySchema.parse(req.body ?? {});

    const existingEvent = await prisma.event.findUnique({
      where: { id },
      include: { ticketTiers: true },
    });

    if (!existingEvent) {
      throw new NotFoundError('Event not found');
    }

    const isOwner = existingEvent.organizerId === actorUserId;
    const isPlatformAdmin = req.user!.role === Role.ADMIN;

    if (!isOwner && !isPlatformAdmin) {
      await resolveEventAuthorization(id, req.user!, 'canManageTickets');
    }

    if (existingEvent.status === EventStatus.CANCELLED) {
      throw new ConflictError(
        'Ticket availability cannot be modified for a cancelled event.',
        'EVENT_CANCELLED'
      );
    }

    if (existingEvent.status === EventStatus.PRE_LAUNCH) {
      throw new ConflictError(
        'Pre-launch events do not have active ticket sales and cannot be marked as sold out.',
        'EVENT_IN_PRE_LAUNCH'
      );
    }

    if (!isOwner && isPlatformAdmin) {
      await recordAdminAuditLog({
        actorUserId,
        actorEmail: req.user!.email,
        action: 'ADMIN_EVENT_MANUAL_SOLD_OUT_OVERRIDE',
        targetType: 'Event',
        targetId: existingEvent.id,
        metadata: {
          eventOrganizerId: existingEvent.organizerId,
          previousIsManuallySoldOut: Boolean(existingEvent.isManuallySoldOut),
          nextIsManuallySoldOut: isManuallySoldOut,
        },
        ipAddress: req.ip,
      });
    }

    const { updatedEvent, previouslyManualSoldOut } = await prisma.$transaction(async (tx) => {
      const lockedEvents = await tx.$queryRaw<
        Array<{ id: string; status: EventStatus; isManuallySoldOut: boolean }>
      >`
        SELECT id, status, "isManuallySoldOut"
        FROM "Event"
        WHERE id = ${id}
        FOR UPDATE
      `;
      const locked = lockedEvents[0];
      if (!locked) {
        throw new NotFoundError('Event not found');
      }
      if (locked.status === EventStatus.CANCELLED) {
        throw new ConflictError(
          'Ticket availability cannot be modified for a cancelled event.',
          'EVENT_CANCELLED'
        );
      }

      const updated = await tx.event.update({
        where: { id },
        data: {
          isManuallySoldOut,
          manuallySoldOutAt: isManuallySoldOut ? new Date() : null,
          manuallySoldOutByUserId: isManuallySoldOut ? actorUserId : null,
        },
        include: {
          ticketTiers: {
            orderBy: { priceInCents: 'asc' },
          },
        },
      });

      return {
        updatedEvent: updated,
        previouslyManualSoldOut: Boolean(locked.isManuallySoldOut),
      };
    });

    // When reopening sales after a manual sold-out override, resume waitlist evaluation
    // for any eligible tiers that still have available inventory.
    if (previouslyManualSoldOut && !isManuallySoldOut && updatedEvent.status === EventStatus.PUBLISHED) {
      const reopenNow = new Date();
      for (const tier of updatedEvent.ticketTiers) {
        const available = tier.totalCapacity - tier.soldQuantity - tier.reservedQuantity;
        if (
          available > 0 &&
          tier.waitlistEnabled &&
          !tier.isManuallySoldOut &&
          !isTicketTierHidden(tier) &&
          !isTicketTierSalesDisabled(tier) &&
          !(tier.salesStartAt && tier.salesStartAt > reopenNow) &&
          !(tier.salesEndAt && tier.salesEndAt < reopenNow)
        ) {
          await processWaitlistForTier(tier.id).catch((err) => {
            console.error(`Error advancing waitlist after reopening event ${id} for tier ${tier.id}:`, err);
          });
        }
      }
    }

    const isSoldOut = computeEffectiveSoldOut(updatedEvent);
    const { passwordHash: _, ...cleanEvent } = updatedEvent;

    const message = isManuallySoldOut
      ? 'Event manually marked as Sold Out. New ticket purchases are now blocked.'
      : isSoldOut
        ? 'Manual sold-out override removed, but the event remains Sold Out because all ticket inventory is exhausted.'
        : 'Ticket sales reopened successfully.';

    res.json({
      success: true,
      data: {
        event: {
          ...cleanEvent,
          isSoldOut,
          isManuallySoldOut: Boolean(updatedEvent.isManuallySoldOut),
          ticketTiers: updatedEvent.ticketTiers.map((tier) => normalizeTicketTierFlags(tier)),
        },
        message,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function setTicketTierManualSoldOut(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const actorUserId = req.user!.userId;
    const { id, tierId } = req.params;
    const { isManuallySoldOut } = manualSoldOutBodySchema.parse(req.body ?? {});

    const existingEvent = await prisma.event.findUnique({
      where: { id },
      include: {
        ticketTiers: {
          where: { id: tierId },
        },
      },
    });

    if (!existingEvent) {
      throw new NotFoundError('Event not found');
    }

    const isOwner = existingEvent.organizerId === actorUserId;
    const isPlatformAdmin = req.user!.role === Role.ADMIN;

    if (!isOwner && !isPlatformAdmin) {
      await resolveEventAuthorization(id, req.user!, 'canManageTickets');
    }

    const existingTier = existingEvent.ticketTiers[0];
    if (!existingTier) {
      throw new NotFoundError('Ticket tier not found for this event');
    }

    if (existingEvent.status === EventStatus.CANCELLED) {
      throw new ConflictError(
        'Ticket availability cannot be modified for a cancelled event.',
        'EVENT_CANCELLED'
      );
    }

    if (existingEvent.status === EventStatus.PRE_LAUNCH) {
      throw new ConflictError(
        'Pre-launch events do not have active ticket sales and cannot be marked as sold out.',
        'EVENT_IN_PRE_LAUNCH'
      );
    }

    if (isManuallySoldOut && existingEvent.status !== EventStatus.PUBLISHED) {
      throw new ConflictError(
        'Only published events can have ticket tiers manually marked as sold out.',
        'EVENT_NOT_PUBLISHED'
      );
    }

    if (!isOwner && isPlatformAdmin) {
      await recordAdminAuditLog({
        actorUserId,
        actorEmail: req.user!.email,
        action: 'ADMIN_TIER_MANUAL_SOLD_OUT_OVERRIDE',
        targetType: 'TicketTier',
        targetId: existingTier.id,
        metadata: {
          eventId: existingEvent.id,
          eventOrganizerId: existingEvent.organizerId,
          tierName: existingTier.name,
          previousIsManuallySoldOut: Boolean(existingTier.isManuallySoldOut),
          nextIsManuallySoldOut: isManuallySoldOut,
        },
        ipAddress: req.ip,
      });
    }

    const { updatedEvent, updatedTier, previouslyManualSoldOut } = await prisma.$transaction(
      async (tx) => {
        // Canonical Lock Step 1: Lock parent Event FOR SHARE before TicketTier FOR UPDATE.
        const lockedEvents = await tx.$queryRaw<
          Array<{ id: string; status: EventStatus; isManuallySoldOut: boolean }>
        >`
          SELECT id, status, "isManuallySoldOut"
          FROM "Event"
          WHERE id = ${id}
          FOR SHARE
        `;
        const lockedEvent = lockedEvents[0];
        if (!lockedEvent) {
          throw new NotFoundError('Event not found');
        }
        if (lockedEvent.status === EventStatus.CANCELLED) {
          throw new ConflictError(
            'Ticket availability cannot be modified for a cancelled event.',
            'EVENT_CANCELLED'
          );
        }
        if (lockedEvent.status === EventStatus.PRE_LAUNCH) {
          throw new ConflictError(
            'Pre-launch events do not have active ticket sales and cannot be marked as sold out.',
            'EVENT_IN_PRE_LAUNCH'
          );
        }
        if (isManuallySoldOut && lockedEvent.status !== EventStatus.PUBLISHED) {
          throw new ConflictError(
            'Only published events can have ticket tiers manually marked as sold out.',
            'EVENT_NOT_PUBLISHED'
          );
        }

        // Canonical Lock Step 2: Lock target TicketTier FOR UPDATE.
        const lockedTiers = await tx.$queryRaw<
          Array<{
            id: string;
            eventId: string;
            status: TicketTierStatus;
            isHidden: boolean;
            salesDisabled: boolean;
            isManuallySoldOut: boolean;
            totalCapacity: number;
            soldQuantity: number;
            reservedQuantity: number;
            salesStartAt: Date | null;
            salesEndAt: Date | null;
          }>
        >`
          SELECT
            id,
            "eventId",
            status,
            "isHidden",
            "salesDisabled",
            "isManuallySoldOut",
            "totalCapacity",
            "soldQuantity",
            "reservedQuantity",
            "salesStartAt",
            "salesEndAt"
          FROM "TicketTier"
          WHERE id = ${tierId} AND "eventId" = ${id}
          FOR UPDATE
        `;
        const lockedTier = lockedTiers[0];
        if (!lockedTier) {
          throw new NotFoundError('Ticket tier not found for this event');
        }

        const txNow = new Date();
        const availableAfter =
          lockedTier.totalCapacity - lockedTier.soldQuantity - lockedTier.reservedQuantity;

        // If reopening a tier whose status stayed SOLD_OUT while an offer/hold released
        // under manual sold-out, restore SOLD_OUT -> ACTIVE only when genuine capacity
        // remains and no other tier restriction blocks sales.
        const restoreActive =
          !isManuallySoldOut &&
          lockedTier.status === TicketTierStatus.SOLD_OUT &&
          !isTicketTierHidden(lockedTier) &&
          !isTicketTierSalesDisabled(lockedTier) &&
          !(lockedTier.salesEndAt && lockedTier.salesEndAt < txNow) &&
          availableAfter > 0;

        const savedTier = await tx.ticketTier.update({
          where: { id: tierId },
          data: {
            isManuallySoldOut,
            manuallySoldOutAt: isManuallySoldOut ? txNow : null,
            manuallySoldOutByUserId: isManuallySoldOut ? actorUserId : null,
            ...(restoreActive ? { status: TicketTierStatus.ACTIVE } : {}),
          },
        });

        const refreshedEvent = await tx.event.findUniqueOrThrow({
          where: { id },
          include: {
            ticketTiers: {
              orderBy: { priceInCents: 'asc' },
            },
          },
        });

        return {
          updatedEvent: refreshedEvent,
          updatedTier: savedTier,
          previouslyManualSoldOut: Boolean(lockedTier.isManuallySoldOut),
        };
      }
    );

    // When reopening a manually sold-out tier, resume waitlist processing only if the event
    // and tier are genuinely open for sales with available inventory.
    if (
      previouslyManualSoldOut &&
      !isManuallySoldOut &&
      updatedEvent.status === EventStatus.PUBLISHED &&
      !updatedEvent.isManuallySoldOut
    ) {
      const reopenNow = new Date();
      const available =
        updatedTier.totalCapacity - updatedTier.soldQuantity - updatedTier.reservedQuantity;
      if (
        available > 0 &&
        updatedTier.waitlistEnabled &&
        !isTicketTierHidden(updatedTier) &&
        !isTicketTierSalesDisabled(updatedTier) &&
        !(updatedTier.salesStartAt && updatedTier.salesStartAt > reopenNow) &&
        !(updatedTier.salesEndAt && updatedTier.salesEndAt < reopenNow)
      ) {
        await processWaitlistForTier(updatedTier.id).catch((err) => {
          console.error(
            `Error advancing waitlist after reopening tier ${updatedTier.id} on event ${id}:`,
            err
          );
        });
      }
    }

    const isEventSoldOut = computeEffectiveSoldOut(updatedEvent);
    const tierRemaining = Math.max(
      0,
      updatedTier.totalCapacity - updatedTier.soldQuantity - updatedTier.reservedQuantity
    );
    const tierStillExhausted =
      !isManuallySoldOut &&
      (updatedTier.status === TicketTierStatus.SOLD_OUT || tierRemaining <= 0);
    const { passwordHash: _, ...cleanEvent } = updatedEvent;

    const message = isManuallySoldOut
      ? `"${updatedTier.name}" marked as Sold Out. New purchases for this tier are now blocked.`
      : tierStillExhausted
        ? `Manual sold-out override removed for "${updatedTier.name}", but it remains Sold Out because all ticket inventory is exhausted.`
        : `Sales reopened for "${updatedTier.name}".`;

    res.json({
      success: true,
      data: {
        tier: normalizeTicketTierFlags(updatedTier),
        event: {
          ...cleanEvent,
          isSoldOut: isEventSoldOut,
          isManuallySoldOut: Boolean(updatedEvent.isManuallySoldOut),
          ticketTiers: updatedEvent.ticketTiers.map((tier) => normalizeTicketTierFlags(tier)),
        },
        message,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function cancelOrganizerEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;
    const body = cancelEventBodySchema.parse(req.body ?? {});

    const event = await prisma.event.findUnique({
      where: { id },
      include: { series: true },
    });

    if (!event) {
      throw new NotFoundError('Event not found');
    }

    if (event.organizerId !== organizerId && req.user!.role !== 'ADMIN') {
      await resolveEventAuthorization(id, req.user!, 'canCancelEvent');
    }

    const cancelSummary = await cancelEventsTransactionally({
      eventIds: [id],
      actorUserId: organizerId,
      actorEmail: req.user!.email,
      actorRole: req.user!.role,
      reason: body.reason ?? null,
      isAdminOverride: event.organizerId !== organizerId && req.user!.role === 'ADMIN',
      isSeriesCancellation: false,
      ipAddress: req.ip,
    });

    const updated = await prisma.event.findUnique({
      where: { id },
      include: { ticketTiers: true },
    });

    const alreadyCancelled = cancelSummary.cancelledEventIds.length === 0;

    res.json({
      success: true,
      data: {
        event: omitSecretFieldsFromEvent(updated),
        alreadyCancelled,
        cancelledPendingOrdersCount: cancelSummary.cancelledPendingOrdersCount,
        affectedCompletedOrdersCount: cancelSummary.affectedCompletedOrdersCount,
        message: alreadyCancelled
          ? 'Event is already cancelled. Financial holds, notifications, and admission blocks remain active.'
          : event.seriesId
          ? `Occurrence #${event.occurrenceIndex || 1} has been cancelled. Other occurrences in the series remain unchanged.`
          : 'Event has been cancelled.',
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function cancelOrganizerSeries(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;
    const body = cancelEventBodySchema.parse(req.body ?? {});

    const series = await prisma.eventSeries.findUnique({
      where: { id },
      select: { id: true, organizerId: true },
    });

    if (!series) {
      throw new NotFoundError('Event series not found');
    }

    if (series.organizerId !== organizerId && req.user!.role !== 'ADMIN') {
      throw new ForbiddenError('You do not have permission to cancel this series');
    }

    // Resolve and lock upcoming non-cancelled occurrences strictly inside the transaction
    // under EventSeries (FOR UPDATE) -> Event (ORDER BY id ASC FOR UPDATE).
    const cancelSummary = await cancelSeriesEventsTransactionally({
      seriesId: id,
      actorUserId: organizerId,
      actorEmail: req.user!.email,
      actorRole: req.user!.role,
      reason: body.reason ?? null,
      ipAddress: req.ip,
    });

    res.json({
      success: true,
      data: {
        seriesId: id,
        cancelledCount: cancelSummary.cancelledEventIds.length,
        cancelledPendingOrdersCount: cancelSummary.cancelledPendingOrdersCount,
        affectedCompletedOrdersCount: cancelSummary.affectedCompletedOrdersCount,
        message: `Cancelled ${cancelSummary.cancelledEventIds.length} upcoming occurrence(s) in this series. Past events and history were preserved.`,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getOrganizerSeries(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;

    const series = await prisma.eventSeries.findUnique({
      where: { id },
      include: {
        events: {
          orderBy: { startAt: 'asc' },
          include: {
            ticketTiers: {
              select: {
                id: true,
                name: true,
                priceInCents: true,
                totalCapacity: true,
                soldQuantity: true,
                status: true,
              },
            },
          },
        },
      },
    });

    if (!series) {
      throw new NotFoundError('Event series not found');
    }

    if (series.organizerId !== organizerId && req.user!.role !== 'ADMIN') {
      throw new ForbiddenError('You do not have permission to view this series');
    }

    const occurrences = series.events.map((e) => {
      const totalCapacity = e.ticketTiers.reduce((acc, t) => acc + t.totalCapacity, 0);
      const ticketsSold = e.ticketTiers.reduce((acc, t) => acc + t.soldQuantity, 0);
      return {
        id: e.id,
        slug: e.slug,
        occurrenceIndex: e.occurrenceIndex,
        startAt: e.startAt,
        endAt: e.endAt,
        status: e.status,
        isCustomized: e.isCustomized,
        totalCapacity,
        ticketsSold,
      };
    });

    res.json({
      success: true,
      data: {
        series: omitSecretFieldsFromEvent({
          ...series,
          occurrences,
        }),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function deleteOrganizerEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const { id } = req.params;

    const event = await prisma.event.findUnique({
      where: { id },
      include: {
        tickets: true,
        orders: true,
        galleryImages: { select: { publicId: true } },
        features: { select: { imagePublicId: true } },
      },
    });

    if (!event) {
      throw new NotFoundError('Event not found');
    }

    const isOwner = event.organizerId === organizerId;
    if (!isOwner && req.user!.role !== 'ADMIN') {
      await resolveEventAuthorization(id, req.user!, 'canDeleteEvent');
    }

    if (!isOwner && req.user!.role === 'ADMIN') {
      await recordAdminAuditLog({
        actorUserId: organizerId,
        actorEmail: req.user!.email,
        action: 'ADMIN_EVENT_DELETE_OVERRIDE',
        targetType: 'Event',
        targetId: event.id,
        metadata: { eventOrganizerId: event.organizerId },
        ipAddress: req.ip,
      });
    }

    if (event.tickets.length > 0 || event.orders.length > 0) {
      throw new BadRequestError(
        'Cannot delete an event with existing orders or tickets. You can unpublish or archive it instead to preserve attendee records.'
      );
    }

    const [
      promotionLinksCount,
      promotionClicksCount,
      promotionVisitorDaysCount,
      promotionAttributionsCount,
    ] = await Promise.all([
      prisma.promotionLink ? prisma.promotionLink.count({ where: { eventId: id } }) : Promise.resolve(0),
      prisma.promotionClick ? prisma.promotionClick.count({ where: { eventId: id } }) : Promise.resolve(0),
      prisma.promotionVisitorDay
        ? prisma.promotionVisitorDay.count({ where: { eventId: id } })
        : Promise.resolve(0),
      prisma.promotionVisitorAttribution
        ? prisma.promotionVisitorAttribution.count({ where: { eventId: id } })
        : Promise.resolve(0),
    ]);

    if (
      promotionLinksCount > 0 ||
      promotionClicksCount > 0 ||
      promotionVisitorDaysCount > 0 ||
      promotionAttributionsCount > 0
    ) {
      throw new ConflictError(
        'Cannot delete an event with existing promotional links or traffic analytics history. Please unpublish or archive the event instead to preserve promotional links and historical analytics.',
        'EVENT_HAS_PROMOTIONAL_HISTORY'
      );
    }

    const candidateAssets: Array<string | null | undefined> = await prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM "Event"
          WHERE id = ${id}
          FOR UPDATE
        `;
        if (!lockedRows[0]) {
          throw new NotFoundError('Event not found');
        }
      }

      const freshEvent = await tx.event.findUnique({
        where: { id },
        include: {
          tickets: { select: { id: true }, take: 1 },
          orders: { select: { id: true }, take: 1 },
          galleryImages: { select: { publicId: true } },
          features: { select: { imagePublicId: true } },
        },
      });

      if (!freshEvent) {
        throw new NotFoundError('Event not found');
      }

      if ((freshEvent.tickets?.length ?? 0) > 0 || (freshEvent.orders?.length ?? 0) > 0) {
        throw new BadRequestError(
          'Cannot delete an event with existing orders or tickets. You can unpublish or archive it instead to preserve attendee records.'
        );
      }

      const assets = [
        freshEvent.coverImagePublicId,
        ...(freshEvent.galleryImages || []).map((g: any) => g.publicId),
        ...(freshEvent.features || []).map((f: any) => f.imagePublicId),
      ];

      await acquireCloudinaryAssetLocksInTx(tx, assets);
      await tx.event.delete({ where: { id } });
      return assets;
    });

    // Safely delete Cloudinary assets only after DB deletion committed, ownership verified,
    // and zero remaining references confirmed across Event, EventGalleryImage, and EventFeature.
    if (candidateAssets.some(Boolean)) {
      await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: candidateAssets,
        authorizedOwnerIds: isOwner ? [organizerId] : [event.organizerId, organizerId],
      }).catch((err) =>
        console.error(`Failed to cleanup Cloudinary assets after event deletion (${id}):`, err)
      );
    }

    res.json({
      success: true,
      data: { message: 'Event successfully deleted.' },
    });
  } catch (error) {
    next(error);
  }
}

export async function getOrganizerPayoutDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const payoutDetails = await prisma.organizerPayoutDetails.findUnique({
      where: { userId: organizerId },
    });

    res.json({
      success: true,
      data: {
        payoutDetails: sanitizePayoutDetails(payoutDetails),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function updateOrganizerPayoutDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const organizerId = req.user!.userId;
    const input = payoutDetailsInputSchema.parse(req.body);

    const saved = await saveOrganizerPayoutDetails(prisma, organizerId, input);

    res.json({
      success: true,
      data: {
        payoutDetails: sanitizePayoutDetails(saved),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function checkInTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  const lockId = randomUUID();
  let idemRedisKey: string | null = null;
  let redisClient: ReturnType<typeof getRedisClient> | null = null;

  try {
    const rawToken = req.body.token;
    const eventIdOrSlug = req.body.eventId;

    // Header & body key extraction and strict conflict validation
    const h1 = req.headers['idempotency-key'];
    const h2 = req.headers['x-idempotency-key'];
    const b1 = req.body?.idempotencyKey;

    // Reject empty string or whitespace-only keys
    if (typeof h1 === 'string' && h1.trim().length === 0) {
      throw new BadRequestError('Idempotency key cannot be empty or whitespace.', 'INVALID_IDEMPOTENCY_KEY');
    }
    if (typeof h2 === 'string' && h2.trim().length === 0) {
      throw new BadRequestError('Idempotency key cannot be empty or whitespace.', 'INVALID_IDEMPOTENCY_KEY');
    }
    if (typeof b1 === 'string' && b1.trim().length === 0) {
      throw new BadRequestError('Idempotency key cannot be empty or whitespace.', 'INVALID_IDEMPOTENCY_KEY');
    }

    const rawKeys = [
      typeof h1 === 'string' && h1.trim() ? h1.trim() : null,
      typeof h2 === 'string' && h2.trim() ? h2.trim() : null,
      typeof b1 === 'string' && b1.trim() ? b1.trim() : null,
    ].filter((k): k is string => k !== null);

    const uniqueKeys = Array.from(new Set(rawKeys));
    if (uniqueKeys.length > 1) {
      throw new BadRequestError(
        'Conflicting idempotency keys provided in request headers and body.',
        'IDEMPOTENCY_KEY_CONFLICT'
      );
    }

    const idempotencyKey = uniqueKeys[0] || undefined;
    if (idempotencyKey) {
      if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
        throw new BadRequestError(
          'Idempotency key must be between 8 and 128 characters.',
          'INVALID_IDEMPOTENCY_KEY'
        );
      }
      const IDEMPOTENCY_KEY_REGEX = /^[a-zA-Z0-9_\-.:]{8,128}$/;
      if (!IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
        throw new BadRequestError(
          'Idempotency key contains invalid characters. Only alphanumeric, underscore, hyphen, colon, and period are permitted.',
          'INVALID_IDEMPOTENCY_KEY'
        );
      }
    }

    if (!rawToken || typeof rawToken !== 'string') {
      throw new BadRequestError('Ticket token is required');
    }

    const token = rawToken.trim();
    const scannerUserId = req.user!.userId;
    const isAdmin = req.user!.role === 'ADMIN';
    const isOrganizerRole = req.user!.role === 'ORGANIZER' || isAdmin;

    if (!isOrganizerRole) {
      let hasStaffAccess = false;
      let hasOwnedPublishedEventAccess = false;
      const isSpecificGate = Boolean(
        eventIdOrSlug && eventIdOrSlug !== 'all' && eventIdOrSlug !== 'all_events'
      );

      try {
        if (isSpecificGate) {
          const staffRecord = await prisma.eventStaff.findFirst({
            where: {
              userId: scannerUserId,
              status: 'ACTIVE',
              event: {
                OR: [{ id: eventIdOrSlug }, { slug: eventIdOrSlug }],
              },
            },
            select: { id: true },
          });
          hasStaffAccess = !!staffRecord;
        } else {
          const anyStaffRecord = await prisma.eventStaff.findFirst({
            where: {
              userId: scannerUserId,
              status: 'ACTIVE',
            },
            select: { id: true },
          });
          hasStaffAccess = !!anyStaffRecord;
        }
      } catch (err: any) {
        if (err?.code !== 'P2021') throw err;
      }

      // S4R-03: Align checkInTicket with getScannerGates — an event owner can always check in
      // tickets for their own PUBLISHED event based on organizerId === authenticatedUserId,
      // independently of a potentially stale global user.role (e.g. ATTENDEE).
      // Hosts and Event Admins receive zero implicit scanner authorization.
      if (!hasStaffAccess) {
        const ownedEvent = await prisma.event.findFirst({
          where: isSpecificGate
            ? {
                organizerId: scannerUserId,
                status: EventStatus.PUBLISHED,
                OR: [{ id: eventIdOrSlug }, { slug: eventIdOrSlug }],
              }
            : {
                organizerId: scannerUserId,
                status: EventStatus.PUBLISHED,
              },
          select: { id: true },
        });
        hasOwnedPublishedEventAccess = !!ownedEvent;
      }

      if (!hasStaffAccess && !hasOwnedPublishedEventAccess) {
        throw new ForbiddenError('You do not have permission to check in attendees for this event');
      }
    }

    const assertIdempotencyReplayAuthorized = async (record: any): Promise<void> => {
      if (isAdmin) {
        return;
      }

      // Post-deployment organizer-owned check-in replays explicitly carry authorizedVia === 'OWNER'.
      // Never trust missing legacy metadata as proof of authorization (S2R-04).
      if (isOrganizerRole && record?.authorizedVia === 'OWNER') {
        return;
      }

      let targetEventId: string | null =
        typeof record?.resolvedEventId === 'string' && record.resolvedEventId.trim()
          ? record.resolvedEventId.trim()
          : null;

      if (!targetEventId && typeof record?.ticketId === 'string' && record.ticketId.trim()) {
        const ticketRow = await prisma.ticket.findUnique({
          where: { id: record.ticketId.trim() },
          select: { eventId: true },
        });
        targetEventId = ticketRow?.eventId ?? null;
      }

      if (!targetEventId && typeof record?.eventId === 'string' && record.eventId.trim()) {
        const ev = await prisma.event.findFirst({
          where: { OR: [{ id: record.eventId.trim() }, { slug: record.eventId.trim() }] },
          select: { id: true },
        });
        targetEventId = ev?.id ?? null;
      }

      if (!targetEventId) {
        throw new ForbiddenError('You do not have permission to check in attendees for this event');
      }

      // S4R-03: Allow replay for event owners (regardless of stale global user.role) when the
      // record was OWNER-authorized or legacy (no authorizedVia) AND current DB ownership of the
      // PUBLISHED event is verified. Never allow a STAFF-authorized record to bypass EventStaff
      // revocation (F-07).
      if (record?.authorizedVia === 'OWNER' || !record?.authorizedVia) {
        const ownedEvent = await prisma.event.findFirst({
          where: {
            id: targetEventId,
            organizerId: scannerUserId,
            status: EventStatus.PUBLISHED,
          },
          select: { id: true },
        });
        if (ownedEvent) {
          return;
        }
      }

      const staffMember = await prisma.eventStaff.findUnique({
        where: {
          eventId_userId: {
            eventId: targetEventId,
            userId: scannerUserId,
          },
        },
        select: { status: true },
      });

      if (!staffMember || staffMember.status !== 'ACTIVE') {
        throw new ForbiddenError('You do not have permission to check in attendees for this event');
      }
    };

    // Safe check-in retry idempotency via Redis
    if (idempotencyKey) {
      redisClient = getRedisClient();
      idemRedisKey = `checkin_idem:${scannerUserId}:${idempotencyKey}`;

      const verifyCachedReplayEligibility = async (cachedRecord: any): Promise<boolean> => {
        const isCachedSuccess =
          cachedRecord?.responseStatus === 200 && cachedRecord?.responseBody?.data?.result === 'SUCCESS';
        const cachedTicketId = cachedRecord?.ticketId || cachedRecord?.responseBody?.data?.ticket?.id;
        if (!isCachedSuccess || !cachedTicketId) {
          res.status(cachedRecord.responseStatus).json(cachedRecord.responseBody);
          return true;
        }

        const freshTicket = await prisma.ticket.findUnique({
          where: { id: cachedTicketId },
          select: {
            id: true,
            eventId: true,
            ticketToken: true,
            status: true,
            event: { select: { status: true } },
            order: { select: { status: true } },
          },
        });

        if (!freshTicket) {
          await redisClient?.del(idemRedisKey!).catch(() => {});
          return false;
        }

        const maskTok =
          freshTicket.ticketToken.length > 10
            ? `${freshTicket.ticketToken.slice(0, 7)}...${freshTicket.ticketToken.slice(-4)}`
            : '***';

        if (freshTicket.event?.status === 'CANCELLED') {
          await redisClient?.del(idemRedisKey!).catch(() => {});
          console.warn(
            `[CheckIn] Blocked stale Redis replay for CANCELLED event: token=${maskTok}`
          );
          await prisma.checkInLog.create({
            data: {
              ticketId: freshTicket.id,
              eventId: freshTicket.eventId,
              scannedToken: freshTicket.ticketToken,
              scannedByUserId: scannerUserId,
              result: 'EVENT_CANCELLED',
              notes: 'Stale idempotency replay rejected: event has been cancelled.',
            },
          });
          res.status(400).json({
            success: false,
            error: {
              message: 'This event has been cancelled. Tickets are no longer valid for entry.',
              statusCode: 400,
              code: 'EVENT_CANCELLED',
            },
            data: {
              result: 'EVENT_CANCELLED',
              message: 'This event has been cancelled. Tickets are no longer valid for entry.',
            },
          });
          return true;
        }

        if (freshTicket.status === 'REFUND_PENDING') {
          await redisClient?.del(idemRedisKey!).catch(() => {});
          console.warn(
            `[CheckIn] Blocked stale Redis replay for REFUND_PENDING ticket: token=${maskTok}`
          );
          await prisma.checkInLog.create({
            data: {
              ticketId: freshTicket.id,
              eventId: freshTicket.eventId,
              scannedToken: freshTicket.ticketToken,
              scannedByUserId: scannerUserId,
              result: 'REFUND_PENDING_TICKET',
              notes: 'Stale idempotency replay rejected: ticket has a pending refund.',
            },
          });
          res.status(400).json({
            success: false,
            error: {
              message: 'This ticket has a refund pending and is not valid for entry.',
              statusCode: 400,
              code: 'REFUND_PENDING_TICKET',
            },
            data: {
              result: 'REFUND_PENDING_TICKET',
              message: 'This ticket has a refund pending and is not valid for entry.',
            },
          });
          return true;
        }

        if (freshTicket.status === 'REFUNDED') {
          await redisClient?.del(idemRedisKey!).catch(() => {});
          console.warn(
            `[CheckIn] Blocked stale Redis replay for REFUNDED ticket: token=${maskTok}`
          );
          await prisma.checkInLog.create({
            data: {
              ticketId: freshTicket.id,
              eventId: freshTicket.eventId,
              scannedToken: freshTicket.ticketToken,
              scannedByUserId: scannerUserId,
              result: 'REFUNDED_TICKET',
              notes: 'Stale idempotency replay rejected: ticket has been refunded.',
            },
          });
          res.status(400).json({
            success: false,
            error: {
              message: 'This ticket has been refunded and is not valid for entry.',
              statusCode: 400,
              code: 'REFUNDED_TICKET',
            },
            data: {
              result: 'REFUNDED_TICKET',
              message: 'This ticket has been refunded and is not valid for entry.',
            },
          });
          return true;
        }

        if (
          freshTicket.status === 'CANCELLED' ||
          freshTicket.order.status === 'CANCELLED' ||
          freshTicket.order.status === 'REFUNDED'
        ) {
          await redisClient?.del(idemRedisKey!).catch(() => {});
          console.warn(
            `[CheckIn] Blocked stale Redis replay for CANCELLED ticket/order: token=${maskTok}`
          );
          await prisma.checkInLog.create({
            data: {
              ticketId: freshTicket.id,
              eventId: freshTicket.eventId,
              scannedToken: freshTicket.ticketToken,
              scannedByUserId: scannerUserId,
              result: 'CANCELLED_TICKET',
              notes: 'Stale idempotency replay rejected: ticket or parent order was cancelled/refunded.',
            },
          });
          res.status(400).json({
            success: false,
            error: {
              message: 'This ticket has been cancelled or refunded and is not valid for entry.',
              statusCode: 400,
              code: 'CANCELLED_TICKET',
            },
            data: {
              result: 'CANCELLED_TICKET',
              message: 'This ticket has been cancelled or refunded and is not valid for entry.',
            },
          });
          return true;
        }

        if (freshTicket.status !== 'CHECKED_IN' || freshTicket.order.status !== 'COMPLETED') {
          await redisClient?.del(idemRedisKey!).catch(() => {});
          return false;
        }

        res.status(cachedRecord.responseStatus).json(cachedRecord.responseBody);
        return true;
      };

      const existingRaw = await redisClient.get(idemRedisKey);
      if (existingRaw) {
        const record = JSON.parse(existingRaw);

        // Strict event match: both must be identical normalized strings
        const currentEventNormalized = (eventIdOrSlug || '').trim();
        const recordedEventNormalized = (record.eventId || '').trim();
        if (currentEventNormalized !== recordedEventNormalized) {
          throw new BadRequestError(
            'Idempotency key was previously used with a different ticket or event.',
            'IDEMPOTENCY_KEY_MISMATCH'
          );
        }

        // Token match: case-insensitive and prefix-insensitive
        const normCurrent = token.toLowerCase();
        const normRecorded = (record.token || '').toLowerCase();
        const normCurrentPrefixed = normCurrent.startsWith('tkt_sec_') ? normCurrent : `tkt_sec_${normCurrent}`;
        const normRecordedPrefixed = normRecorded.startsWith('tkt_sec_') ? normRecorded : `tkt_sec_${normRecorded}`;

        if (normCurrentPrefixed !== normRecordedPrefixed) {
          throw new BadRequestError(
            'Idempotency key was previously used with a different ticket or event.',
            'IDEMPOTENCY_KEY_MISMATCH'
          );
        }

        if (record.status === 'COMPLETED') {
          await assertIdempotencyReplayAuthorized(record);
          const handled = await verifyCachedReplayEligibility(record);
          if (handled) {
            return;
          }
        }

        if (record.status === 'PENDING') {
          let waitCount = 0;
          while (waitCount < 60) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            const pollRaw = await redisClient.get(idemRedisKey);
            if (pollRaw) {
              const pollRecord = JSON.parse(pollRaw);
              if (pollRecord.status === 'COMPLETED') {
                await assertIdempotencyReplayAuthorized(pollRecord);
                const handled = await verifyCachedReplayEligibility(pollRecord);
                if (handled) {
                  return;
                }
                break;
              }
            } else {
              break;
            }
            waitCount++;
          }
          if (waitCount >= 60) {
            throw new ConflictError(
              'A check-in operation with this idempotency key is currently processing. Please retry in a moment.',
              'IDEMPOTENCY_CONCURRENT_REQUEST'
            );
          }
        }
      }

      const acquiredLock = await redisClient.setNxPx(
        idemRedisKey,
        JSON.stringify({
          lockId,
          scannerUserId,
          token,
          eventId: (eventIdOrSlug || '').trim(),
          status: 'PENDING',
          createdAt: Date.now(),
        }),
        25_000
      );

      if (!acquiredLock) {
        let waitCount = 0;
        while (waitCount < 60) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          const pollRaw = await redisClient.get(idemRedisKey);
          if (pollRaw) {
            const pollRecord = JSON.parse(pollRaw);
            if (pollRecord.status === 'COMPLETED') {
              await assertIdempotencyReplayAuthorized(pollRecord);
              const handled = await verifyCachedReplayEligibility(pollRecord);
              if (handled) {
                return;
              }
              break;
            }
          }
          waitCount++;
        }
        throw new ConflictError(
          'A check-in operation with this idempotency key is currently processing. Please retry in a moment.',
          'IDEMPOTENCY_CONCURRENT_REQUEST'
        );
      }
    }

    const ticketInclude = {
      event: {
        select: {
          id: true,
          slug: true,
          title: true,
          status: true,
          organizerId: true,
          timezone: true,
          startAt: true,
          endAt: true,
        },
      },
      ticketTier: {
        select: {
          name: true,
          validityStartAt: true,
          validityEndAt: true,
        },
      },
      order: {
        select: {
          orderNumber: true,
          status: true,
          customerName: true,
          customerEmail: true,
        },
      },
      checkedInByUser: {
        select: {
          name: true,
          email: true,
        },
      },
    };

    // 1. Find ticket by ticketToken (fast index match)
    let ticket = await prisma.ticket.findUnique({
      where: { ticketToken: token },
      include: ticketInclude,
    });

    // 1b. Fallback: if user manually entered token without "tkt_sec_" prefix
    if (!ticket && !token.startsWith('tkt_')) {
      ticket = await prisma.ticket.findUnique({
        where: { ticketToken: `tkt_sec_${token}` },
        include: ticketInclude,
      });
    }

    // 1c. Fallback: case-insensitive match for manual entry casing mistakes
    if (!ticket) {
      ticket = await prisma.ticket.findFirst({
        where: {
          OR: [
            { ticketToken: { equals: token, mode: 'insensitive' } },
            { ticketToken: { equals: `tkt_sec_${token}`, mode: 'insensitive' } },
          ],
        },
        include: ticketInclude,
      });
    }

    // Masked token for non-sensitive audit logging
    const actualToken = ticket?.ticketToken || token;
    const maskedToken = actualToken.length > 10
      ? `${actualToken.slice(0, 7)}...${actualToken.slice(-4)}`
      : '***';

    if (!ticket) {
      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }
      console.warn(`[CheckIn] Rejected INVALID_TOKEN: token=${maskedToken}, user=${scannerUserId}`);

      // Fix foreign-event audit-log pollution:
      // Only write to CheckInLog if the authenticated scanner actually owns this event, is active staff, or is platform admin.
      // Never allow an unauthorized user or ordinary attendee to write check-in records against another organizer's event.
      let authorizedEvent: { id: string } | null = null;
      if (eventIdOrSlug && eventIdOrSlug !== 'all' && eventIdOrSlug !== 'all_events') {
        if (isAdmin) {
          authorizedEvent = await prisma.event.findFirst({
            where: {
              AND: [{ OR: [{ id: eventIdOrSlug }, { slug: eventIdOrSlug }] }],
            },
            select: { id: true },
          });
        } else {
          authorizedEvent = await prisma.event.findFirst({
            where: {
              AND: [
                { OR: [{ id: eventIdOrSlug }, { slug: eventIdOrSlug }] },
                { organizerId: scannerUserId },
              ],
            },
            select: { id: true },
          });

          if (!authorizedEvent) {
            try {
              const staffAssignment = await prisma.eventStaff.findFirst({
                where: {
                  userId: scannerUserId,
                  status: EventStaffStatus.ACTIVE,
                  event: {
                    OR: [{ id: eventIdOrSlug }, { slug: eventIdOrSlug }],
                  },
                },
                select: { eventId: true },
              });
              if (staffAssignment) {
                authorizedEvent = { id: staffAssignment.eventId };
              }
            } catch (err: any) {
              if (err?.code !== 'P2021') throw err;
            }
          }
        }
      }

      if (authorizedEvent) {
        await prisma.checkInLog.create({
          data: {
            eventId: authorizedEvent.id,
            scannedToken: token,
            scannedByUserId: scannerUserId,
            result: 'INVALID_TOKEN',
            notes: 'Scanned credential does not exist in system',
          },
        });
      }

      res.status(404).json({
        success: false,
        error: {
          message: 'Invalid ticket token. No ticket found with this credential.',
          statusCode: 404,
          code: 'INVALID_TOKEN',
        },
        data: {
          result: 'INVALID_TOKEN',
          message: 'Invalid ticket token. No ticket found with this credential.',
        },
      });
      return;
    }

    // 3. Authorization check: organizer must own the event, or user is admin, or active staff
    const isOwner = ticket.event.organizerId === scannerUserId;
    let isStaff = false;

    if (!isAdmin && !isOwner) {
      let staffMember: { status: string } | null = null;
      try {
        staffMember = await prisma.eventStaff.findUnique({
          where: {
            eventId_userId: {
              eventId: ticket.eventId,
              userId: scannerUserId,
            },
          },
          select: { status: true },
        });
      } catch (err: any) {
        if (err?.code !== 'P2021') throw err;
      }

      if (!staffMember || staffMember.status !== 'ACTIVE') {
        if (idemRedisKey && redisClient) {
          await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
        }
        console.warn(`[CheckIn] Rejected FORBIDDEN: user=${scannerUserId} does not own or have staff access to event ${ticket.event.id}`);
        throw new ForbiddenError('You do not have permission to check in attendees for this event');
      }
      isStaff = true;
    }

    // 4. Check if ticket is for the scanned event (if gate specified and not "all")
    if (eventIdOrSlug && eventIdOrSlug !== 'all' && eventIdOrSlug !== 'all_events') {
      const isTargetEvent =
        ticket.eventId === eventIdOrSlug || ticket.event.slug === eventIdOrSlug;

      if (!isTargetEvent) {
        if (idemRedisKey && redisClient) {
          await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
        }
        console.warn(
          `[CheckIn] Rejected WRONG_EVENT: token=${maskedToken}, ticketEvent="${ticket.event.title}" (${ticket.event.slug}), gate="${eventIdOrSlug}"`
        );
        await prisma.checkInLog.create({
          data: {
            ticketId: ticket.id,
            eventId: ticket.eventId,
            scannedToken: ticket.ticketToken,
            scannedByUserId: scannerUserId,
            result: 'WRONG_EVENT',
            notes: `Ticket belongs to event '${ticket.event.title}', not the selected gate.`,
          },
        });

        res.status(400).json({
          success: false,
          error: {
            message: `Ticket belongs to "${ticket.event.title}", not this event gate.`,
            statusCode: 400,
            code: 'WRONG_EVENT',
            details: {
              eventTitle: ticket.event.title,
              eventId: ticket.eventId,
              eventSlug: ticket.event.slug,
            },
          },
          data: {
            result: 'WRONG_EVENT',
            message: `Ticket belongs to "${ticket.event.title}", not this event gate.`,
            ticket: {
              id: ticket.id,
              attendeeName: ticket.attendeeName,
              tierName: ticket.ticketTier.name,
              eventTitle: ticket.event.title,
              eventId: ticket.eventId,
              eventSlug: ticket.event.slug,
            },
          },
        });
        return;
      }
    }

    if (ticket.event.status === 'CANCELLED') {
      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }
      console.warn(
        `[CheckIn] Rejected EVENT_CANCELLED: token=${maskedToken}, event=${ticket.event.id}`
      );
      await prisma.checkInLog.create({
        data: {
          ticketId: ticket.id,
          eventId: ticket.eventId,
          scannedToken: ticket.ticketToken,
          scannedByUserId: scannerUserId,
          result: 'EVENT_CANCELLED',
          notes: 'Event has been cancelled and admission is closed.',
        },
      });

      res.status(400).json({
        success: false,
        error: {
          message: 'This event has been cancelled. Tickets are no longer valid for entry.',
          statusCode: 400,
          code: 'EVENT_CANCELLED',
        },
        data: {
          result: 'EVENT_CANCELLED',
          message: 'This event has been cancelled. Tickets are no longer valid for entry.',
        },
      });
      return;
    }

    if (ticket.status === 'REFUND_PENDING') {
      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }
      console.warn(
        `[CheckIn] Rejected REFUND_PENDING_TICKET: token=${maskedToken}, ticketStatus=${ticket.status}, orderStatus=${ticket.order.status}`
      );
      await prisma.checkInLog.create({
        data: {
          ticketId: ticket.id,
          eventId: ticket.eventId,
          scannedToken: ticket.ticketToken,
          scannedByUserId: scannerUserId,
          result: 'REFUND_PENDING_TICKET',
          notes: 'Ticket has a pending refund and is not valid for entry.',
        },
      });

      res.status(400).json({
        success: false,
        error: {
          message: 'This ticket has a refund pending and is not valid for entry.',
          statusCode: 400,
          code: 'REFUND_PENDING_TICKET',
        },
        data: {
          result: 'REFUND_PENDING_TICKET',
          message: 'This ticket has a refund pending and is not valid for entry.',
        },
      });
      return;
    }

    if (ticket.status === 'REFUNDED') {
      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }
      console.warn(
        `[CheckIn] Rejected REFUNDED_TICKET: token=${maskedToken}, ticketStatus=${ticket.status}, orderStatus=${ticket.order.status}`
      );
      await prisma.checkInLog.create({
        data: {
          ticketId: ticket.id,
          eventId: ticket.eventId,
          scannedToken: ticket.ticketToken,
          scannedByUserId: scannerUserId,
          result: 'REFUNDED_TICKET',
          notes: 'Ticket has been refunded and is not valid for entry.',
        },
      });

      res.status(400).json({
        success: false,
        error: {
          message: 'This ticket has been refunded and is not valid for entry.',
          statusCode: 400,
          code: 'REFUNDED_TICKET',
        },
        data: {
          result: 'REFUNDED_TICKET',
          message: 'This ticket has been refunded and is not valid for entry.',
        },
      });
      return;
    }

    if (ticket.status === 'CANCELLED' || ticket.order.status === 'CANCELLED' || ticket.order.status === 'REFUNDED') {
      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }
      console.warn(`[CheckIn] Rejected CANCELLED_TICKET: token=${maskedToken}, ticketStatus=${ticket.status}, orderStatus=${ticket.order.status}`);
      await prisma.checkInLog.create({
        data: {
          ticketId: ticket.id,
          eventId: ticket.eventId,
          scannedToken: ticket.ticketToken,
          scannedByUserId: scannerUserId,
          result: 'CANCELLED_TICKET',
          notes: 'Ticket or parent order was cancelled/refunded.',
        },
      });

      res.status(400).json({
        success: false,
        error: {
          message: 'This ticket has been cancelled or refunded and is not valid for entry.',
          statusCode: 400,
          code: 'CANCELLED_TICKET',
        },
        data: {
          result: 'CANCELLED_TICKET',
          message: 'This ticket has been cancelled or refunded and is not valid for entry.',
        },
      });
      return;
    }

    if (ticket.status === 'CHECKED_IN') {
      // Recovery of committed check-in if this exact scanner committed with this exact idempotencyKey:
      if (idempotencyKey && ticket.checkedInByUserId === scannerUserId) {
        const matchingSuccessLog = await prisma.checkInLog.findFirst({
          where: {
            ticketId: ticket.id,
            scannedByUserId: scannerUserId,
            result: 'SUCCESS',
            notes: `idem:${idempotencyKey}`,
          },
          orderBy: { createdAt: 'desc' },
        });

        if (matchingSuccessLog) {
          const totalCheckedIn = await prisma.ticket.count({
            where: {
              eventId: ticket.eventId,
              status: 'CHECKED_IN',
            },
          });

          const recoveredPayload = {
            success: true,
            data: {
              result: 'SUCCESS' as const,
              message: 'Valid admission pass verified.',
              ticket: {
                id: ticket.id,
                attendeeName: ticket.attendeeName,
                attendeeEmail: ticket.attendeeEmail,
                tierName: ticket.ticketTier.name,
                orderNumber: ticket.order.orderNumber,
                checkedInAt: ticket.checkedInAt || matchingSuccessLog.createdAt,
                eventTitle: ticket.event.title,
                validityStartAt: ticket.ticketTier.validityStartAt,
                validityEndAt: ticket.ticketTier.validityEndAt,
              },
              totalCheckedIn,
            },
          };

          if (idemRedisKey && redisClient) {
            await redisClient.completeIdempotencyLock(
              idemRedisKey,
              lockId,
              JSON.stringify({
                scannerUserId,
                token,
                eventId: (eventIdOrSlug || '').trim(),
                resolvedEventId: ticket.eventId,
                authorizedVia: isStaff ? 'STAFF' : isOwner ? 'OWNER' : 'ADMIN',
                ticketId: ticket.id,
                status: 'COMPLETED',
                responseStatus: 200,
                responseBody: recoveredPayload,
                createdAt: Date.now(),
              }),
              86_400_000
            );
          }

          res.json(recoveredPayload);
          return;
        }
      }

      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }
      console.warn(`[CheckIn] Rejected ALREADY_CHECKED_IN: token=${maskedToken}, checkedInAt=${ticket.checkedInAt}`);
      await prisma.checkInLog.create({
        data: {
          ticketId: ticket.id,
          eventId: ticket.eventId,
          scannedToken: ticket.ticketToken,
          scannedByUserId: scannerUserId,
          result: 'ALREADY_CHECKED_IN',
          notes: `Attempted re-entry. Originally checked in at ${ticket.checkedInAt?.toISOString()}`,
        },
      });

      res.status(409).json({
        success: false,
        error: {
          message: 'This ticket has already been used and cannot be re-admitted.',
          statusCode: 409,
          code: 'ALREADY_CHECKED_IN',
        },
        data: {
          result: 'ALREADY_CHECKED_IN',
          message: 'This ticket has already been used and cannot be re-admitted.',
          ticket: {
            id: ticket.id,
            attendeeName: ticket.attendeeName,
            tierName: ticket.ticketTier.name,
            orderNumber: ticket.order.orderNumber,
            checkedInAt: ticket.checkedInAt,
            checkedBy: ticket.checkedInByUser?.name || 'Gate Staff',
          },
        },
      });
      return;
    }

    if (ticket.order.status !== 'COMPLETED') {
      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }
      console.warn(`[CheckIn] Rejected UNPAID_ORDER: token=${maskedToken}, orderStatus=${ticket.order.status}`);
      res.status(400).json({
        success: false,
        error: {
          message: 'Order is not completed or paid. Admission denied.',
          statusCode: 400,
          code: 'UNPAID_ORDER',
        },
        data: {
          result: 'UNPAID_ORDER',
          message: 'Order is not completed or paid. Admission denied.',
        },
      });
      return;
    }

    const now = new Date();
    const validityStart = ticket.ticketTier.validityStartAt;
    const validityEnd = ticket.ticketTier.validityEndAt;
    const validityCheck = validateTicketValidityWindow({
      validityStartAt: validityStart,
      validityEndAt: validityEnd,
      eventTimezone: ticket.event.timezone,
      now,
    });

    if (!validityCheck.valid) {
      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }
      console.warn(
        `[CheckIn] Rejected ${validityCheck.code}: token=${maskedToken}, now=${now.toISOString()}`
      );
      await prisma.checkInLog.create({
        data: {
          ticketId: ticket.id,
          eventId: ticket.eventId,
          scannedToken: ticket.ticketToken,
          scannedByUserId: scannerUserId,
          result: validityCheck.code,
          notes: validityCheck.logNotes,
        },
      });

      res.status(400).json({
        success: false,
        error: {
          message: validityCheck.message,
          statusCode: 400,
          code: validityCheck.code,
        },
        data: {
          result: validityCheck.code,
          message: validityCheck.message,
          ticket: {
            id: ticket.id,
            attendeeName: ticket.attendeeName,
            tierName: ticket.ticketTier.name,
            validityStartAt: validityStart,
            validityEndAt: validityEnd,
          },
        },
      });
      return;
    }

    // 8. Serialized atomic check-in via shared scanner check-in service
    let checkInTime = new Date();
    const txOutcome = await executeAtomicTicketCheckIn({
      ticketId: ticket.id,
      orderId: ticket.orderId,
      eventId: ticket.eventId,
      ticketToken: ticket.ticketToken,
      scannerUserId,
      enforceActiveStaff: isStaff,
      idempotencyKey,
      fallbackEventStatus: ticket.event.status,
      fallbackOrderStatus: ticket.order.status,
      fallbackTicketStatus: ticket.status,
      fallbackCheckedInAt: ticket.checkedInAt,
    });

    if (txOutcome.kind !== 'SUCCESS' && txOutcome.kind !== 'RECOVERED_IDEMPOTENCY_SUCCESS') {
      if (idemRedisKey && redisClient) {
        await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
      }

      if (txOutcome.kind === 'EVENT_CANCELLED') {
        res.status(400).json({
          success: false,
          error: {
            message: 'This event has been cancelled. Tickets are no longer valid for entry.',
            statusCode: 400,
            code: 'EVENT_CANCELLED',
          },
          data: {
            result: 'EVENT_CANCELLED',
            message: 'This event has been cancelled. Tickets are no longer valid for entry.',
          },
        });
        return;
      }

      if (txOutcome.kind === 'REFUND_PENDING_TICKET') {
        res.status(400).json({
          success: false,
          error: {
            message: 'This ticket has a refund pending and is not valid for entry.',
            statusCode: 400,
            code: 'REFUND_PENDING_TICKET',
          },
          data: {
            result: 'REFUND_PENDING_TICKET',
            message: 'This ticket has a refund pending and is not valid for entry.',
          },
        });
        return;
      }

      if (txOutcome.kind === 'REFUNDED_TICKET') {
        res.status(400).json({
          success: false,
          error: {
            message: 'This ticket has been refunded and is not valid for entry.',
            statusCode: 400,
            code: 'REFUNDED_TICKET',
          },
          data: {
            result: 'REFUNDED_TICKET',
            message: 'This ticket has been refunded and is not valid for entry.',
          },
        });
        return;
      }

      if (txOutcome.kind === 'CANCELLED_TICKET') {
        res.status(400).json({
          success: false,
          error: {
            message: 'This ticket has been cancelled or refunded and is not valid for entry.',
            statusCode: 400,
            code: 'CANCELLED_TICKET',
          },
          data: {
            result: 'CANCELLED_TICKET',
            message: 'This ticket has been cancelled or refunded and is not valid for entry.',
          },
        });
        return;
      }

      if (txOutcome.kind === 'UNPAID_ORDER') {
        res.status(400).json({
          success: false,
          error: {
            message: 'Order is not completed or paid. Admission denied.',
            statusCode: 400,
            code: 'UNPAID_ORDER',
          },
          data: {
            result: 'UNPAID_ORDER',
            message: 'Order is not completed or paid. Admission denied.',
          },
        });
        return;
      }

      console.warn(`[CheckIn] Concurrent duplicate check-in prevented: token=${maskedToken}`);
      res.status(409).json({
        success: false,
        error: {
          message: 'This ticket has already been used and cannot be re-admitted.',
          statusCode: 409,
          code: 'ALREADY_CHECKED_IN',
        },
        data: {
          result: 'ALREADY_CHECKED_IN',
          message: 'This ticket has already been used and cannot be re-admitted.',
          ticket: {
            id: ticket.id,
            attendeeName: ticket.attendeeName,
            tierName: ticket.ticketTier.name,
            orderNumber: ticket.order.orderNumber,
            checkedInAt: txOutcome.checkedInAt,
          },
        },
      });
      return;
    }

    checkInTime = txOutcome.checkInTime;

    const totalCheckedIn = await prisma.ticket.count({
      where: {
        eventId: ticket.eventId,
        status: 'CHECKED_IN',
      },
    });

    console.log(`[CheckIn] SUCCESS: token=${maskedToken}, attendee="${ticket.attendeeName}", event="${ticket.event.title}"`);

    const responsePayload = {
      success: true,
      data: {
        result: 'SUCCESS',
        message: 'Valid admission pass verified.',
        ticket: {
          id: ticket.id,
          attendeeName: ticket.attendeeName,
          attendeeEmail: ticket.attendeeEmail,
          tierName: ticket.ticketTier.name,
          orderNumber: ticket.order.orderNumber,
          checkedInAt: checkInTime,
          eventTitle: ticket.event.title,
          validityStartAt: ticket.ticketTier.validityStartAt,
          validityEndAt: ticket.ticketTier.validityEndAt,
        },
        totalCheckedIn,
      },
    };

    if (idemRedisKey && redisClient) {
      await redisClient.completeIdempotencyLock(
        idemRedisKey,
        lockId,
        JSON.stringify({
          scannerUserId,
          token,
          eventId: (eventIdOrSlug || '').trim(),
          resolvedEventId: ticket.eventId,
          authorizedVia: isStaff ? 'STAFF' : isOwner ? 'OWNER' : 'ADMIN',
          ticketId: ticket.id,
          status: 'COMPLETED',
          responseStatus: 200,
          responseBody: responsePayload,
          createdAt: Date.now(),
        }),
        86_400_000
      );
    }

    res.json(responsePayload);
  } catch (error) {
    if (idemRedisKey && redisClient) {
      await redisClient.delLockIfMatches(idemRedisKey, lockId).catch(() => {});
    }
    next(error);
  }
}

export async function getOrganizerEarningsPreview(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const input = earningsPreviewInputSchema.parse(req.body);
    const result = calculateCombinedEarnings(input.tiers);
    res.json({
      success: true,
      data: {
        preview: result,
      },
    });
  } catch (error) {
    next(error);
  }
}

const PAID_COMPLETED_ORDER_CLAUSE: Prisma.OrderWhereInput = {
  status: OrderStatus.COMPLETED,
  isComplimentary: false,
  paymentProvider: { not: PaymentProvider.FREE },
  totalInCents: { gt: 0 },
};

function summarizeAttendanceGroups(
  attendanceGroups: Array<{ status: TicketStatus; _count: { _all: number } }> | unknown
): {
  ticketsSold: number;
  ticketsCheckedIn: number;
  ticketsUnscanned: number;
} {
  let ticketsCheckedIn = 0;
  let ticketsUnscanned = 0;
  if (Array.isArray(attendanceGroups)) {
    for (const row of attendanceGroups) {
      if (row.status === TicketStatus.CHECKED_IN) {
        ticketsCheckedIn += row._count._all;
      } else if (row.status === TicketStatus.ISSUED) {
        ticketsUnscanned += row._count._all;
      }
    }
  }
  return {
    ticketsSold: ticketsCheckedIn + ticketsUnscanned,
    ticketsCheckedIn,
    ticketsUnscanned,
  };
}

export async function getOrganizerOrderAttendance(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to access organizer order attendance');
    }

    const isAdmin = req.user.role === Role.ADMIN;
    const isOrganizerRole = req.user.role === Role.ORGANIZER;
    const organizerId = req.user.userId;
    const { eventId } = organizerOrderAttendanceQuerySchema.parse(req.query);

    let resolvedEventId: string | null = null;
    let ticketWhere: Prisma.TicketWhereInput;

    if (eventId) {
      const event = await prisma.event.findFirst({
        where: {
          OR: [{ id: eventId }, { slug: eventId }],
        },
        select: { id: true, organizerId: true },
      });

      if (!event) {
        throw new NotFoundError('Event not found');
      }

      if (event.organizerId !== organizerId && !isAdmin) {
        try {
          await resolveEventAuthorization(event.id, req.user, 'canViewOrders');
        } catch (err) {
          if (err instanceof ForbiddenError) {
            throw new ForbiddenError(
              `You do not have permission to view attendance for this event. ${err.message}`
            );
          }
          throw err;
        }
      }

      resolvedEventId = event.id;
      ticketWhere = {
        eventId: event.id,
        status: { in: [TicketStatus.ISSUED, TicketStatus.CHECKED_IN] },
        order: {
          ...PAID_COMPLETED_ORDER_CLAUSE,
          eventId: event.id,
        },
      };
    } else if (isAdmin) {
      ticketWhere = {
        status: { in: [TicketStatus.ISSUED, TicketStatus.CHECKED_IN] },
        order: PAID_COMPLETED_ORDER_CLAUSE,
      };
    } else {
      let authorizedAdminEventIds: string[] = [];
      if (prisma.eventTeamMember && typeof prisma.eventTeamMember.findMany === 'function') {
        try {
          const memberships = await prisma.eventTeamMember.findMany({
            where: {
              userId: organizerId,
              role: 'ADMIN',
              status: 'ACTIVE',
            },
            select: {
              eventId: true,
              role: true,
              permissions: true,
            },
          });
          if (Array.isArray(memberships)) {
            authorizedAdminEventIds = memberships
              .filter((m) => hasEventPermission(m, 'canViewOrders'))
              .map((m) => m.eventId);
          }
        } catch {
          authorizedAdminEventIds = [];
        }
      }

      if (authorizedAdminEventIds.length === 0) {
        if (!isOrganizerRole) {
          throw new ForbiddenError(
            `Access denied. Role ${req.user.role} is not permitted for this action.`
          );
        }
        ticketWhere = {
          status: { in: [TicketStatus.ISSUED, TicketStatus.CHECKED_IN] },
          order: {
            ...PAID_COMPLETED_ORDER_CLAUSE,
            event: { organizerId },
          },
        };
      } else if (isOrganizerRole) {
        ticketWhere = {
          status: { in: [TicketStatus.ISSUED, TicketStatus.CHECKED_IN] },
          order: {
            ...PAID_COMPLETED_ORDER_CLAUSE,
            OR: [{ event: { organizerId } }, { eventId: { in: authorizedAdminEventIds } }],
          },
        };
      } else {
        ticketWhere = {
          eventId: { in: authorizedAdminEventIds },
          status: { in: [TicketStatus.ISSUED, TicketStatus.CHECKED_IN] },
          order: {
            ...PAID_COMPLETED_ORDER_CLAUSE,
            eventId: { in: authorizedAdminEventIds },
          },
        };
      }
    }

    const attendanceGroups =
      typeof prisma.ticket?.groupBy === 'function'
        ? await prisma.ticket
            .groupBy({
              by: ['status'],
              where: ticketWhere,
              _count: { _all: true },
            })
            .catch(() => [])
        : [];

    res.json({
      success: true,
      data: {
        eventId: resolvedEventId,
        attendanceSummary: summarizeAttendanceGroups(attendanceGroups),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getOrganizerOrders(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to access organizer orders');
    }

    const isAdmin = req.user.role === Role.ADMIN;
    const isOrganizerRole = req.user.role === Role.ORGANIZER;
    const organizerId = req.user.userId;

    const query = organizerOrdersQuerySchema.parse(req.query);
    const { status: statuses, eventId, category, search, page, limit, sortBy, sortOrder } = query;

    let targetEventId: string | undefined = undefined;
    let isTargetEventOwner = false;
    let isAuthorizedEventAdminForTarget = false;

    if (eventId) {
      const event = await prisma.event.findFirst({
        where: {
          OR: [{ id: eventId }, { slug: eventId }],
        },
        select: { id: true, organizerId: true },
      });

      if (!event) {
        throw new NotFoundError('Event not found');
      }

      if (event.organizerId === organizerId) {
        isTargetEventOwner = true;
      } else if (!isAdmin) {
        try {
          await resolveEventAuthorization(event.id, req.user, 'canViewOrders');
          isAuthorizedEventAdminForTarget = true;
        } catch (err) {
          if (err instanceof ForbiddenError) {
            throw new ForbiddenError(
              `You do not have permission to view orders for this event. ${err.message}`
            );
          }
          throw err;
        }
      }

      targetEventId = event.id;
    }

    const andConditions: Prisma.OrderWhereInput[] = [];
    let authorizedAdminEventIds: string[] = [];

    if (!isAdmin) {
      if (targetEventId) {
        if (isTargetEventOwner) {
          andConditions.push({ event: { organizerId } });
        } else if (!isAuthorizedEventAdminForTarget) {
          throw new ForbiddenError('You do not have permission to view orders for this event');
        }
        andConditions.push({ eventId: targetEventId });
      } else {
        if (prisma.eventTeamMember && typeof prisma.eventTeamMember.findMany === 'function') {
          try {
            const memberships = await prisma.eventTeamMember.findMany({
              where: {
                userId: organizerId,
                role: 'ADMIN',
                status: 'ACTIVE',
              },
              select: {
                eventId: true,
                role: true,
                permissions: true,
              },
            });
            if (Array.isArray(memberships)) {
              authorizedAdminEventIds = memberships
                .filter((m) => hasEventPermission(m, 'canViewOrders'))
                .map((m) => m.eventId);
            }
          } catch {
            authorizedAdminEventIds = [];
          }
        }

        if (authorizedAdminEventIds.length === 0) {
          if (!isOrganizerRole) {
            throw new ForbiddenError(
              `Access denied. Role ${req.user.role} is not permitted for this action.`
            );
          }
          andConditions.push({ event: { organizerId } });
        } else if (isOrganizerRole) {
          andConditions.push({
            OR: [
              { event: { organizerId } },
              { eventId: { in: authorizedAdminEventIds } },
            ],
          });
        } else {
          andConditions.push({ eventId: { in: authorizedAdminEventIds } });
        }
      }
    } else if (targetEventId) {
      andConditions.push({ eventId: targetEventId });
    }

    // Default to genuinely paid completed orders when neither status nor category is specified.
    // Passing status=ALL explicitly requests all statuses without reverting to Paid.
    const effectiveStatuses: readonly OrganizerOrderStatusFilter[] | undefined =
      statuses && statuses.length > 0
        ? statuses
        : !category || category === 'ALL'
          ? ['PAID']
          : undefined;

    const paidCompletedClause: Prisma.OrderWhereInput = PAID_COMPLETED_ORDER_CLAUSE;

    const alreadyRestrictedToPaidCompleted =
      Boolean(effectiveStatuses) &&
      effectiveStatuses!.length === 1 &&
      effectiveStatuses![0] === 'PAID';

    if (effectiveStatuses && effectiveStatuses.length > 0 && !effectiveStatuses.includes('ALL')) {
      const statusOrClauses: Prisma.OrderWhereInput[] = [];
      const standardOrderStatuses: OrderStatus[] = [];

      for (const s of effectiveStatuses) {
        if (s === 'PAID') {
          statusOrClauses.push(paidCompletedClause);
        } else if (s === 'FREE') {
          statusOrClauses.push({
            status: OrderStatus.COMPLETED,
            isComplimentary: false,
            OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
          });
        } else if (s === 'COMPLIMENTARY') {
          statusOrClauses.push({ isComplimentary: true });
        } else if (s !== 'ALL') {
          standardOrderStatuses.push(s);
        }
      }

      if (standardOrderStatuses.length === 1) {
        statusOrClauses.push({ status: standardOrderStatuses[0] });
      } else if (standardOrderStatuses.length > 1) {
        statusOrClauses.push({ status: { in: standardOrderStatuses } });
      }

      if (statusOrClauses.length === 1) {
        andConditions.push(statusOrClauses[0]);
      } else if (statusOrClauses.length > 1) {
        andConditions.push({ OR: statusOrClauses });
      }
    }

    if (category === 'COMPLIMENTARY') {
      andConditions.push({ isComplimentary: true });
    } else if (category === 'FREE') {
      andConditions.push({
        isComplimentary: false,
        OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
      });
    } else if (category === 'PAID' && !alreadyRestrictedToPaidCompleted) {
      andConditions.push({
        isComplimentary: false,
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      });
    }

    if (search) {
      const normalizedOrderSearch = search.startsWith('#')
        ? search.replace(/^#+/, '').trim()
        : '';
      andConditions.push({
        OR: [
          { orderNumber: { contains: search, mode: 'insensitive' } },
          ...(normalizedOrderSearch
            ? [{ orderNumber: { contains: normalizedOrderSearch, mode: 'insensitive' as const } }]
            : []),
          { customerName: { contains: search, mode: 'insensitive' } },
          { customerEmail: { contains: search, mode: 'insensitive' } },
          { customerPhone: { contains: search, mode: 'insensitive' } },
          { event: { title: { contains: search, mode: 'insensitive' } } },
        ],
      });
    }

    const where: Prisma.OrderWhereInput = andConditions.length > 0 ? { AND: andConditions } : {};
    const skip = (page - 1) * limit;

    // Determine whether the active filters can possibly intersect genuinely paid completed orders.
    // Disjoint filters (e.g. FREE, COMPLIMENTARY, PENDING, EXPIRED, CANCELLED, REFUNDED)
    // always produce 0 paid active tickets, avoiding an unnecessary Ticket.groupBy scan.
    const statusAllowsPaidCompleted =
      !effectiveStatuses ||
      effectiveStatuses.length === 0 ||
      effectiveStatuses.includes('ALL') ||
      effectiveStatuses.includes('PAID') ||
      effectiveStatuses.includes(OrderStatus.COMPLETED);
    const categoryAllowsPaidCompleted = category !== 'FREE' && category !== 'COMPLIMENTARY';
    const canHavePaidAttendance = statusAllowsPaidCompleted && categoryAllowsPaidCompleted;

    // Avoid duplicating paid-order predicates when `where` already guarantees them.
    const paidAttendanceOrderWhere: Prisma.OrderWhereInput = alreadyRestrictedToPaidCompleted
      ? where
      : {
          AND: [where, paidCompletedClause],
        };

    // Scope Ticket directly by eventId when filtering a specific event (or delegated Event Admin
    // event set) so PostgreSQL can leverage the existing Ticket(eventId, status) index.
    const directTicketEventScope: Prisma.TicketWhereInput = targetEventId
      ? { eventId: targetEventId }
      : !isAdmin && !isOrganizerRole && authorizedAdminEventIds.length > 0
        ? { eventId: { in: authorizedAdminEventIds } }
        : {};

    const [total, orders, attendanceGroups] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ [sortBy]: sortOrder }, { id: 'desc' }],
        select: {
          id: true,
          orderNumber: true,
          status: true,
          isComplimentary: true,
          issuedByUserId: true,
          complimentaryNote: true,
          customerName: true,
          customerEmail: true,
          customerPhone: true,
          totalInCents: true,
          refundedAmountInCents: true,
          pendingRefundAmountInCents: true,
          currency: true,
          platformFeeInCents: true,
          organizerNetInCents: true,
          paymentProvider: true,
          paymentReference: true,
          createdAt: true,
          updatedAt: true,
          eventId: true,
          event: {
            select: {
              id: true,
              organizerId: true,
              title: true,
              slug: true,
              status: true,
              startAt: true,
              endAt: true,
              venueName: true,
              city: true,
              country: true,
            },
          },
          items: {
            select: {
              id: true,
              ticketTierId: true,
              quantity: true,
              unitPriceInCents: true,
              subtotalInCents: true,
              ticketTier: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
          tickets: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              ticketTierId: true,
              status: true,
              checkedInAt: true,
            },
          },
        },
      }),
      canHavePaidAttendance && typeof prisma.ticket?.groupBy === 'function'
        ? prisma.ticket
            .groupBy({
              by: ['status'],
              where: {
                ...directTicketEventScope,
                status: { in: [TicketStatus.ISSUED, TicketStatus.CHECKED_IN] },
                order: paidAttendanceOrderWhere,
              },
              _count: { _all: true },
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    // Reuse TicketTier names already loaded via order.items to avoid a duplicate TicketTier
    // relation query on tickets; fall back to a single batched lookup only for any missing tier IDs.
    const tierNameById = new Map<string, string>();
    const missingTierIds = new Set<string>();
    for (const order of orders) {
      for (const item of order.items) {
        if (item.ticketTier?.id && item.ticketTier?.name) {
          tierNameById.set(item.ticketTier.id, item.ticketTier.name);
        }
      }
    }
    for (const order of orders) {
      const rawTickets = Array.isArray((order as any).tickets)
        ? ((order as any).tickets as Array<{
            ticketTierId?: string;
            ticketTier?: { name: string } | null;
          }>)
        : [];
      for (const t of rawTickets) {
        if (t.ticketTierId && !tierNameById.has(t.ticketTierId) && !t.ticketTier?.name) {
          missingTierIds.add(t.ticketTierId);
        }
      }
    }
    if (missingTierIds.size > 0 && typeof prisma.ticketTier?.findMany === 'function') {
      try {
        const extraTiers = await prisma.ticketTier.findMany({
          where: { id: { in: Array.from(missingTierIds) } },
          select: { id: true, name: true },
        });
        for (const tier of extraTiers) {
          tierNameById.set(tier.id, tier.name);
        }
      } catch {
        // Fallback safely to default label if tier lookup is unavailable in unit mocks
      }
    }

    const attendanceSummary = summarizeAttendanceGroups(attendanceGroups);

    const formattedOrders = orders.map((order) => {
      const ticketQuantity = order.items.reduce((sum, item) => sum + item.quantity, 0);
      const hasAuthoritativeItems = Array.isArray(order.items) && order.items.length > 0;
      // OrderItem.subtotalInCents stores locked.priceInCents * quantity (pre-fee ticket gross).
      // Orders missing items have no authoritative pre-fee ticket subtotal and must return null rather than guessing.
      const ticketSubtotalInCents = hasAuthoritativeItems
        ? order.items.reduce((sum, item) => sum + item.subtotalInCents, 0)
        : null;
      const isComplimentaryOrder = Boolean((order as { isComplimentary?: boolean }).isComplimentary);
      const isPublicFreeOrder =
        !isComplimentaryOrder &&
        ((order as { paymentProvider?: PaymentProvider }).paymentProvider === PaymentProvider.FREE ||
          order.totalInCents === 0);
      const paymentStatus =
        order.status === OrderStatus.COMPLETED
          ? isComplimentaryOrder
            ? 'COMPLIMENTARY'
            : isPublicFreeOrder
            ? 'FREE'
            : 'PAID'
          : order.status;
      const canManageRefunds =
        isAdmin || (isOrganizerRole && order.event.organizerId === organizerId);

      const rawTickets = Array.isArray((order as any).tickets)
        ? ((order as any).tickets as Array<{
            id: string;
            ticketTierId?: string;
            status: TicketStatus;
            checkedInAt: Date | null;
            ticketTier?: { name: string } | null;
          }>)
        : [];

      const ticketsSummary = {
        total: rawTickets.length,
        issued: 0,
        checkedIn: 0,
        cancelled: 0,
        refundPending: 0,
        refunded: 0,
      };
      for (const t of rawTickets) {
        if (t.status === TicketStatus.ISSUED) ticketsSummary.issued += 1;
        else if (t.status === TicketStatus.CHECKED_IN) ticketsSummary.checkedIn += 1;
        else if (t.status === TicketStatus.CANCELLED) ticketsSummary.cancelled += 1;
        else if (t.status === TicketStatus.REFUND_PENDING) ticketsSummary.refundPending += 1;
        else if (t.status === TicketStatus.REFUNDED) ticketsSummary.refunded += 1;
      }

      const sanitizedTickets = rawTickets.map((t) => ({
        id: t.id,
        ticketCode: t.id.slice(0, 8).toUpperCase(),
        tierName:
          (t.ticketTierId ? tierNameById.get(t.ticketTierId) : undefined) ??
          t.ticketTier?.name ??
          'Ticket Pass',
        status: t.status,
        checkedInAt: t.checkedInAt ? t.checkedInAt.toISOString() : null,
      }));

      // Derive ticketsCount directly from already-fetched tickets (avoiding redundant _count.tickets SQL),
      // while preserving fallback compatibility with unit mocks that supply _count without tickets.
      const ticketsCount =
        Array.isArray((order as any).tickets)
          ? rawTickets.length
          : ((order as any)._count?.tickets ?? 0);

      return {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        paymentStatus,
        isComplimentary: isComplimentaryOrder,
        issuedByUserId: (order as { issuedByUserId?: string | null }).issuedByUserId ?? null,
        complimentaryNote: (order as { complimentaryNote?: string | null }).complimentaryNote ?? null,
        customerName: order.customerName,
        customerEmail: order.customerEmail,
        customerPhone: order.customerPhone,
        totalInCents: order.totalInCents,
        ticketSubtotalInCents,
        refundedAmountInCents: order.refundedAmountInCents,
        pendingRefundAmountInCents: order.pendingRefundAmountInCents,
        canManageRefunds,
        currency: order.currency,
        platformFeeInCents: order.platformFeeInCents,
        organizerNetInCents: order.organizerNetInCents,
        paymentProvider: order.paymentProvider,
        paymentReference: isAdmin ? order.paymentReference : undefined,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        eventId: order.eventId,
        event: order.event,
        items: order.items.map((item) => ({
          id: item.id,
          ticketTierId: item.ticketTierId,
          tierName: item.ticketTier.name,
          quantity: item.quantity,
          unitPriceInCents: item.unitPriceInCents,
          subtotalInCents: item.subtotalInCents,
        })),
        ticketQuantity,
        ticketsCount,
        ticketsSummary,
        tickets: sanitizedTickets,
      };
    });

    const totalPages = Math.ceil(total / limit);
    const pagination = {
      page,
      limit,
      total,
      totalPages,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1,
    };

    res.json({
      success: true,
      data: {
        filter: {
          status:
            effectiveStatuses && effectiveStatuses.length === 1 ? effectiveStatuses[0] : null,
        },
        attendanceSummary,
        orders: formattedOrders,
        pagination,
      },
    });
  } catch (error) {
    next(error);
  }
}

function getRecoveryActor(req: Request) {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required to manage order tickets.');
  }
  return {
    userId: req.user.userId,
    role: req.user.role,
    email: req.user.email,
  };
}

export async function handleGetOrganizerOrderTickets(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const actor = getRecoveryActor(req);
    const { orderId } = organizerOrderParamsSchema.parse(req.params);
    const data = await getOrganizerOrderTickets(orderId, actor);

    res.json({
      success: true,
      data,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleResendOrganizerOrderTickets(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const actor = getRecoveryActor(req);
    const { orderId } = organizerOrderParamsSchema.parse(req.params);
    const headerKeyRaw = req.header('idempotency-key') || req.header('Idempotency-Key');
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : null;

    const data = await resendOrganizerOrderTickets(orderId, actor, {
      headerIdempotencyKey: headerKeyRaw?.trim() || undefined,
      ipAddress: extractClientIpForRateLimit(req),
      clientOrigin: originHeader,
    });

    res.json({
      success: true,
      data,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleResendOrganizerSingleTicket(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const actor = getRecoveryActor(req);
    const { orderId, ticketId } = organizerOrderTicketParamsSchema.parse(req.params);
    const headerKeyRaw = req.header('idempotency-key') || req.header('Idempotency-Key');
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : null;

    const data = await resendOrganizerSingleTicket(orderId, ticketId, actor, {
      headerIdempotencyKey: headerKeyRaw?.trim() || undefined,
      ipAddress: extractClientIpForRateLimit(req),
      clientOrigin: originHeader,
    });

    res.json({
      success: true,
      data,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleManualCheckInOrganizerOrderTicket(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const actor = getRecoveryActor(req);
    const { orderId, ticketId } = organizerOrderTicketParamsSchema.parse(req.params);

    const result = await manualCheckInOrganizerOrderTicket({
      orderId,
      ticketId,
      actor,
    });

    if (!result.ok) {
      res.status(result.httpStatus).json({
        success: false,
        error: {
          message: result.message,
          statusCode: result.httpStatus,
          code: result.code,
        },
        data: {
          result: result.code,
          message: result.message,
          ...(result.ticket ? { ticket: result.ticket } : {}),
        },
      });
      return;
    }

    res.status(200).json({
      success: true,
      data: result.data,
    });
  } catch (error) {
    next(error);
  }
}
