import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Stripe from 'stripe';
import {
  EventStatus,
  LedgerBalanceType,
  LedgerEntryType,
  OrderStatus,
  PaymentProvider,
  Role,
  TransferStatus,
} from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { stripe } from '../lib/stripe.js';
import { BadRequestError } from '../utils/errors.js';
import {
  computeOpenDisputeHoldSummary,
  computeOpenDisputeSummaryFromEntries,
  getOrganizerFinancialSummary,
  reconcileOrganizerFinance,
  recordDisputeLedger,
} from '../modules/finance/ledger.service.js';
import { executeWithdrawal } from '../modules/finance/transfer.service.js';
import { processStripeWebhookEvent } from '../modules/webhooks/webhook.service.js';

describe('SEC-03: Stripe Dispute Liability & Withdrawal Protection (Unit Suite)', () => {
  const ORG_A = 'org_sec03_A';
  const ORG_B = 'org_sec03_B';
  const EVT_A = 'evt_sec03_A';
  const ORD_A1 = 'ord_sec03_A1';
  const CH_A1 = 'ch_sec03_A1';
  const DP_A1 = 'dp_sec03_A1';

  const origStripeKey = process.env.STRIPE_SECRET_KEY;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.STRIPE_SECRET_KEY = 'sk_test_sec03_unit_key';
  });

  afterEach(() => {
    process.env.STRIPE_SECRET_KEY = origStripeKey;
    vi.restoreAllMocks();
  });

  function createInMemoryDisputeStore(initialAvailableByOrg: Record<string, number>) {
    const balances = new Map<string, { id: string; userId: string; currency: string; pendingBalanceInCents: number; availableBalanceInCents: number; transferredBalanceInCents: number; createdAt: Date; updatedAt: Date }>();
    for (const [uid, avail] of Object.entries(initialAvailableByOrg)) {
      balances.set(uid, {
        id: `bal_${uid}`,
        userId: uid,
        currency: 'USD',
        pendingBalanceInCents: 0,
        availableBalanceInCents: avail,
        transferredBalanceInCents: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    const ledgerEntries: any[] = [];
    for (const [uid, avail] of Object.entries(initialAvailableByOrg)) {
      if (avail > 0) {
        ledgerEntries.push({
          id: `le_init_${uid}`,
          organizerId: uid,
          eventId: EVT_A,
          orderId: ORD_A1,
          type: LedgerEntryType.TICKET_SALE_CLEARED,
          balanceType: LedgerBalanceType.AVAILABLE,
          amountInCents: avail,
          currency: 'USD',
          stripeReferenceId: CH_A1,
          description: 'Cleared ticket sale',
          metadata: {},
          createdAt: new Date('2026-11-29T10:00:00Z'),
        });
      }
    }

    const orders: Record<string, any> = {
      [ORD_A1]: {
        id: ORD_A1,
        orderNumber: 'OUT-SEC03-A1',
        eventId: EVT_A,
        status: OrderStatus.COMPLETED,
        totalInCents: 2394,
        organizerNetInCents: 2000,
        currency: 'USD',
        stripeSettledChargeId: CH_A1,
        stripeSettlementStatus: 'SETTLED',
        event: { id: EVT_A, organizerId: ORG_A },
      },
    };

    const transfers: any[] = [];
    const processedEvents = new Set<string>();
    const lockEvents: string[] = [];

    const makeTx = () => ({
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
        const sql = strings.join('?');
        if (sql.includes('FROM "Order"') && sql.includes('FOR UPDATE')) {
          lockEvents.push(`ORDER_FOR_UPDATE:${values[0]}`);
          return orders[values[0]] ? [{ id: values[0] }] : [];
        }
        if (sql.includes('FROM "Event"') && sql.includes('FOR SHARE')) {
          lockEvents.push(`EVENT_FOR_SHARE:${values[0]}`);
          return [{ id: EVT_A }];
        }
        if (sql.includes('FROM "OrganizerTransfer"') && sql.includes('FOR UPDATE')) {
          const tid = values[0];
          const found = transfers.find((t) => t.id === tid);
          return found ? [{ ...found }] : [];
        }
        if (sql.includes('FROM "OrganizerBalance"') && sql.includes('FOR UPDATE')) {
          const uid = values[0];
          lockEvents.push(`ORG_BALANCE_FOR_UPDATE:${uid}`);
          const b = balances.get(uid);
          return b ? [{ ...b }] : [];
        }
        return [];
      }),
      order: {
        findUnique: vi.fn(async ({ where }: any) => orders[where.id] ?? null),
        findFirst: vi.fn(async () => null),
        update: vi.fn(async () => ({})),
      },
      organizerBalance: {
        findUnique: vi.fn(async ({ where }: any) => balances.get(where.userId) ?? null),
        update: vi.fn(async ({ where, data }: any) => {
          const bal = balances.get(where.userId)!;
          if (data.availableBalanceInCents?.decrement) {
            bal.availableBalanceInCents -= data.availableBalanceInCents.decrement;
          }
          if (data.availableBalanceInCents?.increment) {
            bal.availableBalanceInCents += data.availableBalanceInCents.increment;
          }
          if (data.transferredBalanceInCents?.increment) {
            bal.transferredBalanceInCents += data.transferredBalanceInCents.increment;
          }
          bal.updatedAt = new Date();
          return { ...bal };
        }),
      },
      organizerTransfer: {
        create: vi.fn(async ({ data }: any) => {
          const rec = {
            id: `otf_${transfers.length + 1}`,
            ...data,
            reversedAmountInCents: 0,
            stripeTransferId: null,
            reconciliationRequired: false,
            createdAt: new Date(),
          };
          transfers.push(rec);
          return rec;
        }),
        findUnique: vi.fn(async ({ where }: any) => {
          const found = transfers.find((t) => t.id === where.id);
          return found ? { ...found } : null;
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const found = transfers.find((t) => t.id === where.id)!;
          Object.assign(found, data);
          return { ...found };
        }),
      },
      event: {
        findMany: vi.fn(async () => []),
      },
      adminAuditLog: {
        _rows: [] as any[],
        findFirst: vi.fn(async ({ where }: any) => {
          return (
            (makeTx as any)._auditRows?.find(
              (r: any) =>
                r.action === where.action &&
                r.targetType === where.targetType &&
                r.targetId === where.targetId
            ) ?? null
          );
        }),
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `audit_${Date.now()}_${Math.random()}`, createdAt: new Date(), ...data };
          if (!(makeTx as any)._auditRows) (makeTx as any)._auditRows = [];
          (makeTx as any)._auditRows.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const row = ((makeTx as any)._auditRows || []).find((r: any) => r.id === where.id);
          if (row) Object.assign(row, data);
          return row;
        }),
      },
      financialLedgerEntry: {
        findFirst: vi.fn(async ({ where }: any) => {
          return (
            ledgerEntries.find((e) => {
              if (where.stripeReferenceId && e.stripeReferenceId !== where.stripeReferenceId) return false;
              if (where.orderId && e.orderId !== where.orderId) return false;
              if (where.type?.in && !where.type.in.includes(e.type)) return false;
              if (typeof where.type === 'string' && e.type !== where.type) return false;
              return true;
            }) ?? null
          );
        }),
        findMany: vi.fn(async ({ where }: any) => {
          return ledgerEntries.filter((e) => {
            if (where?.organizerId && e.organizerId !== where.organizerId) return false;
            if (where?.orderId && e.orderId !== where.orderId) return false;
            if (where?.stripeReferenceId && e.stripeReferenceId !== where.stripeReferenceId) return false;
            if (where?.balanceType?.in && !where.balanceType.in.includes(e.balanceType)) return false;
            if (typeof where?.balanceType === 'string' && e.balanceType !== where.balanceType) return false;
            if (where?.type?.in && !where.type.in.includes(e.type)) return false;
            return true;
          });
        }),
        create: vi.fn(async ({ data }: any) => {
          const row = {
            id: `le_${ledgerEntries.length + 1}`,
            createdAt: new Date(),
            ...data,
          };
          ledgerEntries.push(row);
          return row;
        }),
      },
      processedWebhookEvent: {
        findUnique: vi.fn(async ({ where }: any) =>
          processedEvents.has(where.eventId) ? { id: where.eventId } : null
        ),
        create: vi.fn(async ({ data }: any) => {
          processedEvents.add(data.eventId);
          return { id: data.eventId };
        }),
      },
    });

    return { balances, ledgerEntries, orders, transfers, lockEvents, processedEvents, makeTx };
  }

  it('1-3. opening a dispute creates non-zero hold under balance lock, deduplicates replays, and updates open liability without double counting', async () => {
    const store = createInMemoryDisputeStore({ [ORG_A]: 5000 });
    const tx = store.makeTx();

    // 1. Open partial dispute ($11.97 of $23.94 gross -> $10.00 = 1000 cents organizer share)
    await recordDisputeLedger(tx as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 1197,
      currency: 'USD',
      status: 'needs_response',
      reason: 'fraudulent',
    });

    expect(store.lockEvents).toContain(`EVENT_FOR_SHARE:${EVT_A}`);
    expect(store.lockEvents).toContain(`ORDER_FOR_UPDATE:${ORD_A1}`);
    expect(store.lockEvents).toContain(`ORG_BALANCE_FOR_UPDATE:${ORG_A}`);
    const evtIdx = store.lockEvents.indexOf(`EVENT_FOR_SHARE:${EVT_A}`);
    const orderIdx = store.lockEvents.indexOf(`ORDER_FOR_UPDATE:${ORD_A1}`);
    const balIdx = store.lockEvents.indexOf(`ORG_BALANCE_FOR_UPDATE:${ORG_A}`);
    expect(evtIdx).toBeLessThan(orderIdx);
    expect(orderIdx).toBeLessThan(balIdx);

    const holdRows1 = store.ledgerEntries.filter((e) => e.type === LedgerEntryType.DISPUTE_HOLD);
    expect(holdRows1).toHaveLength(1);
    expect(holdRows1[0].amountInCents).toBe(-1000);
    expect(holdRows1[0].organizerId).toBe(ORG_A);
    expect(holdRows1[0].orderId).toBe(ORD_A1);

    // 2. Duplicate delivery with same status/amount creates ZERO extra rows or liability
    await recordDisputeLedger(tx as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 1197,
      currency: 'USD',
      status: 'needs_response',
      reason: 'fraudulent',
    });
    expect(store.ledgerEntries.filter((e) => e.type === LedgerEntryType.DISPUTE_HOLD)).toHaveLength(1);

    // Status update to under_review with same amount also creates ZERO extra rows
    await recordDisputeLedger(tx as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 1197,
      currency: 'USD',
      status: 'under_review',
      reason: 'fraudulent',
    });
    expect(store.ledgerEntries.filter((e) => e.type === LedgerEntryType.DISPUTE_HOLD)).toHaveLength(1);

    // 3. Updating open dispute amount to full ($23.94 -> 2000 cents liability) records ONLY +1000 delta (-1000)
    await recordDisputeLedger(tx as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 2394,
      currency: 'USD',
      status: 'under_review',
      reason: 'fraudulent',
    });

    const summaryAfterUpdate = await computeOpenDisputeHoldSummary(tx as any, ORG_A);
    expect(summaryAfterUpdate.totalOpenDisputeHoldInCents).toBe(2000);

    // Legacy pre-SEC-03 hold row with amountInCents=0 still computes hold safely until closed
    const legacySummary = computeOpenDisputeSummaryFromEntries([
      {
        type: LedgerEntryType.DISPUTE_HOLD,
        amountInCents: 0,
        stripeReferenceId: 'dp_legacy_zero',
        eventId: EVT_A,
        metadata: { organizerLiabilityInCents: 1500 },
      },
    ]);
    expect(legacySummary.totalOpenDisputeHoldInCents).toBe(1500);
  });

  it('4 & 5. winning (or warning_closed) releases the exact hold cleanly and losing transitions hold into RECOVERABLE liability without double-counting', async () => {
    const storeWin = createInMemoryDisputeStore({ [ORG_A]: 5000 });
    const txWin = storeWin.makeTx();

    await recordDisputeLedger(txWin as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 2394,
      currency: 'USD',
      status: 'needs_response',
    });
    expect((await computeOpenDisputeHoldSummary(txWin as any, ORG_A)).totalOpenDisputeHoldInCents).toBe(2000);

    await recordDisputeLedger(txWin as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 2394,
      currency: 'USD',
      status: 'won',
    });

    const wonEntry = storeWin.ledgerEntries.find((e) => e.type === LedgerEntryType.DISPUTE_WON);
    expect(wonEntry?.amountInCents).toBe(2000);
    expect((await computeOpenDisputeHoldSummary(txWin as any, ORG_A)).totalOpenDisputeHoldInCents).toBe(0);

    // Reconciliation remains exact after win (contingent DISPUTE_HOLD + DISPUTE_WON don't corrupt cash AVAILABLE sum)
    vi.spyOn(prisma.organizerBalance, 'findUnique').mockResolvedValueOnce(storeWin.balances.get(ORG_A) as any);
    vi.spyOn(prisma.financialLedgerEntry, 'findMany').mockResolvedValueOnce(
      storeWin.ledgerEntries as any
    );
    const recAfterWin = await reconcileOrganizerFinance(ORG_A);
    expect(recAfterWin.isReconciled).toBe(true);
    expect(recAfterWin.ledgerTotals.disputeHoldInCents).toBe(0);

    // Loss transition: open hold closes and converts cleanly to DISPUTE_LOST RECOVERABLE (-2000), not double-counted
    const storeLose = createInMemoryDisputeStore({ [ORG_A]: 5000 });
    const txLose = storeLose.makeTx();

    await recordDisputeLedger(txLose as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 2394,
      currency: 'USD',
      status: 'needs_response',
    });
    await recordDisputeLedger(txLose as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 2394,
      currency: 'USD',
      status: 'lost',
    });

    expect((await computeOpenDisputeHoldSummary(txLose as any, ORG_A)).totalOpenDisputeHoldInCents).toBe(0);
    const lostEntry = storeLose.ledgerEntries.find((e) => e.type === LedgerEntryType.DISPUTE_LOST);
    expect(lostEntry?.balanceType).toBe(LedgerBalanceType.RECOVERABLE);
    expect(lostEntry?.amountInCents).toBe(-2000);

    // Only 2000 recoverable deducted (out of 5000 available -> 3000 netAvailable)
    vi.spyOn(prisma.organizerBalance, 'findUnique').mockResolvedValueOnce(storeLose.balances.get(ORG_A) as any);
    vi.spyOn(prisma.event, 'findMany').mockResolvedValueOnce([]);
    vi.spyOn(prisma.financialLedgerEntry, 'findMany').mockImplementation(
      txLose.financialLedgerEntry.findMany as any
    );
    const summaryLost = await getOrganizerFinancialSummary(ORG_A);
    expect(summaryLost.recoverableInCents).toBe(2000);
    expect(summaryLost.disputeHoldInCents).toBe(0);
    expect(summaryLost.netAvailableInCents).toBe(3000);
  });

  it('6, 7 & 10. withdrawable balance excludes open dispute liability, executeWithdrawal blocks over-withdrawal and restores access when dispute is won', async () => {
    const store = createInMemoryDisputeStore({ [ORG_A]: 5000 });
    const tx = store.makeTx();

    await recordDisputeLedger(tx as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 2394,
      currency: 'USD',
      status: 'needs_response',
    });

    // Summary reflects 2000 hold -> netAvailableInCents = 3000
    vi.spyOn(prisma.organizerBalance, 'findUnique').mockResolvedValueOnce(store.balances.get(ORG_A) as any);
    vi.spyOn(prisma.event, 'findMany').mockResolvedValueOnce([]);
    vi.spyOn(prisma.financialLedgerEntry, 'findMany').mockImplementation(
      tx.financialLedgerEntry.findMany as any
    );
    const summaryOpen = await getOrganizerFinancialSummary(ORG_A);
    expect(summaryOpen.availableInCents).toBe(5000);
    expect(summaryOpen.disputeHoldInCents).toBe(2000);
    expect(summaryOpen.netAvailableInCents).toBe(3000);

    // Mock organizer Connect readiness + withdrawal transaction
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      id: ORG_A,
      email: 'orga@outside.vip',
      name: 'Org A',
      stripeAccountId: 'acct_org_a',
      stripeAccountCountry: 'US',
      role: Role.ORGANIZER,
    } as any);
    vi.spyOn(stripe.accounts, 'retrieve').mockResolvedValue({
      id: 'acct_org_a',
      country: 'US',
      default_currency: 'usd',
      charges_enabled: true,
      payouts_enabled: true,
      capabilities: { transfers: 'active' },
      requirements: { past_due: [], disabled_reason: null },
    } as any);
    vi.spyOn(prisma.organizerTransfer, 'findUnique').mockResolvedValue(null);

    // 7. Requesting $35.00 (3500 > 3000 netAvailable) MUST fail inside tx
    vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(store.makeTx()));
    await expect(
      executeWithdrawal({
        userId: ORG_A,
        amountInCents: 3500,
        idempotencyKey: 'wd_blocked_by_dispute',
      })
    ).rejects.toThrow(/Insufficient available balance.*dispute/i);
    expect(store.balances.get(ORG_A)?.availableBalanceInCents).toBe(5000);

    // 10. Non-held uncontested portion ($30.00 = 3000 cents) IS withdrawable normally
    vi.spyOn(prisma.organizerTransfer, 'update').mockImplementation(async ({ where, data }: any) => {
      const found = store.transfers.find((t) => t.id === where.id)!;
      Object.assign(found, data);
      return { ...found };
    });
    vi.spyOn(prisma, '$transaction')
      .mockImplementationOnce(async (cb: any) => cb(store.makeTx()))
      .mockImplementationOnce(async (cb: any) => cb(store.makeTx()));
    vi.spyOn(stripe.transfers, 'create').mockResolvedValueOnce({
      id: 'tr_ok_partial_1',
      amount: 3000,
      currency: 'usd',
      destination: 'acct_org_a',
    } as any);

    const okPartial = await executeWithdrawal({
      userId: ORG_A,
      amountInCents: 3000,
      idempotencyKey: 'wd_ok_unheld',
    });
    expect(okPartial.status).toBe(TransferStatus.SUCCEEDED);
    expect(store.balances.get(ORG_A)?.availableBalanceInCents).toBe(2000);

    // 4 again: dispute won -> remaining $20.00 unlocks for withdrawal
    await recordDisputeLedger(tx as any, {
      stripeDisputeId: DP_A1,
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 2394,
      currency: 'USD',
      status: 'won',
    });
    vi.spyOn(prisma, '$transaction')
      .mockImplementationOnce(async (cb: any) => cb(store.makeTx()))
      .mockImplementationOnce(async (cb: any) => cb(store.makeTx()));
    vi.spyOn(stripe.transfers, 'create').mockResolvedValueOnce({
      id: 'tr_ok_after_win',
      amount: 2000,
      currency: 'usd',
      destination: 'acct_org_a',
    } as any);

    const okAfterWin = await executeWithdrawal({
      userId: ORG_A,
      amountInCents: 2000,
      idempotencyKey: 'wd_ok_after_win',
    });
    expect(okAfterWin.status).toBe(TransferStatus.SUCCEEDED);
    expect(store.balances.get(ORG_A)?.availableBalanceInCents).toBe(0);
  });

  it('9. prevents disputes belonging to another organizer, malformed amounts, or currency mismatches from affecting wrong balance', async () => {
    const store = createInMemoryDisputeStore({ [ORG_A]: 5000, [ORG_B]: 9000 });

    // Organizer B's charge disputed -> must NEVER reduce Organizer A's balance
    const ordB = 'ord_sec03_B1';
    const chB = 'ch_sec03_B1';
    store.orders[ordB] = {
      id: ordB,
      orderNumber: 'OUT-B1',
      eventId: 'evt_B',
      status: OrderStatus.COMPLETED,
      totalInCents: 4000,
      organizerNetInCents: 4000,
      currency: 'USD',
      stripeSettledChargeId: chB,
      event: { id: 'evt_B', organizerId: ORG_B },
    };

    const tx = store.makeTx();
    await recordDisputeLedger(tx as any, {
      stripeDisputeId: 'dp_org_b_1',
      stripeChargeId: chB,
      orderId: ordB,
      amountInCents: 4000,
      currency: 'USD',
      status: 'needs_response',
    });

    expect((await computeOpenDisputeHoldSummary(tx as any, ORG_A)).totalOpenDisputeHoldInCents).toBe(0);
    expect((await computeOpenDisputeHoldSummary(tx as any, ORG_B)).totalOpenDisputeHoldInCents).toBe(4000);

    // Cross-organizer mismatch: ORD_A1 belongs to ORG_A while charge belongs to ORG_B -> rejected
    store.ledgerEntries.push({
      id: 'le_cross_ch',
      organizerId: ORG_B,
      eventId: 'evt_B',
      orderId: ordB,
      type: LedgerEntryType.TICKET_SALE_CLEARED,
      balanceType: LedgerBalanceType.AVAILABLE,
      amountInCents: 4000,
      currency: 'USD',
      stripeReferenceId: 'ch_mismatch_org',
    });
    await expect(
      recordDisputeLedger(tx as any, {
        stripeDisputeId: 'dp_mismatch_1',
        stripeChargeId: 'ch_mismatch_org',
        orderId: ORD_A1,
        amountInCents: 1000,
        currency: 'USD',
        status: 'needs_response',
      })
    ).rejects.toMatchObject({ code: 'DISPUTE_OWNERSHIP_MISMATCH' });

    // Malformed / non-positive open dispute amount -> rejected
    await expect(
      recordDisputeLedger(tx as any, {
        stripeDisputeId: 'dp_invalid_amt',
        stripeChargeId: CH_A1,
        orderId: ORD_A1,
        amountInCents: 0,
        currency: 'USD',
        status: 'needs_response',
      })
    ).rejects.toMatchObject({ code: 'INVALID_DISPUTE_AMOUNT' });

    // Currency mismatch -> rejected
    await expect(
      recordDisputeLedger(tx as any, {
        stripeDisputeId: 'dp_bad_cur',
        stripeChargeId: CH_A1,
        orderId: ORD_A1,
        amountInCents: 1000,
        currency: 'EUR',
        status: 'needs_response',
      })
    ).rejects.toBeInstanceOf(BadRequestError);

    // Webhook warning_closed closes warning cleanly without retaining a permanent hold
    await recordDisputeLedger(tx as any, {
      stripeDisputeId: 'dp_warn_1',
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 1197,
      currency: 'USD',
      status: 'warning_needs_response',
    });
    expect((await computeOpenDisputeHoldSummary(tx as any, ORG_A)).totalOpenDisputeHoldInCents).toBe(1000);

    await recordDisputeLedger(tx as any, {
      stripeDisputeId: 'dp_warn_1',
      stripeChargeId: CH_A1,
      orderId: ORD_A1,
      amountInCents: 1197,
      currency: 'USD',
      status: 'warning_closed',
    });
    expect((await computeOpenDisputeHoldSummary(tx as any, ORG_A)).totalOpenDisputeHoldInCents).toBe(0);

    // Webhook handler delegates warning_under_review cleanly
    const mockTxWebhook = store.makeTx();
    vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
    vi.spyOn(prisma.financialLedgerEntry, 'findFirst').mockResolvedValueOnce({ orderId: ORD_A1 } as any);
    vi.spyOn(prisma.order, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(prisma.paymentTransaction, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(mockTxWebhook));
    const evtRes = await processStripeWebhookEvent({
      id: 'evt_warn_under_review_1',
      object: 'event',
      type: 'charge.dispute.updated',
      data: {
        object: {
          id: 'dp_wh_warn_2',
          charge: CH_A1,
          amount: 1197,
          currency: 'usd',
          status: 'warning_under_review',
          reason: 'general',
        } as unknown as Stripe.Dispute,
      },
    } as any);
    expect(evtRes.handled).toBe(true);
    expect((await computeOpenDisputeHoldSummary(mockTxWebhook as any, ORG_A)).totalOpenDisputeHoldInCents).toBe(1000);
  });

  it('10. enforces Event (FOR SHARE) -> Order (FOR UPDATE) -> OrganizerBalance (FOR UPDATE) lock order, rejects mismatched events, and durably logs unlinked disputes without trusting metadata', async () => {
    const store = createInMemoryDisputeStore({ [ORG_A]: 5000 });
    const auditLogs: any[] = [];

    const makeAuditTx = () => {
      const tx = store.makeTx() as any;
      tx.adminAuditLog = {
        findFirst: vi.fn(async ({ where }: any) => {
          return (
            auditLogs.find(
              (r) =>
                r.action === where.action &&
                r.targetType === where.targetType &&
                r.targetId === where.targetId
            ) ?? null
          );
        }),
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `audit_${auditLogs.length + 1}`, createdAt: new Date(), ...data };
          auditLogs.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const row = auditLogs.find((r) => r.id === where.id);
          if (row) Object.assign(row, data);
          return row;
        }),
      };
      return tx;
    };

    // 1. Webhook path must acquire Event FOR SHARE -> Order FOR UPDATE -> OrganizerBalance FOR UPDATE (never Order before Event)
    const txLinked = makeAuditTx();
    vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
    vi.spyOn(prisma.financialLedgerEntry, 'findFirst').mockResolvedValueOnce({ orderId: ORD_A1 } as any);
    vi.spyOn(prisma.order, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(prisma.paymentTransaction, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txLinked));

    const linkedRes = await processStripeWebhookEvent({
      id: 'evt_lock_order_1',
      object: 'event',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_lock_order_1',
          charge: CH_A1,
          amount: 1197,
          currency: 'usd',
          status: 'needs_response',
          reason: 'fraudulent',
        } as unknown as Stripe.Dispute,
      },
    } as any);
    expect(linkedRes).toEqual({ handled: true });
    expect(store.lockEvents).toEqual([
      `EVENT_FOR_SHARE:${EVT_A}`,
      `ORDER_FOR_UPDATE:${ORD_A1}`,
      `ORG_BALANCE_FOR_UPDATE:${ORG_A}`,
    ]);

    // 2. Conflicting Event attribution between Order and Charge ledger rejects BEFORE acquiring any locks
    store.lockEvents.length = 0;
    store.ledgerEntries.push({
      id: 'le_event_conflict',
      organizerId: ORG_A,
      eventId: 'evt_OTHER',
      orderId: null,
      type: LedgerEntryType.TICKET_SALE_CLEARED,
      balanceType: LedgerBalanceType.AVAILABLE,
      amountInCents: 2000,
      currency: 'USD',
      stripeReferenceId: 'ch_event_conflict',
    });
    await expect(
      recordDisputeLedger(makeAuditTx() as any, {
        stripeDisputeId: 'dp_evt_conflict',
        stripeChargeId: 'ch_event_conflict',
        orderId: ORD_A1,
        amountInCents: 1000,
        currency: 'USD',
        status: 'needs_response',
      })
    ).rejects.toMatchObject({ code: 'DISPUTE_EVENT_MISMATCH' });
    expect(store.lockEvents).toEqual([]);

    // 3. Missing Event for an existing Order rejects safely before locking Order or OrganizerBalance
    const missingEvtTx = makeAuditTx();
    const baseQueryRaw = missingEvtTx.$queryRaw;
    missingEvtTx.$queryRaw = vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?');
      if (sql.includes('FROM "Event"') && sql.includes('FOR SHARE')) {
        return [];
      }
      return baseQueryRaw(strings, ...values);
    });
    await expect(
      recordDisputeLedger(missingEvtTx as any, {
        stripeDisputeId: 'dp_evt_missing',
        orderId: ORD_A1,
        amountInCents: 1000,
        currency: 'USD',
        status: 'needs_response',
      })
    ).rejects.toMatchObject({ code: 'DISPUTE_EVENT_MISSING' });
    expect(store.lockEvents).toEqual([]);

    // 4. Unlinked dispute with spoofed Stripe metadata.organizerId does NOT guess organizer or place hold,
    //    records 1 durable AdminAuditLog row, deduplicates repeats, and surfaces financiallyProtected: false
    const spoofedUnlinkedCreated = {
      id: 'evt_unlinked_1',
      object: 'event',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_unlinked_1',
          charge: 'ch_unknown_dispute',
          amount: 2500,
          currency: 'usd',
          status: 'needs_response',
          reason: 'fraudulent',
          metadata: { organizerId: ORG_A, organizer_id: ORG_A },
        } as unknown as Stripe.Dispute,
      },
    } as any;

    vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
    vi.spyOn(prisma.financialLedgerEntry, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(prisma.order, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(prisma.paymentTransaction, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(stripe.charges, 'retrieve').mockResolvedValueOnce({
      id: 'ch_unknown_dispute',
      payment_intent: null,
      metadata: { organizerId: ORG_A },
    } as any);
    vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(makeAuditTx()));

    const unlinkedRes1 = await processStripeWebhookEvent(spoofedUnlinkedCreated);
    expect(unlinkedRes1).toEqual({
      handled: true,
      manualReviewRequired: true,
      financiallyProtected: false,
      reason: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
    });
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]).toMatchObject({
      action: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
      targetType: 'StripeDispute',
      targetId: 'dp_unlinked_1',
      metadata: {
        financiallyProtected: false,
        manualReviewRequired: true,
        firstSeenStatus: 'needs_response',
        lastSeenStatus: 'needs_response',
        occurrenceCount: 1,
      },
    });
    expect(store.lockEvents).toEqual([]);
    expect(store.ledgerEntries.filter((e) => e.stripeReferenceId === 'dp_unlinked_1')).toHaveLength(0);

    // Distinct status-update event on same unlinked dispute updates the single review row instead of duplicating
    vi.spyOn(prisma.processedWebhookEvent, 'findUnique').mockResolvedValueOnce(null);
    vi.spyOn(prisma.financialLedgerEntry, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(prisma.order, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(prisma.paymentTransaction, 'findFirst').mockResolvedValueOnce(null);
    vi.spyOn(stripe.charges, 'retrieve').mockResolvedValueOnce({
      id: 'ch_unknown_dispute',
      payment_intent: null,
      metadata: { organizerId: ORG_A },
    } as any);
    vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(makeAuditTx()));

    const unlinkedRes2 = await processStripeWebhookEvent({
      ...spoofedUnlinkedCreated,
      id: 'evt_unlinked_2',
      type: 'charge.dispute.updated',
      data: {
        object: {
          ...spoofedUnlinkedCreated.data.object,
          status: 'under_review',
        },
      },
    } as any);
    expect(unlinkedRes2).toEqual({
      handled: true,
      manualReviewRequired: true,
      financiallyProtected: false,
      reason: 'UNLINKED_DISPUTE_MANUAL_REVIEW',
    });
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].metadata).toMatchObject({
      financiallyProtected: false,
      manualReviewRequired: true,
      firstSeenStatus: 'needs_response',
      lastSeenStatus: 'under_review',
      occurrenceCount: 2,
    });
  });
});
