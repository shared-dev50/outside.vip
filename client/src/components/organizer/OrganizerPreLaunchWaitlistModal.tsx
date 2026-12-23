import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Mail,
  RefreshCw,
  Send,
  Users,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import {
  OrganizerEventItem,
  PreLaunchBroadcastStatus,
  PreLaunchLaunchEmailDeliveryStatus,
  PreLaunchWaitlistEntryStatus,
} from '../../types';

export interface OrganizerPreLaunchWaitlistModalProps {
  isOpen: boolean;
  onClose: () => void;
  event: OrganizerEventItem | null;
}

const REGISTRATION_STATUS_BADGE: Record<
  PreLaunchWaitlistEntryStatus,
  { label: string; className: string }
> = {
  ACTIVE: {
    label: 'Active',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  },
  UNSUBSCRIBED: {
    label: 'Unsubscribed',
    className: 'bg-stone-100 text-stone-600 border-stone-200',
  },
  CANCELLED: {
    label: 'Cancelled',
    className: 'bg-rose-50 text-rose-700 border-rose-200',
  },
};

const DELIVERY_STATUS_BADGE: Record<
  PreLaunchLaunchEmailDeliveryStatus,
  { label: string; className: string }
> = {
  NOT_QUEUED: {
    label: 'Not Queued',
    className: 'bg-stone-50 text-stone-500 border-stone-200',
  },
  PENDING: {
    label: 'Queued',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  PROCESSING: {
    label: 'Sending',
    className: 'bg-blue-50 text-blue-700 border-blue-200',
  },
  SENT: {
    label: 'Sent',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  },
  FAILED_PERMANENT: {
    label: 'Failed',
    className: 'bg-rose-50 text-rose-800 border-rose-200',
  },
  CANCELLED: {
    label: 'Cancelled',
    className: 'bg-stone-100 text-stone-600 border-stone-200',
  },
};

const BROADCAST_STATUS_LABEL: Record<PreLaunchBroadcastStatus, string> = {
  NOT_STARTED: 'Not Started',
  ENQUEUEING: 'Enqueueing',
  ENQUEUED: 'Enqueued (One-Time Broadcast Initiated)',
  ENQUEUE_FAILED: 'Enqueue Failed',
};

const PAGE_LIMIT = 100;

export const OrganizerPreLaunchWaitlistModal: React.FC<
  OrganizerPreLaunchWaitlistModalProps
> = ({ isOpen, onClose, event }) => {
  const queryClient = useQueryClient();
  const [confirmingNotify, setConfirmingNotify] = useState(false);
  const [actionNotice, setActionNotice] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  // Scope offset to event.id so switching events resets pagination synchronously on the
  // same render (preventing stale page offsets from ever being fetched for a new event).
  const [paginationState, setPaginationState] = useState<{
    eventId: string | null;
    offset: number;
  }>({
    eventId: event?.id ?? null,
    offset: 0,
  });

  const currentEventId = event?.id ?? null;
  const offset =
    paginationState.eventId === currentEventId ? paginationState.offset : 0;

  useEffect(() => {
    setPaginationState({ eventId: currentEventId, offset: 0 });
    setConfirmingNotify(false);
    setActionNotice(null);
  }, [currentEventId]);

  const setOffsetForCurrentEvent = (nextOffset: number) => {
    setPaginationState({
      eventId: currentEventId,
      offset: Math.max(0, nextOffset),
    });
  };

  // Query key includes (event.id, PAGE_LIMIT, offset) so React Query isolates each page
  // and guarantees stale responses from previous pages or events never replace the active page.
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['organizer-pre-launch-waitlist', currentEventId, PAGE_LIMIT, offset],
    queryFn: () =>
      api.organizer.getPreLaunchWaitlist(currentEventId!, {
        limit: PAGE_LIMIT,
        offset,
      }),
    enabled: Boolean(isOpen && currentEventId),
  });

  const notifyMutation = useMutation({
    mutationFn: (eventId: string) => api.organizer.notifyPreLaunchWaitlist(eventId),
    onSuccess: (res) => {
      setConfirmingNotify(false);
      setActionNotice({
        type: 'success',
        message:
          res.message ||
          'Launch notification emails queued via EmailOutbox. Delivery progress updates below.',
      });
      queryClient.invalidateQueries({
        queryKey: ['organizer-pre-launch-waitlist', event?.id],
      });
      queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
    },
    onError: (err: any) => {
      setConfirmingNotify(false);
      setActionNotice({
        type: 'error',
        message:
          err?.message || 'Unable to trigger pre-launch broadcast notification.',
      });
    },
  });

  const recoverMutation = useMutation({
    mutationFn: (eventId: string) => api.organizer.recoverPreLaunchWaitlist(eventId),
    onSuccess: (res) => {
      setActionNotice({
        type: 'success',
        message:
          res.message ||
          'Resumed failed broadcast enqueueing cleanly without duplicating existing emails.',
      });
      queryClient.invalidateQueries({
        queryKey: ['organizer-pre-launch-waitlist', event?.id],
      });
      queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
    },
    onError: (err: any) => {
      setActionNotice({
        type: 'error',
        message:
          err?.message || 'Unable to resume failed pre-launch broadcast enqueueing.',
      });
    },
  });

  if (!isOpen || !event) return null;

  const summary = data?.summary;
  const broadcast = data?.broadcast;
  const delivery = data?.delivery;
  const pagination = data?.pagination;
  const entries = data?.entries ?? [];
  const totalEntries = pagination?.total ?? summary?.totalEntries ?? entries.length;
  const pageLimit = pagination?.limit ?? PAGE_LIMIT;
  const pageOffset = pagination?.offset ?? offset;
  const rangeStart = entries.length > 0 ? pageOffset + 1 : 0;
  const rangeEnd = entries.length > 0 ? pageOffset + entries.length : 0;
  const hasPrevious = pageOffset > 0;
  const hasNext = pagination ? Boolean(pagination.hasMore) : rangeEnd < totalEntries;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="pre-launch-waitlist-modal-title"
      data-testid="organizer-pre-launch-waitlist-modal"
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 sm:p-6"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl max-h-[90vh] bg-white rounded-2xl border border-stone-200 shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-stone-100 bg-[#FAF8F5]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0">
              <Bell className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3
                  id="pre-launch-waitlist-modal-title"
                  className="font-display font-bold text-base text-stone-900"
                >
                  Pre-launch Notification List
                </h3>
                <span className="text-xs text-stone-400">·</span>
                <span className="text-xs text-stone-600 font-sans truncate max-w-[260px]">
                  {event.title}
                </span>
              </div>
              <p className="text-[11px] text-stone-500 font-mono">
                Event-wide email list · Registration status &amp; EmailOutbox delivery tracked separately
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => refetch()}
              disabled={isFetching}
              className="p-2 rounded-lg text-stone-500 hover:text-stone-900 hover:bg-stone-100 transition-colors cursor-pointer"
              title="Refresh"
            >
              <RefreshCw
                className={`w-4 h-4 ${isFetching ? 'animate-spin text-stone-900' : ''}`}
              />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-stone-500 hover:text-stone-900 hover:bg-stone-100 transition-colors cursor-pointer"
              aria-label="Close Pre-launch Notification List"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-6 overflow-y-auto space-y-5 flex-1">
          {actionNotice && (
            <div
              className={`p-3.5 rounded-xl border text-xs flex items-start gap-2.5 ${
                actionNotice.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              {actionNotice.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              )}
              <span className="flex-1">{actionNotice.message}</span>
              <button
                type="button"
                onClick={() => setActionNotice(null)}
                className="text-stone-400 hover:text-stone-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {isLoading ? (
            <div className="py-12 text-center text-xs font-mono text-stone-500 flex flex-col items-center gap-2">
              <RefreshCw className="w-5 h-5 animate-spin text-stone-700" />
              <span>Loading pre-launch registrations...</span>
            </div>
          ) : error ? (
            <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>
                {(error as any)?.message || 'Failed to load pre-launch notification list.'}
              </span>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl border border-stone-200 bg-[#FAF8F5] space-y-2.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-mono uppercase font-bold text-stone-700">
                    <Users className="w-3.5 h-3.5 text-indigo-600" />
                    <span>Registrations (Status)</span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="p-2 rounded-lg bg-white border border-stone-200">
                      <div className="font-display font-black text-lg text-emerald-800" data-testid="pre-launch-active-count">
                        {summary?.activeCount ?? 0}
                      </div>
                      <div className="text-[10px] font-mono uppercase text-stone-500">Active</div>
                    </div>
                    <div className="p-2 rounded-lg bg-white border border-stone-200">
                      <div className="font-display font-black text-lg text-stone-700">
                        {summary?.unsubscribedCount ?? 0}
                      </div>
                      <div className="text-[10px] font-mono uppercase text-stone-500">
                        Unsubscribed
                      </div>
                    </div>
                    <div className="p-2 rounded-lg bg-white border border-stone-200">
                      <div className="font-display font-black text-lg text-rose-700">
                        {summary?.cancelledCount ?? 0}
                      </div>
                      <div className="text-[10px] font-mono uppercase text-stone-500">
                        Cancelled
                      </div>
                    </div>
                  </div>
                </div>

                <div className="p-4 rounded-xl border border-stone-200 bg-[#FAF8F5] space-y-2.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-mono uppercase font-bold text-stone-700">
                    <Mail className="w-3.5 h-3.5 text-indigo-600" />
                    <span>Launch Email Delivery (EmailOutbox)</span>
                  </div>
                  <div className="grid grid-cols-4 gap-2 text-center">
                    <div className="p-2 rounded-lg bg-white border border-stone-200">
                      <div className="font-display font-black text-lg text-amber-700" data-testid="pre-launch-queued-count">
                        {delivery?.queuedCount ?? 0}
                      </div>
                      <div className="text-[10px] font-mono uppercase text-stone-500">Queued</div>
                    </div>
                    <div className="p-2 rounded-lg bg-white border border-stone-200">
                      <div className="font-display font-black text-lg text-emerald-700" data-testid="pre-launch-sent-count">
                        {delivery?.sentCount ?? 0}
                      </div>
                      <div className="text-[10px] font-mono uppercase text-stone-500">Sent</div>
                    </div>
                    <div className="p-2 rounded-lg bg-white border border-stone-200">
                      <div className="font-display font-black text-lg text-rose-700" data-testid="pre-launch-failed-count">
                        {delivery?.failedCount ?? 0}
                      </div>
                      <div className="text-[10px] font-mono uppercase text-stone-500">Failed</div>
                    </div>
                    <div className="p-2 rounded-lg bg-white border border-stone-200">
                      <div className="font-display font-black text-lg text-stone-600" data-testid="pre-launch-cancelled-email-count">
                        {delivery?.cancelledCount ?? 0}
                      </div>
                      <div className="text-[10px] font-mono uppercase text-stone-500">
                        Cancelled
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="p-4 rounded-xl border border-indigo-200/80 bg-indigo-50/40 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-mono uppercase font-bold text-[11px] text-indigo-950">
                      One-Time Launch Broadcast:
                    </span>
                    <span
                      data-testid="pre-launch-broadcast-status"
                      className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase bg-white border border-indigo-200 text-indigo-800"
                    >
                      {broadcast
                        ? BROADCAST_STATUS_LABEL[broadcast.status]
                        : 'Not Started'}
                    </span>
                  </div>
                  <p className="text-[11px] text-indigo-900/80 leading-relaxed">
                    {broadcast?.status === 'NOT_STARTED' ? (
                      data?.event.status === 'PUBLISHED' ? (
                        <>
                          Ready to notify{' '}
                          <strong>{summary?.activeCount ?? 0}</strong> active registrant(s)
                          that tickets are live. This broadcast can only be triggered once;
                          adding ticket capacity later will not send another broadcast.
                        </>
                      ) : (
                        'Publish this event to open ticket sales first. Once published, you can trigger the one-time launch notification here.'
                      )
                    ) : broadcast?.status === 'ENQUEUED' ? (
                      <>
                        Initiated{' '}
                        {broadcast.initiatedAt
                          ? new Date(broadcast.initiatedAt).toLocaleString()
                          : ''}{' '}
                        · Enqueued for {broadcast.recipientCount ?? 0} active registrant(s).
                        Individual delivery retries are handled automatically by EmailOutbox.
                      </>
                    ) : broadcast?.status === 'ENQUEUE_FAILED' ? (
                      <>
                        Broadcast was initiated, but enqueueing encountered an error:{' '}
                        {broadcast.error || 'Unknown error'}. Resume enqueueing to safely
                        queue any remaining unsent registrations without duplicating
                        already-queued or sent emails.
                      </>
                    ) : broadcast?.isStaleEnqueueing ? (
                      'Broadcast enqueueing appears to have stalled after its lease expired. Resume enqueueing to safely queue any remaining unsent registrations without duplicating existing emails.'
                    ) : (
                      'Broadcast enqueueing is currently in progress.'
                    )}
                  </p>
                </div>

                {broadcast?.canRecover && (
                  <div className="shrink-0">
                    <button
                      type="button"
                      data-testid="recover-notify-pre-launch-btn"
                      onClick={() => recoverMutation.mutate(event.id)}
                      disabled={recoverMutation.isPending}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-mono uppercase font-bold tracking-wider transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${recoverMutation.isPending ? 'animate-spin' : ''}`}
                      />
                      <span>
                        {recoverMutation.isPending
                          ? 'Resuming...'
                          : 'Resume Failed Enqueue'}
                      </span>
                    </button>
                  </div>
                )}

                {broadcast?.canTrigger && (
                  <div className="shrink-0">
                    {confirmingNotify ? (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmingNotify(false)}
                          disabled={notifyMutation.isPending}
                          className="px-3 py-2 rounded-lg border border-stone-300 bg-white text-stone-700 text-xs font-mono"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          data-testid="confirm-notify-pre-launch-btn"
                          onClick={() => notifyMutation.mutate(event.id)}
                          disabled={notifyMutation.isPending}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-mono uppercase font-bold tracking-wider disabled:opacity-50 cursor-pointer"
                        >
                          <Send className="w-3.5 h-3.5" />
                          <span>
                            {notifyMutation.isPending
                              ? 'Queueing...'
                              : 'Confirm Send Once'}
                          </span>
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        data-testid="trigger-notify-pre-launch-btn"
                        onClick={() => setConfirmingNotify(true)}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-mono uppercase font-bold tracking-wider transition-colors cursor-pointer"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>Notify Waitlist</span>
                      </button>
                    )}
                  </div>
                )}
              </div>

              {entries.length === 0 && !hasPrevious ? (
                <div className="p-10 text-center border border-dashed border-stone-200 rounded-xl space-y-2">
                  <Clock className="w-6 h-6 text-stone-400 mx-auto" />
                  <p className="text-xs font-semibold text-stone-700">
                    No pre-launch registrations yet
                  </p>
                  <p className="text-[11px] text-stone-500">
                    Share your Pre-launch public link so attendees can sign up to be notified when tickets go live.
                  </p>
                </div>
              ) : entries.length === 0 ? (
                <div className="p-8 text-center border border-dashed border-stone-200 rounded-xl space-y-3">
                  <p className="text-xs font-semibold text-stone-700">
                    No registrations found on this page.
                  </p>
                  <button
                    type="button"
                    data-testid="pre-launch-prev-page-btn"
                    onClick={() => setOffsetForCurrentEvent(Math.max(0, pageOffset - pageLimit))}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-200 bg-white text-xs font-mono text-stone-700 hover:bg-stone-50 cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>Previous Page</span>
                  </button>
                </div>
              ) : (
                <div className="border border-stone-200 rounded-xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead className="bg-[#FAF8F5] border-b border-stone-200 text-stone-500 font-mono uppercase text-[10px]">
                        <tr>
                          <th className="px-4 py-3">Name</th>
                          <th className="px-4 py-3">Email</th>
                          <th className="px-4 py-3">Registration</th>
                          <th className="px-4 py-3">Launch Email</th>
                          <th className="px-4 py-3">Registered</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {entries.map((entry) => {
                          const regBadge = REGISTRATION_STATUS_BADGE[entry.status];
                          const emailBadge =
                            DELIVERY_STATUS_BADGE[entry.launchEmailStatus];
                          return (
                            <tr key={entry.id} className="hover:bg-stone-50/70">
                              <td className="px-4 py-3 font-medium text-stone-900">
                                {entry.fullName}
                              </td>
                              <td className="px-4 py-3 font-mono text-[11px] text-stone-600">
                                {entry.email}
                              </td>
                              <td className="px-4 py-3">
                                <span
                                  className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-mono uppercase font-bold border ${regBadge.className}`}
                                >
                                  {regBadge.label}
                                </span>
                              </td>
                              <td className="px-4 py-3">
                                <span
                                  className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-mono uppercase font-bold border ${emailBadge.className}`}
                                  title={entry.launchEmailLastError || undefined}
                                >
                                  {emailBadge.label}
                                </span>
                              </td>
                              <td className="px-4 py-3 font-mono text-[11px] text-stone-500 whitespace-nowrap">
                                {new Date(entry.createdAt).toLocaleDateString('en-US', {
                                  month: 'short',
                                  day: 'numeric',
                                  year: 'numeric',
                                })}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div
                    data-testid="pre-launch-pagination-bar"
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 border-t border-stone-200 bg-[#FAF8F5] text-xs"
                  >
                    <span
                      data-testid="pre-launch-pagination-range"
                      className="font-mono text-[11px] text-stone-600"
                    >
                      Showing {rangeStart}–{rangeEnd} of {totalEntries}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="pre-launch-prev-page-btn"
                        disabled={!hasPrevious || isFetching}
                        onClick={() =>
                          setOffsetForCurrentEvent(Math.max(0, pageOffset - pageLimit))
                        }
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-200 bg-white text-stone-700 hover:bg-stone-50 font-mono text-[11px] font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        <span>Previous</span>
                      </button>
                      <button
                        type="button"
                        data-testid="pre-launch-next-page-btn"
                        disabled={!hasNext || isFetching}
                        onClick={() => setOffsetForCurrentEvent(pageOffset + pageLimit)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-200 bg-white text-stone-700 hover:bg-stone-50 font-mono text-[11px] font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      >
                        <span>Next</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
