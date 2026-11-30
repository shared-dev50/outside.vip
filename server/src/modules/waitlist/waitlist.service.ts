import crypto from 'crypto';
import { nanoid } from 'nanoid';
import {
  Prisma,
  ReservationStatus,
  TicketTierStatus,
  WaitlistEntryStatus,
  WaitlistOfferStatus,
  EventStatus,
  OrderStatus,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { env } from '../../config/env.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  ForbiddenError,
} from '../../utils/errors.js';
import { sendWaitlistOfferEmail } from './waitlistEmail.service.js';
import { isTicketTierHidden, isTicketTierSalesDisabled } from '../../utils/ticketTierState.js';
import { isEventPubliclyPublished } from '../events/eventMetadata.service.js';
import { summarizeSafeErrorForLog } from '../../utils/logRedaction.js';

export const OFFER_EXPIRY_MINUTES = 30;

function computeSafeReservedRelease(params: {
  context: string;
  ticketTierId: string;
  observedReserved: number;
  releaseQty: number;
}): number {
  const { context, ticketTierId, observedReserved, releaseQty } = params;
  if (observedReserved < releaseQty) {
    console.warn('[InventoryUnderflow]', {
      context,
      ticketTierId,
      expectedReleaseQty: releaseQty,
      observedReservedQty: observedReserved,
      clampedReservedQty: 0,
    });
    return 0;
  }
  return observedReserved - releaseQty;
}

export function generateOfferToken(): string {
  return `wlot_${nanoid(36)}`;
}

export function hashOfferToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
}

export interface JoinWaitlistInput {
  eventId: string;
  ticketTierId: string;
  customerName: string;
  customerEmail: string;
  customerPhone?: string | null;
  quantity: number;
}

export async function joinWaitlist(input: JoinWaitlistInput) {
  const normalizedEmail = input.customerEmail.trim().toLowerCase();
  const trimmedName = input.customerName.trim();

  if (!trimmedName) {
    throw new BadRequestError('Customer name is required');
  }

  const tier = await prisma.ticketTier.findUnique({
    where: { id: input.ticketTierId },
    include: {
      event: {
        select: {
          id: true,
          title: true,
          slug: true,
          status: true,
          endAt: true,
          isPasswordProtected: true,
        },
      },
    },
  });

  if (!tier || tier.eventId !== input.eventId || isTicketTierHidden(tier)) {
    throw new NotFoundError('Ticket tier not found for this event');
  }

  if (isTicketTierSalesDisabled(tier)) {
    throw new BadRequestError('Sales are currently disabled for this ticket tier');
  }

  if (tier.event.status === EventStatus.CANCELLED) {
    throw new BadRequestError('Cannot join waitlist for a cancelled event');
  }

  if (!isEventPubliclyPublished(tier.event)) {
    throw new NotFoundError('Event not found');
  }

  if (new Date(tier.event.endAt) < new Date()) {
    throw new BadRequestError('This event has already ended');
  }

  if (!tier.waitlistEnabled) {
    throw new BadRequestError('Waitlist is not enabled for this ticket tier');
  }

  if (input.quantity < 1) {
    throw new BadRequestError('Requested quantity must be at least 1');
  }

  if (input.quantity > tier.maxPerOrder) {
    throw new BadRequestError(
      `Requested quantity exceeds the maximum limit of ${tier.maxPerOrder} tickets for this tier`
    );
  }

  const existingActiveEntry = await prisma.ticketWaitlistEntry.findFirst({
    where: {
      ticketTierId: input.ticketTierId,
      customerEmail: normalizedEmail,
      status: {
        in: [WaitlistEntryStatus.WAITING, WaitlistEntryStatus.OFFERED],
      },
    },
  });

  if (existingActiveEntry) {
    throw new ConflictError(
      'You already have an active waitlist entry for this ticket tier'
    );
  }

  const entry = await prisma.ticketWaitlistEntry.create({
    data: {
      eventId: tier.eventId,
      ticketTierId: tier.id,
      customerName: trimmedName,
      customerEmail: normalizedEmail,
      customerPhone: input.customerPhone?.trim() || null,
      quantity: input.quantity,
      status: WaitlistEntryStatus.WAITING,
    },
  });

  // Check if available inventory can satisfy the queue immediately
  await processWaitlistForTier(tier.id).catch((err) => {
    console.error(`Error processing waitlist immediately after join for tier ${tier.id}:`, summarizeSafeErrorForLog(err));
  });

  const position = await prisma.ticketWaitlistEntry.count({
    where: {
      ticketTierId: tier.id,
      status: WaitlistEntryStatus.WAITING,
      createdAt: { lte: entry.createdAt },
    },
  });

  return {
    entry: {
      id: entry.id,
      ticketTierId: entry.ticketTierId,
      customerName: entry.customerName,
      customerEmail: entry.customerEmail,
      quantity: entry.quantity,
      status: entry.status,
      position,
      createdAt: entry.createdAt,
    },
    position,
    message: `You are #${position} in line. We will notify you by email as soon as tickets become available.`,
  };
}

export interface ProcessWaitlistResult {
  ticketTierId: string;
  offersCreated: number;
  availableRemaining: number;
}

/**
 * Evaluates FIFO waitlist entries for a ticket tier and creates timed purchase offers.
 *
 * Rules:
 * - Strict FIFO order by creation timestamp.
 * - Head-of-line fairness: if available capacity is less than the quantity requested
 *   by the next customer, do not skip them to satisfy a smaller request behind them.
 * - Inventory is held in tier.reservedQuantity during the offer window (30 mins).
 */
export async function processWaitlistForTier(
  ticketTierId: string
): Promise<ProcessWaitlistResult> {
  // Resolve parent eventId before starting the transaction so we can acquire locks in
  // canonical order: Event (FOR SHARE) -> TicketTier (FOR UPDATE).
  // Never rely on any mutable status/flag read outside the transaction lock.
  const tierRef = await prisma.ticketTier.findUnique({
    where: { id: ticketTierId },
    select: { eventId: true },
  });

  if (!tierRef) {
    return { ticketTierId, offersCreated: 0, availableRemaining: 0 };
  }

  const txResult = await prisma.$transaction(
    async (tx) => {
      // Canonical Lock Step 1: Lock parent Event with FOR SHARE before TicketTier FOR UPDATE.
      // Serializes cleanly against setEventManualSoldOut and executeEventCancellationInTx
      // (both acquire Event FOR UPDATE) and matches checkout.service.ts lock ordering.
      const lockedEvents = await tx.$queryRaw<
        Array<{
          id: string;
          title: string;
          slug: string;
          status: EventStatus;
          endAt: Date;
          isManuallySoldOut: boolean;
        }>
      >`
        SELECT id, title, slug, status, "endAt", "isManuallySoldOut"
        FROM "Event"
        WHERE id = ${tierRef.eventId}
        FOR SHARE
      `;

      const event = lockedEvents[0];
      const txNow = new Date();
      if (
        !event ||
        event.status !== EventStatus.PUBLISHED ||
        event.endAt < txNow ||
        event.isManuallySoldOut
      ) {
        return { ticketTierId, offersCreated: 0, availableRemaining: 0, createdOffersList: [] };
      }

      // Canonical Lock Step 2: Lock TicketTier row before computing available capacity or creating offers
      const lockedTiers = await tx.$queryRaw<
        Array<{
          id: string;
          eventId: string;
          name: string;
          totalCapacity: number;
          soldQuantity: number;
          reservedQuantity: number;
          status: TicketTierStatus;
          isHidden: boolean;
          salesDisabled: boolean;
          waitlistEnabled: boolean;
          salesEndAt: Date | null;
        }>
      >`
        SELECT
          id,
          "eventId",
          name,
          "totalCapacity",
          "soldQuantity",
          "reservedQuantity",
          status,
          "isHidden",
          "salesDisabled",
          "waitlistEnabled",
          "salesEndAt"
        FROM "TicketTier"
        WHERE id = ${ticketTierId}
        FOR UPDATE
      `;

      const tier = lockedTiers[0];
      if (
        !tier ||
        tier.eventId !== event.id ||
        !tier.waitlistEnabled ||
        isTicketTierHidden(tier) ||
        isTicketTierSalesDisabled(tier) ||
        (tier.status !== TicketTierStatus.ACTIVE && tier.status !== TicketTierStatus.SOLD_OUT) ||
        (tier.salesEndAt && tier.salesEndAt < txNow)
      ) {
        return { ticketTierId, offersCreated: 0, availableRemaining: 0, createdOffersList: [] };
      }

      const available = tier.totalCapacity - tier.soldQuantity - tier.reservedQuantity;
      if (available <= 0) {
        return { ticketTierId, offersCreated: 0, availableRemaining: 0, createdOffersList: [] };
      }

      const waitingEntries = await tx.ticketWaitlistEntry.findMany({
        where: {
          ticketTierId,
          status: WaitlistEntryStatus.WAITING,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      if (waitingEntries.length === 0) {
        return { ticketTierId, offersCreated: 0, availableRemaining: available, createdOffersList: [] };
      }

      let currentAvailable = available;
      let reservedIncrementTotal = 0;
      const createdOffersList: Array<{
        offerId: string;
        rawToken: string;
        expiresAt: Date;
        quantity: number;
        entry: (typeof waitingEntries)[0];
        tier: typeof tier;
        event: typeof event;
      }> = [];

      for (const entry of waitingEntries) {
        if (currentAvailable <= 0) break;

        // Do not jump the line if the next customer requested more tickets than available
        if (entry.quantity > currentAvailable) {
          break;
        }

        const claimedEntry = await tx.ticketWaitlistEntry.updateMany({
          where: {
            id: entry.id,
            status: WaitlistEntryStatus.WAITING,
          },
          data: {
            status: WaitlistEntryStatus.OFFERED,
          },
        });

        if (claimedEntry.count !== 1) {
          continue;
        }

        const rawToken = generateOfferToken();
        const tokenHash = hashOfferToken(rawToken);
        const expiresAt = new Date(txNow.getTime() + OFFER_EXPIRY_MINUTES * 60 * 1000);

        const offer = await tx.ticketWaitlistOffer.create({
          data: {
            entryId: entry.id,
            eventId: tier.eventId,
            ticketTierId,
            quantity: entry.quantity,
            status: WaitlistOfferStatus.PENDING,
            tokenHash,
            expiresAt,
          },
        });

        currentAvailable -= entry.quantity;
        reservedIncrementTotal += entry.quantity;

        createdOffersList.push({
          offerId: offer.id,
          rawToken,
          expiresAt,
          quantity: entry.quantity,
          entry,
          tier,
          event,
        });
      }

      if (reservedIncrementTotal > 0) {
        await tx.ticketTier.update({
          where: { id: ticketTierId },
          data: {
            reservedQuantity: tier.reservedQuantity + reservedIncrementTotal,
          },
        });
      }

      return {
        ticketTierId,
        offersCreated: createdOffersList.length,
        availableRemaining: currentAvailable,
        createdOffersList,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 10000,
    }
  );

  // Send notification emails after transaction commits
  for (const item of txResult.createdOffersList) {
    const claimUrl = `${env.CLIENT_URL}/events/${item.event.slug}?offerToken=${item.rawToken}`;
    const declineUrl = `${env.CLIENT_URL}/events/${item.event.slug}?declineOffer=${item.rawToken}`;

    try {
      const emailRes = await sendWaitlistOfferEmail({
        to: item.entry.customerEmail,
        customerName: item.entry.customerName,
        eventTitle: item.event.title,
        eventSlug: item.event.slug,
        tierName: item.tier.name,
        quantity: item.quantity,
        claimUrl,
        declineUrl,
        expiresAt: item.expiresAt,
      });

      if (emailRes.success) {
        await prisma.ticketWaitlistOffer.update({
          where: { id: item.offerId },
          data: {
            notificationSentAt: new Date(),
            notificationAttempts: { increment: 1 },
            notificationError: null,
          },
        }).catch(() => { });
      } else {
        await prisma.ticketWaitlistOffer.update({
          where: { id: item.offerId },
          data: {
            notificationAttempts: { increment: 1 },
            notificationError: emailRes.error || 'Failed to dispatch email',
          },
        }).catch(() => { });
      }
    } catch (err: any) {
      console.error(`Error sending waitlist offer email for offer ${item.offerId}:`, summarizeSafeErrorForLog(err));
    }
  }

  return {
    ticketTierId: txResult.ticketTierId,
    offersCreated: txResult.offersCreated,
    availableRemaining: txResult.availableRemaining,
  };
}

/**
 * Looks up a waitlist offer by bearer token. If the offer has expired, automatically sweeps
 * and releases its inventory, advancing the waitlist for the tier.
 */
export async function lookupWaitlistOffer(rawToken: string) {
  if (!rawToken || typeof rawToken !== 'string') {
    throw new BadRequestError('Offer token is required');
  }

  const tokenHash = hashOfferToken(rawToken);

  const offer = await prisma.ticketWaitlistOffer.findUnique({
    where: { tokenHash },
    include: {
      entry: true,
      ticketTier: {
        select: {
          id: true,
          name: true,
          priceInCents: true,
          currency: true,
          totalCapacity: true,
          maxPerOrder: true,
          status: true,
          isHidden: true,
          salesDisabled: true,
        },
      },
      event: {
        select: {
          id: true,
          title: true,
          slug: true,
          startAt: true,
          endAt: true,
          timezone: true,
          venueName: true,
          city: true,
          coverImageUrl: true,
          status: true,
          isManuallySoldOut: true,
        },
      },
      order: {
        select: {
          id: true,
          status: true,
          expiresAt: true,
        },
      },
    },
  });

  if (!offer) {
    throw new NotFoundError('Waitlist offer not found or invalid token');
  }

  // Never expose DRAFT or ARCHIVED events through public waitlist offer lookups
  if (offer.event.status === EventStatus.DRAFT || offer.event.status === EventStatus.ARCHIVED) {
    throw new NotFoundError('Waitlist offer not found or invalid token');
  }

  // Never expose internal manual-sellout metadata in public offer responses
  const { isManuallySoldOut: isEventManuallySoldOut, ...publicEvent } = offer.event;

  const now = new Date();

  // Keep offer active if the user is currently completing checkout
  const isActivelyCheckingOut = Boolean(
    offer.order &&
    offer.order.status === OrderStatus.PENDING &&
    offer.order.expiresAt > now
  );

  if (offer.status === WaitlistOfferStatus.PENDING && offer.expiresAt < now && !isActivelyCheckingOut) {
    const expiredResult = await prisma.$transaction(async (tx) => {
      const lockedOffers = await tx.$queryRaw<
        Array<{
          id: string;
          entryId: string;
          ticketTierId: string;
          quantity: number;
          status: WaitlistOfferStatus;
          expiresAt: Date;
          orderId: string | null;
        }>
      >`
        SELECT id, "entryId", "ticketTierId", quantity, status, "expiresAt", "orderId"
        FROM "TicketWaitlistOffer"
        WHERE id = ${offer.id}
        FOR UPDATE
      `;

      const lockedOffer = lockedOffers[0];
      const txNow = new Date();
      if (
        !lockedOffer ||
        lockedOffer.status !== WaitlistOfferStatus.PENDING ||
        lockedOffer.expiresAt >= txNow ||
        lockedOffer.orderId !== null
      ) {
        return { expiredUnlinked: false, linkedActiveCheckout: Boolean(lockedOffer?.orderId) };
      }

      const lockedTiers = await tx.$queryRaw<Array<{ id: string; reservedQuantity: number }>>`
        SELECT id, "reservedQuantity"
        FROM "TicketTier"
        WHERE id = ${lockedOffer.ticketTierId}
        FOR UPDATE
      `;
      const lockedTier = lockedTiers[0];
      if (lockedTier) {
        const nextReserved = computeSafeReservedRelease({
          context: 'lookupWaitlistOffer',
          ticketTierId: lockedTier.id,
          observedReserved: lockedTier.reservedQuantity,
          releaseQty: lockedOffer.quantity,
        });
        await tx.ticketTier.update({
          where: { id: lockedTier.id },
          data: {
            reservedQuantity: nextReserved,
          },
        });
      }

      const updatedOffer = await tx.ticketWaitlistOffer.updateMany({
        where: {
          id: lockedOffer.id,
          status: WaitlistOfferStatus.PENDING,
          orderId: null,
        },
        data: { status: WaitlistOfferStatus.EXPIRED },
      });

      if (updatedOffer.count > 0) {
        await tx.ticketWaitlistEntry.updateMany({
          where: {
            id: lockedOffer.entryId,
            status: WaitlistEntryStatus.OFFERED,
          },
          data: { status: WaitlistEntryStatus.EXPIRED },
        });
      }

      return { expiredUnlinked: updatedOffer.count > 0, linkedActiveCheckout: false };
    });

    if (expiredResult.expiredUnlinked) {
      await processWaitlistForTier(offer.ticketTierId).catch(() => {});
    }

    if (!expiredResult.linkedActiveCheckout) {
      return {
        valid: false,
        expired: true,
        status: WaitlistOfferStatus.EXPIRED,
        message:
          'This waitlist offer has expired. The tickets have been released to the next eligible person in line.',
        event: publicEvent,
      };
    }
  }

  if (offer.status !== WaitlistOfferStatus.PENDING) {
    return {
      valid: false,
      expired: offer.status === WaitlistOfferStatus.EXPIRED,
      status: offer.status,
      message:
        offer.status === WaitlistOfferStatus.ACCEPTED
          ? 'This waitlist offer has already been claimed and purchased.'
          : 'This waitlist offer is no longer valid.',
      event: publicEvent,
    };
  }

  // While sales are closed (event manually sold out or not PUBLISHED), keep unexpired offers non-destructive
  // (reservedQuantity remains intact until natural expiry/decline) so reopening restores usability without duplicates.
  if (offer.event.status !== EventStatus.PUBLISHED) {
    return {
      valid: false,
      expired: false,
      status: offer.status,
      message:
        offer.event.status === EventStatus.CANCELLED
          ? 'This event has been cancelled and waitlist offers are no longer valid.'
          : 'Ticket sales for this event are currently unavailable.',
      event: publicEvent,
    };
  }

  if (isEventManuallySoldOut) {
    return {
      valid: false,
      expired: false,
      status: offer.status,
      message: 'Tickets for this event are currently sold out.',
      event: publicEvent,
    };
  }

  if (isTicketTierHidden(offer.ticketTier) || isTicketTierSalesDisabled(offer.ticketTier)) {
    return {
      valid: false,
      expired: false,
      status: offer.status,
      message: 'Sales for this ticket are currently unavailable.',
      event: publicEvent,
    };
  }

  const effectiveExpiry = isActivelyCheckingOut ? offer.order!.expiresAt : offer.expiresAt;
  const timeRemainingSeconds = Math.max(
    0,
    Math.floor((effectiveExpiry.getTime() - now.getTime()) / 1000)
  );

  return {
    valid: true,
    expired: false,
    status: offer.status,
    offer: {
      id: offer.id,
      token: rawToken,
      ticketTierId: offer.ticketTierId,
      tierName: offer.ticketTier.name,
      quantity: offer.quantity,
      unitPriceInCents: offer.ticketTier.priceInCents,
      totalInCents: offer.ticketTier.priceInCents * offer.quantity,
      currency: offer.ticketTier.currency,
      expiresAt: offer.expiresAt,
      timeRemainingSeconds,
      customerName: offer.entry.customerName,
      customerEmail: offer.entry.customerEmail,
      status: offer.status,
      ticketTier: offer.ticketTier,
      event: publicEvent,
    },
  };
}

export const DEFAULT_WAITLIST_OFFER_EXPIRY_BATCH_SIZE = 50;

export async function declineWaitlistOffer(rawToken: string) {
  if (!rawToken || typeof rawToken !== 'string') {
    throw new BadRequestError('Offer token is required');
  }

  const tokenHash = hashOfferToken(rawToken);

  const offer = await prisma.ticketWaitlistOffer.findUnique({
    where: { tokenHash },
    select: { id: true, ticketTierId: true },
  });

  if (!offer) {
    throw new NotFoundError('Waitlist offer not found');
  }

  await prisma.$transaction(async (tx) => {
    // Canonical lock order: TicketWaitlistOffer -> TicketTier
    const lockedOffers = await tx.$queryRaw<
      Array<{
        id: string;
        entryId: string;
        ticketTierId: string;
        quantity: number;
        status: WaitlistOfferStatus;
        orderId: string | null;
      }>
    >`
      SELECT id, "entryId", "ticketTierId", quantity, status, "orderId"
      FROM "TicketWaitlistOffer"
      WHERE id = ${offer.id}
      FOR UPDATE
    `;

    const lockedOffer = lockedOffers[0];
    if (!lockedOffer) {
      throw new NotFoundError('Waitlist offer not found');
    }

    if (lockedOffer.status !== WaitlistOfferStatus.PENDING) {
      throw new BadRequestError(`Offer cannot be declined because it is already ${lockedOffer.status}`);
    }

    if (lockedOffer.orderId) {
      throw new ConflictError('Offer cannot be declined while a checkout session is associated with it');
    }

    const lockedTiers = await tx.$queryRaw<Array<{ id: string; reservedQuantity: number }>>`
      SELECT id, "reservedQuantity"
      FROM "TicketTier"
      WHERE id = ${lockedOffer.ticketTierId}
      FOR UPDATE
    `;
    const lockedTier = lockedTiers[0];
    if (lockedTier) {
      const nextReserved = computeSafeReservedRelease({
        context: 'declineWaitlistOffer',
        ticketTierId: lockedTier.id,
        observedReserved: lockedTier.reservedQuantity,
        releaseQty: lockedOffer.quantity,
      });
      await tx.ticketTier.update({
        where: { id: lockedTier.id },
        data: {
          reservedQuantity: nextReserved,
        },
      });
    }

    await tx.ticketWaitlistOffer.updateMany({
      where: {
        id: lockedOffer.id,
        status: WaitlistOfferStatus.PENDING,
        orderId: null,
      },
      data: { status: WaitlistOfferStatus.DECLINED },
    });

    await tx.ticketWaitlistEntry.updateMany({
      where: {
        id: lockedOffer.entryId,
        status: WaitlistEntryStatus.OFFERED,
      },
      data: { status: WaitlistEntryStatus.DECLINED },
    });
  });

  await processWaitlistForTier(offer.ticketTierId).catch(() => {});

  return {
    success: true,
    message: 'Offer declined. Thank you for notifying us.',
  };
}

/**
 * Atomically sweeps expired, unlinked (orderId IS NULL) pending waitlist offers in bounded batches
 * using PostgreSQL FOR UPDATE SKIP LOCKED, restores capacity once, and advances waitlists post-commit.
 */
export async function sweepExpiredOffers(options?: {
  batchSize?: number;
}): Promise<{
  expiredOffersCount: number;
  advancedTiersCount: number;
}> {
  const batchSize = Math.max(
    1,
    Math.min(options?.batchSize ?? DEFAULT_WAITLIST_OFFER_EXPIRY_BATCH_SIZE, 200)
  );

  let totalExpiredOffers = 0;
  const affectedTierIds = new Set<string>();
  let batchClaimedCount = 0;

  do {
    const batchResult = await prisma.$transaction(
      async (tx) => {
        const now = new Date();
        // Canonical lock order: TicketWaitlistOffer (SKIP LOCKED) -> TicketTier (sorted id ASC)
        const lockedOffers = await tx.$queryRaw<
          Array<{
            id: string;
            entryId: string;
            ticketTierId: string;
            quantity: number;
          }>
        >`
          SELECT id, "entryId", "ticketTierId", quantity
          FROM "TicketWaitlistOffer"
          WHERE status = 'PENDING'::"WaitlistOfferStatus"
            AND "expiresAt" < (${now}::timestamptz AT TIME ZONE 'UTC')
            AND "orderId" IS NULL
          ORDER BY "expiresAt" ASC, id ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        `;

        if (lockedOffers.length === 0) {
          return { claimedCount: 0, expiredCount: 0, tierIds: [] as string[] };
        }

        const tierQtyMap = new Map<string, number>();
        for (const o of lockedOffers) {
          tierQtyMap.set(o.ticketTierId, (tierQtyMap.get(o.ticketTierId) || 0) + o.quantity);
        }

        const sortedTierIds = Array.from(tierQtyMap.keys()).sort();
        if (sortedTierIds.length > 0) {
          const lockedTiers = await tx.$queryRaw<
            Array<{ id: string; reservedQuantity: number }>
          >`
            SELECT id, "reservedQuantity"
            FROM "TicketTier"
            WHERE id = ANY(${sortedTierIds})
            ORDER BY id ASC
            FOR UPDATE
          `;

          const lockedTierMap = new Map(lockedTiers.map((t) => [t.id, t]));
          for (const tierId of sortedTierIds) {
            const releaseQty = tierQtyMap.get(tierId) || 0;
            const lockedTier = lockedTierMap.get(tierId);
            if (!lockedTier || releaseQty <= 0) continue;

            const nextReserved = computeSafeReservedRelease({
              context: 'sweepExpiredOffers',
              ticketTierId: tierId,
              observedReserved: lockedTier.reservedQuantity,
              releaseQty,
            });
            await tx.ticketTier.update({
              where: { id: tierId },
              data: { reservedQuantity: nextReserved },
            });
          }
        }

        const offerIds = lockedOffers.map((o) => o.id);
        const entryIds = Array.from(new Set(lockedOffers.map((o) => o.entryId)));

        const updatedOffers = await tx.ticketWaitlistOffer.updateMany({
          where: {
            id: { in: offerIds },
            status: WaitlistOfferStatus.PENDING,
            orderId: null,
          },
          data: { status: WaitlistOfferStatus.EXPIRED },
        });

        await tx.ticketWaitlistEntry.updateMany({
          where: {
            id: { in: entryIds },
            status: WaitlistEntryStatus.OFFERED,
          },
          data: { status: WaitlistEntryStatus.EXPIRED },
        });

        return {
          claimedCount: lockedOffers.length,
          expiredCount: updatedOffers.count,
          tierIds: sortedTierIds,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 10000,
      }
    );

    batchClaimedCount = batchResult.claimedCount;
    totalExpiredOffers += batchResult.expiredCount;
    for (const tid of batchResult.tierIds) {
      affectedTierIds.add(tid);
    }
  } while (batchClaimedCount === batchSize);

  let advancedCount = 0;
  for (const tierId of Array.from(affectedTierIds).sort()) {
    try {
      const res = await processWaitlistForTier(tierId);
      if (res.offersCreated > 0) {
        advancedCount++;
      }
    } catch (err) {
      console.error(`Error advancing waitlist for tier ${tierId}:`, summarizeSafeErrorForLog(err));
    }
  }

  return {
    expiredOffersCount: totalExpiredOffers,
    advancedTiersCount: advancedCount,
  };
}

export async function getOrganizerWaitlist(
  eventId: string,
  organizerId: string,
  ticketTierId?: string
) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, organizerId: true, title: true },
  });

  if (!event) {
    throw new NotFoundError('Event not found');
  }

  if (event.organizerId !== organizerId) {
    throw new ForbiddenError('You do not have permission to view waitlist data for this event');
  }

  const whereClause: Prisma.TicketWaitlistEntryWhereInput = {
    eventId,
    ...(ticketTierId ? { ticketTierId } : {}),
  };

  const [entries, tiers] = await Promise.all([
    prisma.ticketWaitlistEntry.findMany({
      where: whereClause,
      include: {
        ticketTier: {
          select: {
            id: true,
            name: true,
            priceInCents: true,
            waitlistEnabled: true,
          },
        },
        offers: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            quantity: true,
            status: true,
            expiresAt: true,
            claimedAt: true,
            notificationSentAt: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.ticketTier.findMany({
      where: { eventId },
      select: {
        id: true,
        name: true,
        waitlistEnabled: true,
        totalCapacity: true,
        soldQuantity: true,
        reservedQuantity: true,
      },
    }),
  ]);

  const tierSummaries = tiers.map((tier) => {
    const tierEntries = entries.filter((e) => e.ticketTierId === tier.id);
    return {
      tierId: tier.id,
      tierName: tier.name,
      waitlistEnabled: tier.waitlistEnabled,
      totalCapacity: tier.totalCapacity,
      soldQuantity: tier.soldQuantity,
      reservedQuantity: tier.reservedQuantity,
      waitingCount: tierEntries.filter((e) => e.status === WaitlistEntryStatus.WAITING).length,
      offeredCount: tierEntries.filter((e) => e.status === WaitlistEntryStatus.OFFERED).length,
      purchasedCount: tierEntries.filter((e) => e.status === WaitlistEntryStatus.PURCHASED).length,
      expiredCount: tierEntries.filter((e) => e.status === WaitlistEntryStatus.EXPIRED).length,
      declinedCount: tierEntries.filter((e) => e.status === WaitlistEntryStatus.DECLINED).length,
    };
  });

  return {
    entries,
    tierSummaries,
  };
}

// Cancels active waitlist entries and pending offers when an event/occurrence is cancelled.
export async function cancelWaitlistForEventIds(
  eventIds: string[],
  tx?: Prisma.TransactionClient
): Promise<void> {
  if (eventIds.length === 0) return;

  const runCancel = async (db: Prisma.TransactionClient) => {
    const tiers = await db.ticketTier.findMany({
      where: { eventId: { in: eventIds } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    if (tiers.length === 0) return;
    const sortedTierIds = tiers.map((t) => t.id).sort();

    // Canonical lock order: TicketWaitlistOffer -> TicketTier (sorted id ASC)
    await db.$queryRaw`
      SELECT id
      FROM "TicketWaitlistOffer"
      WHERE "ticketTierId" = ANY(${sortedTierIds})
        AND status = 'PENDING'::"WaitlistOfferStatus"
      ORDER BY id ASC
      FOR UPDATE
    `;

    await db.$queryRaw`
      SELECT id
      FROM "TicketTier"
      WHERE id = ANY(${sortedTierIds})
      ORDER BY id ASC
      FOR UPDATE
    `;

    await db.ticketWaitlistOffer.updateMany({
      where: {
        ticketTierId: { in: sortedTierIds },
        status: WaitlistOfferStatus.PENDING,
      },
      data: {
        status: WaitlistOfferStatus.CANCELLED,
      },
    });

    await db.ticketWaitlistEntry.updateMany({
      where: {
        ticketTierId: { in: sortedTierIds },
        status: { in: [WaitlistEntryStatus.WAITING, WaitlistEntryStatus.OFFERED] },
      },
      data: {
        status: WaitlistEntryStatus.CANCELLED,
      },
    });

    for (const tierId of sortedTierIds) {
      const [activeReservations, remainingUnlinkedOffers] = await Promise.all([
        db.ticketReservation.aggregate({
          where: {
            ticketTierId: tierId,
            status: ReservationStatus.ACTIVE,
          },
          _sum: { quantity: true },
        }),
        db.ticketWaitlistOffer.aggregate({
          where: {
            ticketTierId: tierId,
            status: WaitlistOfferStatus.PENDING,
            orderId: null,
          },
          _sum: { quantity: true },
        }),
      ]);

      const reconciledReserved =
        (activeReservations._sum.quantity ?? 0) +
        (remainingUnlinkedOffers._sum.quantity ?? 0);

      await db.ticketTier.update({
        where: { id: tierId },
        data: { reservedQuantity: reconciledReserved },
      });
    }
  };

  if (tx) {
    await runCancel(tx);
  } else {
    await prisma.$transaction(async (innerTx) => runCancel(innerTx), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 10000,
    });
  }
}
