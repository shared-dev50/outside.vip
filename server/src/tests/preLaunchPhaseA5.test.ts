import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { nanoid } from 'nanoid';
import {
  EmailOutboxStatus,
  EmailOutboxType,
  EventCategory,
  EventStatus,
  PreLaunchBroadcastStatus,
  PreLaunchWaitlistEntryStatus,
  Role,
} from '@prisma/client';
import { prisma } from '../db/prisma.js';
import {
  cancelPendingPreLaunchBroadcastOnUnpublish,
  cancelPreLaunchWaitlistForEventIds,
  recoverPreLaunchBroadcast,
  triggerPreLaunchBroadcast,
} from '../modules/preLaunchWaitlist/preLaunchWaitlist.service.js';

describe('Workstream A Phase A5: Pre-Insert Broadcast Lease & Eligibility Hardening', () => {
  const runId = nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x');
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  let ownerUser: any;

  const futureStart = new Date(Date.now() + 86_400_000 * 35);
  const futureEnd = new Date(Date.now() + 86_400_000 * 35 + 14_400_000);

  async function createPublishedEventWithEntries(entryCount: number) {
    const unique = nanoid(6).toLowerCase().replace(/[^a-z0-9]/g, 'x');
    const ev = await prisma.event.create({
      data: {
        organizerId: ownerUser.id,
        title: `Phase A5 Lease Event ${unique}`,
        slug: `pla5-${runId}-${unique}`,
        description: 'Phase A5 broadcast lease hardening event',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
        venueName: 'Lease Hall',
        venueAddress: '100 Main St',
        city: `City-${runId}`,
        country: 'United States',
        startAt: futureStart,
        endAt: futureEnd,
        timezone: 'America/New_York',
        status: EventStatus.PUBLISHED,
        showOnExplore: false,
        ticketTiers: {
          create: [
            {
              name: 'GA',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 200,
              maxPerOrder: 4,
              status: 'ACTIVE',
            },
          ],
        },
      },
    });
    createdEventIds.push(ev.id);

    const createdAt = new Date(Date.now() - 30_000);
    await prisma.preLaunchWaitlistEntry.createMany({
      data: Array.from({ length: entryCount }, (_, idx) => ({
        eventId: ev.id,
        fullName: `Lease Guest ${idx + 1}`,
        email: `lease_${unique}_${idx + 1}@example.com`,
        normalizedEmail: `lease_${unique}_${idx + 1}@example.com`,
        status: PreLaunchWaitlistEntryStatus.ACTIVE,
        createdAt,
      })),
    });

    return ev;
  }

  beforeAll(async () => {
    const suffix = `owner_${runId}_${nanoid(4).replace(/[^a-z0-9]/gi, 'x')}`;
    ownerUser = await prisma.user.create({
      data: {
        email: `pla5_${suffix}@outside.vip`,
        name: 'PLA5 Owner',
        passwordHash: 'hashed_pw',
        role: Role.ORGANIZER,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        organizer: {
          create: {
            displayName: `PLA5 Org ${suffix}`,
            slug: `pla5-org-${suffix}`.toLowerCase(),
          },
        },
      },
    });
    createdUserIds.push(ownerUser.id);
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      await prisma.emailOutbox.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.preLaunchWaitlistEntry.deleteMany({
        where: { eventId: { in: createdEventIds } },
      });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.organizerProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('1. Aborts before inserting next batch when event is unpublished to DRAFT, creating zero unintended pending emails', async () => {
    const ev = await createPublishedEventWithEntries(30);

    await expect(
      triggerPreLaunchBroadcast({
        eventId: ev.id,
        actorUserId: ownerUser.id,
        batchSize: 10,
        onBatchBeforeInsertForTest: async ({ batchIndex }) => {
          if (batchIndex === 1) {
            // Unpublish event and cancel already-queued batch 0 emails before batch 1 starts
            await prisma.$transaction(async (tx) => {
              await tx.event.update({
                where: { id: ev.id },
                data: { status: EventStatus.DRAFT },
              });
              await cancelPendingPreLaunchBroadcastOnUnpublish(tx, [ev.id]);
            });
          }
        },
      })
    ).rejects.toMatchObject({ code: 'EVENT_NOT_PUBLISHED' });

    const finalEv = await prisma.event.findUnique({ where: { id: ev.id } });
    expect(finalEv?.status).toBe(EventStatus.DRAFT);
    expect(finalEv?.preLaunchBroadcastStatus).toBe(PreLaunchBroadcastStatus.ENQUEUE_FAILED);
    expect(finalEv?.preLaunchBroadcastLeaseUntil).toBeNull();
    expect(finalEv?.preLaunchBroadcastEnqueuedAt).toBeNull();

    // Only batch 0 (10 rows) ever existed and all 10 are CANCELLED; 0 rows inserted for batches 1 or 2; 0 PENDING rows!
    const totalOutbox = await prisma.emailOutbox.count({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    const pendingOutbox = await prisma.emailOutbox.count({
      where: {
        eventId: ev.id,
        type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
        status: EmailOutboxStatus.PENDING,
      },
    });
    const cancelledOutbox = await prisma.emailOutbox.count({
      where: {
        eventId: ev.id,
        type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
        status: EmailOutboxStatus.CANCELLED,
      },
    });
    expect(totalOutbox).toBe(10);
    expect(pendingOutbox).toBe(0);
    expect(cancelledOutbox).toBe(10);
  });

  it('2. Aborts finalization when event is cancelled before ENQUEUED commit and never marks broadcast ENQUEUED', async () => {
    const ev = await createPublishedEventWithEntries(10);

    await expect(
      triggerPreLaunchBroadcast({
        eventId: ev.id,
        actorUserId: ownerUser.id,
        batchSize: 10,
        onBeforeFinalizeForTest: async () => {
          await prisma.$transaction(async (tx) => {
            await tx.event.update({
              where: { id: ev.id },
              data: { status: EventStatus.CANCELLED, cancelledAt: new Date() },
            });
            await cancelPreLaunchWaitlistForEventIds(tx, [ev.id]);
          });
        },
      })
    ).rejects.toMatchObject({ code: 'EVENT_NOT_PUBLISHED' });

    const finalEv = await prisma.event.findUnique({ where: { id: ev.id } });
    expect(finalEv?.status).toBe(EventStatus.CANCELLED);
    expect(finalEv?.preLaunchBroadcastStatus).toBe(PreLaunchBroadcastStatus.ENQUEUE_FAILED);
    expect(finalEv?.preLaunchBroadcastEnqueuedAt).toBeNull();
    expect(finalEv?.preLaunchBroadcastLeaseUntil).toBeNull();

    const pendingOutbox = await prisma.emailOutbox.count({
      where: {
        eventId: ev.id,
        type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE,
        status: EmailOutboxStatus.PENDING,
      },
    });
    expect(pendingOutbox).toBe(0);
  });

  it('3. Stale worker aborts immediately BEFORE inserting batch 1 when another worker reclaims the expired lease and finishes ENQUEUED', async () => {
    const ev = await createPublishedEventWithEntries(30);
    let insertedByRecovery = 0;

    // Worker A runs batch 0 (10 rows), then stalls before batch 1 while its lease expires
    // and Worker B reclaims the lease and finishes enqueueing all 30 rows cleanly.
    await expect(
      triggerPreLaunchBroadcast({
        eventId: ev.id,
        actorUserId: ownerUser.id,
        batchSize: 10,
        onBatchBeforeInsertForTest: async ({ batchIndex }) => {
          if (batchIndex === 1) {
            // Simulate Worker A stalling past lease expiry
            await prisma.event.update({
              where: { id: ev.id },
              data: { preLaunchBroadcastLeaseUntil: new Date(Date.now() - 5_000) },
            });

            // Worker B reclaims expired lease and finishes cleanly
            const recovered = await recoverPreLaunchBroadcast({
              eventId: ev.id,
              actorUserId: ownerUser.id,
              batchSize: 10,
            });
            insertedByRecovery = recovered.broadcast.enqueuedCount;
            expect(recovered.broadcast.reclaimedStaleLease).toBe(true);
            expect(recovered.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
            expect(recovered.broadcast.alreadyExistedCount).toBe(10);
          }
        },
      })
    ).rejects.toMatchObject({ code: 'PRE_LAUNCH_BROADCAST_LEASE_LOST' });

    expect(insertedByRecovery).toBe(20);

    // Worker A's abort did NOT overwrite Worker B's ENQUEUED state or set an error!
    const finalEv = await prisma.event.findUnique({ where: { id: ev.id } });
    expect(finalEv?.preLaunchBroadcastStatus).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(finalEv?.preLaunchBroadcastError).toBeNull();
    expect(finalEv?.preLaunchBroadcastLeaseUntil).toBeNull();
    expect(finalEv?.preLaunchBroadcastEnqueuedAt).not.toBeNull();

    // Strictly 30 unique outbox records exist (zero duplicates)
    const totalOutbox = await prisma.emailOutbox.count({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(totalOutbox).toBe(30);
  });

  it('4. Recovery after event unpublish/republish completes remaining missing entries without duplicates or a second broadcast', async () => {
    const ev = await createPublishedEventWithEntries(25);
    let originalInitiatedAt: Date | null = null;

    // First attempt inserts batch 0 (10 rows), then event is moved to PRE_LAUNCH before batch 1
    await expect(
      triggerPreLaunchBroadcast({
        eventId: ev.id,
        actorUserId: ownerUser.id,
        batchSize: 10,
        onBatchBeforeInsertForTest: async ({ batchIndex }) => {
          if (batchIndex === 1) {
            const snap = await prisma.event.findUnique({ where: { id: ev.id } });
            originalInitiatedAt = snap?.preLaunchNotifiedAt ?? null;
            await prisma.event.update({
              where: { id: ev.id },
              data: { status: EventStatus.PRE_LAUNCH },
            });
          }
        },
      })
    ).rejects.toMatchObject({ code: 'EVENT_NOT_PUBLISHED' });

    expect(originalInitiatedAt).not.toBeNull();

    // Re-publish event and recover -> inserts only the missing 15 rows, preserves originalInitiatedAt
    await prisma.event.update({
      where: { id: ev.id },
      data: { status: EventStatus.PUBLISHED },
    });

    const recovered = await recoverPreLaunchBroadcast({
      eventId: ev.id,
      actorUserId: ownerUser.id,
      batchSize: 10,
    });
    expect(recovered.broadcast.status).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(recovered.broadcast.enqueuedCount).toBe(15);
    expect(recovered.broadcast.alreadyExistedCount).toBe(10);
    expect(recovered.broadcast.recipientCount).toBe(25);

    const finalEv = await prisma.event.findUnique({ where: { id: ev.id } });
    expect(finalEv?.preLaunchBroadcastStatus).toBe(PreLaunchBroadcastStatus.ENQUEUED);
    expect(finalEv?.preLaunchNotifiedAt?.getTime()).toBe(originalInitiatedAt!.getTime());
    expect(finalEv?.preLaunchNotifiedByUserId).toBe(ownerUser.id);

    const totalOutbox = await prisma.emailOutbox.count({
      where: { eventId: ev.id, type: EmailOutboxType.PRE_LAUNCH_TICKETS_LIVE },
    });
    expect(totalOutbox).toBe(25);
  });
});
