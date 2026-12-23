import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, SlidersHorizontal, Ticket, X } from 'lucide-react';
import { api } from '../../lib/api';
import { invalidateEventAvailabilityQueries } from '../../lib/queryCache';
import { OrganizerEventItem, TicketTier } from '../../types';

interface ManageTierAvailabilityModalProps {
  isOpen: boolean;
  onClose: () => void;
  event: OrganizerEventItem | null;
  onUpdated?: (payload: {
    event: OrganizerEventItem;
    tier: TicketTier;
    message: string;
  }) => void;
  onError?: (message: string) => void;
}

type TierStatusBadge = {
  label: string;
  className: string;
  canMarkSoldOut: boolean;
  canReopen: boolean;
};

function resolveTierStatus(tier: TicketTier, now: Date): TierStatusBadge {
  const isManuallySoldOut = Boolean(tier.isManuallySoldOut);
  const isHidden = Boolean(tier.isHidden) || tier.status === 'HIDDEN';
  const isSalesDisabled = Boolean(tier.salesDisabled) || tier.status === 'PAUSED';
  const remaining = Math.max(
    0,
    tier.totalCapacity - tier.soldQuantity - (tier.reservedQuantity ?? 0)
  );
  const isAutoSoldOut = !isManuallySoldOut && (tier.status === 'SOLD_OUT' || remaining <= 0);
  const isSalesEnded = Boolean(tier.salesEndAt && new Date(tier.salesEndAt) < now);
  const isSalesPending = Boolean(tier.salesStartAt && new Date(tier.salesStartAt) > now);

  if (isManuallySoldOut) {
    return {
      label: 'Manually Sold Out',
      className:
        'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/35',
      canMarkSoldOut: false,
      canReopen: true,
    };
  }

  if (isHidden) {
    return {
      label: 'Hidden',
      className:
        'bg-stone-100 text-stone-700 border-stone-200 dark:bg-[#242834] dark:text-[#CBC6BC] dark:border-[#3A4154]',
      canMarkSoldOut: false,
      canReopen: false,
    };
  }

  if (isSalesDisabled) {
    return {
      label: 'Sales Disabled',
      className:
        'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/35',
      canMarkSoldOut: false,
      canReopen: false,
    };
  }

  if (isAutoSoldOut) {
    return {
      label: 'Sold Out',
      className:
        'bg-stone-900 text-white border-stone-900 dark:bg-[#F3F1EC] dark:text-[#121318] dark:border-[#F3F1EC]',
      canMarkSoldOut: false,
      canReopen: false,
    };
  }

  if (isSalesEnded) {
    return {
      label: 'Sales Ended',
      className:
        'bg-stone-100 text-stone-600 border-stone-200 dark:bg-[#242834] dark:text-[#9B958C] dark:border-[#3A4154]',
      canMarkSoldOut: false,
      canReopen: false,
    };
  }

  if (isSalesPending) {
    return {
      label: 'Sales Pending',
      className:
        'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/35',
      canMarkSoldOut: true,
      canReopen: false,
    };
  }

  return {
    label: 'Available',
    className:
      'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/35',
    canMarkSoldOut: true,
    canReopen: false,
  };
}

function formatTierPrice(priceInCents: number, currency: string): string {
  if (priceInCents <= 0) return 'Free';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: (currency || 'USD').toUpperCase(),
    }).format(priceInCents / 100);
  } catch {
    return `$${(priceInCents / 100).toFixed(2)}`;
  }
}

export const ManageTierAvailabilityModal: React.FC<ManageTierAvailabilityModalProps> = ({
  isOpen,
  onClose,
  event,
  onUpdated,
  onError,
}) => {
  const queryClient = useQueryClient();
  const [tiers, setTiers] = useState<TicketTier[]>([]);
  const [isEventSoldOut, setIsEventSoldOut] = useState(false);
  const [confirmTierId, setConfirmTierId] = useState<string | null>(null);
  const [busyTierId, setBusyTierId] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [inlineSuccess, setInlineSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen && event) {
      setTiers(event.ticketTiers || []);
      setIsEventSoldOut(Boolean(event.isSoldOut));
      setConfirmTierId(null);
      setBusyTierId(null);
      setInlineError(null);
      setInlineSuccess(null);
    }
  }, [isOpen, event]);

  if (!isOpen || !event) return null;

  const now = new Date();
  const isEventWideManualSoldOut = Boolean(event.isManuallySoldOut);
  const canMutateTiers = event.status === 'PUBLISHED';

  const handleToggleTierSoldOut = async (tier: TicketTier, nextManuallySoldOut: boolean) => {
    setBusyTierId(tier.id);
    setInlineError(null);
    setInlineSuccess(null);

    try {
      const result = await api.organizer.setTierManualSoldOut(
        event.id,
        tier.id,
        nextManuallySoldOut
      );

      setTiers(
        result.event?.ticketTiers?.length
          ? result.event.ticketTiers
          : tiers.map((t) => (t.id === tier.id ? { ...t, ...result.tier } : t))
      );
      if (result.event) {
        setIsEventSoldOut(Boolean(result.event.isSoldOut));
      }
      setConfirmTierId(null);
      setInlineSuccess(result.message);

      invalidateEventAvailabilityQueries(
        queryClient,
        event.id,
        result.event?.slug || event.slug
      );

      onUpdated?.(result);
    } catch (err: any) {
      const message =
        err?.message || 'Failed to update ticket tier availability. Please try again.';
      setInlineError(message);
      onError?.(message);
    } finally {
      setBusyTierId(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="tier-availability-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-950/45 backdrop-blur-sm animate-in fade-in"
    >
      <div className="max-w-xl w-full bg-white dark:bg-[#15171E] border border-stone-200/90 dark:border-[#2A2F3D] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        <div className="px-6 py-4 border-b border-stone-200/80 dark:border-[#2A2F3D] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-stone-100 dark:bg-[#1F232D] border border-stone-200 dark:border-[#2E3446] flex items-center justify-center shrink-0 text-stone-700 dark:text-[#F3F1EC]">
              <SlidersHorizontal className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3
                id="tier-availability-modal-title"
                className="font-display font-bold text-base text-stone-900 dark:text-[#F3F1EC] truncate"
              >
                Manage Ticket Tier Availability
              </h3>
              <p className="text-[11px] font-mono text-stone-500 dark:text-[#9B958C] truncate">
                {event.title}
                {isEventSoldOut ? ' • Event card showing Sold Out' : ' • Tickets available'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busyTierId)}
            aria-label="Close ticket tier availability modal"
            className="p-1.5 rounded-lg text-stone-400 hover:text-stone-700 hover:bg-stone-100 dark:hover:text-[#F3F1EC] dark:hover:bg-[#242834] transition-colors disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-4">
          <p className="text-xs text-stone-600 dark:text-[#CBC6BC] leading-relaxed font-sans">
            Control availability independently per ticket tier without modifying ticket pricing,
            capacity, issued tickets, or existing waitlist offers. The public event card displays{' '}
            <strong className="text-stone-900 dark:text-[#F3F1EC]">Sold Out</strong> only when all
            visible ticket tiers are sold out.
          </p>

          {isEventWideManualSoldOut && (
            <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <span>
                The event-wide <strong>Sold Out</strong> override is currently active. Reopen event
                ticket sales from the dashboard to allow individual available tiers to accept
                purchases.
              </span>
            </div>
          )}

          {inlineError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{inlineError}</span>
            </div>
          )}

          {inlineSuccess && (
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 text-xs text-emerald-800 dark:text-emerald-300 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{inlineSuccess}</span>
            </div>
          )}

          {tiers.length === 0 ? (
            <div className="p-6 rounded-xl border border-dashed border-stone-200 dark:border-[#2E3446] text-center text-xs text-stone-500 dark:text-[#9B958C]">
              No ticket tiers configured for this event.
            </div>
          ) : (
            <div className="space-y-3">
              {tiers.map((tier) => {
                const statusInfo = resolveTierStatus(tier, now);
                const isConfirming = confirmTierId === tier.id;
                const isBusy = busyTierId === tier.id;
                const reserved = tier.reservedQuantity ?? 0;

                return (
                  <div
                    key={tier.id}
                    data-testid={`tier-availability-row-${tier.id}`}
                    className="rounded-xl border border-stone-200/90 dark:border-[#2A2F3D] bg-[#FAF8F5] dark:bg-[#1B1E27] p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <Ticket className="w-3.5 h-3.5 text-stone-500 dark:text-[#9B958C] shrink-0" />
                          <span className="font-display font-bold text-sm text-stone-900 dark:text-[#F3F1EC]">
                            {tier.name}
                          </span>
                          <span
                            data-testid={`tier-status-badge-${tier.id}`}
                            className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider border ${statusInfo.className}`}
                          >
                            {statusInfo.label}
                          </span>
                        </div>
                        <div className="text-[11px] font-mono text-stone-500 dark:text-[#9B958C] flex flex-wrap items-center gap-2">
                          <span>{formatTierPrice(tier.priceInCents, tier.currency)}</span>
                          <span>•</span>
                          <span>
                            {tier.soldQuantity} / {tier.totalCapacity} sold
                          </span>
                          {reserved > 0 && (
                            <>
                              <span>•</span>
                              <span>{reserved} reserved</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="shrink-0">
                        {statusInfo.canReopen ? (
                          <button
                            type="button"
                            data-testid={`tier-reopen-${tier.id}`}
                            onClick={() => handleToggleTierSoldOut(tier, false)}
                            disabled={Boolean(busyTierId)}
                            className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-mono font-semibold uppercase tracking-wider transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
                          >
                            {isBusy ? 'Reopening...' : 'Reopen Sales'}
                          </button>
                        ) : statusInfo.canMarkSoldOut && canMutateTiers && !isConfirming ? (
                          <button
                            type="button"
                            data-testid={`tier-mark-sold-out-${tier.id}`}
                            onClick={() => {
                              setInlineError(null);
                              setInlineSuccess(null);
                              setConfirmTierId(tier.id);
                            }}
                            disabled={Boolean(busyTierId)}
                            className="px-3 py-1.5 rounded-lg bg-white hover:bg-stone-100 dark:bg-[#242834] dark:hover:bg-[#2E3446] text-stone-800 dark:text-[#F3F1EC] border border-stone-300 dark:border-[#3A4154] text-[11px] font-mono font-semibold uppercase tracking-wider transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
                          >
                            Mark as Sold Out
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {isConfirming && (
                      <div
                        data-testid={`tier-confirm-panel-${tier.id}`}
                        className="rounded-lg bg-white dark:bg-[#15171E] border border-rose-200 dark:border-rose-500/35 p-3 space-y-2.5"
                      >
                        <p className="text-xs text-stone-700 dark:text-[#CBC6BC] leading-relaxed font-sans">
                          Mark <strong className="text-stone-900 dark:text-[#F3F1EC]">"{tier.name}"</strong> as
                          Sold Out? New public purchases for this tier will be blocked immediately.
                          Other available tiers remain purchasable, and ticket capacities, prices,
                          issued tickets, and existing waitlist offers are preserved.
                        </p>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setConfirmTierId(null)}
                            disabled={isBusy}
                            className="px-3 py-1.5 rounded-lg border border-stone-200 dark:border-[#2E3446] text-[11px] font-mono text-stone-600 dark:text-[#CBC6BC] hover:bg-stone-50 dark:hover:bg-[#242834] transition-colors cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            data-testid={`tier-confirm-sold-out-${tier.id}`}
                            onClick={() => handleToggleTierSoldOut(tier, true)}
                            disabled={isBusy}
                            className="px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-[11px] font-mono font-semibold uppercase tracking-wider transition-colors disabled:opacity-50 cursor-pointer"
                          >
                            {isBusy ? 'Saving...' : 'Confirm Mark Sold Out'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="px-6 py-3.5 border-t border-stone-200/80 dark:border-[#2A2F3D] flex items-center justify-end">
          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busyTierId)}
            className="px-4 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] text-xs font-mono text-stone-600 hover:text-stone-900 hover:bg-stone-50 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] dark:hover:bg-[#242834] transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
