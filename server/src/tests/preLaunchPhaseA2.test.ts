import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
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
  Role,
  TeamMemberStatus,
  TicketTierStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { hashEventPassword } from '../modules/events/passwordAccess.service.js';
import {
  resetSentPreLaunchEmails,
  sentPreLaunchConfirmationEmails,
  sentPreLaunchTicketsLiveEmails,
} from '../lib/email.service.js';
import {
  dispatchEmailOutboxItemById,
  runEmailOutboxPass,
} from '../modules/notifications/emailOutbox.service.js';
import { resetPreLaunchWaitlistRateLimits } from '../modules/preLaunchWaitlist/preLaunchWaitlist.controller.js';
import { triggerPreLaunchBroadcast } from '../modules/preLaunchWaitlist/preLaunchWaitlist.service.js';
import { signPreLaunchUnsubscribeToken } from '../modules/preLaunchWaitlist/preLaunchWaitlist.tokens.js';

describe('Workstream A Phase A2: Pre-launch Waitlist Registration, Unsubscribe, One-Time Broadcast & EmailOutbox Delivery', () => {
  const runId = nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x');
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];

  let ownerUser: any;
  let ownerAuth: string;
  let eventAdminUser: any;
  let eventAdminAuth: string;
  let outsiderUser: any;
  let outsiderAuth: string;

  const futureStart = new Date(Date.now() + 86_400_000 * 20);
  const futureEnd = new Date(Date.now() + 86_400_000 * 20 + 14_400_000);

  async function makeVerifiedUser(prefix: string, role: Role = Role.ORGANIZER) {
    const user = await prisma.user.create({
      data: {
        email: `pla2_${prefix}_${runId}_${nanoid(4).replace(/[^a-z0-9]/gi, 'x')}@outside.vip`,
        name: `PLA2 ${prefix}`,
        passwordHash: 'hashed_pw',
        role,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        ...(role === Role.ORGANIZER
          ? {
              organizer: {
                create: {
                  displayName: `PLA2 Org ${prefix} ${runId}`,
                  slug: `pla2-org-${prefix}-${runId}-${nanoid(4).replace(/[^a-z0-9]/gi, 'x')}`.toLowerCase(),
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

  async function createEventFixture(opts: {
    slugSuffix: string;
    status: EventStatus;
    title?: string;
    isPasswordProtected?: boolean;
    passwordHash?: string | null;
  }) {
    const ev = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        slug: `pla2-${opts.slugSuffix}-${runId}`,
        title: opts.title || `PLA2 Event ${opts.slugSuffix} ${runId}`,
        description: 'Phase A2 pre-launch test event',
        category: EventCategory.MUSIC,
        status: opts.status,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Warehouse Loft',
        venueAddress: '100 Launch St',
        city: 'Austin',
        country: 'United States',
        startAt: futureStart,
        endAt: futureEnd,
        timezone: 'America/Chicago',
        showOnExplore: true,
        isPasswordProtected: Boolean(opts.isPasswordProtected),
        passwordHash: opts.passwordHash ?? null,
        ticketTiers: {
          create: {
            name: 'Free Pass',
            priceInCents: 0,
            currency: 'USD',
            totalCapacity: 50,
            status: TicketTierStatus.ACTIVE,
          },
        },
      },
      include: { ticketTiers: true },
    });
    createdEventIds.push(ev.id);
    return ev;
  }

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
    ({ user: ownerUser, auth: ownerAuth } = await makeVerifiedUser('owner', Role.ORGANIZER));
    ({ user: eventAdminUser, auth: eventAdminAuth } = await makeVerifiedUser('admin', Role.ATTENDEE));
    ({ user: outsiderUser, auth: outsiderAuth } = await makeVerifiedUser('outsider', Role.ATTENDEE));
  }, 30000);

  beforeEach(async () => {
    resetSentPreLaunchEmails();
    await resetPreLaunchWaitlistRateLimits();
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      await prisma.emailOutbox
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.preLaunchWaitlistEntry
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.eventTeamMember
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.ticketTier
        .deleteMany({ where: { eventId: { in: createdEventIds } } })
        .catch(() => {});
      await prisma.event
        .deleteMany({ where: { id: { in: createdEventIds } } })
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

  it('1. Registers event-wide (name + email only), deduplicates concurrently, enforces password access, isolates occurrences, and sends confirmation email', async () => {
    const draftEv = await createEventFixture({ slugSuffix: 'draft', status: EventStatus.DRAFT });
    const pubEv = await createEventFixture({ slugSuffix: 'pub', status: EventStatus.PUBLISHED });
    const preEv1 = await createEventFixture({ slugSuffix: 'occ1', status: EventStatus.PRE_LAUNCH });
    const preEv2 = await createEventFixture({ slugSuffix: 'occ2', status: EventStatus.PRE_LAUNCH });
    const pwHash = await hashEventPassword('SecretPreA2!');
    const protectedPreEv = await createEventFixture({
      slugSuffix: 'pw',
      status: EventStatus.PRE_LAUNCH,
      isPasswordProtected: true,
      passwordHash: pwHash,
    });

    // Rejects DRAFT (404) and PUBLISHED (409)
    const draftRes = await request(app)
      .post(`/api/events/${draftEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Jane Doe', email: 'jane@example.com' });
    expect(draftRes.status).toBe(404);

    const pubRes = await request(app)
      .post(`/api/events/${pubEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Jane Doe', email: 'jane@example.com' });
    expect(pubRes.status).toBe(409);
    expect(pubRes.body.error?.code).toBe('EVENT_NOT_IN_PRE_LAUNCH');

    // Rejects extra phone/tier fields (strict name + email only)
    const extraFieldRes = await request(app)
      .post(`/api/events/${preEv1.slug}/pre-launch-waitlist`)
      .send({
        fullName: 'Jane Doe',
        email: 'jane@example.com',
        phone: '+14155551234',
      });
    expect(extraFieldRes.status).toBe(400);

    // Password-protected PRE_LAUNCH requires access token
    const lockedJoinRes = await request(app)
      .post(`/api/events/${protectedPreEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Locked Guest', email: 'locked@example.com' });
    expect(lockedJoinRes.status).toBe(403);
    expect(lockedJoinRes.body.error?.code).toBe('EVENT_PASSWORD_REQUIRED');

    const unlockRes = await request(app)
      .post(`/api/events/${protectedPreEv.slug}/verify-password`)
      .send({ password: 'SecretPreA2!' });
    expect(unlockRes.status).toBe(200);
    const unlockedJoinRes = await request(app)
      .post(`/api/events/${protectedPreEv.slug}/pre-launch-waitlist`)
      .set('x-event-access-token', unlockRes.body.data.eventAccessToken)
      .send({ fullName: 'Unlocked Guest', email: 'unlocked@example.com' });
    expect(unlockedJoinRes.status).toBe(201);

    // Reset rate limit before concurrent duplicate test
    await resetPreLaunchWaitlistRateLimits();

    // Concurrent duplicate registration on preEv1 creates ONLY 1 ACTIVE row and 1 confirmation EmailOutbox row
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/events/${preEv1.slug}/pre-launch-waitlist`)
        .send({ fullName: 'Ada Lovelace', email: 'Ada.Lovelace@Example.com' }),
      request(app)
        .post(`/api/events/${preEv1.slug}/pre-launch-waitlist`)
        .send({ fullName: 'Ada Lovelace', email: '  ada.lovelace@example.com  ' }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    expect(r1.body.data.entry.id).toBe(r2.body.data.entry.id);
    expect(r1.body.data.entry.status).toBe(PreLaunchWaitlistEntryStatus.ACTIVE);

    const activeRows = await prisma.preLaunchWaitlistEntry.findMany({
      where: { eventId: preEv1.id, normalizedEmail: 'ada.lovelace@example.com' },
    });
    expect(activeRows).toHaveLength(1);

    const confOutboxRows = await prisma.emailOutbox.findMany({
      where: {
        eventId: preEv1.id,
        type: EmailOutboxType.PRE_LAUNCH_CONFIRMATION,
        preLaunchEntryId: activeRows[0].id,
      },
    });
    expect(confOutboxRows).toHaveLength(1);
    expect(confOutboxRows[0].status).toBe(EmailOutboxStatus.PENDING);

    // Dispatch outbox -> confirmation email sent with scoped unsubscribe URL
    const dispatchOutcome = await dispatchEmailOutboxItemById(confOutboxRows[0].id);
    expect(dispatchOutcome).toBe('accepted');
    expect(sentPreLaunchConfirmationEmails).toHaveLength(1);
    expect(sentPreLaunchConfirmationEmails[0].to).toBe('ada.lovelace@example.com');
    expect(sentPreLaunchConfirmationEmails[0].unsubscribeUrl).toContain(
      '/pre-launch/unsubscribe?token='
    );

    // Occurrence isolation: same email can register independently on preEv2
    const occ2Res = await request(app)
      .post(`/api/events/${preEv2.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Ada Lovelace', email: 'ada.lovelace@example.com' });
    expect(occ2Res.status).toBe(201);
    expect(occ2Res.body.data.entry.id).not.toBe(activeRows[0].id);
  });

  it('2. Unsubscribe tokens are strictly scoped to individual registration IDs and GET inspection does not mutate state', async () => {
    const preEv = await createEventFixture({ slugSuffix: 'unsub', status: EventStatus.PRE_LAUNCH });

    // 1. Register Entry 1
    const firstJoin = await request(app)
      .post(`/api/events/${preEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Grace Hopper', email: 'grace@example.com' });
    expect(firstJoin.status).toBe(201);
    const entry1Id = firstJoin.body.data.entry.id;
    const token1 = signPreLaunchUnsubscribeToken(entry1Id);

    // 2. GET inspection is read-only (safe against email prefetchers) and leaks no email PII
    const inspectRes = await request(app).get(
      `/api/pre-launch-waitlist/unsubscribe?token=${encodeURIComponent(token1)}`
    );
    expect(inspectRes.status).toBe(200);
    expect(inspectRes.body.data.valid).toBe(true);
    expect(inspectRes.body.data.alreadyUnsubscribed).toBe(false);
    expect(inspectRes.body.data.eventTitle).toBe(preEv.title);
    expect(JSON.stringify(inspectRes.body)).not.toContain('grace@example.com');

    // Entry 1 must still be ACTIVE after GET
    const stillActive = await prisma.preLaunchWaitlistEntry.findUnique({
      where: { id: entry1Id },
    });
    expect(stillActive?.status).toBe(PreLaunchWaitlistEntryStatus.ACTIVE);

    // 3. POST confirms unsubscribe for Entry 1 & cancels Entry 1's still-pending confirmation email
    const unsub1Res = await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .send({ token: token1 });
    expect(unsub1Res.status).toBe(200);
    expect(unsub1Res.body.data.unsubscribed).toBe(true);
    expect(unsub1Res.body.data.alreadyUnsubscribed).toBe(false);

    const entry1After = await prisma.preLaunchWaitlistEntry.findUnique({
      where: { id: entry1Id },
    });
    expect(entry1After?.status).toBe(PreLaunchWaitlistEntryStatus.UNSUBSCRIBED);
    expect(entry1After?.unsubscribedAt).toBeTruthy();

    const entry1Outbox = await prisma.emailOutbox.findFirst({
      where: { preLaunchEntryId: entry1Id, type: EmailOutboxType.PRE_LAUNCH_CONFIRMATION },
    });
    expect(entry1Outbox?.status).toBe(EmailOutboxStatus.CANCELLED);

    // 4. Same email re-registers -> creates brand-new Entry 2 with a new ID
    const secondJoin = await request(app)
      .post(`/api/events/${preEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Grace Hopper', email: 'grace@example.com' });
    expect(secondJoin.status).toBe(201);
    const entry2Id = secondJoin.body.data.entry.id;
    expect(entry2Id).not.toBe(entry1Id);

    // 5. Re-using Entry 1's old unsubscribe token MUST NOT affect Entry 2!
    const replayOldTokenRes = await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .send({ token: token1 });
    expect(replayOldTokenRes.status).toBe(200);
    expect(replayOldTokenRes.body.data.alreadyUnsubscribed).toBe(true);

    const entry2AfterReplay = await prisma.preLaunchWaitlistEntry.findUnique({
      where: { id: entry2Id },
    });
    expect(entry2AfterReplay?.status).toBe(PreLaunchWaitlistEntryStatus.ACTIVE);

    // 6. Tampered token rejected
    const tamperedRes = await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .send({ token: `${entry2Id}.${'a'.repeat(64)}` });
    expect(tamperedRes.status).toBe(400);
    expect(tamperedRes.body.error?.code).toBe('INVALID_UNSUBSCRIBE_TOKEN');
  });

  it('3. Enforces owner-only visibility, explicit one-time broadcast state, EmailOutbox delivery tracking, and blocks accidental second broadcasts', async () => {
    const ev = await createEventFixture({ slugSuffix: 'bcast', status: EventStatus.PRE_LAUNCH });

    // Assign Event Admin (should STILL be blocked from owner-only pre-launch PII & notify)
    await prisma.eventTeamMember.create({
      data: {
        eventId: ev.id,
        userId: eventAdminUser.id,
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: { canEditDetails: true, canManageTickets: true },
      },
    });

    // Two active registrants + one unsubscribed registrant
    const joinA = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Alice Fan', email: 'alice@example.com' });
    const joinB = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Bob Fan', email: 'bob@example.com' });
    const joinC = await request(app)
      .post(`/api/events/${ev.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Carol OptOut', email: 'carol@example.com' });
    expect(joinA.status).toBe(201);
    expect(joinB.status).toBe(201);
    expect(joinC.status).toBe(201);

    await request(app)
      .post('/api/pre-launch-waitlist/unsubscribe')
      .send({ token: signPreLaunchUnsubscribeToken(joinC.body.data.entry.id) });

    // Non-owner Event Admin & outsider get 403 on list & notify
    const adminGet = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist`)
      .set('Authorization', eventAdminAuth);
    expect(adminGet.status).toBe(403);

    const outsiderNotify = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', outsiderAuth)
      .send({});
    expect(outsiderNotify.status).toBe(403);

    // Cannot notify while still PRE_LAUNCH
    const prePublishNotify = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(prePublishNotify.status).toBe(409);
    expect(prePublishNotify.body.error?.code).toBe('EVENT_NOT_PUBLISHED');

    // Publish event (normal public sales open)
    const pubRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(pubRes.status).toBe(200);

    // Before notify: broadcast is NOT_STARTED, canTrigger is true
    const beforeNotify = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist`)
      .set('Authorization', ownerAuth);
    expect(beforeNotify.status).toBe(200);
    expect(beforeNotify.body.data.summary).toEqual({
      totalEntries: 3,
      activeCount: 2,
      unsubscribedCount: 1,
      cancelledCount: 0,
    });
    expect(beforeNotify.body.data.broadcast.status).toBe(PreLaunchBroadcastStatus.NOT_STARTED);
    expect(beforeNotify.body.data.broadcast.canTrigger).toBe(true);

    // Trigger one-time broadcast -> queues ONLY the 2 ACTIVE entries (skips Carol UNSUBSCRIBED)
    const notifyRes = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(notifyRes.status).toBe(202);
    expect(notifyRes.body.data.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(notifyRes.body.data.broadcast.enqueuedCount).toBe(2);

    // Immediately after enqueueing (before dispatch): registration status is ACTIVE, delivery is QUEUED (NOT SENT!)
    const queuedView = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist`)
      .set('Authorization', ownerAuth);
    expect(queuedView.status).toBe(200);
    expect(queuedView.body.data.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(queuedView.body.data.broadcast.canTrigger).toBe(false);
    expect(queuedView.body.data.delivery.queuedCount).toBe(2);
    expect(queuedView.body.data.delivery.sentCount).toBe(0);
    const aliceRowQueued = queuedView.body.data.entries.find(
      (e: any) => e.email === 'alice@example.com'
    );
    expect(aliceRowQueued.status).toBe(PreLaunchWaitlistEntryStatus.ACTIVE);
    expect(aliceRowQueued.launchEmailStatus).toBe('PENDING');

    // Second notify attempt MUST be blocked (409 PRE_LAUNCH_BROADCAST_ALREADY_INITIATED)
    const secondNotify = await request(app)
      .post(`/api/organizer/events/${ev.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(secondNotify.status).toBe(409);
    expect(secondNotify.body.error?.code).toBe('PRE_LAUNCH_BROADCAST_ALREADY_INITIATED');

    // Increasing ticket capacity later does NOT create any new launch emails
    const tier = ev.ticketTiers[0];
    const capIncreaseRes = await request(app)
      .patch(`/api/organizer/events/${ev.id}`)
      .set('Authorization', ownerAuth)
      .send({
        ticketTiers: [
          { id: tier.id, name: tier.name, priceInCents: 0, totalCapacity: 150 },
        ],
      });
    expect(capIncreaseRes.status).toBe(200);

    const outboxLiveRows = await prisma.emailOutbox.findMany({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(outboxLiveRows).toHaveLength(2);

    // Dispatch both launch emails -> EmailOutbox transitions to SENT
    for (const row of outboxLiveRows) {
      const outcome = await dispatchEmailOutboxItemById(row.id);
      expect(outcome).toBe('accepted');
    }
    expect(sentPreLaunchTicketsLiveEmails).toHaveLength(2);
    expect(sentPreLaunchTicketsLiveEmails.map((m) => m.to).sort()).toEqual([
      'alice@example.com',
      'bob@example.com',
    ]);
    expect(sentPreLaunchTicketsLiveEmails[0].eventUrl).toContain(`/events/${ev.slug}`);

    const afterSendView = await request(app)
      .get(`/api/organizer/events/${ev.id}/pre-launch-waitlist`)
      .set('Authorization', ownerAuth);
    expect(afterSendView.body.data.delivery.queuedCount).toBe(0);
    expect(afterSendView.body.data.delivery.sentCount).toBe(2);

    // Enqueue failure isolation: failed enqueue records ENQUEUE_FAILED, leaves event PUBLISHED,
    // and still prevents accidental second broadcast initiation!
    const failEv = await createEventFixture({
      slugSuffix: 'enqfail',
      status: EventStatus.PUBLISHED,
    });
    await prisma.preLaunchWaitlistEntry.create({
      data: {
        eventId: failEv.id,
        fullName: 'Fail Case',
        email: 'failcase@example.com',
        normalizedEmail: 'failcase@example.com',
        status: PreLaunchWaitlistEntryStatus.ACTIVE,
      },
    });

    await expect(
      triggerPreLaunchBroadcast({
        eventId: failEv.id,
        actorUserId: ownerUser.id,
        enqueueHookForTest: async () => {
          throw new Error('Simulated enqueue DB outage');
        },
      })
    ).rejects.toThrow('Simulated enqueue DB outage');

    const failEvState = await prisma.event.findUnique({ where: { id: failEv.id } });
    expect(failEvState?.status).toBe(EventStatus.PUBLISHED);
    expect(failEvState?.preLaunchBroadcastStatus).toBe(PreLaunchBroadcastStatus.ENQUEUE_FAILED);
    expect(failEvState?.preLaunchNotifiedAt).toBeTruthy();
    expect(failEvState?.preLaunchBroadcastError).toContain('Simulated enqueue DB outage');

    const accidentalRetry = await request(app)
      .post(`/api/organizer/events/${failEv.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(accidentalRetry.status).toBe(409);
    expect(accidentalRetry.body.error?.code).toBe('PRE_LAUNCH_BROADCAST_ALREADY_INITIATED');
  });

  it('4. Unpublish preserves registrations & cancels only pending launch emails; Cancel cancels active registrations & pending emails while preserving SENT records', async () => {
    // Part A: Unpublish mid-delivery (1 SENT, 1 PENDING)
    const unpubEv = await createEventFixture({ slugSuffix: 'unpub', status: EventStatus.PRE_LAUNCH });
    const reg1 = await request(app)
      .post(`/api/events/${unpubEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Sent Person', email: 'sentperson@example.com' });
    const reg2 = await request(app)
      .post(`/api/events/${unpubEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Pending Person', email: 'pendingperson@example.com' });
    expect(reg1.status).toBe(201);
    expect(reg2.status).toBe(201);

    // Publish and enqueue broadcast
    await request(app)
      .post(`/api/organizer/events/${unpubEv.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({});
    await request(app)
      .post(`/api/organizer/events/${unpubEv.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});

    // Dispatch ONLY reg1's launch email (reg2 remains PENDING)
    const unpubLiveOutbox = await prisma.emailOutbox.findMany({
      where: { eventId: unpubEv.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    const reg1Outbox = unpubLiveOutbox.find((o) => o.preLaunchEntryId === reg1.body.data.entry.id)!;
    const reg2Outbox = unpubLiveOutbox.find((o) => o.preLaunchEntryId === reg2.body.data.entry.id)!;
    expect(await dispatchEmailOutboxItemById(reg1Outbox.id)).toBe('accepted');

    // Unpublish event back to DRAFT
    const unpubRes = await request(app)
      .post(`/api/organizer/events/${unpubEv.id}/unpublish`)
      .set('Authorization', ownerAuth)
      .send({});
    expect(unpubRes.status).toBe(200);

    // Registrations MUST be preserved as ACTIVE
    const entriesAfterUnpub = await prisma.preLaunchWaitlistEntry.findMany({
      where: { eventId: unpubEv.id },
    });
    expect(entriesAfterUnpub).toHaveLength(2);
    expect(entriesAfterUnpub.every((e) => e.status === PreLaunchWaitlistEntryStatus.ACTIVE)).toBe(
      true
    );

    // Previously SENT email remains SENT; PENDING email is now CANCELLED
    const [reg1OutboxAfter, reg2OutboxAfter] = await Promise.all([
      prisma.emailOutbox.findUnique({ where: { id: reg1Outbox.id } }),
      prisma.emailOutbox.findUnique({ where: { id: reg2Outbox.id } }),
    ]);
    expect(reg1OutboxAfter?.status).toBe(EmailOutboxStatus.SENT);
    expect(reg2OutboxAfter?.status).toBe(EmailOutboxStatus.CANCELLED);

    // Part B: Cancel event mid-delivery (1 SENT, 1 PENDING)
    await resetPreLaunchWaitlistRateLimits();
    const cancelEv = await createEventFixture({
      slugSuffix: 'cancel',
      status: EventStatus.PRE_LAUNCH,
    });
    const cReg1 = await request(app)
      .post(`/api/events/${cancelEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Cancel Sent', email: 'cancelsent@example.com' });
    const cReg2 = await request(app)
      .post(`/api/events/${cancelEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Cancel Pending', email: 'cancelpending@example.com' });

    await request(app)
      .post(`/api/organizer/events/${cancelEv.id}/publish`)
      .set('Authorization', ownerAuth)
      .send({});
    await request(app)
      .post(`/api/organizer/events/${cancelEv.id}/pre-launch-waitlist/notify`)
      .set('Authorization', ownerAuth)
      .send({});

    const cancelLiveOutbox = await prisma.emailOutbox.findMany({
      where: { eventId: cancelEv.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    const cOutbox1 = cancelLiveOutbox.find((o) => o.preLaunchEntryId === cReg1.body.data.entry.id)!;
    const cOutbox2 = cancelLiveOutbox.find((o) => o.preLaunchEntryId === cReg2.body.data.entry.id)!;
    expect(await dispatchEmailOutboxItemById(cOutbox1.id)).toBe('accepted');

    // Cancel the event
    const cancelRes = await request(app)
      .post(`/api/organizer/events/${cancelEv.id}/cancel`)
      .set('Authorization', ownerAuth)
      .send({ reason: 'Venue closed' });
    expect(cancelRes.status).toBe(200);

    // Both ACTIVE registrations MUST now be CANCELLED with cancelledAt
    const entriesAfterCancel = await prisma.preLaunchWaitlistEntry.findMany({
      where: { eventId: cancelEv.id },
    });
    expect(entriesAfterCancel).toHaveLength(2);
    for (const e of entriesAfterCancel) {
      expect(e.status).toBe(PreLaunchWaitlistEntryStatus.CANCELLED);
      expect(e.cancelledAt).toBeTruthy();
    }

    // Previously SENT email remains SENT; PENDING email is now CANCELLED
    const [cOutbox1After, cOutbox2After] = await Promise.all([
      prisma.emailOutbox.findUnique({ where: { id: cOutbox1.id } }),
      prisma.emailOutbox.findUnique({ where: { id: cOutbox2.id } }),
    ]);
    expect(cOutbox1After?.status).toBe(EmailOutboxStatus.SENT);
    expect(cOutbox2After?.status).toBe(EmailOutboxStatus.CANCELLED);
  });

  it('5. Rate limits repeated public registration attempts per IP & event', async () => {
    const rateEv = await createEventFixture({ slugSuffix: 'rate', status: EventStatus.PRE_LAUNCH });

    for (let i = 1; i <= 5; i++) {
      const res = await request(app)
        .post(`/api/events/${rateEv.slug}/pre-launch-waitlist`)
        .send({ fullName: `Guest ${i}`, email: `guest${i}@example.com` });
      expect(res.status).toBe(201);
    }

    const blockedRes = await request(app)
      .post(`/api/events/${rateEv.slug}/pre-launch-waitlist`)
      .send({ fullName: 'Guest 6', email: 'guest6@example.com' });
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.body.error?.code).toBe('PRE_LAUNCH_WAITLIST_RATE_LIMIT');

    // Also make sure runEmailOutboxPass cleanly drains pending confirmations without crashing
    const passStats = await runEmailOutboxPass({ batchSize: 10 });
    expect(passStats.claimed).toBeGreaterThanOrEqual(0);
  });
});
