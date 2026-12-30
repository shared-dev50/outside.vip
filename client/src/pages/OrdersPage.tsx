import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  Receipt,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Ticket,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { useOptionalAuth } from '../context/AuthContext';
import { OrderDetailsModal } from '../components/orders/OrderDetailsModal';
import { OrderRefundModal } from '../components/orders/OrderRefundModal';
import {
  OrganizerOrderCheckInDialog,
  getOrganizerOrderCheckInDisplay,
} from '../components/orders/OrganizerOrderCheckInDialog';
import {
  OrganizerOrderCategoryFilter,
  OrganizerOrderItem,
  OrganizerOrderStatusFilter,
} from '../types';

type SortOption =
  | 'created_desc'
  | 'created_asc'
  | 'total_desc'
  | 'total_asc'
  | 'order_asc';

/** Automatic background refresh cadence while Organizer Orders is visible (ms). */
export const ORGANIZER_ORDERS_POLL_INTERVAL_MS = 8_000;
/** Minimum elapsed time since last completed fetch before tab-return triggers an immediate refetch (ms). */
export const ORGANIZER_ORDERS_VISIBILITY_COOLDOWN_MS = 2_000;

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

const VALID_ORDER_STATUS_FILTERS = new Set<OrganizerOrderStatusFilter>([
  'ALL',
  'PAID',
  'COMPLETED',
  'PENDING',
  'REFUNDED',
  'CANCELLED',
  'EXPIRED',
]);

function parseSortOption(raw: string | null): SortOption {
  if (
    raw === 'created_desc' ||
    raw === 'created_asc' ||
    raw === 'total_desc' ||
    raw === 'total_asc' ||
    raw === 'order_asc'
  ) {
    return raw;
  }
  return 'created_desc';
}

function toApiSort(option: SortOption): {
  sortBy: 'createdAt' | 'updatedAt' | 'totalInCents' | 'orderNumber';
  sortOrder: 'asc' | 'desc';
} {
  switch (option) {
    case 'created_asc':
      return { sortBy: 'createdAt', sortOrder: 'asc' };
    case 'total_desc':
      return { sortBy: 'totalInCents', sortOrder: 'desc' };
    case 'total_asc':
      return { sortBy: 'totalInCents', sortOrder: 'asc' };
    case 'order_asc':
      return { sortBy: 'orderNumber', sortOrder: 'asc' };
    case 'created_desc':
    default:
      return { sortBy: 'createdAt', sortOrder: 'desc' };
  }
}

function parseInitialFilters(searchParams: URLSearchParams): {
  status: OrganizerOrderStatusFilter;
  category: OrganizerOrderCategoryFilter;
} {
  const rawStatus = (searchParams.get('status') || '').trim().toUpperCase();
  const rawCategory = (searchParams.get('category') || '').trim().toUpperCase();

  const hasExplicitStatus = VALID_ORDER_STATUS_FILTERS.has(
    rawStatus as OrganizerOrderStatusFilter
  );
  const hasExplicitCategory =
    rawCategory === 'ALL' ||
    rawCategory === 'PAID' ||
    rawCategory === 'FREE' ||
    rawCategory === 'COMPLIMENTARY';

  if (hasExplicitStatus && hasExplicitCategory) {
    return {
      status: rawStatus as OrganizerOrderStatusFilter,
      category: rawCategory as OrganizerOrderCategoryFilter,
    };
  }

  if (hasExplicitStatus) {
    const status = rawStatus as OrganizerOrderStatusFilter;
    return {
      status,
      category: status === 'PAID' ? 'PAID' : 'ALL',
    };
  }

  if (hasExplicitCategory) {
    const category = rawCategory as OrganizerOrderCategoryFilter;
    return {
      status: category === 'PAID' ? 'PAID' : 'ALL',
      category,
    };
  }

  // Default to genuinely paid, completed orders
  return {
    status: 'PAID',
    category: 'PAID',
  };
}

export function isComplimentaryOrder(
  order: Pick<OrganizerOrderItem, 'isComplimentary' | 'paymentStatus'>
): boolean {
  return Boolean(order.isComplimentary) || order.paymentStatus === 'COMPLIMENTARY';
}

export function isPublicFreeOrder(
  order: Pick<
    OrganizerOrderItem,
    'isComplimentary' | 'paymentStatus' | 'paymentProvider' | 'status' | 'totalInCents'
  >
): boolean {
  if (isComplimentaryOrder(order)) return false;
  return (
    order.paymentStatus === 'FREE' ||
    order.paymentProvider === 'FREE' ||
    (order.status === 'COMPLETED' && order.totalInCents === 0)
  );
}

function formatTotal(cents: number, currency: string, complimentary = false): string {
  const code = (currency || 'USD').toUpperCase();
  if (complimentary) {
    return code === 'USD' ? '$0.00' : `0.00 ${code}`;
  }
  if (cents === 0) return 'FREE';
  return `${(cents / 100).toFixed(2)} ${code}`;
}

export function getOrderTicketSubtotalInCents(order: OrganizerOrderItem): number | null {
  if (isComplimentaryOrder(order)) {
    return 0;
  }
  if (order.ticketSubtotalInCents !== undefined) {
    return order.ticketSubtotalInCents;
  }
  if (Array.isArray(order.items) && order.items.length > 0) {
    return order.items.reduce((sum, item) => sum + item.subtotalInCents, 0);
  }
  return null;
}

function orderStatusBadge(order: OrganizerOrderItem): { label: string; className: string } {
  const complimentary = isComplimentaryOrder(order);
  const publicFree = isPublicFreeOrder(order);
  const refunded = order.refundedAmountInCents ?? 0;
  const pendingRefund = order.pendingRefundAmountInCents ?? 0;

  if (!complimentary && order.status === 'COMPLETED' && pendingRefund > 0) {
    return {
      label: 'Refund Pending',
      className: 'bg-amber-50 text-amber-800 border-amber-200',
    };
  }
  if (
    !complimentary &&
    order.status === 'COMPLETED' &&
    refunded > 0 &&
    refunded < order.totalInCents
  ) {
    return {
      label: 'Partially Refunded',
      className: 'bg-amber-50 text-amber-800 border-amber-200',
    };
  }

  if (complimentary) {
    if (order.status === 'CANCELLED') {
      return {
        label: 'Cancelled',
        className: 'bg-stone-100 text-stone-700 border-stone-300',
      };
    }
    return {
      label: 'Complimentary',
      className:
        'bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/35',
    };
  }

  switch (order.status) {
    case 'COMPLETED':
      if (publicFree) {
        return {
          label: 'Free',
          className:
            'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/35',
        };
      }
      return { label: 'Paid', className: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case 'PENDING':
      return { label: 'Pending', className: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'REFUNDED':
      return { label: 'Refunded', className: 'bg-rose-50 text-rose-800 border-rose-200' };
    case 'CANCELLED':
      return { label: 'Cancelled', className: 'bg-stone-100 text-stone-700 border-stone-300' };
    case 'EXPIRED':
      return { label: 'Expired', className: 'bg-stone-100 text-stone-600 border-stone-200' };
    default:
      return { label: order.status, className: 'bg-stone-100 text-stone-700 border-stone-200' };
  }
}

export const OrdersPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const auth = useOptionalAuth();
  const user = auth?.user;
  const clearSessionState = auth?.clearSessionState;
  const queryClient = useQueryClient();

  const initialFilters = parseInitialFilters(searchParams);
  const initialEventId = searchParams.get('eventid') || '';
  const initialSearch = searchParams.get('search') || '';
  const initialPage = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1);
  const initialSort = parseSortOption(searchParams.get('sort'));

  const [searchTerm, setSearchTerm] = useState(initialSearch);
  const [debouncedSearch, setDebouncedSearch] = useState(initialSearch.trim());
  const [eventId, setEventId] = useState(initialEventId);
  const [selectedStatus, setSelectedStatus] = useState<OrganizerOrderStatusFilter>(
    initialFilters.status
  );
  const [selectedCategory, setSelectedCategory] = useState<OrganizerOrderCategoryFilter>(
    initialFilters.category
  );
  const [currentPage, setCurrentPage] = useState<number>(initialPage);
  const [sortOption, setSortOption] = useState<SortOption>(initialSort);
  const [selectedAttendanceEventId, setSelectedAttendanceEventId] = useState<string>('');

  const [detailOrderId, setDetailOrderId] = useState<string | null>(null);
  const [detailFallbackOrder, setDetailFallbackOrder] = useState<OrganizerOrderItem | null>(null);
  const [activeRefundOrderId, setActiveRefundOrderId] = useState<string | null>(null);
  const [checkInDialogOrder, setCheckInDialogOrder] = useState<OrganizerOrderItem | null>(null);
  const [isManualRefreshing, setIsManualRefreshing] = useState<boolean>(false);

  const mountedRef = useRef<boolean>(true);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasHiddenRef = useRef<boolean>(!isDocumentVisible());
  const inFlightRef = useRef<boolean>(false);
  const nextFetchIsBackgroundPollRef = useRef<boolean>(false);
  const nextAttendanceFetchIsBackgroundPollRef = useRef<boolean>(false);
  const lastFetchCompletedAtRef = useRef<number>(0);
  const hasAuthErrorRef = useRef<boolean>(false);
  const refetchRef = useRef<(() => Promise<unknown>) | null>(null);
  const attendanceRefetchRef = useRef<(() => Promise<unknown>) | null>(null);
  const scheduleNextPollRef = useRef<(delayMs?: number) => void>(() => {});

  useEffect(() => {
    const trimmed = searchTerm.trim();
    if (trimmed === debouncedSearch) return;
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
      setCurrentPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchTerm, debouncedSearch]);

  useEffect(() => {
    const params = new URLSearchParams();
    if (selectedStatus !== 'PAID') params.set('status', selectedStatus);
    if (selectedCategory !== 'PAID' && selectedCategory !== 'ALL') {
      params.set('category', selectedCategory);
    }
    if (eventId.trim()) params.set('eventid', eventId.trim());
    if (debouncedSearch) params.set('search', debouncedSearch);
    if (sortOption !== 'created_desc') params.set('sort', sortOption);
    if (currentPage > 1) params.set('page', currentPage.toString());
    setSearchParams(params, { replace: true });
  }, [
    debouncedSearch,
    eventId,
    selectedStatus,
    selectedCategory,
    sortOption,
    currentPage,
    setSearchParams,
  ]);

  const { sortBy, sortOrder } = toApiSort(sortOption);

  const clearScheduledPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const triggerBackgroundRefresh = useCallback(() => {
    if (
      !mountedRef.current ||
      inFlightRef.current ||
      hasAuthErrorRef.current ||
      !isDocumentVisible()
    ) {
      return;
    }
    clearScheduledPoll();
    nextFetchIsBackgroundPollRef.current = true;
    nextAttendanceFetchIsBackgroundPollRef.current = true;
    void refetchRef.current?.();
    void attendanceRefetchRef.current?.();
  }, [clearScheduledPoll]);

  const scheduleNextPoll = useCallback(
    (delayMs: number = ORGANIZER_ORDERS_POLL_INTERVAL_MS) => {
      clearScheduledPoll();
      if (!mountedRef.current || !isDocumentVisible() || hasAuthErrorRef.current) {
        return;
      }
      pollTimerRef.current = setTimeout(() => {
        pollTimerRef.current = null;
        triggerBackgroundRefresh();
      }, delayMs);
    },
    [clearScheduledPoll, triggerBackgroundRefresh]
  );

  scheduleNextPollRef.current = scheduleNextPoll;

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: [
      'organizer-orders',
      debouncedSearch,
      eventId,
      selectedStatus,
      selectedCategory,
      sortOption,
      currentPage,
    ],
    queryFn: async () => {
      const isBackgroundPoll = nextFetchIsBackgroundPollRef.current;
      nextFetchIsBackgroundPollRef.current = false;
      clearScheduledPoll();
      inFlightRef.current = true;
      try {
        const result = await api.organizer.getOrders({
          status: selectedStatus,
          category: selectedCategory !== 'ALL' ? selectedCategory : undefined,
          eventId: eventId.trim() || undefined,
          search: debouncedSearch || undefined,
          page: currentPage,
          limit: 12,
          sortBy,
          sortOrder,
          ...(isBackgroundPoll ? { backgroundPoll: true } : {}),
        });
        hasAuthErrorRef.current = false;
        return result;
      } catch (err) {
        const status = (err as any)?.statusCode || (err as any)?.status;
        if (status === 401 || status === 403) {
          hasAuthErrorRef.current = true;
        }
        throw err;
      } finally {
        inFlightRef.current = false;
        lastFetchCompletedAtRef.current = Date.now();
        // Always reschedule a fresh 8-second countdown AFTER the request settles so slow
        // responses cannot overlap and user-initiated fetches reset the polling window.
        if (mountedRef.current && isDocumentVisible() && !hasAuthErrorRef.current) {
          scheduleNextPollRef.current(ORGANIZER_ORDERS_POLL_INTERVAL_MS);
        }
      }
    },
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
  });

  const { data: eventsData, isLoading: isEventsLoading } = useQuery({
    queryKey: ['organizer-events-for-orders-filter'],
    queryFn: () => api.organizer.listEvents(),
    enabled: Boolean(data),
    retry: false,
  });

  const permittedOrganizerEvents = useMemo(() => {
    const isAdmin = user?.role === 'ADMIN';
    return (eventsData?.events || []).filter(
      (evt) =>
        Boolean(evt.isOwner ?? evt.organizerId === user?.id) ||
        isAdmin ||
        Boolean(evt.permissions?.canViewOrders)
    );
  }, [eventsData, user]);

  const attendanceEventOptions = useMemo(() => {
    return [...permittedOrganizerEvents]
      .map((evt) => ({
        id: evt.id,
        title: evt.title,
        createdAt: evt.createdAt,
      }))
      .sort((a, b) => {
        const titleCmp = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
        return titleCmp !== 0 ? titleCmp : a.id.localeCompare(b.id);
      });
  }, [permittedOrganizerEvents]);

  const defaultAttendanceEventId = useMemo(() => {
    if (permittedOrganizerEvents.length === 0) return '';
    let latest = permittedOrganizerEvents[0];
    let latestCreatedMs = Date.parse(latest.createdAt || '') || 0;
    for (let i = 1; i < permittedOrganizerEvents.length; i++) {
      const candidate = permittedOrganizerEvents[i];
      const candidateCreatedMs = Date.parse(candidate.createdAt || '') || 0;
      if (candidateCreatedMs > latestCreatedMs) {
        latest = candidate;
        latestCreatedMs = candidateCreatedMs;
      }
    }
    return latest.id;
  }, [permittedOrganizerEvents]);

  const effectiveAttendanceEventId = useMemo(() => {
    if (attendanceEventOptions.length === 0) return '';
    if (selectedAttendanceEventId === 'ALL') return 'ALL';
    if (
      selectedAttendanceEventId &&
      attendanceEventOptions.some((evt) => evt.id === selectedAttendanceEventId)
    ) {
      return selectedAttendanceEventId;
    }
    return defaultAttendanceEventId;
  }, [selectedAttendanceEventId, attendanceEventOptions, defaultAttendanceEventId]);

  const { data: attendanceData, refetch: refetchAttendance } = useQuery({
    queryKey: ['organizer-orders-attendance', effectiveAttendanceEventId],
    queryFn: async () => {
      const isBackgroundPoll = nextAttendanceFetchIsBackgroundPollRef.current;
      nextAttendanceFetchIsBackgroundPollRef.current = false;
      return api.organizer.getOrderAttendance({
        ...(effectiveAttendanceEventId && effectiveAttendanceEventId !== 'ALL'
          ? { eventId: effectiveAttendanceEventId }
          : {}),
        ...(isBackgroundPoll ? { backgroundPoll: true } : {}),
      });
    },
    enabled: Boolean(effectiveAttendanceEventId),
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const ordersErrorStatus = (error as any)?.statusCode || (error as any)?.status;
  hasAuthErrorRef.current = ordersErrorStatus === 401 || ordersErrorStatus === 403;
  refetchRef.current = refetch;
  attendanceRefetchRef.current = effectiveAttendanceEventId ? refetchAttendance : null;

  const handleManualRefresh = useCallback(async () => {
    if (isManualRefreshing) return;
    clearScheduledPoll();
    nextFetchIsBackgroundPollRef.current = false;
    nextAttendanceFetchIsBackgroundPollRef.current = false;
    setIsManualRefreshing(true);
    try {
      await Promise.all([
        refetch(),
        attendanceRefetchRef.current ? attendanceRefetchRef.current() : Promise.resolve(),
      ]);
    } finally {
      if (mountedRef.current) {
        setIsManualRefreshing(false);
      }
    }
  }, [clearScheduledPoll, isManualRefreshing, refetch]);

  useEffect(() => {
    mountedRef.current = true;

    const handleVisibilityChange = () => {
      if (!mountedRef.current) return;

      if (!isDocumentVisible()) {
        wasHiddenRef.current = true;
        clearScheduledPoll();
        return;
      }

      if (wasHiddenRef.current) {
        wasHiddenRef.current = false;
        clearScheduledPoll();
        if (inFlightRef.current || hasAuthErrorRef.current) {
          return;
        }
        const elapsedMs =
          lastFetchCompletedAtRef.current > 0
            ? Date.now() - lastFetchCompletedAtRef.current
            : Infinity;
        if (elapsedMs >= ORGANIZER_ORDERS_VISIBILITY_COOLDOWN_MS) {
          triggerBackgroundRefresh();
        } else {
          scheduleNextPoll(Math.max(100, ORGANIZER_ORDERS_POLL_INTERVAL_MS - elapsedMs));
        }
        return;
      }

      if (!inFlightRef.current && !hasAuthErrorRef.current) {
        scheduleNextPoll(ORGANIZER_ORDERS_POLL_INTERVAL_MS);
      }
    };

    if (
      isDocumentVisible() &&
      !inFlightRef.current &&
      !hasAuthErrorRef.current &&
      pollTimerRef.current === null
    ) {
      scheduleNextPoll(ORGANIZER_ORDERS_POLL_INTERVAL_MS);
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      mountedRef.current = false;
      clearScheduledPoll();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [clearScheduledPoll, scheduleNextPoll, triggerBackgroundRefresh]);

  useEffect(() => {
    if (ordersErrorStatus === 401) {
      clearSessionState?.();
    }
  }, [ordersErrorStatus, clearSessionState]);

  const orders = data?.orders ?? [];
  const pagination = data?.pagination;
  const totalPages = Math.max(1, pagination?.totalPages || 1);
  const totalOrders = pagination?.total ?? orders.length;
  const pageSize = pagination?.limit ?? 12;

  const attendanceSummary =
    (effectiveAttendanceEventId ? attendanceData?.attendanceSummary : undefined) ??
    data?.attendanceSummary ?? {
      ticketsSold: 0,
      ticketsCheckedIn: 0,
      ticketsUnscanned: 0,
    };

  const eventFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    const isAdmin = user?.role === 'ADMIN';

    for (const evt of eventsData?.events || []) {
      const canView =
        Boolean(evt.isOwner ?? evt.organizerId === user?.id) ||
        isAdmin ||
        Boolean(evt.permissions?.canViewOrders);
      if (canView && !map.has(evt.id)) {
        map.set(evt.id, evt.title);
      }
    }

    for (const ord of orders) {
      if (ord.event?.id && !map.has(ord.event.id)) {
        map.set(ord.event.id, ord.event.title);
      }
    }

    return Array.from(map.entries())
      .map(([id, title]) => ({ id, title }))
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [eventsData, orders, user]);

  const activeDetailOrder = useMemo(() => {
    if (!detailOrderId) return null;
    return (
      orders.find((o) => o.id === detailOrderId) ??
      (detailFallbackOrder?.id === detailOrderId ? detailFallbackOrder : null)
    );
  }, [detailOrderId, orders, detailFallbackOrder]);

  const activeCheckInOrder = useMemo(() => {
    if (!checkInDialogOrder) return null;
    return orders.find((o) => o.id === checkInDialogOrder.id) ?? checkInDialogOrder;
  }, [checkInDialogOrder, orders]);

  const hasActiveFilters = Boolean(
    debouncedSearch ||
      searchTerm.trim() ||
      eventId.trim() ||
      selectedStatus !== 'PAID' ||
      selectedCategory !== 'PAID'
  );

  const handleSearchChange = (term: string) => {
    setSearchTerm(term);
    if (term.trim() === '' && debouncedSearch !== '') {
      setDebouncedSearch('');
      setCurrentPage(1);
    }
  };

  const handleEventChange = (nextEventId: string) => {
    setEventId(nextEventId);
    setCurrentPage(1);
  };

  const handleStatusChange = (nextStatus: OrganizerOrderStatusFilter) => {
    setSelectedStatus(nextStatus);
    if (nextStatus === 'PAID') {
      setSelectedCategory('PAID');
    } else if (selectedCategory === 'PAID') {
      // Avoid contradicting non-Paid status selections (All, Pending, Expired, Cancelled, Refunded)
      setSelectedCategory('ALL');
    }
    setCurrentPage(1);
  };

  const handleCategoryChange = (nextCategory: OrganizerOrderCategoryFilter) => {
    setSelectedCategory(nextCategory);
    if (nextCategory === 'PAID') {
      if (selectedStatus === 'ALL') {
        setSelectedStatus('PAID');
      }
    } else if (selectedStatus === 'PAID') {
      // Switching to All / Free / Complimentary clears the Paid-only status restriction
      setSelectedStatus('ALL');
    }
    setCurrentPage(1);
  };

  const handleSortChange = (nextSort: SortOption) => {
    setSortOption(nextSort);
    setCurrentPage(1);
  };

  const clearFilters = () => {
    setSearchTerm('');
    setDebouncedSearch('');
    setEventId('');
    setSelectedStatus('PAID');
    setSelectedCategory('PAID');
    setSortOption('created_desc');
    setCurrentPage(1);
  };

  const openOrderDetails = (order: OrganizerOrderItem) => {
    setDetailFallbackOrder(order);
    setDetailOrderId(order.id);
    setActiveRefundOrderId(null);
    setCheckInDialogOrder(null);
  };

  const openCheckInDialog = (order: OrganizerOrderItem) => {
    setCheckInDialogOrder(order);
    setDetailOrderId(null);
    setActiveRefundOrderId(null);
    // Refresh in background so recent Door Scanner check-ins appear promptly
    nextFetchIsBackgroundPollRef.current = false;
    nextAttendanceFetchIsBackgroundPollRef.current = false;
    clearScheduledPoll();
    void refetch();
    void attendanceRefetchRef.current?.();
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900">
        <div className="max-w-[1536px] mx-auto px-4 sm:px-6 lg:px-8 xl:px-10 py-8 sm:py-10 space-y-6 animate-pulse">
          <div className="space-y-2 pb-6 border-b border-stone-200/80">
            <div className="h-5 w-40 bg-stone-200 rounded-full" />
            <div className="h-8 w-56 bg-stone-200 rounded-lg" />
            <div className="h-4 w-80 bg-stone-200/80 rounded" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="h-24 bg-white border border-stone-200 rounded-2xl" />
            <div className="h-24 bg-white border border-stone-200 rounded-2xl" />
            <div className="h-24 bg-white border border-stone-200 rounded-2xl" />
          </div>
          <div className="h-16 bg-white border border-stone-200 rounded-2xl" />
          <div className="h-80 bg-white border border-stone-200 rounded-2xl" />
        </div>
      </div>
    );
  }

  if (error && (!data || ordersErrorStatus === 401 || ordersErrorStatus === 403)) {
    const isForbidden = ordersErrorStatus === 403;
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900 flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white border border-stone-200/90 rounded-2xl shadow-sm p-8 text-center space-y-4">
          {isForbidden ? (
            <ShieldAlert className="w-10 h-10 text-amber-600 mx-auto" />
          ) : (
            <AlertCircle className="w-10 h-10 text-rose-600 mx-auto" />
          )}
          <div className="space-y-1.5">
            <h2 className="font-display font-bold text-xl text-stone-900">
              {isForbidden ? 'Organizer Order Access Required' : 'Unable to Load Orders'}
            </h2>
            <p className="text-xs text-stone-600 leading-relaxed">
              {isForbidden
                ? 'Orders are scoped to events you organize or manage with View Orders permissions.'
                : (error as any)?.message ||
                  'Something went wrong while fetching orders. Please try again.'}
            </p>
          </div>
          <div className="flex items-center justify-center gap-2.5 pt-2">
            {isForbidden ? (
              <Link
                to="/organizer"
                className="px-4 py-2 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-semibold transition-colors"
              >
                Go to Organizer Portal
              </Link>
            ) : (
              <button
                type="button"
                onClick={() => refetch()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-semibold transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Retry
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const rangeStart = totalOrders === 0 ? 0 : (currentPage - 1) * pageSize + 1;
  const rangeEnd = Math.min(totalOrders, (currentPage - 1) * pageSize + orders.length);

  return (
    <div className="min-h-screen bg-[#FAF8F5] text-stone-900 selection:bg-stone-900 selection:text-white">
      <div className="max-w-[1536px] mx-auto px-4 sm:px-6 lg:px-8 xl:px-10 py-8 sm:py-10 space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-stone-200/90">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#EFECE5]/80 border border-[#DDD7CB]/70 text-[#7A7165] text-[10px] sm:text-[11px] font-mono uppercase tracking-[0.22em] font-bold mb-2">
              <span className="w-1.5 h-1.5 rounded-full bg-[#96846D]" />
              <span>Organizer Orders</span>
            </div>
            <h1 className="font-display font-extrabold text-2xl sm:text-3xl text-stone-900 tracking-tight">
              Orders & Refunds
            </h1>
            <p className="text-xs sm:text-sm text-stone-600 mt-1 max-w-2xl">
              Review paid ticket orders, check in individual attendees, and manage ticket-based refunds for your events.
            </p>
          </div>

          <div className="flex items-center gap-2.5 self-start sm:self-auto">
            <button
              type="button"
              onClick={() => void handleManualRefresh()}
              disabled={isManualRefreshing}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white hover:bg-stone-100 dark:bg-[#15171E] dark:hover:bg-[#242834] text-stone-700 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] border border-stone-200/90 dark:border-[#2A2F3D] dark:hover:border-[#3A4154] text-xs font-semibold shadow-2xs transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isManualRefreshing ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Paid Attendance Summary */}
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <label
              htmlFor="attendance-event-select"
              className="text-[11px] font-mono uppercase tracking-wider font-semibold text-stone-500 dark:text-[#9B958C] shrink-0"
            >
              Event Attendance
            </label>
            <div className="relative w-full sm:w-auto sm:min-w-[320px] sm:max-w-[520px]">
              <select
                id="attendance-event-select"
                value={effectiveAttendanceEventId}
                onChange={(e) => setSelectedAttendanceEventId(e.target.value)}
                disabled={attendanceEventOptions.length === 0}
                aria-label="Select event for attendance summary"
                className="appearance-none w-full text-xs sm:text-sm font-medium text-stone-800 dark:text-[#F3F1EC] bg-white dark:bg-[#12141A] border border-stone-200 dark:border-[#2A2F3D] rounded-xl pl-3.5 pr-9 py-1.5 hover:border-stone-400 dark:hover:border-[#49526B] focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499] transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {attendanceEventOptions.length === 0 ? (
                  <option key="__empty__" value="">
                    {isEventsLoading ? 'Loading events...' : 'No events available'}
                  </option>
                ) : (
                  <>
                    <option key="__all__" value="ALL">
                      All Events
                    </option>
                    {attendanceEventOptions.map((evt) => (
                      <option key={evt.id} value={evt.id}>
                        {evt.title}
                      </option>
                    ))}
                  </>
                )}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400 dark:text-[#9B958C]" />
            </div>
          </div>

          <div
            aria-label="Paid attendance summary"
            className="grid grid-cols-1 sm:grid-cols-3 gap-4"
          >
            <div className="bg-white dark:bg-[#15171E] border border-stone-200/90 dark:border-[#2A2F3D] rounded-2xl shadow-xs p-4">
              <div className="flex items-center justify-between text-stone-500 dark:text-[#9B958C]">
                <span className="text-[11px] font-mono uppercase tracking-wider font-semibold">
                  Tickets Sold
                </span>
                <Ticket className="w-4 h-4" />
              </div>
              <div className="text-2xl font-display font-extrabold text-stone-900 dark:text-[#F3F1EC] mt-1">
                {attendanceSummary.ticketsSold.toLocaleString()}
              </div>
              <p className="text-[11px] text-stone-500 dark:text-[#9B958C] mt-1">
                {effectiveAttendanceEventId === 'ALL'
                  ? 'Paid active tickets across all your events'
                  : effectiveAttendanceEventId
                    ? 'Paid active tickets for the selected event'
                    : 'Paid active tickets across all matching orders'}
              </p>
            </div>

            <div className="bg-emerald-50/50 dark:bg-emerald-950/20 border border-emerald-200/90 dark:border-emerald-900/60 rounded-2xl shadow-xs p-4">
              <div className="flex items-center justify-between text-emerald-700 dark:text-emerald-300">
                <span className="text-[11px] font-mono uppercase tracking-wider font-semibold">
                  Tickets Checked In
                </span>
                <CheckCircle2 className="w-4 h-4" />
              </div>
              <div className="text-2xl font-display font-extrabold text-emerald-900 dark:text-emerald-200 mt-1">
                {attendanceSummary.ticketsCheckedIn.toLocaleString()}
              </div>
              <p className="text-[11px] text-emerald-800/80 dark:text-emerald-300/80 mt-1">
                Confirmed via Door Scanner or manual check-in
              </p>
            </div>

            <div className="bg-white dark:bg-[#15171E] border border-stone-200/90 dark:border-[#2A2F3D] rounded-2xl shadow-xs p-4">
              <div className="flex items-center justify-between text-stone-500 dark:text-[#9B958C]">
                <span className="text-[11px] font-mono uppercase tracking-wider font-semibold">
                  Tickets Unscanned
                </span>
                <Ticket className="w-4 h-4" />
              </div>
              <div className="text-2xl font-display font-extrabold text-stone-900 dark:text-[#F3F1EC] mt-1">
                {attendanceSummary.ticketsUnscanned.toLocaleString()}
              </div>
              <p className="text-[11px] text-stone-500 dark:text-[#9B958C] mt-1">
                Remaining paid tickets not yet checked in
              </p>
            </div>
          </div>
        </div>

        {/* Filter Toolbar */}
        <div className="bg-white border border-stone-200/90 rounded-2xl shadow-xs p-4 space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center gap-3">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400 dark:text-[#9B958C]" />
              <input
                type="text"
                placeholder="Search order #, customer, email, or event..."
                value={searchTerm}
                onChange={(e) => handleSearchChange(e.target.value)}
                aria-label="Search orders"
                className="w-full pl-10 pr-9 py-2 text-sm bg-stone-50/70 dark:bg-[#12141A] border border-stone-200 dark:border-[#2A2F3D] rounded-xl text-stone-900 dark:text-[#F3F1EC] placeholder:text-stone-400 dark:placeholder:text-[#7D8596] focus:outline-none focus:bg-white dark:focus:bg-[#181B23] focus:border-stone-900 dark:focus:border-[#7C8499] transition-colors"
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => handleSearchChange('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-stone-400 hover:text-stone-700 dark:text-[#9B958C] dark:hover:text-[#F3F1EC]"
                  aria-label="Clear search input"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative">
                <select
                  value={eventId}
                  onChange={(e) => handleEventChange(e.target.value)}
                  className="appearance-none text-xs sm:text-sm font-medium text-stone-800 dark:text-[#F3F1EC] bg-white dark:bg-[#12141A] border border-stone-200 dark:border-[#2A2F3D] rounded-xl pl-3.5 pr-9 py-2 hover:border-stone-400 dark:hover:border-[#49526B] focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499] transition-colors cursor-pointer max-w-[220px]"
                  aria-label="Filter orders by event"
                >
                  <option value="">All Permitted Events</option>
                  {eventFilterOptions.map((evt) => (
                    <option key={evt.id} value={evt.id}>
                      {evt.title}
                    </option>
                  ))}
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400 dark:text-[#9B958C] pointer-events-none" />
              </div>

              <div className="relative">
                <select
                  value={selectedStatus}
                  onChange={(e) =>
                    handleStatusChange(e.target.value as OrganizerOrderStatusFilter)
                  }
                  className="appearance-none text-xs sm:text-sm font-medium text-stone-800 dark:text-[#F3F1EC] bg-white dark:bg-[#12141A] border border-stone-200 dark:border-[#2A2F3D] rounded-xl pl-3.5 pr-9 py-2 hover:border-stone-400 dark:hover:border-[#49526B] focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499] transition-colors cursor-pointer"
                  aria-label="Filter orders by status"
                >
                  <option value="PAID">Paid</option>
                  <option value="ALL">All Statuses</option>
                  <option value="COMPLETED">Completed</option>
                  <option value="PENDING">Pending</option>
                  <option value="EXPIRED">Expired</option>
                  <option value="CANCELLED">Cancelled</option>
                  <option value="REFUNDED">Refunded</option>
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400 dark:text-[#9B958C] pointer-events-none" />
              </div>

              <div className="relative">
                <select
                  value={sortOption}
                  onChange={(e) => handleSortChange(e.target.value as SortOption)}
                  className="appearance-none text-xs sm:text-sm font-medium text-stone-800 dark:text-[#F3F1EC] bg-white dark:bg-[#12141A] border border-stone-200 dark:border-[#2A2F3D] rounded-xl pl-3.5 pr-9 py-2 hover:border-stone-400 dark:hover:border-[#49526B] focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499] transition-colors cursor-pointer"
                  aria-label="Sort orders"
                >
                  <option value="created_desc">Newest First</option>
                  <option value="created_asc">Oldest First</option>
                  <option value="total_desc">Highest Total</option>
                  <option value="total_asc">Lowest Total</option>
                  <option value="order_asc">Order # (A–Z)</option>
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400 dark:text-[#9B958C] pointer-events-none" />
              </div>

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="px-3 py-2 rounded-xl text-xs font-semibold text-stone-600 hover:text-stone-900 hover:bg-stone-100 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] dark:hover:bg-[#242834] transition-colors"
                >
                  Reset to Paid
                </button>
              )}
            </div>
          </div>

          <div
            role="group"
            aria-label="Filter orders by type"
            className="flex flex-wrap items-center gap-2 pt-1 border-t border-stone-100 dark:border-[#222632]"
          >
            {(
              [
                { value: 'ALL', label: 'All' },
                { value: 'PAID', label: 'Paid' },
                { value: 'FREE', label: 'Free' },
                { value: 'COMPLIMENTARY', label: 'Complimentary' },
              ] as const
            ).map((opt) => {
              const active = selectedCategory === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleCategoryChange(opt.value)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                    active
                      ? 'bg-stone-900 text-white border-stone-900 dark:bg-[#F3F1EC] dark:text-[#121318] dark:border-[#F3F1EC]'
                      : 'bg-stone-50 text-stone-600 border-stone-200 hover:bg-stone-100 hover:text-stone-900 dark:bg-[#191C24] dark:text-[#CBC6BC] dark:border-[#2A2F3D] dark:hover:bg-[#242834]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Orders Table / Empty State */}
        <div className="bg-white border border-stone-200/90 rounded-2xl shadow-xs overflow-hidden">
          {orders.length === 0 ? (
            <div className="px-6 py-16 text-center space-y-3">
              <Receipt className="w-10 h-10 text-stone-300 mx-auto" />
              <div className="space-y-1">
                <h2 className="font-display font-bold text-base text-stone-900">
                  {hasActiveFilters ? 'No matching orders found' : 'No orders yet'}
                </h2>
                <p className="text-xs text-stone-500 max-w-md mx-auto">
                  {hasActiveFilters
                    ? 'Try adjusting your search query, event filter, or status filter.'
                    : 'Paid orders from attendees purchasing tickets to your events will appear here.'}
                </p>
              </div>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-semibold transition-colors"
                >
                  Reset Filters
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead className="bg-stone-50/90 dark:bg-[#191C24] border-b border-stone-200 dark:border-[#2A2F3D] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#9B958C]">
                    <tr>
                      <th className="px-5 py-3.5 font-semibold">Order</th>
                      <th className="px-4 py-3.5 font-semibold">Date</th>
                      <th className="px-4 py-3.5 font-semibold">Event</th>
                      <th className="px-4 py-3.5 font-semibold">Tickets</th>
                      <th className="px-4 py-3.5 font-semibold">Check-in</th>
                      <th className="px-4 py-3.5 font-semibold">Total</th>
                      <th className="px-4 py-3.5 font-semibold">Status</th>
                      <th className="px-5 py-3.5 font-semibold text-right">Actions</th>
                    </tr>
                  </thead>

                  <tbody className="divide-y divide-stone-200/80">
                    {orders.map((order) => {
                      const refundedCents = order.refundedAmountInCents ?? 0;
                      const pendingRefundCents = order.pendingRefundAmountInCents ?? 0;
                      const remainingRefundable = Math.max(
                        0,
                        order.totalInCents - refundedCents - pendingRefundCents
                      );
                      const currency = (order.currency || 'USD').toUpperCase();
                      const complimentary = isComplimentaryOrder(order);
                      const publicFree = isPublicFreeOrder(order);
                      const badge = orderStatusBadge(order);
                      const checkIn = getOrganizerOrderCheckInDisplay(order);
                      const showRefundAction =
                        Boolean(order.canManageRefunds) &&
                        order.status === 'COMPLETED' &&
                        (remainingRefundable > 0 || order.totalInCents === 0 || complimentary);

                      return (
                        <tr
                          key={order.id}
                          onClick={() => openOrderDetails(order)}
                          className="hover:bg-stone-50/80 dark:hover:bg-[#1E222C] transition-colors cursor-pointer"
                        >
                          <td className="px-5 py-3.5 font-mono font-semibold text-stone-900 whitespace-nowrap">
                            #{order.orderNumber}
                          </td>
                          <td className="px-4 py-3.5 text-xs text-stone-600 whitespace-nowrap">
                            {new Date(order.createdAt).toLocaleString()}
                          </td>
                          <td className="px-4 py-3.5 font-medium text-stone-900 max-w-[260px] truncate">
                            {order.event.title}
                          </td>
                          <td className="px-4 py-3.5 font-mono text-stone-700 whitespace-nowrap">
                            {order.ticketsCount}
                          </td>
                          <td
                            className="px-4 py-3.5 whitespace-nowrap"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {checkIn.canOpenDialog ? (
                              <button
                                type="button"
                                onClick={() => openCheckInDialog(order)}
                                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold border transition-colors ${
                                  checkIn.allCheckedIn
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100/70 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800/60'
                                    : checkIn.checkedInCount > 0
                                    ? 'bg-sky-50 text-sky-800 border-sky-200 hover:bg-sky-100/70 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800/60'
                                    : 'bg-white text-stone-900 border-stone-300 hover:bg-stone-100 dark:bg-[#1F232D] dark:text-[#F3F1EC] dark:border-[#343A4A] dark:hover:bg-[#2A3040]'
                                }`}
                              >
                                {checkIn.allCheckedIn && <CheckCircle2 className="w-3.5 h-3.5" />}
                                <span>{checkIn.label}</span>
                              </button>
                            ) : (
                              <span className="text-xs text-stone-400 dark:text-[#7D8596]">—</span>
                            )}
                          </td>
                          <td className="px-4 py-3.5 font-mono font-semibold text-stone-900 whitespace-nowrap">
                            {(() => {
                              if (complimentary) {
                                return formatTotal(0, currency, true);
                              }
                              const ticketSubtotal = getOrderTicketSubtotalInCents(order);
                              if (ticketSubtotal === null) {
                                return (
                                  <span
                                    className="text-stone-400 dark:text-[#7D8596]"
                                    title="Ticket subtotal unavailable"
                                    aria-label="Ticket subtotal unavailable"
                                  >
                                    —
                                  </span>
                                );
                              }
                              return formatTotal(ticketSubtotal, currency);
                            })()}
                          </td>
                          <td className="px-4 py-3.5 text-xs whitespace-nowrap">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`inline-flex items-center px-2.5 py-0.5 rounded-full font-semibold border ${badge.className}`}
                              >
                                {badge.label}
                              </span>
                              {complimentary && order.status === 'CANCELLED' && (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full font-semibold border bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/35">
                                  Complimentary
                                </span>
                              )}
                              {complimentary && order.complimentaryNote && (
                                <span className="text-[11px] font-medium text-stone-500 dark:text-[#9B958C]">
                                  · {order.complimentaryNote}
                                </span>
                              )}
                            </div>
                          </td>
                          <td
                            className="px-5 py-3.5 text-right whitespace-nowrap"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="inline-flex items-center justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => openOrderDetails(order)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-200 dark:border-[#2E3446] bg-white hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-800 dark:text-[#F3F1EC] text-xs font-semibold transition-colors"
                              >
                                <Eye className="w-3.5 h-3.5 text-stone-500 dark:text-[#B8B2A8]" />
                                View Order
                              </button>
                              {showRefundAction && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDetailOrderId(null);
                                    setCheckInDialogOrder(null);
                                    setActiveRefundOrderId(order.id);
                                  }}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-transparent bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-xs font-semibold transition-colors"
                                >
                                  <RotateCcw className="w-3.5 h-3.5" />
                                  {complimentary
                                    ? 'Cancel Tickets'
                                    : publicFree
                                    ? 'Cancel Free'
                                    : 'Manage Refund'}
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

              {/* Pagination Footer */}
              <div className="px-5 py-3.5 bg-stone-50/70 dark:bg-[#191C24] border-t border-stone-200/80 dark:border-[#2A2F3D] flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-stone-600 dark:text-[#CBC6BC]">
                <div>
                  Showing <strong className="text-stone-900 dark:text-[#F3F1EC]">{rangeStart}</strong>–
                  <strong className="text-stone-900 dark:text-[#F3F1EC]">{rangeEnd}</strong> of{' '}
                  <strong className="text-stone-900 dark:text-[#F3F1EC]">{totalOrders}</strong> orders
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={currentPage <= 1}
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-200 dark:border-[#2E3446] bg-white hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-700 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] font-medium disabled:opacity-40 disabled:pointer-events-none transition-colors"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    Previous
                  </button>
                  <span className="font-mono px-2 text-stone-700 dark:text-[#CBC6BC]">
                    Page {currentPage} of {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={currentPage >= totalPages}
                    onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-200 dark:border-[#2E3446] bg-white hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-stone-700 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] font-medium disabled:opacity-40 disabled:pointer-events-none transition-colors"
                  >
                    Next
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {activeDetailOrder && !activeRefundOrderId && !activeCheckInOrder && (
        <OrderDetailsModal
          order={activeDetailOrder}
          onClose={() => {
            setDetailOrderId(null);
            setDetailFallbackOrder(null);
          }}
          onStartRefund={(orderId) => {
            setActiveRefundOrderId(orderId);
          }}
        />
      )}

      {activeCheckInOrder && (
        <OrganizerOrderCheckInDialog
          order={activeCheckInOrder}
          isRefreshingOrder={isManualRefreshing}
          onClose={() => setCheckInDialogOrder(null)}
          onRefreshOrder={() => void handleManualRefresh()}
          onTicketCheckedIn={() => {
            nextFetchIsBackgroundPollRef.current = false;
            nextAttendanceFetchIsBackgroundPollRef.current = false;
            clearScheduledPoll();
            void queryClient.invalidateQueries({ queryKey: ['organizer-orders'] });
            void queryClient.invalidateQueries({ queryKey: ['organizer-orders-attendance'] });
            void queryClient.invalidateQueries({
              queryKey: ['order-recovery-tickets', activeCheckInOrder.id],
            });
          }}
        />
      )}

      {activeRefundOrderId && (
        <OrderRefundModal
          orderId={activeRefundOrderId}
          onClose={() => setActiveRefundOrderId(null)}
          onRefundUpdated={async () => {
            await queryClient.invalidateQueries({
              queryKey: ['order-refund-summary', activeRefundOrderId],
            });
            refetch();
            void attendanceRefetchRef.current?.();
          }}
        />
      )}
    </div>
  );
};
