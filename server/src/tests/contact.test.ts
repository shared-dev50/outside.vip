import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import {
  OUTSIDE_CONTACT_RECIPIENT_EMAIL,
  resetEmailServiceTestOptions,
  resetSentContactFormEmails,
  sentContactFormEmails,
  setEmailServiceTestOptions,
} from '../lib/email.service.js';
import {
  CONTACT_IP_MAX_REQUESTS,
  resetContactRateLimits,
} from '../modules/contact/contact.controller.js';
import { CONTACT_LIMITS } from '../modules/contact/contact.schema.js';

describe('Public Footer Contact Form API (POST /api/contact)', () => {
  const originalResendKey = process.env.RESEND_API_KEY;

  beforeEach(async () => {
    vi.restoreAllMocks();
    resetEmailServiceTestOptions();
    resetSentContactFormEmails();
    await resetContactRateLimits();
    if (originalResendKey === undefined) {
      delete process.env.RESEND_API_KEY;
    } else {
      process.env.RESEND_API_KEY = originalResendKey;
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetEmailServiceTestOptions();
    if (originalResendKey === undefined) {
      delete process.env.RESEND_API_KEY;
    } else {
      process.env.RESEND_API_KEY = originalResendKey;
    }
  });

  it('delivers valid contact submission strictly to outsidevip.events@gmail.com with visitor Reply-To and escaped HTML', async () => {
    const res = await request(app)
      .post('/api/contact')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({
        name: 'Amina <Guest>',
        email: '  Amina.Visitor@Example.COM  ',
        subject: 'Question about VIP tables',
        message: 'Hello team,\nCan we reserve a table for Saturday <script>alert(1)</script>?',
        to: 'attacker@evil.example',
        recipientEmail: 'override@evil.example',
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: {
        submitted: true,
        message: 'Your message has been sent. Our team will follow up via email.',
      },
    });

    expect(sentContactFormEmails).toHaveLength(1);
    const sent = sentContactFormEmails[0];
    expect(sent.to).toBe(OUTSIDE_CONTACT_RECIPIENT_EMAIL);
    expect(sent.to).toBe('outsidevip.events@gmail.com');
    expect(sent.replyTo).toBe('amina.visitor@example.com');
    expect(sent.subject).toBe('Outside.vip Contact: Question about VIP tables');
    expect(sent.text).toContain('Amina <Guest>');
    expect(sent.text).toContain('amina.visitor@example.com');
    expect(sent.text).toContain('Question about VIP tables');
    expect(sent.text).toContain('Can we reserve a table for Saturday <script>alert(1)</script>?');
    expect(sent.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(sent.html).not.toContain('<script>alert(1)</script>');
  });

  it('rejects missing fields, invalid emails, short messages, and oversized messages with 400', async () => {
    const cases: Array<Record<string, unknown>> = [
      {},
      { name: 'A', email: 'valid@example.com', subject: 'Hello', message: 'Long enough body text.' },
      { name: 'Valid Name', email: 'not-an-email', subject: 'Hello', message: 'Long enough body text.' },
      { name: 'Valid Name', email: 'valid@example.com', subject: 'Hi', message: 'Long enough body text.' },
      { name: 'Valid Name', email: 'valid@example.com', subject: 'Hello there', message: 'Too short' },
      {
        name: 'Valid Name',
        email: 'valid@example.com',
        subject: 'Oversized body',
        message: 'x'.repeat(CONTACT_LIMITS.MESSAGE_MAX + 1),
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const res = await request(app)
        .post('/api/contact')
        .set('X-Forwarded-For', `198.51.100.${50 + i}`)
        .send(cases[i]);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }

    expect(sentContactFormEmails).toHaveLength(0);
  });

  it('rejects CRLF email header injection attempts in name, email, and subject', async () => {
    const injectionPayloads = [
      {
        name: 'Normal\r\nBcc: evil@attacker.com',
        email: 'guest@example.com',
        subject: 'Normal subject',
        message: 'This is a valid message body.',
      },
      {
        name: 'Guest Name',
        email: 'guest@example.com\r\nCc: evil@attacker.com',
        subject: 'Normal subject',
        message: 'This is a valid message body.',
      },
      {
        name: 'Guest Name',
        email: 'guest@example.com',
        subject: 'Support inquiry\nBcc: spy@attacker.com',
        message: 'This is a valid message body.',
      },
    ];

    for (let i = 0; i < injectionPayloads.length; i++) {
      const res = await request(app)
        .post('/api/contact')
        .set('X-Forwarded-For', `198.51.100.${70 + i}`)
        .send(injectionPayloads[i]);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }

    expect(sentContactFormEmails).toHaveLength(0);
  });

  it('rejects honeypot spam submissions without delivering email', async () => {
    const res = await request(app)
      .post('/api/contact')
      .set('X-Forwarded-For', '198.51.100.80')
      .send({
        name: 'Spam Bot',
        email: 'bot@spam.example',
        subject: 'Cheap SEO links',
        message: 'Automated message content over ten characters.',
        website: 'https://spam-site.example',
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('CONTACT_SPAM_DETECTED');
    expect(sentContactFormEmails).toHaveLength(0);
  });

  it('enforces IP rate limiting across repeated contact submissions', async () => {
    const payload = {
      name: 'Rate Limit Visitor',
      email: 'visitor@example.com',
      subject: 'Checking schedule',
      message: 'Could you share weekend opening times?',
    };

    for (let i = 0; i < CONTACT_IP_MAX_REQUESTS; i++) {
      const okRes = await request(app)
        .post('/api/contact')
        .set('X-Forwarded-For', '203.0.113.44')
        .send(payload);
      expect(okRes.status).toBe(200);
    }

    const blockedRes = await request(app)
      .post('/api/contact')
      .set('X-Forwarded-For', '203.0.113.44')
      .send(payload);

    expect(blockedRes.status).toBe(429);
    expect(blockedRes.body.success).toBe(false);
    expect(blockedRes.body.error.code).toBe('CONTACT_RATE_LIMIT');
    expect(Number(blockedRes.headers['retry-after'])).toBeGreaterThan(0);
    expect(sentContactFormEmails).toHaveLength(CONTACT_IP_MAX_REQUESTS);

    // Distinct IP remains isolated and allowed
    const otherIpRes = await request(app)
      .post('/api/contact')
      .set('X-Forwarded-For', '203.0.113.45')
      .send(payload);
    expect(otherIpRes.status).toBe(200);
  });

  it('handles email-provider failures cleanly without leaking secrets or internal provider errors', async () => {
    process.env.RESEND_API_KEY = 're_super_secret_test_key_should_not_leak';
    setEmailServiceTestOptions({ useResendInTest: true, maxRetries: 0, retryDelayMs: 0 });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          statusCode: 500,
          name: 'internal_server_error',
          message: 'Upstream Resend shard secret_token_xyz failed stack trace...',
        }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const res = await request(app)
      .post('/api/contact')
      .set('X-Forwarded-For', '198.51.100.99')
      .send({
        name: 'Outage Tester',
        email: 'outage@example.com',
        subject: 'Delivery failure test',
        message: 'Testing graceful handling when provider errors.',
      });

    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('CONTACT_DELIVERY_FAILED');
    expect(res.body.error.message).toBe('Unable to send your message right now. Please try again shortly.');
    expect(JSON.stringify(res.body)).not.toContain('re_super_secret_test_key_should_not_leak');
    expect(JSON.stringify(res.body)).not.toContain('secret_token_xyz');
    expect(JSON.stringify(res.body)).not.toContain('internal_server_error');
  });
});
