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
  EventTeamRole,
  PreLaunchBroadcastStatus,
  PreLaunchWaitlistEntryStatus,
  RecurrenceFrequency,
  Role,
  TeamMemberStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import {
  normalizeClientOrigin,
  resetEmailServiceTestOptions,
  resetSentPreLaunchEmails,
  sentPreLaunchConfirmationEmails,
  sentPreLaunchTicketsLiveEmails,
  setEmailServiceTestOptions,
} from '../lib/email.service.js';
import {
  claimPendingEmailOutboxBatch,
  dispatchEmailOutboxItemById,
} from '../modules/notifications/emailOutbox.service.js';
import {
  PRE_LAUNCH_UNSUBSCRIBE_INSPECT_IP_MAX,
  resetPreLaunchWaitlistRateLimits,
} from '../modules/preLaunchWaitlist/preLaunchWaitlist.controller.js';
import {
  recoverPreLaunchBroadcast,
  registerPreLaunchWaitlistEntry,
  triggerPreLaunchBroadcast,
} from '../modules/preLaunchWaitlist/preLaunchWaitlist.service.js';
import { signPreLaunchUnsubscribeToken } from '../modules/preLaunchWaitlist/preLaunchWaitlist.tokens.js';
import {
  createSession,
  revokeSession,
  SESSION_COOKIE_NAME,
} from '../lib/session.service.js';

describe('Workstream A Phase A4: Pre-deployment Hardening', () => {
  const runId = nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x');
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdSeriesIds: string[] = [];
  const createdOutboxIds: string[] = [];
  const createdSessions: Array<{ sessionId: string; userId: string }> = [];

  let ownerUser: any;
  let ownerAuth: string;
  let platformAdminUser: any;
  let platformAdminAuth: string;
  let eventAdminUser: any;
  let eventAdminAuth: string;

  const originalResendKey = process.env.RESEND_API_KEY;
  const originalEmailFrom = process.env.EMAIL_FROM;

  const futureStart = new Date(Date.now() + 86_400_000 * 30);
  const futureEnd = new Date(Date.now() + 86_400_000 * 30 + 14_400_000);

  async function makeUser(prefix: string, role: Role) {
    const suffix = `${prefix}_${runId}_${nanoid(4).replace(/[^a-z0-9]/gi, 'x')}`;
    const user = await prisma.user.create({
      data: {
        email: `pla4_${suffix}@outside.vip`,
        name: `PLA4 ${prefix}`,
        passwordHash: 'hashed_pw',
        role,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        ...(role === Role.ORGANIZER
          ? {
              organizer: {
                create: {
                  displayName: `PLA4 Org ${suffix}`,
                  slug: `pla4-org-${suffix}`.toLowerCase(),
                },
              },
            }
          : {}),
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

  async function createTestEvent(overrides: {
    title?: string;
    status?: EventStatus;
    showOnExplore?: boolean;
    seriesId?: string | null;
    occurrenceIndex?: number | null;
    city?: string;
    coverImageUrl?: string;
    startAt?: Date;
    endAt?: Date;
  } = {}) {
    const unique = nanoid(6).toLowerCase().replace(/[^a-z0-9]/g, 'x');
    const ev = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        title: overrides.title ?? `Phase A4 Event ${unique}`,
        slug: `pla4-${runId}-${unique}`,
        description: 'Phase A4 hardening test event',
        category: EventCategory.MUSIC,
        coverImageUrl:
          overrides.coverImageUrl ??
          'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Hardening Hall',
        venueAddress: '100 Main St',
        city: overrides.city ?? `City-${runId}`,
        country: 'United States',
        startAt: overrides.startAt ?? futureStart,
        endAt: overrides.endAt ?? futureEnd,
        timezone: 'America/New_York',
        status: overrides.status ?? EventStatus.PRE_LAUNCH,
        showOnExplore: overrides.showOnExplore ?? false,
        seriesId: overrides.seriesId ?? null,
        occurrenceIndex: overrides.occurrenceIndex ?? null,
        ticketTiers: {
          create: [
            {
              name: 'General Admission',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 200,
              maxPerOrder: 4,
              status: 'ACTIVE',
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(ev.id);
    return ev;
  }

  beforeAll(async () => {
    const owner = await makeUser('owner', Role.ORGANIZER);
    ownerUser = owner.user;
    ownerAuth = owner.auth;

    const admin = await makeUser('admin', Role.ADMIN);
    platformAdminUser = admin.user;
    platformAdminAuth = admin.auth;

    const evAdmin = await makeUser('evadmin', Role.ORGANIZER);
    eventAdminUser = evAdmin.user;
    eventAdminAuth = evAdmin.auth;
  });

  beforeEach(async () => {
    await resetPreLaunchWaitlistRateLimits();
    resetSentPreLaunchEmails();
    resetEmailServiceTestOptions();
    process.env.RESEND_API_KEY = 're_test_pla4_mock';
    process.env.EMAIL_FROM = 'Outside.vip <tickets@outside.vip>';
  });

  afterEach(() => {
    resetEmailServiceTestOptions();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (originalResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalResendKey;
    if (originalEmailFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = originalEmailFrom;

    for (const s of createdSessions) {
      await revokeSession(s.sessionId, s.userId).catch(() => {});
    }
    if (createdOutboxIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { id: { in: createdOutboxIds } } });
    }
    if (createdEventIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.adminAuditLog.deleteMany({ where: { targetId: { in: createdEventIds } } });
      await prisma.eventTeamMember.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.preLaunchWaitlistEntry.deleteMany({
        where: { eventId: { in: createdEventIds } },
      });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdSeriesIds.length > 0) {
      await prisma.eventSeries.deleteMany({ where: { id: { in: createdSeriesIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } });
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('1. C-1: Recovers stale ENQUEUEING broadcast after simulated crash while preserving broadcast identity & rejecting concurrent recoveries', async () => {
    const ev = await createTestEvent({ status: EventStatus.PUBLISHED });
    const entryCreatedAt = new Date(Date.now() - 60_000);
    await prisma.preLaunchWaitlistEntry.createMany({
      data: Array.from({ length: 12 }, (_, idx) => ({
        eventId: ev.id,
        fullName: `Crash Guest ${idx}`,
        email: `crash_${idx}_${runId}@example.com`,
        normalizedEmail: `crash_${idx}_${runId}@example.com`,
        status: PreLaunchWaitlistEntryStatus.ACTIVE,
        createdAt: entryCreatedAt,
      })),
    });

    // Simulate Phase 1 having committed ENQUEUEING with an active lease before process crash
    const originalInitiatedAt = new Date(Date.now() - 30_000);
    const activeLeaseUntil = new Date(Date.now() + 60_000);
    await prisma.event.update({
      where: { id: ev.id },
      data: {
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUEING,
        preLaunchNotifiedAt: originalInitiatedAt,
        preLaunchNotifiedByUserId: ownerUser.id,
        preLaunchBroadcastLeaseUntil: activeLeaseUntil,
        preLaunchBroadcastRecipientCount: 12,
      },
    });

    // Active lease must NOT be recoverable yet
    const activeView = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist`)
      .set('Authorization', ownerAuth);
    expect(activeView.status).toBe(200);
    expect(activeView.body.data.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUEING);
    expect(activeView.body.data.broadcast.isStaleEnqueueing).toBe(false);
    expect(activeView.body.data.broadcast.canRecover).toBe(false);

    const earlyRecover = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify/recover`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(earlyRecover.status).toBe(409);
    expect(earlyRecover.body.error.code).toBe('PRE_LAUNCH_BROADCAST_NOT_RECOVERABLE');

    // Expire the lease (simulating crashed worker TTL expiry)
    await prisma.event.update({
      where: { id: ev.id },
      data: {
        preLaunchBroadcastLeaseUntil: new Date(Date.now() - 5_000),
      },
    });

    const staleView = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist`)
      .set('Authorization', ownerAuth);
    expect(staleView.status).toBe(200);
    expect(staleView.body.data.broadcast.isStaleEnqueueing).toBe(true);
    expect(staleView.body.data.broadcast.canRecover).toBe(true);

    // Fire 3 concurrent recovery calls: strictly 1 claims the expired lease; others get 409
    const settled = await Promise.allSettled([
      recoverPreLaunchBroadcast({ eventId: ev.id, actorUserId: ownerUser.id, batchSize: 5 }),
      recoverPreLaunchBroadcast({ eventId: ev.id, actorUserId: ownerUser.id, batchSize: 5 }),
      recoverPreLaunchBroadcast({ eventId: ev.id, actorUserId: ownerUser.id, batchSize: 5 }),
    ]);

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(2);
    for (const rej of rejected) {
      expect((rej as PromiseRejectedResult).reason?.code).toBe(
        'PRE_LAUNCH_BROADCAST_NOT_RECOVERABLE'
      );
    }

    const winner = (fulfilled[0] as PromiseFulfilledResult<any>).value;
    expect(winner.broadcast.reclaimedStaleLease).toBe(true);
    expect(winner.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(winner.broadcast.enqueuedCount).toBe(12);

    // Original broadcast identity & timestamp preserved intact; lease cleared
    const finalEv = await prisma.event.findUnique({ where: { id: ev.id } });
    expect(finalEv?.preLaunchBroadcastStatus).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(finalEv?.preLaunchBroadcastLeaseUntil).toBeNull();
    expect(finalEv?.preLaunchNotifiedAt?.getTime()).toBe(originalInitiatedAt.getTime());
    expect(finalEv?.preLaunchNotifiedByUserId).toBe(ownerUser.id);

    const outboxCount = await prisma.emailOutbox.count({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(outboxCount).toBe(12);
  });

  it('2. C-2: High-volume broadcast enqueueing (1,050 registrations) succeeds in bounded batches & supports pagination', async () => {
    const ev = await createTestEvent({ status: EventStatus.PUBLISHED });
    const createdAt = new Date(Date.now() - 10_000);
    const totalRegistrants = 1050;

    await prisma.preLaunchWaitlistEntry.createMany({
      data: Array.from({ length: totalRegistrants }, (_, idx) => ({
        eventId: ev.id,
        fullName: `Bulk User ${idx}`,
        email: `bulk_${idx}_${runId}@example.com`,
        normalizedEmail: `bulk_${idx}_${runId}@example.com`,
        status: PreLaunchWaitlistEntryStatus.ACTIVE,
        createdAt,
      })),
    });

    // Concurrent initial broadcast requests: only 1 succeeds, others get 409
    const [r1, r2] = await Promise.allSettled([
      triggerPreLaunchBroadcast({ eventId: ev.id, actorUserId: ownerUser.id, batchSize: 250 }),
      triggerPreLaunchBroadcast({ eventId: ev.id, actorUserId: ownerUser.id, batchSize: 250 }),
    ]);

    const wins = [r1, r2].filter((r) => r.status === 'fulfilled');
    const losses = [r1, r2].filter((r) => r.status === 'rejected');
    expect(wins.length).toBe(1);
    expect(losses.length).toBe(1);
    expect((losses[0] as PromiseRejectedResult).reason?.code).toBe(
      'PRE_LAUNCH_BROADCAST_ALREADY_INITIATED'
    );

    const winVal = (wins[0] as PromiseFulfilledResult<any>).value;
    expect(winVal.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(winVal.broadcast.enqueuedCount).toBe(totalRegistrants);
    expect(winVal.broadcast.recipientCount).toBe(totalRegistrants);
    expect(winVal.broadcast.batchesProcessed).toBe(5); // ceil(1050 / 250)

    const outboxCount = await prisma.emailOutbox.count({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(outboxCount).toBe(totalRegistrants);

    // Pagination returns bounded slice while preserving full event-wide summary & delivery counts
    const page1 = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist?limit=50&offset=0`)
      .set('Authorization', ownerAuth);
    expect(page1.status).toBe(200);
    expect(page1.body.data.entries.length).toBe(50);
    expect(page1.body.data.summary.totalEntries).toBe(totalRegistrants);
    expect(page1.body.data.summary.activeCount).toBe(totalRegistrants);
    expect(page1.body.data.delivery.queuedCount).toBe(totalRegistrants);
    expect(page1.body.data.pagination).toEqual({
      total: totalRegistrants,
      limit: 50,
      offset: 0,
      hasMore: true,
    });
  }, 30_000);

  it('3. C-2: Partial batch failure persists completed batches and recovery inserts ONLY missing records without duplicates', async () => {
    const ev = await createTestEvent({ status: EventStatus.PUBLISHED });
    const createdAt = new Date(Date.now() - 10_000);
    await prisma.preLaunchWaitlistEntry.createMany({
      data: Array.from({ length: 60 }, (_, idx) => ({
        eventId: ev.id,
        fullName: `Partial User ${idx}`,
        email: `partial_${idx}_${runId}@example.com`,
        normalizedEmail: `partial_${idx}_${runId}@example.com`,
        status: PreLaunchWaitlistEntryStatus.ACTIVE,
        createdAt,
      })),
    });

    // Fail on batch index 2 (after batches 0 and 1 = 40 rows already committed)
    await expect(
      triggerPreLaunchBroadcast({
        eventId: ev.id,
        actorUserId: ownerUser.id,
        batchSize: 20,
        onBatchBeforeInsertForTest: async ({ batchIndex }) => {
          if (batchIndex === 2) {
            throw new Error('Simulated batch 2 DB outage');
          }
        },
      })
    ).rejects.toThrow('Simulated batch 2 DB outage');

    const failedEv = await prisma.event.findUnique({ where: { id: ev.id } });
    expect(failedEv?.preLaunchBroadcastStatus).toBe(PreLaunchBroadcastStatus.ENQUEUE_FAILED);
    expect(failedEv?.preLaunchBroadcastLeaseUntil).toBeNull();
    expect(failedEv?.preLaunchBroadcastEnqueuedAt).toBeNull();

    const partialCount = await prisma.emailOutbox.count({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(partialCount).toBe(40);

    // Retry via recovery: inserts strictly the missing 20 records, 0 duplicates
    const recovered = await recoverPreLaunchBroadcast({
      eventId: ev.id,
      actorUserId: ownerUser.id,
      batchSize: 20,
    });
    expect(recovered.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(recovered.broadcast.enqueuedCount).toBe(20);
    expect(recovered.broadcast.alreadyExistedCount).toBe(40);
    expect(recovered.broadcast.recipientCount).toBe(60);

    const finalCount = await prisma.emailOutbox.count({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(finalCount).toBe(60);
  });

  it('4. C-3: Authenticated cookie sessions hydrate X-CSRF-Token on direct GET links while keeping CSRF strictly enforced', async () => {
    const ev = await createTestEvent({ status: EventStatus.PRE_LAUNCH });
    const session = await createSession({ userId: ownerUser.id });
    createdSessions.push({ sessionId: session.sessionId, userId: ownerUser.id });
    const cookieHeader = `${SESSION_COOKIE_NAME}=${encodeURIComponent(session.rawCookieValue)}`;

    // 1. Direct GET /api/events/:slug emits X-CSRF-Token + private/no-store + Vary: Cookie
    const eventGet = await request(app)
      .get(`/api/events/${ev.slug}`)
      .set('Cookie', cookieHeader);
    expect(eventGet.status).toBe(200);
    expect(eventGet.headers['x-csrf-token']).toBe(session.csrfToken);
    expect(eventGet.headers['cache-control']).toBe('private, no-store');
    expect(String(eventGet.headers['vary'] || '').toLowerCase()).toContain('cookie');

    // 2. Submitting POST registration WITH session cookie but WITHOUT X-CSRF-Token is rejected (403)
    const missingCsrfJoin = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .set('Cookie', cookieHeader)
      .send({ fullName: 'Cookie Attendee', email: `cookie_${runId}@example.com` });
    expect(missingCsrfJoin.status).toBe(403);
    expect(missingCsrfJoin.body.error.code).toBe('CSRF_TOKEN_MISSING');

    // 3. Submitting POST registration WITH the hydrated X-CSRF-Token succeeds (201)
    const okJoin = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', eventGet.headers['x-csrf-token'])
      .send({ fullName: 'Cookie Attendee', email: `cookie_${runId}@example.com` });
    expect(okJoin.status).toBe(201);
    const entryId = okJoin.body.data.entry.id;
    const unsubToken = signPreLaunchUnsubscribeToken(entryId);

    // 4. Direct GET /api/pre-launch-waitlist/unsubscribe also hydrates X-CSRF-Token + private/no-store
    const unsubGet = await request(app)
      .get(`/api/pre-launch-waitlist/unsubscribe?token=${encodeURIComponent(unsubToken)}`)
      .set('Cookie', cookieHeader);
    expect(unsubGet.status).toBe(200);
    expect(unsubGet.headers['x-csrf-token']).toBe(session.csrfToken);
    expect(unsubGet.headers['cache-control']).toBe('private, no-store');

    // 5. POST unsubscribe without X-CSRF-Token still fails 403; with hydrated token succeeds 200
    const missingCsrfUnsub = await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .set('Cookie', cookieHeader)
      .send({ token: unsubToken });
    expect(missingCsrfUnsub.status).toBe(403);
    expect(missingCsrfUnsub.body.error.code).toBe('CSRF_TOKEN_MISSING');

    const okUnsub = await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', unsubGet.headers['x-csrf-token'])
      .send({ token: unsubToken });
    expect(okUnsub.status).toBe(200);
    expect(okUnsub.body.data.status).toBe(PreLaunchWaitlistEntryStatus.UNSUBSCRIBED);
  });

  it('5. C-4 + UX Refinement: New Draft defaults private (showOnExplore=false), announcing defaults true unless opted out, and editing PRE_LAUNCH preserves visibility', async () => {
    const createDraftRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', ownerAuth)
      .send({
        title: `Private Default Draft ${runId}`,
        description: 'Should default to private visibility',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Quiet Loft',
        venueAddress: '10 Loft Lane',
        city: `PrivateCity-${runId}`,
        country: 'United States',
        startAt: futureStart.toISOString(),
        endAt: futureEnd.toISOString(),
        status: 'DRAFT',
        // showOnExplore intentionally omitted
        ticketTiers: [{ name: 'GA', priceInCents: 0, totalCapacity: 50, maxPerOrder: 4 }],
      });

    expect(createDraftRes.status).toBe(201);
    const createdEv = createDraftRes.body.data.event;
    createdEventIds.push(createdEv.id);
    expect(createdEv.showOnExplore).toBe(false);

    // Move DRAFT -> PRE_LAUNCH (Announce Event) with default payload -> defaults showOnExplore=true
    const announceDefaultRes = await request(app)
      .post(`/api/organizer/events/${createdEv.id}/pre-launch`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(announceDefaultRes.status).toBe(200);
    expect(announceDefaultRes.body.data.event.status).toBe(EventStatus.PRE_LAUNCH);
    expect(announceDefaultRes.body.data.event.showOnExplore).toBe(true);

    const discoverVisible = await request(app).get('/api/events?limit=100');
    expect(discoverVisible.body.data.events.some((e: any) => e.id === createdEv.id)).toBe(true);

    // Explicit opt-out (showOnExplore=false) when announcing a DRAFT is respected
    const optOutDraftRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', ownerAuth)
      .send({
        title: `Direct Link Only Draft ${runId}`,
        description: 'Announced as direct-link-only',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Secret Loft',
        venueAddress: '20 Loft Lane',
        city: `DirectCity-${runId}`,
        country: 'United States',
        startAt: futureStart.toISOString(),
        endAt: futureEnd.toISOString(),
        status: 'DRAFT',
        ticketTiers: [{ name: 'GA', priceInCents: 0, totalCapacity: 50, maxPerOrder: 4 }],
      });
    expect(optOutDraftRes.status).toBe(201);
    const optOutEv = optOutDraftRes.body.data.event;
    createdEventIds.push(optOutEv.id);
    expect(optOutEv.showOnExplore).toBe(false);

    const announceDirectRes = await request(app)
      .post(`/api/organizer/events/${optOutEv.id}/pre-launch`)
      .set('Authorization', ownerAuth)
      .send({ showOnExplore: false });
    expect(announceDirectRes.status).toBe(200);
    expect(announceDirectRes.body.data.event.status).toBe(EventStatus.PRE_LAUNCH);
    expect(announceDirectRes.body.data.event.showOnExplore).toBe(false);

    // Editing PRE_LAUNCH event without showOnExplore preserves existing false visibility
    const editPreLaunchRes = await request(app)
      .put(`/api/organizer/events/${optOutEv.id}`)
      .set('Authorization', ownerAuth)
      .send({ title: `Direct Link Updated ${runId}` });
    expect(editPreLaunchRes.status).toBe(200);
    expect(editPreLaunchRes.body.data.event.showOnExplore).toBe(false);

    const discoverStillHidden = await request(app).get('/api/events?limit=100');
    expect(discoverStillHidden.body.data.events.some((e: any) => e.id === optOutEv.id)).toBe(false);
  });

  it('6. S-1: Outbound confirmation & launch email URLs always use canonical env.CLIENT_URL and reject invalid snapshots', async () => {
    const canonicalOrigin = normalizeClientOrigin();
    const ev = await createTestEvent({ status: EventStatus.PRE_LAUNCH });

    // Send a non-canonical allowed Origin header on join
    const joinRes = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .set('Origin', 'https://outside-vip.vercel.app')
      .send({ fullName: 'Canonical Guest', email: `canon_${runId}@example.com` });
    expect(joinRes.status).toBe(201);
    const entryId = joinRes.body.data.entry.id;

    const confirmOutbox = await prisma.emailOutbox.findFirstOrThrow({
      where: { preLaunchEntryId: entryId, type: EmailOutboxType.PRE_LAUNCH_CONFIRMATION },
    });
    expect((confirmOutbox.contentSnapshot as any).clientOrigin).toBe(canonicalOrigin);

    setEmailServiceTestOptions({
      mockTransport: async () => ({ id: 're_canon_confirm' }),
    });
    const confirmDispatch = await dispatchEmailOutboxItemById(confirmOutbox.id);
    expect(confirmDispatch).toBe('accepted');
    expect(sentPreLaunchConfirmationEmails[0].unsubscribeUrl.startsWith(`${canonicalOrigin}/`)).toBe(
      true
    );
    expect(sentPreLaunchConfirmationEmails[0].unsubscribeUrl).not.toContain('outside-vip.vercel.app');

    // Publish and notify with alternate Origin header
    await prisma.event.update({ where: { id: ev.id }, data: { status: EventStatus.PUBLISHED } });
    const notifyRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .set('Origin', 'https://outside-vip.vercel.app')
      .send({});
    expect(notifyRes.status).toBe(202);

    const liveOutbox = await prisma.emailOutbox.findFirstOrThrow({
      where: { preLaunchEntryId: entryId, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect((liveOutbox.contentSnapshot as any).clientOrigin).toBe(canonicalOrigin);

    setEmailServiceTestOptions({
      mockTransport: async () => ({ id: 're_canon_live' }),
    });
    const liveDispatch = await dispatchEmailOutboxItemById(liveOutbox.id);
    expect(liveDispatch).toBe('accepted');
    expect(sentPreLaunchTicketsLiveEmails[0].eventUrl.startsWith(`${canonicalOrigin}/`)).toBe(true);
    expect(sentPreLaunchTicketsLiveEmails[0].eventUrl).not.toContain('outside-vip.vercel.app');

    // Tampered snapshot with non-HTTP clientOrigin is rejected permanently as INVALID_CONTENT_SNAPSHOT
    const badOutbox = await prisma.emailOutbox.create({
      data: {
        dedupeKey: `bad_snapshot_${runId}_${nanoid(6)}`,
        idempotencyKey: `bad-snapshot-${runId}-${nanoid(6)}`,
        type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
        status: EmailOutboxStatus.PENDING,
        eventId: ev.id,
        preLaunchEntryId: entryId,
        recipientEmail: `canon_${runId}@example.com`,
        templateVersion: 1,
        contentSnapshot: {
          ...(liveOutbox.contentSnapshot as Record<string, unknown>),
          clientOrigin: 'javascript:alert(1)',
        },
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: new Date(),
      },
    });
    createdOutboxIds.push(badOutbox.id);

    const badResult = await dispatchEmailOutboxItemById(badOutbox.id);
    expect(badResult).toBe('failedPermanent');
    const refreshedBad = await prisma.emailOutbox.findUnique({ where: { id: badOutbox.id } });
    expect(refreshedBad?.lastErrorCode).toBe('INVALID_CONTENT_SNAPSHOT');
  });

  it('7. S-2 + #9 + #10 + #12: Admin PII audit logging, Event Admin metadata isolation, GET unsubscribe rate limit, and preLaunchSeries sibling validation', async () => {
    const ev = await createTestEvent({ status: EventStatus.PUBLISHED });
    await prisma.event.update({
      where: { id: ev.id },
      data: {
        preLaunchBroadcastStatus: PreLaunchBroadcastStatus.ENQUEUE_FAILED,
        preLaunchNotifiedAt: new Date(),
        preLaunchNotifiedByUserId: ownerUser.id,
        preLaunchBroadcastError: 'Internal diagnostic message',
      },
    });

    await prisma.preLaunchWaitlistEntry.createMany({
      data: [
        {
          eventId: ev.id,
          fullName: 'Active Subscriber',
          email: `active_count_${runId}@example.com`,
          normalizedEmail: `active_count_${runId}@example.com`,
          status: PreLaunchWaitlistEntryStatus.ACTIVE,
        },
        {
          eventId: ev.id,
          fullName: 'Unsubscribed Subscriber',
          email: `unsub_count_${runId}@example.com`,
          normalizedEmail: `unsub_count_${runId}@example.com`,
          status: PreLaunchWaitlistEntryStatus.UNSUBSCRIBED,
        },
      ],
    });

    await prisma.eventTeamMember.create({
      data: {
        eventId: ev.id,
        userId: eventAdminUser.id,
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: { canEditDetails: true, canManageTickets: true },
      },
    });

    // Platform Admin PII read writes ADMIN_PRE_LAUNCH_WAITLIST_VIEW audit log
    const adminRead = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist`)
      .set('Authorization', platformAdminAuth);
    expect(adminRead.status).toBe(200);

    const auditRow = await prisma.adminAuditLog.findFirst({
      where: {
        actorUserId: platformAdminUser.id,
        action: 'ADMIN_PRE_LAUNCH_WAITLIST_VIEW',
        targetType: 'Event',
        targetId: ev.id,
      },
    });
    expect(auditRow).not.toBeNull();

    // Event Admin GET /api/organizer/events/:id strips ALL owner-only preLaunch broadcast & subscriber count fields
    const evAdminGet = await request(app)
      .get(`/api/organizer/events/${ev.id}`)
      .set('Authorization', eventAdminAuth);
    expect(evAdminGet.status).toBe(200);
    const evAdminData = evAdminGet.body.data.event;
    expect(evAdminData.preLaunchNotifiedAt).toBeUndefined();
    expect(evAdminData.preLaunchNotifiedByUserId).toBeUndefined();
    expect(evAdminData.preLaunchBroadcastStatus).toBeUndefined();
    expect(evAdminData.preLaunchBroadcastEnqueuedAt).toBeUndefined();
    expect(evAdminData.preLaunchBroadcastLeaseUntil).toBeUndefined();
    expect(evAdminData.preLaunchBroadcastRecipientCount).toBeUndefined();
    expect(evAdminData.preLaunchBroadcastError).toBeUndefined();
    expect(evAdminData.preLaunchWaitlistActiveCount).toBeUndefined();
    expect(evAdminData.preLaunchWaitlistTotalCount).toBeUndefined();

    // Owner and Platform Admin GET /api/organizer/events/:id receive broadcast & subscriber counts (never PII or leaseUntil)
    const ownerGet = await request(app)
      .get(`/api/organizer/events/${ev.id}`)
      .set('Authorization', ownerAuth);
    expect(ownerGet.status).toBe(200);
    expect(ownerGet.body.data.event.preLaunchBroadcastStatus).toBe(
      PreLaunchBroadcastStatus.ENQUEUE_FAILED
    );
    expect(ownerGet.body.data.event.preLaunchBroadcastLeaseUntil).toBeUndefined();
    expect(ownerGet.body.data.event.preLaunchWaitlistActiveCount).toBe(1);
    expect(ownerGet.body.data.event.preLaunchWaitlistTotalCount).toBe(2);

    const adminGet = await request(app)
      .get(`/api/organizer/events/${ev.id}`)
      .set('Authorization', platformAdminAuth);
    expect(adminGet.status).toBe(200);
    expect(adminGet.body.data.event.preLaunchWaitlistActiveCount).toBe(1);
    expect(adminGet.body.data.event.preLaunchWaitlistTotalCount).toBe(2);

    // GET /api/pre-launch-waitlist/unsubscribe enforces Redis IP rate limit
    const dummyToken = signPreLaunchUnsubscribeToken('00000000-0000-0000-0000-000000000000');
    let hitRateLimit = false;
    for (let i = 0; i < PRE_LAUNCH_UNSUBSCRIBE_INSPECT_IP_MAX + 2; i += 1) {
      const res = await request(app)
        .get(`/api/pre-launch-waitlist/unsubscribe?token=${encodeURIComponent(dummyToken)}`)
        .set('X-Forwarded-For', '203.0.113.77');
      if (res.status === 429) {
        expect(res.body.error.code).toBe('PRE_LAUNCH_UNSUBSCRIBE_RATE_LIMIT');
        hitRateLimit = true;
        break;
      }
    }
    expect(hitRateLimit).toBe(true);

    // preLaunchSeries validates sibling city and coverImageUrl
    const series = await prisma.eventSeries.create({
      data: {
        organizerId: ownerUser.id,
        title: `Series Validation ${runId}`,
        frequency: RecurrenceFrequency.WEEKLY,
        interval: 1,
        byWeekday: [5],
        startDate: futureStart,
        timezone: 'America/New_York',
      },
    });
    createdSeriesIds.push(series.id);

    const occ1 = await createTestEvent({
      status: EventStatus.DRAFT,
      seriesId: series.id,
      occurrenceIndex: 1,
    });
    await createTestEvent({
      status: EventStatus.DRAFT,
      seriesId: series.id,
      occurrenceIndex: 2,
      city: '', // Missing city on sibling occurrence
      startAt: new Date(futureStart.getTime() + 7 * 86_400_000),
      endAt: new Date(futureEnd.getTime() + 7 * 86_400_000),
    });

    const badSeriesPreLaunch = await request(app)
      .post(`/api/organizer/events/${occ1.id}/pre-launch?preLaunchSeries=true`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(badSeriesPreLaunch.status).toBe(400);
    expect(badSeriesPreLaunch.body.error.message).toMatch(/city/i);
  });

  it('8. #7: Registration racing with concurrent event cancellation is serialized by Event FOR SHARE and leaves 0 orphaned ACTIVE entries', async () => {
    const ev = await createTestEvent({ status: EventStatus.PRE_LAUNCH });

    // Hold an Event FOR UPDATE lock briefly, cancel the event inside that lock, while
    // a concurrent registration attempts to join simultaneously.
    let signalLockAcquired!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      signalLockAcquired = resolve;
    });

    const cancelTxPromise = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${ev.id} FOR UPDATE`;
      signalLockAcquired();
      // Hold the FOR UPDATE lock briefly so registration arrives while lock is held
      await new Promise((r) => setTimeout(r, 120));
      await tx.event.update({
        where: { id: ev.id },
        data: { status: EventStatus.CANCELLED, cancelledAt: new Date() },
      });
    });

    await lockAcquired;

    const regPromise = registerPreLaunchWaitlistEntry({
      eventSlug: ev.slug,
      fullName: 'Racing Guest',
      email: `race_${runId}@example.com`,
    });

    const [, regSettled] = await Promise.allSettled([cancelTxPromise, regPromise]);
    expect(regSettled.status).toBe('rejected');
    expect((regSettled as PromiseRejectedResult).reason?.code).toBe('EVENT_NOT_IN_PRE_LAUNCH');

    const activeCount = await prisma.preLaunchWaitlistEntry.count({
      where: { eventId: ev.id, status: PreLaunchWaitlistEntryStatus.ACTIVE },
    });
    expect(activeCount).toBe(0);
  });

  it('9. #8: Transitioning PUBLISHED -> PRE_LAUNCH immediately cancels PENDING launch emails while preserving SENT history & registrations', async () => {
    const ev = await createTestEvent({ status: EventStatus.PRE_LAUNCH });

    const r1 = await registerPreLaunchWaitlistEntry({
      eventSlug: ev.slug,
      fullName: 'Sent Guest',
      email: `revert_sent_${runId}@example.com`,
    });
    const r2 = await registerPreLaunchWaitlistEntry({
      eventSlug: ev.slug,
      fullName: 'Pending Guest',
      email: `revert_pending_${runId}@example.com`,
    });

    await prisma.event.update({ where: { id: ev.id }, data: { status: EventStatus.PUBLISHED } });
    await triggerPreLaunchBroadcast({ eventId: ev.id, actorUserId: ownerUser.id });

    const liveRows = await prisma.emailOutbox.findMany({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(liveRows.length).toBe(2);

    const row1 = liveRows.find((r) => r.preLaunchEntryId === r1.entry.id)!;
    const row2 = liveRows.find((r) => r.preLaunchEntryId === r2.entry.id)!;

    // Deliver row1 -> SENT; leave row2 PENDING
    setEmailServiceTestOptions({
      mockTransport: async () => ({ id: 're_revert_sent_1' }),
    });
    expect(await dispatchEmailOutboxItemById(row1.id)).toBe('accepted');

    // Revert PUBLISHED -> PRE_LAUNCH (0 orders)
    const revertRes = await request(app)
      .patch(`/api/organizer/events/${ev.id}`)
      .set('Authorization', ownerAuth)
      .send({ status: EventStatus.PRE_LAUNCH });
    expect(revertRes.status).toBe(200);
    expect(revertRes.body.data.event.status).toBe(EventStatus.PRE_LAUNCH);

    // Immediately (without waiting for outbox worker), row2 is CANCELLED and row1 remains SENT
    const [afterRow1, afterRow2] = await Promise.all([
      prisma.emailOutbox.findUnique({ where: { id: row1.id } }),
      prisma.emailOutbox.findUnique({ where: { id: row2.id } }),
    ]);
    expect(afterRow1?.status).toBe(EmailOutboxStatus.SENT);
    expect(afterRow2?.status).toBe(EmailOutboxStatus.CANCELLED);
    expect(afterRow2?.lastErrorCode).toBe('EVENT_REVERTED_TO_PRE_LAUNCH');

    // Registrations remain ACTIVE
    const activeEntries = await prisma.preLaunchWaitlistEntry.count({
      where: { eventId: ev.id, status: PreLaunchWaitlistEntryStatus.ACTIVE },
    });
    expect(activeEntries).toBe(2);
  });

  it('10. #11: Transactional EmailOutbox rows are claimed ahead of older bulk PRE_LAUNCH_TICKETS_LIVE notifications', async () => {
    const ev = await createTestEvent({ status: EventStatus.PUBLISHED });
    const olderTime = new Date(Date.now() - 10 * 60_000);
    const newerTime = new Date(Date.now() - 1_000);

    // Insert 4 older bulk PRE_LAUNCH_TICKETS_LIVE rows
    const bulkIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const row = await prisma.emailOutbox.create({
        data: {
          dedupeKey: `prio_bulk_${i}_${runId}_${nanoid(5)}`,
          idempotencyKey: `prio-bulk-${i}-${runId}-${nanoid(5)}`,
          type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
          status: EmailOutboxStatus.PENDING,
          eventId: ev.id,
          recipientEmail: `prio_bulk_${i}_${runId}@example.com`,
          templateVersion: 1,
          contentSnapshot: { eventId: ev.id },
          attempts: 0,
          maxAttempts: 5,
          nextAttemptAt: olderTime,
          createdAt: olderTime,
        },
      });
      bulkIds.push(row.id);
      createdOutboxIds.push(row.id);
    }

    // Insert 1 newer PASSWORD_RESET and 1 newer PRE_LAUNCH_CONFIRMATION
    const pwRow = await prisma.emailOutbox.create({
      data: {
        dedupeKey: `prio_pw_${runId}_${nanoid(5)}`,
        idempotencyKey: `prio-pw-${runId}-${nanoid(5)}`,
        type: EmailOutboxType.PASSWORD_RESET,
        status: EmailOutboxStatus.PENDING,
        recipientEmail: `prio_pw_${runId}@example.com`,
        templateVersion: 1,
        contentSnapshot: {},
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: newerTime,
        createdAt: newerTime,
      },
    });
    const confirmRow = await prisma.emailOutbox.create({
      data: {
        dedupeKey: `prio_confirm_${runId}_${nanoid(5)}`,
        idempotencyKey: `prio-confirm-${runId}-${nanoid(5)}`,
        type: EmailOutboxType.PRE_LAUNCH_CONFIRMATION,
        status: EmailOutboxStatus.PENDING,
        eventId: ev.id,
        recipientEmail: `prio_confirm_${runId}@example.com`,
        templateVersion: 1,
        contentSnapshot: {},
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: newerTime,
        createdAt: newerTime,
      },
    });
    createdOutboxIds.push(pwRow.id, confirmRow.id);

    // Claim batch of 2 -> must prioritize transactional types ahead of older bulk PRE_LAUNCH_TICKETS_LIVE
    const { claimed } = await claimPendingEmailOutboxBatch({ batchSize: 2 });
    const claimedIds = claimed.map((c) => c.id);
    expect(claimedIds).toContain(pwRow.id);
    expect(claimedIds).toContain(confirmRow.id);
    for (const bulkId of bulkIds) {
      expect(claimedIds).not.toContain(bulkId);
    }
  });
});
