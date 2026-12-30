import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  OperatingExpenseCategory,
  OperatingExpenseFrequency,
  OperatingExpenseStatus,
  Role,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { stripe } from '../lib/stripe.js';
import { getRedisClient } from '../lib/redis.js';
import { STRIPE_PLATFORM_BALANCE_CACHE_KEY } from '../modules/admin/admin.treasury.service.js';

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

describe('Admin Finance — Manual Operating Expenses', () => {
  const runTag = `adm_exp_${Date.now()}_${nanoid(6).toLowerCase()}`;
  const createdUserIds: string[] = [];
  const createdExpenseIds: string[] = [];

  let verifiedAdminToken = '';
  let unverifiedAdminToken = '';
  let suspendedAdminToken = '';
  let attendeeToken = '';
  let organizerToken = '';

  let baselineSummary = {
    totalExpensesRecordedInCents: 0,
    totalRecordedCount: 0,
    oneTimeExpensesInCents: 0,
    oneTimeCount: 0,
    monthlyRecurringExpensesInCents: 0,
    annualRecurringExpensesInCents: 0,
    activeRecurringCount: 0,
    cancelledRecurringCount: 0,
  };
  let baselineOutsideVipNetRevenue = 0;

  beforeAll(async () => {
    const createTestUser = async (params: {
      suffix: string;
      role: Role;
      emailVerified?: boolean;
      status?: AccountStatus;
    }) => {
      const user = await prisma.user.create({
        data: {
          email: `${runTag}.${params.suffix}@outside.test`,
          passwordHash: 'hashed_pw_test_only',
          name: `Test ${params.suffix}`,
          role: params.role,
          emailVerified: params.emailVerified ?? true,
          status: params.status ?? AccountStatus.ACTIVE,
        },
      });
      createdUserIds.push(user.id);
      return user;
    };

    const verifiedAdmin = await createTestUser({ suffix: 'admin', role: Role.ADMIN });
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

    const organizer = await createTestUser({ suffix: 'organizer', role: Role.ORGANIZER });
    organizerToken = signAuthToken({
      userId: organizer.id,
      email: organizer.email,
      role: Role.ORGANIZER,
    });

    // Capture baseline state
    const baseRes = await request(app)
      .get('/api/admin/finance/operating-expenses')
      .set('Authorization', `Bearer ${verifiedAdminToken}`);
    expect(baseRes.status).toBe(200);
    baselineSummary = baseRes.body.data.summary;
    baselineOutsideVipNetRevenue =
      baseRes.body.data.netOperatingResult.outsideVipAllTimeNetFeeRevenueInCents;
  });

  afterAll(async () => {
    if (createdExpenseIds.length > 0) {
      await prisma.operatingExpense.deleteMany({
        where: { id: { in: createdExpenseIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({
        where: { actorUserId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    vi.restoreAllMocks();
  });

  describe('1. Platform Admin Authorization', () => {
    it('rejects unauthenticated requests with 401 across GET/POST/PATCH/DELETE', async () => {
      const getRes = await request(app).get('/api/admin/finance/operating-expenses');
      const postRes = await request(app).post('/api/admin/finance/operating-expenses').send({});
      const patchRes = await request(app)
        .patch('/api/admin/finance/operating-expenses/nonexistent')
        .send({ status: 'CANCELLED' });
      const delRes = await request(app).delete(
        '/api/admin/finance/operating-expenses/nonexistent'
      );

      for (const res of [getRes, postRes, patchRes, delRes]) {
        expect(res.status).toBe(401);
        expect(res.headers['cache-control']).toBe('no-store');
      }
    });

    it('rejects ATTENDEE, ORGANIZER, unverified ADMIN, and suspended ADMIN with 403', async () => {
      for (const token of [attendeeToken, organizerToken, unverifiedAdminToken, suspendedAdminToken]) {
        const listRes = await request(app)
          .get('/api/admin/finance/operating-expenses')
          .set('Authorization', `Bearer ${token}`);
        expect(listRes.status).toBe(403);

        const createRes = await request(app)
          .post('/api/admin/finance/operating-expenses')
          .set('Authorization', `Bearer ${token}`)
          .send({
            name: 'Unauthorized attempt',
            category: OperatingExpenseCategory.HOSTING,
            amountInCents: 1000,
            frequency: OperatingExpenseFrequency.MONTHLY,
            paymentDate: '2026-06-01',
          });
        expect(createRes.status).toBe(403);
      }
    });
  });

  describe('2. Input Validation — Invalid Amounts, Missing Fields & Bad Filters', () => {
    it('rejects missing required fields, non-positive/float amounts, non-USD currency, and impossible dates', async () => {
      const invalidPayloads = [
        // Missing name
        {
          category: 'HOSTING',
          amountInCents: 1900,
          frequency: 'MONTHLY',
          paymentDate: '2026-06-01',
        },
        // Blank name
        {
          name: '   ',
          category: 'HOSTING',
          amountInCents: 1900,
          frequency: 'MONTHLY',
          paymentDate: '2026-06-01',
        },
        // Zero amount
        {
          name: 'Zero Cost',
          category: 'HOSTING',
          amountInCents: 0,
          frequency: 'MONTHLY',
          paymentDate: '2026-06-01',
        },
        // Negative amount
        {
          name: 'Negative Cost',
          category: 'HOSTING',
          amountInCents: -500,
          frequency: 'MONTHLY',
          paymentDate: '2026-06-01',
        },
        // Non-integer float amount
        {
          name: 'Float Cost',
          category: 'HOSTING',
          amountInCents: 19.99,
          frequency: 'MONTHLY',
          paymentDate: '2026-06-01',
        },
        // Non-USD currency
        {
          name: 'Euro Tool',
          category: 'SOFTWARE',
          amountInCents: 2000,
          currency: 'EUR',
          frequency: 'MONTHLY',
          paymentDate: '2026-06-01',
        },
        // Impossible calendar date
        {
          name: 'Bad Date',
          category: 'DOMAIN',
          amountInCents: 1200,
          frequency: 'ANNUALLY',
          paymentDate: '2026-02-30',
        },
      ];

      for (const payload of invalidPayloads) {
        const res = await request(app)
          .post('/api/admin/finance/operating-expenses')
          .set('Authorization', `Bearer ${verifiedAdminToken}`)
          .send(payload);
        expect(res.status).toBe(400);
      }

      // Single-sided & reversed date filter queries rejected
      const singleDateRes = await request(app)
        .get('/api/admin/finance/operating-expenses?startDate=2026-06-01')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(singleDateRes.status).toBe(400);

      const reversedDateRes = await request(app)
        .get('/api/admin/finance/operating-expenses?startDate=2026-06-20&endDate=2026-06-01')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(reversedDateRes.status).toBe(400);
    });
  });

  describe('3. CRUD, Recurring Projections, Cancellation, Date Filtering & Net Operating Result', () => {
    let monthlyId = '';
    let quarterlyId = '';
    let annualId = '';
    let oneTimeId = '';

    it('creates Monthly, Quarterly, Annually, and One-time expenses and computes exact projections', async () => {
      // Monthly: $25.00 -> $300.00/yr
      const mRes = await request(app)
        .post('/api/admin/finance/operating-expenses')
        .set('Authorization', `Bearer ${verifiedAdminToken}`)
        .send({
          name: `Render Web Service ${runTag}`,
          category: OperatingExpenseCategory.HOSTING,
          amountInCents: 2500,
          frequency: OperatingExpenseFrequency.MONTHLY,
          paymentDate: '2026-05-10',
          description: 'Production web & worker instances',
        });
      expect(mRes.status).toBe(201);
      expect(mRes.headers['cache-control']).toBe('no-store');
      expect(mRes.body.data.annualEquivalentInCents).toBe(30000);
      expect(mRes.body.data.monthlyEquivalentInCents).toBe(2500);
      monthlyId = mRes.body.data.id;
      createdExpenseIds.push(monthlyId);

      // Quarterly: $60.00 -> $240.00/yr ($20.00/mo)
      const qRes = await request(app)
        .post('/api/admin/finance/operating-expenses')
        .set('Authorization', `Bearer ${verifiedAdminToken}`)
        .send({
          name: `Resend Email Plan ${runTag}`,
          category: OperatingExpenseCategory.EMAIL,
          amountInCents: 6000,
          frequency: OperatingExpenseFrequency.QUARTERLY,
          paymentDate: '2026-06-01',
        });
      expect(qRes.status).toBe(201);
      expect(qRes.body.data.annualEquivalentInCents).toBe(24000);
      expect(qRes.body.data.monthlyEquivalentInCents).toBe(2000);
      quarterlyId = qRes.body.data.id;
      createdExpenseIds.push(quarterlyId);

      // Annually: $120.00 -> $120.00/yr ($10.00/mo)
      const aRes = await request(app)
        .post('/api/admin/finance/operating-expenses')
        .set('Authorization', `Bearer ${verifiedAdminToken}`)
        .send({
          name: `outside.vip Domain ${runTag}`,
          category: OperatingExpenseCategory.DOMAIN,
          amountInCents: 12000,
          frequency: OperatingExpenseFrequency.ANNUALLY,
          paymentDate: '2026-06-15',
        });
      expect(aRes.status).toBe(201);
      expect(aRes.body.data.annualEquivalentInCents).toBe(12000);
      expect(aRes.body.data.monthlyEquivalentInCents).toBe(1000);
      annualId = aRes.body.data.id;
      createdExpenseIds.push(annualId);

      // One-time: $50.00 -> $0 recurring projection
      const oRes = await request(app)
        .post('/api/admin/finance/operating-expenses')
        .set('Authorization', `Bearer ${verifiedAdminToken}`)
        .send({
          name: `Legal Review ${runTag}`,
          category: OperatingExpenseCategory.PROFESSIONAL_SERVICES,
          amountInCents: 5000,
          frequency: OperatingExpenseFrequency.ONE_TIME,
          paymentDate: '2026-06-20',
          description: 'Terms & Privacy review',
        });
      expect(oRes.status).toBe(201);
      expect(oRes.body.data.annualEquivalentInCents).toBe(0);
      expect(oRes.body.data.monthlyEquivalentInCents).toBe(0);
      oneTimeId = oRes.body.data.id;
      createdExpenseIds.push(oneTimeId);

      // Verify combined totals:
      // Actual recorded delta: 2500 + 6000 + 12000 + 5000 = 25500 ($255.00)
      // One-time delta: 5000 ($50.00)
      // Active recurring annual delta: 30000 + 24000 + 12000 = 66000 ($660.00/yr)
      // Active recurring monthly: Math.round((baselineAnnual + 66000) / 12)
      const listRes = await request(app)
        .get('/api/admin/finance/operating-expenses')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(listRes.status).toBe(200);
      const { summary, netOperatingResult } = listRes.body.data;

      expect(summary.totalExpensesRecordedInCents - baselineSummary.totalExpensesRecordedInCents).toBe(
        25500
      );
      expect(summary.oneTimeExpensesInCents - baselineSummary.oneTimeExpensesInCents).toBe(5000);
      expect(
        summary.annualRecurringExpensesInCents - baselineSummary.annualRecurringExpensesInCents
      ).toBe(66000);
      expect(summary.monthlyRecurringExpensesInCents).toBe(
        Math.round(summary.annualRecurringExpensesInCents / 12)
      );
      expect(summary.activeRecurringCount - baselineSummary.activeRecurringCount).toBe(3);

      // Revenue After Recorded Expenses = Outside.vip All-time Net Fee Revenue - Total Expenses Recorded
      expect(netOperatingResult.outsideVipAllTimeNetFeeRevenueInCents).toBe(
        baselineOutsideVipNetRevenue
      );
      expect(netOperatingResult.totalExpensesRecordedInCents).toBe(
        summary.totalExpensesRecordedInCents
      );
      expect(netOperatingResult.revenueAfterRecordedExpensesInCents).toBe(
        netOperatingResult.outsideVipAllTimeNetFeeRevenueInCents -
          summary.totalExpensesRecordedInCents
      );
    });

    it('excludes cancelled recurring subscriptions from projected costs while preserving recorded totals, and restores on reactivation', async () => {
      // Cancel the $25.00/month Render subscription
      const cancelRes = await request(app)
        .patch(`/api/admin/finance/operating-expenses/${monthlyId}`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`)
        .send({ status: OperatingExpenseStatus.CANCELLED });

      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.data.status).toBe(OperatingExpenseStatus.CANCELLED);
      expect(cancelRes.body.data.annualEquivalentInCents).toBe(0);
      expect(cancelRes.body.data.monthlyEquivalentInCents).toBe(0);

      const afterCancel = await request(app)
        .get('/api/admin/finance/operating-expenses')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      // Total recorded stays +25500, but annual recurring drops by 30000 -> +36000
      expect(
        afterCancel.body.data.summary.totalExpensesRecordedInCents -
          baselineSummary.totalExpensesRecordedInCents
      ).toBe(25500);
      expect(
        afterCancel.body.data.summary.annualRecurringExpensesInCents -
          baselineSummary.annualRecurringExpensesInCents
      ).toBe(36000);
      expect(
        afterCancel.body.data.summary.activeRecurringCount - baselineSummary.activeRecurringCount
      ).toBe(2);
      expect(
        afterCancel.body.data.summary.cancelledRecurringCount -
          baselineSummary.cancelledRecurringCount
      ).toBe(1);

      // Reactivate and update amount to $30.00/mo ($360.00/yr)
      const reactivateRes = await request(app)
        .patch(`/api/admin/finance/operating-expenses/${monthlyId}`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`)
        .send({
          status: OperatingExpenseStatus.ACTIVE,
          amountInCents: 3000,
          name: `Render Pro ${runTag}`,
        });

      expect(reactivateRes.status).toBe(200);
      expect(reactivateRes.body.data.status).toBe(OperatingExpenseStatus.ACTIVE);
      expect(reactivateRes.body.data.name).toBe(`Render Pro ${runTag}`);
      expect(reactivateRes.body.data.annualEquivalentInCents).toBe(36000);

      const afterReactivate = await request(app)
        .get('/api/admin/finance/operating-expenses')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      // Total recorded increased by +500 -> +26000; annual recurring is 36000 + 24000 + 12000 = +72000
      expect(
        afterReactivate.body.data.summary.totalExpensesRecordedInCents -
          baselineSummary.totalExpensesRecordedInCents
      ).toBe(26000);
      expect(
        afterReactivate.body.data.summary.annualRecurringExpensesInCents -
          baselineSummary.annualRecurringExpensesInCents
      ).toBe(72000);
    });

    it('filters expenses accurately by category, status, and payment date range', async () => {
      // Date filter: 2026-06-01 to 2026-06-18 should include Quarterly (Jun 1) and Annual (Jun 15),
      // excluding Monthly (May 10) and One-time (Jun 20)
      const dateRes = await request(app)
        .get('/api/admin/finance/operating-expenses?startDate=2026-06-01&endDate=2026-06-18')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(dateRes.status).toBe(200);
      expect(dateRes.body.data.filter.isFiltered).toBe(true);
      const returnedIds = dateRes.body.data.expenses.map((e: any) => e.id);
      expect(returnedIds).toContain(quarterlyId);
      expect(returnedIds).toContain(annualId);
      expect(returnedIds).not.toContain(monthlyId);
      expect(returnedIds).not.toContain(oneTimeId);

      // Category filter: EMAIL
      const catRes = await request(app)
        .get('/api/admin/finance/operating-expenses?category=EMAIL')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(catRes.status).toBe(200);
      expect(catRes.body.data.expenses.every((e: any) => e.category === 'EMAIL')).toBe(true);
      expect(catRes.body.data.expenses.some((e: any) => e.id === quarterlyId)).toBe(true);
    });

    it('deletes an expense and returns 404 for unknown expense IDs', async () => {
      const delRes = await request(app)
        .delete(`/api/admin/finance/operating-expenses/${oneTimeId}`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      expect(delRes.status).toBe(200);
      expect(delRes.body.data).toEqual({ deleted: true, id: oneTimeId });

      // Deleting again returns 404
      const missingRes = await request(app)
        .delete(`/api/admin/finance/operating-expenses/${oneTimeId}`)
        .set('Authorization', `Bearer ${verifiedAdminToken}`);
      expect(missingRes.status).toBe(404);

      const listAfterDelete = await request(app)
        .get('/api/admin/finance/operating-expenses')
        .set('Authorization', `Bearer ${verifiedAdminToken}`);

      // One-time delta returns to 0; total recorded delta drops from 26000 to 21000
      expect(
        listAfterDelete.body.data.summary.oneTimeExpensesInCents -
          baselineSummary.oneTimeExpensesInCents
      ).toBe(0);
      expect(
        listAfterDelete.body.data.summary.totalExpensesRecordedInCents -
          baselineSummary.totalExpensesRecordedInCents
      ).toBe(21000);
    });
  });

  describe('4. Existing Admin Finance & Stripe Treasury Remain Unchanged', () => {
    it('keeps GET /api/admin/finance and GET /api/admin/finance/stripe-platform-balance consistent and unaffected', async () => {
      vi.spyOn(stripe.balance, 'retrieve').mockResolvedValue({
        available: [{ amount: 150000, currency: 'usd' }],
        pending: [{ amount: 25000, currency: 'usd' }],
      } as any);
      vi.spyOn(stripe.payouts, 'list').mockResolvedValue({
        has_more: false,
        data: [],
      } as any);
      await getRedisClient().del(STRIPE_PLATFORM_BALANCE_CACHE_KEY);

      const [financeRes, treasuryRes, expensesRes] = await Promise.all([
        request(app)
          .get('/api/admin/finance')
          .set('Authorization', `Bearer ${verifiedAdminToken}`),
        request(app)
          .get('/api/admin/finance/stripe-platform-balance')
          .set('Authorization', `Bearer ${verifiedAdminToken}`),
        request(app)
          .get('/api/admin/finance/operating-expenses')
          .set('Authorization', `Bearer ${verifiedAdminToken}`),
      ]);

      expect(financeRes.status).toBe(200);
      expect(treasuryRes.status).toBe(200);
      expect(expensesRes.status).toBe(200);

      const usdFinance = financeRes.body.data.currencies.find((c: any) => c.currency === 'USD');
      const expectedNetFee = usdFinance
        ? usdFinance.platformRevenue.outsideVipNetFeeRevenueInCents
        : 0;

      // Outside.vip Net Fee Revenue stays identical across all three endpoints
      expect(treasuryRes.body.data.outsideVip.outsideVipNetFeeRevenueInCents).toBe(expectedNetFee);
      expect(
        expensesRes.body.data.netOperatingResult.outsideVipAllTimeNetFeeRevenueInCents
      ).toBe(expectedNetFee);
    });
  });
});
