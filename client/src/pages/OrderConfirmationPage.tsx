import React, { useState, useEffect } from 'react';
import { useParams, useSearchParams, Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { 
  CheckCircle2, 
  Calendar, 
  MapPin, 
  Ticket as TicketIcon, 
  Download, 
  ArrowLeft,
  AlertCircle,
  Clock,
  Loader2
} from 'lucide-react';
import { api } from '../lib/api';
import { formatPrice as formatSafePrice } from '../lib/fees';

const TicketQrCode: React.FC<{ token: string; size?: number }> = ({ token, size = 112 }) => {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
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
      .then(setQrDataUrl)
      .catch((err) => console.error('Failed to generate QR data URL:', err));
  }, [token, size]);

  if (!qrDataUrl) {
    return (
      <div className="w-28 h-28 bg-gray-100 rounded-xl animate-pulse flex items-center justify-center text-gray-400 text-[11px] font-mono">
        Generating QR...
      </div>
    );
  }

  return (
    <img
      src={qrDataUrl}
      alt={`Ticket QR Code for ${token}`}
      data-qr-surface
      className="w-28 h-28 rounded-lg shadow-xs bg-white"
    />
  );
};

export const OrderConfirmationPage: React.FC = () => {
  const { orderNumber } = useParams<{ orderNumber: string }>();
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token');
  const scopedTicketId = searchParams.get('ticketId');
  const ticketAccess = searchParams.get('ticketAccess');

  const [isDownloadingAll, setIsDownloadingAll] = useState(false);
  const [downloadingTicketId, setDownloadingTicketId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['order', orderNumber, token, scopedTicketId, ticketAccess],
    queryFn: () =>
      api.orders.getByOrderNumber(orderNumber!, token, {
        ticketId: scopedTicketId,
        ticketAccess,
      }),
    enabled: Boolean(orderNumber),
    refetchInterval: (query) => {
      const status = query.state.data?.order?.status;
      return status === 'PENDING' ? 2000 : false;
    },
    retry: 2,
  });

  const order = data?.order;

  const formatDate = (dateStr?: string) => {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(d);
  };

  const formatPrice = (cents?: number | null, currency?: string | null) =>
    formatSafePrice(cents, currency, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  const handleDownloadPdf = async (ticketId?: string) => {
    if (!order) return;
    setDownloadError(null);

    if (ticketId) {
      setDownloadingTicketId(ticketId);
    } else {
      setIsDownloadingAll(true);
    }

    try {
      const targetTicketId = ticketId || (ticketAccess && scopedTicketId ? scopedTicketId : undefined);
      await api.orders.downloadTicketsPdf(order.orderNumber, token, targetTicketId, ticketAccess);
    } catch (err: any) {
      console.error('PDF download error:', err);
      setDownloadError(err.message || 'Failed to generate ticket PDF. Please try again.');
    } finally {
      if (ticketId) {
        setDownloadingTicketId(null);
      } else {
        setIsDownloadingAll(false);
      }
    }
  };

  if (isLoading) {
    return (
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-10 space-y-8 animate-pulse">
        <div className="h-4 w-28 bg-gray-200 rounded" />
        <div className="p-8 rounded-2xl bg-white border border-gray-200 shadow-sm space-y-4 text-center">
          <div className="w-14 h-14 rounded-full bg-gray-200 mx-auto" />
          <div className="h-8 w-64 bg-gray-200 mx-auto rounded" />
          <div className="h-4 w-48 bg-gray-200 mx-auto rounded" />
        </div>
        <div className="space-y-4">
          <div className="h-48 bg-white border border-gray-200 rounded-2xl" />
        </div>
      </div>
    );
  }

  if (error || !order) {
    return (
      <div className="max-w-md mx-auto px-4 py-20 text-center space-y-4">
        <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 mx-auto flex items-center justify-center border border-rose-200">
          <AlertCircle className="w-6 h-6" />
        </div>
        <h1 className="font-display font-bold text-2xl text-gray-900">
          Access Restricted or Order Not Found
        </h1>
        <p className="text-gray-500 text-xs leading-relaxed">
          We could not load details for order <span className="font-mono text-gray-800 font-bold">{orderNumber}</span>. Please verify that you are accessing this page using the direct link provided in your checkout confirmation or email receipt.
        </p>
        <div className="pt-2 flex items-center justify-center gap-3">
          <Link
            to="/events"
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-gray-900 text-white font-medium text-xs hover:bg-black transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to discover
          </Link>
          <button
            onClick={() => refetch()}
            className="px-4 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 text-xs font-medium"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const isConfirmed = order.status === 'COMPLETED';
  const isPending = order.status === 'PENDING';
  const normalizedStatus = String(order.status || '').toUpperCase();
  const isExpired = normalizedStatus === 'EXPIRED';
  const isCancelled = normalizedStatus === 'CANCELLED';
  const isFailed = normalizedStatus === 'FAILED';
  const isRefunded = normalizedStatus === 'REFUNDED';
  const isTerminalNonCompleted = isExpired || isCancelled || isFailed || isRefunded;
  const tickets = order.tickets || [];
  const eligibleTickets = tickets.filter(
    (tkt) =>
      isConfirmed &&
      tkt.status !== 'REFUND_PENDING' &&
      tkt.status !== 'REFUNDED' &&
      tkt.status !== 'CANCELLED' &&
      Boolean(tkt.ticketToken)
  );

  const statusHeading = isConfirmed
    ? 'Order Confirmed & Secured'
    : isPending
    ? 'Payment Processing'
    : isExpired
    ? 'Order Expired'
    : isCancelled
    ? 'Order Cancelled'
    : isFailed
    ? 'Payment Failed'
    : isRefunded
    ? 'Order Refunded'
    : `Order ${order.status}`;

  const statusSubtitlePrefix = isConfirmed
    ? 'Official pass issued for Outside.vip order '
    : isPending
    ? 'Awaiting webhook verification for Outside.vip order '
    : isExpired
    ? 'The checkout reservation expired before payment completed for Outside.vip order '
    : isCancelled
    ? 'This checkout was cancelled for Outside.vip order '
    : isFailed
    ? 'Payment failed for Outside.vip order '
    : isRefunded
    ? 'Refund processed for Outside.vip order '
    : 'Status recorded for Outside.vip order ';

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-10 space-y-8">
      <div>
        <Link
          to="/events"
          className="inline-flex items-center gap-2 text-sm text-gray-500 hover:text-gray-900 transition-colors font-medium"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Discover
        </Link>
      </div>

      <div className="p-8 rounded-2xl bg-white border border-gray-200 shadow-sm text-center space-y-3">
        <div
          className={`w-14 h-14 rounded-full mx-auto flex items-center justify-center border ${
            isConfirmed
              ? 'bg-emerald-50 text-emerald-600 border-emerald-200'
              : isPending
              ? 'bg-amber-50 text-amber-600 border-amber-200'
              : isExpired || isCancelled || isFailed
              ? 'bg-rose-50 text-rose-600 border-rose-200'
              : 'bg-gray-50 text-gray-600 border-gray-200'
          }`}
        >
          {isConfirmed ? (
            <CheckCircle2 className="w-7 h-7" />
          ) : isPending ? (
            <Clock className="w-7 h-7 animate-spin" />
          ) : (
            <AlertCircle className="w-7 h-7" />
          )}
        </div>
        <div className="space-y-1">
          <h1 className="font-display font-bold text-2xl sm:text-3xl text-gray-900">
            {statusHeading}
          </h1>
          <p className="text-sm text-gray-600">
            {statusSubtitlePrefix}
            <span className="font-mono text-gray-900 font-bold">{order.orderNumber}</span>
          </p>
        </div>
        <div className="text-xs text-gray-500 font-mono">
          Receipt and pass details sent to{' '}
          <span className="text-gray-900 font-medium">{order.customerEmail}</span> · Total:{' '}
          <span className="font-bold text-gray-900">
            {formatPrice(order.totalInCents, order.currency)}
          </span>
        </div>
      </div>

      {order.event?.status === 'CANCELLED' && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-rose-600" />
          <div className="space-y-1">
            <div className="font-semibold text-rose-900">
              Event Cancelled — Admission Passes Disabled
            </div>
            <p className="leading-relaxed">
              This event has been cancelled and tickets are no longer valid for entry. Refunds are
              handled manually by the organizer or platform support; you will receive a separate
              confirmation if a refund is issued.
            </p>
          </div>
        </div>
      )}

      {downloadError && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
            <span>{downloadError}</span>
          </div>
          <button
            onClick={() => setDownloadError(null)}
            className="text-rose-500 hover:text-rose-800 text-xs font-bold px-2 py-1"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <h2 className="font-display font-bold text-xl text-gray-900 flex items-center gap-2">
            <TicketIcon className="w-5 h-5 text-gray-700" />
            Your Digital Admissions ({tickets.length})
          </h2>

          {eligibleTickets.length > 0 && isConfirmed && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => handleDownloadPdf()}
                disabled={isDownloadingAll}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-gray-900 text-white font-medium text-xs hover:bg-black transition-colors shadow-sm disabled:opacity-60 cursor-pointer"
              >
                {isDownloadingAll ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>
                  {eligibleTickets.length > 1 ? 'Download Passes (PDF)' : 'Download Pass (PDF)'}
                </span>
              </button>
              <button
                onClick={() => window.print()}
                className="hidden sm:inline-flex items-center gap-1.5 text-xs font-mono uppercase tracking-wider text-gray-600 hover:text-gray-900 transition-colors font-semibold px-3 py-2 rounded-xl border border-gray-200 hover:border-gray-300"
              >
                Print
              </button>
            </div>
          )}
        </div>

        {tickets.length === 0 && isPending && (
          <div className="p-8 rounded-2xl bg-white border border-gray-200 text-center space-y-3">
            <Clock className="w-6 h-6 text-amber-500 mx-auto animate-pulse" />
            <div className="font-bold text-sm text-gray-900">Payment in transit</div>
            <p className="text-xs text-gray-500 max-w-sm mx-auto">
              Your ticket passes are generating automatically as soon as Stripe verifies payment completion.
            </p>
            <div className="pt-1">
              <button
                type="button"
                onClick={() => refetch()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 text-xs font-medium transition-colors shadow-sm"
              >
                Check status now
              </button>
            </div>
          </div>
        )}

        {tickets.length === 0 && isTerminalNonCompleted && (
          <div className="p-8 rounded-2xl bg-white border border-gray-200 text-center space-y-3">
            <AlertCircle className="w-6 h-6 text-gray-500 mx-auto" />
            <div className="font-bold text-sm text-gray-900">No active tickets for this order</div>
            <p className="text-xs text-gray-500 max-w-sm mx-auto">
              {isExpired
                ? 'This checkout reservation hold expired before payment was confirmed.'
                : isCancelled
                ? 'This checkout order was cancelled and any reserved inventory was released.'
                : isFailed
                ? 'This payment attempt did not succeed and no tickets were issued.'
                : 'This order was refunded and its tickets are no longer active.'}
            </p>
            <div className="pt-1">
              <Link
                to={order.event?.slug ? `/events/${order.event.slug}` : '/events'}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-gray-900 text-white hover:bg-black text-xs font-medium transition-colors shadow-sm"
              >
                Return to Event
              </Link>
            </div>
          </div>
        )}

        {tickets.map((tkt, idx) => {
          const isTicketEligible =
            isConfirmed &&
            tkt.status !== 'REFUND_PENDING' &&
            tkt.status !== 'REFUNDED' &&
            tkt.status !== 'CANCELLED' &&
            Boolean(tkt.ticketToken);

          const statusLabel =
            tkt.status === 'CHECKED_IN'
              ? 'Admitted / Used'
              : tkt.status === 'REFUND_PENDING'
              ? 'Refund Pending'
              : tkt.status === 'REFUNDED'
              ? 'Refunded'
              : tkt.status === 'CANCELLED'
              ? 'Cancelled'
              : 'Ready for Door';

          const statusBadgeClass =
            tkt.status === 'CHECKED_IN'
              ? 'bg-amber-50 text-amber-700 border border-amber-200'
              : tkt.status === 'REFUND_PENDING' || tkt.status === 'REFUNDED' || tkt.status === 'CANCELLED'
              ? 'bg-rose-50 text-rose-700 border border-rose-200'
              : 'bg-emerald-50 text-emerald-700 border border-emerald-200';

          return (
          <div
            key={tkt.id}
            className="rounded-2xl bg-white border border-gray-200 shadow-sm overflow-hidden"
          >
            <div className="grid grid-cols-1 md:grid-cols-12 divide-y md:divide-y-0 md:divide-x divide-gray-200">
              <div className="p-6 md:p-8 md:col-span-8 space-y-6 flex flex-col justify-between">
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="font-display font-bold text-base text-gray-900">
                        outside<span className="text-gray-400">.vip</span>
                      </span>
                      <span className="text-[10px] font-mono uppercase text-gray-500 px-2 py-0.5 rounded bg-gray-100 border border-gray-200">
                        Ticket {idx + 1} / {tickets.length}
                      </span>
                    </div>

                    <span
                      className={`px-3 py-1 rounded-full text-[10px] font-mono uppercase tracking-wider font-bold ${statusBadgeClass}`}
                    >
                      {statusLabel}
                    </span>
                  </div>

                  <div className="space-y-2">
                    <h3 className="font-display font-bold text-xl sm:text-2xl text-gray-900">
                      {order.event?.title || 'Outside.vip Event Pass'}
                    </h3>
                    <div className="space-y-1 text-xs text-gray-500">
                      <div className="flex items-center gap-2">
                        <Calendar className="w-4 h-4 text-gray-400 shrink-0" />
                        <span>{formatDate(order.event?.startAt)}</span>
                      </div>
                      {(tkt.ticketTier?.validityStartAt || tkt.ticketTier?.validityEndAt) && (
                        <div className="flex items-center gap-2 text-indigo-700 font-medium">
                          <Clock className="w-4 h-4 text-indigo-500 shrink-0" />
                          <span>
                            Entry Validity:{' '}
                            {tkt.ticketTier.validityStartAt && tkt.ticketTier.validityEndAt
                              ? `${formatDate(tkt.ticketTier.validityStartAt || undefined)} – ${formatDate(tkt.ticketTier.validityEndAt || undefined)}`
                              : tkt.ticketTier.validityStartAt
                              ? `Starting ${formatDate(tkt.ticketTier.validityStartAt || undefined)}`
                              : `Until ${formatDate(tkt.ticketTier.validityEndAt || undefined)}`}
                          </span>
                        </div>
                      )}
                      {order.event?.venueName && (
                        <div className="flex items-center gap-2">
                          <MapPin className="w-4 h-4 text-gray-400 shrink-0" />
                          <span>
                            {order.event.venueName}, {order.event.city}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                <div className="pt-4 border-t border-gray-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <span className="text-[10px] font-mono uppercase text-gray-400 block">
                      Attendee
                    </span>
                    <span className="font-bold text-gray-900 text-sm">
                      {tkt.attendeeName || order.customerName}
                    </span>
                  </div>
                  <div className="sm:text-right">
                    <span className="text-[10px] font-mono uppercase text-gray-400 block">
                      Tier
                    </span>
                    <span className="font-bold text-gray-900 text-sm font-mono">
                      {tkt.ticketTier?.name || 'Standard Pass'}
                    </span>
                  </div>
                </div>
              </div>

              <div className="p-6 md:p-8 md:col-span-4 bg-gray-50 flex flex-col items-center justify-center text-center space-y-3">
                {isTicketEligible && tkt.ticketToken ? (
                  <>
                    <div
                      data-qr-surface
                      className="p-3 rounded-2xl bg-white dark:bg-white border border-gray-200 dark:border-gray-200 shadow-sm flex items-center justify-center"
                    >
                      <TicketQrCode token={tkt.ticketToken} size={112} />
                    </div>

                    <div className="space-y-1 w-full max-w-xs">
                      <span className="text-[10px] font-mono uppercase tracking-wider text-gray-500 block">
                        Security Token
                      </span>
                      <span className="text-[11px] font-mono font-bold text-gray-800 break-all px-1 block">
                        {tkt.ticketToken}
                      </span>
                    </div>

                    <button
                      onClick={() => handleDownloadPdf(tkt.id)}
                      disabled={downloadingTicketId === tkt.id}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-100 text-[11px] font-mono font-semibold transition-colors shadow-2xs disabled:opacity-60 cursor-pointer"
                    >
                      {downloadingTicketId === tkt.id ? (
                        <Loader2 className="w-3 h-3 animate-spin text-gray-600" />
                      ) : (
                        <Download className="w-3 h-3 text-gray-600" />
                      )}
                      <span>Download PDF</span>
                    </button>
                  </>
                ) : (
                  <div className="p-4 rounded-xl bg-white border border-rose-200 text-rose-700 space-y-1.5 max-w-xs">
                    <AlertCircle className="w-5 h-5 mx-auto text-rose-500" />
                    <div className="text-xs font-bold">
                      {tkt.status === 'REFUND_PENDING'
                        ? 'Pass Suspended (Refund Pending)'
                        : tkt.status === 'REFUNDED'
                        ? 'Pass Refunded'
                        : 'Pass Cancelled'}
                    </div>
                    <p className="text-[11px] text-rose-600">
                      This pass is no longer valid for event admission or PDF download.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
          );
        })}
      </div>
    </div>
  );
};

export default OrderConfirmationPage;
