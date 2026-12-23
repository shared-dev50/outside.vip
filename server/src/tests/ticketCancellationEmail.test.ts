import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { nanoid } from 'nanoid';
import {
  EmailOutboxStatus,
  EmailOutboxType,
  EventCategory,
  EventStatus,
  OrderStatus,
  PaymentProvider,
  RefundInitiatorRole,
  Role,
  TicketStatus,
  TicketTierStatus,
} from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../db/prisma.js';
import { stripe } from '../lib/stripe.js';
import { initiateOrderTicketRefund } from '../modules/refunds/refund.service.js';
import { executeLocalFreeTicketCancellationInTx } from '../modules/refunds/refundAdmissionState.service.js';
import {
  buildTicketCancelledDedupeKey,
  buildTicketCancelledIdempotencyKey,
  claimPendingEmailOutboxBatch,
  dispatchEmailOutboxItemById,
  enqueueTicketCancelledEmail,
  processClaimedEmailOutboxItem,
} from '../modules/notifications/emailOutbox.service.js';
import {
  resetEmailServiceTestOptions,
  resetSentTicketCancelledEmails,
  sentTicketCancelledEmails,
  setEmailServiceTestOptions,
} from '../lib/email.service.js';

describe('Automatic Ticket Cancellation Emails (TICKET_CANCELLED via EmailOutbox + Resend)', () => {
  const runId = nanoid(6);
  let organizerUserId: string;
  let organizerToken: string;
  let eventId: string;
  let freeTierId: string;
  let vipTierId: string;
  const createdOrderIds: string[] = [];

  async function createFreeOrCompOrder(params: {
    isComplimentary?: boolean;
    customerName?: string;
    customerEmail?: string;
    tickets: Array<{
      ticketTierId: string;
      attendeeName: string;
      attendeeEmail: string;
    }>;
  }) {
    const orderNumber = `OUT-TC-${nanoid(8)}`;
    const orderAccessToken = `oat_secret_${nanoid(24)}`;
    const order = await prisma.order.create({
      data: {
        orderNumber,
        eventId,
        status: OrderStatus.COMPLETED,
        paymentProvider: PaymentProvider.FREE,
        customerName: params.customerName || 'Order Owner',
        customerEmail: params.customerEmail || 'owner@example.com',
        totalInCents: 0,
        currency: 'USD',
        isComplimentary: Boolean(params.isComplimentary),
        issuedByUserId: params.isComplimentary ? organizerUserId : null,
        orderAccessToken,
        idempotencyKey: `idem_tc_${nanoid(12)}`,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        tickets: {
          create: params.tickets.map((t) => ({
            ticketToken: `tkt_sec_${nanoid(24)}`,
            eventId,
            ticketTierId: t.ticketTierId,
            attendeeName: t.attendeeName,
            attendeeEmail: t.attendeeEmail,
            status: TicketStatus.ISSUED,
            allocatedGrossInCents: 0,
            allocatedPlatformFeeInCents: 0,
            allocatedServiceFeeInCents: 0,
            allocatedProcessingFeeInCents: 0,
            allocatedBuyerTotalInCents: 0,
          })),
        },
      },
      include: { tickets: { orderBy: { id: 'asc' } } },
    });
    createdOrderIds.push(order.id);
    return order;
  }

  beforeAll(async () => {
    const loginRes = await request(app).post('/api/auth/login').send({
      email: 'sol@outside.vip',
      password: 'Outside2026!',
    });
    expect(loginRes.status).toBe(200);
    organizerToken = loginRes.body.data.token;
    organizerUserId = loginRes.body.data.user.id;

    const startAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 4 * 60 * 60 * 1000);
    const event = await prisma.event.create({
      data: {
        organizerId: organizerUserId,
        slug: `ticket-cancel-email-${runId}`.toLowerCase(),
        title: `Sunset Sessions ${runId}`,
        description: 'Ticket cancellation notification test event',
        category: EventCategory.MUSIC,
        status: EventStatus.PUBLISHED,
        coverImageUrl: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7',
        venueName: 'Rooftop Terrace',
        venueAddress: '42 Horizon Ave',
        city: 'Miami',
        country: 'United States',
        startAt,
        endAt,
        timezone: 'America/New_York',
      },
    });
    eventId = event.id;

    const freeTier = await prisma.ticketTier.create({
      data: {
        eventId,
        name: 'General Admission (Free)',
        priceInCents: 0,
        currency: 'USD',
        totalCapacity: 50,
        soldQuantity: 10,
        status: TicketTierStatus.ACTIVE,
      },
    });
    freeTierId = freeTier.id;

    const vipTier = await prisma.ticketTier.create({
      data: {
        eventId,
        name: 'VIP Complimentary Pass',
        priceInCents: 7500,
        currency: 'USD',
        totalCapacity: 20,
        soldQuantity: 5,
        status: TicketTierStatus.ACTIVE,
      },
    });
    vipTierId = vipTier.id;
  });

  beforeEach(() => {
    resetSentTicketCancelledEmails();
    resetEmailServiceTestOptions();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetEmailServiceTestOptions();
  });

  afterAll(async () => {
    await prisma.emailOutbox.deleteMany({ where: { eventId } }).catch(() => {});
    if (createdOrderIds.length > 0) {
      await prisma.ticket.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => {});
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }).catch(() => {});
    }
    if (eventId) {
      await prisma.event.delete({ where: { id: eventId } }).catch(() => {});
    }
  });

  it('1. queues and dispatches a single-ticket cancellation email via EmailOutbox + Resend with no QR secrets or refund claims', async () => {
    const order = await createFreeOrCompOrder({
      isComplimentary: true,
      customerName: 'Maya Guest',
      customerEmail: 'maya@example.com',
      tickets: [
        {
          ticketTierId: vipTierId,
          attendeeName: 'Maya Guest',
          attendeeEmail: 'maya@example.com',
        },
      ],
    });

    const stripeRefundSpy = vi.spyOn(stripe.refunds, 'create');
    const res = await request(app)
      .post(`/api/organizer/orders/${order.id}/refunds`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({
        ticketIds: [order.tickets[0].id],
        reason: 'Duplicate complimentary pass issued in error',
        restoreInventory: true,
        confirm: true,
      });

    expect(res.status).toBe(200);
    expect(res.body.data.mode).toBe('FREE_LOCAL_CANCELLED');
    expect(stripeRefundSpy).not.toHaveBeenCalled();

    const expectedDedupeKey = buildTicketCancelledDedupeKey(
      order.id,
      'maya@example.com',
      [order.tickets[0].id]
    );
    const outbox = await prisma.emailOutbox.findUniqueOrThrow({
      where: { dedupeKey: expectedDedupeKey },
    });
    expect(outbox.type).toBe(EmailOutboxType.TICKET_CANCELLED);
    expect(outbox.recipientEmail).toBe('maya@example.com');
    expect(outbox.orderId).toBe(order.id);
    expect(outbox.eventId).toBe(eventId);
    expect(outbox.idempotencyKey).toBe(
      buildTicketCancelledIdempotencyKey(order.id, 'maya@example.com', [order.tickets[0].id])
    );

    // Snapshot must NEVER contain QR tokens or orderAccessToken
    const snapshotJson = JSON.stringify(outbox.contentSnapshot);
    expect(snapshotJson).not.toContain(order.tickets[0].ticketToken);
    expect(snapshotJson).not.toContain(order.orderAccessToken!);

    // Dispatch through Resend (mocked HTTP) to verify Resend call & idempotency header
    const prevKey = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = 're_test_ticket_cancel_1';
    setEmailServiceTestOptions({ useResendInTest: true });
    const captured: Array<{ headers: Record<string, string>; body: any }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers as any).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      captured.push({ headers, body: JSON.parse(String(init?.body || '{}')) });
      return new Response(JSON.stringify({ id: 'resend_tc_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    try {
      const outcome = await dispatchEmailOutboxItemById(outbox.id);
      expect(outcome).toBe('accepted');
      expect(captured).toHaveLength(1);
      expect(captured[0].headers['idempotency-key']).toBe(outbox.idempotencyKey);

      const sent = captured[0].body;
      expect(sent.to).toEqual(['maya@example.com']);
      expect(sent.subject).toBe(`Your ticket for Sunset Sessions ${runId} has been cancelled`);
      expect(sent.text).toContain('Hi Maya Guest');
      expect(sent.text).toContain(`Sunset Sessions ${runId}`);
      expect(sent.text).toContain('VIP Complimentary Pass');
      expect(sent.text).toContain('Quantity cancelled: 1');
      expect(sent.text).toContain(`#${order.orderNumber}`);
      expect(sent.text).toContain('Duplicate complimentary pass issued in error');
      expect(sent.text).toContain('All tickets in this order have been cancelled.');
      expect(sent.text).toContain('The cancelled ticket is no longer valid for admission.');
      // Must NOT include secrets or imply a refund was issued
      expect(sent.text).not.toContain(order.tickets[0].ticketToken);
      expect(sent.text).not.toContain(order.orderAccessToken!);
      expect(sent.text.toLowerCase()).not.toContain('refund');
      expect(sent.html.toLowerCase()).not.toContain('refund');

      const finalOutbox = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
      expect(finalOutbox.status).toBe(EmailOutboxStatus.SENT);
      expect(finalOutbox.provider).toBe('resend');
      expect(finalOutbox.providerMessageId).toBe('resend_tc_1');
    } finally {
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
    }
  });

  it('2. partial cancellation identifies only cancelled tickets and states remaining active tickets remain valid', async () => {
    const order = await createFreeOrCompOrder({
      isComplimentary: false,
      customerName: 'Jordan Partial',
      customerEmail: 'jordan@example.com',
      tickets: [
        { ticketTierId: freeTierId, attendeeName: 'Jordan Partial', attendeeEmail: 'jordan@example.com' },
        { ticketTierId: freeTierId, attendeeName: 'Jordan Partial', attendeeEmail: 'jordan@example.com' },
      ],
    });

    const cancelRes = await initiateOrderTicketRefund(
      order.id,
      { userId: organizerUserId, role: Role.ORGANIZER },
      {
        ticketIds: [order.tickets[0].id],
        reason: 'Guest reduced party size',
        restoreInventory: true,
        confirm: true,
      }
    );
    expect(cancelRes.mode).toBe('FREE_LOCAL_CANCELLED');

    const outboxRows = await prisma.emailOutbox.findMany({
      where: { orderId: order.id, type: EmailOutboxType.TICKET_CANCELLED },
    });
    expect(outboxRows).toHaveLength(1);

    await dispatchEmailOutboxItemById(outboxRows[0].id);
    expect(sentTicketCancelledEmails).toHaveLength(1);
    const email = sentTicketCancelledEmails[0];
    expect(email.to).toBe('jordan@example.com');
    expect(email.cancelledQuantity).toBe(1);
    expect(email.isPartialCancellation).toBe(true);
    expect(email.text).toContain('Quantity cancelled: 1');
    expect(email.text).toContain('Any other active tickets in your order remain valid.');
    expect(email.text).not.toContain('All tickets in this order have been cancelled.');

    // Sibling ticket stays ISSUED
    const sibling = await prisma.ticket.findUniqueOrThrow({ where: { id: order.tickets[1].id } });
    expect(sibling.status).toBe(TicketStatus.ISSUED);
  });

  it('3 & 4. full cancellation of multiple tickets for the same recipient sends one grouped full-cancellation email', async () => {
    const order = await createFreeOrCompOrder({
      isComplimentary: true,
      customerName: 'Sam Multi',
      customerEmail: 'sam.multi@example.com',
      tickets: [
        { ticketTierId: vipTierId, attendeeName: 'Sam Multi', attendeeEmail: 'SAM.MULTI@EXAMPLE.COM' },
        { ticketTierId: vipTierId, attendeeName: 'Sam Multi', attendeeEmail: '  sam.multi@example.com ' },
        { ticketTierId: freeTierId, attendeeName: 'Sam Multi', attendeeEmail: 'sam.multi@example.com' },
      ],
    });

    const cancelRes = await initiateOrderTicketRefund(
      order.id,
      { userId: organizerUserId, role: Role.ORGANIZER },
      {
        ticketIds: order.tickets.map((t) => t.id),
        reason: 'Full complimentary group revoked',
        restoreInventory: true,
        confirm: true,
      }
    );
    expect(cancelRes.mode).toBe('FREE_LOCAL_CANCELLED');

    const outboxRows = await prisma.emailOutbox.findMany({
      where: { orderId: order.id, type: EmailOutboxType.TICKET_CANCELLED },
    });
    // Exactly ONE grouped email for all 3 tickets belonging to the same recipient!
    expect(outboxRows).toHaveLength(1);

    await dispatchEmailOutboxItemById(outboxRows[0].id);
    expect(sentTicketCancelledEmails).toHaveLength(1);
    const email = sentTicketCancelledEmails[0];
    expect(email.to).toBe('sam.multi@example.com');
    expect(email.cancelledQuantity).toBe(3);
    expect(email.isPartialCancellation).toBe(false);
    expect(email.subject).toBe(`Your tickets for Sunset Sessions ${runId} have been cancelled`);
    expect(email.text).toContain('Quantity cancelled: 3');
    expect(email.text).toContain('General Admission (Free) (x1)');
    expect(email.text).toContain('VIP Complimentary Pass (x2)');
    expect(email.text).toContain('All tickets in this order have been cancelled.');
    expect(email.text).not.toContain('Any other active tickets in your order remain valid.');
  });

  it('5. notifies only affected attendee emails separately when an order contains distinct attendee emails', async () => {
    const order = await createFreeOrCompOrder({
      isComplimentary: true,
      customerName: 'Order Buyer',
      customerEmail: 'buyer@example.com',
      tickets: [
        { ticketTierId: vipTierId, attendeeName: 'Alice Guest', attendeeEmail: 'alice@example.com' },
        { ticketTierId: vipTierId, attendeeName: 'Bob Guest', attendeeEmail: 'bob@example.com' },
        { ticketTierId: freeTierId, attendeeName: 'Carol Active', attendeeEmail: 'carol@example.com' },
      ],
    });

    // Cancel Alice's and Bob's tickets; leave Carol's ticket active
    await initiateOrderTicketRefund(
      order.id,
      { userId: organizerUserId, role: Role.ORGANIZER },
      {
        ticketIds: [order.tickets[0].id, order.tickets[1].id],
        reason: 'Guest list adjustment',
        restoreInventory: false,
        confirm: true,
      }
    );

    const outboxRows = await prisma.emailOutbox.findMany({
      where: { orderId: order.id, type: EmailOutboxType.TICKET_CANCELLED },
      orderBy: { recipientEmail: 'asc' },
    });
    expect(outboxRows.map((r) => r.recipientEmail)).toEqual([
      'alice@example.com',
      'bob@example.com',
    ]);

    for (const row of outboxRows) {
      await dispatchEmailOutboxItemById(row.id);
    }

    expect(sentTicketCancelledEmails).toHaveLength(2);
    const aliceEmail = sentTicketCancelledEmails.find((e) => e.to === 'alice@example.com')!;
    const bobEmail = sentTicketCancelledEmails.find((e) => e.to === 'bob@example.com')!;
    const carolEmail = sentTicketCancelledEmails.find((e) => e.to === 'carol@example.com');

    expect(carolEmail).toBeUndefined();
    expect(aliceEmail.text).toContain('Hi Alice Guest');
    expect(aliceEmail.text).toContain('Quantity cancelled: 1');
    expect(aliceEmail.text).toContain('All of your tickets in this order have been cancelled.');
    expect(bobEmail.text).toContain('Hi Bob Guest');
    expect(bobEmail.text).toContain('Quantity cancelled: 1');
  });

  it('6. creates no EmailOutbox record when the cancellation transaction fails and rolls back', async () => {
    const order = await createFreeOrCompOrder({
      isComplimentary: true,
      customerName: 'Rollback Guest',
      customerEmail: 'rollback.tc@example.com',
      tickets: [
        { ticketTierId: vipTierId, attendeeName: 'Rollback Guest', attendeeEmail: 'rollback.tc@example.com' },
      ],
    });

    await expect(
      prisma.$transaction(async (tx) => {
        await executeLocalFreeTicketCancellationInTx(tx, {
          orderId: order.id,
          ticketIds: [order.tickets[0].id],
          initiatorRole: RefundInitiatorRole.ORGANIZER,
          initiatedByUserId: organizerUserId,
          reason: 'Should roll back',
          restoreInventory: true,
        });
        throw new Error('Simulated post-cancellation tx failure');
      })
    ).rejects.toThrow(/Simulated post-cancellation tx failure/);

    const outboxRows = await prisma.emailOutbox.findMany({
      where: { orderId: order.id, type: EmailOutboxType.TICKET_CANCELLED },
    });
    expect(outboxRows).toHaveLength(0);

    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: order.tickets[0].id } });
    expect(ticket.status).toBe(TicketStatus.ISSUED);
  });

  it('7. email dispatch failure does not roll back ticket cancellation and retries cleanly via EmailOutbox', async () => {
    const order = await createFreeOrCompOrder({
      isComplimentary: true,
      customerName: 'Retry Cancel Guest',
      customerEmail: 'retry.tc@example.com',
      tickets: [
        { ticketTierId: vipTierId, attendeeName: 'Retry Cancel Guest', attendeeEmail: 'retry.tc@example.com' },
      ],
    });

    const cancelRes = await initiateOrderTicketRefund(
      order.id,
      { userId: organizerUserId, role: Role.ORGANIZER },
      {
        ticketIds: [order.tickets[0].id],
        reason: 'Pass invalidated',
        restoreInventory: true,
        confirm: true,
      }
    );
    expect(cancelRes.mode).toBe('FREE_LOCAL_CANCELLED');

    const outbox = await prisma.emailOutbox.findFirstOrThrow({
      where: { orderId: order.id, type: EmailOutboxType.TICKET_CANCELLED },
    });

    const prevKey = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = 're_test_ticket_cancel_retry';
    setEmailServiceTestOptions({ useResendInTest: true });

    let callCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ message: 'Transient Resend 503' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'resend_tc_retry_ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    try {
      const firstOutcome = await dispatchEmailOutboxItemById(outbox.id);
      expect(firstOutcome).toBe('retried');

      // Ticket MUST remain CANCELLED despite email dispatch failure
      const cancelledTicket = await prisma.ticket.findUniqueOrThrow({
        where: { id: order.tickets[0].id },
      });
      expect(cancelledTicket.status).toBe(TicketStatus.CANCELLED);

      const pendingRetry = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
      expect(pendingRetry.status).toBe(EmailOutboxStatus.PENDING);

      // Retry succeeds on second attempt
      await prisma.emailOutbox.update({
        where: { id: outbox.id },
        data: {
          nextAttemptAt: new Date('2000-01-01T00:00:00.000Z'),
          createdAt: new Date('2000-01-01T00:00:00.000Z'),
        },
      });
      const batch = await claimPendingEmailOutboxBatch({ batchSize: 1 });
      expect(batch.claimed[0].id).toBe(outbox.id);
      const retryOutcome = await processClaimedEmailOutboxItem(batch.claimed[0], batch.workerId);
      expect(retryOutcome).toBe('accepted');

      const finalOutbox = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
      expect(finalOutbox.status).toBe(EmailOutboxStatus.SENT);
      expect(finalOutbox.providerMessageId).toBe('resend_tc_retry_ok');
    } finally {
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
    }
  });

  it('8. repeated cancellation requests and duplicate outbox enqueues do not create duplicate notifications', async () => {
    const order = await createFreeOrCompOrder({
      isComplimentary: true,
      customerName: 'Idempotent Guest',
      customerEmail: 'idem.tc@example.com',
      tickets: [
        { ticketTierId: vipTierId, attendeeName: 'Idempotent Guest', attendeeEmail: 'idem.tc@example.com' },
      ],
    });

    // First cancellation succeeds and creates 1 outbox record
    await initiateOrderTicketRefund(
      order.id,
      { userId: organizerUserId, role: Role.ORGANIZER },
      {
        ticketIds: [order.tickets[0].id],
        reason: 'Cancelled once',
        restoreInventory: true,
        confirm: true,
      }
    );

    // Second cancellation attempt for the same already-cancelled ticket is rejected (409/400)
    await expect(
      initiateOrderTicketRefund(
        order.id,
        { userId: organizerUserId, role: Role.ORGANIZER },
        {
          ticketIds: [order.tickets[0].id],
          reason: 'Cancelled twice',
          restoreInventory: true,
          confirm: true,
        }
      )
    ).rejects.toThrow(/status CANCELLED|already cancelled/i);

    // Direct duplicate enqueue with same deterministic dedupeKey skips cleanly
    const dupEnqueue = await enqueueTicketCancelledEmail(prisma, {
      eventId,
      orderId: order.id,
      recipientEmail: 'IDEM.TC@EXAMPLE.COM',
      cancelledTicketIds: [order.tickets[0].id],
      snapshot: {
        orderNumber: order.orderNumber,
        recipientName: 'Idempotent Guest',
        eventTitle: `Sunset Sessions ${runId}`,
        eventStartAtIso: null,
        eventTimezone: null,
        venueName: null,
        cancelledQuantity: 1,
        isPartialCancellation: false,
        recipientRemainingActiveCount: 0,
        orderRemainingActiveCount: 0,
        isComplimentary: true,
        cancellationReason: 'Cancelled once',
        cancelledAtIso: new Date().toISOString(),
        items: [{ tierName: 'VIP Complimentary Pass', quantity: 1 }],
      },
    });
    expect(dupEnqueue.enqueued).toBe(false);

    const outboxRows = await prisma.emailOutbox.findMany({
      where: { orderId: order.id, type: EmailOutboxType.TICKET_CANCELLED },
    });
    expect(outboxRows).toHaveLength(1);
  });
});
