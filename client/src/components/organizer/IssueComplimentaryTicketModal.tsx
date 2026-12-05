import React, { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Gift,
  Info,
  Loader2,
  Mail,
  Ticket as TicketIcon,
  User as UserIcon,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import { invalidateEventAvailabilityQueries } from '../../lib/queryCache';
import {
  IssueComplimentaryTicketsResult,
  OrganizerEventItem,
  TicketTier,
} from '../../types';

export const COMPLIMENTARY_REASON_PRESETS = [
  'Sponsor',
  'VIP',
  'Performer',
  'Press',
  'Partner',
  'Other',
] as const;

export type ComplimentaryReasonPreset = (typeof COMPLIMENTARY_REASON_PRESETS)[number];

const MAX_COMPLIMENTARY_QUANTITY = 10;
const MAX_COMPLIMENTARY_REASON_LEN = 120;
const MIN_COMPLIMENTARY_REASON_LEN = 2;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function computeTierRemainingCapacity(
  tier: Pick<TicketTier, 'totalCapacity' | 'soldQuantity' | 'reservedQuantity'>
): number {
  const total = Math.max(0, tier.totalCapacity ?? 0);
  const sold = Math.max(0, tier.soldQuantity ?? 0);
  const reserved = Math.max(0, tier.reservedQuantity ?? 0);
  return Math.max(0, total - sold - reserved);
}

export function formatTierFaceValue(cents: number, currency: string): string {
  if (cents <= 0) return 'Free ($0.00)';
  const code = (currency || 'USD').toUpperCase();
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${code}`;
  }
}

function createAttemptIdempotencyKey(eventId: string): string {
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `comp-ui-${eventId}-${suffix}`;
}

export interface IssueComplimentaryTicketModalProps {
  isOpen: boolean;
  onClose: () => void;
  event: OrganizerEventItem | null;
  onIssued?: (result: IssueComplimentaryTicketsResult) => void;
}

export const IssueComplimentaryTicketModal: React.FC<IssueComplimentaryTicketModalProps> = ({
  isOpen,
  onClose,
  event,
  onIssued,
}) => {
  const queryClient = useQueryClient();

  const [selectedTierId, setSelectedTierId] = useState<string>('');
  const [recipientName, setRecipientName] = useState<string>('');
  const [recipientEmail, setRecipientEmail] = useState<string>('');
  const [reasonPreset, setReasonPreset] = useState<ComplimentaryReasonPreset>('VIP');
  const [customReason, setCustomReason] = useState<string>('');
  const [quantity, setQuantity] = useState<number>(1);
  const [formError, setFormError] = useState<string | null>(null);
  const [issuedResult, setIssuedResult] = useState<IssueComplimentaryTicketsResult | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string>('');

  const eventId = event?.id || '';

  useEffect(() => {
    if (isOpen && eventId) {
      setSelectedTierId('');
      setRecipientName('');
      setRecipientEmail('');
      setReasonPreset('VIP');
      setCustomReason('');
      setQuantity(1);
      setFormError(null);
      setIssuedResult(null);
      setIdempotencyKey(createAttemptIdempotencyKey(eventId));
    }
  }, [isOpen, eventId]);

  const {
    data: eventDetailData,
    isLoading: isLoadingEvent,
    error: eventLoadError,
    refetch: refetchEvent,
  } = useQuery({
    queryKey: ['organizer-event', eventId],
    queryFn: () => api.organizer.getEvent(eventId),
    enabled: Boolean(isOpen && eventId),
  });

  const eligibleTiers = useMemo(() => {
    const rawTiers = eventDetailData?.event?.ticketTiers ?? event?.ticketTiers ?? [];
    return rawTiers.filter(
      (tier) =>
        tier.status === 'ACTIVE' || tier.status === 'HIDDEN' || tier.status === 'PAUSED'
    );
  }, [eventDetailData, event?.ticketTiers]);

  useEffect(() => {
    if (eligibleTiers.length === 0) {
      if (selectedTierId) setSelectedTierId('');
      return;
    }
    if (!eligibleTiers.some((t) => t.id === selectedTierId)) {
      const preferred =
        eligibleTiers.find((t) => computeTierRemainingCapacity(t) > 0) || eligibleTiers[0];
      setSelectedTierId(preferred.id);
    }
  }, [eligibleTiers, selectedTierId]);

  const selectedTier = useMemo(
    () => eligibleTiers.find((t) => t.id === selectedTierId) || null,
    [eligibleTiers, selectedTierId]
  );

  const remainingCapacity = selectedTier ? computeTierRemainingCapacity(selectedTier) : 0;

  const resolvedReason = useMemo(() => {
    return reasonPreset === 'Other' ? customReason.trim() : reasonPreset;
  }, [reasonPreset, customReason]);

  const rotateKeyForNewInput = () => {
    if (eventId) {
      setIdempotencyKey(createAttemptIdempotencyKey(eventId));
    }
  };

  const issueMutation = useMutation({
    mutationFn: async () => {
      if (!eventId) {
        throw new Error('No event selected.');
      }
      return api.organizer.issueComplimentaryTickets(eventId, {
        ticketTierId: selectedTierId,
        recipientName: recipientName.trim(),
        recipientEmail: recipientEmail.trim().toLowerCase(),
        complimentaryNote: resolvedReason,
        quantity,
        idempotencyKey,
      });
    },
    onSuccess: async (result) => {
      setFormError(null);
      setIssuedResult(result);
      invalidateEventAvailabilityQueries(queryClient, eventId, event?.slug);
      await queryClient.invalidateQueries({ queryKey: ['organizer-orders'] });
      onIssued?.(result);
    },
    onError: (err: any) => {
      const baseMsg =
        err?.message ||
        'Unable to issue complimentary tickets. Check your connection and retry to safely replay without duplicating tickets.';
      if (err?.statusCode === 429 && typeof err?.retryAfter === 'number') {
        setFormError(`${baseMsg} Please wait ~${err.retryAfter}s before retrying.`);
      } else {
        setFormError(baseMsg);
      }
    },
  });

  if (!isOpen || !event) return null;

  const validateClientInputs = (): string | null => {
    if (!selectedTier) {
      return 'Please select an eligible ticket tier.';
    }
    if (!recipientName.trim()) {
      return 'Recipient name is required.';
    }
    if (recipientName.trim().length > 120) {
      return 'Recipient name must be 120 characters or fewer.';
    }
    const cleanEmail = recipientEmail.trim().toLowerCase();
    if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail) || cleanEmail.length > 254) {
      return 'Please enter a valid recipient email address.';
    }
    if (resolvedReason.length < MIN_COMPLIMENTARY_REASON_LEN) {
      return `Complimentary reason must be at least ${MIN_COMPLIMENTARY_REASON_LEN} characters.`;
    }
    if (resolvedReason.length > MAX_COMPLIMENTARY_REASON_LEN) {
      return `Complimentary reason must be ${MAX_COMPLIMENTARY_REASON_LEN} characters or fewer.`;
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_COMPLIMENTARY_QUANTITY) {
      return `Quantity must be a whole number between 1 and ${MAX_COMPLIMENTARY_QUANTITY}.`;
    }
    if (remainingCapacity < quantity) {
      return `Insufficient remaining capacity on '${selectedTier.name}' (${remainingCapacity} left, ${quantity} requested).`;
    }
    return null;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (issueMutation.isPending) return;

    const validationError = validateClientInputs();
    if (validationError) {
      setFormError(validationError);
      return;
    }

    setFormError(null);
    issueMutation.mutate();
  };

  const handleIssueAnother = () => {
    setIssuedResult(null);
    setRecipientName('');
    setRecipientEmail('');
    setReasonPreset('VIP');
    setCustomReason('');
    setQuantity(1);
    setFormError(null);
    setIdempotencyKey(createAttemptIdempotencyKey(event.id));
  };

  const insufficientCapacity = Boolean(selectedTier) && remainingCapacity < quantity;
  const maxSelectableQty = Math.min(
    MAX_COMPLIMENTARY_QUANTITY,
    Math.max(1, remainingCapacity || MAX_COMPLIMENTARY_QUANTITY)
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="issue-comp-modal-title"
      onClick={() => {
        if (!issueMutation.isPending) onClose();
      }}
    >
      <div
        className="bg-white dark:bg-[#15171E] border border-stone-200 dark:border-[#2A2F3D] rounded-2xl shadow-2xl w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-stone-200 dark:border-[#2A2F3D] flex items-start justify-between gap-4 shrink-0">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-500/15 border border-indigo-200 dark:border-indigo-500/35 flex items-center justify-center shrink-0">
              <Gift className="w-5 h-5 text-indigo-700 dark:text-indigo-300" />
            </div>
            <div>
              <h2
                id="issue-comp-modal-title"
                className="font-display font-extrabold text-lg text-stone-900 dark:text-[#F3F1EC] tracking-tight"
              >
                Issue Complimentary Ticket
              </h2>
              <p className="text-xs text-stone-500 dark:text-[#9B958C] mt-0.5">
                {event.title} · Recipient pays <strong className="text-stone-900 dark:text-[#F3F1EC]">$0.00</strong>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={issueMutation.isPending}
            className="p-2 rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-900 dark:text-[#9B958C] dark:hover:bg-[#242834] dark:hover:text-[#F3F1EC] transition-colors disabled:opacity-40"
            aria-label="Close issue complimentary ticket modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto flex-1 space-y-5">
          {issuedResult ? (
            <div className="space-y-5">
              <div
                role="status"
                className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 text-emerald-900 dark:text-emerald-200 space-y-2"
              >
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>
                    {issuedResult.replayed
                      ? 'Existing complimentary issuance confirmed'
                      : `Issued ${issuedResult.tickets.length} complimentary ${issuedResult.tickets.length === 1 ? 'ticket' : 'tickets'}`}
                  </span>
                </div>
                <p className="text-xs leading-relaxed">
                  <strong>{issuedResult.order.recipientName}</strong> ({issuedResult.order.recipientEmail}) will receive their complimentary ticket{issuedResult.tickets.length === 1 ? '' : 's'} and QR pass link by email.
                </p>
              </div>

              <div className="bg-stone-50 dark:bg-[#191C24] border border-stone-200 dark:border-[#2A2F3D] rounded-xl p-4 text-xs space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-stone-200 dark:border-[#2A2F3D]">
                  <span className="font-mono font-bold text-stone-900 dark:text-[#F3F1EC]">
                    Order #{issuedResult.order.orderNumber}
                  </span>
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-indigo-50 text-indigo-800 border border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/35">
                    Complimentary · $0.00
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-stone-600 dark:text-[#CBC6BC]">
                  <div>
                    Tier: <strong className="text-stone-900 dark:text-[#F3F1EC]">{issuedResult.order.ticketTierName}</strong>
                  </div>
                  <div>
                    Reason: <strong className="text-stone-900 dark:text-[#F3F1EC]">{issuedResult.order.complimentaryNote || 'Complimentary'}</strong>
                  </div>
                </div>
                <div className="space-y-1.5 pt-1">
                  <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#9B958C]">
                    Issued Ticket Pass{issuedResult.tickets.length === 1 ? '' : 'es'}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {issuedResult.tickets.map((t) => (
                      <span
                        key={t.id}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-[#12141A] border border-stone-200 dark:border-[#2E3446] font-mono text-[11px] text-stone-800 dark:text-[#F3F1EC]"
                      >
                        <TicketIcon className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
                        #{t.ticketCode} · {t.status}
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={handleIssueAnother}
                  className="px-4 py-2 rounded-xl border border-stone-300 dark:border-[#3A4154] bg-white hover:bg-stone-50 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-800 dark:text-[#F3F1EC] text-xs font-semibold transition-colors"
                >
                  Issue Another Ticket
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-xs font-semibold transition-colors"
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} noValidate className="space-y-5">
              {/* Event Fixed Context */}
              <div className="p-3.5 rounded-xl bg-[#FAF8F5] dark:bg-[#191C24] border border-stone-200 dark:border-[#2A2F3D] text-xs">
                <span className="font-mono uppercase tracking-wider text-[10px] font-semibold text-stone-500 dark:text-[#9B958C] block">
                  Selected Event
                </span>
                <span className="font-bold text-stone-900 dark:text-[#F3F1EC] text-sm mt-0.5 block">
                  {event.title}
                </span>
              </div>

              {eventLoadError && eligibleTiers.length === 0 && (
                <div
                  role="alert"
                  className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center justify-between gap-3"
                >
                  <span>{(eventLoadError as any)?.message || 'Failed to load ticket tiers.'}</span>
                  <button
                    type="button"
                    onClick={() => refetchEvent()}
                    className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 font-semibold text-rose-700 hover:bg-rose-100 shrink-0"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Ticket Tier Selector */}
              <div className="space-y-1.5">
                <label
                  htmlFor="comp-ticket-tier"
                  className="block text-xs font-semibold text-stone-800 dark:text-[#E5E0D6]"
                >
                  Ticket Tier
                </label>
                {isLoadingEvent && eligibleTiers.length === 0 ? (
                  <div className="flex items-center gap-2 text-xs text-stone-500 py-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Loading event ticket tiers...
                  </div>
                ) : eligibleTiers.length === 0 ? (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs">
                    No eligible ticket tiers are available for complimentary issuance on this event.
                  </div>
                ) : (
                  <select
                    id="comp-ticket-tier"
                    value={selectedTierId}
                    onChange={(e) => {
                      setSelectedTierId(e.target.value);
                      setFormError(null);
                      rotateKeyForNewInput();
                    }}
                    disabled={issueMutation.isPending}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs sm:text-sm focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499]"
                  >
                    {eligibleTiers.map((tier) => {
                      const rem = computeTierRemainingCapacity(tier);
                      const statusNote =
                        tier.status === 'HIDDEN'
                          ? ' [Hidden]'
                          : tier.status === 'PAUSED'
                          ? ' [Paused]'
                          : '';
                      const faceValue = formatTierFaceValue(tier.priceInCents, tier.currency);
                      return (
                        <option key={tier.id} value={tier.id}>
                          {tier.name}
                          {statusNote} — Face value {faceValue} — {rem} left
                        </option>
                      );
                    })}
                  </select>
                )}
                <p className="text-[11px] text-stone-500 dark:text-[#9B958C] flex items-start gap-1.5">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-stone-400" />
                  <span>
                    Face value is informational only — the recipient pays <strong>$0.00</strong>. Hidden and paused tiers can be issued without changing public tier visibility or pricing.
                  </span>
                </p>
              </div>

              {/* Recipient Details */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="comp-recipient-name"
                    className="block text-xs font-semibold text-stone-800 dark:text-[#E5E0D6]"
                  >
                    Recipient Name
                  </label>
                  <div className="relative">
                    <UserIcon className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      id="comp-recipient-name"
                      type="text"
                      required
                      maxLength={120}
                      value={recipientName}
                      onChange={(e) => {
                        setRecipientName(e.target.value);
                        setFormError(null);
                        rotateKeyForNewInput();
                      }}
                      disabled={issueMutation.isPending}
                      placeholder="e.g. Jordan Rivera"
                      className="w-full pl-9 pr-3 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs sm:text-sm focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499]"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="comp-recipient-email"
                    className="block text-xs font-semibold text-stone-800 dark:text-[#E5E0D6]"
                  >
                    Recipient Email
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      id="comp-recipient-email"
                      type="email"
                      required
                      maxLength={254}
                      value={recipientEmail}
                      onChange={(e) => {
                        setRecipientEmail(e.target.value);
                        setFormError(null);
                        rotateKeyForNewInput();
                      }}
                      disabled={issueMutation.isPending}
                      placeholder="jordan@example.com"
                      className="w-full pl-9 pr-3 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs sm:text-sm focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499]"
                    />
                  </div>
                </div>
              </div>

              {/* Reason & Quantity */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="sm:col-span-2 space-y-1.5">
                  <label
                    htmlFor="comp-reason-preset"
                    className="block text-xs font-semibold text-stone-800 dark:text-[#E5E0D6]"
                  >
                    Complimentary Reason
                  </label>
                  <select
                    id="comp-reason-preset"
                    value={reasonPreset}
                    onChange={(e) => {
                      setReasonPreset(e.target.value as ComplimentaryReasonPreset);
                      setFormError(null);
                      rotateKeyForNewInput();
                    }}
                    disabled={issueMutation.isPending}
                    className="w-full px-3.5 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs sm:text-sm focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499]"
                  >
                    {COMPLIMENTARY_REASON_PRESETS.map((preset) => (
                      <option key={preset} value={preset}>
                        {preset}
                      </option>
                    ))}
                  </select>

                  {reasonPreset === 'Other' && (
                    <div className="space-y-1 pt-1">
                      <input
                        id="comp-custom-reason"
                        type="text"
                        required
                        minLength={MIN_COMPLIMENTARY_REASON_LEN}
                        maxLength={MAX_COMPLIMENTARY_REASON_LEN}
                        value={customReason}
                        onChange={(e) => {
                          setCustomReason(e.target.value);
                          setFormError(null);
                          rotateKeyForNewInput();
                        }}
                        disabled={issueMutation.isPending}
                        placeholder="Enter custom complimentary reason (2-120 chars)"
                        aria-label="Custom complimentary reason"
                        className="w-full px-3.5 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs sm:text-sm focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499]"
                      />
                      <div className="text-[11px] text-stone-400 text-right font-mono">
                        {customReason.trim().length}/{MAX_COMPLIMENTARY_REASON_LEN}
                      </div>
                    </div>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="comp-quantity"
                    className="block text-xs font-semibold text-stone-800 dark:text-[#E5E0D6]"
                  >
                    Quantity (max {MAX_COMPLIMENTARY_QUANTITY})
                  </label>
                  <input
                    id="comp-quantity"
                    type="number"
                    min={1}
                    max={MAX_COMPLIMENTARY_QUANTITY}
                    step={1}
                    value={quantity}
                    onChange={(e) => {
                      const raw = parseInt(e.target.value, 10);
                      setQuantity(Number.isFinite(raw) ? raw : 1);
                      setFormError(null);
                      rotateKeyForNewInput();
                    }}
                    disabled={issueMutation.isPending}
                    className="w-full px-3.5 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs sm:text-sm font-mono focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499]"
                  />
                  <p className="text-[11px] text-stone-500 dark:text-[#9B958C]">
                    All {quantity || 1} {(quantity || 1) === 1 ? 'ticket goes' : 'tickets go'} to this recipient (max {maxSelectableQty}).
                  </p>
                </div>
              </div>

              {insufficientCapacity && selectedTier && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                  <span>
                    Not enough capacity remaining on <strong>{selectedTier.name}</strong> ({remainingCapacity} remaining, {quantity} requested).
                  </span>
                </div>
              )}

              {formError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                  <span>{formError}</span>
                </div>
              )}

              {/* Pre-Submission Summary */}
              {selectedTier && (
                <div
                  aria-label="Complimentary issuance summary"
                  className="bg-stone-50 dark:bg-[#191C24] border border-stone-200 dark:border-[#2A2F3D] rounded-xl p-4 text-xs space-y-2"
                >
                  <div className="text-[11px] font-mono uppercase tracking-wider font-semibold text-stone-500 dark:text-[#9B958C]">
                    Confirmation Summary
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-1.5 gap-x-4 text-stone-700 dark:text-[#CBC6BC]">
                    <div>
                      Event: <strong className="text-stone-900 dark:text-[#F3F1EC]">{event.title}</strong>
                    </div>
                    <div>
                      Tier: <strong className="text-stone-900 dark:text-[#F3F1EC]">{selectedTier.name}</strong>
                    </div>
                    <div>
                      Recipient:{' '}
                      <strong className="text-stone-900 dark:text-[#F3F1EC]">
                        {recipientName.trim() || '—'}
                      </strong>
                      {recipientEmail.trim() ? ` (${recipientEmail.trim().toLowerCase()})` : ''}
                    </div>
                    <div>
                      Quantity:{' '}
                      <strong className="text-stone-900 dark:text-[#F3F1EC] font-mono">
                        {quantity}
                      </strong>
                    </div>
                    <div>
                      Face value:{' '}
                      <strong className="text-stone-900 dark:text-[#F3F1EC]">
                        {formatTierFaceValue(selectedTier.priceInCents, selectedTier.currency)}
                      </strong>
                    </div>
                    <div>
                      Amount charged:{' '}
                      <strong className="text-emerald-700 dark:text-emerald-400 font-mono">
                        $0.00
                      </strong>
                    </div>
                  </div>
                </div>
              )}

              {/* Footer Actions */}
              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-stone-200 dark:border-[#2A2F3D]">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={issueMutation.isPending}
                  className="px-4 py-2 rounded-xl border border-stone-300 dark:border-[#3A4154] bg-white hover:bg-stone-50 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-700 dark:text-[#CBC6BC] text-xs font-semibold transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    issueMutation.isPending ||
                    eligibleTiers.length === 0 ||
                    !selectedTier ||
                    insufficientCapacity
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-xs font-semibold transition-colors disabled:opacity-45 disabled:pointer-events-none"
                >
                  {issueMutation.isPending ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Issuing Tickets...</span>
                    </>
                  ) : (
                    <>
                      <Gift className="w-3.5 h-3.5" />
                      <span>Issue Complimentary Ticket</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
