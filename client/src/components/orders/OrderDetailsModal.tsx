import React, { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import QRCode from 'qrcode';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  Gift,
  Info,
  Loader2,
  Mail,
  Phone,
  QrCode,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Ticket as TicketIcon,
  User as UserIcon,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import { useOptionalAuth } from '../../context/AuthContext';
import {
  OrderRefundStatus,
  OrderStatus,
  OrganizerOrderItem,
  OrganizerRecoveryTicket,
  RefundSummaryTicket,
  TicketStatus,
} from '../../types';

const TicketQrPreview: React.FC<{ token: string; size?: number }> = ({ token, size = 96 }) => {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!token) return;
    QRCode.toDataURL(token, {
      margin: 1,
      errorCorrectionLevel: 'M',
      width: size * 2,
      color: {
        dark: '#111827',
        light: '#FFFFFF',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl(null);
      });
    return () => {
      active = false;
    };
  }, [token, size]);

  if (!qrDataUrl) {
    return (
      <div className="w-24 h-24 rounded-lg bg-stone-100 border border-stone-200 flex items-center justify-center text-[10px] font-mono text-stone-400">
        Loading QR...
      </div>
    );
  }

  return (
    <img
      src={qrDataUrl}
      alt="Ticket QR code"
      className="w-24 h-24 rounded-lg bg-white border border-stone-200 p-1"
    />
  );
};

interface OrderDetailsModalProps {
  order: OrganizerOrderItem;
  onClose: () => void;
  onStartRefund: (orderId: string) => void;
}

function formatMoney(cents: number, currency: string): string {
  const code = (currency || 'USD').toUpperCase();
  if (cents === 0) return 'FREE';
  return `${(cents / 100).toFixed(2)} ${code}`;
}

function formatCentsExact(cents: number, currency: string): string {
  const code = (currency || 'USD').toUpperCase();
  return `${(cents / 100).toFixed(2)} ${code}`;
}

function formatComplimentaryAmount(currency: string): string {
  const code = (currency || 'USD').toUpperCase();
  return code === 'USD' ? '$0.00' : `0.00 ${code}`;
}

function orderStatusMeta(
  status: OrderStatus,
  options?: { isComplimentary?: boolean; isFree?: boolean }
): { label: string; className: string } {
  if (options?.isComplimentary) {
    if (status === 'CANCELLED') {
      return { label: 'Cancelled', className: 'bg-stone-100 text-stone-700 border-stone-300' };
    }
    return {
      label: 'Complimentary',
      className: 'bg-indigo-50 text-indigo-800 border-indigo-200',
    };
  }

  switch (status) {
    case 'COMPLETED':
      if (options?.isFree) {
        return { label: 'Free', className: 'bg-sky-50 text-sky-800 border-sky-200' };
      }
      return { label: 'Paid', className: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case 'PENDING':
      return { label: 'Pending Payment', className: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'REFUNDED':
      return { label: 'Refunded', className: 'bg-rose-50 text-rose-800 border-rose-200' };
    case 'CANCELLED':
      return { label: 'Cancelled', className: 'bg-stone-100 text-stone-700 border-stone-300' };
    case 'EXPIRED':
      return { label: 'Expired', className: 'bg-stone-100 text-stone-600 border-stone-200' };
    default:
      return { label: status, className: 'bg-stone-100 text-stone-700 border-stone-200' };
  }
}

function ticketStatusMeta(status: TicketStatus): { label: string; className: string } {
  switch (status) {
    case 'ISSUED':
      return { label: 'Issued', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
    case 'CHECKED_IN':
      return { label: 'Checked In', className: 'bg-sky-50 text-sky-700 border-sky-200' };
    case 'REFUND_PENDING':
      return { label: 'Refund Pending', className: 'bg-amber-50 text-amber-800 border-amber-300' };
    case 'REFUNDED':
      return { label: 'Refunded', className: 'bg-rose-50 text-rose-700 border-rose-200' };
    case 'CANCELLED':
      return { label: 'Cancelled', className: 'bg-stone-100 text-stone-700 border-stone-300' };
    default:
      return { label: status, className: 'bg-stone-100 text-stone-700 border-stone-200' };
  }
}

function refundStatusMeta(status: OrderRefundStatus): { label: string; className: string } {
  switch (status) {
    case 'SUCCEEDED':
      return { label: 'Succeeded', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
    case 'PENDING':
      return { label: 'Queued', className: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'PROCESSING':
    case 'STRIPE_PENDING':
      return { label: 'Stripe Pending', className: 'bg-sky-50 text-sky-700 border-sky-200' };
    case 'MANUAL_REVIEW_REQUIRED':
      return { label: 'Manual Review', className: 'bg-rose-50 text-rose-700 border-rose-300' };
    case 'MANUALLY_RESOLVED':
      return { label: 'Resolved', className: 'bg-stone-100 text-stone-700 border-stone-300' };
    case 'CANCELLED':
      return { label: 'Cancelled', className: 'bg-stone-100 text-stone-600 border-stone-300' };
    default:
      return { label: status, className: 'bg-stone-100 text-stone-700 border-stone-200' };
  }
}

export const OrderDetailsModal: React.FC<OrderDetailsModalProps> = ({
  order,
  onClose,
  onStartRefund,
}) => {
  const auth = useOptionalAuth();
  const currentUserId = auth?.user?.id ?? null;
  const canManageRefunds = Boolean(order.canManageRefunds);

  const [isResendingAll, setIsResendingAll] = useState(false);
  const [resendingTicketId, setResendingTicketId] = useState<string | null>(null);
  const [downloadingTicketId, setDownloadingTicketId] = useState<string | null>(null);
  const [expandedQrTicketId, setExpandedQrTicketId] = useState<string | null>(null);
  const [recoveryFeedback, setRecoveryFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const {
    data: recoveryTicketsData,
    isLoading: isLoadingRecoveryTickets,
    error: recoveryTicketsError,
    refetch: refetchRecoveryTickets,
  } = useQuery({
    queryKey: ['order-recovery-tickets', order.id],
    queryFn: () => api.organizer.getOrderTickets(order.id),
    retry: false,
  });

  const {
    data: refundSummary,
    isLoading: isLoadingRefundSummary,
    error: refundSummaryError,
    refetch: refetchSummary,
  } = useQuery({
    queryKey: ['order-refund-summary', order.id],
    queryFn: () => api.organizer.getOrderRefunds(order.id),
    enabled: canManageRefunds,
    retry: false,
  });

  const createRequestKey = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const handleResendAllTickets = async () => {
    setRecoveryFeedback(null);
    setIsResendingAll(true);
    try {
      const res = await api.organizer.resendOrderTickets(order.id, createRequestKey());
      setRecoveryFeedback({
        type: 'success',
        message: `Sent ${res.resentTicketCount} ${res.resentTicketCount === 1 ? 'ticket' : 'tickets'} to ${res.recipientEmail}.`,
      });
    } catch (err: any) {
      setRecoveryFeedback({
        type: 'error',
        message: err?.message || 'Failed to resend tickets. Please try again.',
      });
    } finally {
      setIsResendingAll(false);
    }
  };

  const handleResendSingleTicket = async (ticket: OrganizerRecoveryTicket) => {
    setRecoveryFeedback(null);
    setResendingTicketId(ticket.id);
    try {
      const res = await api.organizer.resendSingleTicket(order.id, ticket.id, createRequestKey());
      setRecoveryFeedback({
        type: 'success',
        message: `Sent ticket #${ticket.ticketCode} to ${res.recipientEmail}.`,
      });
    } catch (err: any) {
      setRecoveryFeedback({
        type: 'error',
        message: err?.message || `Failed to resend ticket #${ticket.ticketCode}. Please try again.`,
      });
    } finally {
      setResendingTicketId(null);
    }
  };

  const handleDownloadTicketPdf = async (ticket: OrganizerRecoveryTicket) => {
    setRecoveryFeedback(null);
    setDownloadingTicketId(ticket.id);
    try {
      await api.orders.downloadTicketsPdf(order.orderNumber, null, ticket.id);
    } catch (err: any) {
      setRecoveryFeedback({
        type: 'error',
        message: err?.message || `Failed to download PDF for ticket #${ticket.ticketCode}.`,
      });
    } finally {
      setDownloadingTicketId(null);
    }
  };

  const refundTicketById = useMemo(() => {
    const map = new Map<string, RefundSummaryTicket>();
    for (const t of refundSummary?.tickets || []) {
      map.set(t.id, t);
    }
    return map;
  }, [refundSummary]);

  const effectiveStatus = refundSummary?.order.status ?? order.status;
  const currency = (refundSummary?.order.currency ?? order.currency ?? 'USD').toUpperCase();
  const totalInCents = refundSummary?.order.totalInCents ?? order.totalInCents;
  const refundedInCents =
    refundSummary?.order.refundedAmountInCents ?? order.refundedAmountInCents ?? 0;
  const pendingRefundInCents =
    refundSummary?.order.pendingRefundAmountInCents ?? order.pendingRefundAmountInCents ?? 0;
  const remainingRefundableInCents =
    refundSummary?.order.remainingRefundableInCents ??
    Math.max(0, totalInCents - refundedInCents - pendingRefundInCents);
  const isComplimentaryOrder =
    Boolean(order.isComplimentary) ||
    order.paymentStatus === 'COMPLIMENTARY' ||
    Boolean(refundSummary?.order.isComplimentary) ||
    Boolean(recoveryTicketsData?.order.isComplimentary);
  const complimentaryNote =
    order.complimentaryNote ??
    refundSummary?.order.complimentaryNote ??
    recoveryTicketsData?.order.complimentaryNote ??
    null;
  const issuedByUserId =
    order.issuedByUserId ??
    refundSummary?.order.issuedByUserId ??
    recoveryTicketsData?.order.issuedByUserId ??
    null;
  const isFreeOrder =
    !isComplimentaryOrder &&
    (refundSummary?.order.isFreeOrder ??
      (order.paymentStatus === 'FREE' ||
        order.paymentProvider === 'FREE' ||
        totalInCents === 0));
  const canOverrideCheckedIn = Boolean(refundSummary?.capabilities.canOverrideCheckedIn);

  const ticketStats = useMemo(() => {
    const tickets = refundSummary?.tickets || [];
    const pendingCount = tickets.filter(
      (t) => t.status === 'REFUND_PENDING' || t.activeRefundLock
    ).length;
    const refundedCount = tickets.filter((t) => t.status === 'REFUNDED').length;
    const cancelledCount = tickets.filter((t) => t.status === 'CANCELLED').length;
    const checkedInCount = tickets.filter((t) => t.status === 'CHECKED_IN').length;
    const eligibleCount = tickets.filter((t) =>
      canOverrideCheckedIn ? t.refundEligibleForAdmin : t.refundEligibleForOrganizer
    ).length;

    return {
      totalCount: tickets.length,
      pendingCount,
      refundedCount,
      cancelledCount,
      checkedInCount,
      eligibleCount,
    };
  }, [refundSummary, canOverrideCheckedIn]);

  const ineligibilityReason = useMemo(() => {
    if (!canManageRefunds) {
      return isComplimentaryOrder
        ? 'Complimentary ticket cancellations are restricted to authorized event owners or platform administrators.'
        : 'Refund actions and individual ticket allocations are restricted to the event owner or platform administrators.';
    }
    if (isLoadingRefundSummary || refundSummaryError || !refundSummary) {
      return null;
    }
    if (ticketStats.eligibleCount > 0) {
      return null;
    }
    if (effectiveStatus === 'REFUNDED') {
      return 'All refundable tickets on this order have already been refunded.';
    }
    if (effectiveStatus !== 'COMPLETED') {
      return isComplimentaryOrder
        ? `Tickets can only be cancelled on completed orders (current status: ${effectiveStatus.toLowerCase()}).`
        : `Refunds can only be initiated on completed orders (current status: ${effectiveStatus.toLowerCase()}).`;
    }
    if (ticketStats.totalCount === 0) {
      return 'No issued tickets are attached to this order.';
    }
    if (refundSummary.allocationUnavailableReason) {
      return refundSummary.allocationUnavailableReason;
    }
    if (ticketStats.pendingCount > 0 && ticketStats.pendingCount + ticketStats.refundedCount + ticketStats.cancelledCount >= ticketStats.totalCount) {
      return 'All remaining active tickets already have a refund in progress.';
    }
    if (ticketStats.checkedInCount > 0 && !canOverrideCheckedIn) {
      return isComplimentaryOrder
        ? 'Checked-in complimentary tickets cannot be cancelled by organizers.'
        : 'Checked-in tickets cannot be refunded by organizers.';
    }
    return isComplimentaryOrder
      ? 'No eligible complimentary tickets remain for cancellation on this order.'
      : 'No eligible tickets remain for refund on this order.';
  }, [
    canManageRefunds,
    isLoadingRefundSummary,
    refundSummaryError,
    refundSummary,
    ticketStats,
    effectiveStatus,
    canOverrideCheckedIn,
    isComplimentaryOrder,
  ]);

  const statusBadge = orderStatusMeta(effectiveStatus, {
    isComplimentary: isComplimentaryOrder,
    isFree: isFreeOrder,
  });
  const canClickRefundTickets =
    canManageRefunds && !isLoadingRefundSummary && Boolean(refundSummary) && ticketStats.eligibleCount > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-xs p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="order-details-modal-title"
    >
      <div className="bg-white border border-stone-200 rounded-2xl shadow-2xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden">
        <div className="bg-white border-b border-stone-200 px-6 py-4 flex items-start justify-between gap-4 shrink-0">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2
                id="order-details-modal-title"
                className="font-display text-lg sm:text-xl font-extrabold text-stone-900 tracking-tight"
              >
                Order #{order.orderNumber}
              </h2>
              <span
                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border ${statusBadge.className}`}
              >
                {statusBadge.label}
              </span>
              {isComplimentaryOrder && effectiveStatus === 'CANCELLED' && (
                <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border bg-indigo-50 text-indigo-800 border-indigo-200">
                  Complimentary
                </span>
              )}
            </div>
            <p className="text-xs text-stone-500">
              {order.event.title}
              {order.event.venueName ? ` · ${order.event.venueName}` : ''}
              {order.event.city ? `, ${order.event.city}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-900 dark:text-[#9B958C] dark:hover:bg-[#242834] dark:hover:text-[#F3F1EC] transition-colors"
            aria-label="Close order details dialog"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-6 overflow-y-auto flex-1">
          {/* Order Overview */}
          <section aria-label="Order overview" className="space-y-3">
            <h3 className="text-xs font-mono uppercase tracking-wider font-semibold text-stone-500">
              Order Overview
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-[#FAF8F5] border border-stone-200/90 rounded-xl p-4 text-xs">
              <div className="space-y-2.5">
                <div className="flex items-start gap-2">
                  <Calendar className="w-4 h-4 text-stone-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="text-stone-500">
                      {isComplimentaryOrder ? 'Issued Date' : 'Order Date'}
                    </div>
                    <div className="font-semibold text-stone-900">
                      {new Date(order.createdAt).toLocaleString()}
                    </div>
                  </div>
                </div>
                <div className="flex items-start gap-2">
                  <TicketIcon className="w-4 h-4 text-stone-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="text-stone-500">Event</div>
                    <div className="font-semibold text-stone-900">{order.event.title}</div>
                  </div>
                </div>
                <div className="flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 text-stone-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="text-stone-500">
                      {isComplimentaryOrder ? 'Amount Paid' : 'Original Payment Total'}
                    </div>
                    <div className="font-mono font-bold text-sm text-stone-900">
                      {isComplimentaryOrder
                        ? `${formatComplimentaryAmount(currency)} (Complimentary)`
                        : formatMoney(totalInCents, currency)}
                    </div>
                  </div>
                </div>
                {isComplimentaryOrder && complimentaryNote && (
                  <div className="flex items-start gap-2">
                    <Gift className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
                    <div>
                      <div className="text-stone-500">Complimentary Reason</div>
                      <div className="font-semibold text-stone-900">{complimentaryNote}</div>
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-2.5">
                <div className="flex items-start gap-2">
                  <UserIcon className="w-4 h-4 text-stone-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="text-stone-500">
                      {isComplimentaryOrder ? 'Recipient Name' : 'Customer Name'}
                    </div>
                    <div className="font-semibold text-stone-900">{order.customerName}</div>
                  </div>
                </div>
                <div className="flex items-start gap-2">
                  <Mail className="w-4 h-4 text-stone-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-stone-500">
                      {isComplimentaryOrder ? 'Recipient Email' : 'Customer Email'}
                    </div>
                    <div className="font-medium text-stone-900 break-all">{order.customerEmail}</div>
                  </div>
                </div>
                {isComplimentaryOrder && issuedByUserId && (
                  <div className="flex items-start gap-2">
                    <ShieldCheck className="w-4 h-4 text-stone-400 shrink-0 mt-0.5" />
                    <div>
                      <div className="text-stone-500">Issued By</div>
                      <div className="font-medium text-stone-900">
                        {currentUserId && issuedByUserId === currentUserId
                          ? 'You (Organizer)'
                          : `Authorized Issuer (${issuedByUserId.slice(0, 8)})`}
                      </div>
                    </div>
                  </div>
                )}
                {order.customerPhone && (
                  <div className="flex items-start gap-2">
                    <Phone className="w-4 h-4 text-stone-400 shrink-0 mt-0.5" />
                    <div>
                      <div className="text-stone-500">Customer Phone</div>
                      <div className="font-mono font-medium text-stone-900">
                        {order.customerPhone}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Refund Metrics Bar (ordinary paid/free orders only; hidden for complimentary passes) */}
          {!isComplimentaryOrder && (
          <section aria-label="Refund summary" className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="p-3.5 rounded-xl bg-white border border-stone-200">
              <span className="text-stone-500 block">Already Refunded</span>
              <strong className="text-sm font-mono text-rose-700 mt-0.5 block">
                {formatCentsExact(refundedInCents, currency)}
              </strong>
            </div>
            <div className="p-3.5 rounded-xl bg-white border border-stone-200">
              <span className="text-stone-500 block">Pending Refund</span>
              <strong className="text-sm font-mono text-amber-700 mt-0.5 block">
                {formatCentsExact(pendingRefundInCents, currency)}
              </strong>
              {refundSummary && (
                <span className="text-[11px] text-stone-500">
                  {ticketStats.pendingCount} ticket(s) pending
                </span>
              )}
            </div>
            <div className="p-3.5 rounded-xl bg-white border border-stone-200">
              <span className="text-stone-500 block">Eligible Tickets</span>
              <strong className="text-sm font-mono text-emerald-700 mt-0.5 block">
                {refundSummary ? ticketStats.eligibleCount : '—'}
              </strong>
              {refundSummary && (
                <span className="text-[11px] text-stone-500">
                  of {ticketStats.totalCount} ticket(s)
                </span>
              )}
            </div>
            <div className="p-3.5 rounded-xl bg-white border border-stone-200">
              <span className="text-stone-500 block">Remaining Refundable</span>
              <strong className="text-sm font-mono text-stone-900 mt-0.5 block">
                {formatCentsExact(remainingRefundableInCents, currency)}
              </strong>
            </div>
          </section>
          )}

          {/* Tickets Section */}
          <section aria-label="Order tickets" className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="space-y-0.5">
                <h3 className="text-xs font-mono uppercase tracking-wider font-semibold text-stone-500 flex items-center gap-1.5">
                  <TicketIcon className="w-3.5 h-3.5" />
                  Tickets ({recoveryTicketsData ? recoveryTicketsData.tickets.length : refundSummary ? refundSummary.tickets.length : order.ticketsCount})
                </h3>
                <p className="text-[11px] text-stone-500">
                  Recipient email:{' '}
                  <strong className="font-medium text-stone-800 break-all">
                    {recoveryTicketsData?.order.customerEmail || order.customerEmail}
                  </strong>
                </p>
              </div>

              <button
                type="button"
                onClick={handleResendAllTickets}
                disabled={
                  isLoadingRecoveryTickets ||
                  isResendingAll ||
                  resendingTicketId !== null ||
                  (recoveryTicketsData ? recoveryTicketsData.eligibleTicketsCount === 0 : true)
                }
                className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-semibold transition-colors disabled:opacity-50 disabled:pointer-events-none shrink-0"
              >
                {isResendingAll ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                <span>{isResendingAll ? 'Resending...' : 'Resend all tickets'}</span>
              </button>
            </div>

            {recoveryFeedback && (
              <div
                role={recoveryFeedback.type === 'error' ? 'alert' : 'status'}
                className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-3 ${
                  recoveryFeedback.type === 'success'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                <div className="flex items-start gap-2">
                  {recoveryFeedback.type === 'success' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                  )}
                  <span>{recoveryFeedback.message}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setRecoveryFeedback(null)}
                  className="p-1 rounded hover:bg-black/5 shrink-0"
                  aria-label="Dismiss notification"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {recoveryTicketsError && (
              <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center justify-between gap-3">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    {(recoveryTicketsError as any)?.message ||
                      'Unable to load ticket details for this order.'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => refetchRecoveryTickets()}
                  className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 font-semibold text-rose-700 hover:bg-rose-100 shrink-0 transition-colors"
                >
                  Retry
                </button>
              </div>
            )}

            {canManageRefunds && refundSummaryError && (
              <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center justify-between gap-3">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    {(refundSummaryError as any)?.message ||
                      'Unable to load refund summary details.'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => refetchSummary()}
                  className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 font-semibold text-rose-700 hover:bg-rose-100 dark:bg-[#1C1F28] dark:border-rose-500/40 dark:text-rose-300 dark:hover:bg-rose-500/20 shrink-0 transition-colors"
                >
                  Retry
                </button>
              </div>
            )}

            {(recoveryTicketsError || (canManageRefunds && refundSummaryError)) &&
              order.items.length > 0 && (
              <div className="divide-y divide-stone-200 border border-stone-200 rounded-xl overflow-hidden">
                {order.items.map((item) => (
                  <div
                    key={item.id}
                    className="px-4 py-3 flex items-center justify-between gap-3 text-xs bg-white"
                  >
                    <div>
                      <div className="font-semibold text-stone-900">{item.tierName}</div>
                      <div className="text-stone-500">
                        {item.quantity} × {formatMoney(item.unitPriceInCents, currency)}
                      </div>
                    </div>
                    <div className="font-mono font-semibold text-stone-900">
                      {formatMoney(item.subtotalInCents, currency)}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {isLoadingRecoveryTickets && (
              <div className="flex items-center justify-center py-8 text-stone-500 gap-2 text-xs border border-stone-200 rounded-xl bg-stone-50/50">
                <Loader2 className="w-4 h-4 animate-spin" />
                Loading tickets and recovery actions...
              </div>
            )}

            {recoveryTicketsData && (
              <>
                {recoveryTicketsData.tickets.length === 0 ? (
                  <div className="p-4 rounded-xl border border-dashed border-stone-200 text-xs text-stone-500 text-center">
                    No issued tickets exist on this order yet.
                  </div>
                ) : (
                  <div className="divide-y divide-stone-200 border border-stone-200 rounded-xl overflow-hidden">
                    {recoveryTicketsData.tickets.map((ticket) => {
                      const badge = ticketStatusMeta(ticket.status);
                      const refundTicket = refundTicketById.get(ticket.id);
                      const isEligibleRefund = refundTicket
                        ? canOverrideCheckedIn
                          ? refundTicket.refundEligibleForAdmin
                          : refundTicket.refundEligibleForOrganizer
                        : false;
                      const feeTotal = refundTicket
                        ? refundTicket.allocatedPlatformFeeInCents +
                          refundTicket.allocatedServiceFeeInCents +
                          refundTicket.allocatedProcessingFeeInCents
                        : 0;
                      const isResendingThis = resendingTicketId === ticket.id;
                      const isDownloadingThis = downloadingTicketId === ticket.id;
                      const isQrExpanded = expandedQrTicketId === ticket.id;

                      return (
                        <div key={ticket.id} className="px-4 py-3.5 bg-white space-y-3 text-xs">
                          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-stone-900">{ticket.tierName}</span>
                                <span className="font-mono text-[11px] text-stone-500">
                                  #{ticket.ticketCode}
                                </span>
                                <span
                                  className={`px-2 py-0.5 rounded-full border text-[11px] font-semibold ${badge.className}`}
                                >
                                  {badge.label}
                                </span>
                                {isEligibleRefund && (
                                  <span className="px-2 py-0.5 rounded-full bg-stone-100 text-stone-700 border border-stone-200 text-[11px] font-medium">
                                    {isComplimentaryOrder || isFreeOrder
                                      ? 'Eligible for Cancellation'
                                      : 'Eligible for Refund'}
                                  </span>
                                )}
                              </div>

                              <div className="text-stone-600">
                                Holder:{' '}
                                <span className="font-medium text-stone-800">
                                  {ticket.attendeeName || order.customerName}
                                </span>
                              </div>

                              <div className="text-[11px] text-stone-500 flex flex-wrap items-center gap-3">
                                <span>
                                  Check-in:{' '}
                                  <strong className="font-medium text-stone-700">
                                    {ticket.checkedInAt
                                      ? `Checked in (${new Date(ticket.checkedInAt).toLocaleString()})`
                                      : 'Not checked in'}
                                  </strong>
                                </span>
                                {ticket.refundedAt && (
                                  <span className="text-rose-700">
                                    Refunded {new Date(ticket.refundedAt).toLocaleString()}
                                  </span>
                                )}
                                {ticket.cancelledAt && (
                                  <span className="text-stone-600">
                                    Cancelled {new Date(ticket.cancelledAt).toLocaleString()}
                                  </span>
                                )}
                                {canManageRefunds && refundTicket && !isFreeOrder && !isComplimentaryOrder && (
                                  <span>
                                    Allocation:{' '}
                                    {formatCentsExact(refundTicket.allocatedGrossInCents, currency)} +{' '}
                                    {formatCentsExact(feeTotal, currency)} fees
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              {ticket.admissionEligible && ticket.qrToken && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedQrTicketId(isQrExpanded ? null : ticket.id)
                                    }
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-100 text-stone-700 text-[11px] font-semibold transition-colors"
                                  >
                                    <QrCode className="w-3.5 h-3.5" />
                                    <span>{isQrExpanded ? 'Hide QR' : 'View QR'}</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleDownloadTicketPdf(ticket)}
                                    disabled={isDownloadingThis}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-100 text-stone-700 text-[11px] font-semibold transition-colors disabled:opacity-50"
                                  >
                                    {isDownloadingThis ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <Download className="w-3.5 h-3.5" />
                                    )}
                                    <span>PDF</span>
                                  </button>
                                </>
                              )}

                              <button
                                type="button"
                                onClick={() => handleResendSingleTicket(ticket)}
                                disabled={
                                  !ticket.resendEligible ||
                                  isResendingAll ||
                                  resendingTicketId !== null
                                }
                                title={ticket.resendIneligibleReason || undefined}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-300 bg-stone-50 hover:bg-stone-100 text-stone-900 text-[11px] font-semibold transition-colors disabled:opacity-45 disabled:pointer-events-none"
                              >
                                {isResendingThis ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Send className="w-3.5 h-3.5" />
                                )}
                                <span>{isResendingThis ? 'Sending...' : 'Resend this ticket'}</span>
                              </button>
                            </div>
                          </div>

                          {isQrExpanded && ticket.admissionEligible && ticket.qrToken && (
                            <div className="pt-3 border-t border-stone-100 flex flex-col sm:flex-row items-start sm:items-center gap-3 bg-stone-50/70 rounded-lg p-3">
                              <TicketQrPreview token={ticket.qrToken} size={96} />
                              <div className="space-y-1 text-[11px]">
                                <div className="font-semibold text-stone-800">
                                  Existing Admission QR Pass
                                </div>
                                <div className="font-mono text-stone-600 break-all">
                                  {ticket.qrToken}
                                </div>
                                <div className="text-stone-500">
                                  Same active QR token used at door check-in — unchanged on resend.
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </section>

          {/* Refund History (non-complimentary orders) */}
          {canManageRefunds && refundSummary && !isComplimentaryOrder && (
            <section aria-label="Refund history" className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-mono uppercase tracking-wider font-semibold text-stone-500 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" />
                  Refund History
                </h3>
                <button
                  type="button"
                  onClick={() => refetchSummary()}
                  className="inline-flex items-center gap-1 text-xs font-medium text-stone-600 hover:text-stone-900"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Refresh
                </button>
              </div>

              {refundSummary.refunds.length === 0 ? (
                <p className="text-xs text-stone-500 border border-dashed border-stone-200 rounded-xl p-4 text-center">
                  No refund transactions recorded on this order yet.
                </p>
              ) : (
                <div className="space-y-2">
                  {refundSummary.refunds.map((ref) => {
                    const badge = refundStatusMeta(ref.status);
                    return (
                      <div
                        key={ref.id}
                        className="border border-stone-200 rounded-xl p-3.5 text-xs space-y-1.5 bg-white"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-semibold text-stone-900">
                            {formatCentsExact(ref.amountInCents, ref.currency)} ·{' '}
                            <span className="font-mono text-[11px] text-stone-500">
                              {ref.ticketIds.length} ticket(s)
                            </span>
                          </div>
                          <span
                            className={`px-2 py-0.5 rounded-full border font-semibold ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                        </div>
                        <div className="text-stone-600">
                          Reason: {ref.reason}
                          {ref.stripeRefundId && (
                            <span className="ml-2 font-mono text-stone-500">
                              ({ref.stripeRefundId})
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-stone-400">
                          Created {new Date(ref.createdAt).toLocaleString()}
                          {ref.succeededAt
                            ? ` · Completed ${new Date(ref.succeededAt).toLocaleString()}`
                            : ''}
                        </div>
                        {ref.requiresManualResolution && ref.lastErrorMessage && (
                          <div className="text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                            Manual review: {ref.lastErrorMessage}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {ineligibilityReason && (
            <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 text-stone-700 text-xs flex items-start gap-2.5">
              <Info className="w-4 h-4 text-stone-500 shrink-0 mt-0.5" />
              <span>{ineligibilityReason}</span>
            </div>
          )}
        </div>

        <div className="bg-stone-50 border-t border-stone-200 px-6 py-3.5 flex flex-wrap items-center justify-end gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 text-xs font-semibold transition-colors"
          >
            Close
          </button>
          {canClickRefundTickets && (
            <button
              type="button"
              onClick={() => onStartRefund(order.id)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-semibold transition-colors shadow-xs"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {isComplimentaryOrder
                ? ticketStats.eligibleCount === 1
                  ? 'Cancel Complimentary Ticket'
                  : 'Cancel Complimentary Tickets'
                : isFreeOrder
                ? ticketStats.eligibleCount === 1
                  ? 'Cancel Free Ticket'
                  : 'Cancel Free Tickets'
                : 'Refund Tickets'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
