import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { nanoid } from 'nanoid';
import { EventCategory, EventFeatureType, EventStatus, Role } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { createSession } from '../lib/session.service.js';
import {
  validateSafeHttpUrl,
  sanitizePersistedHttpUrl,
  requiredSafeHttpUrlSchema,
  optionalSafeHttpUrlSchema,
} from '../utils/safeUrl.js';
import {
  organizerWorkspaceSchema,
  createEventSchema as organizerCreateEventSchema,
  updateEventSchema as organizerUpdateEventSchema,
} from '../modules/organizer/organizer.schema.js';
import { createEventSchema as publicCreateEventSchema } from '../modules/events/events.schema.js';
import { updateProfileSchema } from '../modules/auth/auth.schema.js';

const MALICIOUS_URLS = [
  'javascript:alert(1)',
  'JAVASCRIPT:alert(document.domain)',
  '  javascript:alert(1)  ',
  'java\tscript:alert(1)',
  'java\nscript:alert(1)',
  'java\rscript:alert(1)',
  'javascript\u0000:alert(1)',
  '\u0001javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'data:image/png;base64,iVBORw0KGgo=',
  'vbscript:msgbox(1)',
  '//evil.example.com/phish',
  '\\\\evil.example.com\\phish',
  'https:\\\\evil.example.com\\phish',
  'ftp://files.example.com/archive.zip',
  'file:///etc/passwd',
  'mailto:security@example.com',
  'not-a-valid-url',
  'https://',
  'http://user\tname@example.com',
];

const SAFE_HTTP_URLS = [
  'https://outside.vip',
  'https://collective.example.com/about?ref=outside#stage',
  'http://events.example.org:8080/live',
];

describe('SEC-11: Stored javascript: URL Injection Remediation', () => {
  const runId = nanoid(8).toLowerCase();
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];

  let cleanOrganizerUser: any;
  let cleanOrganizerSession: { rawCookieValue: string; csrfToken: string };
  let legacyOrganizerUser: any;
  let legacyOrganizerSession: { rawCookieValue: string; csrfToken: string };
  let legacyPublishedEvent: any;

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;

    cleanOrganizerUser = await prisma.user.create({
      data: {
        email: `sec11_clean_${runId}@outside.vip`,
        name: `SEC11 Clean ${runId}`,
        passwordHash: 'hashed_pw',
        role: Role.ORGANIZER,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        avatarUrl: 'https://cdn.example.com/clean-avatar.png',
      },
    });
    createdUserIds.push(cleanOrganizerUser.id);
    cleanOrganizerSession = await createSession({
      userId: cleanOrganizerUser.id,
      sessionVersion: cleanOrganizerUser.sessionVersion,
    });

    legacyOrganizerUser = await prisma.user.create({
      data: {
        email: `sec11_legacy_${runId}@outside.vip`,
        name: `SEC11 Legacy ${runId}`,
        passwordHash: 'hashed_pw',
        role: Role.ORGANIZER,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        avatarUrl: 'javascript:alert("legacy-avatar")',
      },
    });
    createdUserIds.push(legacyOrganizerUser.id);

    await prisma.organizerProfile.create({
      data: {
        userId: legacyOrganizerUser.id,
        displayName: `Legacy Collective ${runId}`,
        slug: `sec11-legacy-${runId}`,
        bio: 'Legacy organizer with unsafe stored URLs',
        websiteUrl: 'javascript:alert("legacy-website")',
        logoUrl: 'data:text/html,<script>alert(1)</script>',
      },
    });

    legacyOrganizerSession = await createSession({
      userId: legacyOrganizerUser.id,
      sessionVersion: legacyOrganizerUser.sessionVersion,
    });

    const startAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 4 * 60 * 60 * 1000);

    legacyPublishedEvent = await prisma.event.create({
      data: {
        organizerId: legacyOrganizerUser.id,
        title: `SEC11 Legacy Event ${runId}`,
        slug: `sec11-legacy-event-${runId}`,
        tagline: 'Unsafe legacy links preserved in DB only',
        description: 'Verifies read-time sanitization on public and organizer APIs.',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        startAt,
        endAt,
        timezone: 'Africa/Nairobi',
        venueName: 'Warehouse 11',
        venueAddress: '11 Industrial Way',
        city: 'Nairobi',
        country: 'KE',
        coverImageUrl: 'javascript:alert("cover")',
        thumbnailUrl: 'vbscript:msgbox("thumb")',
        showOnExplore: true,
        galleryImages: {
          create: [
            {
              imageUrl: 'javascript:alert("gallery")',
              displayOrder: 0,
            },
            {
              imageUrl: 'https://cdn.example.com/safe-gallery.jpg',
              displayOrder: 1,
            },
          ],
        },
        features: {
          create: [
            {
              name: 'Artist Feature',
              type: EventFeatureType.PERFORMER,
              description: 'Featured artist card',
              imageUrl: 'data:text/html,<svg onload=alert(1)>',
              displayOrder: 0,
            },
            {
              name: 'Safe Feature',
              type: EventFeatureType.PERFORMER,
              description: 'Featured safe card',
              imageUrl: 'https://cdn.example.com/safe-feature.jpg',
              displayOrder: 1,
            },
          ],
        },
      },
    });
    createdEventIds.push(legacyPublishedEvent.id);
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      await prisma.event.deleteMany({
        where: { id: { in: createdEventIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
  });

  describe('1. Unit & Zod schema URL validation', () => {
    it('accepts valid http/https URLs and trims surrounding spaces only when safe', () => {
      for (const safeUrl of SAFE_HTTP_URLS) {
        expect(validateSafeHttpUrl(safeUrl)).toBe(safeUrl);
        expect(sanitizePersistedHttpUrl(safeUrl)).toBe(safeUrl);
        expect(requiredSafeHttpUrlSchema().safeParse(safeUrl).success).toBe(true);
        expect(optionalSafeHttpUrlSchema().safeParse(safeUrl).success).toBe(true);
      }

      expect(validateSafeHttpUrl('  https://outside.vip/path  ')).toBe('https://outside.vip/path');
    });

    it('normalizes empty optional URLs to null without modifying valid data', () => {
      expect(optionalSafeHttpUrlSchema().parse('')).toBeNull();
      expect(optionalSafeHttpUrlSchema().parse('   ')).toBeNull();
      expect(optionalSafeHttpUrlSchema().parse(null)).toBeNull();
      expect(optionalSafeHttpUrlSchema().parse(undefined)).toBeUndefined();
      expect(sanitizePersistedHttpUrl('')).toBeNull();
      expect(sanitizePersistedHttpUrl(null)).toBeNull();
    });

    it('rejects every unsafe scheme, obfuscation, protocol-relative URL, backslash, and malformed URL', () => {
      const requiredSchema = requiredSafeHttpUrlSchema('Website URL');
      const optionalSchema = optionalSafeHttpUrlSchema('Website URL');

      for (const badUrl of MALICIOUS_URLS) {
        expect(validateSafeHttpUrl(badUrl)).toBeNull();
        expect(sanitizePersistedHttpUrl(badUrl)).toBeNull();
        expect(requiredSchema.safeParse(badUrl).success).toBe(false);
        expect(optionalSchema.safeParse(badUrl).success).toBe(false);
      }
    });

    it('rejects unsafe URLs across organizer, event, and profile Zod schemas', () => {
      const startAt = new Date().toISOString();
      const endAt = new Date(Date.now() + 3600000).toISOString();

      for (const badUrl of ['javascript:alert(1)', 'data:text/html,x', '//evil.com', 'java\nscript:1']) {
        expect(
          organizerWorkspaceSchema.safeParse({
            displayName: 'Test Collective',
            websiteUrl: badUrl,
          }).success
        ).toBe(false);

        expect(
          organizerWorkspaceSchema.safeParse({
            displayName: 'Test Collective',
            logoUrl: badUrl,
          }).success
        ).toBe(false);

        expect(
          organizerCreateEventSchema.safeParse({
            title: 'Valid Event Title',
            description: 'Valid event description with enough characters.',
            startAt,
            endAt,
            venueName: 'Main Room',
            venueAddress: '100 Sound Blvd',
            city: 'Nairobi',
            coverImageUrl: badUrl,
            ticketTiers: [{ name: 'GA', priceInCents: 1000, totalCapacity: 50 }],
          }).success
        ).toBe(false);

        expect(
          organizerUpdateEventSchema.safeParse({
            thumbnailUrl: badUrl,
          }).success
        ).toBe(false);

        expect(
          organizerUpdateEventSchema.safeParse({
            galleryImages: [{ imageUrl: badUrl }],
          }).success
        ).toBe(false);

        expect(
          organizerUpdateEventSchema.safeParse({
            features: [{ name: 'Stage A', imageUrl: badUrl }],
          }).success
        ).toBe(false);

        expect(
          publicCreateEventSchema.safeParse({
            title: 'Public Schema Event',
            description: 'Valid description for public schema event.',
            startAt,
            endAt,
            venueName: 'Room 2',
            venueAddress: '200 River Rd',
            city: 'Nairobi',
            coverImageUrl: badUrl,
            ticketTiers: [{ name: 'GA', priceInCents: 1000, totalCapacity: 50 }],
          }).success
        ).toBe(false);

        expect(
          updateProfileSchema.safeParse({
            avatarUrl: badUrl,
          }).success
        ).toBe(false);
      }
    });
  });

  describe('2. Write-path enforcement on API routes', () => {
    it('rejects unsafe websiteUrl and logoUrl on /api/organizer/workspace and /api/organizer/onboarding', async () => {
      const cookies = `__Host-outside_sid=${cleanOrganizerSession.rawCookieValue}`;

      for (const path of ['/api/organizer/workspace', '/api/organizer/onboarding']) {
        const res = await request(app)
          .post(path)
          .set('Cookie', cookies)
          .set('x-csrf-token', cleanOrganizerSession.csrfToken)
          .send({
            displayName: `Clean Collective ${runId}`,
            websiteUrl: 'javascript:alert(document.cookie)',
            logoUrl: 'https://cdn.example.com/logo.png',
          });

        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
      }

      const validRes = await request(app)
        .put('/api/organizer/workspace')
        .set('Cookie', cookies)
        .set('x-csrf-token', cleanOrganizerSession.csrfToken)
        .send({
          displayName: `Clean Collective ${runId}`,
          websiteUrl: 'https://collective.example.com',
          logoUrl: 'https://cdn.example.com/logo.png',
        });

      expect([200, 201]).toContain(validRes.status);
      expect(validRes.body.data.organizer.websiteUrl).toBe('https://collective.example.com');
      expect(validRes.body.data.organizer.logoUrl).toBe('https://cdn.example.com/logo.png');

      // Clearing optional URL fields with empty strings normalizes to null cleanly
      const clearRes = await request(app)
        .put('/api/organizer/workspace')
        .set('Cookie', cookies)
        .set('x-csrf-token', cleanOrganizerSession.csrfToken)
        .send({
          displayName: `Clean Collective ${runId}`,
          websiteUrl: '',
          logoUrl: '',
        });

      expect(clearRes.status).toBe(200);
      expect(clearRes.body.data.organizer.websiteUrl).toBeNull();
      expect(clearRes.body.data.organizer.logoUrl).toBeNull();
    });

    it('rejects unsafe coverImageUrl, thumbnailUrl, galleryImages, and features on event create/update and unsafe avatarUrl on profile', async () => {
      const cookies = `__Host-outside_sid=${cleanOrganizerSession.rawCookieValue}`;
      const startAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
      const endAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000 + 7200000).toISOString();

      const badEventCreate = await request(app)
        .post('/api/organizer/events')
        .set('Cookie', cookies)
        .set('x-csrf-token', cleanOrganizerSession.csrfToken)
        .send({
          title: `SEC11 Blocked Event ${runId}`,
          description: 'Attempting to store a javascript cover URL',
          startAt,
          endAt,
          venueName: 'Main Arena',
          venueAddress: '1 Arena Way',
          city: 'Nairobi',
          coverImageUrl: 'javascript:alert(1)',
          ticketTiers: [{ name: 'GA', priceInCents: 1500, totalCapacity: 100 }],
        });
      expect(badEventCreate.status).toBe(400);

      const goodEventCreate = await request(app)
        .post('/api/organizer/events')
        .set('Cookie', cookies)
        .set('x-csrf-token', cleanOrganizerSession.csrfToken)
        .send({
          title: `SEC11 Safe Event ${runId}`,
          description: 'Creating a clean event with valid image URLs',
          startAt,
          endAt,
          venueName: 'Main Arena',
          venueAddress: '1 Arena Way',
          city: 'Nairobi',
          coverImageUrl: 'https://cdn.example.com/safe-cover.jpg',
          ticketTiers: [{ name: 'GA', priceInCents: 1500, totalCapacity: 100 }],
        });
      expect(goodEventCreate.status).toBe(201);
      const createdId = goodEventCreate.body.data.event.id;
      createdEventIds.push(createdId);

      const badGalleryUpdate = await request(app)
        .put(`/api/organizer/events/${createdId}`)
        .set('Cookie', cookies)
        .set('x-csrf-token', cleanOrganizerSession.csrfToken)
        .send({
          galleryImages: [{ imageUrl: 'java\tscript:alert(1)', displayOrder: 0 }],
        });
      expect(badGalleryUpdate.status).toBe(400);

      const badFeatureUpdate = await request(app)
        .put(`/api/organizer/events/${createdId}`)
        .set('Cookie', cookies)
        .set('x-csrf-token', cleanOrganizerSession.csrfToken)
        .send({
          features: [{ name: 'Bad Card', imageUrl: 'vbscript:msgbox(1)' }],
        });
      expect(badFeatureUpdate.status).toBe(400);

      const badProfileUpdate = await request(app)
        .patch('/api/auth/profile')
        .set('Cookie', cookies)
        .set('x-csrf-token', cleanOrganizerSession.csrfToken)
        .send({
          avatarUrl: 'javascript:alert(1)',
        });
      expect(badProfileUpdate.status).toBe(400);

      const goodProfileUpdate = await request(app)
        .patch('/api/auth/profile')
        .set('Cookie', cookies)
        .set('x-csrf-token', cleanOrganizerSession.csrfToken)
        .send({
          avatarUrl: 'https://cdn.example.com/updated-avatar.png',
        });
      expect(goodProfileUpdate.status).toBe(200);
      expect(goodProfileUpdate.body.data.user.avatarUrl).toBe(
        'https://cdn.example.com/updated-avatar.png'
      );
    });
  });

  describe('3. Read-time sanitization of legacy persisted unsafe URLs', () => {
    it('strips legacy unsafe URLs across public event detail, discovery, metadata, and SSR HTML', async () => {
      const detailRes = await request(app).get(`/api/events/${legacyPublishedEvent.slug}`);
      expect(detailRes.status).toBe(200);
      const event = detailRes.body.data.event;
      expect(event.coverImageUrl).toBe('');
      expect(event.thumbnailUrl).toBeNull();
      expect(event.organizer.avatarUrl).toBeNull();
      expect(event.organizer.organizer.websiteUrl).toBeNull();
      expect(event.organizer.organizer.logoUrl).toBeNull();
      expect(event.galleryImages).toHaveLength(2);
      expect(event.galleryImages[0].imageUrl).toBe('');
      expect(event.galleryImages[1].imageUrl).toBe('https://cdn.example.com/safe-gallery.jpg');
      expect(event.features).toHaveLength(2);
      expect(event.features.find((f: any) => f.name === 'Artist Feature').imageUrl).toBeNull();
      expect(event.features.find((f: any) => f.name === 'Safe Feature').imageUrl).toBe(
        'https://cdn.example.com/safe-feature.jpg'
      );

      const listRes = await request(app)
        .get('/api/events')
        .query({ search: runId, limit: 20 });
      expect(listRes.status).toBe(200);
      const listed = listRes.body.data.events.find((e: any) => e.id === legacyPublishedEvent.id);
      expect(listed).toBeDefined();
      expect(listed.coverImageUrl).toBe('');
      expect(listed.thumbnailUrl).toBeNull();

      const metaRes = await request(app).get(`/api/events/${legacyPublishedEvent.slug}/metadata`);
      expect(metaRes.status).toBe(200);
      expect(metaRes.body.metadata.imageUrl).toMatch(/^https?:\/\//);
      expect(metaRes.body.metadata.imageUrl).not.toContain('javascript:');
      expect(metaRes.body.metadata.imageUrl).not.toContain('vbscript:');

      const ssrRes = await request(app).get(`/events/${legacyPublishedEvent.slug}`);
      expect(ssrRes.status).toBe(200);
      expect(ssrRes.text).not.toContain('javascript:alert');
      expect(ssrRes.text).not.toContain('vbscript:msgbox');

      // Confirm DB rows remain untouched (no silent data loss / rewrite)
      const persisted = await prisma.organizerProfile.findUnique({
        where: { userId: legacyOrganizerUser.id },
      });
      expect(persisted?.websiteUrl).toBe('javascript:alert("legacy-website")');
    });

    it('strips legacy unsafe URLs on /api/auth/me, /api/organizer/workspace, and /api/organizer/events/:id', async () => {
      const cookies = `__Host-outside_sid=${legacyOrganizerSession.rawCookieValue}`;

      const meRes = await request(app).get('/api/auth/me').set('Cookie', cookies);
      expect(meRes.status).toBe(200);
      expect(meRes.body.data.user.avatarUrl).toBeNull();
      expect(meRes.body.data.user.organizer.websiteUrl).toBeNull();
      expect(meRes.body.data.user.organizer.logoUrl).toBeNull();

      const workspaceRes = await request(app).get('/api/organizer/workspace').set('Cookie', cookies);
      expect(workspaceRes.status).toBe(200);
      expect(workspaceRes.body.data.organizer.websiteUrl).toBeNull();
      expect(workspaceRes.body.data.organizer.logoUrl).toBeNull();

      const orgEventRes = await request(app)
        .get(`/api/organizer/events/${legacyPublishedEvent.id}`)
        .set('Cookie', cookies);
      expect(orgEventRes.status).toBe(200);
      expect(orgEventRes.body.data.event.coverImageUrl).toBe('');
      expect(orgEventRes.body.data.event.thumbnailUrl).toBeNull();
      expect(orgEventRes.body.data.event.galleryImages).toHaveLength(2);
      expect(orgEventRes.body.data.event.galleryImages[0].imageUrl).toBe('');
      expect(orgEventRes.body.data.event.galleryImages[1].imageUrl).toBe(
        'https://cdn.example.com/safe-gallery.jpg'
      );
      expect(
        orgEventRes.body.data.event.features.find((f: any) => f.name === 'Artist Feature').imageUrl
      ).toBeNull();
    });
  });
});
