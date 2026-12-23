import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventStatus } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { getCities } from '../modules/events/events.controller.js';
import { eventsRouter } from '../modules/events/events.routes.js';
import { prisma } from '../db/prisma.js';

interface FixtureEvent {
  id: string;
  city: string | null;
  status: EventStatus;
  showOnExplore: boolean;
  startAt: Date;
  endAt: Date;
}

function invokeGetCities(headers: Record<string, string> = {}) {
  return new Promise<{ statusCode: number; body: any }>((resolve, reject) => {
    const req = { headers } as unknown as Request;
    const state = { statusCode: 200 };
    const res = {
      status(code: number) {
        state.statusCode = code;
        return res;
      },
      json(payload: unknown) {
        resolve({ statusCode: state.statusCode, body: payload });
        return res;
      },
    } as unknown as Response;
    const next: NextFunction = (err?: unknown) => {
      if (err) reject(err);
    };
    void getCities(req, res, next);
  });
}

describe('GET /api/events/cities — Upcoming Published Destinations Only', () => {
  const referenceNow = new Date('2026-12-14T12:00:00.000Z');
  let fixtureEvents: FixtureEvent[] = [];

  beforeEach(() => {
    fixtureEvents = [
      {
        id: 'evt-up-seattle-1',
        city: 'Seattle',
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
        startAt: new Date('2026-12-20T18:00:00.000Z'),
        endAt: new Date('2026-12-20T23:00:00.000Z'),
      },
      {
        id: 'evt-up-seattle-2',
        city: ' seattle ',
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
        startAt: new Date('2026-12-28T18:00:00.000Z'),
        endAt: new Date('2026-12-28T23:00:00.000Z'),
      },
      {
        id: 'evt-up-nairobi',
        city: 'Nairobi',
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
        startAt: new Date('2026-12-22T18:00:00.000Z'),
        endAt: new Date('2026-12-22T23:00:00.000Z'),
      },
      {
        id: 'evt-prelaunch-accra',
        city: 'Accra',
        status: EventStatus.PRE_LAUNCH,
        showOnExplore: true,
        startAt: new Date('2026-12-23T18:00:00.000Z'),
        endAt: new Date('2026-12-23T23:00:00.000Z'),
      },
      {
        id: 'evt-prelaunch-unlisted-paris',
        city: 'Paris',
        status: EventStatus.PRE_LAUNCH,
        showOnExplore: false,
        startAt: new Date('2026-12-24T18:00:00.000Z'),
        endAt: new Date('2026-12-24T23:00:00.000Z'),
      },
      {
        id: 'evt-past-miami',
        city: 'Miami',
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
        startAt: new Date('2026-11-10T18:00:00.000Z'),
        endAt: new Date('2026-11-10T23:00:00.000Z'),
      },
      {
        id: 'evt-draft-austin',
        city: 'Austin',
        status: EventStatus.DRAFT,
        showOnExplore: true,
        startAt: new Date('2026-12-25T18:00:00.000Z'),
        endAt: new Date('2026-12-25T23:00:00.000Z'),
      },
      {
        id: 'evt-cancelled-lagos',
        city: 'Lagos',
        status: EventStatus.CANCELLED,
        showOnExplore: true,
        startAt: new Date('2026-12-26T18:00:00.000Z'),
        endAt: new Date('2026-12-26T23:00:00.000Z'),
      },
      {
        id: 'evt-unlisted-london',
        city: 'London',
        status: EventStatus.PUBLISHED,
        showOnExplore: false,
        startAt: new Date('2026-12-27T18:00:00.000Z'),
        endAt: new Date('2026-12-27T23:00:00.000Z'),
      },
      {
        id: 'evt-blank-city',
        city: '   ',
        status: EventStatus.PUBLISHED,
        showOnExplore: true,
        startAt: new Date('2026-12-29T18:00:00.000Z'),
        endAt: new Date('2026-12-29T23:00:00.000Z'),
      },
    ];

    vi.spyOn(prisma.event, 'findMany').mockImplementation(async (args?: any) => {
      const where = args?.where ?? {};
      const minEndAt: Date | undefined = where.endAt?.gte;

      const matching = fixtureEvents.filter((ev) => {
        if (where.status) {
          if (typeof where.status === 'string' && ev.status !== where.status) return false;
          if (
            typeof where.status === 'object' &&
            Array.isArray(where.status.in) &&
            !where.status.in.includes(ev.status)
          ) {
            return false;
          }
        }
        if (where.showOnExplore !== undefined && ev.showOnExplore !== where.showOnExplore) return false;
        if (minEndAt && ev.endAt < minEndAt) return false;
        return true;
      });

      const seen = new Set<string>();
      const rows: Array<{ city: string | null }> = [];
      for (const ev of matching) {
        const raw = ev.city ?? '';
        if (seen.has(raw)) continue;
        seen.add(raw);
        rows.push({ city: ev.city });
      }
      return rows as any;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wires GET /cities on eventsRouter to getCities', () => {
    const citiesLayer = (eventsRouter as any).stack.find(
      (layer: any) => layer.route?.path === '/cities' && layer.route?.methods?.get
    );
    expect(citiesLayer).toBeDefined();
    expect(citiesLayer.route.stack[0].handle).toBe(getCities);
  });

  it('returns only destinations with published, explore-visible, upcoming events and deduplicates/cleans values', async () => {
    const res = await invokeGetCities({ 'x-simulated-now': referenceNow.toISOString() });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.cities).toEqual(['Accra', 'Nairobi', 'Seattle']);

    // Verify Prisma query includes upcoming cutoff (`endAt.gte`) and publication/visibility filters
    const findManyCalls = vi.mocked(prisma.event.findMany).mock.calls;
    expect(findManyCalls.length).toBe(1);
    const whereArg = findManyCalls[0]?.[0]?.where as any;
    expect(whereArg.status).toEqual({ in: [EventStatus.PUBLISHED, EventStatus.PRE_LAUNCH] });
    expect(whereArg.showOnExplore).toBe(true);
    expect(whereArg.endAt?.gte).toEqual(referenceNow);

    // Explicitly verify past, draft, cancelled, hidden, unlisted pre-launch, blank, and no-event destinations are excluded
    expect(res.body.data.cities).not.toContain('Miami');
    expect(res.body.data.cities).not.toContain('Austin');
    expect(res.body.data.cities).not.toContain('Lagos');
    expect(res.body.data.cities).not.toContain('London');
    expect(res.body.data.cities).not.toContain('Paris');
    expect(res.body.data.cities).not.toContain('Tokyo');
  });

  it('updates destination availability dynamically when events are published, cancelled, or become past', async () => {
    // 1. Publish a new upcoming event in Mombasa
    fixtureEvents.push({
      id: 'evt-up-mombasa',
      city: 'Mombasa',
      status: EventStatus.PUBLISHED,
      showOnExplore: true,
      startAt: new Date('2026-12-24T15:00:00.000Z'),
      endAt: new Date('2026-12-24T22:00:00.000Z'),
    });

    const afterPublish = await invokeGetCities({ 'x-simulated-now': referenceNow.toISOString() });
    expect(afterPublish.statusCode).toBe(200);
    expect(afterPublish.body.data.cities).toEqual(['Accra', 'Mombasa', 'Nairobi', 'Seattle']);

    // 2. Cancel the Nairobi event -> Nairobi disappears immediately
    fixtureEvents = fixtureEvents.map((ev) =>
      ev.id === 'evt-up-nairobi' ? { ...ev, status: EventStatus.CANCELLED } : ev
    );

    const afterCancel = await invokeGetCities({ 'x-simulated-now': referenceNow.toISOString() });
    expect(afterCancel.statusCode).toBe(200);
    expect(afterCancel.body.data.cities).toEqual(['Accra', 'Mombasa', 'Seattle']);

    // 3. Advance time past Accra (Dec 23), Mombasa (Dec 24), and evt-up-seattle-1 (Dec 20) endAt ->
    // only evt-up-seattle-2 (" seattle ", Dec 28) remains, trimmed cleanly
    const afterMombasaEnded = await invokeGetCities({ 'x-simulated-now': '2026-12-25T12:00:00.000Z' });
    expect(afterMombasaEnded.statusCode).toBe(200);
    expect(afterMombasaEnded.body.data.cities).toEqual(['seattle']);
  });
});
