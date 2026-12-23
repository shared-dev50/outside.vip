import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EmailOutboxStatus,
  EmailOutboxType,
  EventCategory,
  EventStatus,
  PreLaunchBroadcastStatus,
  PreLaunchWaitlistEntryStatus,
  RecurrenceFrequency,
  Role,
  TicketStatus,
  TicketTierStatus,
  WaitlistEntryStatus,
  WaitlistOfferStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import {
  resetEmailServiceTestOptions,
  resetSentPreLaunchEmails,
  sentPreLaunchConfirmationEmails,
  sentPreLaunchTicketsLiveEmails,
  setEmailServiceTestOptions,
} from '../lib/email.service.js';
import {
  buildPreLaunchTicketsLiveDedupeKey,
  buildPreLaunchTicketsLiveIdempotencyKey,
  dispatchEmailOutboxItemById,
} from '../modules/notifications/emailOutbox.service.js';
import { resetPreLaunchWaitlistRateLimits } from '../modules/preLaunchWaitlist/preLaunchWaitlist.controller.js';
import {
  triggerPreLaunchBroadcast,
} from '../modules/preLaunchWaitlist/preLaunchWaitlist.service.js';
import { signPreLaunchUnsubscribeToken } from '../modules/preLaunchWaitlist/preLaunchWaitlist.tokens.js';
import { processWaitlistForTier } from '../modules/waitlist/waitlist.service.js';

describe('Workstream A Phase A3: Recovery, Confirmations, End-to-End Lifecycle, Coexistence, Reliability & Series', () => {
  const runId = nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x');
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdSeriesIds: string[] = [];

  let ownerUser: any;
  let ownerAuth: string;

  const originalResendKey = process.env.RESEND_API_KEY;
  const originalEmailFrom = process.env.EMAIL_FROM;

  const futureStart = new Date(Date.now() + 86_400_000 * 25);
  const futureEnd = new Date(Date.now() + 86_400_000 * 25 + 14_400_000);

  async function makeVerifiedOrganizer(prefix: string) {
    const suffix = `${prefix}_${runId}_${nanoid(4).replace(/[^a-z0-9]/gi, 'x')}`;
    const user = await prisma.user.create({
      data: {
        email: `pla3_${suffix}@outside.vip`,
        name: `PLA3 ${prefix}`,
        passwordHash: 'hashed_pw',
        role: Role.ORGANIZER,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        organizer: {
          create: {
            displayName: `PLA3 Org ${suffix}`,
            slug: `pla3-org-${suffix}`.toLowerCase(),
          },
        },
      },
    });
    createdUserIds.push(user.id);
    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        role: user.role,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        sessionVersion: user.sessionVersion,
      },
      env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    return { user, auth: `Bearer ${token}` };
  }

  async function createEventWithTiers(opts: {
    slugSuffix: string;
    status: EventStatus;
    seriesId?: string | null;
    occurrenceIndex?: number | null;
    startAt?: Date;
    endAt?: Date;
    tiers?: Array<{
      name: string;
      priceInCents?: number;
      totalCapacity: number;
      waitlistEnabled?: boolean;
      salesDisabled?: boolean;
    }>;
  }) {
    const sAt = opts.startAt ?? futureStart;
    const eAt = opts.endAt ?? futureEnd;
    const tiers = opts.tiers ?? [{ name: 'Free Pass', priceInCents: 0, totalCapacity: 50 }];
    const ev = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `pla3-${opts.slugSuffix}-${runId}`,
        title: `PLA3 Event ${opts.slugSuffix} ${runId}`,
        description: 'Phase A3 integration test event',
        category: EventCategory.MUSIC,
        status: opts.status,
        seriesId: opts.seriesId ?? null,
        occurrenceIndex: opts.occurrenceIndex ?? null,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Integration Hall',
        venueAddress: '200 Launch Ave',
        city: 'Austin',
        country: 'United States',
        startAt: sAt,
        endAt: eAt,
        timezone: 'America/Chicago',
        showOnExplore: true,
        ticketTiers: {
          create: tiers.map((t) => ({
            name: t.name,
            priceInCents: t.priceInCents ?? 0,
            currency: 'USD',
            totalCapacity: t.totalCapacity,
            waitlistEnabled: Boolean(t.waitlistEnabled),
            salesDisabled: Boolean(t.salesDisabled),
            status: t.salesDisabled ? TicketTierStatus.PAUSED : TicketTierStatus.ACTIVE,
          })),
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(ev.id);
    return ev;
  }

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
    ({ user: ownerUser, auth: ownerAuth } = await makeVerifiedOrganizer('owner'));
  }, 30000);

  beforeEach(async () => {
    resetSentPreLaunchEmails();
    resetEmailServiceTestOptions();
    await resetPreLaunchWaitlistRateLimits();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetEmailServiceTestOptions();
    if (originalResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalResendKey;
    if (originalEmailFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = originalEmailFrom;
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      const orders = await prisma.order.findMany({
        where: { eventId: { in: createdEventIds } },
        select: { id: true },
      });
      const orderIds = orders.map((o) => o.id);
      if (orderIds.length > 0) {
        await prisma.emailOutbox
          .deleteMany({ where: { orderId: { in: orderIds } } })
          .catch(() => {});
        await prisma.ticketReservation
          .deleteMany({ where: { orderId: { in: orderIds } } })
          .catch(() => {});
        await prisma.ticket.deleteMany({ where: { orderId: { in: orderIds } } }).catch(() => {});
        await prisma.orderItem
          .deleteMany({ where: { orderId: { in: orderIds } } })
          .catch(() => {});
        await prisma.order.deleteMany({ where: { id: { in: orderIds } } }).catch(() => {});
      }
      await prisma.emailOutbox
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.ticketWaitlistOffer
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.ticketWaitlistEntry
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.preLaunchWaitlistEntry
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.ticketTier
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.event
        .deleteMany({ where: { id: { in: createdEventIds } } })
        .catch(() => {});
    }
    if (createdSeriesIds.length > 0) {
      await prisma.eventSeries
        .deleteMany({ where: { id: { in: createdSeriesIds } } })
        .catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await prisma.organizerProfile
        .deleteMany({ where: { userId: { in: createdUserIds } } })
        .catch(() => {});
      await prisma.user
        .deleteMany({ where: { id: { in: createdUserIds } } })
        .catch(() => {});
    }
  }, 30000);

  it('1. Broadcast failure recovery handles pre-insert failure, partial-insert failure, and concurrent notify/recover requests with zero duplicates', async () => {
    // --- Case A: Failure BEFORE any EmailOutbox rows are created ---
    const evZero = await createEventWithTiers({
      slugSuffix: 'rec-zero',
      status: EventStatus.PUBLISHED,
    });
    const zeroEntries = await Promise.all([
      prisma.preLaunchWaitlistEntry.create({
        data: {
          eventId: evZero.id,
          fullName: 'Zero One',
          email: 'zero1@example.com',
          normalizedEmail: 'zero1@example.com',
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
      }),
      prisma.preLaunchWaitlistEntry.create({
        data: {
          eventId: evZero.id,
          fullName: 'Zero Two',
          email: 'zero2@example.com',
          normalizedEmail: 'zero2@example.com',
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
      }),
    ]);

    await expect(
      triggerPreLaunchBroadcast({
        eventId: evZero.id,
        actorUserId: ownerUser.id,
        enqueueHookForTest: async () => {
          throw new Error('DB connection dropped before insert');
        },
      })
    ).rejects.toThrow('DB connection dropped before insert');

    // Event stays PUBLISHED, status is ENQUEUE_FAILED, 0 outbox rows exist, canRecover=true
    const failedView = await request(app)
      .get(`/api/organizer/events/${evZero.id}/pre-launch-waitlist`)
      .set('Authorization', ownerAuth);
    expect(failedView.status).toBe(200);
    expect(failedView.body.data.event.status).toBe(EventStatus.PUBLISHED);
    expect(failedView.body.data.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUE_FAILED);
    expect(failedView.body.data.broadcast.canTrigger).toBe(false);
    expect(failedView.body.data.broadcast.canRecover).toBe(true);
    expect(failedView.body.data.delivery.totalQueuedRecords).toBe(0);
    const originalInitiatedAt = failedView.body.data.broadcast.initiatedAt;
    expect(originalInitiatedAt).toBeTruthy();

    // Accidental retry of normal /notify is still blocked (409)
    const blockedNotify = await request(app)
      .post(`/api/organizer/events/${evZero.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(blockedNotify.status).toBe(409);
    expect(blockedNotify.body.error?.code).toBe('PRE_LAUNCH_BROADCAST_ALREADY_INITIATED');

    // Explicit concurrent recovery calls -> exactly 1 succeeds (202), others get 409, zero duplicates
    const [rec1, rec2, rec3] = await Promise.all([
      request(app)
        .post(`/api/organizer/events/${evZero.id}/pre-launch-waitlist/notify/recover`)
        .set('Authorization', ownerAuth)
        .send({}),
      request(app)
        .post(`/api/organizer/events/${evZero.id}/pre-launch-waitlist/notify/recover`)
        .set('Authorization', ownerAuth)
        .send({}),
      request(app)
        .post(`/api/organizer/events/${evZero.id}/pre-launch-waitlist/notify/recover`)
        .set('Authorization', ownerAuth)
        .send({}),
    ]);

    const recStatuses = [rec1.status, rec2.status, rec3.status].sort();
    expect(recStatuses).toEqual([202, 409, 409]);
    const recSuccess = [rec1, rec2, rec3].find((r) => r.status === 202)!;
    expect(recSuccess.body.data.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(recSuccess.body.data.broadcast.enqueuedCount).toBe(zeroEntries.length);
    expect(recSuccess.body.data.broadcast.alreadyExistedCount).toBe(0);
    // Original initiation timestamp preserved (same broadcast, not a second one)
    expect(new Date(recSuccess.body.data.broadcast.initiatedAt).toISOString()).toBe(
      new Date(originalInitiatedAt).toISOString()
    );

    const zeroOutbox = await prisma.emailOutbox.findMany({
      where: { eventId: evZero.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(zeroOutbox).toHaveLength(2);

    // Recovery after ENQUEUED is rejected (409 PRE_LAUNCH_BROADCAST_NOT_RECOVERABLE)
    const afterEnqueuedRecover = await request(app)
      .post(`/api/organizer/events/${evZero.id}/pre-launch-waitlist/notify/recover`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(afterEnqueuedRecover.status).toBe(409);
    expect(afterEnqueuedRecover.body.error?.code).toBe('PRE_LAUNCH_BROADCAST_NOT_RECOVERABLE');

    // --- Case B: Failure AFTER partial EmailOutbox creation (1 SENT, 1 PENDING, 1 missing) ---
    const evPartial = await createEventWithTiers({
      slugSuffix: 'rec-partial',
      status: EventStatus.PUBLISHED,
    });
    const [pEntry1, pEntry2, pEntry3] = await Promise.all([
      prisma.preLaunchWaitlistEntry.create({
        data: {
          eventId: evPartial.id,
          fullName: 'Partial Sent',
          email: 'psent@example.com',
          normalizedEmail: 'psent@example.com',
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
      }),
      prisma.preLaunchWaitlistEntry.create({
        data: {
          eventId: evPartial.id,
          fullName: 'Partial Pending',
          email: 'ppending@example.com',
          normalizedEmail: 'ppending@example.com',
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
      }),
      prisma.preLaunchWaitlistEntry.create({
        data: {
          eventId: evPartial.id,
          fullName: 'Partial Missing',
          email: 'pmissing@example.com',
          normalizedEmail: 'pmissing@example.com',
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
      }),
    ]);

    const initiatedAt = new Date(Date.now() + 1000);
    await prisma.event.update({
      where: { id: evPartial.id },
      data: {
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUE_FAILED,
        preLaunchNotifiedAt: initiatedAt,
        preLaunchNotifiedByUserId: ownerUser.id,
        preLaunchBroadcastRecipientCount: 3,
        preLaunchBroadcastError: 'Simulated crash after partial batch',
      },
    });

    const baseSnap = (entry: any) => ({
      templateVersion: 1,
      eventId: evPartial.id,
      entryId: entry.id,
      clientOrigin: 'https://outside.vip',
      fromEmail: 'Outside.vip <no-reply@out-side.vip>',
      recipientName: entry.fullName,
      eventTitle: evPartial.title,
      eventSlug: evPartial.slug,
      eventStartAtIso: evPartial.startAt.toISOString(),
      eventTimezone: 'America/Chicago',
      venueName: evPartial.venueName,
      city: evPartial.city,
      organizerName: 'PLA3 Org',
    });

    await prisma.emailOutbox.createMany({
      data: [
        {
          dedupeKey: buildPreLaunchTicketsLiveDedupeKey(evPartial.id, pEntry1.id),
          idempotencyKey: buildPreLaunchTicketsLiveIdempotencyKey(evPartial.id, pEntry1.id),
          type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
          status: EmailOutboxStatus.SENT,
          eventId: evPartial.id,
          preLaunchEntryId: pEntry1.id,
          recipientEmail: pEntry1.normalizedEmail,
          contentSnapshot: baseSnap(pEntry1),
          sentAt: new Date(),
        },
        {
          dedupeKey: buildPreLaunchTicketsLiveDedupeKey(evPartial.id, pEntry2.id),
          idempotencyKey: buildPreLaunchTicketsLiveIdempotencyKey(evPartial.id, pEntry2.id),
          type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
          status: EmailOutboxStatus.PENDING,
          eventId: evPartial.id,
          preLaunchEntryId: pEntry2.id,
          recipientEmail: pEntry2.normalizedEmail,
          contentSnapshot: baseSnap(pEntry2),
        },
      ],
    });

    const partialRecRes = await request(app)
      .post(`/api/organizer/events/${evPartial.id}/pre-launch-waitlist/notify/recover`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(partialRecRes.status).toBe(202);
    expect(partialRecRes.body.data.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(partialRecRes.body.data.broadcast.enqueuedCount).toBe(1); // ONLY pEntry3 created
    expect(partialRecRes.body.data.broadcast.alreadyExistedCount).toBe(2); // pEntry1 & pEntry2 untouched
    expect(partialRecRes.body.data.broadcast.recipientCount).toBe(3);

    const partialOutboxAfter = await prisma.emailOutbox.findMany({
      where: { eventId: evPartial.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(partialOutboxAfter).toHaveLength(3);
    expect(
      partialOutboxAfter.find((o) => o.preLaunchEntryId === pEntry1.id)?.status
    ).toBe(EmailOutboxStatus.SENT);
    expect(
      partialOutboxAfter.find((o) => o.preLaunchEntryId === pEntry2.id)?.status
    ).toBe(EmailOutboxStatus.PENDING);
    expect(
      partialOutboxAfter.find((o) => o.preLaunchEntryId === pEntry3.id)?.status
    ).toBe(EmailOutboxStatus.PENDING);

    // --- Case C: Concurrent normal POST /notify requests on a NOT_STARTED event ---
    const evConc = await createEventWithTiers({
      slugSuffix: 'conc-notify',
      status: EventStatus.PUBLISHED,
    });
    await prisma.preLaunchWaitlistEntry.create({
      data: {
        eventId: evConc.id,
        fullName: 'Concurrent Guest',
        email: 'conc@example.com',
        normalizedEmail: 'conc@example.com',
        status: PreLaunchWaitlistEntryStatus.ACTIVE,
      },
    });

    const [n1, n2, n3] = await Promise.all([
      request(app)
        .post(`/api/organizer/events/${evConc.id}/pre-launch-waitlist/notify`)
        .set('Authorization', ownerAuth)
        .send({}),
      request(app)
        .post(`/api/organizer/events/${evConc.id}/pre-launch-waitlist/notify`)
        .set('Authorization', ownerAuth)
        .send({}),
      request(app)
        .post(`/api/organizer/events/${evConc.id}/pre-launch-waitlist/notify`)
        .set('Authorization', ownerAuth)
        .send({}),
    ]);

    expect([n1.status, n2.status, n3.status].sort()).toEqual([202, 409, 409]);
    const concOutbox = await prisma.emailOutbox.findMany({
      where: { eventId: evConc.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(concOutbox).toHaveLength(1);
  });

  it('2. Unpublishing to DRAFT preserves valid registrations and still delivers pending PRE_LAUNCH_CONFIRMATION while cancelling pending PRE_LAUNCH_TICKETS_LIVE', async () => {
    const ev = await createEventWithTiers({
      slugSuffix: 'conf-unpub',
      status: EventStatus.PRE_LAUNCH,
    });

    // Attendee registers -> PRE_LAUNCH_CONFIRMATION is PENDING
    const regRes = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Valid Registrant', email: 'validreg@example.com' });
    expect(regRes.status).toBe(201);
    const entryId = regRes.body.data.entry.id;

    // Organizer temporarily unpublishes PRE_LAUNCH -> DRAFT BEFORE confirmation dispatches
    const unpubRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/unpublish`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(unpubRes.status).toBe(200);

    // Registration remains ACTIVE
    const entryAfterUnpub = await prisma.preLaunchWaitlistEntry.findUnique({
      where: { id: entryId },
    });
    expect(entryAfterUnpub?.status).toBe(PreLaunchWaitlistEntryStatus.ACTIVE);

    // Pending PRE_LAUNCH_CONFIRMATION MUST NOT be silently cancelled on unpublish — dispatches cleanly!
    const confOutbox = await prisma.emailOutbox.findFirst({
      where: { preLaunchEntryId: entryId, type: EmailOutboxType.PRE_LAUNCH_CONFIRMATION },
    });
    expect(confOutbox?.status).toBe(EmailOutboxStatus.PENDING);

    const confOutcome = await dispatchEmailOutboxItemById(confOutbox!.id);
    expect(confOutcome).toBe('accepted');
    expect(sentPreLaunchConfirmationEmails).toHaveLength(1);
    expect(sentPreLaunchConfirmationEmails[0].to).toBe('validreg@example.com');

    // Now publish, initiate tickets-live broadcast, then unpublish -> pending PRE_LAUNCH_TICKETS_LIVE IS cancelled
    await request(app)
      .post(`/api/organizer/events/${ev.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({});
    await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});

    const liveOutboxBefore = await prisma.emailOutbox.findFirst({
      where: { preLaunchEntryId: entryId, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(liveOutboxBefore?.status).toBe(EmailOutboxStatus.PENDING);

    await request(app)
      .post(`/api/organizer/events/${ev.id}/unpublish`)
      .set('Authorization', ownerAuth)
      .send({});

    const liveOutboxAfter = await prisma.emailOutbox.findUnique({
      where: { id: liveOutboxBefore!.id },
    });
    expect(liveOutboxAfter?.status).toBe(EmailOutboxStatus.CANCELLED);

    // And registration STILL remains ACTIVE
    const entryStillActive = await prisma.preLaunchWaitlistEntry.findUnique({
      where: { id: entryId },
    });
    expect(entryStillActive?.status).toBe(PreLaunchWaitlistEntryStatus.ACTIVE);
  });

  it('3. Full end-to-end lifecycle: DRAFT -> PRE_LAUNCH -> register/unsubscribe/re-register -> PUBLISHED (partial capacity + disabled tier) -> broadcast -> checkout -> capacity increase & enable tier 2 without duplicate broadcast', async () => {
    // 1. Create DRAFT with 2 free tiers
    const createRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', ownerAuth)
      .send({
        title: `E2E Journey ${runId}`,
        description: 'Complete lifecycle test',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Journey Hall',
        venueAddress: '1 Journey Way',
        city: 'Austin',
        country: 'United States',
        startAt: futureStart.toISOString(),
        endAt: futureEnd.toISOString(),
        status: 'DRAFT',
        showOnExplore: true,
        ticketTiers: [
          { name: 'Tier 1 Early', priceInCents: 0, totalCapacity: 50, maxPerOrder: 4 },
          { name: 'Tier 2 General', priceInCents: 0, totalCapacity: 100, maxPerOrder: 4 },
        ],
      });
    expect(createRes.status).toBe(201);
    const ev = createRes.body.data.event;
    createdEventIds.push(ev.id);
    const tier1 = ev.ticketTiers.find((t: any) => t.name === 'Tier 1 Early');
    const tier2 = ev.ticketTiers.find((t: any) => t.name === 'Tier 2 General');

    // DRAFT is 404 publicly
    expect((await request(app).get(`/api/events/${ev.slug}`)).status).toBe(404);

    // 2. Move DRAFT -> PRE_LAUNCH
    const preRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(preRes.status).toBe(200);
    const slug = preRes.body.data.event.slug;

    // 3. Registrations -> unsubscribe -> re-registration -> old token replay
    const aliceJoin = await request(app)
      .post(`/api/events/${slug}/pre-launch-waitlist`)
      .send({ fullName: 'Alice E2E', email: 'alice-e2e@example.com' });
    const bobJoin1 = await request(app)
      .post(`/api/events/${slug}/pre-launch-waitlist`)
      .send({ fullName: 'Bob E2E', email: 'bob-e2e@example.com' });
    const carolJoin = await request(app)
      .post(`/api/events/${slug}/pre-launch-waitlist`)
      .send({ fullName: 'Carol E2E', email: 'carol-e2e@example.com' });
    expect(aliceJoin.status).toBe(201);
    expect(bobJoin1.status).toBe(201);
    expect(carolJoin.status).toBe(201);

    const bobToken1 = signPreLaunchUnsubscribeToken(bobJoin1.body.data.entry.id);
    await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .send({ token: bobToken1 });
    await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .send({ token: signPreLaunchUnsubscribeToken(carolJoin.body.data.entry.id) });

    // Bob re-registers with fresh ID; replaying Bob's old token does NOT unsubscribe new entry
    const bobJoin2 = await request(app)
      .post(`/api/events/${slug}/pre-launch-waitlist`)
      .send({ fullName: 'Bob E2E', email: 'bob-e2e@example.com' });
    expect(bobJoin2.status).toBe(201);
    expect(bobJoin2.body.data.entry.id).not.toBe(bobJoin1.body.data.entry.id);

    await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .send({ token: bobToken1 });

    // 4. PRE_LAUNCH -> PUBLISHED with partial capacity (2) on Tier 1 and Tier 2 disabled
    const pubRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({
        tierOverrides: [
          { tierId: tier1.id, totalCapacity: 2, salesDisabled: false },
          { tierId: tier2.id, totalCapacity: 40, salesDisabled: true },
        ],
      });
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.data.event.slug).toBe(slug);

    // 5. Trigger one-time broadcast -> notifies ONLY Alice + Bob's new active entry (2 total)
    const bcastRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(bcastRes.status).toBe(202);
    expect(bcastRes.body.data.broadcast.enqueuedCount).toBe(2);

    const liveRows = await prisma.emailOutbox.findMany({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(liveRows).toHaveLength(2);
    for (const row of liveRows) {
      expect(await dispatchEmailOutboxItemById(row.id)).toBe('accepted');
    }
    expect(sentPreLaunchTicketsLiveEmails.map((m) => m.to).sort()).toEqual([
      'alice-e2e@example.com',
      'bob-e2e@example.com',
    ]);

    // 6. Normal public checkout consumes Tier 1's partial capacity (2 tickets -> Order COMPLETED + ISSUED tickets)
    const checkoutT1 = await request(app)
      .post('/api/checkout/create-session')
      .send({
        eventId: ev.id,
        items: [{ ticketTierId: tier1.id, quantity: 2 }],
        customerName: 'Alice E2E',
        customerEmail: 'alice-e2e@example.com',
        customerPhone: '+14155552671',
      });
    expect([200, 201]).toContain(checkoutT1.status);
    const issuedCount = await prisma.ticket.count({
      where: { eventId: ev.id, status: TicketStatus.ISSUED },
    });
    expect(issuedCount).toBe(2);

    // Tier 1 is now sold out at capacity 2; Tier 2 is disabled -> both rejected
    const soldOutT1 = await request(app)
      .post('/api/checkout/create-session')
      .send({
        eventId: ev.id,
        items: [{ ticketTierId: tier1.id, quantity: 1 }],
        customerName: 'Bob E2E',
        customerEmail: 'bob-e2e@example.com',
        customerPhone: '+14155552672',
      });
    expect(soldOutT1.status).toBe(409);

    const disabledT2 = await request(app)
      .post('/api/checkout/create-session')
      .send({
        eventId: ev.id,
        items: [{ ticketTierId: tier2.id, quantity: 1 }],
        customerName: 'Bob E2E',
        customerEmail: 'bob-e2e@example.com',
        customerPhone: '+14155552672',
      });
    expect(disabledT2.status).toBe(400);

    // 7. Later: organizer increases Tier 1 capacity to 10 AND enables Tier 2 -> NO new broadcast triggered!
    const expandRes = await request(app)
      .patch(`/api/organizer/events/${ev.id}`)
      .set('Authorization', ownerAuth)
      .send({
        ticketTiers: [
          { id: tier1.id, name: 'Tier 1 Early', priceInCents: 0, totalCapacity: 10, salesDisabled: false },
          { id: tier2.id, name: 'Tier 2 General', priceInCents: 0, totalCapacity: 40, salesDisabled: false },
        ],
      });
    expect(expandRes.status).toBe(200);

    const liveRowsAfterExpand = await prisma.emailOutbox.findMany({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(liveRowsAfterExpand).toHaveLength(2); // Strictly unchanged!

    // Normal checkout now works for Tier 2
    const checkoutT2 = await request(app)
      .post('/api/checkout/create-session')
      .send({
        eventId: ev.id,
        items: [{ ticketTierId: tier2.id, quantity: 1 }],
        customerName: 'Bob E2E',
        customerEmail: 'bob-e2e@example.com',
        customerPhone: '+14155552672',
      });
    expect([200, 201]).toContain(checkoutT2.status);
  });

  it('4. Event-wide pre-launch list and existing per-tier sold-out FIFO waitlist remain completely independent', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const ev = await createEventWithTiers({
      slugSuffix: 'coexist',
      status: EventStatus.PRE_LAUNCH,
      tiers: [{ name: 'Limited Tier', priceInCents: 0, totalCapacity: 1, waitlistEnabled: true }],
    });
    const tier = ev.ticketTiers[0];

    // 2 attendees join the event-wide Pre-launch list
    const pl1 = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .send({ fullName: 'PreLaunch One', email: 'pl1@example.com' });
    const pl2 = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .send({ fullName: 'PreLaunch Two', email: 'pl2@example.com' });
    expect(pl1.status).toBe(201);
    expect(pl2.status).toBe(201);

    // Pre-launch registrations must NOT create any TicketWaitlistEntry or inventory reservations
    expect(await prisma.ticketWaitlistEntry.count({ where: { eventId: ev.id } })).toBe(0);
    expect((await prisma.ticketTier.findUnique({ where: { id: tier.id } }))?.reservedQuantity).toBe(0);

    // Publish and send one-time pre-launch broadcast
    await request(app)
      .post(`/api/organizer/events/${ev.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({});
    await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});

    // Sell out the 1 available ticket via ordinary checkout
    const buyRes = await request(app)
      .post('/api/checkout/create-session')
      .send({
        eventId: ev.id,
        items: [{ ticketTierId: tier.id, quantity: 1 }],
        customerName: 'First Buyer',
        customerEmail: 'firstbuyer@example.com',
        customerPhone: '+14155552673',
      });
    expect([200, 201]).toContain(buyRes.status);

    // Now a new attendee joins the existing per-tier sold-out FIFO waitlist for `Limited Tier`
    const fifoJoin = await request(app)
      .post(`/api/events/${ev.slug}/waitlist`)
      .send({
        ticketTierId: tier.id,
        customerName: 'SoldOut Waiter',
        customerEmail: 'soldoutwaiter@example.com',
        quantity: 1,
      });
    expect(fifoJoin.status).toBe(201);

    // Organizer increases capacity from 1 -> 2 and triggers per-tier FIFO processing
    await prisma.ticketTier.update({
      where: { id: tier.id },
      data: { totalCapacity: 2 },
    });
    await processWaitlistForTier(tier.id);

    // Verify FIFO waitlist issued 1 offer & reserved 1 ticket strictly for the FIFO waiter
    const fifoEntries = await prisma.ticketWaitlistEntry.findMany({ where: { eventId: ev.id } });
    expect(fifoEntries).toHaveLength(1);
    expect(fifoEntries[0].customerEmail).toBe('soldoutwaiter@example.com');
    expect(fifoEntries[0].status).toBe(WaitlistEntryStatus.OFFERED);

    const fifoOffers = await prisma.ticketWaitlistOffer.findMany({ where: { eventId: ev.id } });
    expect(fifoOffers).toHaveLength(1);
    expect(fifoOffers[0].status).toBe(WaitlistOfferStatus.PENDING);

    const tierAfterFifo = await prisma.ticketTier.findUnique({ where: { id: tier.id } });
    expect(tierAfterFifo?.reservedQuantity).toBe(1);

    // Verify event-wide PreLaunchWaitlistEntry & EmailOutbox remained 100% isolated (no cross-contamination!)
    const preLaunchEntries = await prisma.preLaunchWaitlistEntry.findMany({
      where: { eventId: ev.id },
    });
    expect(preLaunchEntries).toHaveLength(2);
    expect(preLaunchEntries.map((e) => e.normalizedEmail).sort()).toEqual([
      'pl1@example.com',
      'pl2@example.com',
    ]);

    const preLaunchOutbox = await prisma.emailOutbox.findMany({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(preLaunchOutbox).toHaveLength(2);

    logSpy.mockRestore();
  });

  it('5. EmailOutbox handles transient Resend failure -> retry -> SENT, and permanent failure -> FAILED_PERMANENT without initiating another broadcast', async () => {
    const ev = await createEventWithTiers({
      slugSuffix: 'reliability',
      status: EventStatus.PUBLISHED,
    });
    const [retryEntry, permFailEntry] = await Promise.all([
      prisma.preLaunchWaitlistEntry.create({
        data: {
          eventId: ev.id,
          fullName: 'Retry Guest',
          email: 'retry@example.com',
          normalizedEmail: 'retry@example.com',
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
      }),
      prisma.preLaunchWaitlistEntry.create({
        data: {
          eventId: ev.id,
          fullName: 'Bad Address',
          email: 'bad@invalid-domain.test',
          normalizedEmail: 'bad@invalid-domain.test',
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
      }),
    ]);

    const notifyRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(notifyRes.status).toBe(202);

    const outboxRows = await prisma.emailOutbox.findMany({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    const retryOutbox = outboxRows.find((o) => o.preLaunchEntryId === retryEntry.id)!;
    const permFailOutbox = outboxRows.find((o) => o.preLaunchEntryId === permFailEntry.id)!;

    // Enable live Resend fetch path in test mode with mocked global fetch
    process.env.RESEND_API_KEY = 're_test_phase_a3_key';
    process.env.EMAIL_FROM = 'Outside.vip <no-reply@out-side.vip>';
    setEmailServiceTestOptions({ useResendInTest: true, maxRetries: 0 });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Attempt 1 on retryOutbox: Resend returns 429 rate-limit (transient -> retried!)
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          statusCode: 429,
          name: 'rate_limit_exceeded',
          message: 'Too many requests',
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const firstOutcome = await dispatchEmailOutboxItemById(retryOutbox.id, { randomFn: () => 0 });
    expect(firstOutcome).toBe('retried');

    const retryMidState = await prisma.emailOutbox.findUnique({ where: { id: retryOutbox.id } });
    expect(retryMidState?.status).toBe(EmailOutboxStatus.PENDING);
    expect(retryMidState?.attempts).toBe(1);
    expect(retryMidState!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() - 1000);

    // Move nextAttemptAt to the past to execute retry attempt 2 -> Resend returns 200 OK
    await prisma.emailOutbox.update({
      where: { id: retryOutbox.id },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 're_pl_retry_ok_001' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const secondOutcome = await dispatchEmailOutboxItemById(retryOutbox.id);
    expect(secondOutcome).toBe('accepted');

    // Attempt 1 on permFailOutbox: Resend returns 422 validation_error (permanent -> FAILED_PERMANENT!)
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          statusCode: 422,
          name: 'validation_error',
          message: 'Invalid recipient address',
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const permOutcome = await dispatchEmailOutboxItemById(permFailOutbox.id);
    expect(permOutcome).toBe('failedPermanent');

    // Verify organizer endpoint reflects live per-recipient EmailOutbox status accurately
    const statusView = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist`)
      .set('Authorization', ownerAuth);
    expect(statusView.status).toBe(200);
    expect(statusView.body.data.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(statusView.body.data.broadcast.canTrigger).toBe(false);
    expect(statusView.body.data.broadcast.canRecover).toBe(false);
    expect(statusView.body.data.delivery).toEqual({
      totalQueuedRecords: 2,
      queuedCount: 0,
      sentCount: 1,
      failedCount: 1,
      cancelledCount: 0,
    });

    const retryEntryView = statusView.body.data.entries.find((e: any) => e.id === retryEntry.id);
    const permEntryView = statusView.body.data.entries.find((e: any) => e.id === permFailEntry.id);
    expect(retryEntryView.status).toBe(PreLaunchWaitlistEntryStatus.ACTIVE);
    expect(retryEntryView.launchEmailStatus).toBe('SENT');
    expect(retryEntryView.launchEmailAttempts).toBe(2);
    expect(permEntryView.status).toBe(PreLaunchWaitlistEntryStatus.ACTIVE);
    expect(permEntryView.launchEmailStatus).toBe('FAILED_PERMANENT');
    expect(permEntryView.launchEmailLastError).toBeTruthy();

    // Retries never created additional outbox rows or allowed a second broadcast
    expect(
      await prisma.emailOutbox.count({
        where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
      })
    ).toBe(2);
  });

  it('6. Recurring series isolates registrations across occurrences and handles series unpublish & series cancellation while preserving SENT history', async () => {
    // --- Part A: Series Unpublish ---
    const seriesUnpub = await prisma.eventSeries.create({
      data: {
        organizerId: ownerUser.id,
        title: `Series Unpub ${runId}`,
        frequency: RecurrenceFrequency.WEEKLY,
        interval: 1,
        byWeekday: [5],
        startDate: futureStart,
        count: 2,
      },
    });
    createdSeriesIds.push(seriesUnpub.id);

    const uOcc1 = await createEventWithTiers({
      slugSuffix: 'ser-u1',
      status: EventStatus.PRE_LAUNCH,
      seriesId: seriesUnpub.id,
      occurrenceIndex: 1,
      startAt: futureStart,
      endAt: futureEnd,
    });
    const uOcc2 = await createEventWithTiers({
      slugSuffix: 'ser-u2',
      status: EventStatus.PRE_LAUNCH,
      seriesId: seriesUnpub.id,
      occurrenceIndex: 2,
      startAt: new Date(futureStart.getTime() + 7 * 86_400_000),
      endAt: new Date(futureEnd.getTime() + 7 * 86_400_000),
    });

    // Same email registers independently on BOTH occurrences
    const regU1A = await request(app)
      .post(`/api/events/${uOcc1.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Series Fan', email: 'seriesfan@example.com' });
    const regU1B = await request(app)
      .post(`/api/events/${uOcc1.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Series Fan 2', email: 'seriesfan2@example.com' });
    const regU2A = await request(app)
      .post(`/api/events/${uOcc2.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Series Fan', email: 'seriesfan@example.com' });
    expect(regU1A.status).toBe(201);
    expect(regU1B.status).toBe(201);
    expect(regU2A.status).toBe(201);
    expect(regU1A.body.data.entry.id).not.toBe(regU2A.body.data.entry.id);

    // Publish both & initiate broadcasts; dispatch 1 SENT on uOcc1 while leaving 1 PENDING on uOcc1 and 1 PENDING on uOcc2
    await request(app)
      .post(`/api/organizer/events/${uOcc1.id}/publish?publishSeries=true`)
      .set('Authorization', ownerAuth)
      .send({});
    await request(app)
      .post(`/api/organizer/events/${uOcc1.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    await request(app)
      .post(`/api/organizer/events/${uOcc2.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});

    const uOcc1Live = await prisma.emailOutbox.findMany({
      where: { eventId: uOcc1.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    const uOcc1SentTarget = uOcc1Live.find((o) => o.preLaunchEntryId === regU1A.body.data.entry.id)!;
    const uOcc1PendingTarget = uOcc1Live.find((o) => o.preLaunchEntryId === regU1B.body.data.entry.id)!;
    expect(await dispatchEmailOutboxItemById(uOcc1SentTarget.id)).toBe('accepted');

    // Unpublish entire series
    const unpubSeriesRes = await request(app)
      .post(`/api/organizer/events/${uOcc1.id}/unpublish?unpublishSeries=true`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(unpubSeriesRes.status).toBe(200);

    // Registrations across both occurrences remain ACTIVE
    const uEntries = await prisma.preLaunchWaitlistEntry.findMany({
      where: { eventId: { in: [uOcc1.id, uOcc2.id] } },
    });
    expect(uEntries).toHaveLength(3);
    expect(uEntries.every((e) => e.status === PreLaunchWaitlistEntryStatus.ACTIVE)).toBe(true);

    // SENT email stays SENT; pending launch emails across both occurrences are CANCELLED
    expect(
      (await prisma.emailOutbox.findUnique({ where: { id: uOcc1SentTarget.id } }))?.status
    ).toBe(EmailOutboxStatus.SENT);
    expect(
      (await prisma.emailOutbox.findUnique({ where: { id: uOcc1PendingTarget.id } }))?.status
    ).toBe(EmailOutboxStatus.CANCELLED);
    const uOcc2LiveAfter = await prisma.emailOutbox.findFirst({
      where: { eventId: uOcc2.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(uOcc2LiveAfter?.status).toBe(EmailOutboxStatus.CANCELLED);

    // --- Part B: Series Cancellation ---
    await resetPreLaunchWaitlistRateLimits();
    const seriesCancel = await prisma.eventSeries.create({
      data: {
        organizerId: ownerUser.id,
        title: `Series Cancel ${runId}`,
        frequency: RecurrenceFrequency.WEEKLY,
        interval: 1,
        byWeekday: [6],
        startDate: futureStart,
        count: 2,
      },
    });
    createdSeriesIds.push(seriesCancel.id);

    const cOcc1 = await createEventWithTiers({
      slugSuffix: 'ser-c1',
      status: EventStatus.PRE_LAUNCH,
      seriesId: seriesCancel.id,
      occurrenceIndex: 1,
      startAt: futureStart,
      endAt: futureEnd,
    });
    const cOcc2 = await createEventWithTiers({
      slugSuffix: 'ser-c2',
      status: EventStatus.PRE_LAUNCH,
      seriesId: seriesCancel.id,
      occurrenceIndex: 2,
      startAt: new Date(futureStart.getTime() + 7 * 86_400_000),
      endAt: new Date(futureEnd.getTime() + 7 * 86_400_000),
    });

    const regC1 = await request(app)
      .post(`/api/events/${cOcc1.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Cancel Series 1', email: 'cser1@example.com' });
    const regC2 = await request(app)
      .post(`/api/events/${cOcc2.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Cancel Series 2', email: 'cser2@example.com' });
    expect(regC1.status).toBe(201);
    expect(regC2.status).toBe(201);

    await request(app)
      .post(`/api/organizer/events/${cOcc1.id}/publish?publishSeries=true`)
      .set('Authorization', ownerAuth)
      .send({});
    await request(app)
      .post(`/api/organizer/events/${cOcc1.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    await request(app)
      .post(`/api/organizer/events/${cOcc2.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});

    // Dispatch cOcc1's launch email to SENT; leave cOcc2's PENDING
    const cOcc1Live = await prisma.emailOutbox.findFirst({
      where: { eventId: cOcc1.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    const cOcc2Live = await prisma.emailOutbox.findFirst({
      where: { eventId: cOcc2.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(await dispatchEmailOutboxItemById(cOcc1Live!.id)).toBe('accepted');

    // Cancel entire series
    const cancelSeriesRes = await request(app)
      .post(`/api/organizer/series/${seriesCancel.id}/cancel`)
      .set('Authorization', ownerAuth)
      .send({ reason: 'Tour cancelled' });
    expect(cancelSeriesRes.status).toBe(200);

    // ALL active registrations across both occurrences are now CANCELLED
    const cEntries = await prisma.preLaunchWaitlistEntry.findMany({
      where: { eventId: { in: [cOcc1.id, cOcc2.id] } },
    });
    expect(cEntries).toHaveLength(2);
    for (const e of cEntries) {
      expect(e.status).toBe(PreLaunchWaitlistEntryStatus.CANCELLED);
      expect(e.cancelledAt).toBeTruthy();
    }

    // Previously SENT email remains SENT; pending email on cOcc2 is CANCELLED
    expect(
      (await prisma.emailOutbox.findUnique({ where: { id: cOcc1Live!.id } }))?.status
    ).toBe(EmailOutboxStatus.SENT);
    expect(
      (await prisma.emailOutbox.findUnique({ where: { id: cOcc2Live!.id } }))?.status
    ).toBe(EmailOutboxStatus.CANCELLED);
  });
});
