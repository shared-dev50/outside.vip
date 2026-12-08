import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { EventStatus } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import * as financeService from '../modules/finance/finance.service.js';
import { formatOccurrenceSlugSuffix } from '../modules/events/recurrence.service.js';

describe('Event Slug Generation, Draft Regeneration & Published URL Stability', () => {
  let organizerToken: string;
  let organizerId: string;
  const createdEventIds: string[] = [];
  const createdSeriesIds: string[] = [];
  const runTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  function basePayload(overrides: Record<string, any> = {}) {
    const startAt = new Date(Date.now() + 86400000 * 14);
    const endAt = new Date(startAt.getTime() + 3600000 * 5);
    return {
      title: `Slug Test Event ${runTag}`,
      description: 'Regression test event for slug lifecycle behavior.',
      category: 'MUSIC',
      coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1600&q=85',
      venueName: 'Mirage Hall',
      venueAddress: '100 Main St',
      city: 'Brooklyn',
      country: 'United States',
      timezone: 'America/New_York',
      startAt: startAt.toISOString(),
      endAt: endAt.toISOString(),
      status: 'DRAFT',
      ticketTiers: [
        {
          name: 'General Admission',
          priceInCents: 0,
          currency: 'USD',
          totalCapacity: 100,
          minPerOrder: 1,
          maxPerOrder: 4,
          status: 'ACTIVE',
        },
      ],
      ...overrides,
    };
  }

  beforeAll(async () => {
    vi.spyOn(financeService, 'assertStripeReadyForPaidPublishing').mockResolvedValue({} as any);

    const loginRes = await request(app).post('/api/auth/login').send({
      email: 'sol@outside.vip',
      password: 'Outside2026!',
    });
    expect(loginRes.status).toBe(200);
    organizerToken = loginRes.body.data.token;
    organizerId = loginRes.body.data.user.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(financeService, 'assertStripeReadyForPaidPublishing').mockResolvedValue({} as any);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (createdEventIds.length > 0) {
      await prisma.event.deleteMany({
        where: { id: { in: createdEventIds } },
      });
    }
    if (createdSeriesIds.length > 0) {
      await prisma.event.deleteMany({
        where: { seriesId: { in: createdSeriesIds } },
      });
      await prisma.eventSeries.deleteMany({
        where: { id: { in: createdSeriesIds } },
      });
    }
  });

  it('1-2. creates draft with slug from valid title and rejects empty or whitespace-only titles', async () => {
    for (const badTitle of ['', '   ', ' a ']) {
      const badRes = await request(app)
        .post('/api/organizer/events')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send(basePayload({ title: badTitle }));
      expect(badRes.status).toBe(400);
      expect(badRes.body.success).toBe(false);
    }

    const title = `Soundgasm Celebration ${runTag}`;
    const res = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', `Bearer ${organizerToken}`)
      .send(basePayload({ title }));

    expect(res.status).toBe(201);
    const created = res.body.data.event;
    createdEventIds.push(created.id);

    expect(created.title).toBe(title);
    expect(created.slug).toBe(`soundgasm-celebration-${runTag}`);
    expect(created.slug).not.toContain('untitled-experience-draft');

    // Updating an existing draft with whitespace-only title is also rejected
    const badUpdateRes = await request(app)
      .put(`/api/organizer/events/${created.id}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ title: '    ' });
    expect(badUpdateRes.status).toBe(400);
  });

  it('3-6. regenerates draft slug when renamed, preserves unchanged-title slug, keeps published slug immutable, and repairs mismatched draft on publish', async () => {
    const createRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', `Bearer ${organizerToken}`)
      .send(basePayload({ title: `Initial Concept ${runTag}` }));

    expect(createRes.status).toBe(201);
    const draft = createRes.body.data.event;
    createdEventIds.push(draft.id);
    expect(draft.slug).toBe(`initial-concept-${runTag}`);

    // Saving unrelated changes without changing title preserves current slug
    const unchangedTitleRes = await request(app)
      .put(`/api/organizer/events/${draft.id}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({
        title: `Initial Concept ${runTag}`,
        tagline: 'Still the same draft title',
      });
    expect(unchangedTitleRes.status).toBe(200);
    expect(unchangedTitleRes.body.data.event.slug).toBe(`initial-concept-${runTag}`);

    // Renaming the draft regenerates its slug
    const renamedTitle = `Soundgasm Independence ${runTag}`;
    const renameDraftRes = await request(app)
      .put(`/api/organizer/events/${draft.id}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ title: renamedTitle });
    expect(renameDraftRes.status).toBe(200);
    expect(renameDraftRes.body.data.event.title).toBe(renamedTitle);
    expect(renameDraftRes.body.data.event.slug).toBe(`soundgasm-independence-${runTag}`);

    // Publishing retains regenerated slug and serves public endpoint at that slug
    const publishRes = await request(app)
      .post(`/api/organizer/events/${draft.id}/publish`)
      .set('Authorization', `Bearer ${organizerToken}`);
    expect(publishRes.status).toBe(200);
    expect(publishRes.body.data.event.status).toBe('PUBLISHED');
    expect(publishRes.body.data.event.slug).toBe(`soundgasm-independence-${runTag}`);

    const publicRes = await request(app).get(`/api/events/soundgasm-independence-${runTag}`);
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.data.event.slug).toBe(`soundgasm-independence-${runTag}`);

    // Renaming a PUBLISHED event preserves its existing public slug
    const publishedRenameRes = await request(app)
      .put(`/api/organizer/events/${draft.id}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ title: `After Publish Rename ${runTag}` });
    expect(publishedRenameRes.status).toBe(200);
    expect(publishedRenameRes.body.data.event.title).toBe(`After Publish Rename ${runTag}`);
    expect(publishedRenameRes.body.data.event.slug).toBe(`soundgasm-independence-${runTag}`);

    // Safety net: pre-existing DRAFT with mismatched placeholder slug gets repaired on publish
    const staleDraft = await prisma.event.create({
      data: {
        slug: `untitled-experience-draft-${runTag}`,
        organizerId,
        title: `Legacy Repaired Celebration ${runTag}`,
        description: 'Legacy draft created with placeholder slug before fix.',
        category: 'MUSIC',
        status: EventStatus.DRAFT,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1600&q=85',
        venueName: 'Warehouse 9',
        venueAddress: '9 Sound Ave',
        city: 'Miami',
        country: 'United States',
        startAt: new Date(Date.now() + 86400000 * 20),
        endAt: new Date(Date.now() + 86400000 * 20 + 3600000 * 4),
        timezone: 'America/New_York',
        ticketTiers: {
          create: {
            name: 'Free Pass',
            priceInCents: 0,
            currency: 'USD',
            totalCapacity: 50,
          },
        },
      },
    });
    createdEventIds.push(staleDraft.id);

    const repairPublishRes = await request(app)
      .post(`/api/organizer/events/${staleDraft.id}/publish`)
      .set('Authorization', `Bearer ${organizerToken}`);
    expect(repairPublishRes.status).toBe(200);
    expect(repairPublishRes.body.data.event.slug).toBe(`legacy-repaired-celebration-${runTag}`);
  });

  it('7-8. handles duplicate titles, isolates unrelated event slugs, and retries concurrent P2002 slug conflicts safely', async () => {
    const sharedTitle = `Duplicate Horizon ${runTag}`;

    // Event A takes base slug
    const resA = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', `Bearer ${organizerToken}`)
      .send(basePayload({ title: sharedTitle }));
    expect(resA.status).toBe(201);
    const evtA = resA.body.data.event;
    createdEventIds.push(evtA.id);
    expect(evtA.slug).toBe(`duplicate-horizon-${runTag}`);

    // Event B with different initial title
    const resB = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', `Bearer ${organizerToken}`)
      .send(basePayload({ title: `Separate Origin ${runTag}` }));
    expect(resB.status).toBe(201);
    const evtB = resB.body.data.event;
    createdEventIds.push(evtB.id);
    expect(evtB.slug).toBe(`separate-origin-${runTag}`);

    // Renaming Event B to match Event A allocates -2 without overwriting Event A's slug
    const renameBRes = await request(app)
      .put(`/api/organizer/events/${evtB.id}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ title: sharedTitle });
    expect(renameBRes.status).toBe(200);
    expect(renameBRes.body.data.event.slug).toBe(`duplicate-horizon-${runTag}-2`);

    const freshA = await prisma.event.findUnique({ where: { id: evtA.id } });
    expect(freshA?.slug).toBe(`duplicate-horizon-${runTag}`);

    // Re-saving Event B without changing its title preserves -2 instead of bumping to -3
    const resaveBRes = await request(app)
      .put(`/api/organizer/events/${evtB.id}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ description: 'Minor description edit only' });
    expect(resaveBRes.status).toBe(200);
    expect(resaveBRes.body.data.event.slug).toBe(`duplicate-horizon-${runTag}-2`);

    // Simulate concurrent P2002 race on Event.slug during creation -> retry allocates next unique suffix
    const originalTx = prisma.$transaction.bind(prisma);
    let simulatedConflictInjected = false;
    const txSpy = vi.spyOn(prisma, '$transaction').mockImplementation(async (arg: any, opts?: any) => {
      if (!simulatedConflictInjected && typeof arg === 'function') {
        simulatedConflictInjected = true;
        // Inject a competing row holding the -3 suffix via P2002 first attempt simulation
        const err: any = new Error('Unique constraint failed on the fields: (`slug`)');
        err.code = 'P2002';
        err.meta = { target: ['slug'] };
        throw err;
      }
      return originalTx(arg, opts);
    });

    try {
      const concurrentRes = await request(app)
        .post('/api/organizer/events')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send(basePayload({ title: sharedTitle }));

      expect(concurrentRes.status).toBe(201);
      const evtC = concurrentRes.body.data.event;
      createdEventIds.push(evtC.id);
      expect(evtC.slug).toBe(`duplicate-horizon-${runTag}-3`);
      expect(txSpy).toHaveBeenCalledTimes(2);
    } finally {
      txSpy.mockRestore();
    }
  });

  it('9-10. recurring draft series title changes preserve occurrence date suffixes while published occurrences keep existing slugs', async () => {
    const startAt = new Date(Date.now() + 86400000 * 30);
    const endAt = new Date(startAt.getTime() + 3600000 * 4);
    const timezone = 'America/New_York';

    const createSeriesRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', `Bearer ${organizerToken}`)
      .send(
        basePayload({
          title: `Weekly Bass Draft ${runTag}`,
          startAt: startAt.toISOString(),
          endAt: endAt.toISOString(),
          timezone,
          recurrence: {
            frequency: 'WEEKLY',
            interval: 1,
            byWeekday: [startAt.getDay()],
            count: 3,
          },
        })
      );

    expect(createSeriesRes.status).toBe(201);
    const seriesId = createSeriesRes.body.data.event.seriesId as string;
    expect(seriesId).toBeDefined();
    createdSeriesIds.push(seriesId);

    const initialOccurrences = await prisma.event.findMany({
      where: { seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    expect(initialOccurrences).toHaveLength(3);
    const [occ1, occ2, occ3] = initialOccurrences;

    const occ2Suffix = formatOccurrenceSlugSuffix(occ2.startAt, timezone);
    const occ3Suffix = formatOccurrenceSlugSuffix(occ3.startAt, timezone);

    expect(occ1.slug).toBe(`weekly-bass-draft-${runTag}`);
    expect(occ2.slug).toBe(`weekly-bass-draft-${runTag}-${occ2Suffix}`);
    expect(occ3.slug).toBe(`weekly-bass-draft-${runTag}-${occ3Suffix}`);

    // Publish ONLY occurrence #2 before series rename
    const pubOcc2Res = await request(app)
      .post(`/api/organizer/events/${occ2.id}/publish`)
      .set('Authorization', `Bearer ${organizerToken}`);
    expect(pubOcc2Res.status).toBe(200);
    expect(pubOcc2Res.body.data.event.slug).toBe(occ2.slug);

    // Rename entire draft series forward with applyToFuture=true
    const newSeriesTitle = `Soundgasm Fridays ${runTag}`;
    const renameSeriesRes = await request(app)
      .put(`/api/organizer/events/${occ1.id}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({
        title: newSeriesTitle,
        applyToFuture: true,
      });

    expect(renameSeriesRes.status).toBe(200);
    expect(renameSeriesRes.body.data.event.slug).toBe(`soundgasm-fridays-${runTag}`);

    const afterOccurrences = await prisma.event.findMany({
      where: { seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    const [after1, after2, after3] = afterOccurrences;

    // Draft occurrences #1 and #3 updated slugs preserving occurrence suffixes
    expect(after1.slug).toBe(`soundgasm-fridays-${runTag}`);
    expect(after3.slug).toBe(`soundgasm-fridays-${runTag}-${occ3Suffix}`);

    // Published occurrence #2 kept its original live slug even though title updated
    expect(after2.status).toBe('PUBLISHED');
    expect(after2.slug).toBe(occ2.slug);
    expect(after2.title).toBe(newSeriesTitle);
  });

  it('11. publishSeries preserves mixed DRAFT/PUBLISHED/CANCELLED occurrences and never republishes a concurrently cancelled occurrence via slug-repair', async () => {
    const startAt = new Date(Date.now() + 86400000 * 45);
    const endAt = new Date(startAt.getTime() + 3600000 * 4);
    const timezone = 'America/New_York';
    const seriesTitle = `Mixed Series Celebration ${runTag}`;

    const createRes = await request(app)
      .post('/api/organizer/events')
      .set('Authorization', `Bearer ${organizerToken}`)
      .send(
        basePayload({
          title: seriesTitle,
          startAt: startAt.toISOString(),
          endAt: endAt.toISOString(),
          timezone,
          recurrence: {
            frequency: 'WEEKLY',
            interval: 1,
            byWeekday: [startAt.getDay()],
            count: 4,
          },
        })
      );

    expect(createRes.status).toBe(201);
    const seriesId = createRes.body.data.event.seriesId as string;
    createdSeriesIds.push(seriesId);

    const occurrences = await prisma.event.findMany({
      where: { seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    expect(occurrences).toHaveLength(4);
    const [occ1, occ2, occ3, occ4] = occurrences;

    // Seed mixed state:
    // - occ1: eligible DRAFT with stale placeholder slug (should repair & publish)
    // - occ2: already PUBLISHED with legacy live slug (should keep existing slug & stay PUBLISHED)
    // - occ3: DRAFT with stale placeholder slug at fetch time, cancelled concurrently mid-publishSeries (must stay CANCELLED & keep slug)
    // - occ4: already CANCELLED upfront with stale slug (must stay CANCELLED & keep slug)
    const occ1StaleSlug = `untitled-series-occ1-${runTag}`;
    const occ2PublishedSlug = `live-series-occ2-${runTag}`;
    const occ3StaleSlug = `untitled-series-occ3-${runTag}`;
    const occ4CancelledSlug = `untitled-series-occ4-${runTag}`;

    await prisma.event.update({
      where: { id: occ1.id },
      data: { slug: occ1StaleSlug },
    });
    await prisma.event.update({
      where: { id: occ2.id },
      data: { status: EventStatus.PUBLISHED, slug: occ2PublishedSlug },
    });
    await prisma.event.update({
      where: { id: occ3.id },
      data: { slug: occ3StaleSlug },
    });
    await prisma.event.update({
      where: { id: occ4.id },
      data: {
        status: EventStatus.CANCELLED,
        cancelledAt: new Date(),
        slug: occ4CancelledSlug,
      },
    });

    // Simulate concurrent cancellation of occ3 committing right after txOccurrences read inside publishSeries
    const originalTx = prisma.$transaction.bind(prisma);
    let injectedConcurrentCancel = false;
    const txSpy = vi.spyOn(prisma, '$transaction').mockImplementation(async (arg: any, opts?: any) => {
      if (typeof arg === 'function' && !injectedConcurrentCancel) {
        return originalTx(async (tx: any) => {
          const origFindMany = tx.event.findMany.bind(tx.event);
          const wrappedTx = new Proxy(tx, {
            get(target, prop) {
              if (prop === 'event') {
                return new Proxy(target.event, {
                  get(evTarget, evProp) {
                    if (evProp === 'findMany') {
                      return async (...args: any[]) => {
                        const rows = await origFindMany(...args);
                        if (!injectedConcurrentCancel) {
                          injectedConcurrentCancel = true;
                          await prisma.event.update({
                            where: { id: occ3.id },
                            data: {
                              status: EventStatus.CANCELLED,
                              cancelledAt: new Date(),
                            },
                          });
                        }
                        return rows;
                      };
                    }
                    return Reflect.get(evTarget, evProp);
                  },
                });
              }
              return Reflect.get(target, prop);
            },
          });
          return arg(wrappedTx);
        }, opts);
      }
      return originalTx(arg, opts);
    });

    try {
      const pubRes = await request(app)
        .post(`/api/organizer/events/${occ1.id}/publish?publishSeries=true`)
        .set('Authorization', `Bearer ${organizerToken}`);

      expect(pubRes.status).toBe(200);
      expect(injectedConcurrentCancel).toBe(true);
    } finally {
      txSpy.mockRestore();
    }

    const refreshed = await prisma.event.findMany({
      where: { seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    const [after1, after2, after3, after4] = refreshed;

    // 1. Eligible DRAFT repaired slug & published
    expect(after1.status).toBe(EventStatus.PUBLISHED);
    expect(after1.slug).toBe(`mixed-series-celebration-${runTag}`);

    // 2. Already PUBLISHED kept its existing slug
    expect(after2.status).toBe(EventStatus.PUBLISHED);
    expect(after2.slug).toBe(occ2PublishedSlug);

    // 3. Concurrently cancelled occurrence was NEVER republished or slug-mutated
    expect(after3.status).toBe(EventStatus.CANCELLED);
    expect(after3.slug).toBe(occ3StaleSlug);

    // 4. Previously cancelled occurrence stayed CANCELLED with untouched slug
    expect(after4.status).toBe(EventStatus.CANCELLED);
    expect(after4.slug).toBe(occ4CancelledSlug);
  });
});
