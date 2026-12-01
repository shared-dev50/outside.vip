import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { nanoid } from 'nanoid';
import { EventCategory, EventStatus, Role } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { cloudinary } from '../lib/cloudinary.js';
import { acquireCloudinaryAssetLocksInTx } from '../lib/cloudinaryCleanup.js';
import { createSession, revokeAllUserSessions } from '../lib/session.service.js';

describe('Real PostgreSQL — PUT /api/organizer/events/:id Save as Draft Advisory Lock Regression', () => {
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      await prisma.eventGalleryImage.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.eventFeature.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      for (const uid of createdUserIds) {
        await revokeAllUserSessions(uid).catch(() => {});
      }
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.sessionInvalidation.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('acquires pg_advisory_xact_lock via $executeRaw inside a real PostgreSQL transaction without P2010 void deserialization error', async () => {
    const assetPublicId = `outside-vip/event-covers/${nanoid(12)}/draft-flyer`;

    await expect(
      prisma.$transaction(async (tx) => {
        await acquireCloudinaryAssetLocksInTx(tx, [assetPublicId]);
      })
    ).resolves.toBeUndefined();
  });

  it('PUT /api/organizer/events/:id Save as Draft succeeds with a user-scoped Cloudinary flyer under real PostgreSQL locking', async () => {
    const destroySpy = vi.spyOn(cloudinary.uploader, 'destroy').mockResolvedValue({ result: 'ok' } as any);

    const organizer = await prisma.user.create({
      data: {
        email: `draft_lock_org_${nanoid(8)}@outside.vip`,
        name: 'Draft Lock Organizer',
        passwordHash: 'hashed_pw',
        role: Role.ORGANIZER,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });
    createdUserIds.push(organizer.id);

    const draftEvent = await prisma.event.create({
      data: {
        organizerId: organizer.id,
        slug: `draft-lock-test-${nanoid(8).toLowerCase()}`,
        title: 'Initial Draft Event',
        description: 'Draft testing event description.',
        category: EventCategory.MUSIC,
        status: EventStatus.DRAFT,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Nairobi Warehouse',
        venueAddress: '10 Industrial Area',
        city: 'Nairobi',
        country: 'Kenya',
        startAt: new Date('2027-08-01T18:00:00Z'),
        endAt: new Date('2027-08-01T23:00:00Z'),
        timezone: 'Africa/Nairobi',
      },
    });
    createdEventIds.push(draftEvent.id);

    const session = await createSession({
      userId: organizer.id,
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest-PgIntegration',
    });

    const firstFlyerPublicId = `outside-vip/event-covers/${organizer.id}/flyer-${nanoid(8)}`;
    const firstFlyerUrl = `https://res.cloudinary.com/ncblpnhq/image/upload/v1/${firstFlyerPublicId}.webp`;

    const firstSaveRes = await request(app)
      .put(`/api/organizer/events/${draftEvent.id}`)
      .set('Cookie', `__Host-outside_sid=${session.rawCookieValue}`)
      .set('X-CSRF-Token', session.csrfToken)
      .send({
        title: 'Draft Event With Flyer',
        status: EventStatus.DRAFT,
        coverImageUrl: firstFlyerUrl,
        coverImagePublicId: firstFlyerPublicId,
        galleryImages: [],
        features: [],
      });

    expect(firstSaveRes.status).toBe(200);
    expect(firstSaveRes.body?.success).toBe(true);
    expect(firstSaveRes.body?.data?.event?.status).toBe(EventStatus.DRAFT);
    expect(firstSaveRes.body?.data?.event?.coverImagePublicId).toBe(firstFlyerPublicId);

    // Replace flyer and Save as Draft again (locks both old and new scoped asset IDs)
    const secondFlyerPublicId = `outside-vip/event-covers/${organizer.id}/flyer-${nanoid(8)}`;
    const secondFlyerUrl = `https://res.cloudinary.com/ncblpnhq/image/upload/v1/${secondFlyerPublicId}.webp`;

    const secondSaveRes = await request(app)
      .put(`/api/organizer/events/${draftEvent.id}`)
      .set('Cookie', `__Host-outside_sid=${session.rawCookieValue}`)
      .set('X-CSRF-Token', session.csrfToken)
      .send({
        title: 'Draft Event Replaced Flyer',
        status: EventStatus.DRAFT,
        coverImageUrl: secondFlyerUrl,
        coverImagePublicId: secondFlyerPublicId,
        galleryImages: [],
        features: [],
      });

    expect(secondSaveRes.status).toBe(200);
    expect(secondSaveRes.body?.success).toBe(true);
    expect(secondSaveRes.body?.data?.event?.status).toBe(EventStatus.DRAFT);
    expect(secondSaveRes.body?.data?.event?.coverImagePublicId).toBe(secondFlyerPublicId);

    const persisted = await prisma.event.findUnique({
      where: { id: draftEvent.id },
      select: { title: true, status: true, coverImagePublicId: true, coverImageUrl: true },
    });
    expect(persisted).toEqual({
      title: 'Draft Event Replaced Flyer',
      status: EventStatus.DRAFT,
      coverImagePublicId: secondFlyerPublicId,
      coverImageUrl: secondFlyerUrl,
    });

    // External Cloudinary service is spied/mocked in test mode rather than called externally
    expect(destroySpy.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
