import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { boundedArray } from '../utils/boundedZodArray.js';
import { createCheckoutSessionSchema } from '../modules/checkout/checkout.schema.js';
import {
  createEventSchema as organizerCreateEventSchema,
  updateEventSchema as organizerUpdateEventSchema,
  earningsPreviewInputSchema,
  organizerOrdersQuerySchema,
  recurrenceRuleInputSchema,
} from '../modules/organizer/organizer.schema.js';
import {
  createEventSchema as eventsCreateEventSchema,
  updateEventSchema as eventsUpdateEventSchema,
} from '../modules/events/events.schema.js';
import * as checkoutService from '../modules/checkout/checkout.service.js';

describe('SEC-16 Residual Zod DoS Mitigation — Bounded Arrays & Collections', () => {
  let organizerToken: string;
  let organizerId: string;

  beforeAll(async () => {
    const email = `sec16_org_${nanoid(6).toLowerCase()}@outside.vip`;
    const passwordHash = await bcrypt.hash('Outside2026!', 10);
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
        name: 'SEC16 Organizer',
        role: 'ORGANIZER',
        emailVerified: true,
        status: 'ACTIVE',
      },
    });
    organizerId = user.id;

    const loginRes = await request(app).post('/api/auth/login').send({
      email,
      password: 'Outside2026!',
    });
    expect(loginRes.status).toBe(200);
    organizerToken = loginRes.body.data.token;
  });

  afterAll(async () => {
    if (organizerId) {
      await prisma.user.deleteMany({ where: { id: organizerId } }).catch(() => {});
    }
  });

  describe('1. O(1) Short-Circuit Unit Guarantees (boundedArray)', () => {
    it('fails with a single issue without iterating elements when array exceeds max', () => {
      const itemSpy = vi.fn(() => true);
      const schema = z.object({
        items: boundedArray(
          z.object({ count: z.number().int().positive() }).refine(itemSpy),
          { max: 10, maxMessage: 'Too many items' }
        ),
      });

      const oversized = Array.from({ length: 25_000 }, () => ({ count: -1, bad: true }));
      const parsed = schema.safeParse({ items: oversized });

      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toHaveLength(1);
        expect(parsed.error.issues[0].path).toEqual(['items']);
        expect(parsed.error.issues[0].message).toBe('Too many items');
      }
      expect(itemSpy).not.toHaveBeenCalled();
    });

    it('preserves standard invalid_type, min, and valid element checks within bounds', () => {
      const schema = z.object({
        items: boundedArray(z.number().int().positive(), {
          min: 1,
          minMessage: 'Need at least 1',
          max: 5,
          maxMessage: 'At most 5',
        }),
      });

      const nonArray = schema.safeParse({ items: 'not-an-array' });
      expect(nonArray.success).toBe(false);
      if (!nonArray.success) {
        expect(nonArray.error.issues[0].code).toBe(z.ZodIssueCode.invalid_type);
      }

      const empty = schema.safeParse({ items: [] });
      expect(empty.success).toBe(false);
      if (!empty.success) {
        expect(empty.error.issues[0].message).toBe('Need at least 1');
      }

      const valid = schema.safeParse({ items: [1, 2, 3] });
      expect(valid.success).toBe(true);
      if (valid.success) {
        expect(valid.data.items).toEqual([1, 2, 3]);
      }
    });

    it('rejects oversized nested and collection schemas without issue explosion', () => {
      // Checkout schema (>50 invalid items)
      const checkoutParsed = createCheckoutSessionSchema.safeParse({
        eventId: 'evt-1',
        customerEmail: 'buyer@outside.vip',
        customerName: 'Buyer',
        customerPhone: '+15551234567',
        items: Array.from({ length: 5000 }, () => ({ quantity: -5 })),
      });
      expect(checkoutParsed.success).toBe(false);
      if (!checkoutParsed.success) {
        expect(checkoutParsed.error.issues).toHaveLength(1);
        expect(checkoutParsed.error.issues[0].path).toEqual(['items']);
      }

      // Recurrence rule byWeekday (>7 invalid elements)
      const recurrenceParsed = recurrenceRuleInputSchema.safeParse({
        frequency: 'WEEKLY',
        interval: 1,
        count: 4,
        byWeekday: Array.from({ length: 5000 }, () => 99),
      });
      expect(recurrenceParsed.success).toBe(false);
      if (!recurrenceParsed.success) {
        expect(recurrenceParsed.error.issues).toHaveLength(1);
        expect(recurrenceParsed.error.issues[0].path).toEqual(['byWeekday']);
      }

      // Organizer create & update ticketTiers (>50 invalid elements)
      const orgCreateParsed = organizerCreateEventSchema.safeParse({
        title: 'Valid Title',
        coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
        startAt: new Date(Date.now() + 86400000).toISOString(),
        endAt: new Date(Date.now() + 90000000).toISOString(),
        ticketTiers: Array.from({ length: 3000 }, () => ({ totalCapacity: -1 })),
        galleryImages: Array.from({ length: 200 }, () => ({ imageUrl: 'bad' })),
        features: Array.from({ length: 200 }, () => ({ name: '' })),
      });
      expect(orgCreateParsed.success).toBe(false);
      if (!orgCreateParsed.success) {
        expect(orgCreateParsed.error.issues).toHaveLength(3);
      }

      const orgUpdateParsed = organizerUpdateEventSchema.safeParse({
        ticketTiers: Array.from({ length: 1000 }, () => ({ totalCapacity: 0 })),
      });
      expect(orgUpdateParsed.success).toBe(false);
      if (!orgUpdateParsed.success) {
        expect(orgUpdateParsed.error.issues).toHaveLength(1);
      }

      // Secondary events.schema.ts create & update ticketTiers (>50 invalid elements)
      const evCreateParsed = eventsCreateEventSchema.safeParse({
        title: 'Valid Event Title',
        description: 'Valid description at least ten chars',
        coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
        venueName: 'Main Hall',
        venueAddress: '123 Main St',
        city: 'Nairobi',
        startAt: new Date(Date.now() + 86400000).toISOString(),
        endAt: new Date(Date.now() + 90000000).toISOString(),
        ticketTiers: Array.from({ length: 2000 }, () => ({ totalCapacity: -1 })),
      });
      expect(evCreateParsed.success).toBe(false);
      if (!evCreateParsed.success) {
        expect(evCreateParsed.error.issues).toHaveLength(1);
      }

      const evUpdateParsed = eventsUpdateEventSchema.safeParse({
        ticketTiers: Array.from({ length: 2000 }, () => ({ totalCapacity: -1 })),
      });
      expect(evUpdateParsed.success).toBe(false);
      if (!evUpdateParsed.success) {
        expect(evUpdateParsed.error.issues).toHaveLength(1);
      }

      // Earnings preview schema (>50 invalid elements)
      const previewParsed = earningsPreviewInputSchema.safeParse({
        tiers: Array.from({ length: 5000 }, () => ({ priceInCents: -10, capacity: -1 })),
      });
      expect(previewParsed.success).toBe(false);
      if (!previewParsed.success) {
        expect(previewParsed.error.issues).toHaveLength(1);
      }

      // Organizer orders query array / CSV status (>20 filters)
      const queryArrParsed = organizerOrdersQuerySchema.safeParse({
        status: Array.from({ length: 500 }, () => 'NOT_A_STATUS'),
      });
      expect(queryArrParsed.success).toBe(false);
      if (!queryArrParsed.success) {
        expect(queryArrParsed.error.issues).toHaveLength(1);
      }

      const queryCsvParsed = organizerOrdersQuerySchema.safeParse({
        status: Array.from({ length: 25 }, () => 'BAD').join(','),
      });
      expect(queryCsvParsed.success).toBe(false);
      if (!queryCsvParsed.success) {
        expect(queryCsvParsed.error.issues).toHaveLength(1);
      }
    });
  });

  describe('2. HTTP Rejection Before Downstream Processing', () => {
    it('rejects unauthenticated POST /api/checkout/create-session with oversized items before invoking checkoutService', async () => {
      const checkoutSpy = vi.spyOn(checkoutService, 'createCheckoutSession');

      const res = await request(app)
        .post('/api/checkout/create-session')
        .send({
          eventId: 'evt-nonexistent',
          customerEmail: 'buyer@outside.vip',
          customerName: 'Buyer',
          customerPhone: '+15551234567',
          items: Array.from({ length: 2000 }, () => ({ ticketTierId: '', quantity: -1 })),
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error.message).toBe('Validation failed');
      expect(res.body.error.details).toHaveLength(1);
      expect(res.body.error.details[0].field).toBe('items');
      expect(checkoutSpy).not.toHaveBeenCalled();

      checkoutSpy.mockRestore();
    });

    it('rejects authenticated organizer requests with oversized nested collections before DB writes', async () => {
      const eventCreateSpy = vi.spyOn(prisma.event, 'create');

      const res = await request(app)
        .post('/api/organizer/events')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({
          title: 'Oversized Collection Test',
          coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
          startAt: new Date(Date.now() + 86400000).toISOString(),
          endAt: new Date(Date.now() + 90000000).toISOString(),
          ticketTiers: Array.from({ length: 60 }, () => ({ name: '' })),
          recurrence: {
            frequency: 'WEEKLY',
            interval: 1,
            count: 3,
            byWeekday: Array.from({ length: 20 }, () => 99),
          },
        });

      expect(res.status).toBe(400);
      expect(res.body.error.details).toHaveLength(2);
      expect(eventCreateSpy).not.toHaveBeenCalled();
      eventCreateSpy.mockRestore();

      const previewBad = await request(app)
        .post('/api/organizer/earnings-preview')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({
          tiers: Array.from({ length: 55 }, () => ({ priceInCents: -10, capacity: 0 })),
        });
      expect(previewBad.status).toBe(400);
      expect(previewBad.body.error.details).toHaveLength(1);

      const ordersBad = await request(app)
        .get(`/api/organizer/orders?status=${Array.from({ length: 25 }, () => 'PAID').join(',')}`)
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(ordersBad.status).toBe(400);
      expect(ordersBad.body.error.details).toHaveLength(1);
    });

    it('preserves valid normal-sized organizer requests', async () => {
      const previewOk = await request(app)
        .post('/api/organizer/earnings-preview')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({
          tiers: [
            { priceInCents: 2500, capacity: 50 },
            { priceInCents: 5000, capacity: 20 },
          ],
        });
      expect(previewOk.status).toBe(200);
      expect(previewOk.body.success).toBe(true);

      const ordersOk = await request(app)
        .get('/api/organizer/orders?status=PAID,PENDING')
        .set('Authorization', `Bearer ${organizerToken}`);
      expect(ordersOk.status).toBe(200);
      expect(ordersOk.body.success).toBe(true);
    });
  });
});
