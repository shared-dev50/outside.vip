import { TicketTierStatus } from '@prisma/client';

export interface EventSoldOutTierLike {
  status?: TicketTierStatus | string | null;
  totalCapacity: number;
  soldQuantity: number;
  reservedQuantity?: number | null;
  isHidden?: boolean | null;
}

export interface EventSoldOutStateLike {
  isManuallySoldOut?: boolean | null;
  ticketTiers?: EventSoldOutTierLike[] | null;
}

/**
 * Computes whether all visible ticket tiers on an event are exhausted by inventory.
 * Preserves the platform's existing automatic inventory sell-out semantics.
 */
export function computeInventorySoldOut(
  ticketTiers?: EventSoldOutTierLike[] | null
): boolean {
  const visibleTiers = (ticketTiers || []).filter(
    (t) => !t.isHidden && t.status !== TicketTierStatus.HIDDEN
  );
  return (
    visibleTiers.length > 0 &&
    visibleTiers.every(
      (t) =>
        t.status === TicketTierStatus.SOLD_OUT ||
        t.soldQuantity >= t.totalCapacity
    )
  );
}

/**
 * Computes the effective public/organizer sold-out state for an event:
 * effectiveSoldOut = isManuallySoldOut || inventorySoldOut.
 */
export function computeEffectiveSoldOut(event: EventSoldOutStateLike): boolean {
  if (event.isManuallySoldOut) {
    return true;
  }
  return computeInventorySoldOut(event.ticketTiers);
}
