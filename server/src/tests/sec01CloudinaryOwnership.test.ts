import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sharp from 'sharp';
import { EventCategory, EventStatus, EventTeamRole, Role, TicketTierStatus } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { getRedisClient } from '../lib/redis.js';
import * as redisModule from '../lib/redis.js';
import {
  cloudinary,
  deleteCloudinaryAsset,
  generateSignedUploadParams,
  getOrganizerCloudinaryFolder,
  isCloudinaryAssetOwnedBy,
  parseEventCoverPublicId,
} from '../lib/cloudinary.js';
import {
  cleanupOrphanedCloudinaryAssets,
  validateEventAssetPublicIds,
  withCloudinaryAssetAttachLocks,
} from '../lib/cloudinaryCleanup.js';
import {
  createOrganizerEvent,
  deleteOrganizerEvent,
  getOrganizerEventById,
  getUploadSignature,
  handleDirectUpload,
  updateOrganizerEvent,
} from '../modules/organizer/organizer.controller.js';
import {
  getEventBySlug,
  getFeaturedEvents,
  listEvents,
} from '../modules/events/events.controller.js';

function createMockResponse() {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('SEC-01: Cloudinary Asset Ownership, Cross-Table References & Public Exposure', () => {
  const ORIG_CLOUD_NAME = env.CLOUDINARY_CLOUD_NAME;
  const ORIG_API_KEY = env.CLOUDINARY_API_KEY;
  const ORIG_API_SECRET = env.CLOUDINARY_API_SECRET;

  const ORGANIZER_A = '11111111-1111-4111-8111-11111111111a';
  const ORGANIZER_A_SIMILAR = '11111111-1111-4111-8111-11111111111a0';
  const ORGANIZER_B = '22222222-2222-4222-8222-22222222222b';
  const ATTENDEE_C = '33333333-3333-4333-8333-33333333333c';

  let destroySpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    (env as any).CLOUDINARY_CLOUD_NAME = 'test-cloud';
    (env as any).CLOUDINARY_API_KEY = 'test-key';
    (env as any).CLOUDINARY_API_SECRET = 'test-secret';
    await getRedisClient().flushAllForTests();
    destroySpy = vi
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' } as any);
  });

  afterEach(() => {
    (env as any).CLOUDINARY_CLOUD_NAME = ORIG_CLOUD_NAME;
    (env as any).CLOUDINARY_API_KEY = ORIG_API_KEY;
    (env as any).CLOUDINARY_API_SECRET = ORIG_API_SECRET;
    vi.restoreAllMocks();
  });

  describe('A. Path Parsing, Ownership Boundaries & Folder Scoping', () => {
    it('scopes signed upload params and direct uploads to outside-vip/event-covers/<userId>', async () => {
      const req: any = { user: { userId: ORGANIZER_A, role: Role.ORGANIZER, email: 'a@outside.vip' } };
      const res = createMockResponse();
      const next = vi.fn();

      await getUploadSignature(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.body?.success).toBe(true);
      expect(res.body?.data?.folder).toBe(`outside-vip/event-covers/${ORGANIZER_A}`);

      const uploadStreamSpy = vi
        .spyOn(cloudinary.uploader, 'upload_stream')
        .mockImplementation((opts: any, cb: any) => {
          expect(opts.folder).toBe(`outside-vip/event-covers/${ORGANIZER_A}`);
          const fakeWritable: any = {
            on: vi.fn().mockReturnThis(),
            once: vi.fn().mockReturnThis(),
            emit: vi.fn(),
            write: vi.fn(),
            end: vi.fn(() => {
              cb(null, {
                secure_url: `https://res.cloudinary.com/test-cloud/image/upload/v1/${opts.folder}/img.jpg`,
                public_id: `${opts.folder}/img`,
                format: 'jpg',
                width: 800,
                height: 600,
              });
            }),
          };
          return fakeWritable;
        });

      const validJpeg = await sharp({
        create: {
          width: 4,
          height: 4,
          channels: 3,
          background: { r: 255, g: 0, b: 0 },
        },
      })
        .jpeg()
        .toBuffer();
      const uploadReq: any = {
        user: { userId: ORGANIZER_A, role: Role.ORGANIZER, email: 'a@outside.vip' },
        file: { buffer: validJpeg },
      };
      const uploadRes = createMockResponse();
      await handleDirectUpload(uploadReq, uploadRes, next);
      expect(next).not.toHaveBeenCalled();
      expect(uploadStreamSpy).toHaveBeenCalled();
      expect(uploadRes.body?.data?.public_id).toBe(`outside-vip/event-covers/${ORGANIZER_A}/img`);
    });

    it('rejects malformed IDs, traversal paths, legacy unscoped IDs, and similarly prefixed folders on deletion', async () => {
      const maliciousOrInvalidIds = [
        null,
        undefined,
        '',
        '   ',
        'unauthorized-folder/photo',
        `outside-vip/event-covers-evil/${ORGANIZER_A}/photo`,
        `outside-vip/event-covers/${ORGANIZER_A_SIMILAR}/photo`,
        `outside-vip/event-covers/${ORGANIZER_A}-evil/photo`,
        `outside-vip/event-covers/${ORGANIZER_A}/../${ORGANIZER_B}/photo`,
        `outside-vip/event-covers/../${ORGANIZER_B}/photo`,
        `outside-vip/event-covers/${ORGANIZER_A}/a..b`,
        `outside-vip/event-covers/${ORGANIZER_A}/%2e%2e/photo`,
        `outside-vip/event-covers/${ORGANIZER_A}\\photo`,
        `outside-vip/event-covers/${ORGANIZER_A}//photo`,
        `/outside-vip/event-covers/${ORGANIZER_A}/photo`,
        `outside-vip/event-covers/${ORGANIZER_A}/`,
        `outside-vip/event-covers/${ORGANIZER_A}/photo?invalidate=true`,
        'https://res.cloudinary.com/outside-vip/image/upload/v1/outside-vip/event-covers/a.jpg',
        // Legacy unscoped IDs must not be auto-deleted because owner cannot be proven from path
        'outside-vip/event-covers/legacy-sample-cover',
      ];

      for (const candidate of maliciousOrInvalidIds) {
        const result = await deleteCloudinaryAsset(candidate, {
          authorizedOwnerIds: [ORGANIZER_A],
        });
        expect(result).toBe(false);
      }

      // Calling without authorizedOwnerIds also fails closed
      expect(await deleteCloudinaryAsset(`outside-vip/event-covers/${ORGANIZER_A}/flyer`)).toBe(
        false
      );

      expect(destroySpy).not.toHaveBeenCalled();

      // Parser and folder validator assertions
      expect(parseEventCoverPublicId(`outside-vip/event-covers/${ORGANIZER_A}/flyer`)).toEqual({
        kind: 'scoped',
        publicId: `outside-vip/event-covers/${ORGANIZER_A}/flyer`,
        ownerUserId: ORGANIZER_A,
      });
      expect(parseEventCoverPublicId('outside-vip/event-covers/legacy-sample-cover')).toEqual({
        kind: 'legacy',
        publicId: 'outside-vip/event-covers/legacy-sample-cover',
      });
      expect(isCloudinaryAssetOwnedBy(`outside-vip/event-covers/${ORGANIZER_A_SIMILAR}/flyer`, ORGANIZER_A)).toBe(false);
      expect(() => getOrganizerCloudinaryFolder('../escape')).toThrow();
      expect(() => generateSignedUploadParams('outside-vip/event-covers-evil/user1')).toThrow();
    });
  });

  describe('B. Unsafe Catch-Block Cleanup Removed & Unauthorized Requests Blocked', () => {
    it('ATTENDEE submitting another organizer coverImagePublicId in a failing create request never deletes Cloudinary asset', async () => {
      const victimAssetId = `outside-vip/event-covers/${ORGANIZER_A}/victim-flyer`;

      // Fails both validation (invalid base64 coverImageUrl) and ownership check
      const req1: any = {
        user: { userId: ATTENDEE_C, role: Role.ATTENDEE, email: 'attendee@outside.vip' },
        body: {
          title: 'Malicious Failing Create',
          coverImageUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
          coverImagePublicId: victimAssetId,
          startAt: '2027-05-01T18:00:00Z',
          endAt: '2027-05-01T22:00:00Z',
        },
      };
      const next1 = vi.fn();
      await createOrganizerEvent(req1, createMockResponse(), next1);
      expect(next1).toHaveBeenCalledTimes(1);
      expect(destroySpy).not.toHaveBeenCalled();

      // Valid schema fields, but ATTENDEE submits ORGANIZER_A's scoped coverImagePublicId -> 403 Forbidden, no destroy
      const req2: any = {
        user: { userId: ATTENDEE_C, role: Role.ATTENDEE, email: 'attendee@outside.vip' },
        body: {
          title: 'Stolen Scoped Asset',
          coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${victimAssetId}.jpg`,
          coverImagePublicId: victimAssetId,
          venueName: 'Club Test',
          city: 'Nairobi',
          startAt: '2027-05-01T18:00:00Z',
          endAt: '2027-05-01T22:00:00Z',
          ticketTiers: [],
        },
      };
      const next2 = vi.fn();
      await createOrganizerEvent(req2, createMockResponse(), next2);
      expect(next2).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
      expect(destroySpy).not.toHaveBeenCalled();

      // Even if a create fails later during DB transaction for a legitimate owner's own asset, catch does not delete
      const ownAssetId = `outside-vip/event-covers/${ORGANIZER_A}/own-flyer`;
      vi.spyOn(prisma.organizerProfile, 'findUnique').mockResolvedValue({ id: 'prof-a', userId: ORGANIZER_A } as any);
      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma, '$transaction').mockRejectedValue(new Error('Simulated DB error'));

      const req3: any = {
        user: { userId: ORGANIZER_A, role: Role.ORGANIZER, email: 'a@outside.vip' },
        body: {
          title: 'DB Failure Event',
          coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${ownAssetId}.jpg`,
          coverImagePublicId: ownAssetId,
          venueName: 'Club Test',
          city: 'Nairobi',
          startAt: '2027-05-01T18:00:00Z',
          endAt: '2027-05-01T22:00:00Z',
          ticketTiers: [],
        },
      };
      const next3 = vi.fn();
      await createOrganizerEvent(req3, createMockResponse(), next3);
      expect(next3).toHaveBeenCalledWith(expect.any(Error));
      expect(destroySpy).not.toHaveBeenCalled();
    });

    it('unauthorized update cannot trigger deletion of another organizer asset', async () => {
      const victimAssetId = `outside-vip/event-covers/${ORGANIZER_A}/hero-cover`;
      const victimOtherAssetId = `outside-vip/event-covers/${ORGANIZER_A}/other-cover`;

      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue({
        id: 'evt-victim',
        organizerId: ORGANIZER_A,
        status: EventStatus.PUBLISHED,
        coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${victimAssetId}.jpg`,
        coverImagePublicId: victimAssetId,
        startAt: new Date('2027-06-01T18:00:00Z'),
        endAt: new Date('2027-06-01T22:00:00Z'),
        ticketTiers: [],
        galleryImages: [],
        features: [],
      } as any);
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValue({
        id: 'evt-victim',
        organizerId: ORGANIZER_A,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValue(null);

      // Organizer B tries to update Organizer A's event while passing Organizer A's other coverImagePublicId
      const req: any = {
        params: { id: 'evt-victim' },
        user: { userId: ORGANIZER_B, role: Role.ORGANIZER, email: 'b@outside.vip' },
        body: {
          title: 'Hijacked',
          coverImagePublicId: victimOtherAssetId,
        },
      };
      const next = vi.fn();
      await updateOrganizerEvent(req, createMockResponse(), next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
      expect(destroySpy).not.toHaveBeenCalled();

      // Updating a non-existent event with another organizer's asset also never deletes anything
      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue(null);
      const nextMissing = vi.fn();
      await updateOrganizerEvent(
        {
          params: { id: 'evt-does-not-exist' },
          user: { userId: ATTENDEE_C, role: Role.ATTENDEE, email: 'c@outside.vip' },
          body: { coverImagePublicId: victimOtherAssetId },
        } as any,
        createMockResponse(),
        nextMissing
      );
      expect(nextMissing).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
      expect(destroySpy).not.toHaveBeenCalled();
    });

    it('an organizer cannot delete an asset owned by another organizer', async () => {
      const orgAAssetId = `outside-vip/event-covers/${ORGANIZER_A}/exclusive-flyer`;

      // 1. Direct deletion helper rejects Organizer B
      expect(
        await deleteCloudinaryAsset(orgAAssetId, { authorizedOwnerIds: [ORGANIZER_B] })
      ).toBe(false);
      expect(destroySpy).not.toHaveBeenCalled();

      // 2. Organizer B attempting to attach Organizer A's asset during create/update is rejected with 403
      expect(() =>
        validateEventAssetPublicIds({
          actorUserId: ORGANIZER_B,
          publicIds: [orgAAssetId],
        })
      ).toThrow();

      // 3. Even if Organizer B's event row somehow referenced Organizer A's scoped asset in DB,
      // deleting Organizer B's event must NOT destroy Organizer A's asset.
      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue({
        id: 'evt-b',
        organizerId: ORGANIZER_B,
        coverImagePublicId: orgAAssetId,
        tickets: [],
        orders: [],
        galleryImages: [],
        features: [],
      } as any);
      vi.spyOn(prisma.promotionLink, 'count').mockResolvedValue(0);
      vi.spyOn(prisma.promotionClick, 'count').mockResolvedValue(0);
      vi.spyOn(prisma.promotionVisitorDay, 'count').mockResolvedValue(0);
      vi.spyOn(prisma.promotionVisitorAttribution, 'count').mockResolvedValue(0);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        const tx = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: 'evt-b' }]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: {
            findUnique: vi.fn().mockResolvedValue({
              id: 'evt-b',
              organizerId: ORGANIZER_B,
              coverImagePublicId: orgAAssetId,
              tickets: [],
              orders: [],
              galleryImages: [],
              features: [],
            }),
            delete: vi.fn().mockResolvedValue({ id: 'evt-b' }),
          },
        };
        return cb(tx);
      });

      const res = createMockResponse();
      const next = vi.fn();
      await deleteOrganizerEvent(
        {
          params: { id: 'evt-b' },
          user: { userId: ORGANIZER_B, role: Role.ORGANIZER, email: 'b@outside.vip' },
        } as any,
        res,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.body?.success).toBe(true);
      expect(destroySpy).not.toHaveBeenCalled();
    });
  });

  describe('C. Cross-Table Reference Verification (Event, EventGalleryImage, EventFeature)', () => {
    const sharedAssetId = `outside-vip/event-covers/${ORGANIZER_A}/shared-poster`;

    function mockCleanupTx(counts: { event: number; gallery: number; feature: number }) {
      return vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        const tx = {
          $queryRaw: vi.fn().mockResolvedValue([]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: { count: vi.fn().mockResolvedValue(counts.event) },
          eventGalleryImage: { count: vi.fn().mockResolvedValue(counts.gallery) },
          eventFeature: { count: vi.fn().mockResolvedValue(counts.feature) },
        };
        return cb(tx);
      });
    }

    it('cannot delete an asset still referenced by another Event', async () => {
      mockCleanupTx({ event: 1, gallery: 0, feature: 0 });
      const res = await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: [sharedAssetId],
        authorizedOwnerIds: [ORGANIZER_A],
      });
      expect(res.deleted).toEqual([]);
      expect(res.skipped).toEqual([sharedAssetId]);
      expect(destroySpy).not.toHaveBeenCalled();
    });

    it('cannot delete an asset still referenced by an EventGalleryImage', async () => {
      mockCleanupTx({ event: 0, gallery: 1, feature: 0 });
      const res = await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: [sharedAssetId],
        authorizedOwnerIds: [ORGANIZER_A],
      });
      expect(res.deleted).toEqual([]);
      expect(res.skipped).toEqual([sharedAssetId]);
      expect(destroySpy).not.toHaveBeenCalled();
    });

    it('cannot delete an asset still referenced by an EventFeature', async () => {
      mockCleanupTx({ event: 0, gallery: 0, feature: 1 });
      const res = await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: [sharedAssetId],
        authorizedOwnerIds: [ORGANIZER_A],
      });
      expect(res.deleted).toEqual([]);
      expect(res.skipped).toEqual([sharedAssetId]);
      expect(destroySpy).not.toHaveBeenCalled();
    });

    it('fails closed without deleting if Redis asset lock is currently held or reference check fails', async () => {
      mockCleanupTx({ event: 0, gallery: 0, feature: 0 });
      vi.spyOn(getRedisClient(), 'setNxPx').mockResolvedValueOnce(false);
      const lockedRes = await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: [sharedAssetId],
        authorizedOwnerIds: [ORGANIZER_A],
      });
      expect(lockedRes.deleted).toEqual([]);
      expect(destroySpy).not.toHaveBeenCalled();

      // Reference query failure fails closed
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('DB timeout'));
      const errRes = await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: [sharedAssetId],
        authorizedOwnerIds: [ORGANIZER_A],
      });
      expect(errRes.deleted).toEqual([]);
      expect(destroySpy).not.toHaveBeenCalled();
    });
  });

  describe('D. Legitimate Owner Cleanup Works When Zero References Remain', () => {
    it('deletes replaced cover, removed gallery, and removed feature assets on owner update when unreferenced across all tables', async () => {
      const oldCoverId = `outside-vip/event-covers/${ORGANIZER_A}/old-cover`;
      const newCoverId = `outside-vip/event-covers/${ORGANIZER_A}/new-cover`;
      const removedGalleryId = `outside-vip/event-covers/${ORGANIZER_A}/old-gallery`;
      const removedFeatureId = `outside-vip/event-covers/${ORGANIZER_A}/old-feature`;

      const existingEvent = {
        id: 'evt-owner-1',
        organizerId: ORGANIZER_A,
        seriesId: null,
        status: EventStatus.DRAFT,
        title: 'Owner Event',
        description: 'Desc',
        category: EventCategory.MUSIC,
        coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${oldCoverId}.jpg`,
        coverImagePublicId: oldCoverId,
        venueName: 'Venue',
        venueAddress: '123 St',
        city: 'Nairobi',
        country: 'Kenya',
        startAt: new Date('2027-07-01T18:00:00Z'),
        endAt: new Date('2027-07-01T22:00:00Z'),
        timezone: 'Africa/Nairobi',
        ticketTiers: [],
        galleryImages: [{ id: 'g-1', imageUrl: 'https://res.cloudinary.com/...', publicId: removedGalleryId, displayOrder: 0 }],
        features: [{ id: 'f-1', name: 'DJ', type: 'PERFORMER', imageUrl: 'https://res.cloudinary.com/...', imagePublicId: removedFeatureId, displayOrder: 0 }],
      };

      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue(existingEvent as any);

      let txCallIndex = 0;
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        txCallIndex += 1;
        if (txCallIndex === 1) {
          // updateOrganizerEvent write transaction
          const updatedRecord = {
            ...existingEvent,
            coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${newCoverId}.jpg`,
            coverImagePublicId: newCoverId,
            galleryImages: [],
            features: [],
            payoutDetails: null,
          };
          return cb({
            $queryRaw: vi.fn().mockResolvedValue([{ id: 'evt-owner-1', status: EventStatus.DRAFT, startAt: existingEvent.startAt }]),
            $executeRaw: vi.fn().mockResolvedValue(0),
            event: {
              update: vi.fn().mockResolvedValue(updatedRecord),
              findUnique: vi.fn().mockResolvedValue(updatedRecord),
            },
            eventGalleryImage: { deleteMany: vi.fn(), createMany: vi.fn() },
            eventFeature: { deleteMany: vi.fn(), createMany: vi.fn() },
          });
        }
        // Cleanup verification transactions (0 remaining refs across all 3 tables)
        return cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: { count: vi.fn().mockResolvedValue(0) },
          eventGalleryImage: { count: vi.fn().mockResolvedValue(0) },
          eventFeature: { count: vi.fn().mockResolvedValue(0) },
        });
      });

      const req: any = {
        params: { id: 'evt-owner-1' },
        user: { userId: ORGANIZER_A, role: Role.ORGANIZER, email: 'a@outside.vip' },
        body: {
          coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${newCoverId}.jpg`,
          coverImagePublicId: newCoverId,
          galleryImages: [],
          features: [],
        },
      };
      const res = createMockResponse();
      const next = vi.fn();

      await updateOrganizerEvent(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.body?.success).toBe(true);

      expect(destroySpy).toHaveBeenCalledTimes(3);
      expect(destroySpy).toHaveBeenCalledWith(
        oldCoverId,
        expect.objectContaining({ invalidate: true, timeout: expect.any(Number) })
      );
      expect(destroySpy).toHaveBeenCalledWith(
        removedGalleryId,
        expect.objectContaining({ invalidate: true, timeout: expect.any(Number) })
      );
      expect(destroySpy).toHaveBeenCalledWith(
        removedFeatureId,
        expect.objectContaining({ invalidate: true, timeout: expect.any(Number) })
      );
    });

    it('deletes unreferenced owner assets when deleteOrganizerEvent commits cleanly', async () => {
      const ownCoverId = `outside-vip/event-covers/${ORGANIZER_A}/delete-me-cover`;
      const ownGalleryId = `outside-vip/event-covers/${ORGANIZER_A}/delete-me-gallery`;

      const eventRecord = {
        id: 'evt-del-1',
        organizerId: ORGANIZER_A,
        coverImagePublicId: ownCoverId,
        tickets: [],
        orders: [],
        galleryImages: [{ publicId: ownGalleryId }],
        features: [],
      };

      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue(eventRecord as any);
      vi.spyOn(prisma.promotionLink, 'count').mockResolvedValue(0);
      vi.spyOn(prisma.promotionClick, 'count').mockResolvedValue(0);
      vi.spyOn(prisma.promotionVisitorDay, 'count').mockResolvedValue(0);
      vi.spyOn(prisma.promotionVisitorAttribution, 'count').mockResolvedValue(0);

      let txCallIndex = 0;
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        txCallIndex += 1;
        if (txCallIndex === 1) {
          return cb({
            $queryRaw: vi.fn().mockResolvedValue([{ id: 'evt-del-1' }]),
            $executeRaw: vi.fn().mockResolvedValue(0),
            event: {
              findUnique: vi.fn().mockResolvedValue(eventRecord),
              delete: vi.fn().mockResolvedValue({ id: 'evt-del-1' }),
            },
          });
        }
        return cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: { count: vi.fn().mockResolvedValue(0) },
          eventGalleryImage: { count: vi.fn().mockResolvedValue(0) },
          eventFeature: { count: vi.fn().mockResolvedValue(0) },
        });
      });

      const res = createMockResponse();
      const next = vi.fn();
      await deleteOrganizerEvent(
        {
          params: { id: 'evt-del-1' },
          user: { userId: ORGANIZER_A, role: Role.ORGANIZER, email: 'a@outside.vip' },
        } as any,
        res,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.body?.success).toBe(true);
      expect(destroySpy).toHaveBeenCalledTimes(2);
      expect(destroySpy).toHaveBeenCalledWith(
        ownCoverId,
        expect.objectContaining({ invalidate: true, timeout: expect.any(Number) })
      );
      expect(destroySpy).toHaveBeenCalledWith(
        ownGalleryId,
        expect.objectContaining({ invalidate: true, timeout: expect.any(Number) })
      );
    });

    it('preserves Event Admin ability to edit other event fields without re-rejecting existing owner assets', async () => {
      const ownerCoverId = `outside-vip/event-covers/${ORGANIZER_A}/owner-cover`;
      const TEAM_ADMIN = '44444444-4444-4444-8444-44444444444d';

      const existingEvent = {
        id: 'evt-team-1',
        organizerId: ORGANIZER_A,
        seriesId: null,
        status: EventStatus.DRAFT,
        title: 'Shared Team Event',
        description: 'Desc',
        category: EventCategory.MUSIC,
        coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${ownerCoverId}.jpg`,
        coverImagePublicId: ownerCoverId,
        venueName: 'Venue',
        venueAddress: '123 St',
        city: 'Nairobi',
        country: 'Kenya',
        startAt: new Date('2027-07-01T18:00:00Z'),
        endAt: new Date('2027-07-01T22:00:00Z'),
        timezone: 'Africa/Nairobi',
        ticketTiers: [],
        galleryImages: [],
        features: [],
      };

      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue(existingEvent as any);
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValue(existingEvent as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValue({
        id: 'tm-1',
        eventId: 'evt-team-1',
        userId: TEAM_ADMIN,
        role: EventTeamRole.ADMIN,
        status: 'ACTIVE',
        permissions: { canEditDetails: true },
      } as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: 'evt-team-1', status: EventStatus.DRAFT, startAt: existingEvent.startAt }]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: {
            update: vi.fn().mockResolvedValue({ ...existingEvent, title: 'Updated By Admin' }),
            findUnique: vi.fn().mockResolvedValue({ ...existingEvent, title: 'Updated By Admin', payoutDetails: null }),
          },
        })
      );

      const res = createMockResponse();
      const next = vi.fn();
      await updateOrganizerEvent(
        {
          params: { id: 'evt-team-1' },
          user: { userId: TEAM_ADMIN, role: Role.ORGANIZER, email: 'admin@outside.vip' },
          body: {
            title: 'Updated By Admin',
            coverImageUrl: existingEvent.coverImageUrl,
            coverImagePublicId: ownerCoverId,
          },
        } as any,
        res,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.body?.success).toBe(true);
      expect(destroySpy).not.toHaveBeenCalled();
    });
  });

  describe('E. Public API Serialization Removes Cloudinary publicId Fields', () => {
    const sampleEventRow = {
      id: 'evt-pub-1',
      slug: 'public-sunset-session',
      organizerId: ORGANIZER_A,
      title: 'Public Sunset Session',
      tagline: 'Sunset vibes',
      description: 'Live DJ set.',
      category: EventCategory.MUSIC,
      status: EventStatus.PUBLISHED,
      coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/outside-vip/event-covers/${ORGANIZER_A}/cover.jpg`,
      coverImagePublicId: `outside-vip/event-covers/${ORGANIZER_A}/cover`,
      thumbnailUrl: `https://res.cloudinary.com/test-cloud/image/upload/c_fill/v1/outside-vip/event-covers/${ORGANIZER_A}/cover.jpg`,
      venueName: 'Sky Deck',
      venueAddress: '100 High St',
      city: 'Nairobi',
      country: 'Kenya',
      latitude: -1.28,
      longitude: 36.82,
      startAt: new Date('2027-08-01T18:00:00Z'),
      endAt: new Date('2027-08-01T23:00:00Z'),
      timezone: 'Africa/Nairobi',
      isFeatured: true,
      showOnExplore: true,
      hideGuestCount: true,
      isPasswordProtected: false,
      passwordHash: null,
      isManuallySoldOut: false,
      manuallySoldOutAt: null,
      manuallySoldOutByUserId: null,
      organizer: {
        id: ORGANIZER_A,
        name: 'Org A',
        avatarUrl: null,
        organizer: {
          displayName: 'Org A',
          slug: 'org-a',
          bio: null,
          websiteUrl: null,
          instagramHandle: null,
          twitterHandle: null,
          logoUrl: null,
        },
      },
      ticketTiers: [
        {
          id: 'tier-1',
          name: 'GA',
          description: null,
          priceInCents: 1000,
          currency: 'USD',
          totalCapacity: 50,
          reservedQuantity: 0,
          soldQuantity: 5,
          minPerOrder: 1,
          maxPerOrder: 4,
          salesStartAt: null,
          salesEndAt: null,
          validityStartAt: null,
          validityEndAt: null,
          status: TicketTierStatus.ACTIVE,
          isHidden: false,
          salesDisabled: false,
          waitlistEnabled: false,
        },
      ],
      galleryImages: [
        {
          id: 'gal-1',
          imageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/outside-vip/event-covers/${ORGANIZER_A}/gal1.jpg`,
          displayOrder: 0,
        },
      ],
      features: [
        {
          id: 'feat-1',
          name: 'Guest DJ',
          type: 'PERFORMER',
          imageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/outside-vip/event-covers/${ORGANIZER_A}/feat1.jpg`,
          description: null,
          displayOrder: 0,
        },
      ],
      series: null,
    };

    it('strips coverImagePublicId, galleryImages.publicId, and features.imagePublicId from public list, featured, and detail responses while preserving image URLs', async () => {
      vi.spyOn(prisma.event, 'findMany').mockResolvedValue([sampleEventRow] as any);
      vi.spyOn(prisma.event, 'count').mockResolvedValue(1);

      const listNext = vi.fn();
      const listRes = createMockResponse();
      await listEvents({ query: { page: '1', limit: '12' }, headers: {} } as any, listRes, listNext);
      expect(listNext).not.toHaveBeenCalled();
      expect(listRes.body?.success).toBe(true);
      const listItem = listRes.body.data.events[0];
      expect(listItem.coverImageUrl).toBe(sampleEventRow.coverImageUrl);
      expect(listItem).not.toHaveProperty('coverImagePublicId');

      const featuredRes = createMockResponse();
      await getFeaturedEvents({} as any, featuredRes, vi.fn());
      expect(featuredRes.body?.success).toBe(true);
      const featuredItem = featuredRes.body.data.events[0];
      expect(featuredItem.coverImageUrl).toBe(sampleEventRow.coverImageUrl);
      expect(featuredItem).not.toHaveProperty('coverImagePublicId');

      const findUniqueSpy = vi
        .spyOn(prisma.event, 'findUnique')
        .mockResolvedValue(sampleEventRow as any);
      const detailRes = createMockResponse();
      await getEventBySlug({ params: { slug: sampleEventRow.slug }, headers: {} } as any, detailRes, vi.fn());
      expect(detailRes.body?.success).toBe(true);
      const detailItem = detailRes.body.data.event;
      expect(detailItem.coverImageUrl).toBe(sampleEventRow.coverImageUrl);
      expect(detailItem).not.toHaveProperty('coverImagePublicId');
      expect(detailItem.galleryImages[0].imageUrl).toBe(sampleEventRow.galleryImages[0].imageUrl);
      expect(detailItem.galleryImages[0]).not.toHaveProperty('publicId');
      expect(detailItem.features[0].imageUrl).toBe(sampleEventRow.features[0].imageUrl);
      expect(detailItem.features[0]).not.toHaveProperty('imagePublicId');

      // Also verify the Prisma select projections in getEventBySlug omit publicId and imagePublicId
      const findArgs = findUniqueSpy.mock.calls[0]?.[0] as any;
      expect(findArgs?.include?.galleryImages?.select?.publicId).toBeUndefined();
      expect(findArgs?.include?.features?.select?.imagePublicId).toBeUndefined();
    });

    it('preserves coverImagePublicId, galleryImages.publicId, and features.imagePublicId on authenticated organizer detail responses', async () => {
      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue({
        ...sampleEventRow,
        galleryImages: [
          {
            ...sampleEventRow.galleryImages[0],
            publicId: `outside-vip/event-covers/${ORGANIZER_A}/gal1`,
          },
        ],
        features: [
          {
            ...sampleEventRow.features[0],
            imagePublicId: `outside-vip/event-covers/${ORGANIZER_A}/feat1`,
          },
        ],
        payoutDetails: null,
        payoutDetailsId: null,
        organizer: {
          ...sampleEventRow.organizer,
          email: 'a@outside.vip',
          payoutDetails: null,
        },
      } as any);
      vi.spyOn(prisma.ticketWaitlistEntry, 'groupBy').mockResolvedValue([] as any);

      const orgRes = createMockResponse();
      const next = vi.fn();
      await getOrganizerEventById(
        {
          params: { id: sampleEventRow.id },
          user: { userId: ORGANIZER_A, role: Role.ORGANIZER, email: 'a@outside.vip' },
        } as any,
        orgRes,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(orgRes.body?.success).toBe(true);
      expect(orgRes.body.data.event.coverImagePublicId).toBe(
        `outside-vip/event-covers/${ORGANIZER_A}/cover`
      );
      expect(orgRes.body.data.event.galleryImages[0].publicId).toBe(
        `outside-vip/event-covers/${ORGANIZER_A}/gal1`
      );
      expect(orgRes.body.data.event.features[0].imagePublicId).toBe(
        `outside-vip/event-covers/${ORGANIZER_A}/feat1`
      );
    });
  });

  describe('F. Concurrency Hardening, Production Fail-Closed & Exact Redis Lock Tokens', () => {
    it('1. fails closed (503 ServiceUnavailableError) in production when Redis is unavailable or lock acquisition fails/times out', async () => {
      const origNodeEnv = process.env.NODE_ENV;
      const assetId = `outside-vip/event-covers/${ORGANIZER_A}/prod-asset`;
      const attachFn = vi.fn().mockResolvedValue('SHOULD_NOT_RUN');

      try {
        process.env.NODE_ENV = 'production';

        // Case A: getRedisClient throws
        vi.spyOn(redisModule, 'getRedisClient').mockImplementationOnce(() => {
          throw new Error('REDIS_URL missing');
        });
        await expect(withCloudinaryAssetAttachLocks([assetId], attachFn)).rejects.toMatchObject({
          statusCode: 503,
          code: 'REDIS_UNAVAILABLE',
        });
        expect(attachFn).not.toHaveBeenCalled();

        // Case B: setNxPx throws
        const throwingRedis = {
          setNxPx: vi.fn().mockRejectedValue(new Error('Redis ECONNRESET')),
          delLockIfMatches: vi.fn().mockResolvedValue(true),
        };
        vi.spyOn(redisModule, 'getRedisClient').mockReturnValueOnce(throwingRedis as any);
        await expect(withCloudinaryAssetAttachLocks([assetId], attachFn)).rejects.toMatchObject({
          statusCode: 503,
          code: 'CLOUDINARY_ASSET_LOCK_FAILED',
        });
        expect(attachFn).not.toHaveBeenCalled();

        // Case C: lock contention / timeout across retries
        const contendedRedis = {
          setNxPx: vi.fn().mockResolvedValue(false),
          delLockIfMatches: vi.fn().mockResolvedValue(true),
        };
        vi.spyOn(redisModule, 'getRedisClient').mockReturnValueOnce(contendedRedis as any);
        await expect(withCloudinaryAssetAttachLocks([assetId], attachFn)).rejects.toMatchObject({
          statusCode: 503,
          code: 'CLOUDINARY_ASSET_LOCK_TIMEOUT',
        });
        expect(contendedRedis.setNxPx).toHaveBeenCalledTimes(5);
        expect(attachFn).not.toHaveBeenCalled();

        // Non-production fallback on Redis exception preserves local dev/test resilience
        process.env.NODE_ENV = 'test';
        vi.spyOn(redisModule, 'getRedisClient').mockImplementationOnce(() => {
          throw new Error('No Redis in dev');
        });
        const nonProdFn = vi.fn().mockResolvedValue('NON_PROD_OK');
        await expect(withCloudinaryAssetAttachLocks([assetId], nonProdFn)).resolves.toBe('NON_PROD_OK');
        expect(nonProdFn).toHaveBeenCalledTimes(1);
      } finally {
        process.env.NODE_ENV = origNodeEnv;
      }
    });

    it('2 & 3. holds both PostgreSQL advisory transaction lock and Redis lock across zero-reference check AND Cloudinary destroy, blocking concurrent attachment', async () => {
      const assetId = `outside-vip/event-covers/${ORGANIZER_A}/race-protected-asset`;
      const redis = getRedisClient();

      let resolveDestroy!: (val: any) => void;
      const destroyGate = new Promise((resolve) => {
        resolveDestroy = resolve;
      });
      destroySpy.mockImplementationOnce(() => destroyGate as any);

      let txCommitted = false;
      let delLockCalledBeforeDestroyResolved = false;
      const delLockSpy = vi.spyOn(redis, 'delLockIfMatches');

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any, opts: any) => {
        // Ensures transaction configures bounded timeout covering Cloudinary destroy
        expect(opts?.timeout).toBeGreaterThanOrEqual(8_000);
        const result = await cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: { count: vi.fn().mockResolvedValue(0) },
          eventGalleryImage: { count: vi.fn().mockResolvedValue(0) },
          eventFeature: { count: vi.fn().mockResolvedValue(0) },
        });
        txCommitted = true;
        return result;
      });

      const cleanupPromise = cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: [assetId],
        authorizedOwnerIds: [ORGANIZER_A],
      });

      // Wait until cleanup is paused inside cloudinary.uploader.destroy
      await vi.waitFor(() => {
        expect(destroySpy).toHaveBeenCalledTimes(1);
      });

      // While destroy is in-flight: DB tx MUST still be open (holding pg_advisory_xact_lock) and Redis lock NOT yet released
      expect(txCommitted).toBe(false);
      delLockCalledBeforeDestroyResolved = delLockSpy.mock.calls.length > 0;
      expect(delLockCalledBeforeDestroyResolved).toBe(false);

      // Concurrent attachment arriving between zero-ref check and destroy MUST abort without running DB attach
      const origNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      const redisClientSpy = vi.spyOn(redisModule, 'getRedisClient').mockReturnValue(redis);
      const concurrentAttachFn = vi.fn().mockResolvedValue('BAD_ATTACH');
      try {
        await expect(
          withCloudinaryAssetAttachLocks([assetId], concurrentAttachFn)
        ).rejects.toMatchObject({
          statusCode: 503,
          code: 'CLOUDINARY_ASSET_LOCK_TIMEOUT',
        });
        expect(concurrentAttachFn).not.toHaveBeenCalled();
      } finally {
        redisClientSpy.mockRestore();
        process.env.NODE_ENV = origNodeEnv;
      }

      // Now finish Cloudinary destruction
      resolveDestroy({ result: 'ok' });
      const cleanupResult = await cleanupPromise;

      expect(txCommitted).toBe(true);
      expect(delLockSpy).toHaveBeenCalledTimes(1);
      expect(cleanupResult).toEqual({ deleted: [assetId], skipped: [] });
    });

    it('4. bounds Cloudinary destroy timeout and releases Redis and DB locks safely on timeout or error', async () => {
      const assetId = `outside-vip/event-covers/${ORGANIZER_A}/timeout-asset`;
      const redis = getRedisClient();
      const setNxSpy = vi.spyOn(redis, 'setNxPx');
      const delLockSpy = vi.spyOn(redis, 'delLockIfMatches');

      // Case A: Cloudinary destroy hangs beyond timeoutMs -> times out quickly and returns skipped
      destroySpy.mockImplementationOnce(() => new Promise(() => {}) as any);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: { count: vi.fn().mockResolvedValue(0) },
          eventGalleryImage: { count: vi.fn().mockResolvedValue(0) },
          eventFeature: { count: vi.fn().mockResolvedValue(0) },
        })
      );

      const timeoutRes = await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: [assetId],
        authorizedOwnerIds: [ORGANIZER_A],
        destroyTimeoutMs: 25,
      });
      expect(timeoutRes).toEqual({ deleted: [], skipped: [assetId] });
      expect(delLockSpy).toHaveBeenCalledTimes(1);
      const lockKey = setNxSpy.mock.calls[0][0];
      expect(await redis.get(lockKey)).toBeNull();

      // Case B: Cloudinary destroy rejects -> catches safely and releases lock
      destroySpy.mockRejectedValueOnce(new Error('Cloudinary 502 Bad Gateway'));
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: { count: vi.fn().mockResolvedValue(0) },
          eventGalleryImage: { count: vi.fn().mockResolvedValue(0) },
          eventFeature: { count: vi.fn().mockResolvedValue(0) },
        })
      );

      const errRes = await cleanupOrphanedCloudinaryAssets({
        candidatePublicIds: [assetId],
        authorizedOwnerIds: [ORGANIZER_A],
        destroyTimeoutMs: 50,
      });
      expect(errRes).toEqual({ deleted: [], skipped: [assetId] });
      expect(delLockSpy).toHaveBeenCalledTimes(2);
      expect(await redis.get(lockKey)).toBeNull();
    });

    it('5. series update with applyToFuture acquires ALL asset advisory locks ONCE in sorted global order before mutations', async () => {
      const oldCoverId = `outside-vip/event-covers/${ORGANIZER_A}/m-old-cover`;
      const newCoverId = `outside-vip/event-covers/${ORGANIZER_A}/z-new-cover`;
      const occOldCoverId = `outside-vip/event-covers/${ORGANIZER_A}/a-occ-cover`;
      const occOldGalId = `outside-vip/event-covers/${ORGANIZER_A}/b-occ-gallery`;

      const primaryEvent = {
        id: 'evt-series-1',
        organizerId: ORGANIZER_A,
        seriesId: 'series-1',
        status: EventStatus.DRAFT,
        title: 'Series Event',
        description: 'Desc',
        category: EventCategory.MUSIC,
        coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${oldCoverId}.jpg`,
        coverImagePublicId: oldCoverId,
        venueName: 'Venue',
        venueAddress: '123 St',
        city: 'Nairobi',
        country: 'Kenya',
        startAt: new Date('2027-07-01T18:00:00Z'),
        endAt: new Date('2027-07-01T22:00:00Z'),
        timezone: 'Africa/Nairobi',
        ticketTiers: [],
        galleryImages: [],
        features: [],
      };

      const futureOcc = {
        ...primaryEvent,
        id: 'evt-series-2',
        coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${occOldCoverId}.jpg`,
        coverImagePublicId: occOldCoverId,
        startAt: new Date('2027-07-08T18:00:00Z'),
        endAt: new Date('2027-07-08T22:00:00Z'),
        galleryImages: [{ id: 'og-1', publicId: occOldGalId }],
        features: [],
      };

      vi.spyOn(prisma.event, 'findUnique').mockResolvedValue(primaryEvent as any);

      const lockCallLog: string[] = [];
      let firstMutationSeen = false;
      let lockAfterMutation = false;

      let txCallIndex = 0;
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        txCallIndex += 1;
        if (txCallIndex === 1) {
          return cb({
            $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
              const sql = strings.join(' ');
              if (sql.includes('pg_advisory_xact_lock')) {
                throw new Error('pg_advisory_xact_lock must use $executeRaw, not $queryRaw (P2010 void deserialization)');
              }
              if (sql.includes('FROM "EventSeries"')) {
                lockCallLog.push('ROW:EventSeries');
                return [{ id: 'series-1' }];
              }
              if (sql.includes('FROM "Event"')) {
                lockCallLog.push('ROW:Event');
                return [
                  { id: 'evt-series-1', status: EventStatus.DRAFT, startAt: primaryEvent.startAt },
                  { id: 'evt-series-2', status: EventStatus.DRAFT, startAt: futureOcc.startAt },
                ];
              }
              return [];
            }),
            $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
              const sql = strings.join(' ');
              if (sql.includes('pg_advisory_xact_lock')) {
                if (firstMutationSeen) {
                  lockAfterMutation = true;
                }
                lockCallLog.push(`ADV:${values[0]}`);
                return 0;
              }
              return 0;
            }),
            eventSeries: {
              update: vi.fn(async () => {
                firstMutationSeen = true;
                return {};
              }),
            },
            event: {
              findMany: vi.fn().mockResolvedValue([futureOcc]),
              update: vi.fn(async () => {
                firstMutationSeen = true;
                return { ...primaryEvent, coverImagePublicId: newCoverId };
              }),
              findUnique: vi.fn().mockResolvedValue({
                ...primaryEvent,
                coverImagePublicId: newCoverId,
                payoutDetails: null,
                series: { events: [] },
              }),
            },
            eventGalleryImage: {
              deleteMany: vi.fn(async () => {
                firstMutationSeen = true;
                return { count: 1 };
              }),
              createMany: vi.fn(async () => {
                firstMutationSeen = true;
                return { count: 0 };
              }),
            },
            eventFeature: {
              deleteMany: vi.fn(),
              createMany: vi.fn(),
            },
          });
        }

        // Cleanup txs for removed assets
        return cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          event: { count: vi.fn().mockResolvedValue(0) },
          eventGalleryImage: { count: vi.fn().mockResolvedValue(0) },
          eventFeature: { count: vi.fn().mockResolvedValue(0) },
        });
      });

      const req: any = {
        params: { id: 'evt-series-1' },
        user: { userId: ORGANIZER_A, role: Role.ORGANIZER, email: 'a@outside.vip' },
        body: {
          title: 'Updated Series Title',
          applyToFuture: true,
          coverImageUrl: `https://res.cloudinary.com/test-cloud/image/upload/v1/${newCoverId}.jpg`,
          coverImagePublicId: newCoverId,
          galleryImages: [],
        },
      };
      const res = createMockResponse();
      const next = vi.fn();

      await updateOrganizerEvent(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.body?.success).toBe(true);
      expect(lockAfterMutation).toBe(false);

      // Verify exact global sorted order in a single contiguous batch after EventSeries -> Event row locks
      expect(lockCallLog).toEqual([
        'ROW:EventSeries',
        'ROW:Event',
        `ADV:${occOldCoverId}`,
        `ADV:${occOldGalId}`,
        `ADV:${oldCoverId}`,
        `ADV:${newCoverId}`,
      ]);

      // Removed assets from both primary and future occurrence are cleaned up
      expect(destroySpy).toHaveBeenCalledTimes(3);
      expect(destroySpy).toHaveBeenCalledWith(occOldCoverId, expect.any(Object));
      expect(destroySpy).toHaveBeenCalledWith(occOldGalId, expect.any(Object));
      expect(destroySpy).toHaveBeenCalledWith(oldCoverId, expect.any(Object));
    });

    it('6. rejects non-exact, prefix, suffix, substring, and wrong-field tokens on Redis lock release and extension', async () => {
      const redis = getRedisClient();
      const rawKey = `test:exact-lock:${Date.now()}`;
      const validToken = 'token-alpha-12345';

      await redis.setNxPx(rawKey, validToken, 10_000);

      for (const badToken of ['', 'token', 'token-alpha', '12345', 'alpha', 'token-alpha-123456']) {
        expect(await redis.extendLockIfMatches(rawKey, badToken, 20_000)).toBe(false);
        expect(await redis.delLockIfMatches(rawKey, badToken)).toBe(false);
        expect(await redis.get(rawKey)).toBe(validToken);
      }

      expect(await redis.extendLockIfMatches(rawKey, validToken, 20_000)).toBe(true);
      expect(await redis.delLockIfMatches(rawKey, validToken)).toBe(true);
      expect(await redis.get(rawKey)).toBeNull();

      // Also verify JSON lockId records enforce exact lockId equality and reject other JSON field values
      const jsonKey = `test:json-lock:${Date.now()}`;
      const jsonToken = 'lock-uuid-999';
      await redis.setNxPx(jsonKey, JSON.stringify({ lockId: jsonToken, status: 'PENDING' }), 10_000);

      for (const badToken of ['', 'PENDING', 'lockId', 'lock-uuid', '999']) {
        expect(await redis.extendLockIfMatches(jsonKey, badToken, 20_000)).toBe(false);
        expect(await redis.delLockIfMatches(jsonKey, badToken)).toBe(false);
        expect(await redis.get(jsonKey)).not.toBeNull();
      }

      expect(await redis.extendLockIfMatches(jsonKey, jsonToken, 20_000)).toBe(true);
      expect(await redis.delLockIfMatches(jsonKey, jsonToken)).toBe(true);
      expect(await redis.get(jsonKey)).toBeNull();

      // Verify Lua scripts themselves use exact '==' checks and never substring 'string.find'
      expect(redisModule.DEL_LOCK_IF_MATCHES_LUA).toContain('current == ARGV[1]');
      expect(redisModule.DEL_LOCK_IF_MATCHES_LUA).toContain('decoded.lockId == ARGV[1]');
      expect(redisModule.DEL_LOCK_IF_MATCHES_LUA).not.toContain('string.find');

      expect(redisModule.EXTEND_LOCK_IF_MATCHES_LUA).toContain('current == ARGV[1]');
      expect(redisModule.EXTEND_LOCK_IF_MATCHES_LUA).toContain('decoded.lockId == ARGV[1]');
      expect(redisModule.EXTEND_LOCK_IF_MATCHES_LUA).not.toContain('string.find');
    });
  });
});
