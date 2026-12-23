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
import { getRedisClient } from '../../lib/redis.js';
import { normalizeClientOrigin } from '../../lib/email.service.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  ForbiddenError,
} from '../../utils/errors.js';
import { calculateCheckoutFeeBreakdown } from '../checkout/checkout.financials.js';
import {
  WAITLIST_OFFER_DELIVERY_SECRET_PREFIX,
  cancelPendingWaitlistOfferEmails,
  dispatchEmailOutboxItemById,
  encryptWaitlistOfferDeliveryToken,
  enqueueWaitlistOfferEmail,
} from '../notifications/emailOutbox.service.js';
import {
  isEmailOutboxWorkerRunning,
  triggerEmailOutboxDispatch,
} from '../notifications/emailOutboxWorker.js';
import { isTicketTierHidden, isTicketTierSalesDisabled } from '../../utils/ticketTierState.js';
import { isEventPubliclyPublished } from '../events/eventMetadata.service.js';
import { summarizeSafeErrorForLog } from '../../utils/logRedaction.js';

export const OFFER_EXPIRY_MINUTES = 30;
export const OFFER_EXPIRY_MS = OFFER_EXPIRY_MINUTES * 60 * 1000;

function isActiveWaitlistDuplicateError(error: unknown): boolean {
  const err = error as { code?: string; meta?: { target?: unknown }; message?: string } | null;
  if (!err || err.code !== 'P2002') return false;
  const target = err.meta?.target;
  if (typeof target === 'string') {
    return (
      target.includes('TicketWaitlistEntry_ticketTierId_customerEmail_active_key') ||
      (target.includes('ticketTierId') && target.includes('customerEmail'))
    );
  }
  if (Array.isArray(target)) {
    return target.includes('ticketTierId') && target.includes('customerEmail');
  }
  const msg = String(err.message || '');
  return (
    msg.includes('TicketWaitlistEntry_ticketTierId_customerEmail_active_key') ||
    (msg.includes('ticketTierId') && msg.includes('customerEmail'))
  );
}

function shouldRestoreSoldOutTierToActive(
  tier: {
    status: TicketTierStatus;
    isHidden: boolean;
    salesDisabled: boolean;
    isManuallySoldOut?: boolean | null;
    totalCapacity: number;
    soldQuantity: number;
    salesStartAt: Date | null;
    salesEndAt: Date | null;
  },
  nextReserved: number,
  now: Date
): boolean {
  return (
    tier.status === TicketTierStatus.SOLD_OUT &&
    !tier.isManuallySoldOut &&
    !isTicketTierHidden(tier) &&
    !isTicketTierSalesDisabled(tier) &&
    !(tier.salesStartAt && tier.salesStartAt > now) &&
    !(tier.salesEndAt && tier.salesEndAt < now) &&
    tier.totalCapacity - tier.soldQuantity - nextReserved > 0
  );
}

export async function clearWaitlistDeliveryKeysBestEffort(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  try {
    await getRedisClient().del(...keys);
  } catch {
    // Best-effort cleanup; Redis TTL bounds lifetime cleanly
  }
}

async function clearRedisDeliveryKeysBestEffort(keys: string[]): Promise<void> {
  await clearWaitlistDeliveryKeysBestEffort(keys);
}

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
          isManuallySoldOut: true,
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

  const now = new Date();
  if (new Date(tier.event.endAt) < now) {
    throw new BadRequestError('This event has already ended');
  }

  if (tier.event.isManuallySoldOut) {
    throw new ConflictError(
      'Tickets for this event are currently sold out.',
      'EVENT_SOLD_OUT'
    );
  }

  if (tier.isManuallySoldOut) {
    throw new ConflictError(
      `Ticket tier '${tier.name}' is currently sold out.`,
      'TIER_SOLD_OUT'
    );
  }

  if (!tier.waitlistEnabled) {
    throw new BadRequestError('Waitlist is not enabled for this ticket tier');
  }

  if (tier.status !== TicketTierStatus.ACTIVE && tier.status !== TicketTierStatus.SOLD_OUT) {
    throw new BadRequestError('This ticket tier is currently unavailable');
  }

  if (tier.salesStartAt && tier.salesStartAt > now) {
    throw new BadRequestError('Ticket sales for this tier have not started yet');
  }

  if (tier.salesEndAt && tier.salesEndAt < now) {
    throw new BadRequestError('Ticket sales for this tier have ended');
  }

  const available = tier.totalCapacity - tier.soldQuantity - tier.reservedQuantity;
  const isTierSoldOut = tier.status === TicketTierStatus.SOLD_OUT || available <= 0;
  if (!isTierSoldOut) {
    throw new BadRequestError('Tickets are still available for purchase for this tier');
  }

  if (input.quantity < 1) {
    throw new BadRequestError('Requested quantity must be at least 1');
  }

  if (input.quantity < tier.minPerOrder) {
    throw new BadRequestError(
      `Requested quantity must be at least ${tier.minPerOrder} ticket(s) for this tier`
    );
  }

  if (input.quantity > tier.maxPerOrder) {
    throw new BadRequestError(
      `Requested quantity exceeds the maximum limit of ${tier.maxPerOrder} tickets for this tier`
    );
  }

  const existingActiveEntry = await prisma.ticketWaitlistEntry.findFirst({
    where: {
      ticketTierId: input.ticketTierId,
      customerEmail: { equals: normalizedEmail, mode: 'insensitive' },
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

  let entry;
  try {
    entry = await prisma.ticketWaitlistEntry.create({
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
  } catch (createError) {
    if (isActiveWaitlistDuplicateError(createError)) {
      throw new ConflictError(
        'You already have an active waitlist entry for this ticket tier'
      );
    }
    throw createError;
  }

  // Check if available inventory can satisfy the queue immediately
  await processWaitlistForTier(tier.id).catch((err) => {
    console.error(`Error processing waitlist immediately after join for tier ${tier.id}:`, summarizeSafeErrorForLog(err));
  });

  // Re-read authoritative status after processWaitlistForTier completes
  const refreshedEntry = await prisma.ticketWaitlistEntry.findUnique({
    where: { id: entry.id },
    select: { status: true },
  });
  const currentStatus = refreshedEntry?.status ?? entry.status;

  if (currentStatus === WaitlistEntryStatus.OFFERED) {
    return {
      entry: {
        id: entry.id,
        ticketTierId: entry.ticketTierId,
        customerName: entry.customerName,
        customerEmail: entry.customerEmail,
        quantity: entry.quantity,
        status: WaitlistEntryStatus.OFFERED,
        position: null,
        createdAt: entry.createdAt,
      },
      position: null,
      message:
        'A ticket offer is available for you now! Please check your email to claim your tickets.',
    };
  }

  const rawPosition = await prisma.ticketWaitlistEntry.count({
    where: {
      ticketTierId: tier.id,
      status: WaitlistEntryStatus.WAITING,
      OR: [
        { createdAt: { lt: entry.createdAt } },
        { createdAt: entry.createdAt, id: { lte: entry.id } },
      ],
    },
  });
  const position = Math.max(1, rawPosition);

  return {
    entry: {
      id: entry.id,
      ticketTierId: entry.ticketTierId,
      customerName: entry.customerName,
      customerEmail: entry.customerEmail,
      quantity: entry.quantity,
      status: currentStatus,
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

  const stagedDeliveryKeys: string[] = [];
  let txResult: {
    ticketTierId: string;
    offersCreated: number;
    availableRemaining: number;
    enqueuedOutboxIds: string[];
  };

  try {
    txResult = await prisma.$transaction(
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
          return {
            ticketTierId,
            offersCreated: 0,
            availableRemaining: 0,
            enqueuedOutboxIds: [] as string[],
          };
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
            isManuallySoldOut: boolean;
            waitlistEnabled: boolean;
            salesStartAt: Date | null;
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
            "isManuallySoldOut",
            "waitlistEnabled",
            "salesStartAt",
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
          tier.isManuallySoldOut ||
          isTicketTierHidden(tier) ||
          isTicketTierSalesDisabled(tier) ||
          (tier.status !== TicketTierStatus.ACTIVE && tier.status !== TicketTierStatus.SOLD_OUT) ||
          (tier.salesStartAt && tier.salesStartAt > txNow) ||
          (tier.salesEndAt && tier.salesEndAt < txNow)
        ) {
          return {
            ticketTierId,
            offersCreated: 0,
            availableRemaining: 0,
            enqueuedOutboxIds: [] as string[],
          };
        }

        const available = tier.totalCapacity - tier.soldQuantity - tier.reservedQuantity;
        if (available <= 0) {
          return {
            ticketTierId,
            offersCreated: 0,
            availableRemaining: 0,
            enqueuedOutboxIds: [] as string[],
          };
        }

        const waitingEntries = await tx.ticketWaitlistEntry.findMany({
          where: {
            ticketTierId,
            status: WaitlistEntryStatus.WAITING,
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });

        if (waitingEntries.length === 0) {
          return {
            ticketTierId,
            offersCreated: 0,
            availableRemaining: available,
            enqueuedOutboxIds: [] as string[],
          };
        }

        const clientOrigin = normalizeClientOrigin();
        let currentAvailable = available;
        let reservedIncrementTotal = 0;
        const enqueuedOutboxIds: string[] = [];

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
          const expiresAt = new Date(txNow.getTime() + OFFER_EXPIRY_MS);
          const outboxId = crypto.randomUUID();
          const deliveryKey = `${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${outboxId}`;
          const encryptedDeliverySecret = encryptWaitlistOfferDeliveryToken(rawToken);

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

          // Stage encrypted token in Redis bounded by offer expiry before committing the offer/outbox.
          // Push key BEFORE setPx so a remote write that times out locally is still cleaned up on rollback.
          // If staging fails, throw so the transaction rolls back and no undeliverable offer commits.
          stagedDeliveryKeys.push(deliveryKey);
          await getRedisClient().setPx(deliveryKey, encryptedDeliverySecret, OFFER_EXPIRY_MS);

          await enqueueWaitlistOfferEmail(tx, {
            outboxId,
            offerId: offer.id,
            eventId: event.id,
            eventTitle: event.title,
            eventSlug: event.slug,
            tierName: tier.name,
            quantity: entry.quantity,
            recipientEmail: entry.customerEmail,
            customerName: entry.customerName,
            expiresInMinutes: OFFER_EXPIRY_MINUTES,
            expiresAt,
            clientOrigin,
          });

          currentAvailable -= entry.quantity;
          reservedIncrementTotal += entry.quantity;
          enqueuedOutboxIds.push(outboxId);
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
          offersCreated: enqueuedOutboxIds.length,
          availableRemaining: currentAvailable,
          enqueuedOutboxIds,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 10000,
      }
    );
  } catch (txErr) {
    // Clean up any Redis delivery secrets staged during the rolled-back transaction
    await clearRedisDeliveryKeysBestEffort(stagedDeliveryKeys);
    throw txErr;
  }

  // Trigger durable EmailOutbox delivery strictly after transaction commits
  if (txResult.enqueuedOutboxIds.length > 0) {
    if (isEmailOutboxWorkerRunning()) {
      triggerEmailOutboxDispatch();
    } else {
      for (const outboxId of txResult.enqueuedOutboxIds) {
        try {
          await dispatchEmailOutboxItemById(outboxId);
        } catch (err) {
          console.error(
            `Error dispatching waitlist offer email outbox=${outboxId}:`,
            summarizeSafeErrorForLog(err)
          );
        }
      }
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
          salesStartAt: true,
          salesEndAt: true,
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

      const lockedTiers = await tx.$queryRaw<
        Array<{
          id: string;
          totalCapacity: number;
          soldQuantity: number;
          reservedQuantity: number;
          status: TicketTierStatus;
          isHidden: boolean;
          salesDisabled: boolean;
          isManuallySoldOut: boolean;
          salesStartAt: Date | null;
          salesEndAt: Date | null;
        }>
      >`
        SELECT
          id,
          "totalCapacity",
          "soldQuantity",
          "reservedQuantity",
          status,
          "isHidden",
          "salesDisabled",
          "isManuallySoldOut",
          "salesStartAt",
          "salesEndAt"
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
        const restoreActive = shouldRestoreSoldOutTierToActive(
          lockedTier,
          nextReserved,
          txNow
        );
        await tx.ticketTier.update({
          where: { id: lockedTier.id },
          data: {
            reservedQuantity: nextReserved,
            ...(restoreActive ? { status: TicketTierStatus.ACTIVE } : {}),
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

      let cancelledDeliveryKeys: string[] = [];
      if (updatedOffer.count > 0) {
        await tx.ticketWaitlistEntry.updateMany({
          where: {
            id: lockedOffer.entryId,
            status: WaitlistEntryStatus.OFFERED,
          },
          data: { status: WaitlistEntryStatus.EXPIRED },
        });
        cancelledDeliveryKeys = await cancelPendingWaitlistOfferEmails(
          [lockedOffer.id],
          'WAITLIST_OFFER_EXPIRED',
          'Cancelled pending waitlist offer email because the offer expired.',
          tx
        );
      }

      return {
        expiredUnlinked: updatedOffer.count > 0,
        linkedActiveCheckout: false,
        cancelledDeliveryKeys,
      };
    });

    if (expiredResult.cancelledDeliveryKeys && expiredResult.cancelledDeliveryKeys.length > 0) {
      await clearRedisDeliveryKeysBestEffort(expiredResult.cancelledDeliveryKeys);
    }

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

  // Non-destructively mark offer invalid if the tier's sales window is no longer active
  if (offer.ticketTier.salesStartAt && offer.ticketTier.salesStartAt > now) {
    return {
      valid: false,
      expired: false,
      status: offer.status,
      message: 'Ticket sales for this tier have not started yet.',
      event: publicEvent,
    };
  }

  if (offer.ticketTier.salesEndAt && offer.ticketTier.salesEndAt < now) {
    return {
      valid: false,
      expired: false,
      status: offer.status,
      message: 'Ticket sales for this tier have ended.',
      event: publicEvent,
    };
  }

  const effectiveExpiry = isActivelyCheckingOut ? offer.order!.expiresAt : offer.expiresAt;
  const timeRemainingSeconds = Math.max(
    0,
    Math.floor((effectiveExpiry.getTime() - now.getTime()) / 1000)
  );
  const ticketSubtotalInCents = offer.ticketTier.priceInCents * offer.quantity;
  const feeBreakdown = calculateCheckoutFeeBreakdown(ticketSubtotalInCents, offer.quantity);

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
      ticketSubtotalInCents: feeBreakdown.ticketSubtotalInCents,
      totalInCents: feeBreakdown.buyerTotalInCents,
      feeBreakdown,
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

  const declinedCancelledKeys = await prisma.$transaction(async (tx) => {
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

    const lockedTiers = await tx.$queryRaw<
      Array<{
        id: string;
        totalCapacity: number;
        soldQuantity: number;
        reservedQuantity: number;
        status: TicketTierStatus;
        isHidden: boolean;
        salesDisabled: boolean;
        isManuallySoldOut: boolean;
        salesStartAt: Date | null;
        salesEndAt: Date | null;
      }>
    >`
      SELECT
        id,
        "totalCapacity",
        "soldQuantity",
        "reservedQuantity",
        status,
        "isHidden",
        "salesDisabled",
        "isManuallySoldOut",
        "salesStartAt",
        "salesEndAt"
      FROM "TicketTier"
      WHERE id = ${lockedOffer.ticketTierId}
      FOR UPDATE
    `;
    const lockedTier = lockedTiers[0];
    const txNow = new Date();
    if (lockedTier) {
      const nextReserved = computeSafeReservedRelease({
        context: 'declineWaitlistOffer',
        ticketTierId: lockedTier.id,
        observedReserved: lockedTier.reservedQuantity,
        releaseQty: lockedOffer.quantity,
      });
      const restoreActive = shouldRestoreSoldOutTierToActive(
        lockedTier,
        nextReserved,
        txNow
      );
      await tx.ticketTier.update({
        where: { id: lockedTier.id },
        data: {
          reservedQuantity: nextReserved,
          ...(restoreActive ? { status: TicketTierStatus.ACTIVE } : {}),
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

    const cancelledKeys = await cancelPendingWaitlistOfferEmails(
      [lockedOffer.id],
      'WAITLIST_OFFER_DECLINED',
      'Cancelled pending waitlist offer email because the offer was declined.',
      tx
    );
    return cancelledKeys;
  });

  await clearRedisDeliveryKeysBestEffort(declinedCancelledKeys);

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
          return {
            claimedCount: 0,
            expiredCount: 0,
            tierIds: [] as string[],
            cancelledDeliveryKeys: [] as string[],
          };
        }

        const tierQtyMap = new Map<string, number>();
        for (const o of lockedOffers) {
          tierQtyMap.set(o.ticketTierId, (tierQtyMap.get(o.ticketTierId) || 0) + o.quantity);
        }

        const sortedTierIds = Array.from(tierQtyMap.keys()).sort();
        if (sortedTierIds.length > 0) {
          const lockedTiers = await tx.$queryRaw<
            Array<{
              id: string;
              totalCapacity: number;
              soldQuantity: number;
              reservedQuantity: number;
              status: TicketTierStatus;
              isHidden: boolean;
              salesDisabled: boolean;
              isManuallySoldOut: boolean;
              salesStartAt: Date | null;
              salesEndAt: Date | null;
            }>
          >`
            SELECT
              id,
              "totalCapacity",
              "soldQuantity",
              "reservedQuantity",
              status,
              "isHidden",
              "salesDisabled",
              "isManuallySoldOut",
              "salesStartAt",
              "salesEndAt"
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
            const restoreActive = shouldRestoreSoldOutTierToActive(
              lockedTier,
              nextReserved,
              now
            );
            await tx.ticketTier.update({
              where: { id: tierId },
              data: {
                reservedQuantity: nextReserved,
                ...(restoreActive ? { status: TicketTierStatus.ACTIVE } : {}),
              },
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

        const cancelledDeliveryKeys = await cancelPendingWaitlistOfferEmails(
          offerIds,
          'WAITLIST_OFFER_EXPIRED',
          'Cancelled pending waitlist offer email because the offer expired.',
          tx
        );

        return {
          claimedCount: lockedOffers.length,
          expiredCount: updatedOffers.count,
          tierIds: sortedTierIds,
          cancelledDeliveryKeys,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 10000,
      }
    );

    if (batchResult.cancelledDeliveryKeys && batchResult.cancelledDeliveryKeys.length > 0) {
      await clearRedisDeliveryKeysBestEffort(batchResult.cancelledDeliveryKeys);
    }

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
// Returns cancelled WAITLIST_OFFER Redis delivery keys. When an external `tx` is supplied,
// Redis keys are NOT deleted inside the uncommitted transaction — the caller must delete them
// strictly post-commit via `clearWaitlistDeliveryKeysBestEffort`.
export async function cancelWaitlistForEventIds(
  eventIds: string[],
  tx?: Prisma.TransactionClient
): Promise<string[]> {
  if (eventIds.length === 0) return [];

  const runCancel = async (db: Prisma.TransactionClient): Promise<string[]> => {
    const tiers = await db.ticketTier.findMany({
      where: { eventId: { in: eventIds } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    if (tiers.length === 0) return [];
    const sortedTierIds = tiers.map((t) => t.id).sort();

    // Canonical lock order: TicketWaitlistOffer -> TicketTier (sorted id ASC)
    const lockedPendingOffers = await db.$queryRaw<Array<{ id: string }>>`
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

    const cancelledKeys =
      lockedPendingOffers.length > 0
        ? await cancelPendingWaitlistOfferEmails(
            lockedPendingOffers.map((o) => o.id),
            'EVENT_CANCELLED',
            'Cancelled pending waitlist offer email because the event was cancelled.',
            db
          )
        : [];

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

    return cancelledKeys;
  };

  if (tx) {
    // External transaction: return keys so the caller deletes them strictly after commit.
    return runCancel(tx);
  } else {
    const keys = await prisma.$transaction(async (innerTx) => runCancel(innerTx), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 10000,
    });
    await clearRedisDeliveryKeysBestEffort(keys);
    return keys;
  }
}
