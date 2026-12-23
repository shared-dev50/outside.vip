import React, { useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Lock,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { ApiError } from '../../lib/api';
import { useOptionalAuth } from '../../context/AuthContext';
import { formatCents } from '../../lib/fees';
import { sanitizeRedirectUrl } from '../../lib/utils';
import type { AdminPaginationMeta } from '../../types/admin';

export function formatAdminMoney(amountInCents: number, currency: string): string {
  return formatCents(amountInCents, currency);
}

export function formatAdminDate(
  iso: string | null | undefined,
  options?: { includeTime?: boolean }
): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  if (options?.includeTime) {
    return d.toLocaleString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }
  return d.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export const AdminPageHeader: React.FC<{
  title: string;
  subtitle: string;
  actions?: React.ReactNode;
}> = ({ title, subtitle, actions }) => (
  <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-stone-200 dark:border-[#2A2F3D]">
    <div>
      <div className="inline-flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86] mb-1">
        <Lock className="w-3 h-3" />
        <span>Platform Administration • Read-Only</span>
      </div>
      <h1 className="text-2xl sm:text-3xl font-display font-bold tracking-tight text-stone-900 dark:text-[#F3F1EC]">
        {title}
      </h1>
      <p className="text-sm text-stone-600 dark:text-[#958F86] mt-1">{subtitle}</p>
    </div>
    {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
  </div>
);

export const AdminStatusBadge: React.FC<{
  label: string;
  tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info';
}> = ({ label, tone = 'neutral' }) => {
  const toneClass = {
    neutral:
      'bg-stone-100 text-stone-700 border-stone-200 dark:bg-[#242834] dark:text-[#CBC6BC] dark:border-[#343A4A]',
    success:
      'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800/60',
    warning:
      'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800/60',
    danger:
      'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800/60',
    info:
      'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800/60',
  }[tone];

  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border whitespace-nowrap ${toneClass}`}
    >
      {label}
    </span>
  );
};

export function toneForAccountStatus(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'ACTIVE') return 'success';
  if (status === 'SUSPENDED') return 'warning';
  if (status === 'DISABLED') return 'danger';
  return 'neutral';
}

export function toneForEventStatus(status: string): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  if (status === 'PUBLISHED') return 'success';
  if (status === 'PRE_LAUNCH') return 'info';
  if (status === 'DRAFT') return 'warning';
  if (status === 'CANCELLED') return 'danger';
  return 'neutral';
}

export function toneForPaymentStatus(status: string): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  if (status === 'PAID' || status === 'SUCCEEDED') return 'success';
  if (status === 'FREE') return 'info';
  if (status === 'PENDING' || status === 'INITIATED') return 'warning';
  if (status === 'FAILED' || status === 'CANCELLED' || status === 'EXPIRED') return 'danger';
  if (status === 'REFUNDED') return 'neutral';
  return 'neutral';
}

export function toneForRefundStatus(status: string): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  if (status === 'NONE') return 'neutral';
  if (status === 'MANUAL_REVIEW_REQUIRED') return 'danger';
  if (status === 'PENDING') return 'warning';
  if (status === 'PARTIAL' || status === 'FULL') return 'info';
  return 'neutral';
}

export const AdminLoadingState: React.FC<{ label?: string }> = ({
  label = 'Loading admin data...',
}) => (
  <div className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-12 flex items-center justify-center">
    <div className="flex items-center gap-2.5 text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
      <RefreshCw className="w-4 h-4 animate-spin" />
      <span>{label}</span>
    </div>
  </div>
);

export const AdminErrorState: React.FC<{
  error: unknown;
  onRetry?: () => void;
}> = ({ error, onRetry }) => {
  const auth = useOptionalAuth();
  const clearSessionState = auth?.clearSessionState;
  const location = useLocation();
  const apiErr = error instanceof ApiError ? error : null;
  const statusCode =
    apiErr?.statusCode ??
    (typeof (error as any)?.statusCode === 'number'
      ? (error as any).statusCode
      : typeof (error as any)?.status === 'number'
        ? (error as any).status
        : undefined);
  const message =
    error instanceof Error ? error.message : 'Unable to load admin data. Please try again.';

  // Defense-in-depth: clear stale AuthContext user on genuine 401 so /login never bounces back to /admin
  useEffect(() => {
    if (statusCode === 401 && auth?.user) {
      clearSessionState?.();
    }
  }, [statusCode, auth?.user, clearSessionState]);

  if (statusCode === 401) {
    const requestedPath = `${location.pathname}${location.search}${location.hash}`;
    const safeRedirect = requestedPath.startsWith('/admin')
      ? sanitizeRedirectUrl(requestedPath, '/admin')
      : '/admin';
    const loginHref = `/login?redirect=${encodeURIComponent(safeRedirect)}`;

    return (
      <div className="rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 p-6">
        <div className="flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" />
          <div className="space-y-2">
            <h2 className="text-sm font-semibold text-amber-900 dark:text-amber-200">
              Authentication Required (401)
            </h2>
            <p className="text-sm text-amber-800 dark:text-amber-300">
              Your session is no longer authenticated. Sign in with an authorized platform ADMIN
              account to continue.
            </p>
            <Link
              to={loginHref}
              onClick={() => clearSessionState?.()}
              className="inline-flex items-center px-3 py-1.5 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold"
            >
              Sign in
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (statusCode === 403) {
    return (
      <div className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50/70 dark:bg-rose-950/30 p-6">
        <div className="flex items-start gap-3">
          <ShieldAlert className="w-5 h-5 text-rose-700 dark:text-rose-300 shrink-0 mt-0.5" />
          <div className="space-y-2">
            <h2 className="text-sm font-semibold text-rose-900 dark:text-rose-200">
              Platform Admin Access Denied (403)
            </h2>
            <p className="text-sm text-rose-800 dark:text-rose-300">
              {message ||
                'Only active, email-verified platform-level ADMIN accounts can access this section.'}
            </p>
            <Link
              to="/"
              className="inline-flex items-center px-3 py-1.5 rounded-lg border border-rose-300 dark:border-rose-700 text-rose-900 dark:text-rose-200 text-xs font-semibold hover:bg-rose-100/60 dark:hover:bg-rose-900/30"
            >
              Return Home
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-white dark:bg-[#15171E] p-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
          <div>
            <h2 className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC]">
              Failed to load data{statusCode ? ` (HTTP ${statusCode})` : ''}
            </h2>
            <p className="text-sm text-stone-600 dark:text-[#958F86] mt-0.5">{message}</p>
          </div>
        </div>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#343A4A] text-xs font-semibold text-stone-800 dark:text-[#F3F1EC] hover:bg-stone-50 dark:hover:bg-[#1F232D] shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Retry</span>
          </button>
        )}
      </div>
    </div>
  );
};

export const AdminEmptyState: React.FC<{
  title: string;
  description: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="rounded-xl border border-dashed border-stone-300 dark:border-[#2A2F3D] bg-white/70 dark:bg-[#15171E]/70 p-10 text-center space-y-2">
    <h3 className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC]">{title}</h3>
    <p className="text-sm text-stone-500 dark:text-[#958F86] max-w-md mx-auto">{description}</p>
    {action && <div className="pt-2">{action}</div>}
  </div>
);

export const AdminPagination: React.FC<{
  pagination: AdminPaginationMeta;
  onPageChange: (nextPage: number) => void;
}> = ({ pagination, onPageChange }) => {
  if (pagination.total === 0) return null;

  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-4 border-t border-stone-200 dark:border-[#2A2F3D] text-xs text-stone-600 dark:text-[#958F86]">
      <div>
        Showing page <strong className="text-stone-900 dark:text-[#F3F1EC]">{pagination.page}</strong> of{' '}
        <strong className="text-stone-900 dark:text-[#F3F1EC]">
          {Math.max(1, pagination.totalPages)}
        </strong>{' '}
        ({pagination.total.toLocaleString()} total records)
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={!pagination.hasPreviousPage}
          onClick={() => onPageChange(pagination.page - 1)}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] text-stone-800 dark:text-[#F3F1EC] font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:bg-stone-50 dark:hover:bg-[#1F232D]"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
          <span>Previous</span>
        </button>
        <button
          type="button"
          disabled={!pagination.hasNextPage}
          onClick={() => onPageChange(pagination.page + 1)}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] text-stone-800 dark:text-[#F3F1EC] font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:bg-stone-50 dark:hover:bg-[#1F232D]"
        >
          <span>Next</span>
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
