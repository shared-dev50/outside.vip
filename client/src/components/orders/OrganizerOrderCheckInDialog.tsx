import React, { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, RefreshCw, Ticket, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { OrganizerManualCheckInResult, OrganizerOrderItem } from '../../types';

export interface OrganizerOrderCheckInDisplay {
  eligibleCount: number;
  checkedInCount: number;
  allCheckedIn: boolean;
  canOpenDialog: boolean;
  label: string;
}

/**
 * Formats the Organizer Orders table Check-in column indicator:
 * - 1 eligible ticket, 0 checked in -> "Check in"
 * - 1 eligible ticket, 1 checked in -> "CHECKED IN"
 * - N >= 2 eligible tickets -> "X of N checked in"
 * - Non-completed or 0 eligible tickets -> "—"
 */
export function getOrganizerOrderCheckInDisplay(
  order: OrganizerOrderItem
): OrganizerOrderCheckInDisplay {
  const checkedInCount = order.ticketsSummary?.checkedIn ?? 0;
  const issuedCount =
    order.ticketsSummary !== undefined
      ? order.ticketsSummary.issued
      : order.status === 'COMPLETED'
      ? order.ticketsCount
      : 0;
  const eligibleCount = checkedInCount + issuedCount;

  if (order.status !== 'COMPLETED' || eligibleCount === 0) {
    return {
      eligibleCount: 0,
      checkedInCount,
      allCheckedIn: false,
      canOpenDialog: false,
      label: '—',
    };
  }

  if (eligibleCount === 1) {
    return {
      eligibleCount: 1,
      checkedInCount,
      allCheckedIn: checkedInCount === 1,
      canOpenDialog: true,
      label: checkedInCount === 1 ? 'CHECKED IN' : 'Check in',
    };
  }

  return {
    eligibleCount,
    checkedInCount,
    allCheckedIn: checkedInCount === eligibleCount,
    canOpenDialog: true,
    label: `${checkedInCount} of ${eligibleCount} checked in`,
  };
}

function ticketStatusStyle(status: string): { label: string; className: string } {
  switch (status) {
    case 'CHECKED_IN':
      return {
        label: 'CHECKED IN',
        className:
          'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800/60',
      };
    case 'ISSUED':
      return {
        label: 'Not Checked In',
        className:
          'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800/60',
      };
    case 'REFUND_PENDING':
      return {
        label: 'Refund Pending',
        className:
          'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800/60',
      };
    case 'REFUNDED':
      return {
        label: 'Refunded',
        className:
          'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800/60',
      };
    case 'CANCELLED':
      return {
        label: 'Cancelled',
        className:
          'bg-stone-100 text-stone-700 border-stone-300 dark:bg-[#1E222D] dark:text-[#958F86] dark:border-[#2E3446]',
      };
    default:
      return {
        label: status,
        className:
          'bg-stone-100 text-stone-700 border-stone-200 dark:bg-[#1E222D] dark:text-[#CBC6BC] dark:border-[#2E3446]',
      };
  }
}

export interface OrganizerOrderCheckInDialogProps {
  order: OrganizerOrderItem;
  isRefreshingOrder?: boolean;
  onClose: () => void;
  onTicketCheckedIn: (result: OrganizerManualCheckInResult) => void;
  onRefreshOrder: () => void;
}

export const OrganizerOrderCheckInDialog: React.FC<OrganizerOrderCheckInDialogProps> = ({
  order,
  isRefreshingOrder = false,
  onClose,
  onTicketCheckedIn,
  onRefreshOrder,
}) => {
  const [pendingTicketId, setPendingTicketId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  // Server-confirmed ticket states only (never written optimistically)
  const [confirmedTickets, setConfirmedTickets] = useState<
    Record<string, { status: 'CHECKED_IN'; checkedInAt: string | null }>
  >({});

  useEffect(() => {
    setPendingTicketId(null);
    setErrorMessage(null);
    setSuccessMessage(null);
    setConfirmedTickets({});
  }, [order.id]);

  const rawTickets = order.tickets ?? [];
  const resolvedTickets = rawTickets.map((t) => {
    const confirmed = confirmedTickets[t.id];
    if (confirmed) {
      return {
        ...t,
        status: confirmed.status,
        checkedInAt: confirmed.checkedInAt,
      };
    }
    return t;
  });

  const checkedInCount = resolvedTickets.filter((t) => t.status === 'CHECKED_IN').length;
  const eligibleCount = resolvedTickets.filter(
    (t) => t.status === 'ISSUED' || t.status === 'CHECKED_IN'
  ).length;

  const handleCheckInTicket = async (ticketId: string, ticketIndex: number) => {
    if (pendingTicketId !== null) return;
    setPendingTicketId(ticketId);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      // Wait for authoritative server confirmation (no optimistic check-in)
      const res = await api.organizer.checkInOrderTicket(order.id, ticketId);
      setConfirmedTickets((prev) => ({
        ...prev,
        [ticketId]: {
          status: 'CHECKED_IN',
          checkedInAt: res.ticket.checkedInAt,
        },
      }));
      setSuccessMessage(`Ticket #${ticketIndex + 1} (${res.ticket.tierName}) checked in.`);
      onTicketCheckedIn(res);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to check in this ticket. Please try again.';
      setErrorMessage(msg);
      // Sync order state in case Door Scanner or a refund updated the ticket concurrently
      onRefreshOrder();
    } finally {
      setPendingTicketId(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Check-in tickets for order ${order.orderNumber}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] shadow-xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-stone-200 dark:border-[#2A2F3D] flex items-start justify-between gap-3 bg-stone-50/70 dark:bg-[#1A1D26]">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              <Ticket className="w-4 h-4 text-stone-600 dark:text-[#CBC6BC] shrink-0" />
              <h3 className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC] truncate">
                Order Check-In · <span className="font-mono">#{order.orderNumber}</span>
              </h3>
            </div>
            <p className="text-xs text-stone-600 dark:text-[#958F86] truncate">
              {order.event.title} · {checkedInCount} of {eligibleCount} checked in
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onRefreshOrder}
              disabled={isRefreshingOrder || pendingTicketId !== null}
              aria-label="Refresh ticket status"
              className="p-1.5 rounded-lg border border-stone-200 dark:border-[#2A2F3D] text-stone-600 dark:text-[#CBC6BC] hover:bg-stone-100 dark:hover:bg-[#1F232D] disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingOrder ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close check-in dialog"
              className="p-1.5 rounded-lg text-stone-500 hover:bg-stone-100 dark:hover:bg-[#1F232D]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
          {errorMessage && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 dark:border-rose-800/60 bg-rose-50/70 dark:bg-rose-950/30 p-3 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
          )}

          {successMessage && (
            <div
              role="status"
              className="rounded-lg border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-3 text-xs text-emerald-900 dark:text-emerald-200 flex items-start gap-2"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{successMessage}</span>
            </div>
          )}

          {resolvedTickets.length === 0 ? (
            <p className="text-xs text-stone-500 dark:text-[#958F86] text-center py-6">
              No individual tickets are associated with this order.
            </p>
          ) : (
            <ul className="divide-y divide-stone-200 dark:divide-[#242834] border border-stone-200 dark:border-[#2A2F3D] rounded-xl overflow-hidden">
              {resolvedTickets.map((ticket, index) => {
                const isCheckedIn = ticket.status === 'CHECKED_IN';
                const canCheckIn = order.status === 'COMPLETED' && ticket.status === 'ISSUED';
                const isSubmittingThis = pendingTicketId === ticket.id;
                const badge = ticketStatusStyle(ticket.status);

                return (
                  <li
                    key={ticket.id}
                    data-ticket-id={ticket.id}
                    className="p-3.5 bg-white dark:bg-[#101218] flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-stone-900 dark:text-[#F3F1EC]">
                          Ticket #{index + 1} — {ticket.tierName}
                        </span>
                        <span className="font-mono text-[11px] text-stone-500 dark:text-[#958F86]">
                          #{ticket.ticketCode}
                        </span>
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      </div>

                      {isCheckedIn && ticket.checkedInAt && (
                        <div className="text-[11px] text-emerald-700 dark:text-emerald-300 flex items-center gap-1">
                          <Clock className="w-3 h-3 shrink-0" />
                          <span>Checked in {new Date(ticket.checkedInAt).toLocaleString()}</span>
                        </div>
                      )}

                      {!isCheckedIn && !canCheckIn && (
                        <p className="text-[11px] text-stone-500 dark:text-[#958F86]">
                          Not eligible for check-in.
                        </p>
                      )}
                    </div>

                    <div className="shrink-0">
                      {isCheckedIn ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800/60">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>CHECKED IN</span>
                        </span>
                      ) : canCheckIn ? (
                        <button
                          type="button"
                          onClick={() => void handleCheckInTicket(ticket.id, index)}
                          disabled={pendingTicketId !== null}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-xs font-semibold disabled:opacity-50 transition-colors"
                        >
                          {isSubmittingThis ? 'Checking in...' : 'Check in'}
                        </button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-stone-200 dark:border-[#2A2F3D] bg-stone-50/70 dark:bg-[#1A1D26] flex items-center justify-between gap-3">
          <p className="text-[11px] text-stone-500 dark:text-[#958F86]">
            Synced with Door Scanner · Individual tickets can be checked in separately.
          </p>
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] text-xs font-semibold text-stone-700 dark:text-[#CBC6BC] hover:bg-stone-100 dark:hover:bg-[#1F232D]"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
