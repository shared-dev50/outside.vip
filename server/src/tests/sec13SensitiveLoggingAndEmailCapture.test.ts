import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Writable } from 'stream';
import { nanoid } from 'nanoid';
import { EmailOutboxStatus, EmailOutboxType, Role } from '@prisma/client';
import { createHttpRequestLogger } from '../app.js';
import { prisma } from '../db/prisma.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { sanitizeUrlForLog, redactLogString, summarizeSafeErrorForLog } from '../utils/logRedaction.js';
import {
  MAX_CAPTURED_EMAILS,
  getLatestPasswordResetEmail,
  getLatestVerificationEmail,
  resetEmailServiceTestOptions,
  resetSentOrderConfirmationEmails,
  resetSentPasswordResetEmails,
  resetSentVerificationEmails,
  sanitizeEmailLogMessage,
  sendPasswordResetEmail,
  sendVerificationOtpEmail,
  sentOrderConfirmationEmails,
  sentPasswordResetEmails,
  sentVerificationEmails,
} from '../lib/email.service.js';
import {
  MAX_CAPTURED_WAITLIST_EMAILS,
  resetSentWaitlistEmails,
  sendWaitlistOfferEmail,
  sentWaitlistEmails,
} from '../modules/waitlist/waitlistEmail.service.js';
import {
  MAX_CAPTURED_AUDIT_LOGS,
  recordAdminAuditLog,
  recordedAdminAuditLogs,
  resetRecordedAdminAuditLogs,
} from '../lib/auditLogger.js';
import { requestPasswordReset } from '../modules/auth/passwordReset.service.js';

describe('SEC-13: Sensitive Token Logging & Production Email Capture Remediation', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalResendKey = process.env.RESEND_API_KEY;
  const originalAllowMemRedis = process.env.ALLOW_MEMORY_REDIS_IN_TEST;
  const createdUserIds: string[] = [];
  const createdUserEmails: string[] = [];

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env.NODE_ENV = originalNodeEnv;
    if (originalResendKey === undefined) {
      delete process.env.RESEND_API_KEY;
    } else {
      process.env.RESEND_API_KEY = originalResendKey;
    }
    if (originalAllowMemRedis === undefined) {
      delete process.env.ALLOW_MEMORY_REDIS_IN_TEST;
    } else {
      process.env.ALLOW_MEMORY_REDIS_IN_TEST = originalAllowMemRedis;
    }
    resetEmailServiceTestOptions();
    resetSentVerificationEmails();
    resetSentPasswordResetEmails();
    resetSentOrderConfirmationEmails();
    resetSentWaitlistEmails();
    resetRecordedAdminAuditLogs();
  });

  afterAll(async () => {
    if (createdUserEmails.length > 0) {
      await prisma.emailOutbox.deleteMany({
        where: { recipientEmail: { in: createdUserEmails } },
      }).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await prisma.passwordResetToken.deleteMany({
        where: { userId: { in: createdUserIds } },
      }).catch(() => {});
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      }).catch(() => {});
    }
  });

  describe('1. Request URL & Log Redaction', () => {
    it('redacts sensitive query parameters and token-bearing path segments while preserving safe URL metadata', () => {
      expect(
        sanitizeUrlForLog('/api/orders/OUT-1001?token=oat_secret123456&page=2')
      ).toBe('/api/orders/OUT-1001?token=[REDACTED]&page=2');

      expect(
        sanitizeUrlForLog('/events/midnight-set?offerToken=wlot_secret999&ref=share')
      ).toBe('/events/midnight-set?offerToken=[REDACTED]&ref=share');

      expect(
        sanitizeUrlForLog('/api/staff/invitations/staff_tok_secret987/verify-otp')
      ).toBe('/api/staff/invitations/[REDACTED]/verify-otp');

      expect(
        sanitizeUrlForLog('/api/team/invitations/team_tok_secret654/accept')
      ).toBe('/api/team/invitations/[REDACTED]/accept');

      expect(
        sanitizeUrlForLog('/api/waitlist/offers/wlot_pathsecret321/decline')
      ).toBe('/api/waitlist/offers/[REDACTED]/decline');

      // Non-token lookup paths remain clear for diagnostics
      expect(sanitizeUrlForLog('/api/events?city=Nairobi&limit=12')).toBe(
        '/api/events?city=Nairobi&limit=12'
      );
    });

    it('redacts bearer tokens, cookies, API keys, and query/path secrets from log strings', () => {
      const bearerSecret = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sigvalue123';
      const raw = [
        `Authorization: Bearer ${bearerSecret}`,
        'Cookie: __Host-outside_sid=sess123.secret456; other=ok',
        'x-event-access-token: evt_acc_secret777',
        'key=re_fakeKey123456789',
        'url=https://outside.vip/orders/OUT-1?token=oat_secret999999',
        'waitlist=wlot_secret888888',
      ].join(' | ');

      const clean = redactLogString(raw);
      expect(clean).not.toContain(bearerSecret);
      expect(clean).not.toContain('sess123.secret456');
      expect(clean).not.toContain('evt_acc_secret777');
      expect(clean).not.toContain('re_fakeKey123456789');
      expect(clean).not.toContain('oat_secret999999');
      expect(clean).not.toContain('wlot_secret888888');
      expect(clean).toContain('[REDACTED]');

      const emailSanitized = sanitizeEmailLogMessage(
        'Failed calling https://outside.vip/reset-password?token=rst_secret000&offerToken=wlot_111 with Bearer abcdef12345'
      );
      expect(emailSanitized).not.toContain('rst_secret000');
      expect(emailSanitized).not.toContain('wlot_111');
      expect(emailSanitized).not.toContain('abcdef12345');
    });

    it('Morgan HTTP request logger omits Authorization/Cookie headers and redacts query and path tokens', async () => {
      const logLines: string[] = [];
      const captureStream = new Writable({
        write(chunk, _enc, cb) {
          logLines.push(chunk.toString('utf8'));
          cb();
        },
      });

      const testApp = express();
      testApp.use(createHttpRequestLogger({ stream: captureStream }));
      testApp.get('/api/orders/:orderNumber', (_req, res) => res.json({ ok: true }));
      testApp.get('/api/staff/invitations/:token', (_req, res) => res.json({ ok: true }));
      testApp.get('/api/waitlist/offers/:token', (_req, res) => res.json({ ok: true }));
      testApp.get('/api/events', (_req, res) => res.json({ ok: true }));

      const bearerTok = 'sess_live_header_secret_12345';
      const cookieVal = 'sid_cookie.secret_cookie_999';
      const queryTok = 'oat_query_order_secret_777';
      const staffTok = 'stf_invite_path_secret_888';
      const offerTok = 'wlot_waitlist_path_secret_666';

      await request(testApp)
        .get(`/api/orders/OUT-2026?token=${queryTok}&include=tickets`)
        .set('Authorization', `Bearer ${bearerTok}`)
        .set('Cookie', `__Host-outside_sid=${cookieVal}`)
        .expect(200);

      await request(testApp)
        .get(`/api/staff/invitations/${staffTok}`)
        .expect(200);

      await request(testApp)
        .get(`/api/waitlist/offers/${offerTok}?offerToken=${offerTok}`)
        .expect(200);

      await request(testApp).get('/api/events?city=Nairobi').expect(200);

      const combinedLogs = logLines.join('');
      expect(combinedLogs).toContain('/api/orders/OUT-2026?token=[REDACTED]&include=tickets');
      expect(combinedLogs).toContain('/api/staff/invitations/[REDACTED]');
      expect(combinedLogs).toContain('/api/waitlist/offers/[REDACTED]?offerToken=[REDACTED]');
      expect(combinedLogs).toContain('/api/events?city=Nairobi');

      expect(combinedLogs).not.toContain(bearerTok);
      expect(combinedLogs).not.toContain(cookieVal);
      expect(combinedLogs).not.toContain(queryTok);
      expect(combinedLogs).not.toContain(staffTok);
      expect(combinedLogs).not.toContain(offerTok);
    });
  });

  describe('2. Safe Error Serialization in errorHandler and Services', () => {
    it('strips nested HTTP config/headers/cookies/payloads from unhandled errors in errorHandler', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const nestedAuthSecret = 'Bearer super_secret_downstream_jwt_123';
      const nestedCookieSecret = '__Host-outside_sid=abc.def_secret_cookie';
      const nestedBodySecret = 'https://outside.vip/events/show?offerToken=wlot_nested_secret_456';

      const testApp = express();
      testApp.get('/boom', () => {
        const err: any = new Error(
          `Downstream HTTP error calling ${nestedBodySecret} with ${nestedAuthSecret}`
        );
        err.code = 'ECONNRESET';
        err.statusCode = 502;
        err.config = {
          headers: {
            Authorization: nestedAuthSecret,
            Cookie: nestedCookieSecret,
            'x-event-access-token': 'evt_acc_header_secret_789',
            'x-order-token': 'oat_header_secret_000',
          },
          data: {
            claimUrl: nestedBodySecret,
          },
        };
        err.request = { _header: `Authorization: ${nestedAuthSecret}\r\nCookie: ${nestedCookieSecret}` };
        throw err;
      });
      testApp.use(errorHandler);

      const res = await request(testApp).get('/boom');
      expect(res.status).toBe(500);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const loggedPayload = JSON.stringify(errorSpy.mock.calls[0]);
      expect(loggedPayload).toContain('"code":"ECONNRESET"');
      expect(loggedPayload).not.toContain('super_secret_downstream_jwt_123');
      expect(loggedPayload).not.toContain('def_secret_cookie');
      expect(loggedPayload).not.toContain('wlot_nested_secret_456');
      expect(loggedPayload).not.toContain('evt_acc_header_secret_789');
      expect(loggedPayload).not.toContain('oat_header_secret_000');
      expect(loggedPayload).not.toContain('"config"');
      expect(loggedPayload).not.toContain('"request"');

      // Direct unit check on summarizeSafeErrorForLog
      const summary = summarizeSafeErrorForLog({
        name: 'AxiosError',
        message: 'Failed https://outside.vip/reset-password?token=reset_tok_555',
        config: { headers: { Authorization: 'Bearer tok_hidden' } },
      });
      expect(Object.keys(summary)).not.toContain('config');
      expect(summary.message).not.toContain('reset_tok_555');
    });
  });

  describe('3. Production Email Capture Disabled & Test Capture Bounded', () => {
    it('prevents waitlist in-memory capture and plaintext claimUrl logging when NODE_ENV=production', async () => {
      process.env.NODE_ENV = 'production';
      process.env.RESEND_API_KEY = 're_test_prod_waitlist_key';
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () =>
          new Response(JSON.stringify({ id: 'msg_waitlist_prod_ok' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const offerToken = 'wlot_prod_secret_token_abc123';
      const recipientEmail = 'vip.guest@example.com';

      const result = await sendWaitlistOfferEmail({
        to: recipientEmail,
        customerName: 'VIP Guest',
        eventTitle: 'Warehouse Night',
        eventSlug: 'warehouse-night',
        tierName: 'VIP Table',
        quantity: 2,
        claimUrl: `https://outside.vip/events/warehouse-night?offerToken=${offerToken}`,
        declineUrl: `https://outside.vip/events/warehouse-night?offerToken=${offerToken}&action=decline`,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });

      expect(result.success).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sentWaitlistEmails).toHaveLength(0);

      const allLogs = [...infoSpy.mock.calls, ...logSpy.mock.calls].flat().join(' ');
      expect(allLogs).toContain('event=warehouse-night');
      expect(allLogs).toContain('offerToken=[REDACTED]');
      expect(allLogs).not.toContain(offerToken);
      expect(allLogs).not.toContain(recipientEmail);
    });

    it('bounds waitlist in-memory email capture in test mode at MAX_CAPTURED_WAITLIST_EMAILS', async () => {
      process.env.NODE_ENV = 'test';
      resetSentWaitlistEmails();

      for (let i = 0; i < MAX_CAPTURED_WAITLIST_EMAILS + 15; i++) {
        await sendWaitlistOfferEmail({
          to: `guest${i}@example.com`,
          customerName: `Guest ${i}`,
          eventTitle: 'Bounded Waitlist',
          eventSlug: 'bounded-waitlist',
          tierName: 'GA',
          quantity: 1,
          claimUrl: `https://outside.vip/events/bounded-waitlist?offerToken=wlot_${i}`,
          declineUrl: `https://outside.vip/events/bounded-waitlist?declineOffer=wlot_${i}`,
          expiresAt: new Date(Date.now() + 1800_000),
        });
      }

      expect(sentWaitlistEmails).toHaveLength(MAX_CAPTURED_WAITLIST_EMAILS);
      expect(sentWaitlistEmails[0].to).toBe('guest15@example.com');
      expect(sentWaitlistEmails[sentWaitlistEmails.length - 1].to).toBe(
        `guest${MAX_CAPTURED_WAITLIST_EMAILS + 14}@example.com`
      );
    });

    it('prevents core email service in-memory capture in production while preserving Resend delivery and bounding test capture', async () => {
      process.env.NODE_ENV = 'production';
      process.env.RESEND_API_KEY = 're_test_prod_key_123456';

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () =>
          new Response(JSON.stringify({ id: 'msg_prod_ok' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );

      const prodRes = await sendPasswordResetEmail({
        to: 'prod.user@example.com',
        resetToken: 'reset_prod_secret_987',
        resetUrl: 'https://outside.vip/reset-password?token=reset_prod_secret_987',
        idempotencyKey: `prod-reset-${nanoid(6)}`,
        snapshot: {
          templateVersion: 1,
          clientOrigin: 'https://outside.vip',
          fromEmail: 'Outside.vip <no-reply@out-side.vip>',
          recipientName: 'Prod User',
          passwordResetTokenId: 'tok_id_1',
          expiresInMinutes: 30,
          expiresAtIso: new Date(Date.now() + 1800_000).toISOString(),
        },
      });

      expect(prodRes.sent).toBe(true);
      expect(prodRes.provider).toBe('resend');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sentPasswordResetEmails).toHaveLength(0);
      expect(sentOrderConfirmationEmails).toHaveLength(0);
      expect(getLatestPasswordResetEmail('prod.user@example.com')).toBeUndefined();

      // Switch back to test mode and verify bounded capture cap on core email capture arrays
      process.env.NODE_ENV = 'test';
      resetSentVerificationEmails();
      for (let i = 0; i < MAX_CAPTURED_EMAILS + 10; i++) {
        await sendVerificationOtpEmail({
          to: `test${i}@example.com`,
          name: `Test ${i}`,
          code: String(100000 + i),
        });
      }
      expect(sentVerificationEmails).toHaveLength(MAX_CAPTURED_EMAILS);
      expect(getLatestVerificationEmail(`test${MAX_CAPTURED_EMAILS + 9}@example.com`)?.code).toBe(
        String(100000 + MAX_CAPTURED_EMAILS + 9)
      );
      expect(getLatestVerificationEmail('test0@example.com')).toBeUndefined();
    });

    it('disables recordedAdminAuditLogs accumulation in production while preserving PostgreSQL persistence', async () => {
      process.env.NODE_ENV = 'production';
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      await recordAdminAuditLog({
        actorEmail: 'sensitive.admin@outside.vip',
        action: 'SEC13_AUDIT_CHECK',
        targetType: 'User',
        targetId: 'user-1',
      });

      expect(recordedAdminAuditLogs).toHaveLength(0);
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(infoSpy.mock.calls[0][0]).not.toContain('sensitive.admin@outside.vip');
      expect(infoSpy.mock.calls[0][0]).toContain('se***@outside.vip');

      process.env.NODE_ENV = 'test';
      resetRecordedAdminAuditLogs();
      for (let i = 0; i < MAX_CAPTURED_AUDIT_LOGS + 5; i++) {
        await recordAdminAuditLog({
          actorEmail: `admin${i}@outside.vip`,
          action: 'TEST_BOUND',
        });
      }
      expect(recordedAdminAuditLogs).toHaveLength(MAX_CAPTURED_AUDIT_LOGS);
    });
  });

  describe('4. Durable EmailOutbox Workflow Intact (Real PostgreSQL)', () => {
    it('delivers PASSWORD_RESET via durable EmailOutbox -> Resend without leaking tokens to logs or capturing in production', async () => {
      const user = await prisma.user.create({
        data: {
          email: `sec13_outbox_${nanoid(6).toLowerCase()}@outside.vip`,
          name: 'SEC13 Outbox User',
          passwordHash: 'hashed_pw',
          role: Role.ATTENDEE,
          emailVerified: true,
          emailVerifiedAt: new Date(),
        },
      });
      createdUserIds.push(user.id);
      createdUserEmails.push(user.email);

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      process.env.NODE_ENV = 'production';
      process.env.ALLOW_MEMORY_REDIS_IN_TEST = 'true';
      process.env.RESEND_API_KEY = 're_sec13_outbox_prod_key';
      resetSentPasswordResetEmails();

      const capturedResendBodies: string[] = [];
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        if (init?.body) {
          capturedResendBodies.push(String(init.body));
        }
        return new Response(JSON.stringify({ id: 'msg_outbox_prod_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      await requestPasswordReset({ email: user.email, ipAddress: '127.0.0.1' });

      const outboxRow = await prisma.emailOutbox.findFirst({
        where: { recipientEmail: user.email, type: EmailOutboxType.PASSWORD_RESET },
        orderBy: { createdAt: 'desc' },
      });
      expect(outboxRow).not.toBeNull();
      expect(outboxRow?.status).toBe(EmailOutboxStatus.SENT);
      expect(outboxRow?.providerMessageId).toBe('msg_outbox_prod_1');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(capturedResendBodies[0]).toContain('/reset-password?token=');

      // Ensure no token material appeared in console logs and production did not populate in-memory arrays
      const combinedConsole = [...errorSpy.mock.calls, ...warnSpy.mock.calls, ...logSpy.mock.calls]
        .flat()
        .join(' ');
      expect(combinedConsole).not.toContain('re_sec13_outbox_prod_key');
      expect(combinedConsole).not.toContain('reset-password?token=');
      expect(sentPasswordResetEmails).toHaveLength(0);
    });
  });
});
