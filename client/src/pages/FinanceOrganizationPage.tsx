import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Building2,
  Landmark,
  ShieldCheck,
  Clock,
  CheckCircle2,
  AlertCircle,
  X,
  ExternalLink,
  RefreshCw,
  Wallet,
  AlertTriangle,
  ArrowUpRight,
  ArrowRight,
  RotateCcw,
  Send,
  Receipt,
  Globe,
  Calendar,
  Search,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatCents } from '../lib/fees';
import { useOptionalAuth } from '../context/AuthContext';
import {
  StripeConnectedAccountStatus,
  StripeBalanceResponse,
  StripePayoutItem,
  StripeDisputeItem,
  OrganizerPayoutDetails,
  PayoutDetailsInput,
  OrganizerTransferItem,
  FinancialLedgerEntryItem,
  OrganizerEventFinanceSortOption,
  OrganizerEventFinanceStatusFilter,
  OrganizerEventFinancialBreakdownResponse,
  StripeConnectCountry,
} from '../types';
import { NumericInput } from '../components/common/NumericInput';

const FALLBACK_STRIPE_COUNTRIES: StripeConnectCountry[] = [
  { code: 'US', name: 'United States' },
];

function generateWithdrawalIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `wd_${crypto.randomUUID()}`;
  }
  return `wd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

const PLATFORM_WITHDRAWAL_RESTORED_MESSAGE =
  "We couldn't complete your withdrawal right now. Your available balance has been restored. Please try again later.";
const PLATFORM_WITHDRAWAL_GENERIC_MESSAGE =
  "We couldn't complete your withdrawal right now. Please try again later.";
const RECONNECT_STRIPE_FALLBACK_MESSAGE =
  'Payment and payout services encountered an issue. Please try again later or reconnect your Stripe account.';

const ORGANIZER_ACTIONABLE_CODES = new Set([
  'NO_CONNECTED_ACCOUNT',
  'INVALID_CONNECTED_ACCOUNT',
  'UNSUPPORTED_ACCOUNT_COUNTRY',
  'CURRENCY_MISMATCH',
  'ACCOUNT_NOT_READY_FOR_TRANSFERS',
  'PAYOUTS_NOT_ENABLED',
  'INSUFFICIENT_AVAILABLE_BALANCE',
  'INVALID_WITHDRAWAL_AMOUNT',
  'WITHDRAWAL_BELOW_MINIMUM',
  'IDEMPOTENCY_KEY_CONFLICT',
  'DUPLICATE_TRANSFER_IN_PROGRESS',
  'account_invalid',
  'transfers_not_active',
  'resource_missing',
  'country_unsupported',
  'payouts_not_enabled',
  'no_such_account',
  'account_restricted',
]);

const PLATFORM_SIDE_CODES = new Set([
  'STRIPE_CONFIGURATION_UNAVAILABLE',
  'STRIPE_SERVICE_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
  'STRIPE_SERVICE_ERROR',
  'STRIPE_UNKNOWN_ERROR',
  'TRANSFER_AMOUNT_CURRENCY_MISMATCH',
  'TRANSFER_OUTCOME_UNCERTAIN',
  'balance_insufficient',
  'insufficient_funds',
]);

function redactSensitiveClientTokens(msg: string): string {
  return msg
    .replace(/sk_(?:live|test)_[a-zA-Z0-9*]{4,}/gi, '[REDACTED]')
    .replace(/rk_(?:live|test)_[a-zA-Z0-9*]{4,}/gi, '[REDACTED]')
    .replace(/whsec_[a-zA-Z0-9*]{4,}/gi, '[REDACTED]')
    .replace(/pk_(?:live|test)_[a-zA-Z0-9*]{4,}/gi, '[REDACTED]')
    .replace(/acct_[a-zA-Z0-9*]{6,}/gi, '[REDACTED]');
}

function hasInvalidAccountError(msg: string, code?: string): boolean {
  return (
    code === 'INVALID_CONNECTED_ACCOUNT' ||
    /resource_missing|account_inaccessible|No such account|not have access to account|StripePermissionError/i.test(
      msg
    )
  );
}

function hasRawStripeSdkTrace(msg: string): boolean {
  return /Stripe(?:InvalidRequest|Authentication|Permission|Connection|API|RateLimit|Card|Idempotency)Error|Invalid API Key|api_key_expired|bad_api_key/i.test(
    msg
  );
}

function isOrganizerActionableWithdrawalError(msg: string, code?: string): boolean {
  if (code && ORGANIZER_ACTIONABLE_CODES.has(code)) {
    return true;
  }
  return /account(?:\s+is|\s+has\s+been)?\s+restricted|transfers are disabled by stripe|past-due verification|pending activation by stripe|complete your stripe onboarding|external bank payouts enabled|no connected stripe express account|no longer accessible|account could not be found|incompatible with usd withdrawals|insufficient (?:available|withdrawable) balance|verification requirements/i.test(
    msg
  );
}

function isPlatformSideWithdrawalFailure(msg: string, code?: string): boolean {
  if (code && PLATFORM_SIDE_CODES.has(code)) {
    return true;
  }
  return /balance_insufficient|insufficient_funds|platform\s+stripe\s+balance|insufficient funds in your stripe account|manual payouts|dashboard\.stripe\.com\/account\/payouts|currently being configured for this platform|temporarily unavailable while platform stripe configuration|transfer could not be completed|upstream stripe|temporarily unreachable|payment and payout services encountered an issue/i.test(
      msg
    ) || hasRawStripeSdkTrace(msg);
}

function hasConfirmedBalanceRestoration(params: {
  message?: string;
  code?: string;
  balanceRestored?: boolean;
}): boolean {
  if (params.balanceRestored === true) {
    return true;
  }
  const msg = params.message || '';
  if (
    /(?:your\s+(?:available\s+)?)?balance\s+(?:has\s+been\s+restored|remains\s+intact)|no\s+funds\s+were\s+deducted/i.test(
      msg
    )
  ) {
    return true;
  }
  if (
    params.code === 'TRANSFER_ALREADY_FAILED' &&
    isPlatformSideWithdrawalFailure(msg, params.code)
  ) {
    return true;
  }
  return false;
}

/**
 * Strips raw secrets, account IDs, and technical exception traces from any client-displayed message.
 */
export function sanitizeClientErrorMessage(msg?: string): string {
  if (!msg) return 'Could not load finance dashboard. Please try again.';
  const clean = redactSensitiveClientTokens(msg);

  if (hasInvalidAccountError(clean)) {
    return RECONNECT_STRIPE_FALLBACK_MESSAGE;
  }

  if (hasRawStripeSdkTrace(clean)) {
    return PLATFORM_WITHDRAWAL_GENERIC_MESSAGE;
  }

  return clean;
}

/**
 * Formats withdrawal submission errors for organizers without exposing Stripe internals
 * or falsely prompting healthy accounts to reconnect Stripe.
 */
export function formatOrganizerWithdrawalError(
  err:
    | {
        message?: string;
        code?: string;
        balanceRestored?: boolean;
      }
    | null
    | undefined
): string {
  const rawMessage = typeof err?.message === 'string' ? err.message : '';
  const code = typeof err?.code === 'string' ? err.code : undefined;
  const clean = redactSensitiveClientTokens(rawMessage).trim();

  if (isOrganizerActionableWithdrawalError(clean, code)) {
    return sanitizeClientErrorMessage(clean);
  }

  if (isPlatformSideWithdrawalFailure(clean, code)) {
    return hasConfirmedBalanceRestoration({
      message: clean,
      code,
      balanceRestored: err?.balanceRestored,
    })
      ? PLATFORM_WITHDRAWAL_RESTORED_MESSAGE
      : PLATFORM_WITHDRAWAL_GENERIC_MESSAGE;
  }

  if (!clean) {
    return PLATFORM_WITHDRAWAL_GENERIC_MESSAGE;
  }

  return sanitizeClientErrorMessage(clean);
}

/**
 * Formats transfer failure text in the organizer's Transfers history table without exposing
 * platform liquidity details or internal Stripe instructions.
 */
export function formatOrganizerTransferFailure(transfer: {
  status?: string;
  failureCode?: string | null;
  failureMessage?: string | null;
}): string | null {
  if (!transfer.failureMessage && !transfer.failureCode) {
    return null;
  }

  const rawMessage = transfer.failureMessage || '';
  const code = transfer.failureCode || undefined;
  const clean = redactSensitiveClientTokens(rawMessage).trim();

  if (isOrganizerActionableWithdrawalError(clean, code)) {
    return sanitizeClientErrorMessage(clean);
  }

  if (isPlatformSideWithdrawalFailure(clean, code)) {
    return transfer.status === 'FAILED'
      ? PLATFORM_WITHDRAWAL_RESTORED_MESSAGE
      : PLATFORM_WITHDRAWAL_GENERIC_MESSAGE;
  }

  return clean ? sanitizeClientErrorMessage(clean) : null;
}

function formatCurrency(amountInCents: number, currency?: string | null): string {
  return formatCents(amountInCents, currency);
}

function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '—';
  try {
    const d = new Date(dateStr);
    return d.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return dateStr;
  }
}

export const FinanceOrganizationPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const auth = useOptionalAuth();
  const clearSessionState = auth?.clearSessionState;

  useEffect(() => {
    document.body.classList?.add('theme-editorial-body');
    return () => {
      document.body.classList?.remove('theme-editorial-body');
    };
  }, []);

  const [accountStatus, setAccountStatus] = useState<StripeConnectedAccountStatus | null>(null);
  const [balance, setBalance] = useState<StripeBalanceResponse | null>(null);
  const [transfers, setTransfers] = useState<OrganizerTransferItem[]>([]);
  const [payouts, setPayouts] = useState<StripePayoutItem[]>([]);
  const [disputes, setDisputes] = useState<StripeDisputeItem[]>([]);
  const [eventBreakdown, setEventBreakdown] =
    useState<OrganizerEventFinancialBreakdownResponse | null>(null);
  const [eventSearchInput, setEventSearchInput] = useState<string>('');
  const [eventStatusFilter, setEventStatusFilter] =
    useState<OrganizerEventFinanceStatusFilter>('all');
  const [eventSort, setEventSort] = useState<OrganizerEventFinanceSortOption>('newest');
  const [eventPage, setEventPage] = useState<number>(1);
  const [eventPageSize, setEventPageSize] = useState<10 | 25 | 50>(10);
  const [isLoadingEventBreakdown, setIsLoadingEventBreakdown] = useState<boolean>(false);
  const eventBreakdownRequestSeqRef = useRef<number>(0);
  const eventSearchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventBreakdownParamsRef = useRef<{
    search: string;
    status: OrganizerEventFinanceStatusFilter;
    sort: OrganizerEventFinanceSortOption;
    page: number;
    pageSize: 10 | 25 | 50;
  }>({
    search: '',
    status: 'all',
    sort: 'newest',
    page: 1,
    pageSize: 10,
  });
  const [ledgerEntries, setLedgerEntries] = useState<FinancialLedgerEntryItem[]>([]);
  const [ledgerPage, setLedgerPage] = useState<number>(1);
  const [ledgerTotal, setLedgerTotal] = useState<number>(0);
  const [ledgerTotalPages, setLedgerTotalPages] = useState<number>(1);
  const [selectedLedgerEventId, setSelectedLedgerEventId] = useState<string>('');
  const selectedLedgerEventIdRef = useRef<string>('');
  const [isLoadingLedger, setIsLoadingLedger] = useState<boolean>(false);
  const ledgerRequestSeqRef = useRef<number>(0);

  useEffect(() => {
    selectedLedgerEventIdRef.current = selectedLedgerEventId;
  }, [selectedLedgerEventId]);
  const [payoutDetails, setPayoutDetails] = useState<OrganizerPayoutDetails | null>(null);
  const [selectedCountry, setSelectedCountry] = useState<string>('US');
  const [supportedCountries, setSupportedCountries] = useState<StripeConnectCountry[]>(FALLBACK_STRIPE_COUNTRIES);

  const [activeTab, setActiveTab] = useState<'finance' | 'organization'>('finance');
  const [historyTab, setHistoryTab] = useState<'transfers' | 'payouts' | 'ledger'>('transfers');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notification, setNotification] = useState<{
    message: string;
    type: 'info' | 'success' | 'warning' | 'error';
  } | null>(null);

  const [isWithdrawModalOpen, setIsWithdrawModalOpen] = useState<boolean>(false);
  const [withdrawAmountDollars, setWithdrawAmountDollars] = useState<string>('');
  const [withdrawNotes, setWithdrawNotes] = useState<string>('');
  const [withdrawIdempotencyKey, setWithdrawIdempotencyKey] = useState<string>(() =>
    generateWithdrawalIdempotencyKey()
  );
  const [isSubmittingWithdrawal, setIsSubmittingWithdrawal] = useState<boolean>(false);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);

  const [isEditingOrg, setIsEditingOrg] = useState<boolean>(false);
  const [orgForm, setOrgForm] = useState<PayoutDetailsInput>({
    orgType: 'Company',
    orgTypeOther: '',
    registeredName: '',
    registrationNumber: '',
    country: 'United States',
    address: '',
    contactPersonName: '',
    contactEmail: '',
    accountHolderName: '',
    bankName: '',
    bankCountry: 'United States',
    accountCurrency: 'USD',
  });
  const [isSavingOrg, setIsSavingOrg] = useState<boolean>(false);

  useEffect(() => {
    api.finance
      .getSupportedCountries()
      .then((res) => {
        if (res?.countries && res.countries.length > 0) {
          setSupportedCountries(res.countries);
        }
      })
      .catch((err) => {
        console.warn('Could not load supported Stripe countries from API, using fallback list:', err);
      });
  }, []);

  const loadEventBreakdown = useCallback(
    async (params: {
      search: string;
      status: OrganizerEventFinanceStatusFilter;
      sort: OrganizerEventFinanceSortOption;
      page: number;
      pageSize: 10 | 25 | 50;
    }) => {
      eventBreakdownParamsRef.current = params;
      const requestSeq = ++eventBreakdownRequestSeqRef.current;
      setIsLoadingEventBreakdown(true);
      try {
        const res = await api.finance.getEventBreakdown(params);
        if (requestSeq !== eventBreakdownRequestSeqRef.current) return;
        setEventBreakdown(res);
        if (res?.pagination?.page) {
          setEventPage(res.pagination.page);
          eventBreakdownParamsRef.current = {
            ...params,
            page: res.pagination.page,
          };
        }
      } catch (err: any) {
        if (requestSeq !== eventBreakdownRequestSeqRef.current) return;
        if ((err?.statusCode || err?.status) === 401) {
          clearSessionState?.();
          return;
        }
      } finally {
        if (requestSeq === eventBreakdownRequestSeqRef.current) {
          setIsLoadingEventBreakdown(false);
        }
      }
    },
    [clearSessionState]
  );

  useEffect(() => {
    return () => {
      if (eventSearchDebounceRef.current) {
        clearTimeout(eventSearchDebounceRef.current);
      }
    };
  }, []);

  const loadLedgerPage = useCallback(
    async (page: number, eventId: string) => {
      const requestSeq = ++ledgerRequestSeqRef.current;
      setIsLoadingLedger(true);
      try {
        const res = await api.finance.getLedger({
          page,
          limit: 20,
          eventId: eventId || undefined,
        });
        if (requestSeq !== ledgerRequestSeqRef.current) return;
        setLedgerEntries(res?.entries || []);
        setLedgerTotal(res?.total ?? 0);
        setLedgerTotalPages(Math.max(1, res?.totalPages ?? 1));
        setLedgerPage(res?.page ?? page);
      } catch (err: any) {
        if (requestSeq !== ledgerRequestSeqRef.current) return;
        if ((err?.statusCode || err?.status) === 401) {
          clearSessionState?.();
          return;
        }
        setLedgerEntries([]);
        setLedgerTotal(0);
        setLedgerTotalPages(1);
      } finally {
        if (requestSeq === ledgerRequestSeqRef.current) {
          setIsLoadingLedger(false);
        }
      }
    },
    [clearSessionState]
  );

  const loadDashboardData = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setIsRefreshing(true);
    } else {
      setIsLoading(true);
    }
    setError(null);

    try {
      const statusRes = await api.finance.getStatus();
      setAccountStatus(statusRes);
      if (statusRes.supportedCountries && statusRes.supportedCountries.length > 0) {
        setSupportedCountries(statusRes.supportedCountries);
      }
      if (statusRes.country) {
        setSelectedCountry(statusRes.country);
      }

      const ledgerReqSeq = ++ledgerRequestSeqRef.current;
      const eventBreakdownReqSeq = ++eventBreakdownRequestSeqRef.current;
      const [balRes, eventBreakdownRes, transfersRes, payoutsRes, disputesRes, ledgerRes] =
        await Promise.all([
          api.finance.getBalance().catch(() => null),
          api.finance.getEventBreakdown(eventBreakdownParamsRef.current).catch(() => null),
          api.finance.getTransfers(1, 20).catch(() => ({ total: 0, transfers: [] })),
          statusRes.connected
            ? api.finance.getPayouts(20).catch(() => ({ payouts: [] }))
            : Promise.resolve({ payouts: [] }),
          statusRes.connected
            ? api.finance.getDisputes(10).catch(() => ({ disputes: [] }))
            : Promise.resolve({ disputes: [] }),
          api.finance
            .getLedger({
              page: 1,
              limit: 20,
              eventId: selectedLedgerEventIdRef.current || undefined,
            })
            .catch(() => ({ total: 0, page: 1, limit: 20, totalPages: 1, entries: [] })),
        ]);

      setBalance(balRes);
      if (eventBreakdownReqSeq === eventBreakdownRequestSeqRef.current) {
        setEventBreakdown(eventBreakdownRes);
        if (eventBreakdownRes?.pagination?.page) {
          setEventPage(eventBreakdownRes.pagination.page);
        }
      }
      setTransfers(transfersRes?.transfers || []);
      setPayouts(payoutsRes?.payouts || []);
      setDisputes(disputesRes?.disputes || []);
      if (ledgerReqSeq === ledgerRequestSeqRef.current) {
        setLedgerEntries(ledgerRes?.entries || []);
        setLedgerTotal(ledgerRes?.total ?? 0);
        setLedgerTotalPages(Math.max(1, ledgerRes?.totalPages ?? 1));
        setLedgerPage(ledgerRes?.page ?? 1);
      }

      try {
        const orgRes = await api.organizer.getPayoutDetails();
        if (orgRes.payoutDetails) {
          setPayoutDetails(orgRes.payoutDetails);
          setOrgForm({
            orgType: orgRes.payoutDetails.orgType,
            orgTypeOther: orgRes.payoutDetails.orgTypeOther || '',
            registeredName: orgRes.payoutDetails.registeredName,
            registrationNumber: orgRes.payoutDetails.registrationNumber || '',
            country: orgRes.payoutDetails.country,
            address: orgRes.payoutDetails.address || '',
            contactPersonName: orgRes.payoutDetails.contactPersonName,
            contactEmail: orgRes.payoutDetails.contactEmail,
            accountHolderName: orgRes.payoutDetails.accountHolderName,
            bankName: orgRes.payoutDetails.bankName,
            bankCountry: orgRes.payoutDetails.bankCountry,
            accountCurrency: orgRes.payoutDetails.accountCurrency,
          });
        }
      } catch {
      }
    } catch (err: any) {
      const status = err?.statusCode || err?.status;
      if (status === 401) {
        clearSessionState?.();
        return;
      }
      console.error('Failed to load finance data:', err);
      if (err?.code === 'STRIPE_CONFIGURATION_UNAVAILABLE') {
        setError('Stripe Connect is currently being configured on Outside.vip. Payouts and account management will be available shortly.');
      } else if (err?.code === 'INVALID_CONNECTED_ACCOUNT') {
        setError('Your connected Stripe account could not be found or is no longer accessible. Please reconnect your account.');
      } else if (err?.code === 'STRIPE_SERVICE_UNAVAILABLE') {
        setError('Stripe services are temporarily unreachable. Please check your connection and try refreshing in a few moments.');
      } else {
        setError(sanitizeClientErrorMessage(err?.message));
      }
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, [clearSessionState]);

  useEffect(() => {
    const isReturn = searchParams.get('stripe_return') === 'true';
    const isRefresh = searchParams.get('stripe_refresh') === 'true';

    if (isReturn) {
      setNotification({
        type: 'success',
        message: 'Successfully returned from Stripe! Refreshing your account and payment methods...',
      });
      searchParams.delete('stripe_return');
      setSearchParams(searchParams, { replace: true });
    } else if (isRefresh) {
      setNotification({
        type: 'warning',
        message: 'Your previous Stripe onboarding session expired. Click below to resume or complete your setup.',
      });
      searchParams.delete('stripe_refresh');
      setSearchParams(searchParams, { replace: true });
    }

    loadDashboardData();
  }, [loadDashboardData, searchParams, setSearchParams]);

  const handleStartOrContinueOnboarding = async (options?: { reconnect?: boolean; country?: string }) => {
    setActionLoading('onboarding');
    setError(null);
    try {
      const isReconnect =
        options?.reconnect || accountStatus?.connectionStatus === 'invalid_or_inaccessible';
      const countryToUse = options?.country || selectedCountry;
      const res = await api.finance.createOnboardingLink({
        reconnect: isReconnect,
        country: countryToUse,
      });
      if (res?.url) {
        window.location.href = res.url;
      } else {
        throw new Error('No redirect URL received from Stripe onboarding service');
      }
    } catch (err: any) {
      if ((err?.statusCode || err?.status) === 401) {
        clearSessionState?.();
        return;
      }
      console.error('Failed to create onboarding link:', err);
      let friendlyMsg = 'Could not initiate Stripe onboarding. Please try again.';
      if (err?.code === 'STRIPE_CONFIGURATION_UNAVAILABLE') {
        friendlyMsg = 'Stripe Connect is currently being configured for this platform. Please check back shortly.';
      } else if (err?.code === 'STRIPE_SERVICE_UNAVAILABLE') {
        friendlyMsg = 'Stripe services are temporarily unreachable. Please try again in a few moments.';
      } else if (err?.code === 'STRIPE_COUNTRY_UNSUPPORTED') {
        friendlyMsg = err.message || 'The selected country is not supported for Stripe Connect on our US platform.';
      } else if (err?.message) {
        friendlyMsg = sanitizeClientErrorMessage(err.message);
      }
      setError(friendlyMsg);
    } finally {
      setActionLoading(null);
    }
  };

  const handleOpenStripeDashboard = async () => {
    setActionLoading('dashboard');
    setError(null);
    try {
      const res = await api.finance.createLoginLink();
      if (res?.url) {
        window.open(res.url, '_blank', 'noopener,noreferrer');
      } else {
        throw new Error('No dashboard link received');
      }
    } catch (err: any) {
      if ((err?.statusCode || err?.status) === 401) {
        clearSessionState?.();
        return;
      }
      console.error('Failed to open Stripe dashboard:', err);
      let friendlyMsg = 'Could not access the Stripe Express dashboard. Please try again.';
      if (err?.code === 'INVALID_CONNECTED_ACCOUNT') {
        friendlyMsg = 'Your connected Stripe account is no longer valid. Please reconnect your account.';
      } else if (err?.message) {
        friendlyMsg = sanitizeClientErrorMessage(err.message);
      }
      setError(friendlyMsg);
    } finally {
      setActionLoading(null);
    }
  };

  const handleWithdrawalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingWithdrawal) return;
    setWithdrawError(null);

    const amountFloat = parseFloat(withdrawAmountDollars);
    if (isNaN(amountFloat) || amountFloat < 1.0) {
      setWithdrawError('Minimum withdrawal amount is $1.00 USD.');
      return;
    }

    const amountInCents = Math.round(amountFloat * 100);
    const availableCents = balance?.availableInCents ?? (balance?.available?.[0]?.amount || 0);
    const recoverableCents = balance?.recoverableInCents ?? 0;
    const netAvailable = Math.max(0, availableCents - recoverableCents);

    if (amountInCents > netAvailable) {
      setWithdrawError(`Amount exceeds your eligible available balance of ${formatCurrency(netAvailable)}.`);
      return;
    }

    setIsSubmittingWithdrawal(true);
    try {
      const result = await api.finance.withdraw({
        amountInCents,
        idempotencyKey: withdrawIdempotencyKey,
        notes: withdrawNotes || undefined,
      });

      if (result.status === 'PENDING' && result.reconciliationRequired) {
        setNotification({
          type: 'warning',
          message:
            result.message ||
            `Withdrawal #${result.transferNumber} is awaiting Stripe confirmation. Funds are safely reserved; you may retry with this reference or wait for automatic verification.`,
        });
        setWithdrawError(
          result.message ||
            `Withdrawal #${result.transferNumber} is awaiting confirmation from Stripe.`
        );
        await loadDashboardData(true);
        return;
      }

      setNotification({
        type: 'success',
        message: `Withdrawal of ${formatCurrency(result.amountInCents)} initiated successfully! Transfer ID: ${result.transferNumber}.`,
      });

      setIsWithdrawModalOpen(false);
      setWithdrawAmountDollars('');
      setWithdrawNotes('');
      setWithdrawIdempotencyKey(generateWithdrawalIdempotencyKey());

      await loadDashboardData(true);
    } catch (err: any) {
      if ((err?.statusCode || err?.status) === 401) {
        clearSessionState?.();
        return;
      }
      console.error('Withdrawal failed:', err);
      // Only rotate idempotency key after an authoritative confirmed failure so user can submit a new attempt.
      // Ambiguous / network / 5xx errors retain the exact same key for safe retries.
      if (
        err?.code === 'TRANSFER_EXECUTION_FAILED' ||
        err?.code === 'TRANSFER_ALREADY_FAILED' ||
        err?.code === 'IDEMPOTENCY_KEY_CONFLICT'
      ) {
        setWithdrawIdempotencyKey(generateWithdrawalIdempotencyKey());
      }
      setWithdrawError(formatOrganizerWithdrawalError(err));
    } finally {
      setIsSubmittingWithdrawal(false);
    }
  };

  const handleSaveOrgDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingOrg(true);
    try {
      const res = await api.organizer.updatePayoutDetails(orgForm);
      if (res.payoutDetails) {
        setPayoutDetails(res.payoutDetails);
        setIsEditingOrg(false);
        setNotification({
          type: 'success',
          message: 'Organization details updated successfully.',
        });
      }
    } catch (err: any) {
      if ((err?.statusCode || err?.status) === 401) {
        clearSessionState?.();
        return;
      }
      console.error('Failed to update organization details:', err);
      setError(err?.message || 'Could not save organization details.');
    } finally {
      setIsSavingOrg(false);
    }
  };

  const availableCents = balance?.availableInCents ?? (balance?.available?.[0]?.amount || 0);
  const pendingCents = balance?.pendingInCents ?? (balance?.pending?.[0]?.amount || 0);
  const transferredCents = balance?.transferredInCents ?? 0;
  const lifetimeCents = balance?.lifetimeEarningsInCents ?? (availableCents + pendingCents + transferredCents);
  const recoverableCents = balance?.recoverableInCents ?? 0;
  const netAvailableCents = balance?.netAvailableInCents ?? Math.max(0, availableCents - recoverableCents);

  return (
    <div className="min-h-screen bg-[#FAF8F5] pb-24 font-sans text-stone-900">
      <div className="sticky top-0 z-30 bg-[#FAF8F5]/90 dark:bg-[#0D0E12]/90 backdrop-blur-md border-b border-stone-200/80 dark:border-[#2A2F3D] px-4 sm:px-8 py-3.5 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link
            to="/organizer/dashboard"
            className="w-8 h-8 rounded-full border border-stone-200 dark:border-[#2A2F3D] bg-white hover:bg-stone-50 dark:bg-[#15171E] dark:hover:bg-[#242834] flex items-center justify-center text-stone-600 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] transition-colors shadow-2xs"
            title="Back to Organizer Dashboard"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <div>
            <h1 className="font-display font-black text-sm uppercase tracking-wider text-stone-900 dark:text-[#F3F1EC]">
              Finance & Organization
            </h1>
            <p className="text-[11px] font-mono text-stone-600 dark:text-[#9B958C]">
              Posh-inspired payouts, balances & Stripe Connect Express
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => loadDashboardData(true)}
            disabled={isRefreshing || isLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-200 dark:border-[#2A2F3D] bg-white hover:bg-stone-50 dark:bg-[#15171E] dark:hover:bg-[#242834] text-xs font-mono text-stone-700 hover:text-stone-900 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] font-bold transition-all disabled:opacity-50 shadow-2xs"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>

          {accountStatus?.connected && (
            <button
              onClick={handleOpenStripeDashboard}
              disabled={actionLoading === 'dashboard'}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-xs font-mono font-bold transition-all shadow-2xs disabled:opacity-50"
            >
              <span>Stripe Express</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-8 pt-6 space-y-6">
        {error && (
          <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 flex items-start gap-3 text-rose-900 text-xs animate-fadeIn">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div className="flex-1">
              <span className="font-bold block text-rose-950 font-mono text-[11px] uppercase">
                Notice
              </span>
              <span>{error}</span>
            </div>
            <button
              onClick={() => setError(null)}
              className="text-rose-500 hover:text-rose-700 p-1 rounded-md"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {notification && (
          <div
            className={`p-4 rounded-2xl border flex items-start gap-3 text-xs animate-fadeIn ${
              notification.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : notification.type === 'warning'
                ? 'bg-amber-50 border-amber-200 text-amber-900'
                : 'bg-sky-50 border-sky-200 text-sky-900'
            }`}
          >
            <CheckCircle2
              className={`w-4 h-4 shrink-0 mt-0.5 ${
                notification.type === 'success'
                  ? 'text-emerald-600'
                  : notification.type === 'warning'
                  ? 'text-amber-600'
                  : 'text-sky-600'
              }`}
            />
            <div className="flex-1 font-sans">{notification.message}</div>
            <button
              onClick={() => setNotification(null)}
              className="text-stone-400 hover:text-stone-600 p-1"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="flex items-center gap-2 border-b border-stone-200 dark:border-[#2A2F3D] pb-2">
          <button
            onClick={() => setActiveTab('finance')}
            className={`px-4 py-2 rounded-xl font-mono text-xs uppercase tracking-wider font-bold transition-all flex items-center gap-2 ${
              activeTab === 'finance'
                ? 'bg-stone-900 dark:bg-[#F3F1EC] text-white dark:text-[#121318] shadow-xs'
                : 'text-stone-600 hover:text-stone-900 hover:bg-stone-100 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] dark:hover:bg-[#1F232D]'
            }`}
          >
            <Wallet className="w-3.5 h-3.5" />
            <span>Finance & Payouts</span>
          </button>
          <button
            onClick={() => setActiveTab('organization')}
            className={`px-4 py-2 rounded-xl font-mono text-xs uppercase tracking-wider font-bold transition-all flex items-center gap-2 ${
              activeTab === 'organization'
                ? 'bg-stone-900 dark:bg-[#F3F1EC] text-white dark:text-[#121318] shadow-xs'
                : 'text-stone-600 hover:text-stone-900 hover:bg-stone-100 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] dark:hover:bg-[#1F232D]'
            }`}
          >
            <Building2 className="w-3.5 h-3.5" />
            <span>Organization Profile</span>
          </button>
        </div>

        {activeTab === 'finance' ? (
          <div className="space-y-8 animate-fadeIn">
            <div className="bg-white rounded-2xl border border-stone-200/90 p-6 sm:p-8 space-y-6 shadow-xs">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-100">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-stone-100 flex items-center justify-center text-stone-700 shrink-0">
                    <ShieldCheck className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="font-display font-black text-lg text-stone-900 uppercase tracking-tight">
                        Stripe Express Account Status
                      </h2>
                      {accountStatus?.connected && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-stone-100 text-stone-700 border border-stone-200 text-[11px] font-mono font-bold">
                          <Globe className="w-3 h-3 text-stone-500" />
                          <span>{accountStatus.country || selectedCountry}</span>
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-stone-600 font-sans mt-0.5">
                      Your identity and payout banking destination hosted securely by Stripe Connect.
                    </p>
                  </div>
                </div>

                <div>
                  {accountStatus?.connectionStatus === 'invalid_or_inaccessible' ? (
                    <button
                      onClick={() => handleStartOrContinueOnboarding({ reconnect: true })}
                      disabled={actionLoading === 'onboarding'}
                      className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-mono uppercase tracking-wider font-bold transition-all shadow-sm hover:shadow-md disabled:opacity-50"
                    >
                      {actionLoading === 'onboarding' ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          <span>Connecting...</span>
                        </>
                      ) : (
                        <>
                          <RotateCcw className="w-4 h-4" />
                          <span>Reconnect Stripe account</span>
                        </>
                      )}
                    </button>
                  ) : !accountStatus?.connected ? (
                    <button
                      onClick={() => handleStartOrContinueOnboarding()}
                      disabled={actionLoading === 'onboarding'}
                      className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-mono uppercase tracking-wider font-bold transition-all shadow-sm hover:shadow-md disabled:opacity-50"
                    >
                      {actionLoading === 'onboarding' ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          <span>Connecting...</span>
                        </>
                      ) : (
                        <>
                          <span>Start Stripe onboarding</span>
                          <ArrowUpRight className="w-4 h-4" />
                        </>
                      )}
                    </button>
                  ) : accountStatus.sellTickets.status === 'action_required' ||
                    accountStatus.transferBalance.status === 'action_required' ? (
                    <button
                      onClick={() => handleStartOrContinueOnboarding()}
                      disabled={actionLoading === 'onboarding'}
                      className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-mono uppercase tracking-wider font-bold transition-all shadow-sm hover:shadow-md disabled:opacity-50"
                    >
                      {actionLoading === 'onboarding' ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          <span>Loading...</span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="w-4 h-4" />
                          <span>Continue onboarding</span>
                          <ArrowRight className="w-4 h-4" />
                        </>
                      )}
                    </button>
                  ) : (
                    <button
                      onClick={handleOpenStripeDashboard}
                      disabled={actionLoading === 'dashboard'}
                      className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-white hover:bg-stone-50 dark:bg-[#1F232D] dark:hover:bg-[#282D3B] text-stone-900 dark:text-[#F3F1EC] border border-stone-300 dark:border-[#3A4154] text-xs font-mono uppercase tracking-wider font-bold transition-all shadow-2xs hover:shadow-xs disabled:opacity-50"
                    >
                      {actionLoading === 'dashboard' ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          <span>Opening...</span>
                        </>
                      ) : (
                        <>
                          <span>Manage account in Stripe</span>
                          <ExternalLink className="w-4 h-4 text-stone-500 dark:text-[#B8B2A8]" />
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>

              {accountStatus?.connectionStatus === 'invalid_or_inaccessible' && (
                <div className="p-4 bg-amber-50/90 border border-amber-200/90 rounded-xl flex items-start gap-3 text-amber-900 text-xs">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold block text-amber-950 font-mono text-[11px] uppercase">
                      Reconnection Required
                    </span>
                    <span>
                      Your connected Stripe Express account is no longer accessible. Reconnect your account to resume payouts and withdrawals.
                    </span>
                  </div>
                </div>
              )}

              {(!accountStatus?.connected || accountStatus?.connectionStatus === 'invalid_or_inaccessible') && (
                <div className="p-4 sm:p-5 bg-stone-50/80 border border-stone-200/90 rounded-xl space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="space-y-1">
                      <label htmlFor="stripe-country-select" className="flex items-center gap-2 font-mono text-xs font-bold text-stone-900 uppercase tracking-wider">
                        <Globe className="w-4 h-4 text-stone-600" />
                        <span>Payout & Bank Account Country</span>
                      </label>
                      <p className="text-xs text-stone-600 font-sans max-w-xl">
                        Stripe Express onboarding and USD payouts are currently enabled for United States organizers.
                      </p>
                    </div>
                    <div className="sm:w-72 shrink-0">
                      <select
                        id="stripe-country-select"
                        value={selectedCountry}
                        onChange={(e) => setSelectedCountry(e.target.value.toUpperCase())}
                        disabled={actionLoading === 'onboarding'}
                        className="w-full px-3 py-2 bg-white dark:bg-[#12141A] border border-stone-300 dark:border-[#3A4154] rounded-xl text-xs font-mono font-medium text-stone-900 dark:text-[#F3F1EC] focus:outline-none focus:ring-2 focus:ring-stone-900 dark:focus:ring-[#CBD5E1] focus:border-transparent transition-all shadow-2xs cursor-pointer disabled:bg-stone-100 dark:disabled:bg-[#1C1F28] disabled:cursor-not-allowed"
                      >
                        {supportedCountries.map((c) => (
                          <option key={c.code} value={c.code}>
                            {c.name} ({c.code})
                          </option>
                        ))}
                      </select>
                      <p className="text-[11px] text-stone-500 font-sans mt-1">
                        ISO 3166-1 alpha-2: <span className="font-mono font-bold text-stone-700">{selectedCountry}</span>
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {accountStatus?.connected && (
                <div className="px-4 py-3 bg-stone-50/70 border border-stone-200/80 rounded-xl flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2 text-stone-700 font-sans">
                    <Globe className="w-4 h-4 text-stone-500 shrink-0" />
                    <span>
                      Registered Country:{' '}
                      <strong className="font-mono text-stone-900">
                        {supportedCountries.find((c) => c.code === (accountStatus.country || selectedCountry))?.name || accountStatus.country || selectedCountry}
                      </strong>{' '}
                      (<span className="font-mono font-bold">{accountStatus.country || selectedCountry}</span>)
                    </span>
                  </div>
                  <span className="text-[11px] font-mono text-stone-500 hidden sm:inline">
                    Configured with Stripe Express
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div
                  className={`p-5 rounded-xl border transition-colors ${
                    accountStatus?.sellTickets.enabled
                      ? 'bg-emerald-50/50 border-emerald-200'
                      : accountStatus?.sellTickets.status === 'action_required'
                      ? 'bg-amber-50/50 border-amber-200'
                      : 'bg-stone-50 border-stone-200'
                  }`}
                >
                  <div className="flex items-center justify-between pb-3">
                    <span className="font-mono text-xs font-bold text-stone-900 uppercase tracking-wider">
                      Ticket Sales
                    </span>
                    {accountStatus?.sellTickets.enabled ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                        <span>Enabled</span>
                      </span>
                    ) : accountStatus?.sellTickets.status === 'action_required' ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-amber-100 text-amber-800 border border-amber-300">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                        <span>Action Required</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-stone-200 text-stone-700">
                        <span>Disabled</span>
                      </span>
                    )}
                  </div>
                  <p className="text-xs font-sans text-stone-700 leading-relaxed">
                    {accountStatus
                      ? accountStatus.sellTickets.message
                      : 'Complete Stripe onboarding to start accepting attendee ticket orders.'}
                  </p>
                </div>

                <div
                  className={`p-5 rounded-xl border transition-colors ${
                    accountStatus?.transferBalance.enabled
                      ? 'bg-emerald-50/50 border-emerald-200'
                      : accountStatus?.transferBalance.status === 'action_required'
                      ? 'bg-amber-50/50 border-amber-200'
                      : 'bg-stone-50 border-stone-200'
                  }`}
                >
                  <div className="flex items-center justify-between pb-3">
                    <span className="font-mono text-xs font-bold text-stone-900 uppercase tracking-wider">
                      Transfers & Withdrawals
                    </span>
                    {accountStatus?.transferBalance.enabled ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                        <span>Enabled</span>
                      </span>
                    ) : accountStatus?.transferBalance.status === 'action_required' ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-amber-100 text-amber-800 border border-amber-300">
                        <Clock className="w-3.5 h-3.5 text-amber-600" />
                        <span>Action Required</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-stone-200 text-stone-700">
                        <span>Disabled</span>
                      </span>
                    )}
                  </div>
                  <p className="text-xs font-sans text-stone-700 leading-relaxed">
                    {accountStatus
                      ? accountStatus.transferBalance.message
                      : 'Withdrawal capabilities activate as soon as identity & bank details verify.'}
                  </p>
                  {accountStatus?.connected && (
                    <div className="mt-3 pt-2.5 border-t border-stone-200/70 flex flex-wrap gap-2 text-[10px] font-mono">
                      <span className="px-2 py-0.5 rounded bg-white border border-stone-200 text-stone-700">
                        Bank Payouts: {accountStatus.payoutsEnabled ? 'Enabled' : 'Required'}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-white border border-stone-200 text-stone-700">
                        Requirements Due: {accountStatus.requirements.currentlyDue.length + accountStatus.requirements.pastDue.length}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <div className="flex items-center gap-3">
                    <h2 className="font-display font-black text-lg text-stone-900 uppercase tracking-tight">
                      Organizer Balances
                    </h2>
                    <span className="px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-stone-100 text-stone-700 border border-stone-200">
                      Lifetime: {formatCurrency(lifetimeCents)}
                    </span>
                  </div>
                  <p className="text-xs text-stone-600 font-sans mt-0.5">
                    Live financial ledger tracking funds from ticket sales through settlement and withdrawals.
                  </p>
                </div>

                {accountStatus?.connected && (
                  <button
                    onClick={() => {
                      setWithdrawAmountDollars(netAvailableCents > 0 ? (netAvailableCents / 100).toFixed(2) : '');
                      setWithdrawError(null);
                      setWithdrawIdempotencyKey(generateWithdrawalIdempotencyKey());
                      setIsWithdrawModalOpen(true);
                    }}
                    disabled={netAvailableCents < 100 || !accountStatus?.transferBalance.enabled}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-xs font-mono uppercase tracking-wider font-bold transition-all shadow-sm hover:shadow-md disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Send className="w-4 h-4 text-emerald-400 dark:text-emerald-700" />
                    <span>Request Withdrawal</span>
                  </button>
                )}
              </div>

              {recoverableCents > 0 && (
                <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-3 text-amber-900 text-xs">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <span className="font-bold block font-mono text-[11px] uppercase">
                      Post-Transfer Recoverable Balance: {formatCurrency(recoverableCents)}
                    </span>
                    <span>
                      An attendee refund or dispute occurred after a previous withdrawal. This amount is tracked as a liability and automatically offset against incoming available ticket sales.
                    </span>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="bg-white rounded-2xl border border-stone-200/90 p-6 space-y-3 shadow-xs relative overflow-hidden">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono uppercase text-stone-500 font-bold tracking-wider">
                      Available Balance
                    </span>
                    <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 uppercase">
                      Eligible to Transfer
                    </span>
                  </div>

                  <div className="space-y-1">
                    <div className="font-display font-black text-3xl sm:text-4xl text-stone-900 tracking-tight">
                      {formatCurrency(availableCents)}
                    </div>
                    {recoverableCents > 0 && (
                      <div className="text-[11px] font-mono text-stone-500">
                        Net eligible: <strong className="text-emerald-700">{formatCurrency(netAvailableCents)}</strong>
                      </div>
                    )}
                  </div>

                  <p className="text-[11px] font-sans text-stone-500 leading-relaxed">
                    Funds cleared and ready for immediate withdrawal to your Stripe Express account.
                  </p>

                  <div className="pt-2">
                    <button
                      onClick={() => {
                        setWithdrawAmountDollars(netAvailableCents > 0 ? (netAvailableCents / 100).toFixed(2) : '');
                        setWithdrawError(null);
                        setWithdrawIdempotencyKey(generateWithdrawalIdempotencyKey());
                        setIsWithdrawModalOpen(true);
                      }}
                      disabled={netAvailableCents < 100 || !accountStatus?.transferBalance.enabled}
                      className="w-full py-2 px-3 rounded-lg bg-[#FAF8F5] hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] border border-stone-200 dark:border-[#3A4154] text-stone-800 dark:text-[#F3F1EC] text-xs font-mono font-bold uppercase tracking-wider transition-colors disabled:opacity-40"
                    >
                      Withdraw Funds
                    </button>
                  </div>
                </div>

                  <div className="bg-white rounded-2xl border border-stone-200/90 p-6 space-y-3 shadow-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono uppercase text-stone-500 font-bold tracking-wider">
                      Pending Balance
                    </span>
                    <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-50 text-amber-800 border border-amber-200 uppercase">
                      Settling
                    </span>
                  </div>

                  <div className="space-y-1">
                    <div className="font-display font-black text-3xl sm:text-4xl text-stone-700 tracking-tight">
                      {formatCurrency(pendingCents)}
                    </div>
                  </div>

                  <p className="text-[11px] font-sans text-stone-500 leading-relaxed">
                    Ticket revenue undergoing standard bank clearance. Moves to available upon settlement. Event completion is not required.
                  </p>
                </div>

                  <div className="bg-white rounded-2xl border border-stone-200/90 p-6 space-y-3 shadow-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono uppercase text-stone-500 font-bold tracking-wider">
                      Transferred Balance
                    </span>
                    <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-sky-50 text-sky-800 border border-sky-200 uppercase">
                      In Express
                    </span>
                  </div>

                  <div className="space-y-1">
                    <div className="font-display font-black text-3xl sm:text-4xl text-stone-700 tracking-tight">
                      {formatCurrency(transferredCents)}
                    </div>
                  </div>

                  <p className="text-[11px] font-sans text-stone-500 leading-relaxed">
                    Total funds moved from Outside.vip to your Stripe Express account for subsequent bank payout.
                  </p>
                </div>
              </div>
            </div>

            {(() => {
              const pagination = eventBreakdown?.pagination;
              const currentPage = pagination?.page ?? eventPage;
              const currentPageSize = pagination?.pageSize ?? eventPageSize;
              const totalMatchingEvents =
                pagination?.totalItems ?? eventBreakdown?.events.length ?? 0;
              const totalEventPages = Math.max(1, pagination?.totalPages ?? 1);
              const pageRowCount = eventBreakdown?.events.length ?? 0;
              const rangeStart =
                totalMatchingEvents > 0 && pageRowCount > 0
                  ? (currentPage - 1) * currentPageSize + 1
                  : 0;
              const rangeEnd =
                rangeStart > 0
                  ? Math.min(totalMatchingEvents, rangeStart + pageRowCount - 1)
                  : 0;
              const hasActiveFilters =
                eventSearchInput.trim().length > 0 || eventStatusFilter !== 'all';

              const handleEventSearchChange = (nextValue: string) => {
                setEventSearchInput(nextValue);
                setEventPage(1);
                if (eventSearchDebounceRef.current) {
                  clearTimeout(eventSearchDebounceRef.current);
                }
                eventSearchDebounceRef.current = setTimeout(() => {
                  void loadEventBreakdown({
                    search: nextValue.trim(),
                    status: eventStatusFilter,
                    sort: eventSort,
                    page: 1,
                    pageSize: eventPageSize,
                  });
                }, 200);
              };

              const handleClearEventSearch = () => {
                if (eventSearchDebounceRef.current) {
                  clearTimeout(eventSearchDebounceRef.current);
                }
                setEventSearchInput('');
                setEventPage(1);
                void loadEventBreakdown({
                  search: '',
                  status: eventStatusFilter,
                  sort: eventSort,
                  page: 1,
                  pageSize: eventPageSize,
                });
              };

              const handleStatusFilterChange = (nextStatus: OrganizerEventFinanceStatusFilter) => {
                if (eventSearchDebounceRef.current) {
                  clearTimeout(eventSearchDebounceRef.current);
                }
                setEventStatusFilter(nextStatus);
                setEventPage(1);
                void loadEventBreakdown({
                  search: eventSearchInput.trim(),
                  status: nextStatus,
                  sort: eventSort,
                  page: 1,
                  pageSize: eventPageSize,
                });
              };

              const handleSortChange = (nextSort: OrganizerEventFinanceSortOption) => {
                if (eventSearchDebounceRef.current) {
                  clearTimeout(eventSearchDebounceRef.current);
                }
                setEventSort(nextSort);
                setEventPage(1);
                void loadEventBreakdown({
                  search: eventSearchInput.trim(),
                  status: eventStatusFilter,
                  sort: nextSort,
                  page: 1,
                  pageSize: eventPageSize,
                });
              };

              const handlePageSizeChange = (nextPageSize: 10 | 25 | 50) => {
                if (eventSearchDebounceRef.current) {
                  clearTimeout(eventSearchDebounceRef.current);
                }
                setEventPageSize(nextPageSize);
                setEventPage(1);
                void loadEventBreakdown({
                  search: eventSearchInput.trim(),
                  status: eventStatusFilter,
                  sort: eventSort,
                  page: 1,
                  pageSize: nextPageSize,
                });
              };

              const handlePageChange = (nextPage: number) => {
                if (eventSearchDebounceRef.current) {
                  clearTimeout(eventSearchDebounceRef.current);
                }
                const clamped = Math.max(1, Math.min(totalEventPages, nextPage));
                setEventPage(clamped);
                void loadEventBreakdown({
                  search: eventSearchInput.trim(),
                  status: eventStatusFilter,
                  sort: eventSort,
                  page: clamped,
                  pageSize: eventPageSize,
                });
              };

              const handleResetEventFilters = () => {
                if (eventSearchDebounceRef.current) {
                  clearTimeout(eventSearchDebounceRef.current);
                }
                setEventSearchInput('');
                setEventStatusFilter('all');
                setEventSort('newest');
                setEventPage(1);
                void loadEventBreakdown({
                  search: '',
                  status: 'all',
                  sort: 'newest',
                  page: 1,
                  pageSize: eventPageSize,
                });
              };

              const statusOptions: Array<{
                value: OrganizerEventFinanceStatusFilter;
                label: string;
              }> = [
                { value: 'all', label: 'All' },
                { value: 'upcoming', label: 'Upcoming' },
                { value: 'past', label: 'Past' },
                { value: 'cancelled', label: 'Cancelled' },
              ];

              return (
                <div
                  data-testid="earnings-by-event-section"
                  className="bg-white rounded-2xl border border-stone-200/90 p-6 sm:p-8 space-y-5 shadow-xs"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-stone-100">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-xl bg-stone-100 flex items-center justify-center text-stone-700 shrink-0">
                        <Calendar className="w-4 h-4" />
                      </div>
                      <div>
                        <h2 className="font-display font-black text-lg text-stone-900 uppercase tracking-tight">
                          Earnings by Event
                        </h2>
                        <p className="text-xs text-stone-600 font-sans mt-0.5">
                          Per-event sales, refunds, net organizer earnings, and settlement progress.
                        </p>
                      </div>
                    </div>
                    {eventBreakdown && (
                      <span
                        data-testid="event-finance-summary-badge"
                        className="px-2.5 py-1 rounded-full text-[11px] font-mono font-bold bg-stone-100 text-stone-700 border border-stone-200 self-start sm:self-center"
                      >
                        {totalMatchingEvents}{' '}
                        {totalMatchingEvents === 1 ? 'Event' : 'Events'}
                        {totalMatchingEvents > 0 && ` • Page ${currentPage} of ${totalEventPages}`}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 flex-1">
                      <div className="relative flex-1 sm:max-w-xs">
                        <Search className="w-3.5 h-3.5 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          data-testid="event-finance-search"
                          aria-label="Search events by title"
                          placeholder="Search events by title..."
                          value={eventSearchInput}
                          onChange={(e) => handleEventSearchChange(e.target.value)}
                          className="w-full pl-8 pr-8 py-1.5 rounded-lg border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-xs font-sans text-stone-800 dark:text-[#F3F1EC] placeholder:text-stone-400 focus:outline-none focus:border-stone-900"
                        />
                        {eventSearchInput && (
                          <button
                            type="button"
                            data-testid="event-finance-search-clear"
                            aria-label="Clear event search"
                            onClick={handleClearEventSearch}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-700 p-0.5 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>

                      <div
                        role="group"
                        aria-label="Filter events by status"
                        className="inline-flex items-center gap-1 bg-stone-100 dark:bg-[#191C25] p-1 rounded-xl border border-transparent dark:border-[#2A2F3D] self-start"
                      >
                        {statusOptions.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            data-testid={`event-finance-status-${opt.value}`}
                            onClick={() => handleStatusFilterChange(opt.value)}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-mono uppercase font-bold transition-all cursor-pointer ${
                              eventStatusFilter === opt.value
                                ? 'bg-white dark:bg-[#2B3140] text-stone-900 dark:text-[#F3F1EC] shadow-2xs'
                                : 'text-stone-500 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC]'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex items-center gap-1.5">
                        <label
                          htmlFor="event-finance-sort"
                          className="text-[10px] font-mono uppercase font-bold text-stone-500"
                        >
                          Sort
                        </label>
                        <select
                          id="event-finance-sort"
                          data-testid="event-finance-sort"
                          value={eventSort}
                          onChange={(e) =>
                            handleSortChange(e.target.value as OrganizerEventFinanceSortOption)
                          }
                          className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-xs font-sans text-stone-800 dark:text-[#F3F1EC] focus:outline-none focus:border-stone-900 cursor-pointer"
                        >
                          <option value="newest">Newest first</option>
                          <option value="oldest">Oldest first</option>
                          <option value="highest_net_earnings">Highest net earnings</option>
                        </select>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <label
                          htmlFor="event-finance-page-size"
                          className="text-[10px] font-mono uppercase font-bold text-stone-500"
                        >
                          Show
                        </label>
                        <select
                          id="event-finance-page-size"
                          data-testid="event-finance-page-size"
                          value={String(eventPageSize)}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (parsed === 10 || parsed === 25 || parsed === 50) {
                              handlePageSizeChange(parsed);
                            }
                          }}
                          className="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-xs font-mono text-stone-800 dark:text-[#F3F1EC] focus:outline-none focus:border-stone-900 cursor-pointer"
                        >
                          <option value="10">10 / page</option>
                          <option value="25">25 / page</option>
                          <option value="50">50 / page</option>
                        </select>
                      </div>
                    </div>
                  </div>

                  {isLoadingEventBreakdown && !eventBreakdown ? (
                    <div className="text-center py-10 text-xs font-mono text-stone-500">
                      Loading event earnings...
                    </div>
                  ) : !eventBreakdown || eventBreakdown.events.length === 0 ? (
                    <div
                      data-testid="event-finance-empty-state"
                      className="text-center py-10 space-y-2.5"
                    >
                      <Calendar className="w-7 h-7 text-stone-300 mx-auto" />
                      <div className="font-mono text-xs font-bold text-stone-700 uppercase">
                        {hasActiveFilters ? 'No Matching Events' : 'No Event Earnings Yet'}
                      </div>
                      <p className="text-xs font-sans text-stone-500 max-w-sm mx-auto">
                        {hasActiveFilters
                          ? 'No events match your current search or status filter.'
                          : 'Once you publish events and sell paid tickets, your per-event revenue and settlement breakdown will appear here.'}
                      </p>
                      {hasActiveFilters && (
                        <button
                          type="button"
                          data-testid="event-finance-reset-filters"
                          onClick={handleResetEventFilters}
                          className="px-3 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-mono font-bold text-stone-700 cursor-pointer"
                        >
                          Reset filters
                        </button>
                      )}
                    </div>
                  ) : (
                    <div
                      className={`space-y-4 transition-opacity ${
                        isLoadingEventBreakdown ? 'opacity-60' : 'opacity-100'
                      }`}
                    >
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs font-sans">
                          <thead>
                            <tr className="border-b border-stone-200 text-stone-500 font-mono uppercase text-[10px]">
                              <th className="pb-3 pr-4 font-bold">Event</th>
                              <th className="pb-3 px-3 font-bold text-right">
                                Gross Sales (Buyer Paid)
                              </th>
                              <th className="pb-3 px-3 font-bold text-right">Organizer Refunds</th>
                              <th className="pb-3 px-3 font-bold text-right">
                                Net Organizer Earnings
                              </th>
                              <th className="pb-3 px-3 font-bold text-right">Pending</th>
                              <th className="pb-3 pl-3 font-bold text-right">Cleared</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-stone-100">
                            {eventBreakdown.events.map((ev) => (
                              <tr
                                key={ev.eventId}
                                data-testid={`event-finance-row-${ev.eventId}`}
                                className="hover:bg-stone-50/60 dark:hover:bg-[#1E222C] transition-colors"
                              >
                                <td className="py-3.5 pr-4">
                                  <div className="flex flex-col gap-0.5">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="font-bold text-stone-900">{ev.title}</span>
                                      <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold uppercase bg-stone-100 text-stone-600 border border-stone-200">
                                        {ev.status.replace(/_/g, ' ')}
                                      </span>
                                    </div>
                                    <div className="flex items-center gap-2 text-[11px] font-mono text-stone-500">
                                      <span>{formatDate(ev.startAt)}</span>
                                      <span>•</span>
                                      <span>
                                        {ev.paidOrderCount}{' '}
                                        {ev.paidOrderCount === 1 ? 'paid order' : 'paid orders'}
                                      </span>
                                      <button
                                        type="button"
                                        data-testid={`view-event-ledger-${ev.eventId}`}
                                        onClick={() => {
                                          setSelectedLedgerEventId(ev.eventId);
                                          setHistoryTab('ledger');
                                          void loadLedgerPage(1, ev.eventId);
                                        }}
                                        className="text-stone-700 hover:text-stone-950 underline cursor-pointer ml-1"
                                      >
                                        View ledger
                                      </button>
                                    </div>
                                  </div>
                                </td>
                                <td className="py-3.5 px-3 text-right font-mono text-stone-700 whitespace-nowrap">
                                  {formatCurrency(ev.grossSalesInCents, ev.currency)}
                                </td>
                                <td className="py-3.5 px-3 text-right font-mono whitespace-nowrap">
                                  <span
                                    className={
                                      ev.organizerRefundsInCents > 0
                                        ? 'text-rose-600 font-bold'
                                        : 'text-stone-400'
                                    }
                                  >
                                    {ev.organizerRefundsInCents > 0 ? '-' : ''}
                                    {formatCurrency(ev.organizerRefundsInCents, ev.currency)}
                                  </span>
                                </td>
                                <td className="py-3.5 px-3 text-right font-mono font-bold whitespace-nowrap">
                                  <span
                                    className={
                                      ev.netOrganizerEarningsInCents < 0
                                        ? 'text-rose-600'
                                        : 'text-emerald-700'
                                    }
                                  >
                                    {formatCurrency(ev.netOrganizerEarningsInCents, ev.currency)}
                                  </span>
                                  {ev.disputeLossesInCents > 0 && (
                                    <span className="block text-[10px] font-sans font-normal text-rose-600">
                                      Incl. -{formatCurrency(ev.disputeLossesInCents, ev.currency)}{' '}
                                      dispute loss
                                    </span>
                                  )}
                                </td>
                                <td className="py-3.5 px-3 text-right font-mono text-amber-800 whitespace-nowrap">
                                  {formatCurrency(ev.pendingInCents, ev.currency)}
                                </td>
                                <td className="py-3.5 pl-3 text-right font-mono font-bold text-stone-800 whitespace-nowrap">
                                  {formatCurrency(ev.clearedInCents, ev.currency)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                          {totalMatchingEvents > 1 && (
                            <tfoot>
                              <tr
                                data-testid="event-finance-totals-row"
                                className="border-t-2 border-stone-200 bg-stone-50/70 font-mono text-xs font-bold text-stone-900"
                              >
                                <td className="py-3 pr-4 uppercase text-[11px] tracking-wider">
                                  All Events Total
                                  {totalMatchingEvents > pageRowCount && (
                                    <span className="block text-[10px] font-sans font-normal normal-case text-stone-500">
                                      Across all {totalMatchingEvents} matching events
                                    </span>
                                  )}
                                </td>
                                <td className="py-3 px-3 text-right whitespace-nowrap">
                                  {formatCurrency(
                                    eventBreakdown.totals.grossSalesInCents,
                                    eventBreakdown.currency
                                  )}
                                </td>
                                <td className="py-3 px-3 text-right whitespace-nowrap text-rose-600">
                                  {eventBreakdown.totals.organizerRefundsInCents > 0 ? '-' : ''}
                                  {formatCurrency(
                                    eventBreakdown.totals.organizerRefundsInCents,
                                    eventBreakdown.currency
                                  )}
                                </td>
                                <td className="py-3 px-3 text-right whitespace-nowrap text-emerald-700">
                                  {formatCurrency(
                                    eventBreakdown.totals.netOrganizerEarningsInCents,
                                    eventBreakdown.currency
                                  )}
                                </td>
                                <td className="py-3 px-3 text-right whitespace-nowrap text-amber-800">
                                  {formatCurrency(
                                    eventBreakdown.totals.pendingInCents,
                                    eventBreakdown.currency
                                  )}
                                </td>
                                <td className="py-3 pl-3 text-right whitespace-nowrap text-stone-900">
                                  {formatCurrency(
                                    eventBreakdown.totals.clearedInCents,
                                    eventBreakdown.currency
                                  )}
                                </td>
                              </tr>
                            </tfoot>
                          )}
                        </table>
                      </div>

                      <div
                        data-testid="event-finance-pagination"
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-3 border-t border-stone-100 text-xs font-mono"
                      >
                        <span className="text-stone-500">
                          Showing {rangeStart}–{rangeEnd} of {totalMatchingEvents}{' '}
                          {totalMatchingEvents === 1 ? 'event' : 'events'} • Page {currentPage} of{' '}
                          {totalEventPages}
                        </span>
                        {totalEventPages > 1 && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              data-testid="event-finance-prev-page"
                              disabled={currentPage <= 1 || isLoadingEventBreakdown}
                              onClick={() => handlePageChange(currentPage - 1)}
                              className="px-3 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-stone-700 disabled:opacity-40 cursor-pointer"
                            >
                              Previous
                            </button>
                            <button
                              type="button"
                              data-testid="event-finance-next-page"
                              disabled={currentPage >= totalEventPages || isLoadingEventBreakdown}
                              onClick={() => handlePageChange(currentPage + 1)}
                              className="px-3 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-stone-700 disabled:opacity-40 cursor-pointer"
                            >
                              Next
                            </button>
                          </div>
                        )}
                      </div>

                      {eventBreakdown.reconciliation.unattributedPendingInCents !== 0 && (
                        <div
                          data-testid="unattributed-pending-notice"
                          className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] font-sans text-amber-900 flex items-center justify-between gap-2"
                        >
                          <span>
                            Unattributed account-level pending adjustments (
                            {eventBreakdown.reconciliation.unattributedEntryCount}{' '}
                            {eventBreakdown.reconciliation.unattributedEntryCount === 1
                              ? 'entry'
                              : 'entries'}
                            )
                          </span>
                          <span className="font-mono font-bold">
                            {formatCurrency(
                              eventBreakdown.reconciliation.unattributedPendingInCents,
                              eventBreakdown.currency
                            )}
                          </span>
                        </div>
                      )}

                      <p className="text-[11px] font-sans text-stone-500 leading-relaxed pt-1 border-t border-stone-100">
                        Withdrawals, transfers, and bank payouts are processed from your combined
                        account-level Available Balance across all events. Event-level Cleared
                        reflects settled earnings for each event and is not a separate withdrawable
                        balance.
                      </p>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="bg-white rounded-2xl border border-stone-200/90 p-6 sm:p-8 space-y-6 shadow-xs">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-100">
                <div>
                  <h2 className="font-display font-black text-lg text-stone-900 uppercase tracking-tight">
                    Financial Activity & History
                  </h2>
                  <p className="text-xs text-stone-600 font-sans mt-0.5">
                    Track platform transfers, bank payouts, and comprehensive ledger transactions.
                  </p>
                </div>

                <div className="flex items-center gap-1 bg-stone-100 dark:bg-[#191C25] p-1 rounded-xl border border-transparent dark:border-[#2A2F3D]">
                  <button
                    onClick={() => setHistoryTab('transfers')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-mono uppercase font-bold transition-all ${
                      historyTab === 'transfers'
                        ? 'bg-white dark:bg-[#2B3140] text-stone-900 dark:text-[#F3F1EC] border border-transparent dark:border-[#3A4154] shadow-2xs'
                        : 'text-stone-500 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC] dark:hover:bg-[#222634]'
                    }`}
                  >
                    Transfers ({transfers.length})
                  </button>
                  <button
                    onClick={() => setHistoryTab('payouts')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-mono uppercase font-bold transition-all ${
                      historyTab === 'payouts'
                        ? 'bg-white dark:bg-[#2B3140] text-stone-900 dark:text-[#F3F1EC] border border-transparent dark:border-[#3A4154] shadow-2xs'
                        : 'text-stone-500 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC] dark:hover:bg-[#222634]'
                    }`}
                  >
                    Bank Payouts ({payouts.length})
                  </button>
                  <button
                    onClick={() => setHistoryTab('ledger')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-mono uppercase font-bold transition-all ${
                      historyTab === 'ledger'
                        ? 'bg-white dark:bg-[#2B3140] text-stone-900 dark:text-[#F3F1EC] border border-transparent dark:border-[#3A4154] shadow-2xs'
                        : 'text-stone-500 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC] dark:hover:bg-[#222634]'
                    }`}
                  >
                    Ledger Activity
                  </button>
                </div>
              </div>

              {historyTab === 'transfers' && (
                <div className="space-y-4">
                  {transfers.length === 0 ? (
                    <div className="text-center py-12 space-y-2">
                      <Send className="w-8 h-8 text-stone-300 mx-auto" />
                      <div className="font-mono text-xs font-bold text-stone-700 uppercase">
                        No Transfers Yet
                      </div>
                      <p className="text-xs font-sans text-stone-500 max-w-sm mx-auto">
                        When you request a withdrawal or an admin initiates a transfer to your Stripe Express account, it will appear here.
                      </p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs font-sans">
                        <thead>
                          <tr className="border-b border-stone-200 text-stone-500 font-mono uppercase text-[10px]">
                            <th className="pb-3 font-bold">Transfer Ref</th>
                            <th className="pb-3 font-bold">Amount</th>
                            <th className="pb-3 font-bold">Status</th>
                            <th className="pb-3 font-bold">Type</th>
                            <th className="pb-3 font-bold">Date</th>
                            <th className="pb-3 font-bold">Stripe ID</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-stone-100 font-mono">
                          {transfers.map((t) => (
                            <tr key={t.id} className="hover:bg-stone-50/60 dark:hover:bg-[#1E222C] transition-colors">
                              <td className="py-3.5 font-bold text-stone-900">
                                {t.transferNumber}
                              </td>
                              <td className="py-3.5 font-bold text-emerald-700">
                                {formatCurrency(t.amountInCents, t.currency)}
                              </td>
                              <td className="py-3.5">
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                                    t.status === 'SUCCEEDED'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : t.status === 'PENDING'
                                      ? 'bg-amber-100 text-amber-800'
                                      : 'bg-rose-100 text-rose-800'
                                  }`}
                                >
                                  {t.status}
                                </span>
                                {(() => {
                                  const displayFailureMessage = formatOrganizerTransferFailure(t);
                                  return displayFailureMessage ? (
                                    <span className="block text-[10px] text-rose-600 font-sans mt-0.5">
                                      {displayFailureMessage}
                                    </span>
                                  ) : null;
                                })()}
                              </td>
                              <td className="py-3.5 text-stone-600 text-[11px]">
                                {t.sourceType === 'ADMIN_INITIATED' ? 'Admin Transfer' : 'Organizer Withdrawal'}
                              </td>
                              <td className="py-3.5 text-stone-600 font-sans">
                                {formatDate(t.createdAt)}
                              </td>
                              <td className="py-3.5 text-stone-500 text-[11px]">
                                {t.stripeTransferId ? (
                                  <span className="truncate max-w-[120px] inline-block" title={t.stripeTransferId}>
                                    {t.stripeTransferId}
                                  </span>
                                ) : (
                                  '—'
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {historyTab === 'payouts' && (
                <div className="space-y-4">
                  {payouts.length === 0 ? (
                    <div className="text-center py-12 space-y-2">
                      <Landmark className="w-8 h-8 text-stone-300 mx-auto" />
                      <div className="font-mono text-xs font-bold text-stone-700 uppercase">
                        No Bank Payouts Recorded
                      </div>
                      <p className="text-xs font-sans text-stone-500 max-w-sm mx-auto">
                        Automatic or scheduled payouts from your Stripe Express account to your external bank account will be listed here.
                      </p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs font-sans">
                        <thead>
                          <tr className="border-b border-stone-200 text-stone-500 font-mono uppercase text-[10px]">
                            <th className="pb-3 font-bold">Amount</th>
                            <th className="pb-3 font-bold">Status</th>
                            <th className="pb-3 font-bold">Arrival Date</th>
                            <th className="pb-3 font-bold">Initiated</th>
                            <th className="pb-3 font-bold">Destination</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-stone-100 font-mono">
                          {payouts.map((p) => (
                            <tr key={p.id} className="hover:bg-stone-50/60 dark:hover:bg-[#1E222C] transition-colors">
                              <td className="py-3.5 font-bold text-stone-900">
                                {formatCurrency(p.amount, p.currency)}
                              </td>
                              <td className="py-3.5">
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                                    p.status === 'paid'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : p.status === 'in_transit' || p.status === 'pending'
                                      ? 'bg-blue-100 text-blue-800'
                                      : 'bg-rose-100 text-rose-800'
                                  }`}
                                >
                                  {p.status.replace('_', ' ')}
                                </span>
                                {p.failureMessage && (
                                  <span className="block text-[10px] text-rose-600 font-sans mt-0.5">
                                    {p.failureMessage}
                                  </span>
                                )}
                              </td>
                              <td className="py-3.5 text-stone-600 font-sans">
                                {formatDate(p.arrivalDate)}
                              </td>
                              <td className="py-3.5 text-stone-500 font-sans">
                                {formatDate(p.created)}
                              </td>
                              <td className="py-3.5 text-stone-600">
                                {p.destination || 'Bank Account'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {historyTab === 'ledger' && (
                <div className="space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <label
                        htmlFor="ledger-event-filter"
                        className="text-[11px] font-mono uppercase font-bold text-stone-500 whitespace-nowrap"
                      >
                        Filter by Event
                      </label>
                      <select
                        id="ledger-event-filter"
                        data-testid="ledger-event-filter"
                        value={selectedLedgerEventId}
                        onChange={(e) => {
                          const nextEventId = e.target.value;
                          setSelectedLedgerEventId(nextEventId);
                          void loadLedgerPage(1, nextEventId);
                        }}
                        className="px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-xs font-sans text-stone-800 dark:text-[#F3F1EC] focus:outline-none focus:border-stone-900"
                      >
                        <option value="">All Events</option>
                        {(eventBreakdown?.events || []).map((ev) => (
                          <option key={ev.eventId} value={ev.eventId}>
                            {ev.title}
                          </option>
                        ))}
                      </select>
                      {selectedLedgerEventId && (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedLedgerEventId('');
                            void loadLedgerPage(1, '');
                          }}
                          className="text-[11px] font-mono text-stone-500 hover:text-stone-900 underline cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <span className="text-[11px] font-mono text-stone-500">
                      {ledgerTotal} {ledgerTotal === 1 ? 'entry' : 'entries'}
                    </span>
                  </div>

                  {isLoadingLedger ? (
                    <div className="text-center py-10 text-xs font-mono text-stone-500">
                      Loading ledger entries...
                    </div>
                  ) : ledgerEntries.length === 0 ? (
                    <div className="text-center py-12 space-y-2">
                      <Receipt className="w-8 h-8 text-stone-300 mx-auto" />
                      <div className="font-mono text-xs font-bold text-stone-700 uppercase">
                        No Ledger Entries Yet
                      </div>
                      <p className="text-xs font-sans text-stone-500 max-w-sm mx-auto">
                        {selectedLedgerEventId
                          ? 'No financial ledger entries have been recorded for this event yet.'
                          : 'Every ticket sale, fee allocation, clearance, and refund is immutably recorded in the double-entry financial ledger.'}
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs font-sans">
                          <thead>
                            <tr className="border-b border-stone-200 text-stone-500 font-mono uppercase text-[10px]">
                              <th className="pb-3 font-bold">Date</th>
                              <th className="pb-3 font-bold">Event</th>
                              <th className="pb-3 font-bold">Type</th>
                              <th className="pb-3 font-bold">Description</th>
                              <th className="pb-3 font-bold">Amount</th>
                              <th className="pb-3 font-bold">Balance</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-stone-100 font-mono">
                            {ledgerEntries.map((e) => (
                              <tr
                                key={e.id}
                                data-testid={`ledger-row-${e.id}`}
                                className="hover:bg-stone-50/60 dark:hover:bg-[#1E222C] transition-colors"
                              >
                                <td className="py-3.5 text-stone-500 text-[11px] whitespace-nowrap">
                                  {formatDate(e.createdAt)}
                                </td>
                                <td className="py-3.5 pr-3 text-stone-700 font-sans max-w-[160px] truncate">
                                  {e.event?.title || 'Account-level'}
                                </td>
                                <td className="py-3.5">
                                  <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-stone-100 text-stone-800">
                                    {e.entryType.replace(/_/g, ' ')}
                                  </span>
                                </td>
                                <td className="py-3.5 text-stone-700 font-sans max-w-sm">
                                  {e.description}
                                </td>
                                <td
                                  className={`py-3.5 font-bold whitespace-nowrap ${
                                    e.amountInCents > 0
                                      ? 'text-emerald-700'
                                      : e.amountInCents < 0
                                      ? 'text-rose-600'
                                      : 'text-stone-500'
                                  }`}
                                >
                                  {e.amountInCents > 0 ? '+' : ''}
                                  {formatCurrency(e.amountInCents, e.currency)}
                                </td>
                                <td className="py-3.5 text-[11px] text-stone-500">
                                  {e.balanceType}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {ledgerTotalPages > 1 && (
                        <div className="flex items-center justify-between pt-3 border-t border-stone-100 text-xs font-mono">
                          <span className="text-stone-500">
                            Page {ledgerPage} of {ledgerTotalPages}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              data-testid="ledger-prev-page"
                              disabled={ledgerPage <= 1 || isLoadingLedger}
                              onClick={() => void loadLedgerPage(ledgerPage - 1, selectedLedgerEventId)}
                              className="px-3 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-stone-700 disabled:opacity-40 cursor-pointer"
                            >
                              Previous
                            </button>
                            <button
                              type="button"
                              data-testid="ledger-next-page"
                              disabled={ledgerPage >= ledgerTotalPages || isLoadingLedger}
                              onClick={() => void loadLedgerPage(ledgerPage + 1, selectedLedgerEventId)}
                              className="px-3 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-stone-700 disabled:opacity-40 cursor-pointer"
                            >
                              Next
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-stone-200/90 p-6 sm:p-8 space-y-6 shadow-xs">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-100">
                <div>
                  <h2 className="font-display font-black text-lg text-stone-900 uppercase tracking-tight">
                    Bank Accounts & Payment Methods
                  </h2>
                  <p className="text-xs text-stone-600 font-sans mt-0.5">
                    External bank accounts configured on your Stripe Express account.
                  </p>
                </div>

                <div>
                  <button
                    onClick={accountStatus?.connected ? handleOpenStripeDashboard : () => handleStartOrContinueOnboarding()}
                    disabled={actionLoading !== null}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-mono uppercase tracking-wider font-bold transition-all shadow-2xs hover:shadow-xs disabled:opacity-50"
                  >
                    <Landmark className="w-4 h-4" />
                    <span>{accountStatus?.connected ? 'Manage bank in Stripe' : 'Add payment method'}</span>
                  </button>
                </div>
              </div>

              {accountStatus?.externalAccounts && accountStatus.externalAccounts.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {accountStatus.externalAccounts.map((ext) => (
                    <div
                      key={ext.id}
                      className="p-5 rounded-xl border border-stone-200 bg-[#FAF8F5] space-y-3 text-xs font-mono shadow-2xs"
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <Landmark className="w-4 h-4 text-stone-600" />
                          <span className="font-bold text-stone-900">{ext.bankName}</span>
                        </div>
                        {ext.isDefault && (
                          <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300 text-[10px] uppercase font-bold">
                            Default
                          </span>
                        )}
                      </div>

                      <div className="space-y-1 text-stone-600">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] text-stone-500">Account Number:</span>
                          <span className="font-bold text-stone-900">•••• •••• •••• {ext.last4}</span>
                        </div>
                        {ext.routingNumber && (
                          <div className="flex items-center justify-between">
                            <span className="text-[11px] text-stone-500">Routing Number:</span>
                            <span className="text-stone-700">{ext.routingNumber}</span>
                          </div>
                        )}
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] text-stone-500">Account Holder:</span>
                          <span className="text-stone-800 truncate max-w-[180px]">{ext.accountHolderName}</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="p-6 rounded-xl border border-dashed border-stone-300 text-center space-y-2">
                  <Landmark className="w-6 h-6 text-stone-400 mx-auto" />
                  <div className="font-mono text-xs font-bold text-stone-700 uppercase">
                    No External Bank Account Linked
                  </div>
                  <p className="text-xs font-sans text-stone-500 max-w-md mx-auto">
                    Click the button above to link your payout bank account through Stripe&apos;s hosted onboarding.
                  </p>
                </div>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-stone-200/90 p-6 sm:p-8 space-y-5 shadow-xs">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-100">
                <div>
                  <h2 className="font-display font-black text-lg text-stone-900 uppercase tracking-tight">
                    Disputes & Claims
                  </h2>
                  <p className="text-xs text-stone-600 font-sans mt-0.5">
                    Monitor attendee chargebacks and formal dispute resolution.
                  </p>
                </div>

                {accountStatus?.connected && (
                  <button
                    onClick={handleOpenStripeDashboard}
                    className="inline-flex items-center gap-1.5 text-xs font-mono font-bold text-stone-700 hover:text-stone-900 underline"
                  >
                    <span>View in Stripe</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {disputes.length === 0 ? (
                <div className="p-6 rounded-xl bg-stone-50 border border-stone-200 text-center space-y-1">
                  <CheckCircle2 className="w-6 h-6 text-emerald-600 mx-auto" />
                  <div className="font-mono text-xs font-bold text-stone-800 uppercase">
                    Zero Active Disputes
                  </div>
                  <p className="text-xs font-sans text-stone-500">
                    Your account has an excellent standing with zero chargebacks or contested transactions.
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs font-sans">
                    <thead>
                      <tr className="border-b border-stone-200 text-stone-500 font-mono uppercase text-[10px]">
                        <th className="pb-3 font-bold">Dispute ID</th>
                        <th className="pb-3 font-bold">Amount</th>
                        <th className="pb-3 font-bold">Status</th>
                        <th className="pb-3 font-bold">Reason</th>
                        <th className="pb-3 font-bold">Opened</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100 font-mono">
                      {disputes.map((d) => (
                        <tr key={d.id} className="hover:bg-stone-50/60 dark:hover:bg-[#1E222C] transition-colors">
                          <td className="py-3.5 font-bold text-stone-900">{d.id}</td>
                          <td className="py-3.5 font-bold text-rose-600">
                            {formatCurrency(d.amount, d.currency)}
                          </td>
                          <td className="py-3.5">
                            <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-100 text-amber-800">
                              {d.status}
                            </span>
                          </td>
                          <td className="py-3.5 text-stone-700 font-sans">{d.reason}</td>
                          <td className="py-3.5 text-stone-500 font-sans">{formatDate(d.created)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="bg-white rounded-2xl border border-stone-200/90 p-6 sm:p-8 space-y-6 shadow-xs animate-fadeIn">
            <div className="flex items-center justify-between pb-4 border-b border-stone-100">
              <div>
                <h2 className="font-display font-black text-lg text-stone-900 uppercase tracking-tight">
                  Legal Organization Details
                </h2>
                <p className="text-xs text-stone-600 font-sans mt-0.5">
                  Business name and corporate identity used for invoicing and compliance.
                </p>
              </div>

              {!isEditingOrg && (
                <button
                  onClick={() => setIsEditingOrg(true)}
                  className="px-4 py-2 rounded-xl border border-stone-200 dark:border-[#2E3446] bg-stone-50 hover:bg-stone-100 dark:bg-[#1F232D] dark:hover:bg-[#2A3040] text-xs font-mono uppercase font-bold text-stone-800 dark:text-[#F3F1EC] transition-colors"
                >
                  Edit Details
                </button>
              )}
            </div>

            {isEditingOrg ? (
              <form onSubmit={handleSaveOrgDetails} className="space-y-4 max-w-xl">
                <div>
                  <label className="block text-xs font-mono uppercase text-stone-600 dark:text-[#CBC6BC] mb-1 font-bold">
                    Organization Type
                  </label>
                  <select
                    value={orgForm.orgType}
                    onChange={(e) => setOrgForm({ ...orgForm, orgType: e.target.value as any })}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 dark:border-[#3A4154] text-xs font-sans focus:outline-hidden focus:border-stone-900 dark:focus:border-[#7C8499] bg-white dark:bg-[#12141A] dark:text-[#F3F1EC]"
                  >
                    <option value="Company">Company / LLC</option>
                    <option value="Individual">Sole Proprietorship / Individual</option>
                    <option value="NonProfit">Non-Profit</option>
                    <option value="Other">Other</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-mono uppercase text-stone-600 dark:text-[#CBC6BC] mb-1 font-bold">
                    Registered Business Name
                  </label>
                  <input
                    type="text"
                    required
                    value={orgForm.registeredName}
                    onChange={(e) => setOrgForm({ ...orgForm, registeredName: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs font-sans focus:outline-hidden focus:border-stone-900 dark:focus:border-[#7C8499]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-mono uppercase text-stone-600 dark:text-[#CBC6BC] mb-1 font-bold">
                    Business Registration / Tax ID
                  </label>
                  <input
                    type="text"
                    value={orgForm.registrationNumber || ''}
                    onChange={(e) => setOrgForm({ ...orgForm, registrationNumber: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs font-sans focus:outline-hidden focus:border-stone-900 dark:focus:border-[#7C8499]"
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-mono uppercase text-stone-600 dark:text-[#CBC6BC] mb-1 font-bold">
                      Contact Person
                    </label>
                    <input
                      type="text"
                      required
                      value={orgForm.contactPersonName}
                      onChange={(e) => setOrgForm({ ...orgForm, contactPersonName: e.target.value })}
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs font-sans focus:outline-hidden focus:border-stone-900 dark:focus:border-[#7C8499]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-mono uppercase text-stone-600 dark:text-[#CBC6BC] mb-1 font-bold">
                      Contact Email
                    </label>
                    <input
                      type="email"
                      required
                      value={orgForm.contactEmail}
                      onChange={(e) => setOrgForm({ ...orgForm, contactEmail: e.target.value })}
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs font-sans focus:outline-hidden focus:border-stone-900 dark:focus:border-[#7C8499]"
                    />
                  </div>
                </div>

                <div className="flex items-center gap-3 pt-3">
                  <button
                    type="submit"
                    disabled={isSavingOrg}
                    className="px-5 py-2.5 rounded-xl bg-stone-900 hover:bg-black dark:bg-[#F3F1EC] dark:hover:bg-[#E2DDD2] text-white dark:text-[#121318] text-xs font-mono uppercase font-bold transition-all disabled:opacity-50"
                  >
                    {isSavingOrg ? 'Saving...' : 'Save Organization'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsEditingOrg(false)}
                    className="px-4 py-2.5 rounded-xl border border-stone-200 dark:border-[#2E3446] text-stone-600 hover:text-stone-900 hover:bg-stone-50 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] dark:hover:bg-[#242834] text-xs font-mono uppercase font-bold transition-colors"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 text-xs font-mono">
                <div className="p-4 rounded-xl bg-[#FAF8F5] border border-stone-200 space-y-1">
                  <span className="text-[10px] uppercase text-stone-500 block">Registered Name</span>
                  <span className="font-bold text-stone-900 text-sm">
                    {payoutDetails?.registeredName || 'Not Set'}
                  </span>
                </div>

                <div className="p-4 rounded-xl bg-[#FAF8F5] border border-stone-200 space-y-1">
                  <span className="text-[10px] uppercase text-stone-500 block">Organization Type</span>
                  <span className="font-bold text-stone-900 text-sm">
                    {payoutDetails?.orgType || 'Company'}
                  </span>
                </div>

                <div className="p-4 rounded-xl bg-[#FAF8F5] border border-stone-200 space-y-1">
                  <span className="text-[10px] uppercase text-stone-500 block">Contact Person</span>
                  <span className="font-bold text-stone-900 text-sm">
                    {payoutDetails?.contactPersonName || 'Not Set'}
                  </span>
                </div>

                <div className="p-4 rounded-xl bg-[#FAF8F5] border border-stone-200 space-y-1">
                  <span className="text-[10px] uppercase text-stone-500 block">Contact Email</span>
                  <span className="font-bold text-stone-900 text-sm">
                    {payoutDetails?.contactEmail || 'Not Set'}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {isWithdrawModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-fadeIn">
          <div className="bg-white rounded-3xl border border-stone-200 max-w-md w-full p-6 sm:p-8 space-y-6 shadow-2xl relative">
            <button
              onClick={() => setIsWithdrawModalOpen(false)}
              className="absolute top-5 right-5 text-stone-400 hover:text-stone-700 p-1 rounded-full"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="space-y-1">
              <div className="flex items-center gap-2 text-stone-900 font-display font-black text-xl uppercase tracking-tight">
                <Send className="w-5 h-5 text-emerald-600" />
                <span>Request Withdrawal</span>
              </div>
              <p className="text-xs text-stone-600 font-sans">
                Transfer eligible earnings from your Outside.vip balance to your connected Stripe Express account.
              </p>
            </div>

            {withdrawError && (
              <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{withdrawError}</span>
              </div>
            )}

            <form onSubmit={handleWithdrawalSubmit} className="space-y-5">
              <div className="p-4 rounded-2xl bg-[#FAF8F5] border border-stone-200 flex items-center justify-between">
                <div>
                  <span className="text-[10px] font-mono uppercase text-stone-500 block font-bold">
                    Eligible Balance
                  </span>
                  <span className="font-display font-black text-2xl text-stone-900">
                    {formatCurrency(netAvailableCents)}
                  </span>
                </div>
                <span className="px-2.5 py-1 rounded text-[10px] font-mono font-bold bg-emerald-100 text-emerald-800 uppercase">
                  Available Now
                </span>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-mono uppercase text-stone-700 font-bold">
                  Withdrawal Amount (USD)
                </label>
                <NumericInput
                  value={withdrawAmountDollars}
                  onChange={(_val, raw) => {
                    setWithdrawAmountDollars(raw);
                    setWithdrawIdempotencyKey(generateWithdrawalIdempotencyKey());
                  }}
                  allowDecimals={true}
                  decimalPlaces={2}
                  min={1.00}
                  step={5}
                  prefix="$"
                  placeholder="0.00"
                  required
                  className="w-full pl-8 pr-4 py-3 rounded-xl border border-stone-300 font-mono text-base font-bold text-stone-900 focus:outline-hidden focus:border-stone-900 focus:ring-1 focus:ring-stone-900"
                />

                  <div className="flex items-center gap-2 pt-1">
                  {[25, 50, 100].map((amt) => {
                    const cents = amt * 100;
                    if (cents > netAvailableCents) return null;
                    return (
                      <button
                        key={amt}
                        type="button"
                        onClick={() => {
                          setWithdrawAmountDollars(amt.toFixed(2));
                          setWithdrawIdempotencyKey(generateWithdrawalIdempotencyKey());
                        }}
                        className="px-2.5 py-1 rounded-lg border border-stone-200 dark:border-[#2E3446] bg-white dark:bg-[#1F232D] text-xs font-mono font-bold text-stone-700 hover:bg-stone-100 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] dark:hover:bg-[#2A3040] transition-colors"
                      >
                        ${amt}
                      </button>
                    );
                  })}
                  {netAvailableCents >= 100 && (
                    <button
                      type="button"
                      onClick={() => {
                        setWithdrawAmountDollars((netAvailableCents / 100).toFixed(2));
                        setWithdrawIdempotencyKey(generateWithdrawalIdempotencyKey());
                      }}
                      className="px-2.5 py-1 rounded-lg border border-emerald-300 bg-emerald-50 text-xs font-mono font-bold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25 transition-colors"
                    >
                      Full Balance
                    </button>
                  )}
                </div>
              </div>

              <div className="space-y-1.5 p-3.5 rounded-xl border border-stone-200 bg-stone-50/70 text-xs font-mono">
                <span className="text-[10px] uppercase text-stone-500 font-bold block">
                  Destination Account
                </span>
                <div className="flex items-center gap-2 text-stone-800">
                  <Landmark className="w-4 h-4 text-stone-600 shrink-0" />
                  <span className="font-bold">
                    {accountStatus?.externalAccounts?.[0]
                      ? `${accountStatus.externalAccounts[0].bankName} (•••• ${accountStatus.externalAccounts[0].last4})`
                      : 'Connected Stripe Express Account'}
                  </span>
                </div>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-mono uppercase text-stone-500 font-bold">
                  Reference Note (Optional)
                </label>
                <input
                  type="text"
                  maxLength={100}
                  placeholder="e.g. Venue deposit payout"
                  value={withdrawNotes}
                  onChange={(e) => {
                    setWithdrawNotes(e.target.value);
                    setWithdrawIdempotencyKey(generateWithdrawalIdempotencyKey());
                  }}
                  className="w-full px-3 py-2 rounded-xl border border-stone-300 dark:border-[#3A4154] bg-white dark:bg-[#12141A] text-stone-900 dark:text-[#F3F1EC] text-xs font-sans focus:outline-hidden focus:border-stone-900 dark:focus:border-[#7C8499]"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setIsWithdrawModalOpen(false)}
                  className="px-4 py-2.5 rounded-xl border border-stone-200 dark:border-[#2E3446] text-stone-600 hover:text-stone-900 hover:bg-stone-50 dark:text-[#CBC6BC] dark:hover:text-[#F3F1EC] dark:hover:bg-[#242834] text-xs font-mono uppercase font-bold transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingWithdrawal}
                  className="inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-mono uppercase tracking-wider font-bold transition-all disabled:opacity-50 shadow-sm"
                >
                  {isSubmittingWithdrawal ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Transferring...</span>
                    </>
                  ) : (
                    <>
                      <span>Confirm Withdrawal</span>
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
export default FinanceOrganizationPage;
