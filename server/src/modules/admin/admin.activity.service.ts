import {
  EmailOutboxStatus,
  OrderRefundStatus,
  OrderStatus,
  PaymentProvider,
  PaymentStatus,
  PayoutStatus,
  Prisma,
  StripeSettlementStatus,
  TransferStatus,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import {
  buildDateWhere,
  buildPaginationMeta,
  normalizeCurrency,
  OVERDUE_SETTLEMENT_GRACE_MS,
  sanitizeAuditMetadata,
  sanitizeOperationalErrorMessage,
} from './admin.helpers.js';
import {
  ADMIN_ACTIVITY_CATEGORIES,
  type AdminActivityCategory,
  type AdminActivityQuery,
  type AdminActivityStatusFilter,
} from './admin.schemas.js';

export interface AdminActivityItemDto {
  id: string;
  category: AdminActivityCategory;
  timestamp: string;
  severity: 'INFO' | 'WARNING' | 'ERROR';
  status: string;
  title: string;
  details: Record<string, unknown>;
}

function buildEmailWhere(
  statusFilter: AdminActivityStatusFilter,
  dateWhere: Prisma.DateTimeFilter | undefined,
  overdueCutoff: Date
): Prisma.EmailOutboxWhereInput | null {
  const baseDate: Prisma.EmailOutboxWhereInput = dateWhere ? { createdAt: dateWhere } : {};

  switch (statusFilter) {
    case 'ALL':
      return baseDate;
    case 'FAILED':
      return { ...baseDate, status: EmailOutboxStatus.FAILED_PERMANENT };
    case 'PENDING':
      return {
        ...baseDate,
        status: { in: [EmailOutboxStatus.PENDING, EmailOutboxStatus.PROCESSING] },
      };
    case 'SUCCEEDED':
      return { ...baseDate, status: EmailOutboxStatus.SENT };
    case 'MANUAL_REVIEW':
    case 'RECONCILIATION_REQUIRED':
      return null;
    case 'ISSUES':
    default:
      return {
        ...baseDate,
        OR: [
          { status: EmailOutboxStatus.FAILED_PERMANENT },
          {
            status: { in: [EmailOutboxStatus.PENDING, EmailOutboxStatus.PROCESSING] },
            createdAt: { lt: overdueCutoff },
          },
        ],
      };
  }
}

function buildPaymentWhere(
  statusFilter: AdminActivityStatusFilter,
  dateWhere: Prisma.DateTimeFilter | undefined
): Prisma.PaymentTransactionWhereInput | null {
  const baseDate: Prisma.PaymentTransactionWhereInput = dateWhere ? { createdAt: dateWhere } : {};

  switch (statusFilter) {
    case 'ALL':
      return baseDate;
    case 'ISSUES':
    case 'FAILED':
      return { ...baseDate, status: PaymentStatus.FAILED };
    case 'PENDING':
      return { ...baseDate, status: PaymentStatus.INITIATED };
    case 'SUCCEEDED':
      return { ...baseDate, status: PaymentStatus.SUCCEEDED };
    case 'MANUAL_REVIEW':
    case 'RECONCILIATION_REQUIRED':
      return null;
  }
}

function buildSettlementWhere(
  statusFilter: AdminActivityStatusFilter,
  dateWhere: Prisma.DateTimeFilter | undefined,
  overdueCutoff: Date
): Prisma.OrderWhereInput | null {
  const dateConditions: Prisma.OrderWhereInput = dateWhere
    ? {
        OR: [
          { stripeSettlementFailedAt: dateWhere },
          { stripeSettlementLastAttemptAt: dateWhere },
          {
            stripeSettlementFailedAt: null,
            stripeSettlementLastAttemptAt: null,
            updatedAt: dateWhere,
          },
        ],
      }
    : {};

  const baseScope: Prisma.OrderWhereInput = {
    status: OrderStatus.COMPLETED,
    paymentProvider: PaymentProvider.STRIPE,
  };

  let statusScope: Prisma.OrderWhereInput;
  switch (statusFilter) {
    case 'ALL':
      statusScope = { stripeSettlementStatus: { not: null } };
      break;
    case 'FAILED':
      statusScope = { stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT };
      break;
    case 'PENDING':
      statusScope = { stripeSettlementStatus: StripeSettlementStatus.PENDING };
      break;
    case 'SUCCEEDED':
      statusScope = { stripeSettlementStatus: StripeSettlementStatus.SETTLED };
      break;
    case 'MANUAL_REVIEW':
      statusScope = { stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT };
      break;
    case 'RECONCILIATION_REQUIRED':
      return null;
    case 'ISSUES':
    default:
      statusScope = {
        OR: [
          { stripeSettlementStatus: StripeSettlementStatus.FAILED_PERMANENT },
          {
            stripeSettlementStatus: StripeSettlementStatus.PENDING,
            stripeSettlementNextAttemptAt: { lt: overdueCutoff },
          },
        ],
      };
      break;
  }

  return dateWhere ? { AND: [baseScope, statusScope, dateConditions] } : { ...baseScope, ...statusScope };
}

function buildRefundWhere(
  statusFilter: AdminActivityStatusFilter,
  dateWhere: Prisma.DateTimeFilter | undefined
): Prisma.OrderRefundWhereInput | null {
  const baseDate: Prisma.OrderRefundWhereInput = dateWhere ? { createdAt: dateWhere } : {};

  switch (statusFilter) {
    case 'ALL':
      return baseDate;
    case 'FAILED':
      return {
        ...baseDate,
        OR: [
          { status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED },
          { failedAt: { not: null }, status: { not: OrderRefundStatus.SUCCEEDED } },
        ],
      };
    case 'PENDING':
      return {
        ...baseDate,
        status: {
          in: [
            OrderRefundStatus.PENDING,
            OrderRefundStatus.PROCESSING,
            OrderRefundStatus.STRIPE_PENDING,
          ],
        },
      };
    case 'MANUAL_REVIEW':
      return {
        ...baseDate,
        OR: [
          { status: OrderRefundStatus.MANUAL_REVIEW_REQUIRED },
          { requiresManualResolution: true, resolvedAt: null },
        ],
      };
    case 'SUCCEEDED':
      return {
        ...baseDate,
        status: { in: [OrderRefundStatus.SUCCEEDED, OrderRefundStatus.MANUALLY_RESOLVED] },
      };
    case 'RECONCILIATION_REQUIRED':
      return null;
    case 'ISSUES':
    default:
      return {
        ...baseDate,
        OR: [
          {
            status: {
              in: [
                OrderRefundStatus.PENDING,
                OrderRefundStatus.PROCESSING,
                OrderRefundStatus.STRIPE_PENDING,
                OrderRefundStatus.MANUAL_REVIEW_REQUIRED,
              ],
            },
          },
          { requiresManualResolution: true, resolvedAt: null },
        ],
      };
  }
}

function buildTransferWhere(
  statusFilter: AdminActivityStatusFilter,
  dateWhere: Prisma.DateTimeFilter | undefined
): Prisma.OrganizerTransferWhereInput | null {
  const baseDate: Prisma.OrganizerTransferWhereInput = dateWhere ? { createdAt: dateWhere } : {};

  switch (statusFilter) {
    case 'ALL':
      return baseDate;
    case 'FAILED':
      return { ...baseDate, status: TransferStatus.FAILED };
    case 'PENDING':
      return { ...baseDate, status: TransferStatus.PENDING };
    case 'RECONCILIATION_REQUIRED':
      return { ...baseDate, reconciliationRequired: true };
    case 'SUCCEEDED':
      return { ...baseDate, status: TransferStatus.SUCCEEDED };
    case 'MANUAL_REVIEW':
      return { ...baseDate, reconciliationRequired: true };
    case 'ISSUES':
    default:
      return {
        ...baseDate,
        OR: [{ status: TransferStatus.FAILED }, { reconciliationRequired: true }],
      };
  }
}

function buildPayoutWhere(
  statusFilter: AdminActivityStatusFilter,
  dateWhere: Prisma.DateTimeFilter | undefined
): Prisma.ConnectedPayoutWhereInput | null {
  const baseDate: Prisma.ConnectedPayoutWhereInput = dateWhere ? { createdAt: dateWhere } : {};

  switch (statusFilter) {
    case 'ALL':
      return baseDate;
    case 'ISSUES':
    case 'FAILED':
      return { ...baseDate, status: PayoutStatus.FAILED };
    case 'PENDING':
      return { ...baseDate, status: PayoutStatus.PENDING };
    case 'SUCCEEDED':
      return { ...baseDate, status: PayoutStatus.PAID };
    case 'MANUAL_REVIEW':
    case 'RECONCILIATION_REQUIRED':
      return null;
  }
}

export async function getAdminActivity(query: AdminActivityQuery) {
  const now = new Date();
  const overdueCutoff = new Date(now.getTime() - OVERDUE_SETTLEMENT_GRACE_MS);
  const dateWhere = buildDateWhere(query);

  const activeCategories = new Set<AdminActivityCategory>(
    query.types && query.types.length > 0 ? query.types : ADMIN_ACTIVITY_CATEGORIES
  );

  const windowTake = query.page * query.limit;

  const auditWhere: Prisma.AdminAuditLogWhereInput | null =
    activeCategories.has('AUDIT') &&
    (query.status === 'ISSUES' || query.status === 'ALL' || query.status === 'SUCCEEDED')
      ? dateWhere
        ? { createdAt: dateWhere }
        : {}
      : null;

  const emailWhere = activeCategories.has('EMAIL')
    ? buildEmailWhere(query.status, dateWhere, overdueCutoff)
    : null;
  const paymentWhere = activeCategories.has('PAYMENT')
    ? buildPaymentWhere(query.status, dateWhere)
    : null;
  const settlementWhere = activeCategories.has('SETTLEMENT')
    ? buildSettlementWhere(query.status, dateWhere, overdueCutoff)
    : null;
  const refundWhere = activeCategories.has('REFUND')
    ? buildRefundWhere(query.status, dateWhere)
    : null;
  const transferWhere = activeCategories.has('TRANSFER')
    ? buildTransferWhere(query.status, dateWhere)
    : null;
  const payoutWhere = activeCategories.has('PAYOUT')
    ? buildPayoutWhere(query.status, dateWhere)
    : null;

  const [
    auditTotal,
    auditRows,
    emailTotal,
    emailRows,
    paymentTotal,
    paymentRows,
    settlementTotal,
    settlementRows,
    refundTotal,
    refundRows,
    transferTotal,
    transferRows,
    payoutTotal,
    payoutRows,
  ] = await Promise.all([
    auditWhere ? prisma.adminAuditLog.count({ where: auditWhere }) : Promise.resolve(0),
    auditWhere
      ? prisma.adminAuditLog.findMany({
          where: auditWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: windowTake,
          select: {
            id: true,
            actorUserId: true,
            actorEmail: true,
            action: true,
            targetType: true,
            targetId: true,
            metadata: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),

    emailWhere ? prisma.emailOutbox.count({ where: emailWhere }) : Promise.resolve(0),
    emailWhere
      ? prisma.emailOutbox.findMany({
          where: emailWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: windowTake,
          select: {
            id: true,
            type: true,
            status: true,
            orderId: true,
            attempts: true,
            maxAttempts: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastAttemptAt: true,
            sentAt: true,
            failedAt: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),

    paymentWhere ? prisma.paymentTransaction.count({ where: paymentWhere }) : Promise.resolve(0),
    paymentWhere
      ? prisma.paymentTransaction.findMany({
          where: paymentWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: windowTake,
          select: {
            id: true,
            orderId: true,
            provider: true,
            status: true,
            amountInCents: true,
            currency: true,
            createdAt: true,
            order: {
              select: {
                orderNumber: true,
                event: { select: { id: true, title: true } },
              },
            },
          },
        })
      : Promise.resolve([]),

    settlementWhere ? prisma.order.count({ where: settlementWhere }) : Promise.resolve(0),
    settlementWhere
      ? prisma.order.findMany({
          where: settlementWhere,
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          take: windowTake,
          select: {
            id: true,
            orderNumber: true,
            currency: true,
            totalInCents: true,
            organizerNetInCents: true,
            stripeSettlementStatus: true,
            stripeSettlementAttempts: true,
            stripeSettlementNextAttemptAt: true,
            stripeSettlementLastErrorCategory: true,
            stripeSettlementLastErrorCode: true,
            stripeSettlementLastErrorMessage: true,
            stripeSettlementLastAttemptAt: true,
            stripeSettlementFailedAt: true,
            updatedAt: true,
            event: { select: { id: true, title: true } },
          },
        })
      : Promise.resolve([]),

    refundWhere ? prisma.orderRefund.count({ where: refundWhere }) : Promise.resolve(0),
    refundWhere
      ? prisma.orderRefund.findMany({
          where: refundWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: windowTake,
          select: {
            id: true,
            orderId: true,
            refundKind: true,
            initiatorRole: true,
            status: true,
            amountInCents: true,
            currency: true,
            attempts: true,
            maxAttempts: true,
            requiresManualResolution: true,
            resolvedAt: true,
            resolutionAction: true,
            lastErrorCategory: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastAttemptAt: true,
            succeededAt: true,
            failedAt: true,
            createdAt: true,
            order: {
              select: {
                orderNumber: true,
                event: { select: { id: true, title: true } },
              },
            },
          },
        })
      : Promise.resolve([]),

    transferWhere ? prisma.organizerTransfer.count({ where: transferWhere }) : Promise.resolve(0),
    transferWhere
      ? prisma.organizerTransfer.findMany({
          where: transferWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: windowTake,
          select: {
            id: true,
            transferNumber: true,
            organizerId: true,
            amountInCents: true,
            reversedAmountInCents: true,
            currency: true,
            status: true,
            reconciliationRequired: true,
            reconciliationAttempts: true,
            reconciliationLastErrorCode: true,
            reconciliationLastErrorMessage: true,
            failureCode: true,
            failureMessage: true,
            succeededAt: true,
            failedAt: true,
            createdAt: true,
            organizer: {
              select: {
                id: true,
                name: true,
                organizer: { select: { displayName: true } },
              },
            },
          },
        })
      : Promise.resolve([]),

    payoutWhere ? prisma.connectedPayout.count({ where: payoutWhere }) : Promise.resolve(0),
    payoutWhere
      ? prisma.connectedPayout.findMany({
          where: payoutWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: windowTake,
          select: {
            id: true,
            organizerId: true,
            amountInCents: true,
            currency: true,
            status: true,
            arrivalDate: true,
            failureCode: true,
            failureMessage: true,
            createdAt: true,
            organizer: {
              select: {
                id: true,
                name: true,
                organizer: { select: { displayName: true } },
              },
            },
          },
        })
      : Promise.resolve([]),
  ]);

  const items: AdminActivityItemDto[] = [];

  for (const row of auditRows) {
    items.push({
      id: `audit:${row.id}`,
      category: 'AUDIT',
      timestamp: row.createdAt.toISOString(),
      severity: row.action.startsWith('BLOCKED_') ? 'WARNING' : 'INFO',
      status: 'RECORDED',
      title: row.action,
      details: {
        actorUserId: row.actorUserId,
        actorEmail: row.actorEmail,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        metadata: sanitizeAuditMetadata(row.metadata),
      },
    });
  }

  for (const row of emailRows) {
    const severity =
      row.status === EmailOutboxStatus.FAILED_PERMANENT
        ? 'ERROR'
        : row.status === EmailOutboxStatus.SENT
          ? 'INFO'
          : 'WARNING';
    items.push({
      id: `email:${row.id}`,
      category: 'EMAIL',
      timestamp: (row.failedAt ?? row.lastAttemptAt ?? row.sentAt ?? row.createdAt).toISOString(),
      severity,
      status: row.status,
      title: `Email ${row.type} (${row.status})`,
      details: {
        outboxId: row.id,
        type: row.type,
        status: row.status,
        orderId: row.orderId,
        attempts: row.attempts,
        maxAttempts: row.maxAttempts,
        lastErrorCode: row.lastErrorCode,
        lastErrorMessage: sanitizeOperationalErrorMessage(row.lastErrorMessage),
        createdAt: row.createdAt.toISOString(),
        lastAttemptAt: row.lastAttemptAt ? row.lastAttemptAt.toISOString() : null,
        sentAt: row.sentAt ? row.sentAt.toISOString() : null,
        failedAt: row.failedAt ? row.failedAt.toISOString() : null,
      },
    });
  }

  for (const row of paymentRows) {
    items.push({
      id: `payment:${row.id}`,
      category: 'PAYMENT',
      timestamp: row.createdAt.toISOString(),
      severity:
        row.status === PaymentStatus.FAILED
          ? 'ERROR'
          : row.status === PaymentStatus.INITIATED
            ? 'WARNING'
            : 'INFO',
      status: row.status,
      title: `Payment ${row.provider} (${row.status})`,
      details: {
        transactionId: row.id,
        orderId: row.orderId,
        orderNumber: row.order.orderNumber,
        eventId: row.order.event.id,
        eventTitle: row.order.event.title,
        provider: row.provider,
        status: row.status,
        amountInCents: row.amountInCents,
        currency: normalizeCurrency(row.currency),
      },
    });
  }

  for (const row of settlementRows) {
    const isPermanent = row.stripeSettlementStatus === StripeSettlementStatus.FAILED_PERMANENT;
    const isSettled = row.stripeSettlementStatus === StripeSettlementStatus.SETTLED;
    items.push({
      id: `settlement:${row.id}`,
      category: 'SETTLEMENT',
      timestamp: (row.stripeSettlementFailedAt ?? row.stripeSettlementLastAttemptAt ?? row.updatedAt).toISOString(),
      severity: isPermanent ? 'ERROR' : isSettled ? 'INFO' : 'WARNING',
      status: row.stripeSettlementStatus ?? 'UNKNOWN',
      title: `Stripe Settlement (${row.stripeSettlementStatus ?? 'UNKNOWN'}) for ${row.orderNumber}`,
      details: {
        orderId: row.id,
        orderNumber: row.orderNumber,
        eventId: row.event.id,
        eventTitle: row.event.title,
        currency: normalizeCurrency(row.currency),
        totalInCents: row.totalInCents,
        organizerNetInCents: row.organizerNetInCents,
        settlementStatus: row.stripeSettlementStatus,
        attempts: row.stripeSettlementAttempts,
        nextAttemptAt: row.stripeSettlementNextAttemptAt
          ? row.stripeSettlementNextAttemptAt.toISOString()
          : null,
        lastErrorCategory: row.stripeSettlementLastErrorCategory,
        lastErrorCode: row.stripeSettlementLastErrorCode,
        lastErrorMessage: sanitizeOperationalErrorMessage(row.stripeSettlementLastErrorMessage),
        failedAt: row.stripeSettlementFailedAt ? row.stripeSettlementFailedAt.toISOString() : null,
      },
    });
  }

  for (const row of refundRows) {
    const isManual =
      row.status === OrderRefundStatus.MANUAL_REVIEW_REQUIRED ||
      (row.requiresManualResolution && !row.resolvedAt);
    const isResolvedOrSucceeded =
      row.status === OrderRefundStatus.SUCCEEDED ||
      row.status === OrderRefundStatus.MANUALLY_RESOLVED;
    items.push({
      id: `refund:${row.id}`,
      category: 'REFUND',
      timestamp: (row.failedAt ?? row.lastAttemptAt ?? row.succeededAt ?? row.createdAt).toISOString(),
      severity: isManual ? 'ERROR' : isResolvedOrSucceeded ? 'INFO' : 'WARNING',
      status: row.status,
      title: `Refund ${row.refundKind} (${row.status})`,
      details: {
        refundId: row.id,
        orderId: row.orderId,
        orderNumber: row.order?.orderNumber ?? null,
        eventId: row.order?.event.id ?? null,
        eventTitle: row.order?.event.title ?? null,
        refundKind: row.refundKind,
        initiatorRole: row.initiatorRole,
        status: row.status,
        amountInCents: row.amountInCents,
        currency: normalizeCurrency(row.currency),
        attempts: row.attempts,
        maxAttempts: row.maxAttempts,
        requiresManualResolution: row.requiresManualResolution,
        resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
        resolutionAction: row.resolutionAction,
        lastErrorCategory: row.lastErrorCategory,
        lastErrorCode: row.lastErrorCode,
        lastErrorMessage: sanitizeOperationalErrorMessage(row.lastErrorMessage),
      },
    });
  }

  for (const row of transferRows) {
    const isError = row.status === TransferStatus.FAILED;
    const isWarning = row.reconciliationRequired || row.status === TransferStatus.PENDING;
    items.push({
      id: `transfer:${row.id}`,
      category: 'TRANSFER',
      timestamp: (row.failedAt ?? row.succeededAt ?? row.createdAt).toISOString(),
      severity: isError ? 'ERROR' : isWarning ? 'WARNING' : 'INFO',
      status: row.status,
      title: `Transfer ${row.transferNumber} (${row.status}${row.reconciliationRequired ? ' • reconciliation required' : ''})`,
      details: {
        transferId: row.id,
        transferNumber: row.transferNumber,
        organizerId: row.organizerId,
        organizerDisplayName: row.organizer.organizer?.displayName ?? row.organizer.name,
        amountInCents: row.amountInCents,
        reversedAmountInCents: row.reversedAmountInCents,
        currency: normalizeCurrency(row.currency),
        status: row.status,
        reconciliationRequired: row.reconciliationRequired,
        reconciliationAttempts: row.reconciliationAttempts,
        failureCode: row.failureCode ?? row.reconciliationLastErrorCode,
        failureMessage: sanitizeOperationalErrorMessage(
          row.failureMessage ?? row.reconciliationLastErrorMessage
        ),
      },
    });
  }

  for (const row of payoutRows) {
    items.push({
      id: `payout:${row.id}`,
      category: 'PAYOUT',
      timestamp: row.createdAt.toISOString(),
      severity:
        row.status === PayoutStatus.FAILED
          ? 'ERROR'
          : row.status === PayoutStatus.PENDING
            ? 'WARNING'
            : 'INFO',
      status: row.status,
      title: `Connected Payout (${row.status})`,
      details: {
        payoutId: row.id,
        organizerId: row.organizerId,
        organizerDisplayName: row.organizer.organizer?.displayName ?? row.organizer.name,
        amountInCents: row.amountInCents,
        currency: normalizeCurrency(row.currency),
        status: row.status,
        arrivalDate: row.arrivalDate ? row.arrivalDate.toISOString() : null,
        failureCode: row.failureCode,
        failureMessage: sanitizeOperationalErrorMessage(row.failureMessage),
      },
    });
  }

  items.sort((a, b) => {
    const cmp = b.timestamp.localeCompare(a.timestamp);
    if (cmp !== 0) return cmp;
    return b.id.localeCompare(a.id);
  });

  const skip = (query.page - 1) * query.limit;
  const pagedItems = items.slice(skip, skip + query.limit);
  const total =
    auditTotal +
    emailTotal +
    paymentTotal +
    settlementTotal +
    refundTotal +
    transferTotal +
    payoutTotal;

  return {
    generatedAt: now.toISOString(),
    filter: {
      types: Array.from(activeCategories),
      status: query.status,
      startDate: query.startDate ? query.startDate.toISOString() : null,
      endDate: query.endDate ? query.endDate.toISOString() : null,
    },
    countsByCategory: {
      audit: auditTotal,
      email: emailTotal,
      payment: paymentTotal,
      settlement: settlementTotal,
      refund: refundTotal,
      transfer: transferTotal,
      payout: payoutTotal,
    },
    limitations: {
      historicalFailedWebhooksPersisted: false,
      note: 'ProcessedWebhookEvent only stores successfully processed webhook event IDs; failed Stripe webhook delivery history is not persisted in the database.',
    },
    items: pagedItems,
    pagination: buildPaginationMeta(query.page, query.limit, total),
  };
}
