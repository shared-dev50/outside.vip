import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useOptionalAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { resolveOrganizerEventUiPermissions } from '../lib/eventPermissions';
import { invalidateEventAvailabilityQueries } from '../lib/queryCache';
import { OrganizerDashboardStats, OrganizerEventItem, PublishTierOverrideInput, User } from '../types';
import { formatPrice as formatSafePrice } from '../lib/fees';
import { OrganizerWaitlistModal } from '../components/organizer/OrganizerWaitlistModal';
import { OrganizerPreLaunchWaitlistModal } from '../components/organizer/OrganizerPreLaunchWaitlistModal';
import { IssueComplimentaryTicketModal } from '../components/organizer/IssueComplimentaryTicketModal';
import { EventTeamModal } from '../components/team/EventTeamModal';
import { EventPromotionsModal } from '../components/promotions/EventPromotionsModal';
import {
  EmailVerificationGate,
  OrganizerWorkspaceSetupBanner,
} from '../components/auth/EmailVerificationGate';
import { AuthFormCard } from '../components/auth/AuthFormCard';
import { EventCoverImage } from '../components/events/EventCoverImage';
import {
  Plus,
  Users,
  Calendar,
  Ticket,
  TrendingUp,
  Eye,
  Edit3,
  Trash2,
  Radio,
  Clock,
  MapPin,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  Search,
  RefreshCw,
  X,
  Sparkles,
  Building2,
  Ban,
  Bell,
  Gift,
} from 'lucide-react';

interface OrganizerDashboardPageProps {
  initialUser?: User | null;
  initialIsLoading?: boolean;
  initialEvents?: OrganizerEventItem[];
  initialStats?: OrganizerDashboardStats | null;
}

export const OrganizerDashboardPage: React.FC<OrganizerDashboardPageProps> = ({
  initialUser,
  initialIsLoading,
  initialEvents,
  initialStats,
}) => {
  const auth = useOptionalAuth();
  const user = initialUser !== undefined ? initialUser : auth?.user;
  const isLoading = initialIsLoading !== undefined ? initialIsLoading : (auth?.isLoading ?? false);
  const clearSessionState = auth?.clearSessionState;
  const queryClient = useQueryClient();

  // Sync body background with page theme to prevent bounce discoloration
  useEffect(() => {
    document.body.classList?.add('theme-editorial-body');
    return () => {
      document.body.classList?.remove('theme-editorial-body');
    };
  }, []);

  const [filterStatus, setFilterStatus] = useState<'ALL' | 'PUBLISHED' | 'PRE_LAUNCH' | 'DRAFT'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [notification, setNotification] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [eventToDelete, setEventToDelete] = useState<OrganizerEventItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [eventToCancel, setEventToCancel] = useState<OrganizerEventItem | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [soldOutTarget, setSoldOutTarget] = useState<{
    event: OrganizerEventItem;
    nextManuallySoldOut: boolean;
  } | null>(null);
  const [openSalesTarget, setOpenSalesTarget] = useState<OrganizerEventItem | null>(null);
  const [openSalesTierDrafts, setOpenSalesTierDrafts] = useState<
    Array<{
      tierId: string;
      name: string;
      priceInCents: number;
      currency: string;
      soldQuantity: number;
      reservedQuantity: number;
      totalCapacity: string;
      salesDisabled: boolean;
    }>
  >([]);
  const [openSalesError, setOpenSalesError] = useState<string | null>(null);
  const [openSalesNotifyAfterPublish, setOpenSalesNotifyAfterPublish] = useState(false);
  const [waitlistEvent, setWaitlistEvent] = useState<OrganizerEventItem | null>(null);
  const [preLaunchWaitlistEvent, setPreLaunchWaitlistEvent] = useState<OrganizerEventItem | null>(null);
  const [complimentaryEvent, setComplimentaryEvent] = useState<OrganizerEventItem | null>(null);
  const [teamEvent, setTeamEvent] = useState<OrganizerEventItem | null>(null);
  const [promotionsEvent, setPromotionsEvent] = useState<OrganizerEventItem | null>(null);

  const showNotification = (type: 'success' | 'error', message: string) => {
    setNotification({ type, message });
    setTimeout(() => setNotification(null), 4000);
  };

  const {
    data: fetchedStats,
    isLoading: rawIsLoadingStats,
    error: statsError,
    refetch: refetchStats,
  } = useQuery({
    queryKey: ['organizer-dashboard'],
    queryFn: () => api.organizer.getDashboard(),
    enabled: initialStats === undefined && Boolean(user && user.emailVerified !== false),
  });

  const {
    data: eventsData,
    isLoading: rawIsLoadingEvents,
    error: eventsError,
    refetch: refetchEvents,
  } = useQuery({
    queryKey: ['organizer-events'],
    queryFn: () => api.organizer.listEvents(),
    enabled: initialEvents === undefined && Boolean(user && user.emailVerified !== false),
  });

  const stats = initialStats !== undefined ? initialStats : fetchedStats;
  const isLoadingStats = initialStats !== undefined ? false : rawIsLoadingStats;
  const isLoadingEvents = initialEvents !== undefined ? false : rawIsLoadingEvents;

  const statsErrorStatus = (statsError as any)?.statusCode || (statsError as any)?.status;
  const eventsErrorStatus = (eventsError as any)?.statusCode || (eventsError as any)?.status;

  useEffect(() => {
    if (statsErrorStatus === 401 || eventsErrorStatus === 401) {
      clearSessionState?.();
    }
  }, [statsErrorStatus, eventsErrorStatus, clearSessionState]);

  const preLaunchMutation = useMutation({
    mutationFn: (eventId: string) => api.organizer.preLaunchEvent(eventId),
    onSuccess: (data, eventId) => {
      invalidateEventAvailabilityQueries(queryClient, eventId, data?.event?.slug);
      showNotification(
        'success',
        data.message || 'Event moved to Pre-launch. Public preview link is active while ticket sales remain disabled.'
      );
    },
    onError: (err: any) => {
      const status = err?.statusCode || err?.status;
      if (status === 401) {
        clearSessionState?.();
        return;
      }
      showNotification(
        'error',
        err?.message || 'Failed to move event to Pre-launch. Ensure venue, city, and at least one visible ticket tier are configured.'
      );
    },
  });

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
      setOpenSalesTarget(null);
      setOpenSalesError(null);
      setOpenSalesNotifyAfterPublish(false);

      if (variables.notifyPreLaunchAfterPublish) {
        try {
          const notifyRes = await api.organizer.notifyPreLaunchWaitlist(variables.eventId);
          queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
          queryClient.invalidateQueries({
            queryKey: ['organizer-pre-launch-waitlist', variables.eventId],
          });
          showNotification(
            'success',
            notifyRes.message ||
              'Event published and launch notification emails queued via EmailOutbox!'
          );
          return;
        } catch (notifyErr: any) {
          showNotification(
            'error',
            `Event is now published live, but launch notification could not be queued: ${notifyErr?.message || 'Please check the Pre-launch List panel.'}`
          );
          return;
        }
      }

      showNotification('success', data.message || 'Event published to Outside.vip discovery!');
    },
    onError: (err: any) => {
      const status = err?.statusCode || err?.status;
      if (status === 401) {
        clearSessionState?.();
        return;
      }
      const msg =
        err?.message ||
        'Failed to publish event. Ensure all required fields and ticket tiers are valid.';
      setOpenSalesError(msg);
      showNotification('error', msg);
    },
  });

  const openOpenSalesModal = (evt: OrganizerEventItem) => {
    const visibleTiers = (evt.ticketTiers || []).filter(
      (t) => !t.isHidden && t.status !== 'HIDDEN'
    );
    setOpenSalesTierDrafts(
      visibleTiers.map((t) => ({
        tierId: t.id,
        name: t.name,
        priceInCents: t.priceInCents,
        currency: t.currency || 'USD',
        soldQuantity: t.soldQuantity || 0,
        reservedQuantity: t.reservedQuantity || 0,
        totalCapacity: String(t.totalCapacity),
        salesDisabled: Boolean(t.salesDisabled) || t.status === 'PAUSED',
      }))
    );
    setOpenSalesError(null);
    setOpenSalesNotifyAfterPublish(false);
    setOpenSalesTarget(evt);
  };

  const handleConfirmOpenSales = () => {
    if (!openSalesTarget) return;
    if (openSalesTierDrafts.length === 0) {
      publishMutation.mutate({
        eventId: openSalesTarget.id,
        ...(openSalesNotifyAfterPublish ? { notifyPreLaunchAfterPublish: true } : {}),
      });
      return;
    }

    const tierOverrides: PublishTierOverrideInput[] = [];
    for (const draft of openSalesTierDrafts) {
      const parsedCapacity = Number(draft.totalCapacity);
      const minRequired = Math.max(1, draft.soldQuantity + draft.reservedQuantity);
      if (!Number.isInteger(parsedCapacity) || parsedCapacity < minRequired) {
        setOpenSalesError(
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

    setOpenSalesError(null);
    publishMutation.mutate({
      eventId: openSalesTarget.id,
      tierOverrides,
      ...(openSalesNotifyAfterPublish ? { notifyPreLaunchAfterPublish: true } : {}),
    });
  };

  const unpublishMutation = useMutation({
    mutationFn: (eventId: string) => api.organizer.unpublishEvent(eventId),
    onSuccess: (data, eventId) => {
      invalidateEventAvailabilityQueries(queryClient, eventId, data?.event?.slug);
      showNotification('success', data.message || 'Event reverted to draft status.');
    },
    onError: (err: any) => {
      const status = err?.statusCode || err?.status;
      if (status === 401) {
        clearSessionState?.();
        return;
      }
      showNotification('error', err?.message || 'Failed to unpublish event.');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (eventId: string) => api.organizer.deleteEvent(eventId),
    onSuccess: (data, eventId) => {
      invalidateEventAvailabilityQueries(queryClient, eventId);
      setEventToDelete(null);
      setIsDeleting(false);
      showNotification('success', data.message || 'Event deleted successfully.');
    },
    onError: (err: any) => {
      setIsDeleting(false);
      const status = err?.statusCode || err?.status;
      if (status === 401) {
        clearSessionState?.();
        return;
      }
      showNotification('error', err?.message || 'Failed to delete event. Events with sold tickets cannot be deleted.');
    },
  });

  const cancelMutation = useMutation({
    mutationFn: ({ eventId, reason }: { eventId: string; reason?: string }) =>
      api.organizer.cancelEvent(eventId, reason),
    onSuccess: (_data, variables) => {
      invalidateEventAvailabilityQueries(queryClient, variables.eventId);
      setEventToCancel(null);
      setCancelReason('');
      showNotification('success', 'This event occurrence has been cancelled.');
    },
    onError: (err: any) => {
      const status = err?.statusCode || err?.status;
      if (status === 401) {
        clearSessionState?.();
        return;
      }
      showNotification('error', err?.message || 'Failed to cancel event.');
    },
  });

  const manualSoldOutMutation = useMutation({
    mutationFn: ({ eventId, isManuallySoldOut }: { eventId: string; isManuallySoldOut: boolean }) =>
      api.organizer.setManualSoldOut(eventId, isManuallySoldOut),
    onSuccess: (data, variables) => {
      invalidateEventAvailabilityQueries(queryClient, variables.eventId, data?.event?.slug);
      setSoldOutTarget(null);
      showNotification(
        'success',
        data.message ||
          (variables.isManuallySoldOut
            ? 'Event marked as Sold Out.'
            : 'Ticket sales reopened successfully.')
      );
    },
    onError: (err: any) => {
      const status = err?.statusCode || err?.status;
      if (status === 401) {
        clearSessionState?.();
        return;
      }
      showNotification(
        'error',
        err?.message || 'Failed to update manual sold-out state for this event.'
      );
    },
  });

  const handleDeleteConfirm = () => {
    if (!eventToDelete) return;
    setIsDeleting(true);
    deleteMutation.mutate(eventToDelete.id);
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900 flex items-center justify-center p-4 selection:bg-stone-900 selection:text-white">
        <div className="flex items-center gap-2.5 text-xs font-mono uppercase tracking-wider text-stone-500">
          <RefreshCw className="w-4 h-4 animate-spin text-stone-700" />
          <span>Loading Organizer Studio...</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900 flex items-center justify-center p-4 selection:bg-stone-900 selection:text-white">
        <AuthFormCard
          badgeText="Organizer Portal"
          loginTitle="Sign In to Manage Events"
          loginSubtitle="Any verified Outside.vip member can create and host events while keeping full attendee ticket access."
          onSuccess={() => {
            refetchStats();
            refetchEvents();
          }}
        />
      </div>
    );
  }

  if (user.emailVerified === false) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900">
        <EmailVerificationGate
          title="Verify Your Email to Access Organizer Studio"
          onVerified={() => {
            refetchStats();
            refetchEvents();
          }}
        />
      </div>
    );
  }

  const rawEvents = initialEvents !== undefined ? initialEvents : (eventsData?.events || []);
  const isPlatformAdmin = user.role === 'ADMIN';
  const ownedEvents = rawEvents.filter((evt) => evt.isOwner ?? evt.organizerId === user.id);
  const assignedAdminEvents = rawEvents.filter(
    (evt) => !(evt.isOwner ?? evt.organizerId === user.id)
  );
  const isAssignedAdminOnlyView = ownedEvents.length === 0 && assignedAdminEvents.length > 0;
  const isMixedRoleView = ownedEvents.length > 0 && assignedAdminEvents.length > 0;
  const useCombinedEventKpis = isAssignedAdminOnlyView || isMixedRoleView;

  const isEventRevenueVisible = (evt: OrganizerEventItem) =>
    Boolean(evt.isOwner ?? evt.organizerId === user.id) ||
    isPlatformAdmin ||
    Boolean(evt.permissions?.canViewOrders);

  const displayedTotalEvents = useCombinedEventKpis
    ? rawEvents.length
    : stats?.totalEvents ?? ownedEvents.length;
  const displayedPublishedEvents = useCombinedEventKpis
    ? rawEvents.filter((e) => e.status === 'PUBLISHED').length
    : stats?.publishedEvents ?? ownedEvents.filter((e) => e.status === 'PUBLISHED').length;
  const displayedDraftEvents = useCombinedEventKpis
    ? rawEvents.filter((e) => e.status === 'DRAFT').length
    : stats?.draftEvents ?? ownedEvents.filter((e) => e.status === 'DRAFT').length;
  const displayedTicketsSold = useCombinedEventKpis
    ? rawEvents.reduce((sum, e) => sum + (e.ticketsSold || 0), 0)
    : stats?.ticketsSold ?? 0;

  // S4R-06: Strictly aggregate revenue ONLY from events where the user holds financial visibility
  // (event owner, Platform Admin, or Event Admin with canViewOrders: true). Never aggregate or
  // expose restricted Event Admin revenue, and clearly distinguish restricted from $0.00.
  const financiallyVisibleEvents = rawEvents.filter(isEventRevenueVisible);
  const hasRestrictedRevenueEvents =
    rawEvents.length > 0 && financiallyVisibleEvents.length < rawEvents.length;
  const permittedRevenueCents = financiallyVisibleEvents.reduce(
    (sum, e) => sum + (e.revenueInCents || 0),
    0
  );
  const formatUsd = (cents: number) =>
    `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const displayedRevenueFormatted = useCombinedEventKpis
    ? financiallyVisibleEvents.length === 0
      ? 'Restricted'
      : formatUsd(permittedRevenueCents)
    : stats?.grossRevenueFormatted ?? '$0';

  const displayedRevenueSubtitle = useCombinedEventKpis
    ? financiallyVisibleEvents.length === 0
      ? 'Requires View Orders permission'
      : hasRestrictedRevenueEvents
        ? 'Permitted events only (some restricted)'
        : isMixedRoleView
          ? 'Owned & permitted admin events'
          : 'Permitted assigned events'
    : 'Completed transactions';
  const filteredEvents = rawEvents.filter((evt) => {
    if (filterStatus === 'PUBLISHED' && evt.status !== 'PUBLISHED') return false;
    if (filterStatus === 'PRE_LAUNCH' && evt.status !== 'PRE_LAUNCH') return false;
    if (filterStatus === 'DRAFT' && evt.status !== 'DRAFT') return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchTitle = evt.title.toLowerCase().includes(q);
      const matchCity = evt.city.toLowerCase().includes(q);
      const matchVenue = evt.venueName.toLowerCase().includes(q);
      return matchTitle || matchCity || matchVenue;
    }
    return true;
  });

  return (
    <div className="relative min-h-screen bg-[#FAF8F5] text-stone-900 selection:bg-stone-900 selection:text-white overflow-x-hidden">
      <div className="absolute inset-0 pointer-events-none overflow-hidden select-none" aria-hidden="true">
        <svg
          className="absolute -top-10 -left-10 w-80 sm:w-96 h-80 sm:h-96 opacity-25 text-[#D8D2C5]"
          viewBox="0 0 400 400"
          fill="none"
          stroke="currentColor"
          strokeWidth="1"
        >
          <path d="M-50,100 C80,80 120,220 280,180 C360,160 420,240 450,300" />
          <path d="M-50,130 C90,110 140,240 300,200 C380,180 430,260 460,330" />
          <path d="M-50,160 C100,140 160,260 320,220 C400,200 440,280 470,360" />
          <path d="M-50,190 C110,170 180,280 340,240 C420,220 450,300 480,390" />
          <path d="M-50,220 C120,200 200,300 360,260 C440,240 460,320 490,420" />
        </svg>

        <svg
          className="absolute -top-6 -right-10 w-72 sm:w-88 h-72 sm:h-88 opacity-20 text-[#D8D2C5]"
          viewBox="0 0 350 350"
          fill="none"
          stroke="currentColor"
          strokeWidth="0.8"
        >
          <path d="M100,-20 C140,90 220,120 370,160" />
          <path d="M70,-20 C120,110 200,150 370,200" />
          <path d="M40,-20 C100,130 180,180 370,240" />
          <path d="M10,-20 C80,150 160,210 370,280" />
        </svg>

        <div className="absolute top-10 left-6 sm:left-12 grid grid-cols-4 gap-2 opacity-30 text-stone-400 font-mono text-[9px]">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i}>+</span>
          ))}
        </div>
      </div>

      {notification && (
        <div className="fixed top-20 right-4 z-50 max-w-md animate-in slide-in-from-top-2">
          <div
            className={`p-4 rounded-xl border text-xs font-medium flex items-center gap-3 shadow-xl backdrop-blur-md ${
              notification.type === 'success'
                ? 'bg-white/95 border-emerald-300 text-stone-900'
                : 'bg-white/95 border-rose-300 text-stone-900'
            }`}
          >
            {notification.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600" />
            ) : (
              <AlertCircle className="w-5 h-5 shrink-0 text-rose-600" />
            )}
            <div className="flex-1 text-stone-800">{notification.message}</div>
            <button
              onClick={() => setNotification(null)}
              className="text-stone-400 hover:text-stone-700"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      <div className="relative z-10 max-w-[1536px] mx-auto px-4 sm:px-6 lg:px-8 xl:px-10 py-8 sm:py-10 space-y-8">
        {!isAssignedAdminOnlyView && (
          <OrganizerWorkspaceSetupBanner
            onCreated={() => {
              refetchStats();
              refetchEvents();
            }}
          />
        )}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-6 border-b border-stone-200/90">
          <div>
            <div className="flex items-center gap-2 mb-1.5">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#EFECE5]/80 border border-[#DDD7CB]/70 text-[#7A7165] text-[10px] sm:text-[11px] font-mono uppercase tracking-[0.22em] font-bold shadow-xs">
                <span className="w-1.5 h-1.5 rounded-full bg-[#96846D]" />
                <span>Organizer Workspace</span>
                <span className="text-stone-400">•</span>
                <span className="text-stone-600 font-medium">
                  {user.organizer?.displayName || user.name}
                </span>
              </div>
            </div>
            <h1 className="font-display font-extrabold text-2xl sm:text-3xl lg:text-4xl text-stone-900 tracking-tight">
              Event Management & Inventory
            </h1>
            <p className="text-xs sm:text-sm text-stone-600 mt-1 max-w-2xl font-sans">
              Create and manage event drafts, configure multi-tier ticket capacity, and monitor live sales performance across your events.
            </p>
          </div>

          <div className="flex items-center gap-3 w-full sm:w-auto">
            <button
              onClick={() => {
                refetchStats();
                refetchEvents();
              }}
              className="p-2.5 rounded-xl bg-white hover:bg-stone-100 dark:bg-[#15171E] dark:hover:bg-[#242834] text-stone-600 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2A2F3D] dark:hover:border-[#3A4154] shadow-2xs transition-colors"
              title="Refresh data"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
            <Link
              to="/organizer/finance"
              className="group inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white hover:bg-stone-100 dark:bg-[#15171E] dark:hover:bg-[#242834] text-stone-700 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2A2F3D] dark:hover:border-[#3A4154] shadow-2xs font-semibold text-xs sm:text-sm font-mono transition-colors"
              title="Finance & Organisation Settings"
            >
              <Building2 className="w-4 h-4 text-stone-500 dark:text-[#B8B2A8] group-hover:text-stone-900 dark:group-hover:text-[#F3F1EC] transition-colors" />
              <span>Finance & Org</span>
            </Link>
            <Link
              to="/organizer/events/new"
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-stone-900 hover:bg-black text-white font-semibold text-xs sm:text-sm font-mono uppercase tracking-wider transition-all duration-200 shadow-xs hover:shadow-sm"
            >
              <Plus className="w-4 h-4" />
              Create Event
            </Link>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3.5 sm:gap-4">
          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-stone-200/90 shadow-xs hover:border-stone-300 transition-colors space-y-2">
            <div className="flex items-center justify-between text-stone-500">
              <span className="text-[10px] sm:text-[11px] font-mono uppercase tracking-wider font-semibold">
                {isAssignedAdminOnlyView ? 'Assigned Events' : 'Total Events'}
              </span>
              <Calendar className="w-4 h-4 text-stone-400" />
            </div>
            <div className="font-display font-black text-2xl sm:text-3xl text-stone-900">
              {isLoadingStats && !useCombinedEventKpis ? '—' : displayedTotalEvents}
            </div>
            <div className="text-[11px] font-mono text-stone-400">
              {isAssignedAdminOnlyView
                ? 'Event Admin access'
                : isMixedRoleView
                  ? `${ownedEvents.length} owned · ${assignedAdminEvents.length} admin`
                  : 'Across all lifecycles'}
            </div>
          </div>

          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-stone-200/90 shadow-xs hover:border-stone-300 transition-colors space-y-2">
            <div className="flex items-center justify-between text-stone-500">
              <span className="text-[10px] sm:text-[11px] font-mono uppercase tracking-wider font-semibold">
                Live Published
              </span>
              <Radio className="w-4 h-4 text-emerald-600" />
            </div>
            <div className="font-display font-black text-2xl sm:text-3xl text-emerald-800">
              {isLoadingStats && !useCombinedEventKpis ? '—' : displayedPublishedEvents}
            </div>
            <div className="text-[11px] font-mono text-stone-400">
              Visible on discovery
            </div>
          </div>

          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-stone-200/90 shadow-xs hover:border-stone-300 transition-colors space-y-2">
            <div className="flex items-center justify-between text-stone-500">
              <span className="text-[10px] sm:text-[11px] font-mono uppercase tracking-wider font-semibold">
                Drafts
              </span>
              <Clock className="w-4 h-4 text-amber-600" />
            </div>
            <div className="font-display font-black text-2xl sm:text-3xl text-amber-800">
              {isLoadingStats && !useCombinedEventKpis ? '—' : displayedDraftEvents}
            </div>
            <div className="text-[11px] font-mono text-stone-400">
              Unpublished workflows
            </div>
          </div>

          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-stone-200/90 shadow-xs hover:border-stone-300 transition-colors space-y-2">
            <div className="flex items-center justify-between text-stone-500">
              <span className="text-[10px] sm:text-[11px] font-mono uppercase tracking-wider font-semibold">
                Tickets Sold
              </span>
              <Ticket className="w-4 h-4 text-stone-400" />
            </div>
            <div className="font-display font-black text-2xl sm:text-3xl text-stone-900">
              {isLoadingStats && !useCombinedEventKpis ? '—' : displayedTicketsSold.toLocaleString()}
            </div>
            <div className="text-[11px] font-mono text-stone-400">
              {isAssignedAdminOnlyView
                ? 'Across assigned events'
                : isMixedRoleView
                  ? 'Across owned & assigned events'
                  : 'Actual database sales'}
            </div>
          </div>

          <div className="col-span-2 sm:col-span-3 lg:col-span-1 p-4 sm:p-5 rounded-2xl bg-white border border-stone-200/90 shadow-xs hover:border-stone-300 transition-colors space-y-2">
            <div className="flex items-center justify-between text-stone-500">
              <span className="text-[10px] sm:text-[11px] font-mono uppercase tracking-wider font-semibold">
                Recorded Revenue
              </span>
              <TrendingUp className="w-4 h-4 text-emerald-600" />
            </div>
            <div className="font-display font-black text-2xl sm:text-3xl text-stone-900 truncate">
              {isLoadingStats && !useCombinedEventKpis ? '—' : displayedRevenueFormatted}
            </div>
            <div className="text-[11px] font-mono text-stone-400">
              {displayedRevenueSubtitle}
            </div>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-2">
          <div className="flex items-center p-1 rounded-xl bg-[#EFECE5]/80 dark:bg-[#191C25] border border-[#DDD7CB]/80 dark:border-[#2A2F3D] text-xs font-mono shadow-2xs">
            <button
              onClick={() => setFilterStatus('ALL')}
              className={`px-3.5 py-1.5 rounded-lg transition-all font-semibold ${
                filterStatus === 'ALL'
                  ? 'bg-white dark:bg-[#2B3140] text-stone-900 dark:text-[#F3F1EC] shadow-xs border border-stone-200/80 dark:border-[#3A4154] font-bold'
                  : 'text-stone-600 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC] dark:hover:bg-[#222634]'
              }`}
            >
              All ({rawEvents.length})
            </button>
            <button
              onClick={() => setFilterStatus('PUBLISHED')}
              className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 font-semibold ${
                filterStatus === 'PUBLISHED'
                  ? 'bg-white dark:bg-[#2B3140] text-emerald-800 dark:text-emerald-300 shadow-xs border border-emerald-200/80 dark:border-emerald-500/40 font-bold'
                  : 'text-stone-600 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC] dark:hover:bg-[#222634]'
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 dark:bg-emerald-400" />
              Published ({rawEvents.filter((e) => e.status === 'PUBLISHED').length})
            </button>
            <button
              onClick={() => setFilterStatus('PRE_LAUNCH')}
              className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 font-semibold ${
                filterStatus === 'PRE_LAUNCH'
                  ? 'bg-white dark:bg-[#2B3140] text-indigo-800 dark:text-indigo-300 shadow-xs border border-indigo-200/80 dark:border-indigo-500/40 font-bold'
                  : 'text-stone-600 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC] dark:hover:bg-[#222634]'
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 dark:bg-indigo-400" />
              Pre-launch ({rawEvents.filter((e) => e.status === 'PRE_LAUNCH').length})
            </button>
            <button
              onClick={() => setFilterStatus('DRAFT')}
              className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 font-semibold ${
                filterStatus === 'DRAFT'
                  ? 'bg-white dark:bg-[#2B3140] text-amber-800 dark:text-amber-300 shadow-xs border border-amber-200/80 dark:border-amber-500/40 font-bold'
                  : 'text-stone-600 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC] dark:hover:bg-[#222634]'
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
              Drafts ({rawEvents.filter((e) => e.status === 'DRAFT').length})
            </button>
          </div>

          <div className="relative w-full sm:w-80">
            <Search className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Filter by title, venue, or city..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-4 py-2 rounded-xl bg-white border border-stone-200 text-xs text-stone-900 placeholder-stone-400 focus:outline-none focus:border-stone-900 focus:ring-1 focus:ring-stone-900 transition-colors font-sans shadow-2xs"
            />
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-stone-200/90 overflow-hidden shadow-xs">
          {isLoadingEvents ? (
            <div className="p-16 text-center space-y-3">
              <RefreshCw className="w-6 h-6 animate-spin text-stone-800 mx-auto" />
              <div className="text-xs font-mono text-stone-500 uppercase tracking-wider">
                Loading your experiences...
              </div>
            </div>
          ) : filteredEvents.length === 0 ? (
            <div className="p-12 sm:p-16 text-center space-y-5 max-w-lg mx-auto">
              <div className="w-14 h-14 rounded-2xl bg-[#EFECE5] border border-[#DDD7CB] flex items-center justify-center mx-auto text-stone-700 shadow-2xs">
                <Sparkles className="w-7 h-7" />
              </div>
              <div className="space-y-1.5">
                <h3 className="font-display font-bold text-lg text-stone-900">
                  {rawEvents.length === 0
                    ? 'No events created yet'
                    : 'No matching events found'}
                </h3>
                <p className="text-xs text-stone-600 leading-relaxed font-sans">
                  {rawEvents.length === 0
                    ? 'Begin by creating your first event draft. You can configure multiple ticket tiers, set capacity, and preview the experience before publishing.'
                    : 'Try clearing your search query or switching the status filter.'}
                </p>
              </div>
              {rawEvents.length === 0 ? (
                <Link
                  to="/organizer/events/new"
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-stone-900 hover:bg-black text-white font-semibold text-xs font-mono uppercase tracking-wider transition-all duration-200 shadow-xs"
                >
                  <Plus className="w-4 h-4" />
                  Create First Event Draft
                </Link>
              ) : (
                <button
                  onClick={() => {
                    setFilterStatus('ALL');
                    setSearchQuery('');
                  }}
                  className="px-4 py-2 rounded-xl border border-stone-200 text-xs font-mono text-stone-600 hover:text-stone-900 hover:bg-stone-50 shadow-2xs transition-colors"
                >
                  Reset Filters
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto min-w-full overscroll-x-contain">
              <table className="w-full text-left text-xs border-collapse min-w-[1020px] lg:min-w-full">
                <thead className="bg-[#FAF8F5]/80 text-stone-500 font-mono uppercase tracking-wider border-b border-stone-200/90 text-[11px] font-bold select-none">
                  <tr>
                    <th className="px-6 py-4 w-[28%] min-w-[280px]">Event</th>
                    <th className="px-6 py-4 w-[22%] min-w-[210px]">Schedule &amp; Location</th>
                    <th className="px-6 py-4 w-[12%] min-w-[120px]">Status</th>
                    <th className="px-6 py-4 w-[16%] min-w-[160px]">Tickets Sold</th>
                    <th className="px-6 py-4 w-[10%] min-w-[110px]">Revenue</th>
                    <th className="px-6 py-4 w-[12%] min-w-[170px] text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {filteredEvents.map((evt) => {
                    const isPublished = evt.status === 'PUBLISHED';
                    const isPreLaunch = evt.status === 'PRE_LAUNCH';
                    const sold = evt.ticketsSold || 0;
                    const capacity = evt.totalCapacity || 1;
                    const percent = Math.min(100, Math.round((sold / capacity) * 100));
                    const uiPerms = resolveOrganizerEventUiPermissions(evt, user);
                    const isEventOwner = uiPerms.isEventOwner;
                    const canManageTeam = uiPerms.canManageTeam;
                    const canViewPromotions = uiPerms.canViewPromotions;
                    const canViewWaitlist = uiPerms.canViewWaitlist;
                    const canEditDetails = uiPerms.canEditDetails;
                    const canManageTickets = uiPerms.canManageTickets;
                    const canIssueComplimentaryTickets = uiPerms.canIssueComplimentaryTickets;
                    const canEditEvent = uiPerms.canEditEvent;
                    const canCancelEvent = uiPerms.canCancelOccurrence;
                    const canPreviewEvent = uiPerms.canPreviewEvent;
                    const canPublishOrUnpublish = uiPerms.canPublishOrUnpublish;
                    const canDeleteEvent = uiPerms.canDeleteEvent && evt.status === 'DRAFT' && sold === 0;
                    const canSeeEventRevenue = uiPerms.canViewOrders;

                    return (
                      <tr
                        key={evt.id}
                        className="hover:bg-stone-50/70 dark:hover:bg-[#1E222C] transition-colors group"
                      >
                        <td className="px-6 py-4.5 align-middle">
                          <div className="flex items-center gap-3.5">
                            <EventCoverImage
                              src={evt.coverImageUrl}
                              alt={evt.title}
                              mode="fixed"
                              fallbackSrc="https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=400&q=80"
                              containerClassName="w-14 h-14 rounded-xl bg-stone-900 border border-stone-200/80 dark:border-[#2E3446] shrink-0 shadow-2xs"
                            />
                            <div className="space-y-1 min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-bold text-stone-900 dark:text-[#F3F1EC] text-sm truncate max-w-sm xl:max-w-md group-hover:text-stone-700 dark:group-hover:text-white transition-colors">
                                  {evt.title}
                                </span>
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[9px] font-mono uppercase tracking-wider font-bold border shrink-0 ${
                                    isEventOwner
                                      ? 'bg-stone-900 text-white border-stone-900 dark:bg-[#F3F1EC] dark:text-[#121318] dark:border-[#F3F1EC]'
                                      : 'bg-purple-50 text-purple-800 border-purple-200 dark:bg-purple-500/15 dark:text-purple-300 dark:border-purple-500/35'
                                  }`}
                                >
                                  {isEventOwner ? 'Owner' : 'Event Admin'}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 text-[11px] font-mono text-stone-400">
                                <span className="px-2 py-0.5 rounded-full bg-[#EFECE5] border border-[#DDD7CB]/70 text-[#7A7165] font-semibold text-[10px] uppercase tracking-wider">
                                  {evt.category}
                                </span>
                                <span>•</span>
                                <span className="truncate max-w-[200px]">
                                  /{evt.slug}
                                </span>
                              </div>
                            </div>
                          </div>
                        </td>

                        <td className="px-6 py-4.5 align-middle text-stone-700">
                          <div className="space-y-1">
                            <div className="font-semibold text-stone-900 flex items-center gap-1.5 whitespace-nowrap">
                              <Calendar className="w-3.5 h-3.5 text-stone-400 shrink-0" />
                              {new Date(evt.startAt).toLocaleDateString('en-US', {
                                weekday: 'short',
                                month: 'short',
                                day: 'numeric',
                                year: 'numeric',
                              })}
                            </div>
                            <div className="text-[11px] text-stone-500 flex items-center gap-1.5 truncate max-w-[240px]">
                              <MapPin className="w-3.5 h-3.5 text-stone-400 shrink-0" />
                              <span className="truncate">
                                {evt.venueName ? `${evt.venueName}, ` : ''}{evt.city}
                              </span>
                            </div>
                          </div>
                        </td>

                        <td className="px-6 py-4.5 align-middle">
                          <div className="flex flex-col items-start gap-1.5">
                            {isPublished ? (
                              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-mono uppercase tracking-wider font-bold bg-emerald-50 text-emerald-800 border border-emerald-300/80 shadow-2xs">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
                                Published
                              </span>
                            ) : isPreLaunch ? (
                              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-mono uppercase tracking-wider font-bold bg-indigo-50 text-indigo-800 border border-indigo-300/80 shadow-2xs">
                                <span className="w-1.5 h-1.5 rounded-full bg-indigo-600" />
                                Pre-launch
                              </span>
                            ) : evt.status === 'CANCELLED' ? (
                              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-mono uppercase tracking-wider font-bold bg-rose-50 text-rose-800 border border-rose-300/80 shadow-2xs">
                                <span className="w-1.5 h-1.5 rounded-full bg-rose-600" />
                                Cancelled
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-mono uppercase tracking-wider font-bold bg-amber-50 text-amber-800 border border-amber-300/80 shadow-2xs">
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                                Draft
                              </span>
                            )}
                            {!isPreLaunch && evt.isManuallySoldOut ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-mono uppercase tracking-wider font-bold bg-rose-50 text-rose-800 border border-rose-300/80 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/35">
                                Manually Sold Out
                              </span>
                            ) : !isPreLaunch && evt.isSoldOut ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-mono uppercase tracking-wider font-bold bg-stone-100 text-stone-700 border border-stone-300/80 dark:bg-[#242834] dark:text-[#CBC6BC] dark:border-[#3A4154]">
                                Sold Out
                              </span>
                            ) : null}
                          </div>
                        </td>

                        <td className="px-6 py-4.5 align-middle">
                          <div className="space-y-1.5 max-w-[180px]">
                            <div className="flex justify-between font-mono text-[11px]">
                              <span className="text-stone-900 font-bold">
                                {sold} sold
                              </span>
                              <span className="text-stone-400 font-normal">
                                / {capacity}
                              </span>
                            </div>
                            <div className="w-full h-1.5 rounded-full bg-stone-100 dark:bg-[#242834] border border-stone-200/60 dark:border-[#2E3446] overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all ${
                                  percent >= 100
                                    ? 'bg-rose-500'
                                    : percent > 75
                                    ? 'bg-amber-500'
                                    : 'bg-stone-900 dark:bg-[#E5E0D6]'
                                }`}
                                style={{ width: `${percent}%` }}
                              />
                            </div>
                          </div>
                        </td>

                        <td className="px-6 py-4.5 align-middle font-mono font-bold text-sm text-stone-900 whitespace-nowrap">
                          {canSeeEventRevenue ? (evt.revenueFormatted || '$0') : '—'}
                        </td>

                        <td className="px-6 py-4.5 align-middle text-right">
                          <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                            {canManageTeam && (
                              <button
                                type="button"
                                onClick={() => setTeamEvent(evt)}
                                className="p-2 rounded-lg bg-stone-100/80 hover:bg-stone-200/80 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-600 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2E3446] dark:hover:border-[#49526B] transition-colors shadow-2xs cursor-pointer"
                                title="Manage Event Team & Hosts"
                              >
                                <Users className="w-3.5 h-3.5" />
                              </button>
                            )}

                            {canViewPromotions && (
                              <button
                                type="button"
                                onClick={() => setPromotionsEvent(evt)}
                                className="p-2 rounded-lg bg-stone-100/80 hover:bg-stone-200/80 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-600 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2E3446] dark:hover:border-[#49526B] transition-colors shadow-2xs cursor-pointer"
                                title="Campaign Links & Traffic Analytics"
                              >
                                <TrendingUp className="w-3.5 h-3.5 text-stone-700" />
                              </button>
                            )}

                            {canIssueComplimentaryTickets && (
                              <button
                                type="button"
                                onClick={() => setComplimentaryEvent(evt)}
                                className="p-2 rounded-lg bg-indigo-50/80 hover:bg-indigo-100 dark:bg-indigo-500/15 dark:hover:bg-indigo-500/25 text-indigo-700 hover:text-indigo-900 dark:text-indigo-300 dark:hover:text-indigo-200 border border-indigo-200/90 dark:border-indigo-500/35 transition-colors shadow-2xs cursor-pointer"
                                title="Issue Complimentary Ticket"
                                aria-label="Issue Complimentary Ticket"
                              >
                                <Gift className="w-3.5 h-3.5" />
                              </button>
                            )}

                            {(isEventOwner || isPlatformAdmin) &&
                              (isPreLaunch ||
                                (evt.preLaunchWaitlistTotalCount ?? 0) > 0 ||
                                (evt.preLaunchBroadcastStatus &&
                                  evt.preLaunchBroadcastStatus !== 'NOT_STARTED')) && (
                                <button
                                  type="button"
                                  data-testid={`open-pre-launch-waitlist-${evt.id}`}
                                  onClick={() => setPreLaunchWaitlistEvent(evt)}
                                  className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-indigo-50/90 hover:bg-indigo-100 dark:bg-indigo-500/15 dark:hover:bg-indigo-500/25 text-indigo-700 hover:text-indigo-900 dark:text-indigo-300 border border-indigo-200/90 dark:border-indigo-500/35 text-[11px] font-mono font-semibold transition-colors shadow-2xs cursor-pointer"
                                  title="View Pre-launch Notification List & Broadcast Status"
                                >
                                  <Bell className="w-3.5 h-3.5" />
                                  {(evt.preLaunchWaitlistActiveCount ?? 0) > 0 && (
                                    <span>{evt.preLaunchWaitlistActiveCount}</span>
                                  )}
                                </button>
                              )}

                            {canViewWaitlist && (
                              <button
                                type="button"
                                onClick={() => setWaitlistEvent(evt)}
                                className="p-2 rounded-lg bg-stone-100/80 hover:bg-stone-200/80 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-600 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2E3446] dark:hover:border-[#49526B] transition-colors shadow-2xs cursor-pointer"
                                title="View Event Waitlist"
                              >
                                <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                              </button>
                            )}

                            {canPreviewEvent && (
                              <Link
                                to={`/organizer/events/${evt.id}/preview`}
                                className="p-2 rounded-lg bg-stone-100/80 hover:bg-stone-200/80 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-600 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2E3446] dark:hover:border-[#49526B] transition-colors shadow-2xs"
                                title="Preview Event (Organizer Mode)"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </Link>
                            )}

                            {canEditEvent && (
                              <Link
                                to={uiPerms.editPath}
                                className="p-2 rounded-lg bg-stone-100/80 hover:bg-stone-200/80 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-600 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2E3446] dark:hover:border-[#49526B] transition-colors shadow-2xs"
                                title={uiPerms.editLabel}
                              >
                                {canManageTickets && !canEditDetails ? (
                                  <Ticket className="w-3.5 h-3.5" />
                                ) : (
                                  <Edit3 className="w-3.5 h-3.5" />
                                )}
                              </Link>
                            )}

                            {canCancelEvent && (
                              <button
                                type="button"
                                onClick={() => {
                                  setCancelReason('');
                                  setEventToCancel(evt);
                                }}
                                className="p-2 rounded-lg bg-rose-50 hover:bg-rose-100 dark:bg-rose-500/15 dark:hover:bg-rose-500/25 text-rose-700 hover:text-rose-900 dark:text-rose-300 dark:hover:text-rose-200 border border-rose-200 dark:border-rose-500/35 transition-colors shadow-2xs cursor-pointer"
                                title="Cancel Event Occurrence"
                              >
                                <Ban className="w-3.5 h-3.5" />
                              </button>
                            )}

                            {uiPerms.canManageSoldOut && (isPublished || Boolean(evt.isManuallySoldOut)) && (
                              evt.isManuallySoldOut ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSoldOutTarget({ event: evt, nextManuallySoldOut: false })
                                  }
                                  disabled={manualSoldOutMutation.isPending}
                                  className="px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-500/15 dark:hover:bg-emerald-500/25 text-emerald-800 hover:text-emerald-900 dark:text-emerald-300 dark:hover:text-emerald-200 border border-emerald-300/80 dark:border-emerald-500/35 text-[11px] font-mono uppercase font-semibold tracking-wider transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
                                  title="Reopen ticket sales (respecting real remaining inventory)"
                                >
                                  Reopen Ticket Sales
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSoldOutTarget({ event: evt, nextManuallySoldOut: true })
                                  }
                                  disabled={manualSoldOutMutation.isPending}
                                  className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-700 hover:text-stone-900 dark:text-[#F3F1EC] dark:hover:text-white border border-stone-300 dark:border-[#3A4154] text-[11px] font-mono uppercase font-semibold tracking-wider transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
                                  title="Manually mark event as Sold Out"
                                >
                                  Mark as Sold Out
                                </button>
                              )
                            )}

                            {canPublishOrUnpublish && (
                              isPublished ? (
                                <button
                                  onClick={() => unpublishMutation.mutate(evt.id)}
                                  disabled={unpublishMutation.isPending}
                                  className="px-3 py-1.5 rounded-lg bg-white hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-700 hover:text-stone-900 dark:text-[#F3F1EC] dark:hover:text-white border border-stone-300 dark:border-[#3A4154] text-[11px] font-mono uppercase font-semibold tracking-wider transition-colors shadow-2xs disabled:opacity-50"
                                  title="Unpublish event (hide from discovery)"
                                >
                                  Unpublish
                                </button>
                              ) : isPreLaunch ? (
                                <>
                                  <button
                                    onClick={() => unpublishMutation.mutate(evt.id)}
                                    disabled={unpublishMutation.isPending}
                                    className="px-3 py-1.5 rounded-lg bg-white hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-700 hover:text-stone-900 dark:text-[#F3F1EC] dark:hover:text-white border border-stone-300 dark:border-[#3A4154] text-[11px] font-mono uppercase font-semibold tracking-wider transition-colors shadow-2xs disabled:opacity-50"
                                    title="Move back to Draft (hide public pre-launch page)"
                                  >
                                    Unpublish
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => openOpenSalesModal(evt)}
                                    disabled={publishMutation.isPending}
                                    className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-mono uppercase font-semibold tracking-wider transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
                                    title="Configure initial sellable capacities and publish live"
                                  >
                                    Open Sales
                                  </button>
                                </>
                              ) : evt.status === 'DRAFT' ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => preLaunchMutation.mutate(evt.id)}
                                    disabled={preLaunchMutation.isPending}
                                    className="px-2.5 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-500/15 dark:hover:bg-indigo-500/25 text-indigo-800 hover:text-indigo-900 dark:text-indigo-300 border border-indigo-300/80 dark:border-indigo-500/35 text-[11px] font-mono uppercase font-semibold tracking-wider transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
                                    title="Open public pre-launch page with ticket sales disabled"
                                  >
                                    Pre-launch
                                  </button>
                                  <button
                                    onClick={() => publishMutation.mutate({ eventId: evt.id })}
                                    disabled={publishMutation.isPending}
                                    className="px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-[11px] font-mono uppercase font-semibold tracking-wider transition-colors shadow-2xs disabled:opacity-50"
                                    title="Publish event to Outside.vip"
                                  >
                                    Publish
                                  </button>
                                </>
                              ) : null
                            )}

                            {(isPublished || isPreLaunch) && (
                              <Link
                                to={`/events/${evt.slug}`}
                                className="p-2 rounded-lg bg-stone-100/80 hover:bg-stone-200/80 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-600 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2E3446] dark:hover:border-[#49526B] transition-colors shadow-2xs"
                                title={isPreLaunch ? 'View Public Pre-launch Page' : 'View Live Public Event'}
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </Link>
                            )}

                            {canDeleteEvent && (
                              <button
                                onClick={() => setEventToDelete(evt)}
                                className="p-2 rounded-lg bg-rose-50 hover:bg-rose-100 dark:bg-rose-500/15 dark:hover:bg-rose-500/25 text-rose-700 hover:text-rose-900 dark:text-rose-300 dark:hover:text-rose-200 border border-rose-200 dark:border-rose-500/35 transition-colors shadow-2xs"
                                title="Delete Draft Event"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {eventToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-950/40 backdrop-blur-sm animate-in fade-in">
          <div className="max-w-md w-full bg-white border border-stone-200/90 rounded-2xl p-6 space-y-4 shadow-2xl">
            <div className="flex items-center gap-3 text-rose-600">
              <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-center">
                <Trash2 className="w-5 h-5 text-rose-600" />
              </div>
              <div>
                <h3 className="font-display font-bold text-base text-stone-900">
                  Delete Draft Event?
                </h3>
                <span className="text-[11px] font-mono text-stone-500">
                  This action cannot be undone.
                </span>
              </div>
            </div>

            <p className="text-xs text-stone-600 leading-relaxed font-sans">
              Are you sure you want to permanently delete{' '}
              <strong className="text-stone-900">"{eventToDelete.title}"</strong> and all its associated draft ticket tiers?
            </p>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setEventToDelete(null)}
                disabled={isDeleting}
                className="px-4 py-2 rounded-xl border border-stone-200 text-xs font-mono text-stone-600 hover:text-stone-900 hover:bg-stone-50 transition-colors shadow-2xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeleteConfirm}
                disabled={isDeleting}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-semibold text-xs font-mono uppercase tracking-wider transition-colors shadow-xs disabled:opacity-50"
              >
                {isDeleting ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {eventToCancel && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-950/40 backdrop-blur-sm animate-in fade-in">
          <div className="max-w-md w-full bg-white border border-stone-200/90 rounded-2xl p-6 space-y-4 shadow-2xl">
            <div className="flex items-center gap-3 text-rose-600">
              <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-center">
                <Ban className="w-5 h-5 text-rose-600" />
              </div>
              <div>
                <h3 className="font-display font-bold text-base text-stone-900">
                  Cancel Event Occurrence?
                </h3>
                <span className="text-[11px] font-mono text-stone-500">
                  This marks the event cancelled and cancels active waitlist entries.
                </span>
              </div>
            </div>

            <p className="text-xs text-stone-600 leading-relaxed font-sans">
              Are you sure you want to cancel{' '}
              <strong className="text-stone-900">"{eventToCancel.title}"</strong>? Pending
              checkouts and waitlist offers will be released, ticket sales and admission scans will
              stop, and buyer refunds remain manually initiated from your Orders dashboard.
            </p>

            <div>
              <label className="block text-[11px] font-mono uppercase text-stone-700 font-bold mb-1">
                Cancellation Reason (Optional)
              </label>
              <textarea
                rows={2}
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="e.g. Weather disruption or venue scheduling conflict"
                className="w-full px-3 py-2 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-xs focus:outline-none focus:border-stone-900"
              />
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setEventToCancel(null);
                  setCancelReason('');
                }}
                disabled={cancelMutation.isPending}
                className="px-4 py-2 rounded-xl border border-stone-200 text-xs font-mono text-stone-600 hover:text-stone-900 hover:bg-stone-50 transition-colors shadow-2xs"
              >
                Keep Event
              </button>
              <button
                type="button"
                onClick={() =>
                  cancelMutation.mutate({
                    eventId: eventToCancel.id,
                    reason: cancelReason.trim() || undefined,
                  })
                }
                disabled={cancelMutation.isPending}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-semibold text-xs font-mono uppercase tracking-wider transition-colors shadow-xs disabled:opacity-50"
              >
                {cancelMutation.isPending ? 'Cancelling...' : 'Confirm Cancellation'}
              </button>
            </div>
          </div>
        </div>
      )}

      {soldOutTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="manual-sold-out-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-950/40 backdrop-blur-sm animate-in fade-in"
        >
          <div className="max-w-md w-full bg-white dark:bg-[#15171E] border border-stone-200/90 dark:border-[#2A2F3D] rounded-2xl p-6 space-y-4 shadow-2xl">
            <div className="flex items-center gap-3">
              <div
                className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 ${
                  soldOutTarget.nextManuallySoldOut
                    ? 'bg-rose-50 border-rose-200 text-rose-600 dark:bg-rose-500/15 dark:border-rose-500/35 dark:text-rose-300'
                    : 'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:text-emerald-300'
                }`}
              >
                <Ticket className="w-5 h-5" />
              </div>
              <div>
                <h3
                  id="manual-sold-out-modal-title"
                  className="font-display font-bold text-base text-stone-900 dark:text-[#F3F1EC]"
                >
                  {soldOutTarget.nextManuallySoldOut
                    ? 'Mark Event as Sold Out?'
                    : 'Reopen Ticket Sales?'}
                </h3>
                <span className="text-[11px] font-mono text-stone-500 dark:text-[#9B958C]">
                  {soldOutTarget.nextManuallySoldOut
                    ? 'New ticket checkouts will be stopped immediately.'
                    : 'Restores sales if ticket inventory remains.'}
                </span>
              </div>
            </div>

            <p className="text-xs text-stone-600 dark:text-[#CBC6BC] leading-relaxed font-sans">
              {soldOutTarget.nextManuallySoldOut ? (
                <>
                  Marking <strong className="text-stone-900 dark:text-[#F3F1EC]">"{soldOutTarget.event.title}"</strong> as Sold Out will show the public Sold Out state even when tickets remain available. New ticket checkouts will be stopped immediately. Customers with an existing checkout hold can still complete payment before their hold expires, existing confirmed orders remain valid, and ticket capacities are not modified.
                </>
              ) : (
                <>
                  Reopening ticket sales removes the manual sold-out override for <strong className="text-stone-900 dark:text-[#F3F1EC]">"{soldOutTarget.event.title}"</strong>. Normal ticket purchases will resume only if unpurchased capacity remains; if inventory is exhausted, the event remains Sold Out automatically.
                </>
              )}
            </p>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setSoldOutTarget(null)}
                disabled={manualSoldOutMutation.isPending}
                className="px-4 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] text-xs font-mono text-stone-600 hover:text-stone-900 hover:bg-stone-50 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] dark:hover:bg-[#242834] transition-colors shadow-2xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() =>
                  manualSoldOutMutation.mutate({
                    eventId: soldOutTarget.event.id,
                    isManuallySoldOut: soldOutTarget.nextManuallySoldOut,
                  })
                }
                disabled={manualSoldOutMutation.isPending}
                className={`px-4 py-2 rounded-xl font-semibold text-xs font-mono uppercase tracking-wider transition-colors shadow-xs disabled:opacity-50 ${
                  soldOutTarget.nextManuallySoldOut
                    ? 'bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318]'
                    : 'bg-emerald-700 hover:bg-emerald-800 text-white'
                }`}
              >
                {manualSoldOutMutation.isPending
                  ? 'Saving...'
                  : soldOutTarget.nextManuallySoldOut
                    ? 'Confirm Mark Sold Out'
                    : 'Confirm Reopen Sales'}
              </button>
            </div>
          </div>
        </div>
      )}

      {openSalesTarget && (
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
                    {openSalesTarget.title}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setOpenSalesTarget(null);
                  setOpenSalesError(null);
                }}
                className="text-stone-400 hover:text-stone-700"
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

            {openSalesTierDrafts.length > 0 && (
              <div className="space-y-3">
                {openSalesTierDrafts.map((draft, idx) => {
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
                              setOpenSalesTierDrafts((prev) =>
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
                            setOpenSalesTierDrafts((prev) =>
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

            {(openSalesTarget.preLaunchWaitlistActiveCount ?? 0) > 0 &&
              (!openSalesTarget.preLaunchBroadcastStatus ||
                openSalesTarget.preLaunchBroadcastStatus === 'NOT_STARTED') && (
                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-indigo-200 bg-indigo-50/50 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="open-sales-notify-checkbox"
                    checked={openSalesNotifyAfterPublish}
                    onChange={(e) => setOpenSalesNotifyAfterPublish(e.target.checked)}
                    className="mt-0.5 rounded border-indigo-300 text-indigo-600 focus:ring-indigo-600"
                  />
                  <span className="text-indigo-950 leading-relaxed">
                    <strong>Also trigger one-time launch notification</strong> for{' '}
                    {openSalesTarget.preLaunchWaitlistActiveCount} active pre-launch registrant(s)
                    immediately after publishing (or leave unchecked to notify later from the Pre-launch List).
                  </span>
                </label>
              )}

            {openSalesError && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                <span>{openSalesError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setOpenSalesTarget(null);
                  setOpenSalesError(null);
                }}
                disabled={publishMutation.isPending}
                className="px-4 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] text-xs font-mono text-stone-600 hover:text-stone-900 hover:bg-stone-50 transition-colors shadow-2xs"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-open-sales-btn"
                onClick={handleConfirmOpenSales}
                disabled={publishMutation.isPending}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs font-mono uppercase tracking-wider transition-colors shadow-xs disabled:opacity-50"
              >
                {publishMutation.isPending ? 'Publishing...' : 'Publish & Open Sales'}
              </button>
            </div>
          </div>
        </div>
      )}

      <OrganizerWaitlistModal
        isOpen={Boolean(waitlistEvent)}
        onClose={() => setWaitlistEvent(null)}
        event={waitlistEvent}
      />

      <OrganizerPreLaunchWaitlistModal
        isOpen={Boolean(preLaunchWaitlistEvent)}
        onClose={() => setPreLaunchWaitlistEvent(null)}
        event={preLaunchWaitlistEvent}
      />

      <IssueComplimentaryTicketModal
        isOpen={Boolean(complimentaryEvent)}
        onClose={() => setComplimentaryEvent(null)}
        event={complimentaryEvent}
        onIssued={(result) => {
          showNotification(
            'success',
            `Issued ${result.tickets.length} complimentary ${result.tickets.length === 1 ? 'ticket' : 'tickets'} (#${result.order.orderNumber}) to ${result.order.recipientEmail}.`
          );
        }}
      />

      <EventTeamModal
        isOpen={Boolean(teamEvent)}
        onClose={() => setTeamEvent(null)}
        event={teamEvent}
      />

      <EventPromotionsModal
        isOpen={Boolean(promotionsEvent)}
        onClose={() => setPromotionsEvent(null)}
        event={promotionsEvent}
        isOwner={
          promotionsEvent
            ? (promotionsEvent.isOwner ?? (promotionsEvent.organizerId === user.id))
            : undefined
        }
        permissions={promotionsEvent?.permissions ?? null}
      />
    </div>
  );
};
