import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Edit3,
  Info,
  PauseCircle,
  PlayCircle,
  Plus,
  Receipt,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import type {
  AdminOperatingExpenseItem,
  AdminOperatingExpensesListData,
  CreateOperatingExpensePayload,
  OperatingExpenseCategory,
  OperatingExpenseFrequency,
  OperatingExpenseStatus,
  UpdateOperatingExpensePayload,
} from '../../types/admin';
import { AdminStatusBadge, formatAdminMoney } from './AdminUi';

export const OPERATING_EXPENSE_CATEGORY_OPTIONS: Array<{
  value: OperatingExpenseCategory;
  label: string;
}> = [
  { value: 'HOSTING', label: 'Hosting' },
  { value: 'EMAIL', label: 'Email' },
  { value: 'DOMAIN', label: 'Domain' },
  { value: 'SOFTWARE', label: 'Software' },
  { value: 'MARKETING', label: 'Marketing' },
  { value: 'PROFESSIONAL_SERVICES', label: 'Professional Services' },
  { value: 'OTHER', label: 'Other' },
];

export const OPERATING_EXPENSE_FREQUENCY_OPTIONS: Array<{
  value: OperatingExpenseFrequency;
  label: string;
}> = [
  { value: 'ONE_TIME', label: 'One-time' },
  { value: 'MONTHLY', label: 'Monthly' },
  { value: 'QUARTERLY', label: 'Quarterly' },
  { value: 'ANNUALLY', label: 'Annually' },
];

export const OPERATING_EXPENSE_STATUS_OPTIONS: Array<{
  value: OperatingExpenseStatus;
  label: string;
}> = [
  { value: 'ACTIVE', label: 'Active' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

const CATEGORY_LABEL_MAP: Record<OperatingExpenseCategory, string> = {
  HOSTING: 'Hosting',
  EMAIL: 'Email',
  DOMAIN: 'Domain',
  SOFTWARE: 'Software',
  MARKETING: 'Marketing',
  PROFESSIONAL_SERVICES: 'Professional Services',
  OTHER: 'Other',
};

const FREQUENCY_LABEL_MAP: Record<OperatingExpenseFrequency, string> = {
  ONE_TIME: 'One-time',
  MONTHLY: 'Monthly',
  QUARTERLY: 'Quarterly',
  ANNUALLY: 'Annually',
};

/**
 * Decimal-safe USD string-to-cents parser (zero floating-point multiplication).
 * Accepts e.g. "19.99", "25", "$1,250.50". Rejects <= 0, negatives, > 2 decimals, and non-numeric input.
 */
export function parseUsdAmountToCents(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\$/, '').replace(/,/g, '').trim();
  if (!cleaned) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    return null;
  }
  const [dollarsPart, centsPart = ''] = cleaned.split('.');
  const dollars = Number.parseInt(dollarsPart, 10);
  const cents = Number.parseInt(centsPart.padEnd(2, '0'), 10);
  if (!Number.isSafeInteger(dollars) || !Number.isSafeInteger(cents)) {
    return null;
  }
  const totalCents = dollars * 100 + cents;
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0 || totalCents > 100_000_000_000) {
    return null;
  }
  return totalCents;
}

export function formatCentsToUsdInput(amountInCents: number): string {
  const abs = Math.abs(Math.trunc(amountInCents));
  const dollars = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  return `${dollars}.${cents}`;
}

export function formatExpenseDateUtc(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function toUtcDateInputValue(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) {
    return new Date().toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

interface ExpenseFormState {
  name: string;
  category: OperatingExpenseCategory;
  amount: string;
  frequency: OperatingExpenseFrequency;
  paymentDate: string;
  status: OperatingExpenseStatus;
  description: string;
}

function createInitialFormState(expense?: AdminOperatingExpenseItem | null): ExpenseFormState {
  if (expense) {
    return {
      name: expense.name,
      category: expense.category,
      amount: formatCentsToUsdInput(expense.amountInCents),
      frequency: expense.frequency,
      paymentDate: toUtcDateInputValue(expense.paymentDate),
      status: expense.status,
      description: expense.description ?? '',
    };
  }
  return {
    name: '',
    category: 'HOSTING',
    amount: '',
    frequency: 'MONTHLY',
    paymentDate: toUtcDateInputValue(),
    status: 'ACTIVE',
    description: '',
  };
}

export interface AdminOperatingExpensesViewProps {
  data?: AdminOperatingExpensesListData;
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  categoryFilter: OperatingExpenseCategory | '';
  statusFilter: OperatingExpenseStatus | '';
  draftStartDate: string;
  draftEndDate: string;
  appliedStartDate: string;
  appliedEndDate: string;
  dateFilterError: string | null;
  notice: { tone: 'success' | 'error'; message: string } | null;
  pendingStatusExpenseId: string | null;
  onCategoryFilterChange: (value: OperatingExpenseCategory | '') => void;
  onStatusFilterChange: (value: OperatingExpenseStatus | '') => void;
  onDraftStartDateChange: (value: string) => void;
  onDraftEndDateChange: (value: string) => void;
  onApplyDateFilter: (e: React.FormEvent) => void;
  onClearAllFilters: () => void;
  onRetry: () => void;
  onOpenAddModal: () => void;
  onOpenEditModal: (expense: AdminOperatingExpenseItem) => void;
  onToggleRecurringStatus: (expense: AdminOperatingExpenseItem) => void;
  onOpenDeleteConfirm: (expense: AdminOperatingExpenseItem) => void;
  onDismissNotice: () => void;
}

export const AdminOperatingExpensesView: React.FC<AdminOperatingExpensesViewProps> = ({
  data,
  isLoading,
  isFetching,
  error,
  categoryFilter,
  statusFilter,
  draftStartDate,
  draftEndDate,
  appliedStartDate,
  appliedEndDate,
  dateFilterError,
  notice,
  pendingStatusExpenseId,
  onCategoryFilterChange,
  onStatusFilterChange,
  onDraftStartDateChange,
  onDraftEndDateChange,
  onApplyDateFilter,
  onClearAllFilters,
  onRetry,
  onOpenAddModal,
  onOpenEditModal,
  onToggleRecurringStatus,
  onOpenDeleteConfirm,
  onDismissNotice,
}) => {
  const errorMessage =
    error instanceof Error ? error.message : 'Unable to load operating expenses.';
  const hasAnyFilter = Boolean(
    categoryFilter || statusFilter || appliedStartDate || appliedEndDate
  );

  return (
    <section
      aria-label="Manual Operating Expenses"
      className="rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] overflow-hidden"
    >
      {/* Header */}
      <div className="px-5 py-4 border-b border-stone-200 dark:border-[#2A2F3D] flex flex-wrap items-center justify-between gap-3 bg-stone-50/80 dark:bg-[#1A1D26]">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center px-2.5 py-0.5 rounded-md bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-mono font-bold">
              USD • INTERNAL TRACKER
            </span>
            <h2 className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC] flex items-center gap-1.5">
              <Receipt className="w-4 h-4 text-stone-600 dark:text-[#CBC6BC]" />
              <span>Operating Expenses</span>
            </h2>
          </div>
          <p className="text-xs text-stone-500 dark:text-[#958F86]">
            Manual record of Outside.vip business expenses and recurring subscriptions (e.g.,
            Render, Resend, domains, software). Never initiates payments or alters organizer funds.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenAddModal}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold hover:opacity-90 shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>Add Expense</span>
        </button>
      </div>

      <div className="p-5 space-y-5">
        {/* Feedback Notice */}
        {notice && (
          <div
            role="status"
            className={`rounded-lg border px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs ${
              notice.tone === 'success'
                ? 'border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-900 dark:text-emerald-200'
                : 'border-rose-200 dark:border-rose-800/60 bg-rose-50/70 dark:bg-rose-950/30 text-rose-900 dark:text-rose-200'
            }`}
          >
            <div className="flex items-center gap-2">
              {notice.tone === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{notice.message}</span>
            </div>
            <button
              type="button"
              onClick={onDismissNotice}
              aria-label="Dismiss message"
              className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {isLoading ? (
          <div className="py-10 flex items-center justify-center gap-2 text-xs font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
            <RefreshCw className="w-4 h-4 animate-spin" />
            <span>Loading operating expenses...</span>
          </div>
        ) : error && !data ? (
          <div className="rounded-lg border border-rose-200 dark:border-rose-800/60 bg-rose-50/60 dark:bg-rose-950/20 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-xs">
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-rose-900 dark:text-rose-200">
                  Failed to load operating expenses
                </p>
                <p className="text-rose-800 dark:text-rose-300 mt-0.5">{errorMessage}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-300 dark:border-rose-700 text-xs font-semibold text-rose-900 dark:text-rose-200 shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Retry</span>
            </button>
          </div>
        ) : data ? (
          <>
            {/* Net Operating Result Banner */}
            <div
              data-section="net-operating-result"
              className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] bg-[#FAF8F5]/80 dark:bg-[#101218] p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-mono uppercase tracking-wider text-stone-600 dark:text-[#CBC6BC]">
                  Net Operating Result (All-Time USD)
                </h3>
                <span className="text-[11px] font-mono text-stone-500 dark:text-[#958F86]">
                  Outside.vip All-time Net Fee Revenue − Total Expenses Recorded
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-center">
                <div className="rounded-md border border-emerald-200/80 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 px-3.5 py-2.5">
                  <div className="text-[11px] font-mono uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
                    Outside.vip All-Time Net Fee Revenue
                  </div>
                  <div className="text-lg font-bold text-emerald-900 dark:text-emerald-200 mt-0.5">
                    {formatAdminMoney(
                      data.netOperatingResult.outsideVipAllTimeNetFeeRevenueInCents,
                      'USD'
                    )}
                  </div>
                </div>

                <div className="rounded-md border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] px-3.5 py-2.5">
                  <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                    Total Expenses Recorded
                  </div>
                  <div className="text-lg font-bold text-stone-900 dark:text-[#F3F1EC] mt-0.5">
                    -{formatAdminMoney(data.netOperatingResult.totalExpensesRecordedInCents, 'USD')}
                  </div>
                </div>

                <div
                  className={`rounded-md border px-3.5 py-2.5 ${
                    data.netOperatingResult.revenueAfterRecordedExpensesInCents >= 0
                      ? 'border-emerald-300 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/30'
                      : 'border-rose-300 dark:border-rose-800/70 bg-rose-50/70 dark:bg-rose-950/30'
                  }`}
                >
                  <div className="text-[11px] font-mono uppercase tracking-wider text-stone-700 dark:text-[#CBC6BC]">
                    Revenue After Recorded Expenses
                  </div>
                  <div
                    className={`text-xl font-bold mt-0.5 ${
                      data.netOperatingResult.revenueAfterRecordedExpensesInCents >= 0
                        ? 'text-emerald-800 dark:text-emerald-200'
                        : 'text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {formatAdminMoney(
                      data.netOperatingResult.revenueAfterRecordedExpensesInCents,
                      'USD'
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 text-[11px] text-stone-500 dark:text-[#958F86]">
                <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>
                  Simple operating result based on manually recorded expenses — not a bank balance
                  or Stripe withdrawable balance. Expenses are strictly separate from organizer
                  funds and liabilities.
                </span>
              </div>
            </div>

            {/* 4 Financial Summary Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
              <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 bg-[#FAF8F5]/60 dark:bg-[#101218]">
                <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                  Total Expenses Recorded
                </div>
                <div className="text-xl font-bold text-stone-900 dark:text-[#F3F1EC] mt-1">
                  {formatAdminMoney(data.summary.totalExpensesRecordedInCents, 'USD')}
                </div>
                <p className="text-[11px] text-stone-500 dark:text-[#958F86] mt-1">
                  Actual recorded entries ({data.summary.totalRecordedCount}{' '}
                  {data.summary.totalRecordedCount === 1 ? 'entry' : 'entries'}, all-time)
                </p>
              </div>

              <div className="rounded-lg border border-sky-200 dark:border-sky-900/60 p-4 bg-sky-50/40 dark:bg-sky-950/20">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-mono uppercase tracking-wider text-sky-800 dark:text-sky-300">
                    Monthly Recurring Expenses
                  </span>
                  <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-200">
                    Projected
                  </span>
                </div>
                <div className="text-xl font-bold text-sky-950 dark:text-sky-100 mt-1">
                  {formatAdminMoney(data.summary.monthlyRecurringExpensesInCents, 'USD')}
                  <span className="text-xs font-normal text-sky-700 dark:text-sky-300">/mo</span>
                </div>
                <p className="text-[11px] text-sky-800/80 dark:text-sky-300/80 mt-1">
                  Projected monthly equivalent ({data.summary.activeRecurringCount} active
                  subscription{data.summary.activeRecurringCount === 1 ? '' : 's'} — not cash paid)
                </p>
              </div>

              <div className="rounded-lg border border-sky-200 dark:border-sky-900/60 p-4 bg-sky-50/40 dark:bg-sky-950/20">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-mono uppercase tracking-wider text-sky-800 dark:text-sky-300">
                    Annual Recurring Expenses
                  </span>
                  <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-200">
                    Projected
                  </span>
                </div>
                <div className="text-xl font-bold text-sky-950 dark:text-sky-100 mt-1">
                  {formatAdminMoney(data.summary.annualRecurringExpensesInCents, 'USD')}
                  <span className="text-xs font-normal text-sky-700 dark:text-sky-300">/yr</span>
                </div>
                <p className="text-[11px] text-sky-800/80 dark:text-sky-300/80 mt-1">
                  Projected annual run rate (excludes {data.summary.cancelledRecurringCount}{' '}
                  cancelled &amp; all one-time entries)
                </p>
              </div>

              <div className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-4 bg-[#FAF8F5]/60 dark:bg-[#101218]">
                <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                  One-Time Expenses
                </div>
                <div className="text-xl font-bold text-stone-900 dark:text-[#F3F1EC] mt-1">
                  {formatAdminMoney(data.summary.oneTimeExpensesInCents, 'USD')}
                </div>
                <p className="text-[11px] text-stone-500 dark:text-[#958F86] mt-1">
                  Recorded non-recurring purchases ({data.summary.oneTimeCount}{' '}
                  {data.summary.oneTimeCount === 1 ? 'entry' : 'entries'})
                </p>
              </div>
            </div>

            {/* Filters Bar (Category, Status, Payment Date Range) */}
            <form
              onSubmit={onApplyDateFilter}
              className="rounded-lg border border-stone-200 dark:border-[#2A2F3D] p-3.5 bg-stone-50/50 dark:bg-[#101218] space-y-3"
            >
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label
                    htmlFor="expense-filter-category"
                    className="block text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86] mb-1"
                  >
                    Category
                  </label>
                  <select
                    id="expense-filter-category"
                    value={categoryFilter}
                    onChange={(e) =>
                      onCategoryFilterChange(e.target.value as OperatingExpenseCategory | '')
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs text-stone-900 dark:text-[#F3F1EC]"
                  >
                    <option value="">All Categories</option>
                    {OPERATING_EXPENSE_CATEGORY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="expense-filter-status"
                    className="block text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86] mb-1"
                  >
                    Status
                  </label>
                  <select
                    id="expense-filter-status"
                    value={statusFilter}
                    onChange={(e) =>
                      onStatusFilterChange(e.target.value as OperatingExpenseStatus | '')
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs text-stone-900 dark:text-[#F3F1EC]"
                  >
                    <option value="">All Statuses</option>
                    {OPERATING_EXPENSE_STATUS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="expense-filter-start"
                    className="block text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86] mb-1"
                  >
                    Payment From
                  </label>
                  <input
                    id="expense-filter-start"
                    type="date"
                    value={draftStartDate}
                    onChange={(e) => onDraftStartDateChange(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs text-stone-900 dark:text-[#F3F1EC]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="expense-filter-end"
                    className="block text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86] mb-1"
                  >
                    Payment To
                  </label>
                  <input
                    id="expense-filter-end"
                    type="date"
                    value={draftEndDate}
                    onChange={(e) => onDraftEndDateChange(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-xs text-stone-900 dark:text-[#F3F1EC]"
                  />
                </div>

                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold hover:opacity-90"
                >
                  <Calendar className="w-3.5 h-3.5" />
                  <span>Apply Dates</span>
                </button>

                {(hasAnyFilter || draftStartDate || draftEndDate) && (
                  <button
                    type="button"
                    onClick={onClearAllFilters}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-medium text-stone-700 dark:text-[#CBC6BC] hover:bg-stone-100 dark:hover:bg-[#1F232D]"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Clear Filters</span>
                  </button>
                )}

                {isFetching && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-mono text-stone-500 dark:text-[#958F86]">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    Updating...
                  </span>
                )}
              </div>

              {dateFilterError && (
                <p className="text-xs text-rose-600 dark:text-rose-400 font-medium">
                  {dateFilterError}
                </p>
              )}

              {data.filter.isFiltered && (
                <p className="text-xs text-stone-600 dark:text-[#CBC6BC]">
                  Filtered view: <strong>{data.filteredSummary.count}</strong> recorded{' '}
                  {data.filteredSummary.count === 1 ? 'expense' : 'expenses'} totaling{' '}
                  <strong>
                    {formatAdminMoney(data.filteredSummary.totalExpensesRecordedInCents, 'USD')}
                  </strong>
                  .
                </p>
              )}
            </form>

            {/* Recorded Expenses Table */}
            {data.expenses.length === 0 ? (
              <div className="rounded-lg border border-dashed border-stone-300 dark:border-[#2A2F3D] p-8 text-center space-y-2">
                <p className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC]">
                  {hasAnyFilter ? 'No matching operating expenses' : 'No operating expenses recorded yet'}
                </p>
                <p className="text-xs text-stone-500 dark:text-[#958F86] max-w-md mx-auto">
                  {hasAnyFilter
                    ? 'Try adjusting or clearing the category, status, or payment date filters.'
                    : 'Record Render hosting, Resend email, domain renewals, or software subscriptions to track Outside.vip operating costs.'}
                </p>
                <div className="pt-1">
                  {hasAnyFilter ? (
                    <button
                      type="button"
                      onClick={onClearAllFilters}
                      className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-semibold text-stone-800 dark:text-[#F3F1EC]"
                    >
                      Clear Filters
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onOpenAddModal}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add First Expense</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-stone-200 dark:border-[#2A2F3D] text-[11px] font-mono uppercase tracking-wider text-stone-500 dark:text-[#958F86]">
                      <th className="py-2 pr-3 font-medium">Expense</th>
                      <th className="py-2 px-3 font-medium">Category</th>
                      <th className="py-2 px-3 font-medium">Frequency</th>
                      <th className="py-2 px-3 font-medium">Payment Date</th>
                      <th className="py-2 px-3 font-medium">Status</th>
                      <th className="py-2 px-3 font-medium text-right">Amount</th>
                      <th className="py-2 pl-3 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 dark:divide-[#242834]">
                    {data.expenses.map((expense) => {
                      const isRecurring = expense.frequency !== 'ONE_TIME';
                      const isUpdatingStatus = pendingStatusExpenseId === expense.id;
                      return (
                        <tr key={expense.id} className="text-stone-800 dark:text-[#CBC6BC]">
                          <td className="py-2.5 pr-3">
                            <div className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                              {expense.name}
                            </div>
                            {expense.description && (
                              <div className="text-[11px] text-stone-500 dark:text-[#958F86] mt-0.5 max-w-xs truncate">
                                {expense.description}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            {CATEGORY_LABEL_MAP[expense.category] || expense.category}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div>{FREQUENCY_LABEL_MAP[expense.frequency] || expense.frequency}</div>
                            {isRecurring && expense.status === 'ACTIVE' && (
                              <div className="text-[10px] text-sky-700 dark:text-sky-300 font-mono">
                                {formatAdminMoney(expense.monthlyEquivalentInCents, 'USD')}/mo •{' '}
                                {formatAdminMoney(expense.annualEquivalentInCents, 'USD')}/yr
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            {formatExpenseDateUtc(expense.paymentDate)}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <AdminStatusBadge
                              tone={expense.status === 'ACTIVE' ? 'success' : 'neutral'}
                              label={expense.status === 'ACTIVE' ? 'Active' : 'Cancelled'}
                            />
                          </td>
                          <td className="py-2.5 px-3 text-right font-semibold text-stone-900 dark:text-[#F3F1EC] whitespace-nowrap">
                            {formatAdminMoney(expense.amountInCents, 'USD')}
                          </td>
                          <td className="py-2.5 pl-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {isRecurring && (
                                <button
                                  type="button"
                                  disabled={isUpdatingStatus}
                                  onClick={() => onToggleRecurringStatus(expense)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-stone-300 dark:border-[#343A4A] text-[11px] font-medium text-stone-700 dark:text-[#CBC6BC] hover:bg-stone-100 dark:hover:bg-[#1F232D] disabled:opacity-50"
                                >
                                  {expense.status === 'ACTIVE' ? (
                                    <>
                                      <PauseCircle className="w-3 h-3" />
                                      <span>Cancel</span>
                                    </>
                                  ) : (
                                    <>
                                      <PlayCircle className="w-3 h-3" />
                                      <span>Reactivate</span>
                                    </>
                                  )}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onOpenEditModal(expense)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-stone-300 dark:border-[#343A4A] text-[11px] font-medium text-stone-700 dark:text-[#CBC6BC] hover:bg-stone-100 dark:hover:bg-[#1F232D]"
                              >
                                <Edit3 className="w-3 h-3" />
                                <span>Edit</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => onOpenDeleteConfirm(expense)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-rose-200 dark:border-rose-800/60 text-[11px] font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Delete</span>
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
};

export const AdminOperatingExpensesSection: React.FC = () => {
  const queryClient = useQueryClient();

  const [categoryFilter, setCategoryFilter] = useState<OperatingExpenseCategory | ''>('');
  const [statusFilter, setStatusFilter] = useState<OperatingExpenseStatus | ''>('');
  const [draftStartDate, setDraftStartDate] = useState('');
  const [draftEndDate, setDraftEndDate] = useState('');
  const [appliedStartDate, setAppliedStartDate] = useState('');
  const [appliedEndDate, setAppliedEndDate] = useState('');
  const [dateFilterError, setDateFilterError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);

  // Add / Edit modal state
  const [isFormModalOpen, setIsFormModalOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<AdminOperatingExpenseItem | null>(null);
  const [formState, setFormState] = useState<ExpenseFormState>(() => createInitialFormState());
  const [formError, setFormError] = useState<string | null>(null);

  // Delete confirmation modal state
  const [deletingExpense, setDeletingExpense] = useState<AdminOperatingExpenseItem | null>(null);
  const [pendingStatusExpenseId, setPendingStatusExpenseId] = useState<string | null>(null);

  const hasValidDatePair = Boolean(appliedStartDate && appliedEndDate);

  const queryKey = [
    'admin',
    'finance',
    'operating-expenses',
    {
      category: categoryFilter,
      status: statusFilter,
      startDate: appliedStartDate,
      endDate: appliedEndDate,
    },
  ] as const;

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey,
    queryFn: () =>
      api.admin.listOperatingExpenses({
        ...(categoryFilter ? { category: categoryFilter } : {}),
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(hasValidDatePair
          ? { startDate: appliedStartDate, endDate: appliedEndDate }
          : {}),
      }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const invalidateExpenses = () => {
    void queryClient.invalidateQueries({
      queryKey: ['admin', 'finance', 'operating-expenses'],
    });
  };

  const createMutation = useMutation({
    mutationFn: (payload: CreateOperatingExpensePayload) =>
      api.admin.createOperatingExpense(payload),
    onSuccess: (created) => {
      setIsFormModalOpen(false);
      setEditingExpense(null);
      setFormError(null);
      setNotice({
        tone: 'success',
        message: `Added "${created.name}" (${formatAdminMoney(created.amountInCents, 'USD')}).`,
      });
      invalidateExpenses();
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Failed to create operating expense.');
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateOperatingExpensePayload }) =>
      api.admin.updateOperatingExpense(id, payload),
    onSuccess: (updated) => {
      setIsFormModalOpen(false);
      setEditingExpense(null);
      setFormError(null);
      setPendingStatusExpenseId(null);
      setNotice({
        tone: 'success',
        message: `Updated "${updated.name}".`,
      });
      invalidateExpenses();
    },
    onError: (err) => {
      setPendingStatusExpenseId(null);
      const msg = err instanceof Error ? err.message : 'Failed to update operating expense.';
      if (isFormModalOpen) {
        setFormError(msg);
      } else {
        setNotice({ tone: 'error', message: msg });
      }
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (expenseId: string) => api.admin.deleteOperatingExpense(expenseId),
    onSuccess: () => {
      const deletedName = deletingExpense?.name;
      setDeletingExpense(null);
      setNotice({
        tone: 'success',
        message: deletedName
          ? `Deleted "${deletedName}".`
          : 'Operating expense deleted.',
      });
      invalidateExpenses();
    },
    onError: (err) => {
      setDeletingExpense(null);
      setNotice({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to delete operating expense.',
      });
    },
  });

  const handleApplyDateFilter = (e: React.FormEvent) => {
    e.preventDefault();
    setDateFilterError(null);

    if (!draftStartDate && !draftEndDate) {
      setAppliedStartDate('');
      setAppliedEndDate('');
      return;
    }

    if (!draftStartDate || !draftEndDate) {
      setDateFilterError('Please select both a start date and an end date.');
      return;
    }

    if (draftStartDate > draftEndDate) {
      setDateFilterError('Payment From date must be on or before Payment To date.');
      return;
    }

    setAppliedStartDate(draftStartDate);
    setAppliedEndDate(draftEndDate);
  };

  const handleClearAllFilters = () => {
    setCategoryFilter('');
    setStatusFilter('');
    setDraftStartDate('');
    setDraftEndDate('');
    setAppliedStartDate('');
    setAppliedEndDate('');
    setDateFilterError(null);
  };

  const handleOpenAddModal = () => {
    setEditingExpense(null);
    setFormState(createInitialFormState());
    setFormError(null);
    setIsFormModalOpen(true);
  };

  const handleOpenEditModal = (expense: AdminOperatingExpenseItem) => {
    setEditingExpense(expense);
    setFormState(createInitialFormState(expense));
    setFormError(null);
    setIsFormModalOpen(true);
  };

  const handleToggleRecurringStatus = (expense: AdminOperatingExpenseItem) => {
    const nextStatus: OperatingExpenseStatus =
      expense.status === 'ACTIVE' ? 'CANCELLED' : 'ACTIVE';
    setPendingStatusExpenseId(expense.id);
    updateMutation.mutate({
      id: expense.id,
      payload: { status: nextStatus },
    });
  };

  const handleSubmitForm = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const trimmedName = formState.name.trim();
    if (!trimmedName) {
      setFormError('Expense name is required.');
      return;
    }

    const parsedCents = parseUsdAmountToCents(formState.amount);
    if (parsedCents === null) {
      setFormError('Enter a valid positive USD amount (for example, 19.99).');
      return;
    }

    if (!formState.paymentDate) {
      setFormError('Payment date is required.');
      return;
    }

    const payload: CreateOperatingExpensePayload = {
      name: trimmedName,
      category: formState.category,
      amountInCents: parsedCents,
      currency: 'USD',
      frequency: formState.frequency,
      paymentDate: formState.paymentDate,
      status: formState.status,
      description: formState.description.trim() || null,
    };

    if (editingExpense) {
      updateMutation.mutate({ id: editingExpense.id, payload });
    } else {
      createMutation.mutate(payload);
    }
  };

  const isSaving = createMutation.isPending || updateMutation.isPending;
  const previewCents = parseUsdAmountToCents(formState.amount);
  const previewAnnualCents =
    previewCents && formState.status === 'ACTIVE'
      ? formState.frequency === 'MONTHLY'
        ? previewCents * 12
        : formState.frequency === 'QUARTERLY'
          ? previewCents * 4
          : formState.frequency === 'ANNUALLY'
            ? previewCents
            : 0
      : 0;

  return (
    <>
      <AdminOperatingExpensesView
        data={data}
        isLoading={isLoading}
        isFetching={isFetching}
        error={isError ? error : null}
        categoryFilter={categoryFilter}
        statusFilter={statusFilter}
        draftStartDate={draftStartDate}
        draftEndDate={draftEndDate}
        appliedStartDate={appliedStartDate}
        appliedEndDate={appliedEndDate}
        dateFilterError={dateFilterError}
        notice={notice}
        pendingStatusExpenseId={pendingStatusExpenseId}
        onCategoryFilterChange={setCategoryFilter}
        onStatusFilterChange={setStatusFilter}
        onDraftStartDateChange={setDraftStartDate}
        onDraftEndDateChange={setDraftEndDate}
        onApplyDateFilter={handleApplyDateFilter}
        onClearAllFilters={handleClearAllFilters}
        onRetry={() => refetch()}
        onOpenAddModal={handleOpenAddModal}
        onOpenEditModal={handleOpenEditModal}
        onToggleRecurringStatus={handleToggleRecurringStatus}
        onOpenDeleteConfirm={setDeletingExpense}
        onDismissNotice={() => setNotice(null)}
      />

      {/* Add / Edit Expense Modal */}
      {isFormModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={editingExpense ? 'Edit Operating Expense' : 'Add Operating Expense'}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <div className="w-full max-w-lg rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-stone-200 dark:border-[#2A2F3D] flex items-center justify-between">
              <h3 className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC]">
                {editingExpense ? 'Edit Operating Expense' : 'Add Operating Expense'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  if (!isSaving) {
                    setIsFormModalOpen(false);
                    setFormError(null);
                  }
                }}
                aria-label="Close modal"
                className="p-1 rounded-lg text-stone-500 hover:bg-stone-100 dark:hover:bg-[#1F232D]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmitForm} className="p-5 space-y-4">
              {formError && (
                <div
                  role="alert"
                  className="rounded-lg border border-rose-200 dark:border-rose-800/60 bg-rose-50/70 dark:bg-rose-950/30 p-3 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{formError}</span>
                </div>
              )}

              <div>
                <label
                  htmlFor="expense-form-name"
                  className="block text-xs font-medium text-stone-700 dark:text-[#CBC6BC] mb-1"
                >
                  Expense Name <span className="text-rose-600">*</span>
                </label>
                <input
                  id="expense-form-name"
                  type="text"
                  required
                  maxLength={160}
                  placeholder="e.g., Render Web Service, Resend Pro, outside.vip domain"
                  value={formState.name}
                  onChange={(e) => setFormState((prev) => ({ ...prev, name: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="expense-form-category"
                    className="block text-xs font-medium text-stone-700 dark:text-[#CBC6BC] mb-1"
                  >
                    Category <span className="text-rose-600">*</span>
                  </label>
                  <select
                    id="expense-form-category"
                    value={formState.category}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        category: e.target.value as OperatingExpenseCategory,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
                  >
                    {OPERATING_EXPENSE_CATEGORY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="expense-form-amount"
                    className="block text-xs font-medium text-stone-700 dark:text-[#CBC6BC] mb-1"
                  >
                    Amount (USD) <span className="text-rose-600">*</span>
                  </label>
                  <input
                    id="expense-form-amount"
                    type="text"
                    inputMode="decimal"
                    required
                    placeholder="19.99"
                    value={formState.amount}
                    onChange={(e) =>
                      setFormState((prev) => ({ ...prev, amount: e.target.value }))
                    }
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="expense-form-frequency"
                    className="block text-xs font-medium text-stone-700 dark:text-[#CBC6BC] mb-1"
                  >
                    Frequency <span className="text-rose-600">*</span>
                  </label>
                  <select
                    id="expense-form-frequency"
                    value={formState.frequency}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        frequency: e.target.value as OperatingExpenseFrequency,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
                  >
                    {OPERATING_EXPENSE_FREQUENCY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="expense-form-date"
                    className="block text-xs font-medium text-stone-700 dark:text-[#CBC6BC] mb-1"
                  >
                    Payment Date <span className="text-rose-600">*</span>
                  </label>
                  <input
                    id="expense-form-date"
                    type="date"
                    required
                    value={formState.paymentDate}
                    onChange={(e) =>
                      setFormState((prev) => ({ ...prev, paymentDate: e.target.value }))
                    }
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="expense-form-status"
                    className="block text-xs font-medium text-stone-700 dark:text-[#CBC6BC] mb-1"
                  >
                    Status
                  </label>
                  <select
                    id="expense-form-status"
                    value={formState.status}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        status: e.target.value as OperatingExpenseStatus,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
                  >
                    {OPERATING_EXPENSE_STATUS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {previewAnnualCents > 0 && (
                <div className="rounded-md border border-sky-200 dark:border-sky-900/60 bg-sky-50/50 dark:bg-sky-950/20 px-3 py-2 text-[11px] text-sky-900 dark:text-sky-200">
                  Projected recurring impact:{' '}
                  <strong>{formatAdminMoney(Math.round(previewAnnualCents / 12), 'USD')}/mo</strong>{' '}
                  • <strong>{formatAdminMoney(previewAnnualCents, 'USD')}/yr</strong> (active
                  projection only; does not create automatic future payment entries).
                </div>
              )}

              <div>
                <label
                  htmlFor="expense-form-description"
                  className="block text-xs font-medium text-stone-700 dark:text-[#CBC6BC] mb-1"
                >
                  Description / Notes (Optional)
                </label>
                <textarea
                  id="expense-form-description"
                  rows={3}
                  maxLength={2000}
                  placeholder="Optional invoice reference, plan tier, or notes"
                  value={formState.description}
                  onChange={(e) =>
                    setFormState((prev) => ({ ...prev, description: e.target.value }))
                  }
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#0D0E12] text-sm text-stone-900 dark:text-[#F3F1EC]"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-stone-200 dark:border-[#2A2F3D]">
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => {
                    setIsFormModalOpen(false);
                    setFormError(null);
                  }}
                  className="px-3.5 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-semibold text-stone-700 dark:text-[#CBC6BC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-4 py-2 rounded-lg bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] text-xs font-semibold hover:opacity-90 disabled:opacity-60"
                >
                  {isSaving
                    ? 'Saving...'
                    : editingExpense
                      ? 'Save Changes'
                      : 'Add Expense'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deletingExpense && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Delete Operating Expense"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] shadow-xl p-5 space-y-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-stone-900 dark:text-[#F3F1EC]">
                Delete Operating Expense?
              </h3>
              <p className="text-xs text-stone-600 dark:text-[#958F86]">
                Permanently remove <strong>{deletingExpense.name}</strong> (
                {formatAdminMoney(deletingExpense.amountInCents, 'USD')} paid on{' '}
                {formatExpenseDateUtc(deletingExpense.paymentDate)})? This cannot be undone.
              </p>
              {deletingExpense.frequency !== 'ONE_TIME' && deletingExpense.status === 'ACTIVE' && (
                <p className="text-[11px] text-amber-800 dark:text-amber-300 pt-1">
                  Tip: If you paid this expense in the past and want to preserve history while
                  stopping recurring projections, use <strong>Cancel</strong> instead of deleting.
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleteMutation.isPending}
                onClick={() => setDeletingExpense(null)}
                className="px-3.5 py-2 rounded-lg border border-stone-300 dark:border-[#2A2F3D] text-xs font-semibold text-stone-700 dark:text-[#CBC6BC]"
              >
                Keep Expense
              </button>
              <button
                type="button"
                disabled={deleteMutation.isPending}
                onClick={() => deleteMutation.mutate(deletingExpense.id)}
                className="px-4 py-2 rounded-lg bg-rose-600 text-white text-xs font-semibold hover:bg-rose-700 disabled:opacity-60"
              >
                {deleteMutation.isPending ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
