import {
  ApiResponse,
  EventListResponse,
  Event,
  TicketTier,
  User,
  OrganizerDashboardStats,
  OrganizerEventItem,
  Order,
  CheckoutSessionInput,
  CheckoutSessionResult,
  OrganizerPayoutDetails,
  PayoutDetailsInput,
  CombinedEarningsBreakdown,
  JoinWaitlistInput,
  JoinWaitlistResult,
  WaitlistOfferInfo,
  OrganizerWaitlistResponse,
  StripeConnectedAccountStatus,
  StripeBalanceResponse,
  StripePayoutItem,
  StripeDisputeItem,
  OrganizerTransferItem,
  FinancialLedgerEntryItem,
  OrganizerEventFinancialBreakdownQueryOptions,
  OrganizerEventFinancialBreakdownResponse,
  WithdrawalRequestPayload,
  WithdrawalResponse,
  StripeConnectCountry,
  OrganizerOrdersResponse,
  OrganizerOrderAttendanceResponse,
  EventTeamRole,
  EventAdminPermissions,
  EventTeamMemberItem,
  EventTeamInvitationItem,
  EventTeamData,
  TeamInvitationMetadata,
  AcceptTeamInvitationResult,
  PromotionLinkItem,
  PromotionLinkStatus,
  EventPromotionalAnalytics,
  CustomizeSlugResult,
  HostAssignedEventItem,
  HostPromotionalAnalytics,
  OrderRefundSummary,
  OrganizerOrderTicketsResponse,
  OrganizerManualCheckInResult,
  ResendTicketsResult,
  RefundQuotePreview,
  InitiateOrderRefundPayload,
  InitiateOrderRefundResult,
  ContactSubmissionInput,
  ContactSubmissionResult,
  JoinPreLaunchWaitlistInput,
  JoinPreLaunchWaitlistResult,
  InspectPreLaunchUnsubscribeResult,
  ConfirmPreLaunchUnsubscribeResult,
  OrganizerPreLaunchWaitlistResponse,
  TriggerPreLaunchBroadcastResponse,
} from '../types';
import type {
  AdminActivityCategory,
  AdminActivityData,
  AdminActivityStatusFilter,
  AdminAccountStatus,
  AdminEventsListData,
  AdminFinanceReportData,
  AdminOperatingExpenseItem,
  AdminOperatingExpensesListData,
  AdminOrderItem,
  AdminOrdersListData,
  AdminOrderStatusFilter,
  AdminOrganizerDetailData,
  AdminOrganizerEventsData,
  AdminOrganizerOrdersData,
  AdminOrganizerVerificationFilter,
  AdminOrganizersListData,
  AdminOverviewData,
  AdminStripePlatformBalanceData,
  AdminUsersListData,
  CreateOperatingExpensePayload,
  OperatingExpenseCategory,
  OperatingExpenseStatus,
  UpdateOperatingExpensePayload,
} from '../types/admin';
import type { EventStatus, OrderStatus, Role } from '../types';

export interface EventStaffMember {
  id: string;
  userId: string;
  email: string;
  name: string;
  status: 'ACTIVE' | 'REVOKED';
  assignedAt: string;
  assignedByName: string;
}

export interface EventStaffInvitationItem {
  id: string;
  email: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED';
  expiresAt: string;
  createdAt: string;
  invitedByName: string;
  canResend: boolean;
  resendCooldownSeconds: number;
}

export interface EventTeamResponse {
  staff: EventStaffMember[];
  invitations: EventStaffInvitationItem[];
}

export interface ScannerGateItem {
  id: string;
  title: string;
  slug: string;
  startAt: string;
  endAt: string;
  venueName?: string | null;
  city?: string | null;
  country?: string | null;
  role: 'ADMIN' | 'ORGANIZER' | 'STAFF';
}

export interface StaffInvitationMetadataResponse {
  invitation: {
    id: string;
    status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED';
    expiresAt: string;
    maskedEmail: string;
    hasPassword: boolean;
    requiresLogin: boolean;
    isCurrentAccount: boolean;
    isAssignmentActive?: boolean;
    canResumeSession?: boolean;
  };
  event: {
    id: string;
    title: string;
    slug: string;
    startAt: string;
    endAt: string;
    venueName: string;
    city: string;
    country: string;
    organizerName: string;
  };
}

const PROXIED_API_HOSTS = new Set([
  'outside-vip.onrender.com',
  'outside.vip',
  'www.outside.vip',
  'outside-vip.vercel.app',
]);

/**
 * Resolves the API base URL. Defaults to relative `/api` so browser requests
 * route through the same-origin Vercel `/api/:path*` proxy, preserving
 * `__Host-` session cookies and avoiding cross-origin CORS preflights.
 */
export function resolveApiBaseUrl(rawUrl?: string): string {
  const url = (rawUrl ?? '').trim();
  if (!url) {
    return '/api';
  }

  const clean = url.replace(/\/+$/, '');

  if (!clean || clean === '/api') {
    return '/api';
  }

  try {
    const parsed = new URL(clean);
    if (
      PROXIED_API_HOSTS.has(parsed.hostname.toLowerCase()) ||
      (typeof window !== 'undefined' &&
        window.location?.origin &&
        parsed.origin === window.location.origin)
    ) {
      return '/api';
    }
  } catch {
    // Relative path
  }

  if (clean.endsWith('/api')) {
    return clean;
  }

  return `${clean}/api`;
}

export function buildApiUrl(endpoint: string, base: string = API_BASE): string {
  const cleanBase = base.replace(/\/+$/, '');
  let path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;

  if (path === '/api') {
    path = '';
  } else if (path.startsWith('/api/')) {
    path = path.slice(4);
  }

  return `${cleanBase}${path}`;
}

const rawEnvUrl =
  typeof import.meta !== 'undefined' && import.meta.env
    ? (import.meta.env.VITE_API_URL as string | undefined)
    : undefined;

export const API_BASE = resolveApiBaseUrl(rawEnvUrl);

export class ApiError extends Error {
  public statusCode: number;
  public details?: Array<{ field: string; message: string }>;
  public data?: any;
  public code?: string;
  public retryAfter?: number;

  constructor(
    message: string,
    statusCode: number,
    details?: Array<{ field: string; message: string }>,
    data?: any,
    code?: string,
    retryAfter?: number
  ) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
    this.data = data;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

let activeCsrfToken: string | null = null;

export function getActiveCsrfToken(): string | null {
  return activeCsrfToken;
}

export function setActiveCsrfToken(token: string | null): void {
  activeCsrfToken = token;
}

export interface SessionExpiredEvent {
  endpoint: string;
  statusCode: number;
  code?: string;
  message: string;
}

export type SessionExpiredHandler = (event: SessionExpiredEvent) => void;

let sessionExpiredHandler: SessionExpiredHandler | null = null;

export function setSessionExpiredHandler(handler: SessionExpiredHandler | null): void {
  sessionExpiredHandler = handler;
}

export function clearSessionExpiredHandler(handler: SessionExpiredHandler): void {
  if (sessionExpiredHandler === handler) {
    sessionExpiredHandler = null;
  }
}

const GENERIC_AUTH_401_CODES = new Set([
  'UNAUTHORIZED',
  'UNAUTHENTICATED',
  'AUTH_REQUIRED',
  'AUTHENTICATION_REQUIRED',
  'SESSION_EXPIRED',
  'SESSION_INVALIDATED',
]);

const NON_SESSION_EXPIRY_ENDPOINTS = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/otp/request',
  '/auth/otp/verify',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/reset-password/validate',
  '/auth/verify-email',
  '/auth/resend-verification',
  '/auth/logout',
  '/auth/csrf',
]);

const NON_SESSION_EXPIRY_PATH_PATTERNS = [
  /^\/events\/[^/]+\/verify-password$/i,
];

const NON_SESSION_EXPIRY_MESSAGE_PATTERNS = [
  /incorrect password/i,
  /invalid email or password/i,
  /current password is incorrect/i,
  /invalid password/i,
  /invalid or missing maintenance secret/i,
];

function normalizeEndpointPath(endpoint: string): string {
  const withoutQuery = (endpoint || '').split('?')[0].split('#')[0].trim();
  let path = withoutQuery;
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      // Keep raw path when URL parsing fails
    }
  }
  if (!path.startsWith('/')) {
    path = `/${path}`;
  }
  if (path === '/api') {
    return '/';
  }
  if (path.startsWith('/api/')) {
    path = path.slice(4);
  }
  return path.replace(/\/+$/, '') || '/';
}

/**
 * Distinguishes genuine session-expiry / authentication-required HTTP 401 responses
 * from business-level or credential-validation 401 responses (such as invalid login
 * credentials, wrong current password on change-password, or wrong event password).
 * Never treats 403 Forbidden or any non-401 status as session expiry.
 */
export function isSessionExpiredUnauthorizedError(params: {
  endpoint: string;
  statusCode: number;
  code?: string;
  message?: string;
}): boolean {
  if (params.statusCode !== 401) {
    return false;
  }

  const normalizedCode = (params.code || '').trim().toUpperCase();
  if (normalizedCode && !GENERIC_AUTH_401_CODES.has(normalizedCode)) {
    return false;
  }

  const path = normalizeEndpointPath(params.endpoint);
  if (
    NON_SESSION_EXPIRY_ENDPOINTS.has(path) ||
    NON_SESSION_EXPIRY_PATH_PATTERNS.some((pattern) => pattern.test(path))
  ) {
    return false;
  }

  const msg = (params.message || '').trim();
  if (msg && NON_SESSION_EXPIRY_MESSAGE_PATTERNS.some((pattern) => pattern.test(msg))) {
    return false;
  }

  return true;
}

function notifyIfSessionExpired(params: SessionExpiredEvent): void {
  if (!isSessionExpiredUnauthorizedError(params)) {
    return;
  }
  activeCsrfToken = null;
  sessionExpiredHandler?.(params);
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

async function hydrateCsrfTokenFromSession(): Promise<string | null> {
  try {
    const response = await fetch(buildApiUrl('/auth/me'), {
      method: 'GET',
      credentials: 'include',
    });
    const headerCsrf =
      typeof response.headers?.get === 'function'
        ? response.headers.get('x-csrf-token')
        : null;
    if (headerCsrf) {
      activeCsrfToken = headerCsrf;
      return headerCsrf;
    }
    const json = await response.json().catch(() => null);
    const bodyCsrf = json?.data?.csrfToken;
    if (typeof bodyCsrf === 'string' && bodyCsrf) {
      activeCsrfToken = bodyCsrf;
      return bodyCsrf;
    }
  } catch {
    // Non-fatal; caller will surface the original 403 error
  }
  return null;
}

async function request<T>(
  endpoint: string,
  options: RequestInit = {},
  _csrfRetried = false
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const hasJsonBody =
    options.body !== undefined &&
    options.body !== null &&
    (typeof FormData === 'undefined' || !(options.body instanceof FormData));
  const headers: Record<string, string> = {
    ...(hasJsonBody ? { 'Content-Type': 'application/json' } : {}),
    ...(MUTATING_METHODS.has(method) && activeCsrfToken
      ? { 'X-CSRF-Token': activeCsrfToken }
      : {}),
    ...((options.headers as Record<string, string>) || {}),
  };

  const response = await fetch(buildApiUrl(endpoint), {
    ...options,
    credentials: 'include',
    headers,
  });

  if (typeof response.headers?.get === 'function') {
    const headerCsrf = response.headers.get('x-csrf-token');
    if (headerCsrf) {
      activeCsrfToken = headerCsrf;
    }
  }

  const json: ApiResponse<T> = await response.json().catch(() => ({
    success: false,
    data: null as any,
    error: { message: 'Unexpected network response', statusCode: response.status },
  }));

  if (json?.data && typeof (json.data as any).csrfToken === 'string') {
    activeCsrfToken = (json.data as any).csrfToken;
  }

  if (!response.ok || !json.success) {
    const statusCode = json.error?.statusCode || response.status;
    const code = (json.error as any)?.code || (json.data as any)?.result;

    // Defense-in-depth for direct-link tabs: if a logged-in browser submits a mutation
    // before AuthProvider's /api/auth/me hydrated activeCsrfToken, hydrate once and retry.
    if (
      !_csrfRetried &&
      MUTATING_METHODS.has(method) &&
      statusCode === 403 &&
      (code === 'CSRF_TOKEN_MISSING' || code === 'CSRF_TOKEN_INVALID')
    ) {
      const refreshedToken = await hydrateCsrfTokenFromSession();
      if (refreshedToken) {
        return request<T>(endpoint, options, true);
      }
    }

    const detailMessage = Array.isArray((json.error as any)?.details)
      ? (json.error as any).details.find(
          (d: any) => typeof d?.message === 'string' && d.message.trim().length > 0
        )?.message
      : undefined;
    const message =
      (json.error?.message === 'Validation failed' && detailMessage) ||
      json.error?.message ||
      (json as any)?.message ||
      (json.data as any)?.message ||
      'An unexpected error occurred';
    const rawBodyRetryAfter = (json.error as any)?.retryAfter;
    const rawHeaderRetryAfter =
      typeof response.headers?.get === 'function'
        ? response.headers.get('retry-after')
        : null;
    const parsedHeaderRetryAfter =
      rawHeaderRetryAfter !== null && rawHeaderRetryAfter !== ''
        ? Number(rawHeaderRetryAfter)
        : NaN;
    const retryAfter =
      typeof rawBodyRetryAfter === 'number' && Number.isFinite(rawBodyRetryAfter) && rawBodyRetryAfter > 0
        ? rawBodyRetryAfter
        : Number.isFinite(parsedHeaderRetryAfter) && parsedHeaderRetryAfter > 0
          ? parsedHeaderRetryAfter
          : undefined;

    notifyIfSessionExpired({
      endpoint,
      statusCode,
      code,
      message,
    });

    throw new ApiError(message, statusCode, json.error?.details, json.data, code, retryAfter);
  }

  return (json as any).data !== undefined ? (json as any).data : (json as any);
}

export interface UploadProgressPayload {
  loaded: number;
  total: number;
  percent: number;
  state: 'uploading' | 'processing';
}

function xhrPost<T>(
  url: string,
  formData: FormData,
  headers: Record<string, string> = {},
  onProgress?: (progress: UploadProgressPayload) => void,
  signal?: AbortSignal,
  withCredentials = false
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error('Upload was aborted by user.'));
    }

    const xhr = new XMLHttpRequest();
    if (withCredentials) {
      xhr.withCredentials = true;
    }

    const onAbort = () => {
      xhr.abort();
      reject(new Error('Upload was cancelled.'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (xhr.upload && onProgress) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          const rawPercent = Math.round((event.loaded / event.total) * 100);
          const percent = Math.min(99, Math.max(0, rawPercent));
          onProgress({
            loaded: event.loaded,
            total: event.total,
            percent,
            state: 'uploading',
          });
        }
      };

      xhr.upload.onload = () => {
        onProgress({
          loaded: 1,
          total: 1,
          percent: 100,
          state: 'processing',
        });
      };
    }

    xhr.open('POST', url);

    Object.entries(headers).forEach(([key, val]) => {
      xhr.setRequestHeader(key, val);
    });

    xhr.onload = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }

      let parsed: any = null;
      try {
        parsed = JSON.parse(xhr.responseText);
      } catch {
        parsed = null;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed);
      } else {
        const errorMsg =
          parsed?.error?.message ||
          parsed?.message ||
          `Upload failed with status code ${xhr.status}`;
        const statusCode = parsed?.error?.statusCode || xhr.status;
        const code = parsed?.error?.code;
        if (withCredentials) {
          notifyIfSessionExpired({
            endpoint: url,
            statusCode,
            code,
            message: errorMsg,
          });
        }
        reject(new ApiError(errorMsg, statusCode, parsed?.error?.details, parsed?.data, code));
      }
    };

    xhr.onerror = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      reject(new Error('Network error occurred during image upload. Please check your internet connection.'));
    };

    xhr.ontimeout = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      reject(new Error('Image upload timed out.'));
    };

    xhr.onabort = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      reject(new Error('Upload was cancelled.'));
    };

    xhr.send(formData);
  });
}

export const api = {
  events: {
    list: (params?: {
      search?: string;
      category?: string;
      city?: string;
      featuredOnly?: boolean;
      timeFilter?: string;
      sortBy?: string;
      page?: number;
      limit?: number;
    }) => {
      const query = new URLSearchParams();
      if (params?.search) query.set('search', params.search);
      if (params?.category) query.set('category', params.category);
      if (params?.city) query.set('city', params.city);
      if (params?.featuredOnly) query.set('featuredOnly', 'true');
      if (params?.timeFilter) query.set('timeFilter', params.timeFilter);
      if (params?.sortBy) query.set('sortBy', params.sortBy);
      if (params?.page) query.set('page', params.page.toString());
      if (params?.limit) query.set('limit', params.limit.toString());
      return request<EventListResponse>(`/events?${query.toString()}`);
    },
    featured: () => request<{ events: Event[] }>('/events/featured'),
    cities: () => request<{ cities: string[] }>('/events/cities'),
    bySlug: (slug: string, eventAccessToken?: string) =>
      request<{ event: Event }>(`/events/${slug}`, {
        headers: eventAccessToken ? { 'x-event-access-token': eventAccessToken } : undefined,
      }),
    verifyPassword: (slug: string, password: string) =>
      request<{ eventAccessToken: string; eventId: string; hasAccess: boolean }>(
        `/events/${slug}/verify-password`,
        {
          method: 'POST',
          body: JSON.stringify({ password }),
        }
      ),
  },
  organizer: {
    getDashboard: () => request<OrganizerDashboardStats>('/organizer/dashboard'),
    getWorkspace: () => request<{ organizer: User['organizer'] }>('/organizer/workspace'),
    upsertWorkspace: (payload: {
      displayName: string;
      bio?: string | null;
      websiteUrl?: string | null;
      instagramHandle?: string | null;
      twitterHandle?: string | null;
      logoUrl?: string | null;
    }) =>
      request<{ organizer: User['organizer'] }>('/organizer/workspace', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    listEvents: () => request<{ events: OrganizerEventItem[] }>('/organizer/events'),
    getOrders: (params?: {
      status?: string;
      category?: 'ALL' | 'PAID' | 'FREE' | 'COMPLIMENTARY';
      eventId?: string;
      search?: string;
      page?: number;
      limit?: number;
      sortBy?: 'createdAt' | 'updatedAt' | 'totalInCents' | 'orderNumber';
      sortOrder?: 'asc' | 'desc';
      backgroundPoll?: boolean;
    }) => {
      const searchParams = new URLSearchParams();
      if (params?.status) searchParams.append('status', params.status);
      if (params?.category && params.category !== 'ALL') {
        searchParams.append('category', params.category);
      }
      if (params?.eventId) searchParams.append('eventId', params.eventId);
      if (params?.search) searchParams.append('search', params.search);
      if (params?.page) searchParams.append('page', params.page.toString());
      if (params?.limit) searchParams.append('limit', params.limit.toString());
      if (params?.sortBy) searchParams.append('sortBy', params.sortBy);
      if (params?.sortOrder) searchParams.append('sortOrder', params.sortOrder);
      if (params?.backgroundPoll) searchParams.append('poll', '1');
      const query = searchParams.toString() ? `?${searchParams.toString()}` : '';
      return request<OrganizerOrdersResponse>(`/organizer/orders${query}`);
    },
    getOrderAttendance: (params?: { eventId?: string; backgroundPoll?: boolean }) => {
      const searchParams = new URLSearchParams();
      if (params?.eventId) searchParams.append('eventId', params.eventId);
      if (params?.backgroundPoll) searchParams.append('poll', '1');
      const query = searchParams.toString() ? `?${searchParams.toString()}` : '';
      return request<OrganizerOrderAttendanceResponse>(`/organizer/orders/attendance${query}`);
    },
    getEvent: (id: string) =>
      request<{
        event: Event & {
          isOwner?: boolean;
          accessRole?: 'OWNER' | 'ADMIN';
          permissions?: EventAdminPermissions | null;
        };
      }>(`/organizer/events/${id}`),
    getPayoutDetails: () =>
      request<{ payoutDetails: OrganizerPayoutDetails | null }>('/organizer/payout-details'),
    updatePayoutDetails: (payload: PayoutDetailsInput) =>
      request<{ payoutDetails: OrganizerPayoutDetails }>('/organizer/payout-details', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    createEvent: (payload: any) =>
      request<{ event: Event }>('/organizer/events', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    updateEvent: (id: string, payload: any) =>
      request<{ event: Event }>(`/organizer/events/${id}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    preLaunchEvent: (
      id: string,
      preLaunchSeriesOrOptions?:
        | boolean
        | { preLaunchSeries?: boolean; showOnExplore?: boolean }
    ) => {
      const options =
        typeof preLaunchSeriesOrOptions === 'boolean'
          ? { preLaunchSeries: preLaunchSeriesOrOptions }
          : preLaunchSeriesOrOptions || {};
      const query = options.preLaunchSeries ? '?preLaunchSeries=true' : '';
      const hasBody =
        options.preLaunchSeries !== undefined || options.showOnExplore !== undefined;
      return request<{ event: Event; message: string }>(
        `/organizer/events/${id}/pre-launch${query}`,
        {
          method: 'POST',
          ...(hasBody ? { body: JSON.stringify(options) } : {}),
        }
      );
    },
    publishEvent: (
      id: string,
      publishSeriesOrOptions?: boolean | import('../types').PublishEventOptions
    ) => {
      const options =
        typeof publishSeriesOrOptions === 'boolean'
          ? { publishSeries: publishSeriesOrOptions }
          : publishSeriesOrOptions || {};
      const query = options.publishSeries ? '?publishSeries=true' : '';
      const hasBody =
        Boolean(options.publishSeries) ||
        Boolean(options.tierOverrides && options.tierOverrides.length > 0);
      return request<{ event: Event; message: string }>(
        `/organizer/events/${id}/publish${query}`,
        {
          method: 'POST',
          ...(hasBody ? { body: JSON.stringify(options) } : {}),
        }
      );
    },
    unpublishEvent: (id: string, unpublishSeries?: boolean) =>
      request<{ event: Event; message: string }>(
        `/organizer/events/${id}/unpublish${unpublishSeries ? '?unpublishSeries=true' : ''}`,
        {
          method: 'POST',
        }
      ),
    setManualSoldOut: (id: string, isManuallySoldOut: boolean) =>
      request<{ event: OrganizerEventItem; message: string }>(
        `/organizer/events/${id}/sold-out`,
        {
          method: 'POST',
          body: JSON.stringify({ isManuallySoldOut }),
        }
      ),
    setTierManualSoldOut: (
      eventId: string,
      tierId: string,
      isManuallySoldOut: boolean
    ) =>
      request<{ tier: TicketTier; event: OrganizerEventItem; message: string }>(
        `/organizer/events/${eventId}/tiers/${tierId}/sold-out`,
        {
          method: 'POST',
          body: JSON.stringify({ isManuallySoldOut }),
        }
      ),
    cancelEvent: (id: string, reason?: string) =>
      request<{ event: Event; message: string }>(`/organizer/events/${id}/cancel`, {
        method: 'POST',
        ...(reason ? { body: JSON.stringify({ reason }) } : {}),
      }),
    getSeries: (id: string) =>
      request<{ series: any }>(`/organizer/series/${id}`),
    cancelSeries: (id: string, reason?: string) =>
      request<{ seriesId: string; cancelledCount: number; message: string }>(
        `/organizer/series/${id}/cancel`,
        {
          method: 'POST',
          ...(reason ? { body: JSON.stringify({ reason }) } : {}),
        }
      ),
    deleteEvent: (id: string) =>
      request<{ message: string }>(`/organizer/events/${id}`, {
        method: 'DELETE',
      }),
    getWaitlist: (eventId: string) =>
      request<OrganizerWaitlistResponse>(`/organizer/events/${eventId}/waitlist`),
    getPreLaunchWaitlist: (
      eventId: string,
      options?: { limit?: number; offset?: number }
    ) => {
      const qs = new URLSearchParams();
      if (options?.limit !== undefined) qs.set('limit', String(options.limit));
      if (options?.offset !== undefined) qs.set('offset', String(options.offset));
      const querySuffix = qs.toString() ? `?${qs.toString()}` : '';
      return request<OrganizerPreLaunchWaitlistResponse>(
        `/organizer/events/${encodeURIComponent(eventId)}/pre-launch-waitlist${querySuffix}`
      );
    },
    notifyPreLaunchWaitlist: (eventId: string) =>
      request<TriggerPreLaunchBroadcastResponse>(
        `/organizer/events/${encodeURIComponent(eventId)}/pre-launch-waitlist/notify`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      ),
    recoverPreLaunchWaitlist: (eventId: string) =>
      request<TriggerPreLaunchBroadcastResponse>(
        `/organizer/events/${encodeURIComponent(eventId)}/pre-launch-waitlist/notify/recover`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      ),
    issueComplimentaryTickets: (
      eventId: string,
      payload: import('../types').IssueComplimentaryTicketsPayload
    ) =>
      request<import('../types').IssueComplimentaryTicketsResult>(
        `/organizer/events/${encodeURIComponent(eventId)}/complimentary-tickets`,
        {
          method: 'POST',
          headers: payload.idempotencyKey
            ? { 'Idempotency-Key': payload.idempotencyKey }
            : undefined,
          body: JSON.stringify(payload),
        }
      ),
    getOrderTickets: (orderId: string) =>
      request<OrganizerOrderTicketsResponse>(
        `/organizer/orders/${encodeURIComponent(orderId)}/tickets`
      ),
    resendOrderTickets: (orderId: string, idempotencyKey?: string) =>
      request<ResendTicketsResult>(
        `/organizer/orders/${encodeURIComponent(orderId)}/tickets/resend`,
        {
          method: 'POST',
          headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
          body: JSON.stringify({}),
        }
      ),
    resendSingleTicket: (orderId: string, ticketId: string, idempotencyKey?: string) =>
      request<ResendTicketsResult>(
        `/organizer/orders/${encodeURIComponent(orderId)}/tickets/${encodeURIComponent(ticketId)}/resend`,
        {
          method: 'POST',
          headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
          body: JSON.stringify({}),
        }
      ),
    checkInOrderTicket: (orderId: string, ticketId: string) =>
      request<OrganizerManualCheckInResult>(
        `/organizer/orders/${encodeURIComponent(orderId)}/tickets/${encodeURIComponent(ticketId)}/check-in`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      ),
    getOrderRefunds: (orderId: string) =>
      request<OrderRefundSummary>(`/organizer/orders/${encodeURIComponent(orderId)}/refunds`),
    previewOrderRefund: (
      orderId: string,
      payload: {
        ticketIds: string[];
        refundStripeProcessingFee?: boolean;
        feeBearer?: 'ORGANIZER' | 'PLATFORM' | 'SHARED';
        restoreInventory?: boolean;
        allowCheckedInOverride?: boolean;
        overrideReason?: string;
      }
    ) =>
      request<RefundQuotePreview>(
        `/organizer/orders/${encodeURIComponent(orderId)}/refunds/preview`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      ),
    initiateOrderRefund: (orderId: string, payload: InitiateOrderRefundPayload) =>
      request<InitiateOrderRefundResult>(
        `/organizer/orders/${encodeURIComponent(orderId)}/refunds`,
        {
          method: 'POST',
          headers: payload.idempotencyKey
            ? { 'Idempotency-Key': payload.idempotencyKey }
            : undefined,
          body: JSON.stringify(payload),
        }
      ),
    checkInTicket: (payload: { token: string; eventId?: string; idempotencyKey?: string }) =>
      request<{
        result: 'SUCCESS' | 'ALREADY_CHECKED_IN' | 'INVALID_TOKEN' | 'WRONG_EVENT' | 'CANCELLED_TICKET' | 'REFUND_PENDING_TICKET' | 'REFUNDED_TICKET' | 'EVENT_CANCELLED' | 'UNPAID_ORDER' | 'TICKET_NOT_YET_VALID' | 'TICKET_EXPIRED';
        message: string;
        ticket?: any;
        totalCheckedIn?: number;
      }>('/organizer/check-in', {
        method: 'POST',
        headers: payload.idempotencyKey ? { 'Idempotency-Key': payload.idempotencyKey } : undefined,
        body: JSON.stringify(payload),
      }),
      uploadCoverImage: async (
      file: File,
      onProgress?: (progress: UploadProgressPayload) => void,
      signal?: AbortSignal
    ): Promise<{
      secure_url: string;
      public_id: string;
      thumbnailUrl?: string;
      format?: string;
      width?: number;
      height?: number;
    }> => {
      // Direct upload to Cloudinary
      try {
        const signData = await request<{
          cloudName: string;
          apiKey: string;
          timestamp: number;
          folder: string;
          publicId?: string;
          uploadPreset?: string;
          uploadParams?: Record<string, string | number>;
          signature: string;
          uploadUrl: string;
        }>('/organizer/upload/sign', {
          method: 'POST',
          signal,
        });

        const formData = new FormData();
        formData.append('file', file);
        formData.append('api_key', signData.apiKey);
        formData.append('signature', signData.signature);

        if (signData.uploadParams && typeof signData.uploadParams === 'object') {
          for (const [key, val] of Object.entries(signData.uploadParams)) {
            if (val !== undefined && val !== null && String(val) !== '') {
              formData.append(key, String(val));
            }
          }
        } else {
          formData.append('timestamp', signData.timestamp.toString());
          formData.append('folder', signData.folder);
          if (signData.publicId) {
            formData.append('public_id', signData.publicId);
          }
          if (signData.uploadPreset) {
            formData.append('upload_preset', signData.uploadPreset);
          }
        }

        if (typeof XMLHttpRequest !== 'undefined') {
          const cldJson = await xhrPost<any>(signData.uploadUrl, formData, {}, onProgress, signal);
          const secure_url = cldJson.secure_url;
          const public_id = cldJson.public_id;
          const thumbnailUrl = secure_url.includes('/upload/')
            ? secure_url.replace('/upload/', '/upload/c_fill,g_auto,w_600,h_400,q_auto,f_auto/')
            : secure_url;

          return {
            secure_url,
            public_id,
            thumbnailUrl,
            format: cldJson.format,
            width: cldJson.width,
            height: cldJson.height,
          };
        }

        const cldRes = await fetch(signData.uploadUrl, {
          method: 'POST',
          body: formData,
          signal,
        });

        if (!cldRes.ok) {
          const errJson = await cldRes.json().catch(() => null);
          throw new Error(errJson?.error?.message || `Cloudinary direct upload failed (${cldRes.status})`);
        }

        const cldJson = await cldRes.json();
        const secure_url = cldJson.secure_url;
        const public_id = cldJson.public_id;
        const thumbnailUrl = secure_url.includes('/upload/')
          ? secure_url.replace('/upload/', '/upload/c_fill,g_auto,w_600,h_400,q_auto,f_auto/')
          : secure_url;

        if (onProgress) {
          onProgress({ loaded: file.size, total: file.size, percent: 100, state: 'processing' });
        }

        return {
          secure_url,
          public_id,
          thumbnailUrl,
          format: cldJson.format,
          width: cldJson.width,
          height: cldJson.height,
        };
      } catch (directUploadErr: any) {
        if (signal?.aborted) {
          throw new Error('Upload was cancelled.');
        }

        if (
          directUploadErr instanceof ApiError &&
          (directUploadErr.statusCode === 401 ||
            directUploadErr.statusCode === 403 ||
            directUploadErr.statusCode === 429)
        ) {
          throw directUploadErr;
        }

        // Fallback: upload via server
        const serverFormData = new FormData();
        serverFormData.append('image', file);

        const headers: Record<string, string> = {};
        if (activeCsrfToken) {
          headers['X-CSRF-Token'] = activeCsrfToken;
        }

        if (typeof XMLHttpRequest !== 'undefined') {
          const serverJson = await xhrPost<any>(
            buildApiUrl('/organizer/upload'),
            serverFormData,
            headers,
            onProgress,
            signal,
            true
          );

          if (!serverJson?.success) {
            throw new ApiError(
              serverJson?.error?.message || directUploadErr?.message || 'Failed to upload cover image',
              serverJson?.error?.statusCode || 500
            );
          }

          return serverJson.data;
        }

        const serverRes = await fetch(buildApiUrl('/organizer/upload'), {
          method: 'POST',
          credentials: 'include',
          headers,
          body: serverFormData,
          signal,
        });

        const serverJson = await serverRes.json().catch(() => null);

        if (!serverRes.ok || !serverJson?.success) {
          const uploadStatusCode = serverJson?.error?.statusCode || serverRes.status;
          const uploadErrorMsg =
            serverJson?.error?.message || directUploadErr?.message || 'Failed to upload cover image';
          const uploadErrorCode = serverJson?.error?.code;
          notifyIfSessionExpired({
            endpoint: '/organizer/upload',
            statusCode: uploadStatusCode,
            code: uploadErrorCode,
            message: uploadErrorMsg,
          });
          throw new ApiError(
            uploadErrorMsg,
            uploadStatusCode,
            serverJson?.error?.details,
            serverJson?.data,
            uploadErrorCode
          );
        }

        if (onProgress) {
          onProgress({ loaded: file.size, total: file.size, percent: 100, state: 'processing' });
        }

        return serverJson.data;
      }
    },
    getEarningsPreview: (payload: { tiers: Array<{ priceInCents: number; capacity?: number }> }) =>
      request<{ preview: CombinedEarningsBreakdown }>('/organizer/earnings-preview', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    uploadImage: (
      file: File,
      onProgress?: (progress: UploadProgressPayload) => void,
      signal?: AbortSignal
    ) => api.organizer.uploadCoverImage(file, onProgress, signal),
  },
  auth: {
    csrf: () => request<{ csrfToken: string }>('/auth/csrf'),
    me: () => request<{ user: User; csrfToken?: string }>('/auth/me'),
    login: (credentials: { email: string; password: string }) =>
      request<{ user: User; csrfToken?: string }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify(credentials),
      }),
    requestLoginOtp: (payload: { email: string }) =>
      request<{ message: string; cooldownSeconds: number; expiresInMinutes: number }>(
        '/auth/otp/request',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      ),
    verifyLoginOtp: (payload: { email: string; code: string }) =>
      request<{ user: User; csrfToken?: string }>('/auth/otp/verify', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    forgotPassword: (payload: { email: string }) =>
      request<{ message: string; expiresInMinutes: number }>('/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    validateResetToken: (payload: { token: string }) =>
      request<{ valid: true; expiresInMinutes: number }>('/auth/reset-password/validate', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    resetPassword: (payload: {
      token: string;
      newPassword: string;
      confirmPassword?: string;
    }) =>
      request<{ message: string }>('/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    register: (data: { email: string; password: string; name: string; role?: string; organizerDisplayName?: string }) =>
      request<{ user: User; csrfToken?: string; verificationRequired?: boolean }>('/auth/register', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    logout: async () => {
      const res = await request<{ message: string }>('/auth/logout', {
        method: 'POST',
      });
      activeCsrfToken = null;
      return res;
    },
    logoutAll: async () => {
      const res = await request<{ revokedCount: number; message: string }>('/auth/logout-all', {
        method: 'POST',
      });
      activeCsrfToken = null;
      return res;
    },
    changePassword: (payload: { currentPassword: string; newPassword: string }) =>
      request<{ message: string; csrfToken?: string }>('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    verifyEmail: (payload: { code: string; email?: string }) =>
      request<{ user: User; csrfToken?: string }>('/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    resendVerification: (payload?: { email?: string }) =>
      request<{ message: string; expiresAt: string; cooldownSeconds: number }>(
        '/auth/resend-verification',
        {
          method: 'POST',
          body: JSON.stringify(payload || {}),
        }
      ),
  },
  checkout: {
    createSession: (payload: CheckoutSessionInput) =>
      request<CheckoutSessionResult>('/checkout/create-session', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
  },
  orders: {
    getByOrderNumber: (
      orderNumber: string,
      token?: string | null,
      scoped?: { ticketId?: string | null; ticketAccess?: string | null }
    ) => {
      const params = new URLSearchParams();
      if (token) params.set('token', token);
      if (scoped?.ticketId) params.set('ticketId', scoped.ticketId);
      if (scoped?.ticketAccess) params.set('ticketAccess', scoped.ticketAccess);
      const query = params.toString() ? `?${params.toString()}` : '';
      return request<{ order: Order }>(`/orders/${orderNumber}${query}`);
    },
    getPdfDownloadUrl: (orderNumber: string, token?: string | null, ticketId?: string) => {
      const params = new URLSearchParams();
      if (token) params.set('token', token);
      if (ticketId) params.set('ticketId', ticketId);
      const qs = params.toString() ? `?${params.toString()}` : '';
      return buildApiUrl(`/orders/${orderNumber}/tickets/pdf${qs}`);
    },
    downloadTicketsPdf: async (
      orderNumber: string,
      token?: string | null,
      ticketId?: string,
      ticketAccess?: string | null
    ): Promise<void> => {
      const params = new URLSearchParams();
      if (token) params.set('token', token);
      if (ticketId) params.set('ticketId', ticketId);
      if (ticketAccess) params.set('ticketAccess', ticketAccess);
      const qs = params.toString() ? `?${params.toString()}` : '';

      const headers: HeadersInit = {};
      if (token) {
        headers['x-order-token'] = token;
      }
      if (ticketAccess) {
        headers['x-ticket-access-token'] = ticketAccess;
      }

      const res = await fetch(buildApiUrl(`/orders/${orderNumber}/tickets/pdf${qs}`), {
        method: 'GET',
        credentials: 'include',
        headers,
      });

      if (!res.ok) {
        const errorJson = await res.json().catch(() => null);
        throw new ApiError(
          errorJson?.error?.message || 'Failed to download tickets PDF',
          res.status
        );
      }

      const blob = await res.blob();
      const contentDisposition = res.headers.get('content-disposition');
      let filename = `outside-vip-passes-${orderNumber}.pdf`;
      if (contentDisposition) {
        const match = contentDisposition.match(/filename="?([^"]+)"?/);
        if (match && match[1]) filename = match[1];
      }

      const blobUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(blobUrl);
      document.body.removeChild(a);
    },
  },
  waitlist: {
    join: (eventSlug: string, payload: JoinWaitlistInput) =>
      request<JoinWaitlistResult>(`/events/${eventSlug}/waitlist`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    lookupOffer: (token: string) =>
      request<{
        valid?: boolean;
        expired?: boolean;
        status?: string;
        message?: string;
        offer?: WaitlistOfferInfo;
      }>(`/waitlist/offers/${token}`),
    declineOffer: (token: string) =>
      request<{ success: boolean; message: string }>(`/waitlist/offers/${token}/decline`, {
        method: 'POST',
      }),
  },
  preLaunchWaitlist: {
    join: (
      eventSlug: string,
      payload: JoinPreLaunchWaitlistInput,
      eventAccessToken?: string
    ) =>
      request<JoinPreLaunchWaitlistResult>(
        `/events/${encodeURIComponent(eventSlug)}/pre-launch-waitlist`,
        {
          method: 'POST',
          headers: eventAccessToken
            ? { 'x-event-access-token': eventAccessToken }
            : undefined,
          body: JSON.stringify(payload),
        }
      ),
    inspectUnsubscribe: (token: string) =>
      request<InspectPreLaunchUnsubscribeResult>(
        `/pre-launch-waitlist/unsubscribe?token=${encodeURIComponent(token)}`
      ),
    confirmUnsubscribe: (token: string) =>
      request<ConfirmPreLaunchUnsubscribeResult>('/pre-launch-waitlist/unsubscribe', {
        method: 'POST',
        body: JSON.stringify({ token }),
      }),
  },
  finance: {
    getStatus: () =>
      request<StripeConnectedAccountStatus>('/organizer/finance/account'),
    getSupportedCountries: () =>
      request<{ countries: StripeConnectCountry[]; defaultCountry: string }>(
        '/organizer/finance/countries'
      ),
    createOnboardingLink: (payload?: {
      returnUrl?: string;
      refreshUrl?: string;
      reconnect?: boolean;
      country?: string;
    }) =>
      request<{ url: string; stripeAccountId: string }>('/organizer/finance/onboarding-link', {
        method: 'POST',
        body: JSON.stringify(payload || {}),
      }),
    createLoginLink: (payload?: { returnUrl?: string }) =>
      request<{ url: string }>('/organizer/finance/login-link', {
        method: 'POST',
        body: JSON.stringify(payload || {}),
      }),
    getBalance: () =>
      request<StripeBalanceResponse>('/organizer/finance/balance'),
    getEventBreakdown: (options?: OrganizerEventFinancialBreakdownQueryOptions) => {
      const params = new URLSearchParams();
      if (options?.search?.trim()) params.append('search', options.search.trim());
      if (options?.status && options.status !== 'all') params.append('status', options.status);
      if (options?.sort && options.sort !== 'newest') params.append('sort', options.sort);
      if (options?.page && options.page > 1) params.append('page', String(options.page));
      if (options?.pageSize) params.append('pageSize', String(options.pageSize));
      const query = params.toString() ? `?${params.toString()}` : '';
      return request<OrganizerEventFinancialBreakdownResponse>(
        `/organizer/finance/events${query}`
      );
    },
    getPayouts: (limit?: number) =>
      request<{ payouts: StripePayoutItem[] }>(
        `/organizer/finance/payouts${limit ? `?limit=${limit}` : ''}`
      ),
    getDisputes: (limit?: number) =>
      request<{ disputes: StripeDisputeItem[] }>(
        `/organizer/finance/disputes${limit ? `?limit=${limit}` : ''}`
      ),
    withdraw: (payload: WithdrawalRequestPayload) =>
      request<WithdrawalResponse>('/organizer/finance/withdraw', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    getTransfers: (page?: number, limit?: number) => {
      const params = new URLSearchParams();
      if (page) params.append('page', page.toString());
      if (limit) params.append('limit', limit.toString());
      const query = params.toString() ? `?${params.toString()}` : '';
      return request<{
        total: number;
        page: number;
        limit: number;
        totalPages: number;
        transfers: OrganizerTransferItem[];
      }>(`/organizer/finance/transfers${query}`);
    },
    getLedger: (options?: { page?: number; limit?: number; eventId?: string }) => {
      const params = new URLSearchParams();
      if (options?.page) params.append('page', options.page.toString());
      if (options?.limit) params.append('limit', options.limit.toString());
      if (options?.eventId) params.append('eventId', options.eventId);
      const query = params.toString() ? `?${params.toString()}` : '';
      return request<{
        total: number;
        page: number;
        limit: number;
        totalPages: number;
        entries: FinancialLedgerEntryItem[];
      }>(`/organizer/finance/ledger${query}`);
    },
    reconcile: () =>
      request<{
        isReconciled: boolean;
        discrepancies: string[];
        balanceRecord: any;
        ledgerTotals: any;
      }>('/organizer/finance/reconcile'),
    updatePayoutSchedule: (payload: {
      interval: 'manual' | 'daily' | 'weekly' | 'monthly';
      weeklyAnchor?: string;
      monthlyAnchor?: number;
      delayDays?: number;
    }) =>
      request<{
        success: boolean;
        payoutSchedule: {
          interval: string;
          delayDays: number;
          weeklyAnchor: string | null;
          monthlyAnchor: number | null;
        };
      }>('/organizer/finance/payout-schedule', {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),
  },
  places: {
    status: () =>
      request<{
        configured: boolean;
        defaultCountryCode?: string;
      }>('/places/status'),
    autocomplete: (params: { input: string; sessionToken?: string; countryCode?: string }) => {
      const searchParams = new URLSearchParams();
      searchParams.append('input', params.input);
      if (params.sessionToken) searchParams.append('sessionToken', params.sessionToken);
      if (params.countryCode) searchParams.append('countryCode', params.countryCode);
      return request<{
        configured: boolean;
        suggestions: Array<{
          placeId: string;
          text: string;
          mainText: string;
          secondaryText: string;
          types: string[];
        }>;
      }>(`/places/autocomplete?${searchParams.toString()}`);
    },
    details: (placeId: string, sessionToken?: string) => {
      const searchParams = new URLSearchParams();
      if (sessionToken) searchParams.append('sessionToken', sessionToken);
      const query = searchParams.toString() ? `?${searchParams.toString()}` : '';
      return request<{
        configured: boolean;
        details: {
          placeId: string;
          venueName: string;
          venueAddress: string;
          latitude: number | null;
          longitude: number | null;
          city: string;
          stateCode?: string | null;
          country: string;
          countryCode?: string | null;
          suggestedTimezone?: string | null;
        } | null;
      }>(`/places/details/${encodeURIComponent(placeId)}${query}`);
    },
  },
  staff: {
    getTeam: (eventId: string) =>
      request<EventTeamResponse>(`/organizer/events/${eventId}/team`),
    invite: (eventId: string, email: string) =>
      request<{
        invitation: EventStaffInvitationItem;
        emailDeliveryFailed?: boolean;
        message?: string;
      }>(`/organizer/events/${eventId}/team/invitations`, {
        method: 'POST',
        body: JSON.stringify({ email }),
      }),
    resendInvitation: (eventId: string, invitationId: string) =>
      request<{
        success: boolean;
        message: string;
        cooldownSeconds: number;
      }>(`/organizer/events/${eventId}/team/invitations/${invitationId}/resend`, {
        method: 'POST',
      }),
    revokeInvitation: (eventId: string, invitationId: string) =>
      request<{ success: boolean; message: string }>(
        `/organizer/events/${eventId}/team/invitations/${invitationId}`,
        { method: 'DELETE' }
      ),
    revokeMember: (eventId: string, userId: string) =>
      request<{ success: boolean; message: string }>(
        `/organizer/events/${eventId}/team/members/${userId}`,
        { method: 'DELETE' }
      ),
  },
  staffInvitation: {
    getMetadata: (token: string) =>
      request<StaffInvitationMetadataResponse>(`/staff/invitations/${token}`),
    requestOtp: (token: string) =>
      request<{
        message: string;
        cooldownSeconds: number;
        expiresInMinutes: number;
      }>(`/staff/invitations/${token}/request-otp`, {
        method: 'POST',
      }),
    verifyOtp: (token: string, code: string) =>
      request<{
        user: any;
        csrfToken?: string;
        token?: string;
        eventId: string;
        status: string;
      }>(`/staff/invitations/${token}/verify-otp`, {
        method: 'POST',
        body: JSON.stringify({ code }),
      }),
    acceptWithSession: (token: string) =>
      request<{
        success: boolean;
        user: any;
        eventId: string;
        status: string;
      }>(`/staff/invitations/${token}/accept`, {
        method: 'POST',
      }),
  },
  scanner: {
    ping: () =>
      request<{
        timestamp: number;
      }>('/scanner/ping'),
    getGates: () =>
      request<{
        events: ScannerGateItem[];
      }>('/scanner/gates'),
    checkIn: (payload: { token: string; eventId?: string; idempotencyKey?: string }) =>
      request<{
        result:
          | 'SUCCESS'
          | 'ALREADY_CHECKED_IN'
          | 'INVALID_TOKEN'
          | 'WRONG_EVENT'
          | 'CANCELLED_TICKET'
          | 'REFUND_PENDING_TICKET'
          | 'REFUNDED_TICKET'
          | 'UNPAID_ORDER'
          | 'TICKET_NOT_YET_VALID'
          | 'TICKET_EXPIRED';
        message: string;
        ticket?: any;
        totalCheckedIn?: number;
      }>('/scanner/check-in', {
        method: 'POST',
        headers: payload.idempotencyKey ? { 'Idempotency-Key': payload.idempotencyKey } : undefined,
        body: JSON.stringify(payload),
      }),
  },
  team: {
    getTeam: async (eventId: string): Promise<EventTeamData> => {
      const res = await request<{ team: EventTeamData }>(`/events/${eventId}/team`);
      return res.team;
    },
    invite: async (
      eventId: string,
      data: {
        email: string;
        role: EventTeamRole;
        permissions?: Partial<EventAdminPermissions> | null;
      }
    ): Promise<EventTeamInvitationItem> => {
      const res = await request<{ invitation: EventTeamInvitationItem }>(
        `/events/${eventId}/team/invitations`,
        {
          method: 'POST',
          body: JSON.stringify(data),
        }
      );
      return res.invitation;
    },
    resendInvitation: async (
      eventId: string,
      invitationId: string
    ): Promise<EventTeamInvitationItem> => {
      const res = await request<{ invitation: EventTeamInvitationItem }>(
        `/events/${eventId}/team/invitations/${invitationId}/resend`,
        { method: 'POST' }
      );
      return res.invitation;
    },
    revokeInvitation: async (
      eventId: string,
      invitationId: string
    ): Promise<{ success: boolean; message: string }> => {
      return request<{ success: boolean; message: string }>(
        `/events/${eventId}/team/invitations/${invitationId}`,
        { method: 'DELETE' }
      );
    },
    updateMember: async (
      eventId: string,
      memberId: string,
      data: {
        role?: EventTeamRole;
        status?: 'ACTIVE' | 'INACTIVE';
        permissions?: Partial<EventAdminPermissions> | null;
      }
    ): Promise<EventTeamMemberItem> => {
      const res = await request<{ member: EventTeamMemberItem }>(
        `/events/${eventId}/team/members/${memberId}`,
        {
          method: 'PATCH',
          body: JSON.stringify(data),
        }
      );
      return res.member;
    },
    revokeMember: async (
      eventId: string,
      memberId: string
    ): Promise<{ success: boolean; message: string }> => {
      return request<{ success: boolean; message: string }>(
        `/events/${eventId}/team/members/${memberId}`,
        { method: 'DELETE' }
      );
    },
    inspectInvitation: async (token: string): Promise<TeamInvitationMetadata> => {
      const res = await request<{ invitation: TeamInvitationMetadata }>(
        `/team/invitations/${encodeURIComponent(token)}`
      );
      return res.invitation;
    },
    acceptInvitation: async (token: string): Promise<AcceptTeamInvitationResult> => {
      const res = await request<{ membership: AcceptTeamInvitationResult }>(
        `/team/invitations/${encodeURIComponent(token)}/accept`,
        { method: 'POST' }
      );
      return res.membership;
    },
  },
  promotions: {
    getLinks: async (eventId: string): Promise<PromotionLinkItem[]> => {
      const res = await request<{ links: PromotionLinkItem[] }>(
        `/events/${eventId}/promotions/links`
      );
      return res.links;
    },
    createCampaignLink: async (
      eventId: string,
      data: { name: string; slug?: string }
    ): Promise<PromotionLinkItem> => {
      const res = await request<{ link: PromotionLinkItem }>(
        `/events/${eventId}/promotions/links`,
        {
          method: 'POST',
          body: JSON.stringify(data),
        }
      );
      return res.link;
    },
    updateLink: async (
      eventId: string,
      linkId: string,
      data: { name?: string; status?: PromotionLinkStatus }
    ): Promise<PromotionLinkItem> => {
      const res = await request<{ link: PromotionLinkItem }>(
        `/events/${eventId}/promotions/links/${linkId}`,
        {
          method: 'PATCH',
          body: JSON.stringify(data),
        }
      );
      return res.link;
    },
    customizeSlug: async (
      eventId: string,
      linkId: string,
      slug: string
    ): Promise<CustomizeSlugResult> => {
      return request<CustomizeSlugResult>(
        `/events/${eventId}/promotions/links/${linkId}/slug`,
        {
          method: 'POST',
          body: JSON.stringify({ slug }),
        }
      );
    },
    getAnalytics: async (
      eventId: string,
      params?: { linkId?: string; startDate?: string; endDate?: string }
    ): Promise<EventPromotionalAnalytics> => {
      const query = new URLSearchParams();
      if (params?.linkId) query.append('linkId', params.linkId);
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      const queryStr = query.toString() ? `?${query.toString()}` : '';

      const res = await request<{ analytics: EventPromotionalAnalytics }>(
        `/events/${eventId}/promotions/analytics${queryStr}`
      );
      return res.analytics;
    },
  },
  host: {
    getEvents: async (): Promise<HostAssignedEventItem[]> => {
      const res = await request<{ events: HostAssignedEventItem[] }>('/host/events');
      return res.events;
    },
    getAnalytics: async (eventId: string): Promise<HostPromotionalAnalytics> => {
      return request<HostPromotionalAnalytics>(`/host/events/${eventId}/analytics`);
    },
    customizeSlug: async (
      eventId: string,
      slug: string
    ): Promise<CustomizeSlugResult> => {
      return request<CustomizeSlugResult>(`/host/events/${eventId}/slug`, {
        method: 'PATCH',
        body: JSON.stringify({ slug }),
      });
    },
  },
  contact: {
    submit: async (data: ContactSubmissionInput): Promise<ContactSubmissionResult> => {
      return request<ContactSubmissionResult>('/contact', {
        method: 'POST',
        body: JSON.stringify(data),
      });
    },
  },
  admin: {
    getOverview: async (): Promise<AdminOverviewData> => {
      return request<AdminOverviewData>('/admin/overview');
    },
    getFinance: async (params?: {
      startDate?: string;
      endDate?: string;
    }): Promise<AdminFinanceReportData> => {
      const query = new URLSearchParams();
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminFinanceReportData>(`/admin/finance${queryStr}`);
    },
    getStripePlatformBalance: async (params?: {
      refresh?: boolean;
    }): Promise<AdminStripePlatformBalanceData> => {
      const queryStr = params?.refresh ? '?refresh=true' : '';
      return request<AdminStripePlatformBalanceData>(
        `/admin/finance/stripe-platform-balance${queryStr}`
      );
    },
    listOperatingExpenses: async (params?: {
      category?: OperatingExpenseCategory;
      status?: OperatingExpenseStatus;
      startDate?: string;
      endDate?: string;
    }): Promise<AdminOperatingExpensesListData> => {
      const query = new URLSearchParams();
      if (params?.category) query.append('category', params.category);
      if (params?.status) query.append('status', params.status);
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminOperatingExpensesListData>(
        `/admin/finance/operating-expenses${queryStr}`
      );
    },
    createOperatingExpense: async (
      payload: CreateOperatingExpensePayload
    ): Promise<AdminOperatingExpenseItem> => {
      return request<AdminOperatingExpenseItem>('/admin/finance/operating-expenses', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    updateOperatingExpense: async (
      expenseId: string,
      payload: UpdateOperatingExpensePayload
    ): Promise<AdminOperatingExpenseItem> => {
      return request<AdminOperatingExpenseItem>(
        `/admin/finance/operating-expenses/${encodeURIComponent(expenseId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(payload),
        }
      );
    },
    deleteOperatingExpense: async (
      expenseId: string
    ): Promise<{ deleted: true; id: string }> => {
      return request<{ deleted: true; id: string }>(
        `/admin/finance/operating-expenses/${encodeURIComponent(expenseId)}`,
        {
          method: 'DELETE',
        }
      );
    },
    listOrganizers: async (params?: {
      search?: string;
      status?: AdminAccountStatus;
      emailVerified?: boolean;
      verificationStatus?: AdminOrganizerVerificationFilter;
      page?: number;
      limit?: number;
    }): Promise<AdminOrganizersListData> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.status) query.append('status', params.status);
      if (params?.emailVerified !== undefined) {
        query.append('emailVerified', String(params.emailVerified));
      }
      if (params?.verificationStatus) {
        query.append('verificationStatus', params.verificationStatus);
      }
      if (params?.page) query.append('page', String(params.page));
      if (params?.limit) query.append('limit', String(params.limit));
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminOrganizersListData>(`/admin/organizers${queryStr}`);
    },
    getOrganizerDetail: async (
      organizerId: string,
      params?: { startDate?: string; endDate?: string }
    ): Promise<AdminOrganizerDetailData> => {
      const query = new URLSearchParams();
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminOrganizerDetailData>(
        `/admin/organizers/${encodeURIComponent(organizerId)}${queryStr}`
      );
    },
    listOrganizerEvents: async (
      organizerId: string,
      params?: {
        search?: string;
        status?: EventStatus;
        startDate?: string;
        endDate?: string;
        dateBasis?: 'startAt' | 'createdAt';
        page?: number;
        limit?: number;
      }
    ): Promise<AdminOrganizerEventsData> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.status) query.append('status', params.status);
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      if (params?.dateBasis) query.append('dateBasis', params.dateBasis);
      if (params?.page) query.append('page', String(params.page));
      if (params?.limit) query.append('limit', String(params.limit));
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminOrganizerEventsData>(
        `/admin/organizers/${encodeURIComponent(organizerId)}/events${queryStr}`
      );
    },
    listOrganizerOrders: async (
      organizerId: string,
      params?: {
        search?: string;
        status?: OrderStatus | 'PAID';
        paymentStatus?: string;
        refundStatus?: AdminOrderItem['refundStatus'];
        startDate?: string;
        endDate?: string;
        page?: number;
        limit?: number;
      }
    ): Promise<AdminOrganizerOrdersData> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.status) query.append('status', params.status);
      if (params?.paymentStatus) query.append('paymentStatus', params.paymentStatus);
      if (params?.refundStatus) query.append('refundStatus', params.refundStatus);
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      if (params?.page) query.append('page', String(params.page));
      if (params?.limit) query.append('limit', String(params.limit));
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminOrganizerOrdersData>(
        `/admin/organizers/${encodeURIComponent(organizerId)}/orders${queryStr}`
      );
    },
    listUsers: async (params?: {
      search?: string;
      role?: Role;
      status?: AdminAccountStatus;
      emailVerified?: boolean;
      page?: number;
      limit?: number;
    }): Promise<AdminUsersListData> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.role) query.append('role', params.role);
      if (params?.status) query.append('status', params.status);
      if (params?.emailVerified !== undefined) {
        query.append('emailVerified', String(params.emailVerified));
      }
      if (params?.page) query.append('page', String(params.page));
      if (params?.limit) query.append('limit', String(params.limit));
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminUsersListData>(`/admin/users${queryStr}`);
    },
    listEvents: async (params?: {
      search?: string;
      status?: EventStatus;
      organizerId?: string;
      startDate?: string;
      endDate?: string;
      dateBasis?: 'startAt' | 'createdAt';
      page?: number;
      limit?: number;
    }): Promise<AdminEventsListData> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.status) query.append('status', params.status);
      if (params?.organizerId) query.append('organizerId', params.organizerId);
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      if (params?.dateBasis) query.append('dateBasis', params.dateBasis);
      if (params?.page) query.append('page', String(params.page));
      if (params?.limit) query.append('limit', String(params.limit));
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminEventsListData>(`/admin/events${queryStr}`);
    },
    listOrders: async (params?: {
      search?: string;
      organizerId?: string;
      eventId?: string;
      status?: AdminOrderStatusFilter;
      paymentStatus?: string;
      refundStatus?: AdminOrderItem['refundStatus'];
      startDate?: string;
      endDate?: string;
      page?: number;
      limit?: number;
    }): Promise<AdminOrdersListData> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.organizerId) query.append('organizerId', params.organizerId);
      if (params?.eventId) query.append('eventId', params.eventId);
      if (params?.status) query.append('status', params.status);
      if (params?.paymentStatus) query.append('paymentStatus', params.paymentStatus);
      if (params?.refundStatus) query.append('refundStatus', params.refundStatus);
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      if (params?.page) query.append('page', String(params.page));
      if (params?.limit) query.append('limit', String(params.limit));
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminOrdersListData>(`/admin/orders${queryStr}`);
    },
    listActivity: async (params?: {
      type?: AdminActivityCategory | AdminActivityCategory[];
      status?: AdminActivityStatusFilter;
      startDate?: string;
      endDate?: string;
      page?: number;
      limit?: number;
    }): Promise<AdminActivityData> => {
      const query = new URLSearchParams();
      if (params?.type) {
        const typeStr = Array.isArray(params.type) ? params.type.join(',') : params.type;
        if (typeStr) query.append('type', typeStr);
      }
      if (params?.status) query.append('status', params.status);
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);
      if (params?.page) query.append('page', String(params.page));
      if (params?.limit) query.append('limit', String(params.limit));
      const queryStr = query.toString() ? `?${query.toString()}` : '';
      return request<AdminActivityData>(`/admin/activity${queryStr}`);
    },
  },
};


