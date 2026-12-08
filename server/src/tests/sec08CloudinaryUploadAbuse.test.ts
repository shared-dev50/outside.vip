import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import multer from 'multer';
import sharp from 'sharp';
import { AccountStatus, EventStaffStatus, EventTeamRole, Role, TeamMemberStatus } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { env } from '../config/env.js';
import { getRedisClient } from '../lib/redis.js';
import * as redisModule from '../lib/redis.js';
import {
  cloudinary,
  generateSignedUploadParams,
  uploadImageBuffer,
  validateRasterImageForUpload,
  MAX_FILE_SIZE_BYTES,
} from '../lib/cloudinary.js';
import { organizerRouter } from '../modules/organizer/organizer.routes.js';
import {
  requireUploadAuthorization,
  enforceUploadSignRateLimit,
  enforceDirectUploadRateLimit,
  getUploadSignature,
  handleDirectUpload,
  UPLOAD_SIGN_BURST_MAX,
  UPLOAD_DIRECT_BURST_MAX,
} from '../modules/organizer/organizer.controller.js';
import { uploadCoverMiddleware } from '../middleware/upload.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { requireAuth } from '../middleware/auth.js';

function createMockResponse() {
  const headers: Record<string, string> = {};
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    headers,
    set(key: string, val: string) {
      headers[key] = val;
      return this;
    },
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

describe('SEC-08: Cloudinary Upload Authorization, Resource/Type Restrictions & Rate Limiting', () => {
  const ORIG_CLOUD_NAME = env.CLOUDINARY_CLOUD_NAME;
  const ORIG_API_KEY = env.CLOUDINARY_API_KEY;
  const ORIG_API_SECRET = env.CLOUDINARY_API_SECRET;
  const ORIG_ENV_UPLOAD_PRESET = process.env.CLOUDINARY_UPLOAD_PRESET;
  const ORIG_NODE_ENV = process.env.NODE_ENV;

  const ORGANIZER_1 = '11111111-1111-4111-8111-11111111111a';
  const ORGANIZER_2 = '22222222-2222-4222-8222-22222222222b';
  const ATTENDEE_1 = '33333333-3333-4333-8333-33333333333c';
  const EVENT_ADMIN_1 = '44444444-4444-4444-8444-44444444444d';

  beforeEach(async () => {
    vi.restoreAllMocks();
    (env as any).CLOUDINARY_CLOUD_NAME = 'test-cloud';
    (env as any).CLOUDINARY_API_KEY = 'test-key';
    (env as any).CLOUDINARY_API_SECRET = 'test-secret';
    delete process.env.CLOUDINARY_UPLOAD_PRESET;
    process.env.NODE_ENV = 'test';
    await getRedisClient().flushAllForTests();
  });

  afterEach(() => {
    (env as any).CLOUDINARY_CLOUD_NAME = ORIG_CLOUD_NAME;
    (env as any).CLOUDINARY_API_KEY = ORIG_API_KEY;
    (env as any).CLOUDINARY_API_SECRET = ORIG_API_SECRET;
    if (ORIG_ENV_UPLOAD_PRESET === undefined) {
      delete process.env.CLOUDINARY_UPLOAD_PRESET;
    } else {
      process.env.CLOUDINARY_UPLOAD_PRESET = ORIG_ENV_UPLOAD_PRESET;
    }
    process.env.NODE_ENV = ORIG_NODE_ENV;
    vi.restoreAllMocks();
  });

  describe('1-3. Route Middleware Chain & Upload Role Authorization', () => {
    it('wires requireAuth, requireVerifiedEmail, requireUploadAuthorization, and upload rate limiters before Multer on upload routes', () => {
      const signLayer = (organizerRouter as any).stack.find(
        (l: any) => l.route?.path === '/upload/sign' && l.route?.methods?.post
      );
      expect(signLayer).toBeDefined();
      expect(signLayer.route.stack.map((s: any) => s.name)).toEqual([
        'requireUploadAuthorization',
        expect.any(String), // enforceUploadSignRateLimit
        'getUploadSignature',
      ]);

      const directLayer = (organizerRouter as any).stack.find(
        (l: any) => l.route?.path === '/upload' && l.route?.methods?.post
      );
      expect(directLayer).toBeDefined();
      expect(directLayer.route.stack.map((s: any) => s.name)).toEqual([
        'requireUploadAuthorization',
        expect.any(String), // enforceDirectUploadRateLimit
        'multerMiddleware',
        'handleDirectUpload',
      ]);

      // Router-level auth guards precede /upload* routes
      const topUseNames = (organizerRouter as any).stack
        .filter((l: any) => !l.route && typeof l.handle === 'function')
        .map((l: any) => l.handle.name);
      expect(topUseNames).toContain('requireAuth');
      expect(topUseNames).toContain('requireVerifiedEmail');
    });

    it('1. unauthenticated requests fail auth and cannot obtain upload signatures or initiate direct uploads', async () => {
      expect(() =>
        requireAuth({ headers: {}, cookies: {} } as any, createMockResponse(), vi.fn())
      ).toThrowError(expect.objectContaining({ statusCode: 401 }));

      const uploadAuthNext = vi.fn();
      await requireUploadAuthorization({} as any, createMockResponse(), uploadAuthNext);
      expect(uploadAuthNext).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));

      const signLimitNext = vi.fn();
      await enforceUploadSignRateLimit({} as any, createMockResponse(), signLimitNext);
      expect(signLimitNext).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));

      const directLimitNext = vi.fn();
      await enforceDirectUploadRateLimit({} as any, createMockResponse(), directLimitNext);
      expect(directLimitNext).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
    });

    it('2. allows active verified ATTENDEEs (including existing HOST/STAFF/ticket-only collaborators) for new draft uploads while rejecting unauthorized eventId, unverified users, and suspended users with 403', async () => {
      // Eligible verified self-service ATTENDEE creating a new draft (no existing eventId)
      const nextSelfServeAttendee = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ATTENDEE_1,
            role: Role.ATTENDEE,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
          body: {},
        } as any,
        createMockResponse(),
        nextSelfServeAttendee
      );
      expect(nextSelfServeAttendee).toHaveBeenCalledWith();

      // Verified ATTENDEE who is HOST, active STAFF, or ticket-only Event Admin on another event
      // is still allowed to upload a cover image for their own new draft (no eventId supplied)
      vi.spyOn(prisma.eventTeamMember, 'findMany').mockResolvedValue([
        { role: EventTeamRole.HOST, permissions: null },
        { role: EventTeamRole.ADMIN, permissions: { canEditDetails: false, canManageTickets: true } },
      ] as any);
      vi.spyOn(prisma.eventStaff, 'findFirst').mockResolvedValue({
        id: 'staff-other-event',
        status: EventStaffStatus.ACTIVE,
      } as any);
      const nextCollaboratorNewDraft = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ATTENDEE_1,
            role: Role.ATTENDEE,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
          body: {},
        } as any,
        createMockResponse(),
        nextCollaboratorNewDraft
      );
      expect(nextCollaboratorNewDraft).toHaveBeenCalledWith();

      // ATTENDEE targeting an existing event they do not own or administer -> 403 before upload/signing
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValueOnce({
        id: 'evt-other-owner',
        slug: 'evt-other-owner',
        organizerId: ORGANIZER_2,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValueOnce(null);
      const nextWrongEvent = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ATTENDEE_1,
            role: Role.ATTENDEE,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
          body: { eventId: 'evt-other-owner' },
        } as any,
        createMockResponse(),
        nextWrongEvent
      );
      expect(nextWrongEvent).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

      // Event HOST targeting that existing event -> 403
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValueOnce({
        id: 'evt-host-target',
        slug: 'evt-host-target',
        organizerId: ORGANIZER_2,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValueOnce({
        id: 'tm-host',
        role: EventTeamRole.HOST,
        status: TeamMemberStatus.ACTIVE,
        permissions: null,
      } as any);
      const nextHostExistingEvent = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ATTENDEE_1,
            role: Role.ATTENDEE,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
          body: { eventId: 'evt-host-target' },
        } as any,
        createMockResponse(),
        nextHostExistingEvent
      );
      expect(nextHostExistingEvent).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

      // Active Event STAFF targeting that existing event (not owner/EventTeamMember) -> 403
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValueOnce({
        id: 'evt-staff-target',
        slug: 'evt-staff-target',
        organizerId: ORGANIZER_2,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValueOnce(null);
      const nextStaffExistingEvent = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ATTENDEE_1,
            role: Role.ATTENDEE,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
          query: { eventId: 'evt-staff-target' },
        } as any,
        createMockResponse(),
        nextStaffExistingEvent
      );
      expect(nextStaffExistingEvent).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

      // Ticket-only Event Admin (canEditDetails: false) targeting that existing event -> 403
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValueOnce({
        id: 'evt-ticket-admin-target',
        slug: 'evt-ticket-admin-target',
        organizerId: ORGANIZER_2,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValueOnce({
        id: 'tm-ticket-admin',
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: { canEditDetails: false, canManageTickets: true },
      } as any);
      const nextTicketAdminExistingEvent = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: EVENT_ADMIN_1,
            role: Role.ATTENDEE,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
          body: { eventId: 'evt-ticket-admin-target' },
        } as any,
        createMockResponse(),
        nextTicketAdminExistingEvent
      );
      expect(nextTicketAdminExistingEvent).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 403 })
      );

      // Unverified email organizer -> 403
      const nextUnverified = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ORGANIZER_1,
            role: Role.ORGANIZER,
            emailVerified: false,
            accountStatus: AccountStatus.ACTIVE,
          },
        } as any,
        createMockResponse(),
        nextUnverified
      );
      expect(nextUnverified).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

      // Suspended organizer -> 403
      const nextSuspended = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ORGANIZER_1,
            role: Role.ORGANIZER,
            emailVerified: true,
            accountStatus: AccountStatus.SUSPENDED,
          },
        } as any,
        createMockResponse(),
        nextSuspended
      );
      expect(nextSuspended).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });

    it('3. verified ORGANIZERs, platform ADMINs, and delegated Event Admins with canEditDetails retain legitimate upload access', async () => {
      // Organizer
      const nextOrg = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ORGANIZER_1,
            role: Role.ORGANIZER,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
        } as any,
        createMockResponse(),
        nextOrg
      );
      expect(nextOrg).toHaveBeenCalledWith();

      // Platform ADMIN
      const nextAdmin = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: ORGANIZER_2,
            role: Role.ADMIN,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
        } as any,
        createMockResponse(),
        nextAdmin
      );
      expect(nextAdmin).toHaveBeenCalledWith();

      // Delegated Event Admin (role ATTENDEE at user level, ACTIVE ADMIN with canEditDetails on the target event)
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValueOnce({
        id: 'evt-delegated-admin',
        slug: 'evt-delegated-admin',
        organizerId: ORGANIZER_2,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValueOnce({
        id: 'tm-edit-admin',
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: { canEditDetails: true, canManageTickets: false },
      } as any);
      const nextEventAdmin = vi.fn();
      await requireUploadAuthorization(
        {
          user: {
            userId: EVENT_ADMIN_1,
            role: Role.ATTENDEE,
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
          body: { eventId: 'evt-delegated-admin' },
        } as any,
        createMockResponse(),
        nextEventAdmin
      );
      expect(nextEventAdmin).toHaveBeenCalledWith();

      // Delegated Event Admin can also obtain user-scoped signed upload parameters
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValueOnce({
        id: 'evt-delegated-admin',
        slug: 'evt-delegated-admin',
        organizerId: ORGANIZER_2,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValueOnce({
        id: 'tm-edit-admin',
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: { canEditDetails: true, canManageTickets: false },
      } as any);
      const signRes = createMockResponse();
      const signNext = vi.fn();
      await getUploadSignature(
        {
          user: { userId: EVENT_ADMIN_1, role: Role.ATTENDEE, emailVerified: true },
          body: { eventId: 'evt-delegated-admin' },
        } as any,
        signRes,
        signNext
      );
      expect(signNext).not.toHaveBeenCalled();
      expect(signRes.body?.success).toBe(true);
      expect(signRes.body?.data?.folder).toBe(`outside-vip/event-covers/${EVENT_ADMIN_1}`);

      // Direct upload fallback rejects verified ATTENDEE or HOST targeting an existing event without edit access before calling Cloudinary
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValueOnce({
        id: 'evt-other-direct',
        slug: 'evt-other-direct',
        organizerId: ORGANIZER_2,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValueOnce({
        id: 'tm-direct-host',
        role: EventTeamRole.HOST,
        status: TeamMemberStatus.ACTIVE,
        permissions: null,
      } as any);
      const uploadSpy = vi.spyOn(cloudinary.uploader, 'upload_stream');
      const directNext = vi.fn();
      await handleDirectUpload(
        {
          user: { userId: ATTENDEE_1, role: Role.ATTENDEE, emailVerified: true },
          body: { eventId: 'evt-other-direct' },
          file: { buffer: Buffer.from('not-used') },
        } as any,
        createMockResponse(),
        directNext
      );
      expect(directNext).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
      expect(uploadSpy).not.toHaveBeenCalled();

      // Direct upload fallback also rejects ticket-only Event Admin (canEditDetails: false) targeting an existing event
      vi.spyOn(prisma.event, 'findFirst').mockResolvedValueOnce({
        id: 'evt-ticket-only-direct',
        slug: 'evt-ticket-only-direct',
        organizerId: ORGANIZER_2,
      } as any);
      vi.spyOn(prisma.eventTeamMember, 'findUnique').mockResolvedValueOnce({
        id: 'tm-direct-ticket-admin',
        role: EventTeamRole.ADMIN,
        status: TeamMemberStatus.ACTIVE,
        permissions: { canEditDetails: false, canManageTickets: true },
      } as any);
      const directTicketAdminNext = vi.fn();
      await handleDirectUpload(
        {
          user: { userId: EVENT_ADMIN_1, role: Role.ATTENDEE, emailVerified: true },
          body: { eventId: 'evt-ticket-only-direct' },
          file: { buffer: Buffer.from('not-used') },
        } as any,
        createMockResponse(),
        directTicketAdminNext
      );
      expect(directTicketAdminNext).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
      expect(uploadSpy).not.toHaveBeenCalled();
    });
  });

  describe('4-7. Server-Controlled Parameters, Type/Format/Dimension & Preset Enforcement', () => {
    it('4 & 7. ignores client-supplied folder/publicId/overwrite/resourceType/transformations and signs strict locked parameters', async () => {
      const signRes = createMockResponse();
      const next = vi.fn();

      await getUploadSignature(
        {
          user: { userId: ORGANIZER_1, role: Role.ORGANIZER, email: 'org1@outside.vip' },
          body: {
            userId: ORGANIZER_2,
            folder: `outside-vip/event-covers/${ORGANIZER_2}`,
            public_id: 'victim-overwrite-target',
            publicId: 'victim-overwrite-target',
            overwrite: true,
            resource_type: 'raw',
            resourceType: 'video',
            allowed_formats: ['svg', 'html'],
            transformation: 'w_99999',
            upload_preset: 'unrestricted_preset',
          },
        } as any,
        signRes,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(signRes.body?.success).toBe(true);
      const data = signRes.body.data;

      // Upload URL strictly locked to /image/upload
      expect(data.uploadUrl).toBe('https://api.cloudinary.com/v1_1/test-cloud/image/upload');
      expect(data.uploadUrl).not.toContain('/raw/');
      expect(data.uploadUrl).not.toContain('/video/');
      expect(data.uploadUrl).not.toContain('/auto/');

      // Strictly scoped to authenticated user, server-generated unique public_id, no overwrite, optional preset omitted
      expect(data.folder).toBe(`outside-vip/event-covers/${ORGANIZER_1}`);
      expect(data.publicId).toMatch(/^evt_[0-9a-f]{32}$/);
      expect(data.uploadPreset).toBeUndefined();
      expect(data.uploadParams).toEqual({
        allowed_formats: 'jpg,png,webp',
        folder: `outside-vip/event-covers/${ORGANIZER_1}`,
        overwrite: 'false',
        public_id: data.publicId,
        timestamp: data.timestamp,
        transformation: 'c_limit,h_4096,w_4096',
        unique_filename: 'false',
        use_filename: 'false',
      });

      // Cryptographic signature matches ONLY those exact server-enforced uploadParams
      const expectedSig = cloudinary.utils.api_sign_request(
        data.uploadParams,
        'test-secret'
      );
      expect(data.signature).toBe(expectedSig);

      // Direct upload signature works in production without CLOUDINARY_UPLOAD_PRESET
      const prevEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        delete process.env.CLOUDINARY_UPLOAD_PRESET;
        const prodSigned = generateSignedUploadParams(`outside-vip/event-covers/${ORGANIZER_1}`);
        expect(prodSigned.uploadPreset).toBeUndefined();
        expect(prodSigned.uploadParams).toEqual({
          allowed_formats: 'jpg,png,webp',
          folder: `outside-vip/event-covers/${ORGANIZER_1}`,
          overwrite: 'false',
          public_id: prodSigned.publicId,
          timestamp: prodSigned.timestamp,
          transformation: 'c_limit,h_4096,w_4096',
          unique_filename: 'false',
          use_filename: 'false',
        });
        expect(prodSigned.signature).toBe(
          cloudinary.utils.api_sign_request(prodSigned.uploadParams, 'test-secret')
        );

        // Optional upload_preset still works and is signed alongside server restrictions when explicitly configured
        const withPreset = generateSignedUploadParams(`outside-vip/event-covers/${ORGANIZER_1}`, {
          uploadPreset: 'optional_signed_preset',
        });
        expect(withPreset.uploadPreset).toBe('optional_signed_preset');
        expect(withPreset.uploadParams.upload_preset).toBe('optional_signed_preset');
        expect(withPreset.uploadParams.overwrite).toBe('false');
        expect(withPreset.uploadParams.allowed_formats).toBe('jpg,png,webp');
        expect(withPreset.signature).toBe(
          cloudinary.utils.api_sign_request(withPreset.uploadParams, 'test-secret')
        );
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });

    it('5. rejects SVG, raw files, and video uploads across Multer fileFilter, magic-byte validation, and uploadImageBuffer', async () => {
      const uploadStreamSpy = vi.spyOn(cloudinary.uploader, 'upload_stream');
      const fileFilter = (uploadCoverMiddleware as any).fileFilter;

      // Reject SVG via MIME and via spoofed MIME with .svg extension
      for (const file of [
        { originalname: 'flyer.svg', mimetype: 'image/svg+xml' },
        { originalname: 'flyer.svg', mimetype: 'image/jpeg' },
        { originalname: 'video.mp4', mimetype: 'video/mp4' },
        { originalname: 'clip.mp4', mimetype: 'image/png' },
        { originalname: 'payload.html', mimetype: 'image/webp' },
        { originalname: 'raw.bin', mimetype: 'application/octet-stream' },
      ]) {
        const err = await new Promise<any>((resolve) => {
          fileFilter({} as any, file, (cbErr: any) => resolve(cbErr));
        });
        expect(err).toMatchObject({ statusCode: 400 });
      }

      // Reject SVG markup even if named flyer.jpg with image/jpeg Content-Type
      const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      await expect(
        uploadImageBuffer(svgPayload, `outside-vip/event-covers/${ORGANIZER_1}`)
      ).rejects.toMatchObject({ statusCode: 400 });

      const xmlSvgPayload = Buffer.from('<?xml version="1.0"?><svg></svg>');
      await expect(
        uploadImageBuffer(xmlSvgPayload, `outside-vip/event-covers/${ORGANIZER_1}`)
      ).rejects.toMatchObject({ statusCode: 400 });

      // Reject raw HTML and video bytes
      await expect(
        uploadImageBuffer(Buffer.from('<html><script>1</script></html>'), `outside-vip/event-covers/${ORGANIZER_1}`)
      ).rejects.toMatchObject({ statusCode: 400 });

      const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
      await expect(
        uploadImageBuffer(fakeMp4, `outside-vip/event-covers/${ORGANIZER_1}`)
      ).rejects.toMatchObject({ statusCode: 400 });

      expect(uploadStreamSpy).not.toHaveBeenCalled();
    });

    it('6. rejects unsupported formats (GIF), oversized payloads (>5 MB + MulterError 413), and oversized pixel dimensions', async () => {
      const uploadStreamSpy = vi.spyOn(cloudinary.uploader, 'upload_stream');

      // Unsupported GIF container
      const gifBuf = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;');
      await expect(
        uploadImageBuffer(gifBuf, `outside-vip/event-covers/${ORGANIZER_1}`)
      ).rejects.toMatchObject({ statusCode: 400 });

      // Oversized buffer (> 5 MB) rejected at controller/buffer check with 400
      const oversizedBuf = Buffer.alloc(MAX_FILE_SIZE_BYTES + 1, 0);
      oversizedBuf[0] = 0xff;
      oversizedBuf[1] = 0xd8;
      oversizedBuf[2] = 0xff;
      await expect(
        uploadImageBuffer(oversizedBuf, `outside-vip/event-covers/${ORGANIZER_1}`)
      ).rejects.toMatchObject({ statusCode: 400 });

      // Multer LIMIT_FILE_SIZE maps to HTTP 413 PAYLOAD_TOO_LARGE in errorHandler (not 500)
      const multerSizeErr = new multer.MulterError('LIMIT_FILE_SIZE', 'image');
      const errRes = createMockResponse();
      errorHandler(multerSizeErr, {} as any, errRes, vi.fn());
      expect(errRes.statusCode).toBe(413);
      expect(errRes.body?.error?.code).toBe('PAYLOAD_TOO_LARGE');

      // Oversized image dimensions (> 8192px) rejected via sharp metadata validation
      const hugePng = await sharp({
        create: {
          width: 8200,
          height: 100,
          channels: 3,
          background: { r: 0, g: 0, b: 0 },
        },
      })
        .png()
        .toBuffer();
      await expect(validateRasterImageForUpload(hugePng)).rejects.toMatchObject({
        statusCode: 400,
        code: 'IMAGE_DIMENSIONS_TOO_LARGE',
      });

      expect(uploadStreamSpy).not.toHaveBeenCalled();

      // Legitimate PNG and WebP uploads succeed with strict server upload_stream options
      uploadStreamSpy.mockImplementation((opts: any, cb: any) => {
        expect(opts.folder).toBe(`outside-vip/event-covers/${ORGANIZER_1}`);
        expect(opts.resource_type).toBe('image');
        expect(opts.overwrite).toBe(false);
        expect(opts.use_filename).toBe(false);
        expect(opts.unique_filename).toBe(false);
        expect(opts.public_id).toMatch(/^evt_[0-9a-f]{32}$/);
        expect(opts.allowed_formats).toEqual(['jpg', 'png', 'webp']);
        return {
          on: vi.fn().mockReturnThis(),
          once: vi.fn().mockReturnThis(),
          emit: vi.fn(),
          write: vi.fn(),
          end: vi.fn(() => {
            cb(null, {
              secure_url: `https://res.cloudinary.com/test-cloud/image/upload/v1/${opts.folder}/${opts.public_id}.webp`,
              public_id: `${opts.folder}/${opts.public_id}`,
              format: 'webp',
              width: 100,
              height: 100,
            });
          }),
        } as any;
      });

      const validWebp = await sharp({
        create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 20, b: 30 } },
      })
        .webp()
        .toBuffer();
      const res = createMockResponse();
      const directNext = vi.fn();
      await handleDirectUpload(
        {
          user: { userId: ORGANIZER_1, role: Role.ORGANIZER },
          file: { buffer: validWebp },
        } as any,
        res,
        directNext
      );
      expect(directNext).not.toHaveBeenCalled();
      expect(res.body?.data?.public_id).toMatch(
        new RegExp(`^outside-vip/event-covers/${ORGANIZER_1}/evt_[0-9a-f]{32}$`)
      );
    });
  });

  describe('8-9. User-Scoped Rate Limiting & Production Redis Fail-Closed Policy', () => {
    it('8. enforces per-authenticated-user rate limits on both upload/sign and direct upload without cross-user collateral blocking', async () => {
      // Exhaust upload/sign burst limit for ORGANIZER_1 even if headers/body spoof IPs or userIds
      for (let i = 0; i < UPLOAD_SIGN_BURST_MAX; i++) {
        const next = vi.fn();
        await enforceUploadSignRateLimit(
          {
            user: { userId: ORGANIZER_1, role: Role.ORGANIZER },
            headers: { 'x-forwarded-for': `203.0.113.${i}` },
            body: { userId: `spoof-${i}` },
          } as any,
          createMockResponse(),
          next
        );
        expect(next).toHaveBeenCalledWith();
      }

      const overSignNext = vi.fn();
      await enforceUploadSignRateLimit(
        {
          user: { userId: ORGANIZER_1, role: Role.ORGANIZER },
          headers: { 'x-forwarded-for': '198.51.100.99' },
          body: { userId: ORGANIZER_2 },
        } as any,
        createMockResponse(),
        overSignNext
      );
      expect(overSignNext).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 429, code: 'UPLOAD_RATE_LIMIT_EXCEEDED' })
      );

      // ORGANIZER_2 remains unaffected (isolated per authenticated user)
      const org2SignNext = vi.fn();
      await enforceUploadSignRateLimit(
        {
          user: { userId: ORGANIZER_2, role: Role.ORGANIZER },
          headers: { 'x-forwarded-for': '198.51.100.99' },
        } as any,
        createMockResponse(),
        org2SignNext
      );
      expect(org2SignNext).toHaveBeenCalledWith();

      // Exhaust direct upload burst limit for ORGANIZER_1
      for (let i = 0; i < UPLOAD_DIRECT_BURST_MAX; i++) {
        const next = vi.fn();
        await enforceDirectUploadRateLimit(
          { user: { userId: ORGANIZER_1, role: Role.ORGANIZER } } as any,
          createMockResponse(),
          next
        );
        expect(next).toHaveBeenCalledWith();
      }

      const overDirectNext = vi.fn();
      await enforceDirectUploadRateLimit(
        { user: { userId: ORGANIZER_1, role: Role.ORGANIZER } } as any,
        createMockResponse(),
        overDirectNext
      );
      expect(overDirectNext).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 429, code: 'UPLOAD_RATE_LIMIT_EXCEEDED' })
      );

      // ORGANIZER_2 direct upload remains unaffected
      const org2DirectNext = vi.fn();
      await enforceDirectUploadRateLimit(
        { user: { userId: ORGANIZER_2, role: Role.ORGANIZER } } as any,
        createMockResponse(),
        org2DirectNext
      );
      expect(org2DirectNext).toHaveBeenCalledWith();
    });

    it('9. fails closed (503 ServiceUnavailableError) in production when Redis is unavailable or rate-limit evaluation errors', async () => {
      process.env.NODE_ENV = 'production';

      // Case A: Redis URL absent / client throws
      vi.spyOn(redisModule, 'getRedisClient').mockImplementationOnce(() => {
        throw new Error('REDIS_URL is required in production');
      });
      const signFailNext = vi.fn();
      await enforceUploadSignRateLimit(
        { user: { userId: ORGANIZER_1, role: Role.ORGANIZER } } as any,
        createMockResponse(),
        signFailNext
      );
      expect(signFailNext).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 503, code: 'AUTH_STORE_UNAVAILABLE' })
      );

      // Case B: Redis command errors mid-request
      vi.spyOn(redisModule, 'getRedisClient').mockReturnValueOnce({
        consumeSlidingWindowRateLimit: vi.fn().mockRejectedValue(new Error('Redis ECONNREFUSED')),
      } as any);
      const directFailNext = vi.fn();
      await enforceDirectUploadRateLimit(
        { user: { userId: ORGANIZER_1, role: Role.ORGANIZER } } as any,
        createMockResponse(),
        directFailNext
      );
      expect(directFailNext).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 503, code: 'AUTH_STORE_UNAVAILABLE' })
      );
    });
  });
});
