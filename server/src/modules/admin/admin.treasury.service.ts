import { LedgerBalanceType, LedgerEntryType, TransferStatus } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { env } from '../../config/env.js';
import { getRedisClient } from '../../lib/redis.js';
import { stripe } from '../../lib/stripe.js';
import {
  classifyStripeError,
  logStripeDiagnostic,
  redactSensitiveData,
} from '../finance/stripeError.js';

export const STRIPE_PLATFORM_BALANCE_CACHE_KEY = 'admin:finance:stripe-platform-balance:usd:v2';
export const STRIPE_PLATFORM_BALANCE_CACHE_TTL_MS = 60_000;
export const DEFAULT_MAX_PAYOUT_PAGES = 20;
export const DEFAULT_PAYOUT_PAGE_LIMIT = 100;
export const RECENT_PAYOUTS_LIMIT = 20;

export type AdminStripePlatformPayoutCategory =
  | 'external_withdrawal'
  | 'internal_stripe_transfer'
  | 'other';

export interface AdminStripePlatformPayoutItem {
  id: string;
  amountInCents: number;
  currency: 'USD';
  status: string;
  payoutType: string | null;
  category: AdminStripePlatformPayoutCategory;
  description: string | null;
  createdAt: string;
  arrivalDate: string | null;
  method: string | null;
  failureCode: string | null;
  failureMessage: string | null;
}

export interface AdminStripePlatformStripeSnapshot {
  lastUpdatedAt: string;
  stripeBalance: {
    availableInCents: number;
    pendingInCents: number;
  };
  bankPayouts: {
    totalPaidOutInCents: number;
    paidOutCount: number;
    internalTransfersInCents: number;
    internalTransferCount: number;
    pendingInCents: number;
    pendingCount: number;
    failedInCents: number;
    failedCount: number;
    canceledInCents: number;
    canceledCount: number;
    scannedPayoutCount: number;
    isPartialHistory: boolean;
    recentPayouts: AdminStripePlatformPayoutItem[];
  };
}

export interface AdminStripePlatformOrganizerFunds {
  isSnapshot: true;
  organizerCount: number;
  pendingTransferInCents: number;
  availableForTransferInCents: number;
  inFlightTransfersInCents: number;
  inFlightTransferCount: number;
  reconciliationRequiredTransferCount: number;
  totalOwedInPlatformInCents: number;
  alreadyTransferredInCents: number;
  transferredNetByTransfersInCents: number;
  transferLedgerVarianceInCents: number;
  succeededTransferCount: number;
  reversedTransferCount: number;
  failedTransferCount: number;
  failedTransferAmountInCents: number;
  recoverableLiabilityInCents: number;
}

export interface AdminStripePlatformOutsideVipSummary {
  isAllTimeUsdLedger: true;
  platformFeeInCents: number;
  serviceFeeInCents: number;
  grossOutsideVipFeeRevenueInCents: number;
  refundFeeReversalsInCents: number;
  outsideVipNetFeeRevenueInCents: number;
}

export interface AdminStripePlatformBalanceData {
  currency: 'USD';
  lastUpdatedAt: string;
  cached: boolean;
  cacheTtlSeconds: number;
  stripeStatus: {
    available: boolean;
    errorCode: string | null;
    errorMessage: string | null;
  };
  stripeBalance: AdminStripePlatformStripeSnapshot['stripeBalance'] | null;
  bankPayouts: AdminStripePlatformStripeSnapshot['bankPayouts'] | null;
  organizerFunds: AdminStripePlatformOrganizerFunds;
  outsideVip: AdminStripePlatformOutsideVipSummary;
}

export interface GetAdminStripePlatformBalanceOptions {
  refresh?: boolean;
  /** Internal safety-limit overrides for deterministic pagination tests only */
  maxPayoutPages?: number;
  payoutPageLimit?: number;
}

function isUsdCurrency(currency: string | null | undefined): boolean {
  return String(currency || '').trim().toLowerCase() === 'usd';
}

function extractStripeObjectId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (value && typeof value === 'object' && 'id' in value && typeof (value as { id?: unknown }).id === 'string') {
    const trimmed = ((value as { id: string }).id || '').trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function isFinancialAccountId(id: string | null): boolean {
  return Boolean(id && id.startsWith('fa_'));
}

/**
 * Classifies a platform Stripe Payout object without assuming every `status === 'paid'`
 * payout is an external bank withdrawal:
 * - Internal Stripe Financial Account transfers (`type === 'payout_method'` with an `fa_...`
 *   payout_method or destination, or any `fa_...` destination) keep funds inside Stripe.
 * - Genuine external withdrawals target an external `bank_account` or `card`.
 * - Any other/unrecognized payout destination is kept out of external bank withdrawal totals.
 */
function classifyPlatformPayout(payout: {
  type?: string | null;
  destination?: unknown;
  payout_method?: unknown;
}): {
  payoutType: string | null;
  category: AdminStripePlatformPayoutCategory;
} {
  const payoutType =
    typeof payout.type === 'string' && payout.type.trim().length > 0
      ? payout.type.trim().toLowerCase()
      : null;
  const destinationId = extractStripeObjectId(payout.destination);
  const payoutMethodId = extractStripeObjectId(payout.payout_method);

  if (
    (payoutType === 'payout_method' &&
      (isFinancialAccountId(payoutMethodId) || isFinancialAccountId(destinationId))) ||
    isFinancialAccountId(payoutMethodId) ||
    isFinancialAccountId(destinationId)
  ) {
    return {
      payoutType,
      category: 'internal_stripe_transfer',
    };
  }

  if (payoutType === 'bank_account' || payoutType === 'card') {
    return {
      payoutType,
      category: 'external_withdrawal',
    };
  }

  if (
    payoutType === null &&
    destinationId !== null &&
    (destinationId.startsWith('ba_') || destinationId.startsWith('card_'))
  ) {
    return {
      payoutType: destinationId.startsWith('card_') ? 'card' : 'bank_account',
      category: 'external_withdrawal',
    };
  }

  return {
    payoutType,
    category: 'other',
  };
}

function sanitizePlatformStripeError(error: unknown): { code: string; message: string } {
  const classified = classifyStripeError(error);
  if (classified.category === 'configuration_unavailable') {
    return {
      code: classified.code,
      message: 'Stripe platform API credentials are not configured or unavailable.',
    };
  }
  if (classified.category === 'service_unavailable') {
    return {
      code: classified.code,
      message:
        'Stripe is temporarily unreachable. Internal organizer funds and ledger revenue remain unaffected.',
    };
  }
  if (classified.category === 'invalid_or_inaccessible') {
    return {
      code: 'STRIPE_PLATFORM_ACCESS_ERROR',
      message: 'Stripe platform balance could not be accessed with the configured credentials.',
    };
  }
  return {
    code: 'STRIPE_PLATFORM_FETCH_FAILED',
    message:
      'Unable to retrieve live Stripe platform balance and payouts right now. Internal ledger figures remain unaffected.',
  };
}

function parseCachedStripeSnapshot(raw: string | null): AdminStripePlatformStripeSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AdminStripePlatformStripeSnapshot>;
    if (
      !parsed ||
      typeof parsed.lastUpdatedAt !== 'string' ||
      !parsed.stripeBalance ||
      typeof parsed.stripeBalance.availableInCents !== 'number' ||
      typeof parsed.stripeBalance.pendingInCents !== 'number' ||
      !parsed.bankPayouts ||
      typeof parsed.bankPayouts.totalPaidOutInCents !== 'number' ||
      typeof parsed.bankPayouts.internalTransfersInCents !== 'number' ||
      typeof parsed.bankPayouts.internalTransferCount !== 'number' ||
      !Array.isArray(parsed.bankPayouts.recentPayouts)
    ) {
      return null;
    }
    return parsed as AdminStripePlatformStripeSnapshot;
  } catch {
    return null;
  }
}

async function fetchLiveStripePlatformSnapshot(options: {
  maxPayoutPages: number;
  payoutPageLimit: number;
}): Promise<AdminStripePlatformStripeSnapshot> {
  const balance = await stripe.balance.retrieve();

  const availableInCents = (balance.available || [])
    .filter((entry) => isUsdCurrency(entry.currency))
    .reduce((sum, entry) => sum + (Number.isFinite(entry.amount) ? entry.amount : 0), 0);

  const pendingInCents = (balance.pending || [])
    .filter((entry) => isUsdCurrency(entry.currency))
    .reduce((sum, entry) => sum + (Number.isFinite(entry.amount) ? entry.amount : 0), 0);

  let totalPaidOutInCents = 0;
  let paidOutCount = 0;
  let internalTransfersInCents = 0;
  let internalTransferCount = 0;
  let payoutPendingInCents = 0;
  let payoutPendingCount = 0;
  let failedInCents = 0;
  let failedCount = 0;
  let canceledInCents = 0;
  let canceledCount = 0;
  let scannedPayoutCount = 0;
  const recentPayouts: AdminStripePlatformPayoutItem[] = [];

  const seenPayoutIds = new Set<string>();
  let startingAfter: string | undefined;
  let pageCount = 0;
  let hasMore = true;
  let isPartialHistory = false;

  const pageLimit = Math.min(Math.max(Math.trunc(options.payoutPageLimit), 1), 100);
  const maxPages = Math.max(Math.trunc(options.maxPayoutPages), 1);

  while (hasMore && pageCount < maxPages) {
    pageCount += 1;
    const page = await stripe.payouts.list({
      limit: pageLimit,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });

    const items = Array.isArray(page.data) ? page.data : [];
    let advanced = false;

    for (const payout of items) {
      if (!payout || !payout.id || seenPayoutIds.has(payout.id)) {
        continue;
      }
      seenPayoutIds.add(payout.id);
      advanced = true;

      // Stripe GET /v1/payouts does not accept a currency filter parameter; filter strictly to USD here
      if (!isUsdCurrency(payout.currency)) {
        continue;
      }

      const amount = Number.isFinite(payout.amount) ? payout.amount : 0;
      scannedPayoutCount += 1;

      const { payoutType, category } = classifyPlatformPayout(
        payout as typeof payout & { payout_method?: unknown }
      );

      if (payout.status === 'paid') {
        if (category === 'external_withdrawal') {
          totalPaidOutInCents += amount;
          paidOutCount += 1;
        } else if (category === 'internal_stripe_transfer') {
          internalTransfersInCents += amount;
          internalTransferCount += 1;
        }
      } else if (payout.status === 'pending' || payout.status === 'in_transit') {
        payoutPendingInCents += amount;
        payoutPendingCount += 1;
      } else if (payout.status === 'failed') {
        failedInCents += amount;
        failedCount += 1;
      } else if (payout.status === 'canceled') {
        canceledInCents += amount;
        canceledCount += 1;
      }

      if (recentPayouts.length < RECENT_PAYOUTS_LIMIT) {
        // Strictly omit destination, payout_method, bank account, card, and routing fields
        recentPayouts.push({
          id: payout.id,
          amountInCents: amount,
          currency: 'USD',
          status: payout.status,
          payoutType,
          category,
          description:
            typeof payout.description === 'string' && payout.description.trim().length > 0
              ? redactSensitiveData(payout.description.trim())
              : null,
          createdAt: new Date(payout.created * 1000).toISOString(),
          arrivalDate: payout.arrival_date
            ? new Date(payout.arrival_date * 1000).toISOString()
            : null,
          method: typeof payout.method === 'string' ? payout.method : null,
          failureCode: payout.failure_code || null,
          failureMessage: payout.failure_message
            ? redactSensitiveData(payout.failure_message)
            : null,
        });
      }
    }

    hasMore = Boolean(page.has_more);
    const lastId = items.length > 0 ? items[items.length - 1]?.id : undefined;

    if (!hasMore) {
      break;
    }

    if (!lastId || !advanced || lastId === startingAfter) {
      isPartialHistory = true;
      break;
    }

    if (pageCount >= maxPages) {
      isPartialHistory = true;
      break;
    }

    startingAfter = lastId;
  }

  return {
    lastUpdatedAt: new Date().toISOString(),
    stripeBalance: {
      availableInCents,
      pendingInCents,
    },
    bankPayouts: {
      totalPaidOutInCents,
      paidOutCount,
      internalTransfersInCents,
      internalTransferCount,
      pendingInCents: payoutPendingInCents,
      pendingCount: payoutPendingCount,
      failedInCents,
      failedCount,
      canceledInCents,
      canceledCount,
      scannedPayoutCount,
      isPartialHistory,
      recentPayouts,
    },
  };
}

/**
 * Computes USD organizer funds reconciliation and all-time USD Outside.vip Net Fee Revenue
 * directly from existing internal PostgreSQL tables (OrganizerBalance, OrganizerTransfer,
 * FinancialLedgerEntry).
 *
 * Anti-double-counting invariants verified against ledger.service.ts & transfer.service.ts:
 * - OrganizerBalance.pendingBalanceInCents: unsettled organizer earnings in platform account.
 * - OrganizerBalance.availableBalanceInCents: settled organizer earnings NOT yet reserved for transfer.
 * - OrganizerTransfer (status = PENDING): immediately decremented from availableBalanceInCents at
 *   initiation and NOT added to transferredBalanceInCents until SUCCEEDED -> strictly disjoint from both.
 * - OrganizerBalance.transferredBalanceInCents: net funds already transferred to connected accounts
 *   (incremented on TRANSFER_SUCCEEDED, decremented on transfer.reversed delta).
 * - OrganizerTransfer (status = FAILED): already restored to availableBalanceInCents -> never added.
 * - FinancialLedgerEntry (balanceType = RECOVERABLE): organizer debts owed back to platform;
 *   displayed separately and never netted across unrelated organizers.
 */
async function computeUsdInternalReconciliation(): Promise<{
  organizerFunds: AdminStripePlatformOrganizerFunds;
  outsideVip: AdminStripePlatformOutsideVipSummary;
}> {
  const usdFilter = { equals: 'USD', mode: 'insensitive' as const };

  const [
    organizerBalanceAgg,
    transferGroups,
    reconciliationTransferCount,
    recoverableLedgerAgg,
    platformRevenueGroups,
  ] = await Promise.all([
    prisma.organizerBalance.aggregate({
      where: { currency: usdFilter },
      _count: { _all: true },
      _sum: {
        pendingBalanceInCents: true,
        availableBalanceInCents: true,
        transferredBalanceInCents: true,
      },
    }),

    prisma.organizerTransfer.groupBy({
      by: ['status'],
      where: { currency: usdFilter },
      _count: { _all: true },
      _sum: {
        amountInCents: true,
        reversedAmountInCents: true,
      },
    }),

    prisma.organizerTransfer.count({
      where: {
        currency: usdFilter,
        status: TransferStatus.PENDING,
        reconciliationRequired: true,
      },
    }),

    prisma.financialLedgerEntry.aggregate({
      where: {
        currency: usdFilter,
        balanceType: LedgerBalanceType.RECOVERABLE,
      },
      _sum: {
        amountInCents: true,
      },
    }),

    prisma.financialLedgerEntry.groupBy({
      by: ['type'],
      where: {
        currency: usdFilter,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        type: {
          in: [
            LedgerEntryType.PLATFORM_FEE,
            LedgerEntryType.SERVICE_FEE,
            LedgerEntryType.ADJUSTMENT,
          ],
        },
      },
      _sum: {
        amountInCents: true,
      },
    }),
  ]);

  const pendingTransferInCents = organizerBalanceAgg._sum.pendingBalanceInCents ?? 0;
  const availableForTransferInCents = organizerBalanceAgg._sum.availableBalanceInCents ?? 0;
  const alreadyTransferredInCents = organizerBalanceAgg._sum.transferredBalanceInCents ?? 0;

  let inFlightTransfersInCents = 0;
  let inFlightTransferCount = 0;
  let transferredNetByTransfersInCents = 0;
  let succeededTransferCount = 0;
  let reversedTransferCount = 0;
  let failedTransferCount = 0;
  let failedTransferAmountInCents = 0;

  for (const row of transferGroups) {
    const count = row._count._all;
    const amount = row._sum.amountInCents ?? 0;
    const reversed = row._sum.reversedAmountInCents ?? 0;

    if (row.status === TransferStatus.PENDING) {
      inFlightTransfersInCents += amount;
      inFlightTransferCount += count;
    } else if (row.status === TransferStatus.SUCCEEDED) {
      succeededTransferCount += count;
      transferredNetByTransfersInCents += Math.max(0, amount - reversed);
    } else if (row.status === TransferStatus.REVERSED) {
      reversedTransferCount += count;
      transferredNetByTransfersInCents += Math.max(0, amount - reversed);
    } else if (row.status === TransferStatus.FAILED) {
      failedTransferCount += count;
      failedTransferAmountInCents += amount;
    }
  }

  const totalOwedInPlatformInCents =
    pendingTransferInCents + availableForTransferInCents + inFlightTransfersInCents;
  const transferLedgerVarianceInCents =
    alreadyTransferredInCents - transferredNetByTransfersInCents;

  const signedRecoverable = recoverableLedgerAgg._sum.amountInCents ?? 0;
  const recoverableLiabilityInCents = Math.max(0, -signedRecoverable);

  let platformFeeInCents = 0;
  let serviceFeeInCents = 0;
  let platformRevenueAdjustmentsInCents = 0;

  for (const row of platformRevenueGroups) {
    const sum = row._sum.amountInCents ?? 0;
    if (row.type === LedgerEntryType.PLATFORM_FEE) {
      platformFeeInCents += sum;
    } else if (row.type === LedgerEntryType.SERVICE_FEE) {
      serviceFeeInCents += sum;
    } else if (row.type === LedgerEntryType.ADJUSTMENT) {
      platformRevenueAdjustmentsInCents += sum;
    }
  }

  const grossOutsideVipFeeRevenueInCents = platformFeeInCents + serviceFeeInCents;
  const refundFeeReversalsInCents = Math.max(0, -platformRevenueAdjustmentsInCents);
  const outsideVipNetFeeRevenueInCents =
    grossOutsideVipFeeRevenueInCents + platformRevenueAdjustmentsInCents;

  return {
    organizerFunds: {
      isSnapshot: true,
      organizerCount: organizerBalanceAgg._count._all,
      pendingTransferInCents,
      availableForTransferInCents,
      inFlightTransfersInCents,
      inFlightTransferCount,
      reconciliationRequiredTransferCount: reconciliationTransferCount,
      totalOwedInPlatformInCents,
      alreadyTransferredInCents,
      transferredNetByTransfersInCents,
      transferLedgerVarianceInCents,
      succeededTransferCount,
      reversedTransferCount,
      failedTransferCount,
      failedTransferAmountInCents,
      recoverableLiabilityInCents,
    },
    outsideVip: {
      isAllTimeUsdLedger: true,
      platformFeeInCents,
      serviceFeeInCents,
      grossOutsideVipFeeRevenueInCents,
      refundFeeReversalsInCents,
      outsideVipNetFeeRevenueInCents,
    },
  };
}

/**
 * Read-only platform Stripe USD balance, platform bank payout history,
 * and internal USD organizer funds reconciliation for Platform Admins.
 */
export async function getAdminStripePlatformBalance(
  options: GetAdminStripePlatformBalanceOptions = {}
): Promise<AdminStripePlatformBalanceData> {
  const refresh = Boolean(options.refresh);
  const maxPayoutPages = options.maxPayoutPages ?? DEFAULT_MAX_PAYOUT_PAGES;
  const payoutPageLimit = options.payoutPageLimit ?? DEFAULT_PAYOUT_PAGE_LIMIT;

  // Always compute internal PostgreSQL organizer reconciliation and Outside.vip Net Fee Revenue
  // independently so a Stripe outage never breaks internal ledger visibility.
  const internalPromise = computeUsdInternalReconciliation();

  const redis = getRedisClient();
  let stripeSnapshot: AdminStripePlatformStripeSnapshot | null = null;
  let cached = false;
  let stripeError: { code: string; message: string } | null = null;

  if (!refresh) {
    try {
      const rawCached = await redis.get(STRIPE_PLATFORM_BALANCE_CACHE_KEY);
      const parsed = parseCachedStripeSnapshot(rawCached);
      if (parsed) {
        stripeSnapshot = parsed;
        cached = true;
      }
    } catch {
      // Cache read failure must fall through gracefully to live Stripe fetch
    }
  }

  if (!stripeSnapshot) {
    const effectiveStripeKey = (process.env.STRIPE_SECRET_KEY ?? env.STRIPE_SECRET_KEY ?? '').trim();
    if (!effectiveStripeKey || effectiveStripeKey === 'sk_test_placeholder') {
      stripeError = {
        code: 'STRIPE_CONFIGURATION_UNAVAILABLE',
        message: 'Stripe platform API credentials are not configured or unavailable.',
      };
    } else {
      try {
        stripeSnapshot = await fetchLiveStripePlatformSnapshot({
          maxPayoutPages,
          payoutPageLimit,
        });
        try {
          await redis.setPx(
            STRIPE_PLATFORM_BALANCE_CACHE_KEY,
            JSON.stringify(stripeSnapshot),
            STRIPE_PLATFORM_BALANCE_CACHE_TTL_MS
          );
        } catch {
          // Cache write failure is non-fatal
        }
      } catch (err) {
        logStripeDiagnostic('getAdminStripePlatformBalance', err);
        stripeError = sanitizePlatformStripeError(err);
      }
    }
  }

  const { organizerFunds, outsideVip } = await internalPromise;

  return {
    currency: 'USD',
    lastUpdatedAt: stripeSnapshot?.lastUpdatedAt ?? new Date().toISOString(),
    cached,
    cacheTtlSeconds: Math.round(STRIPE_PLATFORM_BALANCE_CACHE_TTL_MS / 1000),
    stripeStatus: {
      available: stripeSnapshot !== null,
      errorCode: stripeError?.code ?? null,
      errorMessage: stripeError?.message ?? null,
    },
    stripeBalance: stripeSnapshot ? stripeSnapshot.stripeBalance : null,
    bankPayouts: stripeSnapshot ? stripeSnapshot.bankPayouts : null,
    organizerFunds,
    outsideVip,
  };
}
