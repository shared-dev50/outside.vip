import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { nanoid } from 'nanoid';
import {
  AccountStatus,
  EventCategory,
  EventStatus,
  OrderRefundKind,
  OrderStatus,
  PaymentProvider,
  RefundFeeBearer,
  RefundInitiatorRole,
  Role,
  TicketStatus,
  TicketTierStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { stripe } from '../lib/stripe.js';
import { computeScopedTicketAccessToken } from '../lib/email.service.js';
import {
  getOrderRefundSummary,
  initiateOrderTicketRefund,
  previewOrderTicketRefund,
} from '../modules/refunds/refund.service.js';
import {
  confirmTicketRefundSucceededInTx,
  initiateTicketRefundInTx,
} from '../modules/refunds/refundAdmissionState.service.js';

describe('Complimentary Tickets Phase 2A — Schema, Cancellation & Scoped Pricing (PostgreSQL)', () => {
  const runId = `${Date.now()}_${nanoid(6)}`;
  const createdUserIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrderIds: string[] = [];
  const createdRefundIds: string[] = [];

  let organizerUser: { id: string; email: string };
  let issuerUser: { id: string; email: string };
  let platformAdminUser: { id: string; email: string };
  let openEventId: string;
  let cancelledEventId: string;

  let paidActiveTierId: string;
  let freePublicTierId: string;
  let hiddenCompPaidTierId: string;
  let pausedCompPaidTierId: string;
  let hiddenPaidRefundTierId: string;
  let cancelledEventTierId: string;

  beforeAll(async () => {
    organizerUser = await prisma.user.create({
      data: {
        email: `comp2a_org_${runId}@outside.vip`,
        name: 'Comp Phase2A Organizer',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
      select: { id: true, email: true },
    });

    issuerUser = await prisma.user.create({
      data: {
        email: `comp2a_issuer_${runId}@outside.vip`,
        name: 'Comp Issuer User',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
      select: { id: true, email: true },
    });

    platformAdminUser = await prisma.user.create({
      data: {
        email: `comp2a_admin_${runId}@outside.vip`,
        name: 'Comp Phase2A Admin',
        role: Role.ADMIN,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
      select: { id: true, email: true },
    });

    createdUserIds.push(organizerUser.id, issuerUser.id, platformAdminUser.id);

    const now = Date.now();
    const openEvent = await prisma.event.create({
      data: {
        title: `Comp Phase 2A Event ${runId}`,
        slug: `comp-phase-2a-event-${runId}`.toLowerCase(),
        description: 'Phase 2A foundation test event',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://example.com/cover-open.jpg',
        startAt: new Date(now + 7 * 86_400_000),
        endAt: new Date(now + 7 * 86_400_000 + 4 * 3_600_000),
        venueName: 'Main Room',
        venueAddress: '100 Foundation Way',
        city: 'Austin',
        country: 'US',
        timezone: 'America/Chicago',
        status: EventStatus.PUBLISHED,
        organizerId: organizerUser.id,
        ticketTiers: {
          create: [
            {
              name: 'General Admission ($25)',
              priceInCents: 2500,
              currency: 'USD',
              totalCapacity: 100,
              soldQuantity: 10,
              status: TicketTierStatus.ACTIVE,
              isHidden: false,
              salesDisabled: false,
            },
            {
              name: 'Public Free RSVP',
              priceInCents: 0,
              currency: 'USD',
              totalCapacity: 100,
              soldQuantity: 5,
              status: TicketTierStatus.ACTIVE,
              isHidden: false,
              salesDisabled: false,
            },
            {
              name: 'Hidden VIP Comp ($25 value)',
              priceInCents: 2500,
              currency: 'USD',
              totalCapacity: 50,
              soldQuantity: 4,
              status: TicketTierStatus.HIDDEN,
              isHidden: true,
              salesDisabled: false,
              waitlistEnabled: true,
            },
            {
              name: 'Paused Partner Comp ($25 value)',
              priceInCents: 2500,
              currency: 'USD',
              totalCapacity: 50,
              soldQuantity: 4,
              status: TicketTierStatus.PAUSED,
              isHidden: false,
              salesDisabled: true,
              waitlistEnabled: true,
            },
            {
              name: 'Hidden Paid Tier (Public Refund Guard)',
              priceInCents: 3000,
              currency: 'USD',
              totalCapacity: 50,
              soldQuantity: 3,
              status: TicketTierStatus.HIDDEN,
              isHidden: true,
              salesDisabled: false,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });

    openEventId = openEvent.id;
    paidActiveTierId = openEvent.ticketTiers.find((t) => t.name === 'General Admission ($25)')!.id;
    freePublicTierId = openEvent.ticketTiers.find((t) => t.name === 'Public Free RSVP')!.id;
    hiddenCompPaidTierId = openEvent.ticketTiers.find((t) => t.name === 'Hidden VIP Comp ($25 value)')!.id;
    pausedCompPaidTierId = openEvent.ticketTiers.find((t) => t.name === 'Paused Partner Comp ($25 value)')!.id;
    hiddenPaidRefundTierId = openEvent.ticketTiers.find(
      (t) => t.name === 'Hidden Paid Tier (Public Refund Guard)'
    )!.id;

    const cancelledEvent = await prisma.event.create({
      data: {
        title: `Comp Phase 2A Cancelled Event ${runId}`,
        slug: `comp-phase-2a-cancelled-${runId}`.toLowerCase(),
        description: 'Cancelled event guard test',
        category: EventCategory.MUSIC,
        coverImageUrl: 'https://example.com/cover-cancelled.jpg',
        startAt: new Date(now + 10 * 86_400_000),
        endAt: new Date(now + 10 * 86_400_000 + 3_600_000),
        venueName: 'Main Room',
        venueAddress: '100 Foundation Way',
        city: 'Austin',
        country: 'US',
        timezone: 'America/Chicago',
        status: EventStatus.CANCELLED,
        organizerId: organizerUser.id,
        ticketTiers: {
          create: [
            {
              name: 'Hidden Comp on Cancelled Event',
              priceInCents: 2500,
              currency: 'USD',
              totalCapacity: 20,
              soldQuantity: 2,
              status: TicketTierStatus.HIDDEN,
              isHidden: true,
              salesDisabled: false,
            },
          ],
        },
      },
      include: { ticketTiers: true },
    });

    cancelledEventId = cancelledEvent.id;
    cancelledEventTierId = cancelledEvent.ticketTiers[0].id;
    createdEventIds.push(openEventId, cancelledEventId);
  });

  afterAll(async () => {
    if (createdRefundIds.length > 0 || createdOrderIds.length > 0) {
      await prisma.orderRefundTicket.deleteMany({
        where: {
          OR: [
            ...(createdRefundIds.length > 0 ? [{ orderRefundId: { in: createdRefundIds } }] : []),
            ...(createdOrderIds.length > 0 ? [{ orderId: { in: createdOrderIds } }] : []),
          ],
        },
      });
      await prisma.adminAuditLog.deleteMany({
        where: { targetId: { in: createdOrderIds } },
      });
      await prisma.orderRefund.deleteMany({
        where: {
          OR: [
            ...(createdRefundIds.length > 0 ? [{ id: { in: createdRefundIds } }] : []),
            ...(createdOrderIds.length > 0 ? [{ orderId: { in: createdOrderIds } }] : []),
          ],
        },
      });
    }

    if (createdOrderIds.length > 0) {
      await prisma.financialLedgerEntry.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.checkInLog.deleteMany({
        where: { ticket: { orderId: { in: createdOrderIds } } },
      });
      await prisma.ticket.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.orderItem.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.order.deleteMany({
        where: { id: { in: createdOrderIds } },
      });
    }

    if (createdEventIds.length > 0) {
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: createdEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }

    if (createdUserIds.length > 0) {
      await prisma.organizerBalance.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  async function createOrderFixture(params: {
    eventId?: string;
    tierId: string;
    totalInCents: number;
    unitPriceInCents: number;
    paymentProvider: PaymentProvider;
    isComplimentary?: boolean;
    issuedByUserId?: string | null;
    complimentaryNote?: string | null;
    ticketStatus?: TicketStatus;
    withZeroAllocations?: boolean;
    withPaidAllocations?: boolean;
    paymentReference?: string | null;
  }) {
    const order = await prisma.order.create({
      data: {
        orderNumber: `OUT-2A-${nanoid(8).toUpperCase()}`,
        eventId: params.eventId ?? openEventId,
        status: OrderStatus.COMPLETED,
        customerEmail: `guest_${nanoid(6)}@outside.vip`,
        customerName: 'Phase 2A Guest',
        totalInCents: params.totalInCents,
        currency: 'USD',
        platformFeeInCents: params.totalInCents > 0 ? 250 : 0,
        organizerNetInCents: params.totalInCents > 0 ? params.unitPriceInCents : 0,
        idempotencyKey: `idem_2a_${nanoid(12)}`,
        orderAccessToken: `ord_tok_${nanoid(16)}`,
        paymentProvider: params.paymentProvider,
        paymentReference: params.paymentReference ?? null,
        ...(params.isComplimentary !== undefined ? { isComplimentary: params.isComplimentary } : {}),
        ...(params.issuedByUserId !== undefined ? { issuedByUserId: params.issuedByUserId } : {}),
        ...(params.complimentaryNote !== undefined ? { complimentaryNote: params.complimentaryNote } : {}),
        expiresAt: new Date(Date.now() + 3_600_000),
        items: {
          create: {
            ticketTierId: params.tierId,
            quantity: 1,
            unitPriceInCents: params.unitPriceInCents,
            subtotalInCents: params.unitPriceInCents,
          },
        },
        tickets: {
          create: {
            eventId: params.eventId ?? openEventId,
            ticketTierId: params.tierId,
            ticketToken: `tkt_sec_${nanoid(18)}`,
            attendeeName: 'Phase 2A Guest',
            attendeeEmail: `guest_${nanoid(6)}@outside.vip`,
            status: params.ticketStatus ?? TicketStatus.ISSUED,
            ...(params.withZeroAllocations
              ? {
                  allocatedGrossInCents: 0,
                  allocatedPlatformFeeInCents: 0,
                  allocatedServiceFeeInCents: 0,
                  allocatedProcessingFeeInCents: 0,
                  allocatedBuyerTotalInCents: 0,
                }
              : {}),
            ...(params.withPaidAllocations
              ? {
                  allocatedGrossInCents: params.unitPriceInCents,
                  allocatedPlatformFeeInCents: 250,
                  allocatedServiceFeeInCents: 95,
                  allocatedProcessingFeeInCents: 0,
                  allocatedBuyerTotalInCents: params.totalInCents,
                }
              : {}),
          },
        },
      },
      include: { tickets: true, items: true },
    });

    createdOrderIds.push(order.id);
    return order;
  }

  it('defaults ordinary orders to isComplimentary=false and preserves complimentary order history via SetNull if issuer is deleted', async () => {
    const ordinaryOrder = await createOrderFixture({
      tierId: freePublicTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      withZeroAllocations: true,
    });

    expect(ordinaryOrder.isComplimentary).toBe(false);
    expect(ordinaryOrder.issuedByUserId).toBeNull();
    expect(ordinaryOrder.complimentaryNote).toBeNull();

    const tempIssuer = await prisma.user.create({
      data: {
        email: `comp2a_temp_issuer_${nanoid(6)}@outside.vip`,
        name: 'Ephemeral Issuer',
        role: Role.ORGANIZER,
        status: AccountStatus.ACTIVE,
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });

    const compOrder = await createOrderFixture({
      tierId: paidActiveTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      issuedByUserId: tempIssuer.id,
      complimentaryNote: 'Sponsor',
      withZeroAllocations: true,
    });

    expect(compOrder.isComplimentary).toBe(true);
    expect(compOrder.issuedByUserId).toBe(tempIssuer.id);
    expect(compOrder.complimentaryNote).toBe('Sponsor');

    // Deleting the issuer must preserve the Order & Ticket audit trail (onDelete: SetNull)
    await prisma.user.delete({ where: { id: tempIssuer.id } });

    const persistedAfterDelete = await prisma.order.findUnique({
      where: { id: compOrder.id },
      include: { tickets: true },
    });

    expect(persistedAfterDelete).not.toBeNull();
    expect(persistedAfterDelete!.isComplimentary).toBe(true);
    expect(persistedAfterDelete!.complimentaryNote).toBe('Sponsor');
    expect(persistedAfterDelete!.issuedByUserId).toBeNull();
    expect(persistedAfterDelete!.tickets).toHaveLength(1);
  });

  it('allows local $0 cancellation of complimentary orders on a $25 paid tier with zero Stripe/ledger/OrderRefund records and unchanged Order status', async () => {
    const stripeRefundSpy = vi.spyOn(stripe.refunds, 'create');
    const beforeTier = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: paidActiveTierId },
      select: { soldQuantity: true },
    });

    const compOrder = await createOrderFixture({
      tierId: paidActiveTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      issuedByUserId: issuerUser.id,
      complimentaryNote: 'VIP',
      withZeroAllocations: true,
    });

    const preview = await previewOrderTicketRefund(
      compOrder.id,
      { userId: organizerUser.id, role: Role.ORGANIZER },
      { ticketIds: [compOrder.tickets[0].id], restoreInventory: true }
    );
    expect(preview.isFreeCancellation).toBe(true);
    expect(preview.buyerRefundAmountInCents).toBe(0);

    const cancelRes = await initiateOrderTicketRefund(
      compOrder.id,
      { userId: organizerUser.id, role: Role.ORGANIZER },
      {
        ticketIds: [compOrder.tickets[0].id],
        reason: 'Guest could not attend',
        restoreInventory: true,
        idempotencyKey: `comp-cancel-${nanoid(10)}`,
      }
    );

    expect(cancelRes.mode).toBe('FREE_LOCAL_CANCELLED');
    expect(cancelRes.orderRefundId).toBeNull();
    expect(cancelRes.refundAmountInCents).toBe(0);
    expect(cancelRes.cancelledTicketIds).toEqual([compOrder.tickets[0].id]);
    expect(cancelRes.inventoryRestoredCount).toBe(1);
    expect(stripeRefundSpy).not.toHaveBeenCalled();

    const updatedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: compOrder.id },
      include: { tickets: true, refunds: true, ledgerEntries: true },
    });
    expect(updatedOrder.status).toBe(OrderStatus.COMPLETED);
    expect(updatedOrder.tickets[0].status).toBe(TicketStatus.CANCELLED);
    expect(updatedOrder.refunds).toHaveLength(0);
    expect(updatedOrder.ledgerEntries).toHaveLength(0);

    const afterTier = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: paidActiveTierId },
      select: { soldQuantity: true },
    });
    expect(afterTier.soldQuantity).toBe(beforeTier.soldQuantity - 1);

    stripeRefundSpy.mockRestore();
  });

  it('rejects local $0 cancellation for non-complimentary orders on a $25 paid tier and isolates paid orders sharing that tier', async () => {
    const nonCompPaidTierOrder = await createOrderFixture({
      tierId: paidActiveTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: false,
      withZeroAllocations: true,
    });

    await expect(
      initiateOrderTicketRefund(
        nonCompPaidTierOrder.id,
        { userId: organizerUser.id, role: Role.ORGANIZER },
        {
          ticketIds: [nonCompPaidTierOrder.tickets[0].id],
          reason: 'Should not bypass paid tier check',
          idempotencyKey: `noncomp-reject-${nanoid(10)}`,
        }
      )
    ).rejects.toThrow(/paid tier/);

    // Normal paid order sharing the same $25 paidActiveTierId must never enter local free cancellation
    const paidOrder = await createOrderFixture({
      tierId: paidActiveTierId,
      totalInCents: 2845,
      unitPriceInCents: 2500,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_test_${nanoid(12)}`,
      isComplimentary: false,
      withPaidAllocations: true,
    });

    const paidPreview = await previewOrderTicketRefund(
      paidOrder.id,
      { userId: organizerUser.id, role: Role.ORGANIZER },
      { ticketIds: [paidOrder.tickets[0].id], restoreInventory: false }
    );
    expect(paidPreview.isFreeCancellation).toBe(false);
    expect(paidPreview.buyerRefundAmountInCents).toBeGreaterThan(0);

    // Zero refund/ledger rows on rejected non-comp attempt
    const nonCompAfter = await prisma.order.findUniqueOrThrow({
      where: { id: nonCompPaidTierOrder.id },
      include: { tickets: true, refunds: true },
    });
    expect(nonCompAfter.tickets[0].status).toBe(TicketStatus.ISSUED);
    expect(nonCompAfter.refunds).toHaveLength(0);
  });

  it('keeps checked-in protection intact for organizers while preserving ADMIN override on complimentary tickets', async () => {
    const compCheckedIn = await createOrderFixture({
      tierId: paidActiveTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      issuedByUserId: issuerUser.id,
      complimentaryNote: 'Performer',
      ticketStatus: TicketStatus.CHECKED_IN,
      withZeroAllocations: true,
    });

    await expect(
      initiateOrderTicketRefund(
        compCheckedIn.id,
        { userId: organizerUser.id, role: Role.ORGANIZER },
        {
          ticketIds: [compCheckedIn.tickets[0].id],
          reason: 'Organizer cannot cancel checked-in ticket',
          idempotencyKey: `org-checkedin-${nanoid(10)}`,
        }
      )
    ).rejects.toThrow(/checked in/i);

    const adminOverrideRes = await initiateOrderTicketRefund(
      compCheckedIn.id,
      { userId: platformAdminUser.id, role: Role.ADMIN, email: platformAdminUser.email },
      {
        ticketIds: [compCheckedIn.tickets[0].id],
        reason: 'Admin override revoke',
        allowCheckedInOverride: true,
        overrideReason: 'Mistaken scan before arrival',
        restoreInventory: false,
        idempotencyKey: `adm-checkedin-${nanoid(10)}`,
      }
    );

    expect(adminOverrideRes.mode).toBe('FREE_LOCAL_CANCELLED');
    expect(adminOverrideRes.checkedInOverrideAudited).toBe(true);

    const auditLog = await prisma.adminAuditLog.findFirst({
      where: {
        targetId: compCheckedIn.id,
        action: 'ADMIN_FREE_TICKET_CHECKED_IN_CANCEL_OVERRIDE',
      },
    });
    expect(auditLog).not.toBeNull();
  });

  it('restores inventory for complimentary tickets on hidden and paused tiers without weakening paid refund guards or cancelled event guards', async () => {
    // 1. Hidden comp tier with restoreInventory=true restores soldQuantity, keeps status HIDDEN
    const hiddenBefore = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: hiddenCompPaidTierId },
      select: { soldQuantity: true, status: true },
    });
    const hiddenCompOrder = await createOrderFixture({
      tierId: hiddenCompPaidTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      complimentaryNote: 'Press',
      withZeroAllocations: true,
    });

    const hiddenCancel = await initiateOrderTicketRefund(
      hiddenCompOrder.id,
      { userId: organizerUser.id, role: Role.ORGANIZER },
      {
        ticketIds: [hiddenCompOrder.tickets[0].id],
        reason: 'Revoke hidden press pass',
        restoreInventory: true,
        idempotencyKey: `hidden-restore-${nanoid(10)}`,
      }
    );
    expect(hiddenCancel.inventoryRestoredCount).toBe(1);

    const hiddenAfter = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: hiddenCompPaidTierId },
      select: { soldQuantity: true, status: true },
    });
    expect(hiddenAfter.soldQuantity).toBe(hiddenBefore.soldQuantity - 1);
    expect(hiddenAfter.status).toBe(TicketTierStatus.HIDDEN);

    // 2. Paused comp tier with restoreInventory=true restores soldQuantity, keeps status PAUSED; restoreInventory=false skips
    const pausedBefore = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: pausedCompPaidTierId },
      select: { soldQuantity: true, status: true },
    });
    const pausedCompOrder = await createOrderFixture({
      tierId: pausedCompPaidTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      complimentaryNote: 'Partner',
      withZeroAllocations: true,
    });

    const pausedCancel = await initiateOrderTicketRefund(
      pausedCompOrder.id,
      { userId: organizerUser.id, role: Role.ORGANIZER },
      {
        ticketIds: [pausedCompOrder.tickets[0].id],
        reason: 'Revoke paused partner pass',
        restoreInventory: true,
        idempotencyKey: `paused-restore-${nanoid(10)}`,
      }
    );
    expect(pausedCancel.inventoryRestoredCount).toBe(1);

    const pausedAfter = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: pausedCompPaidTierId },
      select: { soldQuantity: true, status: true },
    });
    expect(pausedAfter.soldQuantity).toBe(pausedBefore.soldQuantity - 1);
    expect(pausedAfter.status).toBe(TicketTierStatus.PAUSED);

    // 2b. Paused comp tier with restoreInventory=false keeps soldQuantity unchanged
    const pausedNoRestoreOrder = await createOrderFixture({
      tierId: pausedCompPaidTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      complimentaryNote: 'Partner',
      withZeroAllocations: true,
    });
    const pausedNoRestoreCancel = await initiateOrderTicketRefund(
      pausedNoRestoreOrder.id,
      { userId: organizerUser.id, role: Role.ORGANIZER },
      {
        ticketIds: [pausedNoRestoreOrder.tickets[0].id],
        reason: 'Revoke without restoring inventory',
        restoreInventory: false,
        idempotencyKey: `paused-norestore-${nanoid(10)}`,
      }
    );
    expect(pausedNoRestoreCancel.inventoryRestoredCount).toBe(0);
    const pausedAfterNoRestore = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: pausedCompPaidTierId },
      select: { soldQuantity: true },
    });
    expect(pausedAfterNoRestore.soldQuantity).toBe(pausedAfter.soldQuantity);

    // 3. Cancelled event still blocks inventory restoration even for complimentary tickets
    const cancelledBefore = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: cancelledEventTierId },
      select: { soldQuantity: true },
    });
    const cancelledEventComp = await createOrderFixture({
      eventId: cancelledEventId,
      tierId: cancelledEventTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      withZeroAllocations: true,
    });

    const cancelledEventRes = await initiateOrderTicketRefund(
      cancelledEventComp.id,
      { userId: organizerUser.id, role: Role.ORGANIZER },
      {
        ticketIds: [cancelledEventComp.tickets[0].id],
        reason: 'Cancelled event comp cleanup',
        restoreInventory: true,
        idempotencyKey: `cancelled-ev-${nanoid(10)}`,
      }
    );
    expect(cancelledEventRes.inventoryRestoredCount).toBe(0);
    const cancelledAfter = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: cancelledEventTierId },
      select: { soldQuantity: true },
    });
    expect(cancelledAfter.soldQuantity).toBe(cancelledBefore.soldQuantity);

    // 4. Ordinary paid-ticket refund on a hidden tier MUST STILL refuse to restore hidden inventory
    const hiddenPaidBefore = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: hiddenPaidRefundTierId },
      select: { soldQuantity: true },
    });
    const paidHiddenOrder = await createOrderFixture({
      tierId: hiddenPaidRefundTierId,
      totalInCents: 3345,
      unitPriceInCents: 3000,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_hidden_${nanoid(10)}`,
      withPaidAllocations: true,
    });

    const refundId = await prisma.$transaction(async (tx) => {
      const init = await initiateTicketRefundInTx(tx, {
        orderId: paidHiddenOrder.id,
        ticketIds: [paidHiddenOrder.tickets[0].id],
        refundKind: OrderRefundKind.ORGANIZER_TICKET_REFUND,
        initiatorRole: RefundInitiatorRole.ORGANIZER,
        initiatedByUserId: organizerUser.id,
        stripePaymentIntentId: paidHiddenOrder.paymentReference!,
        feeBearer: RefundFeeBearer.ORGANIZER,
        refundStripeProcessingFee: false,
        reason: 'Paid refund on hidden tier',
        restoreInventory: true,
        idempotencyKey: `paid-hidden-init-${nanoid(10)}`,
      });
      await confirmTicketRefundSucceededInTx(tx, {
        orderRefundId: init.orderRefund.id,
        stripeRefundId: `re_hidden_${nanoid(10)}`,
      });
      return init.orderRefund.id;
    });
    createdRefundIds.push(refundId);

    const hiddenPaidAfter = await prisma.ticketTier.findUniqueOrThrow({
      where: { id: hiddenPaidRefundTierId },
      select: { soldQuantity: true },
    });
    expect(hiddenPaidAfter.soldQuantity).toBe(hiddenPaidBefore.soldQuantity);
  });

  it('returns $0 scoped pricing for complimentary tickets on paid tiers, preserves paid order pricing, and preserves $0 refund summary fallback', async () => {
    // 1. Complimentary order on $25 paid tier
    const compOrder = await createOrderFixture({
      tierId: paidActiveTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: true,
      issuedByUserId: issuerUser.id,
      complimentaryNote: 'Sponsor',
      withZeroAllocations: false, // Also verifies null-allocation $0 fallback in getOrderRefundSummary
    });

    const compRefundSummary = await getOrderRefundSummary(compOrder.id, {
      userId: organizerUser.id,
      role: Role.ORGANIZER,
    });
    expect(compRefundSummary.order.isFreeOrder).toBe(true);
    expect(compRefundSummary.tickets[0].allocatedGrossInCents).toBe(0);
    expect(compRefundSummary.tickets[0].allocatedBuyerTotalInCents).toBe(0);

    const compTicketId = compOrder.tickets[0].id;
    const compScopedToken = computeScopedTicketAccessToken({
      orderId: compOrder.id,
      ticketId: compTicketId,
      orderAccessToken: compOrder.orderAccessToken!,
    });

    const compRes = await request(app).get(
      `/api/orders/${compOrder.orderNumber}?ticketId=${encodeURIComponent(compTicketId)}&ticketAccess=${encodeURIComponent(compScopedToken)}`
    );
    expect(compRes.status).toBe(200);
    expect(compRes.body.data.order.isComplimentary).toBe(true);
    expect(compRes.body.data.order.totalInCents).toBe(0);
    expect(compRes.body.data.order.items).toHaveLength(1);
    expect(compRes.body.data.order.items[0].unitPriceInCents).toBe(0);
    expect(compRes.body.data.order.items[0].subtotalInCents).toBe(0);
    expect(compRes.body.data.order.platformFeeInCents).toBeNull();
    expect(compRes.body.data.order.organizerNetInCents).toBeNull();

    // 2. Ordinary paid order on the exact same $25 tier still returns $25 persisted pricing
    const paidOrder = await createOrderFixture({
      tierId: paidActiveTierId,
      totalInCents: 2845,
      unitPriceInCents: 2500,
      paymentProvider: PaymentProvider.STRIPE,
      paymentReference: `pi_scoped_${nanoid(10)}`,
      isComplimentary: false,
      withPaidAllocations: true,
    });
    const paidTicketId = paidOrder.tickets[0].id;
    const paidScopedToken = computeScopedTicketAccessToken({
      orderId: paidOrder.id,
      ticketId: paidTicketId,
      orderAccessToken: paidOrder.orderAccessToken!,
    });

    const paidRes = await request(app).get(
      `/api/orders/${paidOrder.orderNumber}?ticketId=${encodeURIComponent(paidTicketId)}&ticketAccess=${encodeURIComponent(paidScopedToken)}`
    );
    expect(paidRes.status).toBe(200);
    expect(paidRes.body.data.order.isComplimentary).toBe(false);
    expect(paidRes.body.data.order.totalInCents).toBe(2500);
    expect(paidRes.body.data.order.items[0].unitPriceInCents).toBe(2500);
    expect(paidRes.body.data.order.items[0].subtotalInCents).toBe(2500);

    // 3. Ordinary public free order on $0 tier returns $0 with isComplimentary=false
    const freeOrder = await createOrderFixture({
      tierId: freePublicTierId,
      totalInCents: 0,
      unitPriceInCents: 0,
      paymentProvider: PaymentProvider.FREE,
      isComplimentary: false,
      withZeroAllocations: true,
    });
    const freeTicketId = freeOrder.tickets[0].id;
    const freeScopedToken = computeScopedTicketAccessToken({
      orderId: freeOrder.id,
      ticketId: freeTicketId,
      orderAccessToken: freeOrder.orderAccessToken!,
    });

    const freeRes = await request(app).get(
      `/api/orders/${freeOrder.orderNumber}?ticketId=${encodeURIComponent(freeTicketId)}&ticketAccess=${encodeURIComponent(freeScopedToken)}`
    );
    expect(freeRes.status).toBe(200);
    expect(freeRes.body.data.order.isComplimentary).toBe(false);
    expect(freeRes.body.data.order.totalInCents).toBe(0);
    expect(freeRes.body.data.order.items[0].unitPriceInCents).toBe(0);
    expect(freeRes.body.data.order.items[0].subtotalInCents).toBe(0);
  });
});
