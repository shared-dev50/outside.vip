import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  LedgerBalanceType,
  LedgerEntryType,
  Role,
  TransferSourceType,
  TransferStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { stripe } from '../lib/stripe.js';
import { getRedisClient } from '../lib/redis.js';
import {
  getAdminStripePlatformBalance,
  STRIPE_PLATFORM_BALANCE_CACHE_KEY,
} from '../modules/admin/admin.treasury.service.js';
import {
  getConnectedAccountBalance,
  getConnectedAccountPayouts,
} from '../modules/finance/finance.service.js';

function signAuthToken(params: {
  userId: string;
  email: string;
  role: Role;
  emailVerified?: boolean;
  status?: AccountStatus;
}): string {
  return jwt.sign(
    {
      userId: params.userId,
      email: params.email,
      role: params.role,
      emailVerified: params.emailVerified ?? true,
      status: params.status ?? AccountStatus.ACTIVE,
    },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

function collectObjectKeysDeep(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectObjectKeysDeep(item, keys);
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      keys.add(k);
      collectObjectKeysDeep(v, keys);
    }
  }
  return keys;
}

describe('Admin Finance — Live USD Stripe Platform Balance, Organizer Funds & Bank Payouts', () => {
  const runTag = `adm_treasury_${Date.now()}_${nanoid(6).toLowerCase()}`;
  const createdUserIds: string[] = [];
  const createdTransferIds: string[] = [];
  const createdLedgerIds: string[] = [];

  let verifiedAdminId = '';
  let verifiedAdminToken = '';
  let unverifiedAdminToken = '';
  let suspendedAdminToken = '';
  let attendeeToken = '';
  let organizerUsd1Id = '';
  let organizerUsd2Id = '';
  let organizerKesId = '';
  let organizerToken = '';

  let baselineFinanceUsdNetFeeRevenue = 0;
  let baselineOrganizerFunds: {
    organizerCount: number;
    pendingTransferInCents: number;
    availableForTransferInCents: number;
    inFlightTransfersInCents: number;
    inFlightTransferCount: number;
    reconciliationRequiredTransferCount: number;
    totalOwedInPlatformInCents: number;
    alreadyTransferredInCents: number;
    transferredNetByTransfersInCents: number;
    succeededTransferCount: number;
    reversedTransferCount: number;
    failedTransferCount: number;
    failedTransferAmountInCents: number;
    recoverableLiabilityInCents: number;
  };

  let originalEnvStripeKey: string | undefined;

  const mockDefaultStripe = () => {
    const balanceSpy = vi.spyOn(stripe.balance, 'retrieve').mockResolvedValue({
      object: 'balance',
      livemode: false,
      available: [
        { amount: 245000, currency: 'usd', source_types: { card: 245000 } },
        { amount: 5000, currency: 'usd', source_types: { bank_account: 5000 } },
        { amount: 99999, currency: 'eur', source_types: { card: 99999 } },
        { amount: 77777, currency: 'kes', source_types: { card: 77777 } },
      ],
      pending: [
        { amount: 68500, currency: 'usd', source_types: { card: 68500 } },
        { amount: 44444, currency: 'gbp', source_types: { card: 44444 } },
      ],
    } as any);

    const payoutsSpy = vi.spyOn(stripe.payouts, 'list').mockResolvedValue({
      object: 'list',
      has_more: false,
      data: [
        {
          id: 'po_usd_paid_1',
          amount: 120000,
          currency: 'usd',
          status: 'paid',
          type: 'bank_account',
          created: 1740000000,
          arrival_date: 1740172800,
          method: 'standard',
          destination: 'ba_secret_bank_123456',
          failure_code: null,
          failure_message: null,
        },
        {
          id: 'po_usd_transit_1',
          amount: 45000,
          currency: 'usd',
          status: 'in_transit',
          type: 'bank_account',
          created: 1740100000,
          arrival_date: 1740259200,
          method: 'standard',
          destination: 'ba_secret_bank_123456',
          failure_code: null,
          failure_message: null,
        },
        {
          id: 'po_usd_pending_1',
          amount: 15000,
          currency: 'usd',
          status: 'pending',
          type: 'bank_account',
          created: 1740150000,
          arrival_date: 1740345600,
          method: 'standard',
          destination: 'ba_secret_bank_123456',
          failure_code: null,
          failure_message: null,
        },
        {
          id: 'po_usd_failed_1',
          amount: 30000,
          currency: 'usd',
          status: 'failed',
          type: 'bank_account',
          created: 1739900000,
          arrival_date: 1740072800,
          method: 'standard',
          destination: 'ba_secret_bank_123456',
          failure_code: 'account_closed',
          failure_message: 'Destination bank account closed',
        },
        {
          id: 'po_eur_ignored_1',
          amount: 88888,
          currency: 'eur',
          status: 'paid',
          type: 'bank_account',
          created: 1739800000,
          arrival_date: 1739972800,
          method: 'standard',
          destination: 'ba_eur_secret',
          failure_code: null,
          failure_message: null,
        },
      ],
    } as any);

    return { balanceSpy, payoutsSpy };
  };

  beforeAll(async () => {
    originalEnvStripeKey = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = 'sk_test_admin_treasury_unit_key';

    const createTestUser = async (params: {
      suffix: string;
      role: Role;
      emailVerified?: boolean;
      status?: AccountStatus;
      stripeAccountId?: string;
    }) => {
      const user = await prisma.user.create({
        data: {
          email: `${runTag}.${params.suffix}@outside.test`,
          passwordHash: 'hashed_pw_test_only',
          name: `Test ${params.suffix}`,
          role: params.role,
          emailVerified: params.emailVerified ?? true,
          status: params.status ?? AccountStatus.ACTIVE,
          stripeAccountId: params.stripeAccountId ?? null,
        },
      });
      createdUserIds.push(user.id);
      return user;
    };

    const verifiedAdmin = await createTestUser({ suffix: 'admin', role: Role.ADMIN });
    verifiedAdminId = verifiedAdmin.id;
    verifiedAdminToken = signAuthToken({
      userId: verifiedAdmin.id,
      email: verifiedAdmin.email,
      role: Role.ADMIN,
    });

    const unverifiedAdmin = await createTestUser({
      suffix: 'unverified_admin',
      role: Role.ADMIN,
      emailVerified: false,
    });
    unverifiedAdminToken = signAuthToken({
      userId: unverifiedAdmin.id,
      email: unverifiedAdmin.email,
      role: Role.ADMIN,
      emailVerified: false,
    });

    const suspendedAdmin = await createTestUser({
      suffix: 'suspended_admin',
      role: Role.ADMIN,
      status: AccountStatus.SUSPENDED,
    });
    suspendedAdminToken = signAuthToken({
      userId: suspendedAdmin.id,
      email: suspendedAdmin.email,
      role: Role.ADMIN,
      status: AccountStatus.SUSPENDED,
    });

    const attendee = await createTestUser({ suffix: 'attendee', role: Role.ATTENDEE });
    attendeeToken = signAuthToken({
      userId: attendee.id,
      email: attendee.email,
      role: Role.ATTENDEE,
    });

    const org1 = await createTestUser({
      suffix: 'org_usd1',
      role: Role.ORGANIZER,
      stripeAccountId: `acct_usd1_${runTag}`,
    });
    organizerUsd1Id = org1.id;
    organizerToken = signAuthToken({
      userId: org1.id,
      email: org1.email,
      role: Role.ORGANIZER,
    });

    const org2 = await createTestUser({
      suffix: 'org_usd2',
      role: Role.ORGANIZER,
      stripeAccountId: `acct_usd2_${runTag}`,
    });
    organizerUsd2Id = org2.id;

    const orgKes = await createTestUser({
      suffix: 'org_kes',
      role: Role.ORGANIZER,
    });
    organizerKesId = orgKes.id;

    // Capture baseline DB state before inserting our isolated fixtures
    const { balanceSpy, payoutsSpy } = mockDefaultStripe();
    await getRedisClient().del(STRIPE_PLATFORM_BALANCE_CACHE_KEY);
    const baseline = await getAdminStripePlatformBalance({ refresh: true });
    baselineOrganizerFunds = { ...baseline.organizerFunds };
    baselineFinanceUsdNetFeeRevenue = baseline.outsideVip.outsideVipNetFeeRevenueInCents;
    balanceSpy.mockRestore();
    payoutsSpy.mockRestore();

    // Seed isolated OrganizerBalance, OrganizerTransfer, and FinancialLedgerEntry fixtures
    // Organizer 1 (USD):
    // - pending: $40.00 (4000)
    // - available: $100.00 (10000) (already excludes $30.00 reserved for PENDING transfer below!)
    // - transferred: $230.00 (23000) -> matches $250.00 SUCCEEDED minus $20.00 partial reversal!
    await prisma.organizerBalance.create({
      data: {
        userId: organizerUsd1Id,
        currency: 'USD',
        pendingBalanceInCents: 4000,
        availableBalanceInCents: 10000,
        transferredBalanceInCents: 23000,
      },
    });

    // Organizer 2 (USD):
    // - pending: $25.00 (2500)
    // - available: $50.00 (5000)
    // - transferred: $0 (had a $60.00 transfer that was fully reversed -> net $0, and a $45.00 FAILED transfer)
    await prisma.organizerBalance.create({
      data: {
        userId: organizerUsd2Id,
        currency: 'USD',
        pendingBalanceInCents: 2500,
        availableBalanceInCents: 5000,
        transferredBalanceInCents: 0,
      },
    });

    // Organizer 3 (KES — MUST be excluded from USD treasury reconciliation!)
    await prisma.organizerBalance.create({
      data: {
        userId: organizerKesId,
        currency: 'KES',
        pendingBalanceInCents: 999900,
        availableBalanceInCents: 888800,
        transferredBalanceInCents: 777700,
      },
    });

    // Transfers for USD organizers
    const tSucceededPartialRev = await prisma.organizerTransfer.create({
      data: {
        transferNumber: `TRF-${runTag}-1`,
        organizerId: organizerUsd1Id,
        stripeAccountId: `acct_usd1_${runTag}`,
        amountInCents: 25000,
        reversedAmountInCents: 2000, // net transferred = 23000
        currency: 'USD',
        status: TransferStatus.SUCCEEDED,
        stripeTransferId: `tr_${runTag}_1`,
        sourceType: TransferSourceType.MANUAL_ORGANIZER_REQUEST,
        initiatedByUserId: organizerUsd1Id,
        idempotencyKey: `idem_${runTag}_1`,
      },
    });
    createdTransferIds.push(tSucceededPartialRev.id);

    const tPendingInFlight = await prisma.organizerTransfer.create({
      data: {
        transferNumber: `TRF-${runTag}-2`,
        organizerId: organizerUsd1Id,
        stripeAccountId: `acct_usd1_${runTag}`,
        amountInCents: 3000, // reserved from available, NOT yet transferred -> disjoint bucket!
        reversedAmountInCents: 0,
        currency: 'USD',
        status: TransferStatus.PENDING,
        reconciliationRequired: true,
        sourceType: TransferSourceType.MANUAL_ORGANIZER_REQUEST,
        initiatedByUserId: organizerUsd1Id,
        idempotencyKey: `idem_${runTag}_2`,
      },
    });
    createdTransferIds.push(tPendingInFlight.id);

    const tFullyReversed = await prisma.organizerTransfer.create({
      data: {
        transferNumber: `TRF-${runTag}-3`,
        organizerId: organizerUsd2Id,
        stripeAccountId: `acct_usd2_${runTag}`,
        amountInCents: 6000,
        reversedAmountInCents: 6000, // net transferred = 0
        currency: 'USD',
        status: TransferStatus.REVERSED,
        stripeTransferId: `tr_${runTag}_3`,
        sourceType: TransferSourceType.MANUAL_ORGANIZER_REQUEST,
        initiatedByUserId: organizerUsd2Id,
        idempotencyKey: `idem_${runTag}_3`,
      },
    });
    createdTransferIds.push(tFullyReversed.id);

    const tFailed = await prisma.organizerTransfer.create({
      data: {
        transferNumber: `TRF-${runTag}-4`,
        organizerId: organizerUsd2Id,
        stripeAccountId: `acct_usd2_${runTag}`,
        amountInCents: 4500, // already restored to available -> must NOT double-count!
        reversedAmountInCents: 0,
        currency: 'USD',
        status: TransferStatus.FAILED,
        sourceType: TransferSourceType.MANUAL_ORGANIZER_REQUEST,
        initiatedByUserId: organizerUsd2Id,
        idempotencyKey: `idem_${runTag}_4`,
      },
    });
    createdTransferIds.push(tFailed.id);

    // Recoverable liability ledger entries for USD organizer 2: -$12.50 liability + $2.50 offset = $10.00 net recoverable
    const recDebit = await prisma.financialLedgerEntry.create({
      data: {
        organizerId: organizerUsd2Id,
        type: LedgerEntryType.REFUND_POST_TRANSFER,
        balanceType: LedgerBalanceType.RECOVERABLE,
        amountInCents: -1250,
        currency: 'USD',
        description: `Test recoverable liability ${runTag}`,
      },
    });
    const recOffset = await prisma.financialLedgerEntry.create({
      data: {
        organizerId: organizerUsd2Id,
        type: LedgerEntryType.ADJUSTMENT,
        balanceType: LedgerBalanceType.RECOVERABLE,
        amountInCents: 250,
        currency: 'USD',
        description: `Test recoverable offset ${runTag}`,
      },
    });
    // Platform revenue entries for USD: +$15.00 platform fee + $1.50 service fee - $2.00 refund reversal = +$14.50 net
    const revPlatform = await prisma.financialLedgerEntry.create({
      data: {
        organizerId: organizerUsd1Id,
        type: LedgerEntryType.PLATFORM_FEE,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        amountInCents: 1500,
        currency: 'USD',
        description: `Test platform fee ${runTag}`,
      },
    });
    const revService = await prisma.financialLedgerEntry.create({
      data: {
        organizerId: organizerUsd1Id,
        type: LedgerEntryType.SERVICE_FEE,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        amountInCents: 150,
        currency: 'USD',
        description: `Test service fee ${runTag}`,
      },
    });
    const revAdj = await prisma.financialLedgerEntry.create({
      data: {
        organizerId: organizerUsd1Id,
        type: LedgerEntryType.ADJUSTMENT,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        amountInCents: -200,
        currency: 'USD',
        description: `Test refund fee reversal ${runTag}`,
      },
    });
    // KES platform fee (must not affect USD Outside.vip revenue)
    const revKes = await prisma.financialLedgerEntry.create({
      data: {
        organizerId: organizerKesId,
        type: LedgerEntryType.PLATFORM_FEE,
        balanceType: LedgerBalanceType.PLATFORM_REVENUE,
        amountInCents: 50000,
        currency: 'KES',
        description: `Test KES fee ${runTag}`,
      },
    });
    createdLedgerIds.push(
      recDebit.id,
      recOffset.id,
      revPlatform.id,
      revService.id,
      revAdj.id,
      revKes.id
    );
  });

  beforeEach(async () => {
    await getRedisClient().del(STRIPE_PLATFORM_BALANCE_CACHE_KEY);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await getRedisClient().del(STRIPE_PLATFORM_BALANCE_CACHE_KEY);
    if (createdLedgerIds.length > 0) {
      await prisma.financialLedgerEntry.deleteMany({ where: { id: { in: createdLedgerIds } } });
    }
    if (createdTransferIds.length > 0) {
      await prisma.organizerTransfer.deleteMany({ where: { id: { in: createdTransferIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.organizerBalance.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (originalEnvStripeKey === undefined) {
      delete process.env.STRIPE_SECRET_KEY;
    } else {
      process.env.STRIPE_SECRET_KEY = originalEnvStripeKey;
    }
  });

  describe('1. Admin Authentication, Authorization & Headers', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const res = await request(app).get('/api/admin/finance/stripe-platform-balance');
      expect(res.status).toBe(401);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('rejects ATTENDEE, ORGANIZER, unverified ADMIN, and suspended ADMIN with 403', async () => {
      for (const token of [attendeeToken, organizerToken, unverifiedAdminToken, suspendedAdminToken]) {
        const res = await request(app)
          .get('/api/admin/finance/stripe-platform-balance')
          .set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(403);
      }
    });

    it('allows active verified ADMIN and sets Cache-Control: no-store', async () => {
      mockDefaultStripe();
      const res = await request(app)
        .get('/api/admin/finance/stripe-platform-balance')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.success).toBe(true);
      expect(res.body.data.currency).toBe('USD');
      expect(res.body.data.stripeStatus.available).toBe(true);
    });
  });

  describe('2. Live USD Balance, Payout Aggregation, USD Filtering & Security Redaction', () => {
    it('retrieves platform USD available/pending balance and paid/pending/in_transit/failed payouts without bank details', async () => {
      const { balanceSpy, payoutsSpy } = mockDefaultStripe();

      const res = await request(app)
        .get('/api/admin/finance/stripe-platform-balance')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(res.status).toBe(200);
      const data = res.body.data;

      // Platform calls must NOT pass stripeAccount
      expect(balanceSpy).toHaveBeenCalledTimes(1);
      expect(balanceSpy).toHaveBeenCalledWith();
      expect(payoutsSpy).toHaveBeenCalledTimes(1);
      expect(payoutsSpy).toHaveBeenCalledWith({ limit: 100 });

      // USD balance filtering (245000 + 5000 = 250000 available; 68500 pending; EUR/KES/GBP ignored)
      expect(data.stripeBalance).toEqual({
        availableInCents: 250000,
        pendingInCents: 68500,
      });

      // Payouts aggregation (EUR payout ignored)
      expect(data.bankPayouts.totalPaidOutInCents).toBe(120000);
      expect(data.bankPayouts.paidOutCount).toBe(1);
      expect(data.bankPayouts.internalTransfersInCents).toBe(0);
      expect(data.bankPayouts.internalTransferCount).toBe(0);
      expect(data.bankPayouts.pendingInCents).toBe(60000); // 45000 in_transit + 15000 pending
      expect(data.bankPayouts.pendingCount).toBe(2);
      expect(data.bankPayouts.failedInCents).toBe(30000);
      expect(data.bankPayouts.failedCount).toBe(1);
      expect(data.bankPayouts.isPartialHistory).toBe(false);
      expect(data.bankPayouts.recentPayouts).toHaveLength(4);

      const failedItem = data.bankPayouts.recentPayouts.find(
        (p: any) => p.id === 'po_usd_failed_1'
      );
      expect(failedItem).toMatchObject({
        id: 'po_usd_failed_1',
        amountInCents: 30000,
        currency: 'USD',
        status: 'failed',
        payoutType: 'bank_account',
        category: 'external_withdrawal',
        failureCode: 'account_closed',
        failureMessage: 'Destination bank account closed',
      });

      // Never expose bank account, destination, payout_method, or routing fields
      const keys = collectObjectKeysDeep(data);
      for (const forbidden of [
        'destination',
        'payout_method',
        'destinationBankMasked',
        'routingNumber',
        'routing_number',
        'accountNumber',
        'account_number',
        'bank_account',
      ]) {
        expect(keys.has(forbidden)).toBe(false);
      }
      expect(JSON.stringify(data)).not.toContain('ba_secret_bank_123456');
      expect(JSON.stringify(data)).not.toContain('ba_eur_secret');
    });

    it('classifies paid payout_method to fa_... as internal transfer, paid bank_account/card as external withdrawals, and excludes failed or unclassified paid payouts', async () => {
      vi.spyOn(stripe.balance, 'retrieve').mockResolvedValue({
        available: [{ amount: 56341, currency: 'usd' }],
        pending: [{ amount: 99300, currency: 'usd' }],
      } as any);

      vi.spyOn(stripe.payouts, 'list').mockResolvedValue({
        object: 'list',
        has_more: false,
        data: [
          {
            id: 'po_internal_fa_1',
            amount: 8607,
            currency: 'usd',
            status: 'paid',
            type: 'payout_method',
            destination: null,
            payout_method: 'fa_secret_business_account_6590',
            description: 'Automatic balance transfer',
            created: 1796688365,
            arrival_date: 1796688000,
            method: 'standard',
            failure_code: null,
            failure_message: null,
          },
          {
            id: 'po_ext_bank_1',
            amount: 25000,
            currency: 'usd',
            status: 'paid',
            type: 'bank_account',
            destination: 'ba_secret_ext_1',
            description: 'STRIPE PAYOUT',
            created: 1796700000,
            arrival_date: 1796786400,
            method: 'standard',
            failure_code: null,
            failure_message: null,
          },
          {
            id: 'po_ext_card_1',
            amount: 12500,
            currency: 'usd',
            status: 'paid',
            type: 'card',
            destination: 'card_secret_ext_1',
            description: 'Instant payout',
            created: 1796710000,
            arrival_date: 1796710000,
            method: 'instant',
            failure_code: null,
            failure_message: null,
          },
          {
            id: 'po_unclassified_paid_1',
            amount: 5000,
            currency: 'usd',
            status: 'paid',
            type: 'payout_method',
            destination: null,
            payout_method: 'pm_unknown_non_fa',
            description: 'Other transfer',
            created: 1796715000,
            arrival_date: 1796715000,
            method: 'standard',
            failure_code: null,
            failure_message: null,
          },
          {
            id: 'po_ext_failed_1',
            amount: 15000,
            currency: 'usd',
            status: 'failed',
            type: 'bank_account',
            destination: 'ba_secret_ext_1',
            created: 1796720000,
            arrival_date: 1796806400,
            method: 'standard',
            failure_code: 'no_account',
            failure_message: 'Bank account could not be located',
          },
        ],
      } as any);

      const res = await request(app)
        .get('/api/admin/finance/stripe-platform-balance')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(res.status).toBe(200);
      const bp = res.body.data.bankPayouts;

      // Only genuine paid bank_account ($250) + card ($125) = $375 count as Withdrawn to Bank
      expect(bp.totalPaidOutInCents).toBe(37500);
      expect(bp.paidOutCount).toBe(2);

      // Paid payout_method -> fa_... ($86.07) is tracked separately as an internal Stripe transfer
      expect(bp.internalTransfersInCents).toBe(8607);
      expect(bp.internalTransferCount).toBe(1);

      // Failed payout ($150) is NOT counted in completed external withdrawals or internal transfers
      expect(bp.failedInCents).toBe(15000);
      expect(bp.failedCount).toBe(1);
      expect(bp.scannedPayoutCount).toBe(5);

      const internalRow = bp.recentPayouts.find((p: any) => p.id === 'po_internal_fa_1');
      expect(internalRow).toMatchObject({
        id: 'po_internal_fa_1',
        amountInCents: 8607,
        status: 'paid',
        payoutType: 'payout_method',
        category: 'internal_stripe_transfer',
        description: 'Automatic balance transfer',
      });

      const bankRow = bp.recentPayouts.find((p: any) => p.id === 'po_ext_bank_1');
      expect(bankRow).toMatchObject({
        payoutType: 'bank_account',
        category: 'external_withdrawal',
      });

      const cardRow = bp.recentPayouts.find((p: any) => p.id === 'po_ext_card_1');
      expect(cardRow).toMatchObject({
        payoutType: 'card',
        category: 'external_withdrawal',
      });

      const otherRow = bp.recentPayouts.find((p: any) => p.id === 'po_unclassified_paid_1');
      expect(otherRow).toMatchObject({
        payoutType: 'payout_method',
        category: 'other',
      });

      // Financial account / bank / card destination IDs must never leak into response payload
      const raw = JSON.stringify(res.body.data);
      expect(raw).not.toContain('fa_secret_business_account_6590');
      expect(raw).not.toContain('ba_secret_ext_1');
      expect(raw).not.toContain('card_secret_ext_1');
      expect(raw).not.toContain('pm_unknown_non_fa');
    });
  });

  describe('3. Pagination & Partial-History Reporting', () => {
    it('paginates across multiple pages using starting_after for accurate lifetime totals', async () => {
      vi.spyOn(stripe.balance, 'retrieve').mockResolvedValue({
        available: [{ amount: 10000, currency: 'usd' }],
        pending: [],
      } as any);

      const payoutsSpy = vi
        .spyOn(stripe.payouts, 'list')
        .mockResolvedValueOnce({
          has_more: true,
          data: [
            {
              id: 'po_page1_a',
              amount: 50000,
              currency: 'usd',
              status: 'paid',
              type: 'bank_account',
              created: 1740200000,
              arrival_date: 1740300000,
              method: 'standard',
            },
            {
              id: 'po_page1_b',
              amount: 25000,
              currency: 'usd',
              status: 'in_transit',
              type: 'bank_account',
              created: 1740100000,
              arrival_date: 1740200000,
              method: 'standard',
            },
          ],
        } as any)
        .mockResolvedValueOnce({
          has_more: false,
          data: [
            {
              id: 'po_page2_a',
              amount: 40000,
              currency: 'usd',
              status: 'paid',
              type: 'bank_account',
              created: 1740000000,
              arrival_date: 1740100000,
              method: 'standard',
            },
          ],
        } as any);

      const result = await getAdminStripePlatformBalance({
        refresh: true,
        maxPayoutPages: 5,
        payoutPageLimit: 2,
      });

      expect(payoutsSpy).toHaveBeenCalledTimes(2);
      expect(payoutsSpy).toHaveBeenNthCalledWith(1, { limit: 2 });
      expect(payoutsSpy).toHaveBeenNthCalledWith(2, {
        limit: 2,
        starting_after: 'po_page1_b',
      });

      expect(result.bankPayouts?.isPartialHistory).toBe(false);
      expect(result.bankPayouts?.totalPaidOutInCents).toBe(90000);
      expect(result.bankPayouts?.paidOutCount).toBe(2);
      expect(result.bankPayouts?.pendingInCents).toBe(25000);
      expect(result.bankPayouts?.pendingCount).toBe(1);
      expect(result.bankPayouts?.scannedPayoutCount).toBe(3);
    });

    it('marks isPartialHistory = true when the safety page limit is reached', async () => {
      vi.spyOn(stripe.balance, 'retrieve').mockResolvedValue({
        available: [{ amount: 10000, currency: 'usd' }],
        pending: [],
      } as any);

      const payoutsSpy = vi
        .spyOn(stripe.payouts, 'list')
        .mockResolvedValueOnce({
          has_more: true,
          data: [
            {
              id: 'po_cap_1',
              amount: 10000,
              currency: 'usd',
              status: 'paid',
              type: 'bank_account',
              created: 1740200000,
              arrival_date: 1740300000,
              method: 'standard',
            },
          ],
        } as any)
        .mockResolvedValueOnce({
          has_more: true, // Still more pages beyond maxPayoutPages = 2!
          data: [
            {
              id: 'po_cap_2',
              amount: 20000,
              currency: 'usd',
              status: 'paid',
              type: 'bank_account',
              created: 1740100000,
              arrival_date: 1740200000,
              method: 'standard',
            },
          ],
        } as any);

      const result = await getAdminStripePlatformBalance({
        refresh: true,
        maxPayoutPages: 2,
        payoutPageLimit: 1,
      });

      expect(payoutsSpy).toHaveBeenCalledTimes(2);
      expect(result.bankPayouts?.isPartialHistory).toBe(true);
      expect(result.bankPayouts?.totalPaidOutInCents).toBe(30000);
      expect(result.bankPayouts?.scannedPayoutCount).toBe(2);
    });
  });

  describe('4. Redis 60-Second Cache & Forced Refresh (?refresh=true)', () => {
    it('serves cached Stripe snapshot within 60s and bypasses cache on ?refresh=true', async () => {
      const { balanceSpy, payoutsSpy } = mockDefaultStripe();

      // First call populates Redis cache
      const res1 = await request(app)
        .get('/api/admin/finance/stripe-platform-balance')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(res1.status).toBe(200);
      expect(res1.body.data.cached).toBe(false);
      expect(res1.body.data.cacheTtlSeconds).toBe(60);
      expect(balanceSpy).toHaveBeenCalledTimes(1);
      expect(payoutsSpy).toHaveBeenCalledTimes(1);

      // Verify Redis TTL is bounded to <= 60s
      const pttl = await getRedisClient().pttl(STRIPE_PLATFORM_BALANCE_CACHE_KEY);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(60_000);

      // Second call hits Redis cache -> zero additional Stripe calls
      const res2 = await request(app)
        .get('/api/admin/finance/stripe-platform-balance')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(res2.status).toBe(200);
      expect(res2.body.data.cached).toBe(true);
      expect(res2.body.data.lastUpdatedAt).toBe(res1.body.data.lastUpdatedAt);
      expect(balanceSpy).toHaveBeenCalledTimes(1);
      expect(payoutsSpy).toHaveBeenCalledTimes(1);

      // Third call with ?refresh=true bypasses cache and calls Stripe again
      const res3 = await request(app)
        .get('/api/admin/finance/stripe-platform-balance?refresh=true')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(res3.status).toBe(200);
      expect(res3.body.data.cached).toBe(false);
      expect(balanceSpy).toHaveBeenCalledTimes(2);
      expect(payoutsSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('5. Organizer Funds Reconciliation & Double-Counting Prevention', () => {
    it('accurately reconciles USD OrganizerBalance, OrganizerTransfer, and RECOVERABLE liabilities without double-counting', async () => {
      mockDefaultStripe();

      const res = await request(app)
        .get('/api/admin/finance/stripe-platform-balance')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(res.status).toBe(200);
      const org = res.body.data.organizerFunds;

      // Exact deltas above baseline (KES balances excluded!)
      expect(org.organizerCount - baselineOrganizerFunds.organizerCount).toBe(2);
      expect(org.pendingTransferInCents - baselineOrganizerFunds.pendingTransferInCents).toBe(
        4000 + 2500
      );
      expect(
        org.availableForTransferInCents - baselineOrganizerFunds.availableForTransferInCents
      ).toBe(10000 + 5000);

      // In-flight PENDING transfer ($30.00) tracked separately (was already decremented from available)
      expect(org.inFlightTransfersInCents - baselineOrganizerFunds.inFlightTransfersInCents).toBe(
        3000
      );
      expect(org.inFlightTransferCount - baselineOrganizerFunds.inFlightTransferCount).toBe(1);
      expect(
        org.reconciliationRequiredTransferCount -
          baselineOrganizerFunds.reconciliationRequiredTransferCount
      ).toBe(1);

      // Total owed in platform = pending (6500) + available (15000) + in-flight (3000) = 24500
      // Notice: FAILED transfer (4500), REVERSED transfer (6000), and SUCCEEDED transfer (23000) are NOT double-counted!
      expect(
        org.totalOwedInPlatformInCents - baselineOrganizerFunds.totalOwedInPlatformInCents
      ).toBe(24500);
      expect(org.totalOwedInPlatformInCents).toBe(
        org.pendingTransferInCents + org.availableForTransferInCents + org.inFlightTransfersInCents
      );

      // Net transferred: $250 - $20 partial reversal = $230 (23000); fully reversed $60 contributes 0; FAILED $45 contributes 0
      expect(
        org.alreadyTransferredInCents - baselineOrganizerFunds.alreadyTransferredInCents
      ).toBe(23000);
      expect(
        org.transferredNetByTransfersInCents -
          baselineOrganizerFunds.transferredNetByTransfersInCents
      ).toBe(23000);
      expect(org.failedTransferCount - baselineOrganizerFunds.failedTransferCount).toBe(1);
      expect(
        org.failedTransferAmountInCents - baselineOrganizerFunds.failedTransferAmountInCents
      ).toBe(4500);

      // Recoverable liabilities: -1250 + 250 = -1000 -> 1000 cents owed to platform (never netted across organizers)
      expect(
        org.recoverableLiabilityInCents - baselineOrganizerFunds.recoverableLiabilityInCents
      ).toBe(1000);
    });
  });

  describe('6. Graceful Stripe API Failure Handling', () => {
    it('returns internal organizer funds and Outside.vip revenue cleanly when Stripe API fails, and does not cache the failure', async () => {
      const balanceSpy = vi
        .spyOn(stripe.balance, 'retrieve')
        .mockRejectedValue(
          Object.assign(new Error('Stripe connection error with sk_test_secret_leak_12345'), {
            type: 'StripeConnectionError',
          })
        );

      const res = await request(app)
        .get('/api/admin/finance/stripe-platform-balance')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const data = res.body.data;
      expect(data.stripeStatus.available).toBe(false);
      expect(data.stripeStatus.errorCode).toBe('STRIPE_SERVICE_UNAVAILABLE');
      expect(data.stripeStatus.errorMessage).not.toContain('sk_test_secret_leak_12345');
      expect(data.stripeBalance).toBeNull();
      expect(data.bankPayouts).toBeNull();

      // Internal PostgreSQL organizer funds & Outside.vip Net Fee Revenue STILL work!
      expect(
        data.organizerFunds.totalOwedInPlatformInCents -
          baselineOrganizerFunds.totalOwedInPlatformInCents
      ).toBe(24500);
      expect(data.outsideVip.outsideVipNetFeeRevenueInCents - baselineFinanceUsdNetFeeRevenue).toBe(
        1450
      );

      // Failure must NOT be cached in Redis
      const cachedRaw = await getRedisClient().get(STRIPE_PLATFORM_BALANCE_CACHE_KEY);
      expect(cachedRaw).toBeNull();
      expect(balanceSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('7. Existing Finance Reporting & Connect Payout Behavior Remain Unchanged', () => {
    it('keeps GET /api/admin/finance identical and aligned with Outside.vip all-time USD Net Fee Revenue', async () => {
      mockDefaultStripe();

      const [financeRes, treasuryRes] = await Promise.all([
        request(app)
          .get('/api/admin/finance')
          .set('Authorization', `Bearer ${verifiedAdminToken}`),
        request(app)
          .get('/api/admin/finance/stripe-platform-balance')
          .set('Authorization', `Bearer ${verifiedAdminToken}`),
      ]);

      expect(financeRes.status).toBe(200);
      expect(treasuryRes.status).toBe(200);

      const usdFinance = financeRes.body.data.currencies.find((c: any) => c.currency === 'USD');
      expect(usdFinance).toBeDefined();
      expect(usdFinance.platformRevenue.outsideVipNetFeeRevenueInCents).toBe(
        treasuryRes.body.data.outsideVip.outsideVipNetFeeRevenueInCents
      );
      expect(usdFinance.platformRevenue.outsideVipNetFeeRevenueInCents).toBe(
        baselineFinanceUsdNetFeeRevenue + 1450
      );
    });

    it('preserves existing Connect getConnectedAccountBalance & getConnectedAccountPayouts with { stripeAccount }', async () => {
      const balanceSpy = vi.spyOn(stripe.balance, 'retrieve').mockResolvedValue({
        available: [{ amount: 5500, currency: 'usd', source_types: { card: 5500 } }],
        pending: [{ amount: 1200, currency: 'usd', source_types: { card: 1200 } }],
      } as any);

      const payoutsSpy = vi.spyOn(stripe.payouts, 'list').mockResolvedValue({
        data: [
          {
            id: `po_conn_${runTag}`,
            amount: 5500,
            currency: 'usd',
            status: 'paid',
            arrival_date: 1740172800,
            created: 1740000000,
            destination: 'ba_conn_123',
            failure_code: null,
            failure_message: null,
          },
        ],
      } as any);

      const connBal = await getConnectedAccountBalance(organizerUsd1Id);
      const connPayouts = await getConnectedAccountPayouts(organizerUsd1Id, 10);

      expect(balanceSpy).toHaveBeenCalledWith({ stripeAccount: `acct_usd1_${runTag}` });
      expect(payoutsSpy).toHaveBeenCalledWith(
        { limit: 10 },
        { stripeAccount: `acct_usd1_${runTag}` }
      );
      expect(connBal.available[0]?.amount).toBe(5500);
      expect(connPayouts.payouts[0]?.id).toBe(`po_conn_${runTag}`);

      // Clean up ConnectedPayout row created by Connect reconciliation
      await prisma.connectedPayout.deleteMany({ where: { stripePayoutId: `po_conn_${runTag}` } });
    });
  });
});
