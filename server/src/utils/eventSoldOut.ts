import { EventStatus, TicketTierStatus } from '@prisma/client';

export interface EventSoldOutTierLike {
  status?: TicketTierStatus | string | null;
  totalCapacity: number;
  soldQuantity: number;
  reservedQuantity?: number | null;
  isHidden?: boolean | null;
  isManuallySoldOut?: boolean | null;
}

export interface EventSoldOutStateLike {
  status?: EventStatus | string | null;
  isManuallySoldOut?: boolean | null;
  ticketTiers?: EventSoldOutTierLike[] | null;
}

/**
 * Returns whether a single ticket tier is sold out — either because an organizer
 * manually marked that tier Sold Out or because its inventory is exhausted.
 * Tiers that are merely sales-disabled, hidden, or awaiting salesStartAt are NOT
 * treated as sold out unless their inventory is exhausted or manually marked sold out.
 */
export function isTicketTierSoldOut(tier: EventSoldOutTierLike): boolean {
  return (
    Boolean(tier.isManuallySoldOut) ||
    tier.status === TicketTierStatus.SOLD_OUT ||
    tier.soldQuantity >= tier.totalCapacity
  );
}

/**
 * Computes whether all visible ticket tiers on an event are sold out (manually or by inventory).
 * Returns false if there are no visible tiers (e.g. all tiers hidden) or if at least one
 * visible tier is not sold out (including future-start or temporarily sales-disabled tiers).
 */
export function computeInventorySoldOut(
  ticketTiers?: EventSoldOutTierLike[] | null
): boolean {
  const visibleTiers = (ticketTiers || []).filter(
    (t) => !t.isHidden && t.status !== TicketTierStatus.HIDDEN
  );
  return visibleTiers.length > 0 && visibleTiers.every(isTicketTierSoldOut);
}

/**
 * Computes the effective public/organizer sold-out state for an event:
 * - DRAFT and PRE_LAUNCH events are never displayed as Sold Out.
 * - Otherwise effectiveSoldOut = event.isManuallySoldOut || all visible tiers sold out.
 */
export function computeEffectiveSoldOut(event: EventSoldOutStateLike): boolean {
  if (
    event.status === EventStatus.DRAFT ||
    event.status === EventStatus.PRE_LAUNCH
  ) {
    return false;
  }
  if (event.isManuallySoldOut) {
    return true;
  }
  return computeInventorySoldOut(event.ticketTiers);
}
