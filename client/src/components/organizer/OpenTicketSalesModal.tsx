import React, { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Ticket, X } from 'lucide-react';
import { api } from '../../lib/api';
import { useOptionalAuth } from '../../context/AuthContext';
import { formatPrice as formatSafePrice } from '../../lib/fees';
import { invalidateEventAvailabilityQueries } from '../../lib/queryCache';
import { isStripeOnboardingIncompleteError } from '../../lib/stripeOnboardingGate';
import {
  Event,
  PreLaunchBroadcastStatus,
  PublishTierOverrideInput,
  TicketTier,
} from '../../types';

export interface OpenTicketSalesModalEvent {
  id: string;
  title: string;
  slug?: string;
  seriesId?: string | null;
  ticketTiers?: TicketTier[];
  preLaunchBroadcastStatus?: PreLaunchBroadcastStatus;
  preLaunchWaitlistActiveCount?: number;
}

export interface OpenTicketSalesModalProps {
  isOpen: boolean;
  onClose: () => void;
  event: OpenTicketSalesModalEvent | null;
  onPublished?: (result: {
    event: Event;
    publishedMessage: string;
    notified: boolean;
    notifyMessage?: string;
    notifyErrorMessage?: string;
  }) => void;
  onStripeOnboardingRequired?: () => void;
  onPublishError?: (message: string) => void;
}

interface TierDraft {
  tierId: string;
  name: string;
  priceInCents: number;
  currency: string;
  soldQuantity: number;
  reservedQuantity: number;
  totalCapacity: string;
  salesDisabled: boolean;
}

function buildTierDrafts(ticketTiers?: TicketTier[]): TierDraft[] {
  const visibleTiers = (ticketTiers || []).filter(
    (t) => !t.isHidden && t.status !== 'HIDDEN'
  );
  return visibleTiers.map((t) => ({
    tierId: t.id,
    name: t.name,
    priceInCents: t.priceInCents,
    currency: t.currency || 'USD',
    soldQuantity: t.soldQuantity || 0,
    reservedQuantity: t.reservedQuantity || 0,
    totalCapacity: String(t.totalCapacity),
    salesDisabled: Boolean(t.salesDisabled) || t.status === 'PAUSED',
  }));
}

export const OpenTicketSalesModal: React.FC<OpenTicketSalesModalProps> = ({
  isOpen,
  onClose,
  event,
  onPublished,
  onStripeOnboardingRequired,
  onPublishError,
}) => {
  const queryClient = useQueryClient();
  const auth = useOptionalAuth();
  const [tierDrafts, setTierDrafts] = useState<TierDraft[]>([]);
  const [notifyAfterPublish, setNotifyAfterPublish] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || !event) {
      return;
    }
    setTierDrafts(buildTierDrafts(event.ticketTiers));
    setNotifyAfterPublish(false);
    setErrorMessage(null);
    // Depend only on modal open state + event.id so parent re-renders or background
    // refetches never wipe unsaved capacity edits or error feedback while dialog is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, event?.id]);

  const publishMutation = useMutation({
    mutationFn: ({
      eventId,
      tierOverrides,
    }: {
      eventId: string;
      tierOverrides?: PublishTierOverrideInput[];
      notifyPreLaunchAfterPublish?: boolean;
    }) =>
      api.organizer.publishEvent(
        eventId,
        tierOverrides && tierOverrides.length > 0 ? { tierOverrides } : undefined
      ),
    onSuccess: async (data, variables) => {
      invalidateEventAvailabilityQueries(queryClient, variables.eventId, data?.event?.slug);
      setErrorMessage(null);

      const publishedMessage =
        data.message || 'Event published to Outside.vip discovery!';

      if (variables.notifyPreLaunchAfterPublish) {
        try {
          const notifyRes = await api.organizer.notifyPreLaunchWaitlist(variables.eventId);
          queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
          queryClient.invalidateQueries({
            queryKey: ['organizer-event', variables.eventId],
          });
          queryClient.invalidateQueries({
            queryKey: ['organizer-pre-launch-waitlist', variables.eventId],
          });
          onClose();
          onPublished?.({
            event: data.event,
            publishedMessage,
            notified: true,
            notifyMessage:
              notifyRes.message ||
              'Event published and launch notification emails queued via EmailOutbox!',
          });
          return;
        } catch (notifyErr: any) {
          queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
          queryClient.invalidateQueries({
            queryKey: ['organizer-event', variables.eventId],
          });
          queryClient.invalidateQueries({
            queryKey: ['organizer-pre-launch-waitlist', variables.eventId],
          });
          onClose();
          onPublished?.({
            event: data.event,
            publishedMessage,
            notified: false,
            notifyErrorMessage: `Event is now published live, but launch notification could not be queued: ${notifyErr?.message || 'Please check the Pre-launch List panel.'}`,
          });
          return;
        }
      }

      onClose();
      onPublished?.({
        event: data.event,
        publishedMessage,
        notified: false,
      });
    },
    onError: (err: any) => {
      const status = err?.statusCode || err?.status;
      if (status === 401) {
        auth?.clearSessionState?.();
        return;
      }
      if (onStripeOnboardingRequired && isStripeOnboardingIncompleteError(err)) {
        onClose();
        onStripeOnboardingRequired();
        return;
      }
      const msg =
        err?.message ||
        'Failed to publish event. Ensure all required fields and ticket tiers are valid.';
      setErrorMessage(msg);
      onPublishError?.(msg);
    },
  });

  if (!isOpen || !event) return null;

  const activeSubscribers = event.preLaunchWaitlistActiveCount ?? 0;
  const canOptIntoLaunchNotify =
    activeSubscribers > 0 &&
    (!event.preLaunchBroadcastStatus ||
      event.preLaunchBroadcastStatus === 'NOT_STARTED');

  const handleClose = () => {
    if (publishMutation.isPending) return;
    setErrorMessage(null);
    onClose();
  };

  const handleConfirm = () => {
    if (publishMutation.isPending) return;

    if (tierDrafts.length === 0) {
      publishMutation.mutate({
        eventId: event.id,
        ...(notifyAfterPublish ? { notifyPreLaunchAfterPublish: true } : {}),
      });
      return;
    }

    const tierOverrides: PublishTierOverrideInput[] = [];
    for (const draft of tierDrafts) {
      const parsedCapacity = Number(draft.totalCapacity);
      const minRequired = Math.max(1, draft.soldQuantity + draft.reservedQuantity);
      if (!Number.isInteger(parsedCapacity) || parsedCapacity < minRequired) {
        setErrorMessage(
          `Capacity for "${draft.name}" must be a whole number of at least ${minRequired}.`
        );
        return;
      }
      tierOverrides.push({
        tierId: draft.tierId,
        totalCapacity: parsedCapacity,
        salesDisabled: draft.salesDisabled,
      });
    }

    setErrorMessage(null);
    publishMutation.mutate({
      eventId: event.id,
      tierOverrides,
      ...(notifyAfterPublish ? { notifyPreLaunchAfterPublish: true } : {}),
    });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="open-ticket-sales-modal-title"
      data-testid="open-ticket-sales-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-950/40 backdrop-blur-sm animate-in fade-in"
    >
      <div className="max-w-lg w-full bg-white dark:bg-[#15171E] border border-stone-200/90 dark:border-[#2A2F3D] rounded-2xl p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-700 dark:bg-indigo-500/15 dark:border-indigo-500/35 dark:text-indigo-300 flex items-center justify-center shrink-0">
              <Ticket className="w-5 h-5" />
            </div>
            <div>
              <h3
                id="open-ticket-sales-modal-title"
                className="font-display font-bold text-base text-stone-900 dark:text-[#F3F1EC]"
              >
                Open Ticket Sales
              </h3>
              <span className="text-[11px] font-mono text-stone-500 dark:text-[#9B958C]">
                {event.title}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={publishMutation.isPending}
            className="text-stone-400 hover:text-stone-700 disabled:opacity-40"
            aria-label="Close Open Ticket Sales dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-stone-600 dark:text-[#CBC6BC] leading-relaxed font-sans">
          Review your ticket tiers before publishing live. Each capacity sets the{' '}
          <strong className="text-stone-900 dark:text-[#F3F1EC]">
            current total maximum sellable capacity
          </strong>{' '}
          for that tier (not an additional release quantity). You can increase capacity or enable
          more tiers anytime after sales open.
        </p>

        {event.seriesId && (
          <div className="p-2.5 rounded-lg bg-blue-50/70 border border-blue-200/80 text-[11px] text-blue-900 font-sans">
            Applies to this event occurrence only. Other occurrences in the series remain unchanged.
          </div>
        )}

        {tierDrafts.length > 0 && (
          <div className="space-y-3">
            {tierDrafts.map((draft, idx) => {
              const committed = draft.soldQuantity + draft.reservedQuantity;
              const minCapacity = Math.max(1, committed);
              return (
                <div
                  key={draft.tierId}
                  className="p-3.5 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-[#FAF8F5] dark:bg-[#191C25] space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-xs text-stone-900 dark:text-[#F3F1EC]">
                        {draft.name}
                      </div>
                      <div className="text-[11px] font-mono text-stone-500">
                        {formatSafePrice(draft.priceInCents, draft.currency)}
                        {committed > 0 ? ` • ${committed} already committed` : ''}
                      </div>
                    </div>

                    <label className="inline-flex items-center gap-2 text-xs font-mono text-stone-700 dark:text-[#CBC6BC] cursor-pointer">
                      <input
                        type="checkbox"
                        data-testid={`open-sales-enabled-${draft.tierId}`}
                        checked={!draft.salesDisabled}
                        onChange={(e) => {
                          const nextDisabled = !e.target.checked;
                          setTierDrafts((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, salesDisabled: nextDisabled } : item
                            )
                          );
                        }}
                        className="rounded border-stone-300 text-stone-900 focus:ring-stone-900"
                      />
                      <span>Open for sales</span>
                    </label>
                  </div>

                  <div>
                    <label
                      htmlFor={`open-sales-capacity-${draft.tierId}`}
                      className="block text-[11px] font-mono uppercase text-stone-600 dark:text-[#9B958C] font-semibold mb-1"
                    >
                      Current Max Sellable Capacity (min {minCapacity})
                    </label>
                    <input
                      id={`open-sales-capacity-${draft.tierId}`}
                      data-testid={`open-sales-capacity-${draft.tierId}`}
                      type="number"
                      min={minCapacity}
                      step={1}
                      value={draft.totalCapacity}
                      onChange={(e) => {
                        const val = e.target.value;
                        setTierDrafts((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, totalCapacity: val } : item
                          )
                        );
                      }}
                      className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-[#12141A] border border-stone-300 dark:border-[#2E3446] text-stone-900 dark:text-[#F3F1EC] text-xs font-mono focus:outline-none focus:border-stone-900"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {canOptIntoLaunchNotify ? (
          <label className="flex items-start gap-2.5 p-3 rounded-xl border border-indigo-200 bg-indigo-50/50 text-xs cursor-pointer">
            <input
              type="checkbox"
              data-testid="open-sales-notify-checkbox"
              checked={notifyAfterPublish}
              onChange={(e) => setNotifyAfterPublish(e.target.checked)}
              className="mt-0.5 rounded border-indigo-300 text-indigo-600 focus:ring-indigo-600"
            />
            <span className="text-indigo-950 leading-relaxed">
              <strong>Also trigger one-time launch notification</strong> for{' '}
              <span data-testid="open-sales-subscriber-count">{activeSubscribers}</span> active
              pre-launch registrant(s) immediately after publishing (or leave unchecked to notify
              later from the Pre-launch List).
            </span>
          </label>
        ) : (
          <div
            data-testid="open-sales-subscriber-summary"
            className="p-3 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-[#FAF8F5] dark:bg-[#191C25] text-xs text-stone-600 dark:text-[#CBC6BC]"
          >
            <strong className="text-stone-900 dark:text-[#F3F1EC]">
              <span data-testid="open-sales-subscriber-count">{activeSubscribers}</span> active
              pre-launch subscriber(s)
            </strong>{' '}
            {event.preLaunchBroadcastStatus && event.preLaunchBroadcastStatus !== 'NOT_STARTED'
              ? '— one-time launch notification has already been initiated for this event.'
              : '— no active pre-launch registrants waiting for launch notification.'}
          </div>
        )}

        {errorMessage && (
          <div
            data-testid="open-sales-error-banner"
            className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span>{errorMessage}</span>
          </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="button"
            data-testid="cancel-open-sales-btn"
            onClick={handleClose}
            disabled={publishMutation.isPending}
            className="px-4 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] text-xs font-mono text-stone-600 hover:text-stone-900 hover:bg-stone-50 transition-colors shadow-2xs disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="confirm-open-sales-btn"
            onClick={handleConfirm}
            disabled={publishMutation.isPending}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs font-mono uppercase tracking-wider transition-colors shadow-xs disabled:opacity-50 cursor-pointer"
          >
            {publishMutation.isPending ? 'Publishing...' : 'Publish & Open Sales'}
          </button>
        </div>
      </div>
    </div>
  );
};
