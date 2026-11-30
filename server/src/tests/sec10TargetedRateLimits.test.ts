import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import request from 'supertest';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import {
  AccountStatus,
  EventStatus,
  OrderStatus,
  PaymentProvider,
  ReservationStatus,
  Role,
  TicketStatus,
  TicketTierStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { stripe } from '../lib/stripe.js';
import * as redisModule from '../lib/redis.js';
import { createSession } from '../lib/session.service.js';
import {
  REGISTER_EMAIL_MAX,
  REGISTER_IP_BURST_MAX,
  resetVerificationRateLimits,
} from '../modules/auth/auth.controller.js';
import {
  PAID_CHECKOUT_HOLD_ANON_EMAIL_MAX,
  PAID_CHECKOUT_HOLD_ANON_IP_MAX,
  PAID_CHECKOUT_HOLD_AUTH_USER_MAX,
  resetCheckoutRateLimits,
} from '../modules/checkout/checkout.service.js';
import {
  TICKET_PDF_RENDER_AUTH_USER_MAX,
  TICKET_PDF_RENDER_GUEST_ORDER_MAX,
  resetTicketPdfRateLimits,
} from '../modules/orders/orders.controller.js';
import * as ticketPdfService from '../modules/orders/ticketPdf.service.js';

describe('SEC-10 Targeted Rate Limiting (Registration, Paid Checkout Holds, Ticket PDF)', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];

  let userA: { id: string; email: string; name: string };
  let userB: { id: string; email: string; name: string };
  let userASession: { rawCookieValue: string; csrfToken: string };
  let userBSession: { rawCookieValue: string; csrfToken: string };

  let testEventId: string;
  let paidTierId: string;

  let orderAId: string;
  let orderANumber: string;
  let orderAToken: string;
  let ticketAId: string;

  let orderBId: string;
  let orderBNumber: string;
  let orderBToken: string;

  beforeAll(async () => {
    const suffix = nanoid(8).toLowerCase();

    userA = await prisma.user.create({
      data: {
        email: `sec10_user_a_${suffix}@example.com`,
        name: 'SEC10 Buyer A',
        role: Role.ATTENDEE,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        passwordHash: await bcrypt.hash('OutsideStrong2026!', 4),
      },
      select: { id: true, email: true, name: true },
    });
    createdUserIds.push(userA.id);

    userB = await prisma.user.create({
      data: {
        email: `sec10_user_b_${suffix}@example.com`,
        name: 'SEC10 Buyer B',
        role: Role.ATTENDEE,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        passwordHash: await bcrypt.hash('OutsideStrong2026!', 4),
      },
      select: { id: true, email: true, name: true },
    });
    createdUserIds.push(userB.id);

    userASession = await createSession({
      userId: userA.id,
      sessionVersion: 0,
      ipAddress: '198.51.100.10',
      userAgent: 'sec10-test-agent',
    });
    userBSession = await createSession({
      userId: userB.id,
      sessionVersion: 0,
      ipAddress: '198.51.100.11',
      userAgent: 'sec10-test-agent',
    });

    const startAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 4 * 60 * 60 * 1000);
    const event = await prisma.event.create({
      data: {
        organizerId: userA.id,
        title: `SEC10 Rate Limit Event ${suffix}`,
        slug: `sec10-rate-limit-${suffix}`,
        description: 'SEC-10 verification event',
        startAt,
        endAt,
        venueName: 'SEC-10 Venue',
        venueAddress: '123 SEC-10 Test St',
        city: 'New York',
        country: 'US',
        coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
        status: EventStatus.PUBLISHED,
        ticketTiers: {
          create: {
            name: 'SEC10 Paid GA',
            priceInCents: 2500,
            currency: 'USD',
            totalCapacity: 500,
            soldQuantity: 0,
            reservedQuantity: 0,
            minPerOrder: 1,
            maxPerOrder: 10,
            status: TicketTierStatus.ACTIVE,
          },
        },
      },
      include: { ticketTiers: true },
    });
    testEventId = event.id;
    paidTierId = event.ticketTiers[0].id;
    createdEventIds.push(testEventId);

    const createPaidCompletedOrder = async (ownerId: string, customerEmail: string, orderSuffix: string) => {
      const orderNum = `OUT-2026-SEC10-${orderSuffix}`;
      const accessToken = `oat_sec10_${nanoid(24)}`;
      const created = await prisma.order.create({
        data: {
          orderNumber: orderNum,
          userId: ownerId,
          eventId: testEventId,
          status: OrderStatus.COMPLETED,
          paymentProvider: PaymentProvider.STRIPE,
          paymentReference: `pi_sec10_seed_${nanoid(12)}`,
          customerEmail,
          customerName: 'SEC10 Ticket Holder',
          totalInCents: 2500,
          currency: 'USD',
          platformFeeInCents: 250,
          organizerNetInCents: 2250,
          orderAccessToken: accessToken,
          idempotencyKey: `idem_sec10_${nanoid(12)}`,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
          items: {
            create: {
              ticketTierId: paidTierId,
              quantity: 1,
              unitPriceInCents: 2500,
              subtotalInCents: 2500,
            },
          },
          tickets: {
            create: {
              eventId: testEventId,
              ticketTierId: paidTierId,
              ticketToken: `tkt_sec_${nanoid(24)}`,
              attendeeName: 'SEC10 Ticket Holder',
              attendeeEmail: customerEmail,
              status: TicketStatus.ISSUED,
            },
          },
        },
        include: { tickets: true },
      });
      createdOrderIds.push(created.id);
      return created;
    };

    const orderA = await createPaidCompletedOrder(userA.id, userA.email, `A-${suffix}`);
    orderAId = orderA.id;
    orderANumber = orderA.orderNumber;
    orderAToken = orderA.orderAccessToken!;
    ticketAId = orderA.tickets[0].id;

    const orderB = await createPaidCompletedOrder(userB.id, userB.email, `B-${suffix}`);
    orderBId = orderB.id;
    orderBNumber = orderB.orderNumber;
    orderBToken = orderB.orderAccessToken!;
  });

  beforeEach(async () => {
    process.env.NODE_ENV = originalNodeEnv;
    await resetVerificationRateLimits();
    await resetCheckoutRateLimits();
    await resetTicketPdfRateLimits();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdOrderIds.length > 0) {
      await prisma.ticket.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => {});
      await prisma.ticketReservation.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => {});
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => {});
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }).catch(() => {});
    }
    if (createdEventIds.length > 0) {
      await prisma.ticketReservation.deleteMany({ where: { ticketTier: { eventId: { in: createdEventIds } } } }).catch(() => {});
      await prisma.orderItem.deleteMany({ where: { ticketTier: { eventId: { in: createdEventIds } } } }).catch(() => {});
      await prisma.order.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } }).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
    }
  });

  describe('1. User Registration Rate Limiting (POST /api/auth/register)', () => {
    it('allows registrations within limits and rejects bursts exceeding IP limit with 429 + Retry-After before bcrypt/DB', async () => {
      const testIp = '203.0.113.41';
      const otherIp = '203.0.113.42';

      // Exhaust IP burst limit cleanly (distinct emails)
      for (let i = 0; i < REGISTER_IP_BURST_MAX; i++) {
        const email = `sec10_reg_burst_${i}_${nanoid(6).toLowerCase()}@example.com`;
        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', testIp)
          .send({
            email,
            password: 'OutsideStrong2026!',
            name: `SEC10 Burst ${i}`,
          });
        expect(res.status).toBe(201);
        if (res.body.data?.user?.id) {
          createdUserIds.push(res.body.data.user.id);
        }
      }

      const userCountBeforeBlocked = await prisma.user.count();
      const bcryptSpy = vi.spyOn(bcrypt, 'hash');

      const blockedRes = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', testIp)
        .send({
          email: `sec10_reg_over_${nanoid(6).toLowerCase()}@example.com`,
          password: 'OutsideStrong2026!',
          name: 'Blocked User',
        });

      expect(blockedRes.status).toBe(429);
      expect(blockedRes.body.error.code).toBe('REGISTER_RATE_LIMIT');
      expect(Number(blockedRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(bcryptSpy).not.toHaveBeenCalled();
      expect(await prisma.user.count()).toBe(userCountBeforeBlocked);
      bcryptSpy.mockRestore();

      // Another IP remains unaffected
      const otherIpEmail = `sec10_reg_other_${nanoid(6).toLowerCase()}@example.com`;
      const otherRes = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', otherIp)
        .send({
          email: otherIpEmail,
          password: 'OutsideStrong2026!',
          name: 'Other IP User',
        });
      expect(otherRes.status).toBe(201);
      if (otherRes.body.data?.user?.id) {
        createdUserIds.push(otherRes.body.data.user.id);
      }
    });

    it('enforces normalized-email limit across rotating IPs without leaking whether the email is already registered', async () => {
      const existingTargetEmail = userA.email;
      const freshTargetEmail = `sec10_fresh_${nanoid(6).toLowerCase()}@example.com`;

      // Probe existing email from rotating IPs up to REGISTER_EMAIL_MAX -> uniform 409 then 429
      for (let i = 0; i < REGISTER_EMAIL_MAX; i++) {
        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', `198.51.100.${20 + i}`)
          .send({
            email: i % 2 === 0 ? existingTargetEmail : existingTargetEmail.toUpperCase(),
            password: 'OutsideStrong2026!',
            name: 'Probe Existing',
          });
        expect(res.status).toBe(409);
      }

      const userCountBeforeEmailOver = await prisma.user.count();
      const bcryptSpy = vi.spyOn(bcrypt, 'hash');

      const existingOver = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.90')
        .send({
          email: existingTargetEmail,
          password: 'OutsideStrong2026!',
          name: 'Probe Existing Over',
        });

      expect(existingOver.status).toBe(429);
      expect(existingOver.body.error.code).toBe('REGISTER_RATE_LIMIT');
      expect(Number(existingOver.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(bcryptSpy).not.toHaveBeenCalled();
      expect(await prisma.user.count()).toBe(userCountBeforeEmailOver);
      bcryptSpy.mockRestore();

      // Exhaust fresh email (first registers 201, subsequent collide 409) across rotating IPs,
      // then verify identical 429 response (no 409 vs 429 discrepancy).
      for (let i = 0; i < REGISTER_EMAIL_MAX; i++) {
        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', `198.51.100.${100 + i}`)
          .send({
            email: freshTargetEmail,
            password: 'OutsideStrong2026!',
            name: 'Fresh Target',
          });
        expect(res.status).toBe(i === 0 ? 201 : 409);
        if (res.body.data?.user?.id) {
          createdUserIds.push(res.body.data.user.id);
        }
      }

      const freshOver = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.199')
        .send({
          email: freshTargetEmail,
          password: 'OutsideStrong2026!',
          name: 'Fresh Target Over',
        });

      expect(freshOver.status).toBe(429);
      expect(freshOver.body.error.code).toBe(existingOver.body.error.code);
      expect(freshOver.body.error.message).toBe(existingOver.body.error.message);
    });

    it('enforces atomic IP burst limit under concurrent registration flood and fails closed (503) if production Redis is unavailable', async () => {
      const concurrentIp = '203.0.113.77';
      const totalConcurrent = REGISTER_IP_BURST_MAX + 4;

      const results = await Promise.all(
        Array.from({ length: totalConcurrent }, (_, idx) =>
          request(app)
            .post('/api/auth/register')
            .set('X-Forwarded-For', concurrentIp)
            .send({
              email: `sec10_conc_${idx}_${nanoid(6).toLowerCase()}@example.com`,
              password: 'OutsideStrong2026!',
              name: `Concurrent ${idx}`,
            })
        )
      );

      const created = results.filter((r) => r.status === 201);
      const limited = results.filter((r) => r.status === 429);
      for (const r of created) {
        if (r.body.data?.user?.id) createdUserIds.push(r.body.data.user.id);
      }

      expect(created.length).toBe(REGISTER_IP_BURST_MAX);
      expect(limited.length).toBe(4);
      for (const r of limited) {
        expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      }

      // Production fail-closed when Redis is unavailable
      process.env.NODE_ENV = 'production';
      vi.spyOn(redisModule, 'getRedisClient').mockImplementationOnce(() => {
        throw new Error('REDIS_URL is required in production');
      });

      const failClosedRes = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '203.0.113.88')
        .send({
          email: `sec10_redis_down_${nanoid(6).toLowerCase()}@example.com`,
          password: 'OutsideStrong2026!',
          name: 'Redis Down User',
        });

      expect(failClosedRes.status).toBe(503);
      expect(failClosedRes.body.error.code).toBe('AUTH_STORE_UNAVAILABLE');
    });
  });

  describe('2. Paid Checkout & Inventory Hold Rate Limiting (POST /api/checkout/create-session)', () => {
    it('enforces authenticated user paid hold limits, isolates users, preserves idempotent replay, and stops inventory hold exhaustion', async () => {
      const stripeCreateSpy = vi
        .spyOn(stripe.paymentIntents, 'create')
        .mockImplementation(async (params: any) => ({
          id: `pi_sec10_${nanoid(12)}`,
          client_secret: `pi_sec10_${nanoid(12)}_secret`,
          amount: params.amount,
          currency: params.currency,
          status: 'requires_payment_method',
        }) as any);

      const stripeRetrieveSpy = vi
        .spyOn(stripe.paymentIntents, 'retrieve')
        .mockImplementation(async (id: string) => ({
          id,
          client_secret: `${id}_secret`,
          status: 'requires_payment_method',
        }) as any);

      const firstIdemKey = `sec10_idem_auth_${nanoid(10)}`;
      let firstOrderPayload: any = null;
      let firstOrderExpiresAt = '';

      for (let i = 0; i < PAID_CHECKOUT_HOLD_AUTH_USER_MAX; i++) {
        const idemKey = i === 0 ? firstIdemKey : `sec10_idem_auth_${i}_${nanoid(8)}`;
        const payload = {
          eventId: testEventId,
          items: [{ ticketTierId: paidTierId, quantity: 1 }],
          customerEmail: userA.email,
          customerName: userA.name,
          customerPhone: '+15551234567',
          idempotencyKey: idemKey,
        };
        if (i === 0) firstOrderPayload = payload;

        const res = await request(app)
          .post('/api/checkout/create-session')
          .set('X-Forwarded-For', `198.51.100.${30 + i}`)
          .set('Cookie', `__Host-outside_sid=${userASession.rawCookieValue}`)
          .set('x-csrf-token', userASession.csrfToken)
          .send(payload);

        expect(res.status).toBe(201);
        if (i === 0) {
          firstOrderExpiresAt = res.body.data.expiresAt;
        }
        const createdOrder = await prisma.order.findUnique({
          where: { orderNumber: res.body.data.orderNumber },
          select: { id: true },
        });
        if (createdOrder) createdOrderIds.push(createdOrder.id);
      }

      const tierBeforeBlocked = await prisma.ticketTier.findUnique({
        where: { id: paidTierId },
        select: { reservedQuantity: true },
      });
      const stripeCallsBeforeBlocked = stripeCreateSpy.mock.calls.length;

      // User A exceeds paid checkout hold limit -> 429 + Retry-After, zero new reservations or Stripe PIs
      const blockedRes = await request(app)
        .post('/api/checkout/create-session')
        .set('X-Forwarded-For', '198.51.100.77')
        .set('Cookie', `__Host-outside_sid=${userASession.rawCookieValue}`)
        .set('x-csrf-token', userASession.csrfToken)
        .send({
          eventId: testEventId,
          items: [{ ticketTierId: paidTierId, quantity: 1 }],
          customerEmail: userA.email,
          customerName: userA.name,
          customerPhone: '+15551234567',
          idempotencyKey: `sec10_idem_blocked_${nanoid(8)}`,
        });

      expect(blockedRes.status).toBe(429);
      expect(blockedRes.body.error.code).toBe('CHECKOUT_RATE_LIMIT');
      expect(Number(blockedRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(stripeCreateSpy.mock.calls.length).toBe(stripeCallsBeforeBlocked);

      const tierAfterBlocked = await prisma.ticketTier.findUnique({
        where: { id: paidTierId },
        select: { reservedQuantity: true },
      });
      expect(tierAfterBlocked?.reservedQuantity).toBe(tierBeforeBlocked?.reservedQuantity);

      // Legitimate idempotent retry of User A's first order STILL succeeds without extending hold expiry
      const replayRes = await request(app)
        .post('/api/checkout/create-session')
        .set('X-Forwarded-For', '198.51.100.77')
        .set('Cookie', `__Host-outside_sid=${userASession.rawCookieValue}`)
        .set('x-csrf-token', userASession.csrfToken)
        .send(firstOrderPayload);

      expect(replayRes.status).toBe(201);
      expect(replayRes.body.data.expiresAt).toBe(firstOrderExpiresAt);
      expect(stripeRetrieveSpy).toHaveBeenCalled();
      expect(stripeCreateSpy.mock.calls.length).toBe(stripeCallsBeforeBlocked);

      // User B on the same network remains completely unaffected
      const userBRes = await request(app)
        .post('/api/checkout/create-session')
        .set('X-Forwarded-For', '198.51.100.77')
        .set('Cookie', `__Host-outside_sid=${userBSession.rawCookieValue}`)
        .set('x-csrf-token', userBSession.csrfToken)
        .send({
          eventId: testEventId,
          items: [{ ticketTierId: paidTierId, quantity: 1 }],
          customerEmail: userB.email,
          customerName: userB.name,
          customerPhone: '+15551234567',
          idempotencyKey: `sec10_idem_userb_${nanoid(8)}`,
        });
      expect(userBRes.status).toBe(201);
      const userBOrder = await prisma.order.findUnique({
        where: { orderNumber: userBRes.body.data.orderNumber },
        select: { id: true },
      });
      if (userBOrder) createdOrderIds.push(userBOrder.id);
    });

    it('enforces atomic anonymous IP and email paid checkout hold limits and fails closed (503) when Redis is unavailable', async () => {
      vi.spyOn(stripe.paymentIntents, 'create').mockImplementation(async (params: any) => ({
        id: `pi_sec10_anon_${nanoid(12)}`,
        client_secret: `pi_sec10_anon_${nanoid(12)}_secret`,
        amount: params.amount,
        currency: params.currency,
        status: 'requires_payment_method',
      }) as any);

      // Concurrent flood from single anonymous IP with distinct emails
      const floodIp = '203.0.113.120';
      const concurrentResults = await Promise.all(
        Array.from({ length: PAID_CHECKOUT_HOLD_ANON_IP_MAX + 3 }, (_, idx) =>
          request(app)
            .post('/api/checkout/create-session')
            .set('X-Forwarded-For', floodIp)
            .send({
              eventId: testEventId,
              items: [{ ticketTierId: paidTierId, quantity: 1 }],
              customerEmail: `sec10_anon_${idx}_${nanoid(5).toLowerCase()}@example.com`,
              customerName: `Anon Buyer ${idx}`,
              customerPhone: '+15551234567',
              idempotencyKey: `sec10_anon_conc_${idx}_${nanoid(8)}`,
            })
        )
      );

      const allowed = concurrentResults.filter((r) => r.status === 201);
      const throttled = concurrentResults.filter((r) => r.status === 429);
      for (const r of allowed) {
        const order = await prisma.order.findUnique({
          where: { orderNumber: r.body.data.orderNumber },
          select: { id: true },
        });
        if (order) createdOrderIds.push(order.id);
      }

      expect(allowed.length).toBe(PAID_CHECKOUT_HOLD_ANON_IP_MAX);
      expect(throttled.length).toBe(3);

      // Anonymous email limit across rotating IPs
      const targetAnonEmail = `sec10_target_anon_${nanoid(6).toLowerCase()}@example.com`;
      for (let i = 0; i < PAID_CHECKOUT_HOLD_ANON_EMAIL_MAX; i++) {
        const res = await request(app)
          .post('/api/checkout/create-session')
          .set('X-Forwarded-For', `203.0.113.${140 + i}`)
          .send({
            eventId: testEventId,
            items: [{ ticketTierId: paidTierId, quantity: 1 }],
            customerEmail: targetAnonEmail,
            customerName: 'Target Anon',
            customerPhone: '+15551234567',
            idempotencyKey: `sec10_anon_email_${i}_${nanoid(8)}`,
          });
        expect(res.status).toBe(201);
        const order = await prisma.order.findUnique({
          where: { orderNumber: res.body.data.orderNumber },
          select: { id: true },
        });
        if (order) createdOrderIds.push(order.id);
      }

      const anonEmailOver = await request(app)
        .post('/api/checkout/create-session')
        .set('X-Forwarded-For', '203.0.113.199')
        .send({
          eventId: testEventId,
          items: [{ ticketTierId: paidTierId, quantity: 1 }],
          customerEmail: targetAnonEmail,
          customerName: 'Target Anon',
          customerPhone: '+15551234567',
          idempotencyKey: `sec10_anon_email_over_${nanoid(8)}`,
        });
      expect(anonEmailOver.status).toBe(429);
      expect(Number(anonEmailOver.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // Production Redis failure -> 503 fail closed
      process.env.NODE_ENV = 'production';
      vi.spyOn(redisModule, 'getRedisClient').mockImplementationOnce(() => {
        throw new Error('REDIS_URL is required in production');
      });

      const failClosedCheckout = await request(app)
        .post('/api/checkout/create-session')
        .set('X-Forwarded-For', '203.0.113.210')
        .send({
          eventId: testEventId,
          items: [{ ticketTierId: paidTierId, quantity: 1 }],
          customerEmail: `sec10_prod_down_${nanoid(5).toLowerCase()}@example.com`,
          customerName: 'Prod Down',
          customerPhone: '+15551234567',
          idempotencyKey: `sec10_prod_down_${nanoid(8)}`,
        });

      expect(failClosedCheckout.status).toBe(503);
      expect(failClosedCheckout.body.error.code).toBe('AUTH_STORE_UNAVAILABLE');
    });
  });

  describe('3. Ticket PDF Rendering Rate Limiting', () => {
    it('preserves authorization, blocks render abuse per authenticated user before PDF generation, isolates User B, and keeps Cache-Control private/no-store', async () => {
      const pdfSpy = vi
        .spyOn(ticketPdfService, 'generateTicketsPdf')
        .mockResolvedValue(Buffer.from('%PDF-1.4\n%SEC10-MOCK\n', 'ascii'));

      // Unauthorized probe fails 403 and does NOT consume User A's render quota
      const unauthRes = await request(app)
        .get(`/api/orders/${orderANumber}/tickets/pdf`)
        .set('X-Forwarded-For', '198.51.100.210')
        .set('Cookie', `__Host-outside_sid=${userBSession.rawCookieValue}`)
        .query({ token: 'oat_wrong' });
      expect(unauthRes.status).toBe(403);
      expect(pdfSpy).not.toHaveBeenCalled();

      for (let i = 0; i < TICKET_PDF_RENDER_AUTH_USER_MAX; i++) {
        const endpoint =
          i % 2 === 0
            ? `/api/orders/${orderANumber}/tickets/pdf`
            : `/api/orders/${orderANumber}/tickets/${ticketAId}/pdf`;
        const res = await request(app)
          .get(endpoint)
          .set('X-Forwarded-For', '198.51.100.211')
          .set('Cookie', `__Host-outside_sid=${userASession.rawCookieValue}`);

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toBe('application/pdf');
        expect(res.headers['cache-control']).toContain('no-store');
        expect(res.headers['cache-control']).toContain('private');
      }
      expect(pdfSpy).toHaveBeenCalledTimes(TICKET_PDF_RENDER_AUTH_USER_MAX);

      // Next render for User A fails 429 BEFORE generateTicketsPdf runs
      const overRes = await request(app)
        .get(`/api/orders/${orderANumber}/tickets/pdf`)
        .set('X-Forwarded-For', '198.51.100.211')
        .set('Cookie', `__Host-outside_sid=${userASession.rawCookieValue}`);

      expect(overRes.status).toBe(429);
      expect(overRes.body.error.code).toBe('TICKET_PDF_RATE_LIMIT');
      expect(Number(overRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(pdfSpy).toHaveBeenCalledTimes(TICKET_PDF_RENDER_AUTH_USER_MAX);

      // User B downloading their own order on the same IP remains unaffected
      const userBRes = await request(app)
        .get(`/api/orders/${orderBNumber}/tickets/pdf`)
        .set('X-Forwarded-For', '198.51.100.211')
        .set('Cookie', `__Host-outside_sid=${userBSession.rawCookieValue}`);
      expect(userBRes.status).toBe(200);
      expect(pdfSpy).toHaveBeenCalledTimes(TICKET_PDF_RENDER_AUTH_USER_MAX + 1);
    });

    it('enforces guest order-scoped render limits atomically under concurrency, isolates orders, and fails closed (503) if Redis errors', async () => {
      const pdfSpy = vi
        .spyOn(ticketPdfService, 'generateTicketsPdf')
        .mockResolvedValue(Buffer.from('%PDF-1.4\n%SEC10-MOCK\n', 'ascii'));

      const concurrentGuest = await Promise.all(
        Array.from({ length: TICKET_PDF_RENDER_GUEST_ORDER_MAX + 4 }, () =>
          request(app)
            .get(`/api/orders/${orderANumber}/tickets/pdf`)
            .set('X-Forwarded-For', '203.0.113.220')
            .query({ token: orderAToken })
        )
      );

      const okResponses = concurrentGuest.filter((r) => r.status === 200);
      const limitedResponses = concurrentGuest.filter((r) => r.status === 429);

      expect(okResponses.length).toBe(TICKET_PDF_RENDER_GUEST_ORDER_MAX);
      expect(limitedResponses.length).toBe(4);
      expect(pdfSpy).toHaveBeenCalledTimes(TICKET_PDF_RENDER_GUEST_ORDER_MAX);
      for (const r of limitedResponses) {
        expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      }

      // A different guest order with its own valid token still downloads cleanly
      const orderBRes = await request(app)
        .get(`/api/orders/${orderBNumber}/tickets/pdf`)
        .set('X-Forwarded-For', '203.0.113.221')
        .query({ token: orderBToken });
      expect(orderBRes.status).toBe(200);
      expect(pdfSpy).toHaveBeenCalledTimes(TICKET_PDF_RENDER_GUEST_ORDER_MAX + 1);

      // Production Redis outage fails closed (503) before PDF rendering
      process.env.NODE_ENV = 'production';
      vi.spyOn(redisModule, 'getRedisClient').mockReturnValueOnce({
        consumeSlidingWindowRateLimit: vi.fn().mockRejectedValue(new Error('Redis ECONNREFUSED')),
      } as any);

      const redisFailPdf = await request(app)
        .get(`/api/orders/${orderBNumber}/tickets/pdf`)
        .set('X-Forwarded-For', '203.0.113.222')
        .query({ token: orderBToken });

      expect(redisFailPdf.status).toBe(503);
      expect(redisFailPdf.body.error.code).toBe('AUTH_STORE_UNAVAILABLE');
      expect(pdfSpy).toHaveBeenCalledTimes(TICKET_PDF_RENDER_GUEST_ORDER_MAX + 1);
    });
  });
});
