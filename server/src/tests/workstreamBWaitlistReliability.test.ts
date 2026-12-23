import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { nanoid } from 'nanoid';
import {
  EmailOutboxStatus,
  EmailOutboxType,
  EventCategory,
  EventStatus,
  OrderStatus,
  ReservationStatus,
  Role,
  TicketTierStatus,
  WaitlistEntryStatus,
  WaitlistOfferStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { getRedisClient } from '../lib/redis.js';
import { stripe } from '../lib/stripe.js';
import * as financeService from '../modules/finance/finance.service.js';
import {
  cancelWaitlistForEventIds,
  hashOfferToken,
  joinWaitlist,
  lookupWaitlistOffer,
  processWaitlistForTier,
  sweepExpiredOffers,
} from '../modules/waitlist/waitlist.service.js';
import { cancelEventsTransactionally } from '../modules/events/eventCancellation.service.js';
import {
  resetWaitlistRateLimits,
  WAITLIST_JOIN_EMAIL_EVENT_MAX,
  WAITLIST_JOIN_IP_EVENT_MAX,
  WAITLIST_JOIN_IP_MAX,
  WAITLIST_OFFER_DECLINE_IP_MAX,
  WAITLIST_OFFER_LOOKUP_IP_MAX,
} from '../modules/waitlist/waitlist.controller.js';
import {
  resetSentWaitlistEmails,
  sentWaitlistEmails,
} from '../modules/waitlist/waitlistEmail.service.js';
import {
  buildWaitlistOfferDedupeKey,
  buildWaitlistOfferIdempotencyKey,
  claimPendingEmailOutboxBatch,
  encryptWaitlistOfferDeliveryToken,
  processClaimedEmailOutboxItem,
  WAITLIST_OFFER_DELIVERY_SECRET_PREFIX,
} from '../modules/notifications/emailOutbox.service.js';
import {
  setEmailServiceTestOptions,
  resetEmailServiceTestOptions,
  resetSentWaitlistOfferEmails,
} from '../lib/email.service.js';
import { calculateCheckoutFeeBreakdown } from '../modules/checkout/checkout.financials.js';
import {
  createCheckoutSession,
  releaseExpiredReservations,
  resetCheckoutRateLimits,
} from '../modules/checkout/checkout.service.js';
import { restoreTierInventoryForTicketsInTx } from '../modules/refunds/refundAdmissionState.service.js';

describe('Workstream B: Sold-Out Ticket Waitlist Reliability (Real PostgreSQL)', () => {
  const runId = nanoid(6);
  let organizerToken: string;
  let organizerUserId: string;
  const createdEventIds: string[] = [];
  const createdOutboxIds: string[] = [];

  async function createPublishedEvent(options?: {
    slugSuffix?: string;
    isManuallySoldOut?: boolean;
    isPasswordProtected?: boolean;
    passwordHash?: string | null;
  }) {
    const startAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 4 * 60 * 60 * 1000);
    const event = await prisma.event.create({
      data: {
        organizerId: organizerUserId,
        slug: `wsb-${runId}-${options?.slugSuffix || nanoid(5)}`.toLowerCase(),
        title: `Workstream B Event ${options?.slugSuffix || runId}`,
        description: 'Workstream B waitlist reliability test event',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7',
        venueName: 'Reliability Hall',
        venueAddress: '100 Main St',
        city: 'Austin',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/Chicago',
        isManuallySoldOut: Boolean(options?.isManuallySoldOut),
        isPasswordProtected: Boolean(options?.isPasswordProtected),
        passwordHash: options?.passwordHash ?? null,
      },
    });
    createdEventIds.push(event.id);
    return event;
  }

  async function createTier(
    eventId: string,
    overrides: Partial<{
      name: string;
      priceInCents: number;
      totalCapacity: number;
      soldQuantity: number;
      reservedQuantity: number;
      minPerOrder: number;
      maxPerOrder: number;
      status: TicketTierStatus;
      waitlistEnabled: boolean;
      salesStartAt: Date | null;
      salesEndAt: Date | null;
      isHidden: boolean;
      salesDisabled: boolean;
    }> = {}
  ) {
    return prisma.ticketTier.create({
      data: {
        eventId,
        name: overrides.name ?? `Tier ${nanoid(4)}`,
        priceInCents: overrides.priceInCents ?? 5000,
        currency: 'USD',
        totalCapacity: overrides.totalCapacity ?? 5,
        soldQuantity: overrides.soldQuantity ?? 5,
        reservedQuantity: overrides.reservedQuantity ?? 0,
        minPerOrder: overrides.minPerOrder ?? 1,
        maxPerOrder: overrides.maxPerOrder ?? 4,
        status: overrides.status ?? TicketTierStatus.ACTIVE,
        waitlistEnabled: overrides.waitlistEnabled ?? true,
        salesStartAt: overrides.salesStartAt ?? null,
        salesEndAt: overrides.salesEndAt ?? null,
        isHidden: overrides.isHidden ?? false,
        salesDisabled: overrides.salesDisabled ?? false,
      },
    });
  }

  beforeAll(async () => {
    vi.spyOn(financeService, 'assertStripeReadyForPaidPublishing').mockResolvedValue({} as any);

    const loginRes = await request(app).post('/api/auth/login').send({
      email: 'sol@outside.vip',
      password: 'Outside2026!',
    });
    expect(loginRes.status).toBe(200);
    organizerToken = loginRes.body.data.token;
    organizerUserId = loginRes.body.data.user.id;
  });

  beforeEach(async () => {
    resetSentWaitlistEmails();
    resetSentWaitlistOfferEmails();
    resetEmailServiceTestOptions();
    await resetWaitlistRateLimits();
    await resetCheckoutRateLimits();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(financeService, 'assertStripeReadyForPaidPublishing').mockResolvedValue({} as any);
    resetEmailServiceTestOptions();
  });

  afterAll(async () => {
    if (createdOutboxIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { id: { in: createdOutboxIds } } }).catch(() => {});
    }
    if (createdEventIds.length > 0) {
      await prisma.emailOutbox
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } }).catch(() => {});
    }
    await resetWaitlistRateLimits();
    await resetCheckoutRateLimits();
  });

  describe('1. Issue E — Concurrency-Safe Duplicate Prevention & Immediate Promotion Response', () => {
    it('enforces exactly one active entry across simultaneous requests with mixed email casing and whitespace', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'conc-dup' });
      const tier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });

      const emailVariants = [
        'race.user@example.com',
        'RACE.USER@EXAMPLE.COM',
        '  Race.User@Example.Com  ',
        'race.user@EXAMPLE.com',
        '  RACE.user@example.com',
      ];

      const results = await Promise.all(
        emailVariants.map((email, idx) =>
          request(app)
            .post(`/api/events/${event.slug}/waitlist`)
            .set('X-Forwarded-For', `10.10.0.${idx + 1}`)
            .send({
              ticketTierId: tier.id,
              customerName: `Racer ${idx}`,
              customerEmail: email,
              quantity: 1,
            })
        )
      );

      const createdCount = results.filter((r) => r.status === 201).length;
      const conflictCount = results.filter((r) => r.status === 409).length;
      expect(createdCount).toBe(1);
      expect(conflictCount).toBe(emailVariants.length - 1);

      // Also hammer joinWaitlist directly with 8 concurrent service calls on a fresh email
      // to exercise the PostgreSQL partial unique index without HTTP rate-limit interference.
      const dbRaceVariants = [
        'db.race@example.com',
        'DB.RACE@EXAMPLE.COM',
        '  db.race@example.com ',
        'Db.Race@Example.Com',
        'db.RACE@example.com',
        '  DB.race@EXAMPLE.com  ',
        'dB.rAcE@eXaMpLe.CoM',
        'db.race@EXAMPLE.COM',
      ];
      const settled = await Promise.allSettled(
        dbRaceVariants.map((email, idx) =>
          joinWaitlist({
            eventId: event.id,
            ticketTierId: tier.id,
            customerName: `DB Racer ${idx}`,
            customerEmail: email,
            quantity: 1,
          })
        )
      );
      expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
      expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(dbRaceVariants.length - 1);

      const activeEntries = await prisma.ticketWaitlistEntry.findMany({
        where: {
          ticketTierId: tier.id,
          status: { in: [WaitlistEntryStatus.WAITING, WaitlistEntryStatus.OFFERED] },
        },
        orderBy: { customerEmail: 'asc' },
      });
      expect(activeEntries.map((e) => e.customerEmail)).toEqual([
        'db.race@example.com',
        'race.user@example.com',
      ]);
    });

    it('preserves legitimate re-registration after PURCHASED, EXPIRED, DECLINED, and CANCELLED statuses', async () => {
      const event = await createPublishedEvent({ slugSuffix: 're-reg' });
      const tier = await createTier(event.id, { totalCapacity: 3, soldQuantity: 3 });

      const terminalStatuses: WaitlistEntryStatus[] = [
        WaitlistEntryStatus.PURCHASED,
        WaitlistEntryStatus.EXPIRED,
        WaitlistEntryStatus.DECLINED,
        WaitlistEntryStatus.CANCELLED,
      ];

      for (const terminalStatus of terminalStatuses) {
        await resetWaitlistRateLimits();
        const email = `rejoin-${terminalStatus.toLowerCase()}@example.com`;
        await prisma.ticketWaitlistEntry.create({
          data: {
            eventId: event.id,
            ticketTierId: tier.id,
            customerName: 'Prior Entry',
            customerEmail: email,
            quantity: 1,
            status: terminalStatus,
          },
        });

        const res = await request(app)
          .post(`/api/events/${event.slug}/waitlist`)
          .send({
            ticketTierId: tier.id,
            customerName: 'Returning Guest',
            customerEmail: `  ${email.toUpperCase()} `,
            quantity: 1,
          });
        expect(res.status).toBe(201);
        expect(res.body.data.entry.status).toBe(WaitlistEntryStatus.WAITING);
        expect(res.body.data.entry.position).toBeGreaterThanOrEqual(1);
      }
    });

    it('returns OFFERED and null position (never stale WAITING or #0) when immediately promoted', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'imm-offer' });
      // Tier marked SOLD_OUT with 2 freed seats still available so joinWaitlist is eligible
      // and processWaitlistForTier immediately promotes the entry to OFFERED.
      const tier = await createTier(event.id, {
        totalCapacity: 5,
        soldQuantity: 3,
        reservedQuantity: 0,
        status: TicketTierStatus.SOLD_OUT,
      });

      const res = await request(app)
        .post(`/api/events/${event.slug}/waitlist`)
        .send({
          ticketTierId: tier.id,
          customerName: 'Lucky First',
          customerEmail: 'lucky.first@example.com',
          quantity: 1,
        });

      expect(res.status).toBe(201);
      expect(res.body.data.entry.status).toBe(WaitlistEntryStatus.OFFERED);
      expect(res.body.data.entry.position).toBeNull();
      expect(res.body.data.position).toBeNull();
      expect(res.body.data.message).not.toContain('#0');
      expect(res.body.data.message).toMatch(/offer/i);
    });
  });

  describe('2. Issue B — Sales Start/End Eligibility Across All Trigger Paths', () => {
    it('rejects joinWaitlist before salesStartAt, after salesEndAt, when manually sold out, and when tier is not sold out', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'elig-join' });
      const futureStart = new Date(Date.now() + 2 * 60 * 60 * 1000);
      const pastEnd = new Date(Date.now() - 60 * 60 * 1000);

      const futureTier = await createTier(event.id, {
        name: 'Future Tier',
        totalCapacity: 5,
        soldQuantity: 5,
        salesStartAt: futureStart,
      });
      const endedTier = await createTier(event.id, {
        name: 'Ended Tier',
        totalCapacity: 5,
        soldQuantity: 5,
        salesEndAt: pastEnd,
      });
      const availableTier = await createTier(event.id, {
        name: 'Still On Sale',
        totalCapacity: 10,
        soldQuantity: 2,
        status: TicketTierStatus.ACTIVE,
      });

      const futureRes = await request(app)
        .post(`/api/events/${event.slug}/waitlist`)
        .send({
          ticketTierId: futureTier.id,
          customerName: 'Early Bird',
          customerEmail: 'early@example.com',
          quantity: 1,
        });
      expect(futureRes.status).toBe(400);
      expect(futureRes.body.error.message).toMatch(/not started/i);

      const endedRes = await request(app)
        .post(`/api/events/${event.slug}/waitlist`)
        .send({
          ticketTierId: endedTier.id,
          customerName: 'Late Comer',
          customerEmail: 'late@example.com',
          quantity: 1,
        });
      expect(endedRes.status).toBe(400);
      expect(endedRes.body.error.message).toMatch(/ended/i);

      const availRes = await request(app)
        .post(`/api/events/${event.slug}/waitlist`)
        .send({
          ticketTierId: availableTier.id,
          customerName: 'Not Sold Out',
          customerEmail: 'avail@example.com',
          quantity: 1,
        });
      expect(availRes.status).toBe(400);
      expect(availRes.body.error.message).toMatch(/still available/i);

      // Manually sold-out event rejects joinWaitlist
      const manualEvent = await createPublishedEvent({
        slugSuffix: 'elig-manual',
        isManuallySoldOut: true,
      });
      const manualTier = await createTier(manualEvent.id, { totalCapacity: 5, soldQuantity: 5 });
      const manualRes = await request(app)
        .post(`/api/events/${manualEvent.slug}/waitlist`)
        .send({
          ticketTierId: manualTier.id,
          customerName: 'Blocked Guest',
          customerEmail: 'blocked@example.com',
          quantity: 1,
        });
      expect(manualRes.status).toBe(409);
      expect(manualRes.body.error.code).toBe('EVENT_SOLD_OUT');
    });

    it('never creates premature offers for future salesStartAt via direct call, organizer update, manual-sold-out reopen, or refund restoration', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'elig-triggers' });
      const futureStart = new Date(Date.now() + 3 * 60 * 60 * 1000);

      const futureTier = await createTier(event.id, {
        name: 'Tier 2 Future',
        totalCapacity: 10,
        soldQuantity: 5,
        reservedQuantity: 0,
        salesStartAt: futureStart,
      });

      // Seed a WAITING entry directly (e.g. if salesStartAt was pushed forward after join)
      await prisma.ticketWaitlistEntry.create({
        data: {
          eventId: event.id,
          ticketTierId: futureTier.id,
          customerName: 'Waiting Guest',
          customerEmail: 'future-waiter@example.com',
          quantity: 1,
          status: WaitlistEntryStatus.WAITING,
        },
      });

      // 1. Direct processWaitlistForTier
      const directOutcome = await processWaitlistForTier(futureTier.id);
      expect(directOutcome.offersCreated).toBe(0);

      // 2. Organizer manual sold-out toggle -> reopen
      const markRes = await request(app)
        .post(`/api/organizer/events/${event.id}/sold-out`)
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({ isManuallySoldOut: true });
      expect(markRes.status).toBe(200);

      const reopenRes = await request(app)
        .post(`/api/organizer/events/${event.id}/sold-out`)
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({ isManuallySoldOut: false });
      expect(reopenRes.status).toBe(200);

      // 3. Organizer tier save (PUT /api/organizer/events/:id) must not create offer for future-start tier
      const updateRes = await request(app)
        .put(`/api/organizer/events/${event.id}`)
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({
          ticketTiers: [
            {
              id: futureTier.id,
              name: futureTier.name,
              priceInCents: futureTier.priceInCents,
              currency: 'USD',
              totalCapacity: 12,
              minPerOrder: 1,
              maxPerOrder: 4,
              waitlistEnabled: true,
              salesStartAt: futureStart.toISOString(),
            },
          ],
        });
      expect(updateRes.status).toBe(200);

      // 4. Refund inventory restoration helper must not include future-start tier in tiersToAdvanceWaitlist
      const restoreRes = await prisma.$transaction(async (tx) =>
        restoreTierInventoryForTicketsInTx(tx, {
          eventId: event.id,
          ticketTierIds: [futureTier.id],
        })
      );
      expect(restoreRes.tiersToAdvanceWaitlist).toEqual([]);

      const offers = await prisma.ticketWaitlistOffer.findMany({
        where: { ticketTierId: futureTier.id },
      });
      expect(offers).toHaveLength(0);

      const reloadedTier = await prisma.ticketTier.findUniqueOrThrow({
        where: { id: futureTier.id },
      });
      expect(reloadedTier.reservedQuantity).toBe(0);
    });

    it('lookupWaitlistOffer non-destructively reports invalid when salesStartAt is moved into future without expiring reservation', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'lookup-window' });
      const tier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });

      await joinWaitlist({
        eventId: event.id,
        ticketTierId: tier.id,
        customerName: 'Window Guest',
        customerEmail: 'window@example.com',
        quantity: 1,
      });

      await prisma.ticketTier.update({ where: { id: tier.id }, data: { totalCapacity: 3 } });
      await processWaitlistForTier(tier.id);

      const email = sentWaitlistEmails.find((e) => e.to === 'window@example.com')!;
      const rawToken = email.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];

      // Move salesStartAt into future
      await prisma.ticketTier.update({
        where: { id: tier.id },
        data: { salesStartAt: new Date(Date.now() + 60 * 60 * 1000) },
      });

      const lookupFuture = await lookupWaitlistOffer(rawToken);
      expect(lookupFuture.valid).toBe(false);
      expect(lookupFuture.expired).toBe(false);
      expect(lookupFuture.message).toMatch(/not started/i);

      // Offer remains PENDING and reservation intact (non-destructive)
      const offerAfter = await prisma.ticketWaitlistOffer.findUniqueOrThrow({
        where: { tokenHash: hashOfferToken(rawToken) },
      });
      expect(offerAfter.status).toBe(WaitlistOfferStatus.PENDING);

      const tierAfter = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tier.id } });
      expect(tierAfter.reservedQuantity).toBe(1);
    });
  });

  describe('3. Issue C — Checkout Claimability, SOLD_OUT Restoration, minPerOrder, Partial Claims & Pricing', () => {
    it('allows valid waitlist offer checkout on SOLD_OUT tier (paid & free), rejects non-offer checkout on SOLD_OUT, and shows accurate buyer total', async () => {
      vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValue({
        id: `pi_wsb_${nanoid(8)}`,
        client_secret: `pi_wsb_secret_${nanoid(8)}`,
        status: 'requires_payment_method',
        metadata: {},
      } as any);

      const event = await createPublishedEvent({ slugSuffix: 'soldout-chk' });
      const paidTier = await createTier(event.id, {
        name: 'Paid SOLD_OUT Tier',
        priceInCents: 4000,
        totalCapacity: 5,
        soldQuantity: 4,
        reservedQuantity: 0,
        status: TicketTierStatus.SOLD_OUT,
      });

      // Normal public checkout WITHOUT offerToken on SOLD_OUT tier must fail
      const publicFailRes = await request(app)
        .post('/api/checkout/create-session')
        .send({
          eventId: event.id,
          items: [{ ticketTierId: paidTier.id, quantity: 1 }],
          customerName: 'Public Buyer',
          customerEmail: 'public@example.com',
          customerPhone: '+14155550101',
        });
      expect(publicFailRes.status).toBe(400);
      expect(publicFailRes.body.error.message).toMatch(/unavailable/i);

      // Join waitlist on SOLD_OUT tier -> immediately promoted to OFFERED
      const joinRes = await request(app)
        .post(`/api/events/${event.slug}/waitlist`)
        .send({
          ticketTierId: paidTier.id,
          customerName: 'Offer Holder',
          customerEmail: 'holder@example.com',
          quantity: 1,
        });
      expect(joinRes.status).toBe(201);
      expect(joinRes.body.data.entry.status).toBe(WaitlistEntryStatus.OFFERED);

      const paidEmail = sentWaitlistEmails.find((e) => e.to === 'holder@example.com')!;
      const paidToken = paidEmail.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];

      // Verify lookupWaitlistOffer displays exact buyer total matching calculateCheckoutFeeBreakdown
      const expectedFees = calculateCheckoutFeeBreakdown(4000, 1);
      const lookupRes = await request(app).get(`/api/waitlist/offers/${paidToken}`);
      expect(lookupRes.status).toBe(200);
      expect(lookupRes.body.data.valid).toBe(true);
      expect(lookupRes.body.data.offer.totalInCents).toBe(expectedFees.buyerTotalInCents);
      expect(lookupRes.body.data.offer.ticketSubtotalInCents).toBe(4000);

      // Checkout WITH verified offerToken succeeds on SOLD_OUT paid tier and matches totalInCents
      const paidCheckout = await createCheckoutSession({
        eventId: event.id,
        items: [{ ticketTierId: paidTier.id, quantity: 1 }],
        customerName: 'Offer Holder',
        customerEmail: 'holder@example.com',
        customerPhone: '+14155550102',
        offerToken: paidToken,
      });
      expect(paidCheckout.status).toBe(OrderStatus.PENDING);
      expect(paidCheckout.totalInCents).toBe(expectedFees.buyerTotalInCents);

      // Free SOLD_OUT tier offer checkout also succeeds
      const freeTier = await createTier(event.id, {
        name: 'Free SOLD_OUT Tier',
        priceInCents: 0,
        totalCapacity: 3,
        soldQuantity: 2,
        reservedQuantity: 0,
        status: TicketTierStatus.SOLD_OUT,
      });
      await joinWaitlist({
        eventId: event.id,
        ticketTierId: freeTier.id,
        customerName: 'Free Holder',
        customerEmail: 'free.holder@example.com',
        quantity: 1,
      });
      const freeEmail = sentWaitlistEmails.find((e) => e.to === 'free.holder@example.com')!;
      const freeToken = freeEmail.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];

      const freeCheckout = await createCheckoutSession({
        eventId: event.id,
        items: [{ ticketTierId: freeTier.id, quantity: 1 }],
        customerName: 'Free Holder',
        customerEmail: 'free.holder@example.com',
        customerPhone: '+14155550103',
        offerToken: freeToken,
      });
      expect(freeCheckout.status).toBe(OrderStatus.COMPLETED);
      expect(freeCheckout.isFreeOrder).toBe(true);
    });

    it('restores SOLD_OUT tier to ACTIVE on reservation expiry, offer expiry sweep, lookup expiry cleanup, and offer decline', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'restore-active' });

      // 1. Expired checkout reservation restores SOLD_OUT -> ACTIVE
      const resTier = await createTier(event.id, {
        totalCapacity: 2,
        soldQuantity: 1,
        reservedQuantity: 1,
        status: TicketTierStatus.SOLD_OUT,
        waitlistEnabled: false,
      });
      const expiredOrder = await prisma.order.create({
        data: {
          orderNumber: `OUT-WSB-${nanoid(8)}`,
          eventId: event.id,
          status: OrderStatus.PENDING,
          customerEmail: 'exp-res@example.com',
          customerName: 'Expired Res',
          totalInCents: 5000,
          currency: 'USD',
          idempotencyKey: `idem_wsb_${nanoid(8)}`,
          expiresAt: new Date(Date.now() - 60_000),
          reservations: {
            create: {
              ticketTierId: resTier.id,
              quantity: 1,
              status: ReservationStatus.ACTIVE,
              expiresAt: new Date(Date.now() - 60_000),
            },
          },
        },
      });
      expect(expiredOrder.id).toBeTruthy();
      await releaseExpiredReservations();
      expect((await prisma.ticketTier.findUniqueOrThrow({ where: { id: resTier.id } })).status).toBe(
        TicketTierStatus.ACTIVE
      );

      // 2. sweepExpiredOffers restores SOLD_OUT -> ACTIVE
      const sweepTier = await createTier(event.id, {
        totalCapacity: 2,
        soldQuantity: 1,
        reservedQuantity: 0,
        status: TicketTierStatus.SOLD_OUT,
      });
      await joinWaitlist({
        eventId: event.id,
        ticketTierId: sweepTier.id,
        customerName: 'Sweep Guest',
        customerEmail: 'sweep@example.com',
        quantity: 1,
      });
      await prisma.ticketWaitlistOffer.updateMany({
        where: { ticketTierId: sweepTier.id },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      await sweepExpiredOffers();
      expect((await prisma.ticketTier.findUniqueOrThrow({ where: { id: sweepTier.id } })).status).toBe(
        TicketTierStatus.ACTIVE
      );

      // 3. lookupWaitlistOffer expiry cleanup restores SOLD_OUT -> ACTIVE
      const lookupTier = await createTier(event.id, {
        totalCapacity: 2,
        soldQuantity: 1,
        reservedQuantity: 0,
        status: TicketTierStatus.SOLD_OUT,
      });
      await joinWaitlist({
        eventId: event.id,
        ticketTierId: lookupTier.id,
        customerName: 'Lookup Exp Guest',
        customerEmail: 'lookupexp@example.com',
        quantity: 1,
      });
      const lookupEmail = sentWaitlistEmails.find((e) => e.to === 'lookupexp@example.com')!;
      const lookupToken = lookupEmail.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];
      await prisma.ticketWaitlistOffer.update({
        where: { tokenHash: hashOfferToken(lookupToken) },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      const lookupResult = await lookupWaitlistOffer(lookupToken);
      expect(lookupResult.expired).toBe(true);
      expect((await prisma.ticketTier.findUniqueOrThrow({ where: { id: lookupTier.id } })).status).toBe(
        TicketTierStatus.ACTIVE
      );

      // 4. declineWaitlistOffer restores SOLD_OUT -> ACTIVE
      const declineTier = await createTier(event.id, {
        totalCapacity: 2,
        soldQuantity: 1,
        reservedQuantity: 0,
        status: TicketTierStatus.SOLD_OUT,
      });
      await joinWaitlist({
        eventId: event.id,
        ticketTierId: declineTier.id,
        customerName: 'Decline Guest',
        customerEmail: 'decline@example.com',
        quantity: 1,
      });
      const declineEmail = sentWaitlistEmails.find((e) => e.to === 'decline@example.com')!;
      const declineToken = declineEmail.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];
      const declineRes = await request(app).post(`/api/waitlist/offers/${declineToken}/decline`);
      expect(declineRes.status).toBe(200);
      expect((await prisma.ticketTier.findUniqueOrThrow({ where: { id: declineTier.id } })).status).toBe(
        TicketTierStatus.ACTIVE
      );
    });

    it('enforces minPerOrder on joinWaitlist while preserving claimability of existing offers when minPerOrder increases later', async () => {
      vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValue({
        id: `pi_min_${nanoid(8)}`,
        client_secret: `pi_min_secret_${nanoid(8)}`,
        status: 'requires_payment_method',
        metadata: {},
      } as any);

      const event = await createPublishedEvent({ slugSuffix: 'min-order' });
      const tier = await createTier(event.id, {
        totalCapacity: 5,
        soldQuantity: 5,
        minPerOrder: 2,
        maxPerOrder: 4,
      });

      const belowMinRes = await request(app)
        .post(`/api/events/${event.slug}/waitlist`)
        .send({
          ticketTierId: tier.id,
          customerName: 'Below Min',
          customerEmail: 'belowmin@example.com',
          quantity: 1,
        });
      expect(belowMinRes.status).toBe(400);
      expect(belowMinRes.body.error.message).toMatch(/at least 2/i);

      // Create an offer when minPerOrder is 1, then raise minPerOrder to 2
      const dynamicTier = await createTier(event.id, {
        totalCapacity: 5,
        soldQuantity: 4,
        minPerOrder: 1,
        maxPerOrder: 4,
        status: TicketTierStatus.SOLD_OUT,
      });
      await joinWaitlist({
        eventId: event.id,
        ticketTierId: dynamicTier.id,
        customerName: 'Grandfathered Guest',
        customerEmail: 'grandfathered@example.com',
        quantity: 1,
      });
      const email = sentWaitlistEmails.find((e) => e.to === 'grandfathered@example.com')!;
      const token = email.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];

      // Organizer raises minPerOrder from 1 -> 2 after offer was already issued
      await prisma.ticketTier.update({
        where: { id: dynamicTier.id },
        data: { minPerOrder: 2 },
      });

      const checkout = await createCheckoutSession({
        eventId: event.id,
        items: [{ ticketTierId: dynamicTier.id, quantity: 1 }],
        customerName: 'Grandfathered Guest',
        customerEmail: 'grandfathered@example.com',
        customerPhone: '+14155550104',
        offerToken: token,
      });
      expect(checkout.status).toBe(OrderStatus.PENDING);
    });

    it('paid partial offer claim releases unused reservation and advances next FIFO attendee post-commit', async () => {
      vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValue({
        id: `pi_part_${nanoid(8)}`,
        client_secret: `pi_part_secret_${nanoid(8)}`,
        status: 'requires_payment_method',
        metadata: {},
      } as any);

      const event = await createPublishedEvent({ slugSuffix: 'paid-partial' });
      const tier = await createTier(event.id, {
        priceInCents: 3000,
        totalCapacity: 5,
        soldQuantity: 5,
        minPerOrder: 1,
        maxPerOrder: 4,
      });

      await joinWaitlist({
        eventId: event.id,
        ticketTierId: tier.id,
        customerName: 'First Wants Two',
        customerEmail: 'first.two@example.com',
        quantity: 2,
      });
      await joinWaitlist({
        eventId: event.id,
        ticketTierId: tier.id,
        customerName: 'Second Wants One',
        customerEmail: 'second.one@example.com',
        quantity: 1,
      });

      // Release 2 tickets -> First gets offered 2
      await prisma.ticketTier.update({ where: { id: tier.id }, data: { totalCapacity: 7 } });
      await processWaitlistForTier(tier.id);

      const firstEmail = sentWaitlistEmails.find((e) => e.to === 'first.two@example.com')!;
      const firstToken = firstEmail.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];

      // First claims only 1 of their 2 offered paid tickets
      const checkout = await createCheckoutSession({
        eventId: event.id,
        items: [{ ticketTierId: tier.id, quantity: 1 }],
        customerName: 'First Wants Two',
        customerEmail: 'first.two@example.com',
        customerPhone: '+14155550105',
        offerToken: firstToken,
      });
      expect(checkout.status).toBe(OrderStatus.PENDING);

      // Post-commit, Second must have been automatically offered the released 1 ticket!
      const secondEntry = await prisma.ticketWaitlistEntry.findFirstOrThrow({
        where: { ticketTierId: tier.id, customerEmail: 'second.one@example.com' },
      });
      expect(secondEntry.status).toBe(WaitlistEntryStatus.OFFERED);

      const secondEmail = sentWaitlistEmails.find((e) => e.to === 'second.one@example.com');
      expect(secondEmail).toBeDefined();
      expect(secondEmail?.quantity).toBe(1);
    });
  });

  describe('4. Issue A — Durable Resend + EmailOutbox Delivery, Retries, Expiry Cancellation & Token Security', () => {
    it('enqueues WAITLIST_OFFER atomically without persisting raw tokens, delivers via Resend with deterministic idempotency key, cleans Redis secret, and redacts logs', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'outbox-resend' });
      const tier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });

      await joinWaitlist({
        eventId: event.id,
        ticketTierId: tier.id,
        customerName: 'Resend Guest',
        customerEmail: 'resend.guest@example.com',
        quantity: 1,
      });

      const prevResendKey = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_wsb_key_999';
      setEmailServiceTestOptions({ useResendInTest: true });

      const capturedFetchBodies: Array<{ body: string; headers: Record<string, string> }> = [];
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const headers: Record<string, string> = {};
        if (init?.headers) {
          const h = new Headers(init.headers as any);
          h.forEach((v, k) => {
            headers[k.toLowerCase()] = v;
          });
        }
        capturedFetchBodies.push({ body: String(init?.body || ''), headers });
        return new Response(JSON.stringify({ id: 'resend_msg_wsb_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await prisma.ticketTier.update({ where: { id: tier.id }, data: { totalCapacity: 3 } });
        const outcome = await processWaitlistForTier(tier.id);
        expect(outcome.offersCreated).toBe(1);

        const offer = await prisma.ticketWaitlistOffer.findFirstOrThrow({
          where: { ticketTierId: tier.id },
        });
        const outbox = await prisma.emailOutbox.findUniqueOrThrow({
          where: { dedupeKey: buildWaitlistOfferDedupeKey(offer.id) },
        });

        expect(outbox.type).toBe(EmailOutboxType.WAITLIST_OFFER);
        expect(outbox.status).toBe(EmailOutboxStatus.SENT);
        expect(outbox.provider).toBe('resend');
        expect(outbox.providerMessageId).toBe('resend_msg_wsb_1');
        expect(outbox.idempotencyKey).toBe(buildWaitlistOfferIdempotencyKey(offer.id));

        // Raw offer token must NEVER be stored in EmailOutbox.contentSnapshot
        const snapshotJson = JSON.stringify(outbox.contentSnapshot);
        expect(snapshotJson).not.toContain('wlot_');
        expect(snapshotJson).not.toContain('offerToken=');

        // Resend was called with deterministic idempotency key and both claim & decline confirmation URLs
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(capturedFetchBodies[0].headers['idempotency-key']).toBe(
          buildWaitlistOfferIdempotencyKey(offer.id)
        );
        const sentPayload = JSON.parse(capturedFetchBodies[0].body);
        expect(sentPayload.html).toContain('offerToken=wlot_');
        expect(sentPayload.html).toContain('action=decline');
        const tokenMatch = sentPayload.text.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/);
        expect(tokenMatch).not.toBeNull();
        const rawToken = tokenMatch![1];

        // Redis secret was deleted after successful delivery
        const remainingSecret = await getRedisClient().get(
          `${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${outbox.id}`
        );
        expect(remainingSecret).toBeNull();

        // Offer delivery metadata updated
        expect(offer.notificationSentAt).not.toBeNull();
        expect(offer.notificationAttempts).toBe(1);
        expect(offer.notificationError).toBeNull();

        // Logs never contain raw offer token
        const allLogs = [
          ...logSpy.mock.calls,
          ...infoSpy.mock.calls,
          ...errSpy.mock.calls,
        ]
          .flat()
          .join(' ');
        expect(allLogs).not.toContain(rawToken);
      } finally {
        if (prevResendKey === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = prevResendKey;
      }
    });

    it('rolls back offer creation cleanly if Redis secret staging fails', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'redis-fail' });
      const tier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });

      await joinWaitlist({
        eventId: event.id,
        ticketTierId: tier.id,
        customerName: 'Rollback Guest',
        customerEmail: 'rollback@example.com',
        quantity: 1,
      });

      await prisma.ticketTier.update({ where: { id: tier.id }, data: { totalCapacity: 3 } });

      const redis = getRedisClient();
      vi.spyOn(redis, 'setPx').mockRejectedValueOnce(new Error('Simulated Redis outage'));

      await expect(processWaitlistForTier(tier.id)).rejects.toThrow(/Simulated Redis outage/);

      // Entry stayed WAITING, no offer committed, no outbox row committed, reservedQuantity stays 0
      const entry = await prisma.ticketWaitlistEntry.findFirstOrThrow({
        where: { ticketTierId: tier.id },
      });
      expect(entry.status).toBe(WaitlistEntryStatus.WAITING);

      const offers = await prisma.ticketWaitlistOffer.findMany({
        where: { ticketTierId: tier.id },
      });
      expect(offers).toHaveLength(0);

      const reloadedTier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tier.id } });
      expect(reloadedTier.reservedQuantity).toBe(0);
    });

    it('retries transient Resend 503 via EmailOutbox, cancels if expired before dispatch, and prioritizes WAITLIST_OFFER ahead of PRE_LAUNCH_TICKETS_LIVE', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'outbox-retry' });
      const tier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });

      await joinWaitlist({
        eventId: event.id,
        ticketTierId: tier.id,
        customerName: 'Retry Guest',
        customerEmail: 'retry.guest@example.com',
        quantity: 1,
      });

      const prevResendKey = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_wsb_retry_key';
      setEmailServiceTestOptions({ useResendInTest: true });

      let attempt = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ name: 'internal_server_error', message: 'Transient 503' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ id: 'resend_msg_retry_ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      try {
        await prisma.ticketTier.update({ where: { id: tier.id }, data: { totalCapacity: 3 } });
        await processWaitlistForTier(tier.id);

        const offer = await prisma.ticketWaitlistOffer.findFirstOrThrow({
          where: { ticketTierId: tier.id },
        });
        const outbox = await prisma.emailOutbox.findUniqueOrThrow({
          where: { dedupeKey: buildWaitlistOfferDedupeKey(offer.id) },
        });
        expect(outbox.status).toBe(EmailOutboxStatus.PENDING);
        expect(outbox.attempts).toBe(1);

        // Insert a much older bulk PRE_LAUNCH_TICKETS_LIVE outbox row to verify transactional priority
        const bulkId = `bulk_${nanoid(8)}`;
        await prisma.emailOutbox.create({
          data: {
            id: bulkId,
            dedupeKey: `pre_launch_live:${bulkId}`,
            type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
            status: EmailOutboxStatus.PENDING,
            eventId: event.id,
            recipientEmail: 'bulk@example.com',
            idempotencyKey: `pre-launch-live:${bulkId}`,
            contentSnapshot: { templateVersion: 1 },
            nextAttemptAt: new Date('2000-01-01T00:00:00.000Z'),
            createdAt: new Date('2000-01-01T00:00:00.000Z'),
          },
        });
        createdOutboxIds.push(bulkId);

        // Make WAITLIST_OFFER due ahead of any current-time rows, yet strictly newer than bulkId:
        // transactional WAITLIST_OFFER must still be claimed ahead of older PRE_LAUNCH_TICKETS_LIVE!
        await prisma.emailOutbox.update({
          where: { id: outbox.id },
          data: {
            nextAttemptAt: new Date('2000-01-02T00:00:00.000Z'),
            createdAt: new Date('2000-01-02T00:00:00.000Z'),
          },
        });
        const batch = await claimPendingEmailOutboxBatch({ batchSize: 1 });
        expect(batch.claimed).toHaveLength(1);
        expect(batch.claimed[0].id).toBe(outbox.id);

        // Second attempt succeeds via Resend
        const retryOutcome = await processClaimedEmailOutboxItem(batch.claimed[0], batch.workerId);
        expect(retryOutcome).toBe('accepted');

        const finalOutbox = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
        expect(finalOutbox.status).toBe(EmailOutboxStatus.SENT);
        expect(finalOutbox.providerMessageId).toBe('resend_msg_retry_ok');

        // Verify expired offer cancels pending outbox item at dispatch time without calling Resend
        const expTier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });
        await joinWaitlist({
          eventId: event.id,
          ticketTierId: expTier.id,
          customerName: 'Exp Outbox Guest',
          customerEmail: 'exp.outbox@example.com',
          quantity: 1,
        });
        // Fail first send so outbox remains PENDING, then backdate offer expiry and process again
        attempt = 0; // force 503 on first try
        await prisma.ticketTier.update({ where: { id: expTier.id }, data: { totalCapacity: 3 } });
        await processWaitlistForTier(expTier.id);

        const expOffer = await prisma.ticketWaitlistOffer.findFirstOrThrow({
          where: { ticketTierId: expTier.id },
        });
        const expOutbox = await prisma.emailOutbox.findUniqueOrThrow({
          where: { dedupeKey: buildWaitlistOfferDedupeKey(expOffer.id) },
        });
        expect(expOutbox.status).toBe(EmailOutboxStatus.PENDING);

        // Expire the offer and make outbox due
        await prisma.ticketWaitlistOffer.update({
          where: { id: expOffer.id },
          data: { expiresAt: new Date(Date.now() - 5000) },
        });
        await prisma.emailOutbox.update({
          where: { id: expOutbox.id },
          data: {
            nextAttemptAt: new Date('2000-01-03T00:00:00.000Z'),
            createdAt: new Date('2000-01-03T00:00:00.000Z'),
          },
        });
        const expBatch = await claimPendingEmailOutboxBatch({ batchSize: 1 });
        expect(expBatch.claimed[0].id).toBe(expOutbox.id);

        const callsBeforeCancel = attempt;
        const cancelOutcome = await processClaimedEmailOutboxItem(
          expBatch.claimed[0],
          expBatch.workerId
        );
        expect(cancelOutcome).toBe('cancelled');
        expect(attempt).toBe(callsBeforeCancel); // Resend was NOT called
        expect(
          await getRedisClient().get(`${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${expOutbox.id}`)
        ).toBeNull();
      } finally {
        if (prevResendKey === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = prevResendKey;
      }
    });
  });

  describe('5. Issue D — Public Waitlist Endpoint Rate Limiting', () => {
    it('enforces IP+event, email+event, and global IP limits on POST /api/events/:slug/waitlist', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'rl-join' });
      const tier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });

      // 1. IP + event slug limit (5 requests / 15 min)
      for (let i = 0; i < WAITLIST_JOIN_IP_EVENT_MAX; i++) {
        const res = await request(app)
          .post(`/api/events/${event.slug}/waitlist`)
          .set('X-Forwarded-For', '203.0.113.10')
          .send({
            ticketTierId: tier.id,
            customerName: `Guest ${i}`,
            customerEmail: `ip-event-${i}@example.com`,
            quantity: 1,
          });
        expect(res.status).toBe(201);
      }
      const ipEventBlocked = await request(app)
        .post(`/api/events/${event.slug}/waitlist`)
        .set('X-Forwarded-For', '203.0.113.10')
        .send({
          ticketTierId: tier.id,
          customerName: 'Blocked Guest',
          customerEmail: 'ip-event-over@example.com',
          quantity: 1,
        });
      expect(ipEventBlocked.status).toBe(429);
      expect(ipEventBlocked.body.error.code).toBe('WAITLIST_RATE_LIMIT');

      // 2. Normalized email + event slug limit across distinct IPs (5 requests / 15 min)
      await resetWaitlistRateLimits();
      for (let i = 0; i < WAITLIST_JOIN_EMAIL_EVENT_MAX; i++) {
        const res = await request(app)
          .post(`/api/events/${event.slug}/waitlist`)
          .set('X-Forwarded-For', `203.0.113.${20 + i}`)
          .send({
            ticketTierId: tier.id,
            customerName: 'Same Email',
            customerEmail: i % 2 === 0 ? 'spam@example.com' : '  SPAM@EXAMPLE.COM ',
            quantity: 1,
          });
        // First is 201, subsequent duplicates 409, all count against email+event limit
        expect([201, 409]).toContain(res.status);
      }
      const emailBlocked = await request(app)
        .post(`/api/events/${event.slug}/waitlist`)
        .set('X-Forwarded-For', '203.0.113.99')
        .send({
          ticketTierId: tier.id,
          customerName: 'Same Email Over',
          customerEmail: 'spam@example.com',
          quantity: 1,
        });
      expect(emailBlocked.status).toBe(429);
      expect(emailBlocked.body.error.code).toBe('WAITLIST_RATE_LIMIT');

      // 3. Global IP limit across distinct events (15 requests / 15 min)
      await resetWaitlistRateLimits();
      for (let i = 0; i < WAITLIST_JOIN_IP_MAX; i++) {
        const res = await request(app)
          .post(`/api/events/nonexistent-event-${i}/waitlist`)
          .set('X-Forwarded-For', '203.0.113.55')
          .send({
            ticketTierId: tier.id,
            customerName: 'Probe',
            customerEmail: `probe-${i}@example.com`,
            quantity: 1,
          });
        expect(res.status).toBe(404);
      }
      const ipGlobalBlocked = await request(app)
        .post('/api/events/nonexistent-event-over/waitlist')
        .set('X-Forwarded-For', '203.0.113.55')
        .send({
          ticketTierId: tier.id,
          customerName: 'Probe Over',
          customerEmail: 'probe-over@example.com',
          quantity: 1,
        });
      expect(ipGlobalBlocked.status).toBe(429);
      expect(ipGlobalBlocked.body.error.code).toBe('WAITLIST_RATE_LIMIT');
    });

    it('enforces IP rate limits on GET /api/waitlist/offers/:token and POST /api/waitlist/offers/:token/decline', async () => {
      // Lookup limit: 30 / 15 min
      for (let i = 0; i < WAITLIST_OFFER_LOOKUP_IP_MAX; i++) {
        const res = await request(app)
          .get(`/api/waitlist/offers/wlot_fake_lookup_${i}`)
          .set('X-Forwarded-For', '198.51.100.10');
        expect(res.status).toBe(404);
      }
      const lookupBlocked = await request(app)
        .get('/api/waitlist/offers/wlot_fake_lookup_over')
        .set('X-Forwarded-For', '198.51.100.10');
      expect(lookupBlocked.status).toBe(429);
      expect(lookupBlocked.body.error.code).toBe('WAITLIST_OFFER_RATE_LIMIT');

      // Decline limit: 15 / 15 min
      for (let i = 0; i < WAITLIST_OFFER_DECLINE_IP_MAX; i++) {
        const res = await request(app)
          .post(`/api/waitlist/offers/wlot_fake_decline_${i}/decline`)
          .set('X-Forwarded-For', '198.51.100.20');
        expect(res.status).toBe(404);
      }
      const declineBlocked = await request(app)
        .post('/api/waitlist/offers/wlot_fake_decline_over/decline')
        .set('X-Forwarded-For', '198.51.100.20');
      expect(declineBlocked.status).toBe(429);
      expect(declineBlocked.body.error.code).toBe('WAITLIST_OFFER_RATE_LIMIT');
    });
  });

  describe('6. Deployment Blocker Hardening (H-1, H-2, H-3, M-1, M-2, M-3)', () => {
    it('H-1: preserves Redis delivery secrets when releaseExpiredReservations(tx) or cancelWaitlistForEventIds(ids, tx) rolls back, and deletes them post-commit', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'h1-rollback' });
      const tier = await createTier(event.id, { totalCapacity: 3, soldQuantity: 3 });

      const prevResendKey = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_h1_key';
      setEmailServiceTestOptions({ useResendInTest: true });

      // Force initial dispatch 503 so outbox stays PENDING and Redis secret remains staged
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ message: 'Transient 503' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      try {
        await joinWaitlist({
          eventId: event.id,
          ticketTierId: tier.id,
          customerName: 'Rollback Secret Guest',
          customerEmail: 'h1.guest@example.com',
          quantity: 1,
        });
        await prisma.ticketTier.update({ where: { id: tier.id }, data: { totalCapacity: 4 } });
        await processWaitlistForTier(tier.id);

        const offer = await prisma.ticketWaitlistOffer.findFirstOrThrow({
          where: { ticketTierId: tier.id },
        });
        const outbox = await prisma.emailOutbox.findUniqueOrThrow({
          where: { dedupeKey: buildWaitlistOfferDedupeKey(offer.id) },
        });
        const deliveryKey = `${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${outbox.id}`;
        expect(await getRedisClient().get(deliveryKey)).not.toBeNull();

        // 1. Force rollback inside external tx calling cancelWaitlistForEventIds
        await expect(
          prisma.$transaction(async (tx) => {
            const keys = await cancelWaitlistForEventIds([event.id], tx);
            expect(keys).toContain(deliveryKey);
            throw new Error('Simulated cancellation tx rollback');
          })
        ).rejects.toThrow(/Simulated cancellation tx rollback/);

        // Redis secret MUST remain intact after rollback
        expect(await getRedisClient().get(deliveryKey)).not.toBeNull();
        expect(
          (await prisma.emailOutbox.findUniqueOrThrow({ where: { id: outbox.id } })).status
        ).toBe(EmailOutboxStatus.PENDING);

        // 2. Link an expired pending order + reservation and force rollback after releaseExpiredReservations(tx)
        const linkedOrder = await prisma.order.create({
          data: {
            orderNumber: `OUT-H1-${nanoid(8)}`,
            eventId: event.id,
            status: OrderStatus.PENDING,
            customerEmail: 'h1.guest@example.com',
            customerName: 'Rollback Secret Guest',
            totalInCents: 5000,
            currency: 'USD',
            idempotencyKey: `idem_h1_${nanoid(8)}`,
            expiresAt: new Date(Date.now() - 60_000),
            reservations: {
              create: {
                ticketTierId: tier.id,
                quantity: 1,
                status: ReservationStatus.ACTIVE,
                expiresAt: new Date(Date.now() - 60_000),
              },
            },
          },
        });
        await prisma.ticketWaitlistOffer.update({
          where: { id: offer.id },
          data: { orderId: linkedOrder.id },
        });

        await expect(
          prisma.$transaction(async (tx) => {
            const postCommitKeys: string[] = [];
            await releaseExpiredReservations(tx, { postCommitCleanupKeys: postCommitKeys });
            expect(postCommitKeys).toContain(deliveryKey);
            throw new Error('Simulated reservation expiry tx rollback');
          })
        ).rejects.toThrow(/Simulated reservation expiry tx rollback/);

        // Redis secret MUST STILL remain intact after rollback
        expect(await getRedisClient().get(deliveryKey)).not.toBeNull();

        // 3. When cancelEventsTransactionally actually commits, Redis secret IS deleted post-commit
        await cancelEventsTransactionally({
          eventIds: [event.id],
          actorUserId: organizerUserId,
          actorEmail: 'sol@outside.vip',
          actorRole: Role.ORGANIZER,
          reason: 'Testing post-commit cleanup',
        });
        expect(await getRedisClient().get(deliveryKey)).toBeNull();
        expect(
          (await prisma.emailOutbox.findUniqueOrThrow({ where: { id: outbox.id } })).status
        ).toBe(EmailOutboxStatus.CANCELLED);
      } finally {
        if (prevResendKey === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = prevResendKey;
      }
    });

    it('H-2: defers WAITLIST_OFFER delivery during temporary isManuallySoldOut and future salesStartAt holds without destroying Redis secret, then delivers on reopen', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'h2-hold' });
      const tier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });

      const prevResendKey = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_h2_key';
      setEmailServiceTestOptions({ useResendInTest: true });

      let resendMode: 'fail503' | 'ok' = 'fail503';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        if (resendMode === 'fail503') {
          return new Response(JSON.stringify({ message: 'Initial 503' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ id: 'resend_h2_delivered' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      try {
        await joinWaitlist({
          eventId: event.id,
          ticketTierId: tier.id,
          customerName: 'Hold Guest',
          customerEmail: 'h2.hold@example.com',
          quantity: 1,
        });
        await prisma.ticketTier.update({ where: { id: tier.id }, data: { totalCapacity: 3 } });
        await processWaitlistForTier(tier.id);

        const offer = await prisma.ticketWaitlistOffer.findFirstOrThrow({
          where: { ticketTierId: tier.id },
        });
        const outbox = await prisma.emailOutbox.findUniqueOrThrow({
          where: { dedupeKey: buildWaitlistOfferDedupeKey(offer.id) },
        });
        const deliveryKey = `${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${outbox.id}`;
        expect(await getRedisClient().get(deliveryKey)).not.toBeNull();

        // 1. Temporarily mark event manually sold out and attempt dispatch
        resendMode = 'ok';
        await prisma.event.update({ where: { id: event.id }, data: { isManuallySoldOut: true } });
        await prisma.emailOutbox.update({
          where: { id: outbox.id },
          data: { nextAttemptAt: new Date('2000-01-01T00:00:00.000Z'), createdAt: new Date('2000-01-01T00:00:00.000Z') },
        });
        const holdBatch1 = await claimPendingEmailOutboxBatch({ batchSize: 1 });
        expect(holdBatch1.claimed[0].id).toBe(outbox.id);
        const holdOutcome1 = await processClaimedEmailOutboxItem(
          holdBatch1.claimed[0],
          holdBatch1.workerId
        );
        expect(holdOutcome1).toBe('retried');

        const afterManualHold = await prisma.emailOutbox.findUniqueOrThrow({
          where: { id: outbox.id },
        });
        expect(afterManualHold.status).toBe(EmailOutboxStatus.PENDING);
        expect(afterManualHold.lastErrorCode).toBe('WAITLIST_OFFER_DEFERRED_MANUAL_SOLD_OUT');
        expect(afterManualHold.nextAttemptAt.getTime()).toBeLessThan(offer.expiresAt.getTime());
        expect(await getRedisClient().get(deliveryKey)).not.toBeNull();

        // 2. Reopen manual sold-out, but temporarily move salesStartAt into future
        await prisma.event.update({ where: { id: event.id }, data: { isManuallySoldOut: false } });
        await prisma.ticketTier.update({
          where: { id: tier.id },
          data: { salesStartAt: new Date(Date.now() + 2 * 60 * 60 * 1000) },
        });
        await prisma.emailOutbox.update({
          where: { id: outbox.id },
          data: { nextAttemptAt: new Date('2000-01-01T00:00:01.000Z') },
        });
        const holdBatch2 = await claimPendingEmailOutboxBatch({ batchSize: 1 });
        expect(holdBatch2.claimed[0].id).toBe(outbox.id);
        const holdOutcome2 = await processClaimedEmailOutboxItem(
          holdBatch2.claimed[0],
          holdBatch2.workerId
        );
        expect(holdOutcome2).toBe('retried');
        const afterStartHold = await prisma.emailOutbox.findUniqueOrThrow({
          where: { id: outbox.id },
        });
        expect(afterStartHold.status).toBe(EmailOutboxStatus.PENDING);
        expect(afterStartHold.lastErrorCode).toBe('WAITLIST_OFFER_DEFERRED_SALES_NOT_STARTED');
        expect(await getRedisClient().get(deliveryKey)).not.toBeNull();

        // 3. Restore salesStartAt -> notification delivers cleanly and clears Redis secret
        await prisma.ticketTier.update({ where: { id: tier.id }, data: { salesStartAt: null } });
        await prisma.emailOutbox.update({
          where: { id: outbox.id },
          data: { nextAttemptAt: new Date('2000-01-01T00:00:02.000Z') },
        });
        const deliverBatch = await claimPendingEmailOutboxBatch({ batchSize: 1 });
        expect(deliverBatch.claimed[0].id).toBe(outbox.id);
        const deliverOutcome = await processClaimedEmailOutboxItem(
          deliverBatch.claimed[0],
          deliverBatch.workerId
        );
        expect(deliverOutcome).toBe('accepted');
        expect(
          (await prisma.emailOutbox.findUniqueOrThrow({ where: { id: outbox.id } })).status
        ).toBe(EmailOutboxStatus.SENT);
        expect(await getRedisClient().get(deliveryKey)).toBeNull();
      } finally {
        if (prevResendKey === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = prevResendKey;
      }
    });

    it('H-3: preserves full offer reservation during Stripe in-flight on paid partial claim so concurrent public checkout and Stripe failure cannot over-reserve, and cancels orphaned PaymentIntent on DB attachment failure', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'h3-partial-race' });
      // Capacity 5, sold 3, reserved 0 -> offer 2 tickets to Buyer A -> sold 3, reserved 2
      const tier = await createTier(event.id, {
        priceInCents: 4000,
        totalCapacity: 5,
        soldQuantity: 3,
        reservedQuantity: 0,
        status: TicketTierStatus.SOLD_OUT,
      });

      await joinWaitlist({
        eventId: event.id,
        ticketTierId: tier.id,
        customerName: 'Buyer A',
        customerEmail: 'buyera.h3@example.com',
        quantity: 2,
      });
      const emailA = sentWaitlistEmails.find((e) => e.to === 'buyera.h3@example.com')!;
      const tokenA = emailA.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];

      const beforeTier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tier.id } });
      expect(beforeTier.soldQuantity).toBe(3);
      expect(beforeTier.reservedQuantity).toBe(2);

      // While Stripe PaymentIntent creation is in flight for Buyer A's partial claim (1 of 2),
      // Buyer B tries to buy 1 ticket publicly, and then Stripe fails.
      let concurrentPublicError: unknown = null;
      vi.spyOn(stripe.paymentIntents, 'create').mockImplementationOnce(async () => {
        try {
          await createCheckoutSession({
            eventId: event.id,
            items: [{ ticketTierId: tier.id, quantity: 1 }],
            customerName: 'Buyer B',
            customerEmail: 'buyerb.h3@example.com',
            customerPhone: '+14155550199',
          });
        } catch (err) {
          concurrentPublicError = err;
        }
        throw new Error('Simulated Stripe PI creation failure');
      });

      await expect(
        createCheckoutSession({
          eventId: event.id,
          items: [{ ticketTierId: tier.id, quantity: 1 }],
          customerName: 'Buyer A',
          customerEmail: 'buyera.h3@example.com',
          customerPhone: '+14155550198',
          offerToken: tokenA,
        })
      ).rejects.toThrow(/Payment provider session creation failed/);

      // Buyer B MUST have been rejected during Stripe in-flight (unused ticket was NOT released prematurely)
      expect(concurrentPublicError).not.toBeNull();

      // Verify inventory invariant: sold + reserved <= totalCapacity and original offer of 2 is intact
      const afterTier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tier.id } });
      expect(afterTier.soldQuantity).toBe(3);
      expect(afterTier.reservedQuantity).toBe(2);
      expect(afterTier.soldQuantity + afterTier.reservedQuantity).toBeLessThanOrEqual(
        afterTier.totalCapacity
      );

      const offerAfterFail = await prisma.ticketWaitlistOffer.findUniqueOrThrow({
        where: { tokenHash: hashOfferToken(tokenA) },
      });
      expect(offerAfterFail.status).toBe(WaitlistOfferStatus.PENDING);
      expect(offerAfterFail.orderId).toBeNull();
      expect(offerAfterFail.quantity).toBe(2);

      // Also verify Stripe PI success followed by DB paymentReference attachment failure cancels orphaned PI
      const orphanPiId = `pi_orphan_${nanoid(8)}`;
      vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValueOnce({
        id: orphanPiId,
        client_secret: `secret_${orphanPiId}`,
        status: 'requires_payment_method',
        metadata: {},
      } as any);
      const cancelPiSpy = vi
        .spyOn(stripe.paymentIntents, 'cancel')
        .mockResolvedValueOnce({ id: orphanPiId, status: 'canceled' } as any);
      vi.spyOn(prisma.order, 'updateMany').mockResolvedValueOnce({ count: 0 });

      await expect(
        createCheckoutSession({
          eventId: event.id,
          items: [{ ticketTierId: tier.id, quantity: 1 }],
          customerName: 'Buyer A',
          customerEmail: 'buyera.h3@example.com',
          customerPhone: '+14155550198',
          offerToken: tokenA,
        })
      ).rejects.toThrow(/conflicting payment reference/i);

      expect(cancelPiSpy).toHaveBeenCalledWith(orphanPiId);
      const tierAfterAttachFail = await prisma.ticketTier.findUniqueOrThrow({
        where: { id: tier.id },
      });
      expect(tierAfterAttachFail.soldQuantity).toBe(3);
      expect(tierAfterAttachFail.reservedQuantity).toBe(2);
    });

    it('M-1: restores SOLD_OUT to ACTIVE on free partial offer claim when capacity remains', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'm1-free-partial' });
      const freeTier = await createTier(event.id, {
        priceInCents: 0,
        totalCapacity: 5,
        soldQuantity: 3,
        reservedQuantity: 0,
        status: TicketTierStatus.SOLD_OUT,
      });

      // Buyer A gets a free offer for 2 tickets (sold=3, reserved=2, status=SOLD_OUT)
      await joinWaitlist({
        eventId: event.id,
        ticketTierId: freeTier.id,
        customerName: 'Free Partial Buyer',
        customerEmail: 'freepartial@example.com',
        quantity: 2,
      });
      const freeEmail = sentWaitlistEmails.find((e) => e.to === 'freepartial@example.com')!;
      const freeToken = freeEmail.claimUrl.match(/offerToken=(wlot_[A-Za-z0-9_-]+)/)![1];

      // Buyer A claims only 1 of the 2 free tickets (no other waiter in queue)
      const res = await createCheckoutSession({
        eventId: event.id,
        items: [{ ticketTierId: freeTier.id, quantity: 1 }],
        customerName: 'Free Partial Buyer',
        customerEmail: 'freepartial@example.com',
        customerPhone: '+14155550177',
        offerToken: freeToken,
      });
      expect(res.status).toBe(OrderStatus.COMPLETED);

      const updatedTier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: freeTier.id } });
      expect(updatedTier.soldQuantity).toBe(4);
      expect(updatedTier.reservedQuantity).toBe(0);
      expect(updatedTier.status).toBe(TicketTierStatus.ACTIVE);

      // Ordinary public buyer can now claim the remaining 1 free ticket
      const publicFree = await createCheckoutSession({
        eventId: event.id,
        items: [{ ticketTierId: freeTier.id, quantity: 1 }],
        customerName: 'Public Free Buyer',
        customerEmail: 'publicfree@example.com',
        customerPhone: '+14155550178',
      });
      expect(publicFree.status).toBe(OrderStatus.COMPLETED);
    });

    it('M-2 & M-3: cleans up Redis secret when setPx times out locally after remote write, and cleans up on final-attempt REDIS_DELIVERY_READ_FAILED and retry-past-expiry', async () => {
      const event = await createPublishedEvent({ slugSuffix: 'm2-m3' });
      const tier = await createTier(event.id, { totalCapacity: 2, soldQuantity: 2 });

      await joinWaitlist({
        eventId: event.id,
        ticketTierId: tier.id,
        customerName: 'Timeout Guest',
        customerEmail: 'timeout.m2@example.com',
        quantity: 1,
      });
      await prisma.ticketTier.update({ where: { id: tier.id }, data: { totalCapacity: 3 } });

      // M-2: Simulate setPx writing remotely to Redis and then throwing a local timeout error
      const redis = getRedisClient();
      const realSetPx = redis.setPx.bind(redis);
      let writtenKey: string | null = null;
      vi.spyOn(redis, 'setPx').mockImplementationOnce(async (key, val, ttl) => {
        writtenKey = key;
        await realSetPx(key, val, ttl);
        throw new Error('Simulated Redis socket timeout after remote write');
      });

      await expect(processWaitlistForTier(tier.id)).rejects.toThrow(/Simulated Redis socket timeout/);
      expect(writtenKey).not.toBeNull();
      // Because key was pushed BEFORE setPx, catch cleanup MUST have deleted the remotely written key
      expect(await redis.get(writtenKey!)).toBeNull();

      // M-3: Final-attempt REDIS_DELIVERY_READ_FAILED attempts Redis del and marks FAILED_PERMANENT
      const offerOutcome = await processWaitlistForTier(tier.id);
      expect(offerOutcome.offersCreated).toBe(1);
      const offer = await prisma.ticketWaitlistOffer.findFirstOrThrow({
        where: { ticketTierId: tier.id },
      });
      const outbox = await prisma.emailOutbox.findUniqueOrThrow({
        where: { dedupeKey: buildWaitlistOfferDedupeKey(offer.id) },
      });
      const deliveryKey = `${WAITLIST_OFFER_DELIVERY_SECRET_PREFIX}${outbox.id}`;
      await realSetPx(deliveryKey, encryptWaitlistOfferDeliveryToken('wlot_m3_test_tok'), 60_000);

      // Re-stage outbox at final attempt (attempts = maxAttempts - 1 so claim increments to maxAttempts)
      await prisma.emailOutbox.update({
        where: { id: outbox.id },
        data: {
          status: EmailOutboxStatus.PENDING,
          attempts: outbox.maxAttempts - 1,
          nextAttemptAt: new Date('2000-01-01T00:00:00.000Z'),
          createdAt: new Date('2000-01-01T00:00:00.000Z'),
        },
      });
      const batch = await claimPendingEmailOutboxBatch({ batchSize: 1 });
      expect(batch.claimed[0].id).toBe(outbox.id);

      vi.spyOn(redis, 'get').mockRejectedValueOnce(new Error('Redis read failed on final attempt'));
      const delSpy = vi.spyOn(redis, 'del');
      const finalOutcome = await processClaimedEmailOutboxItem(batch.claimed[0], batch.workerId);
      expect(finalOutcome).toBe('failedPermanent');
      expect(delSpy).toHaveBeenCalledWith(deliveryKey);
      expect(await redis.get(deliveryKey)).toBeNull();

      // Also verify WAITLIST_OFFER_RETRY_PAST_EXPIRY cancels cleanly when offer expires in 10s (< 30s backoff)
      const prevResendKey = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_m3_exp';
      setEmailServiceTestOptions({ useResendInTest: true });
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Transient 503 near expiry' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      try {
        await prisma.ticketWaitlistOffer.update({
          where: { id: offer.id },
          data: { expiresAt: new Date(Date.now() + 10_000) },
        });
        await realSetPx(deliveryKey, encryptWaitlistOfferDeliveryToken('wlot_m3_exp_tok'), 60_000);
        await prisma.emailOutbox.update({
          where: { id: outbox.id },
          data: {
            status: EmailOutboxStatus.PENDING,
            attempts: 0,
            nextAttemptAt: new Date('2000-01-01T00:00:00.000Z'),
          },
        });
        const expBatch = await claimPendingEmailOutboxBatch({ batchSize: 1 });
        expect(expBatch.claimed[0].id).toBe(outbox.id);
        const expOutcome = await processClaimedEmailOutboxItem(
          expBatch.claimed[0],
          expBatch.workerId
        );
        expect(expOutcome).toBe('cancelled');
        const cancelledOutbox = await prisma.emailOutbox.findUniqueOrThrow({
          where: { id: outbox.id },
        });
        expect(cancelledOutbox.status).toBe(EmailOutboxStatus.CANCELLED);
        expect(cancelledOutbox.lastErrorCode).toBe('WAITLIST_OFFER_RETRY_PAST_EXPIRY');
        expect(await redis.get(deliveryKey)).toBeNull();
      } finally {
        if (prevResendKey === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = prevResendKey;
      }
    });
  });
});
