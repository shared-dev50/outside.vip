import {
  LedgerBalanceType,
  LedgerEntryType,
  OperatingExpense,
  OperatingExpenseCategory,
  OperatingExpenseFrequency,
  OperatingExpenseStatus,
  Prisma,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { recordAdminAuditLog } from '../../lib/auditLogger.js';
import { NotFoundError } from '../../utils/errors.js';
import type {
  AdminOperatingExpensesQuery,
  CreateOperatingExpenseInput,
  UpdateOperatingExpenseInput,
} from './admin.expenses.schemas.js';

export interface AdminExpenseActor {
  userId: string;
  email: string;
  ipAddress?: string | null;
}

export interface AdminOperatingExpenseItem {
  id: string;
  name: string;
  category: OperatingExpenseCategory;
  amountInCents: number;
  currency: 'USD';
  frequency: OperatingExpenseFrequency;
  paymentDate: string;
  status: OperatingExpenseStatus;
  description: string | null;
  annualEquivalentInCents: number;
  monthlyEquivalentInCents: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminOperatingExpensesListData {
  currency: 'USD';
  generatedAt: string;
  filter: {
    category: OperatingExpenseCategory | null;
    status: OperatingExpenseStatus | null;
    startDate: string | null;
    endDate: string | null;
    isFiltered: boolean;
  };
  summary: {
    totalExpensesRecordedInCents: number;
    totalRecordedCount: number;
    oneTimeExpensesInCents: number;
    oneTimeCount: number;
    monthlyRecurringExpensesInCents: number;
    annualRecurringExpensesInCents: number;
    activeRecurringCount: number;
    cancelledRecurringCount: number;
  };
  filteredSummary: {
    count: number;
    totalExpensesRecordedInCents: number;
    oneTimeExpensesInCents: number;
    recurringRecordedInCents: number;
  };
  netOperatingResult: {
    outsideVipAllTimeNetFeeRevenueInCents: number;
    totalExpensesRecordedInCents: number;
    revenueAfterRecordedExpensesInCents: number;
  };
  expenses: AdminOperatingExpenseItem[];
}

/**
 * Computes annual projected equivalent in integer cents for a single expense.
 * - Monthly: amount * 12
 * - Quarterly: amount * 4
 * - Annually: amount
 * - One-time or Cancelled: 0
 */
export function computeAnnualRecurringEquivalentInCents(
  amountInCents: number,
  frequency: OperatingExpenseFrequency,
  status: OperatingExpenseStatus
): number {
  if (status !== OperatingExpenseStatus.ACTIVE) {
    return 0;
  }
  switch (frequency) {
    case OperatingExpenseFrequency.MONTHLY:
      return amountInCents * 12;
    case OperatingExpenseFrequency.QUARTERLY:
      return amountInCents * 4;
    case OperatingExpenseFrequency.ANNUALLY:
      return amountInCents;
    case OperatingExpenseFrequency.ONE_TIME:
    default:
      return 0;
  }
}

function serializeOperatingExpense(row: OperatingExpense): AdminOperatingExpenseItem {
  const annualEquivalentInCents = computeAnnualRecurringEquivalentInCents(
    row.amountInCents,
    row.frequency,
    row.status
  );
  const monthlyEquivalentInCents =
    annualEquivalentInCents > 0 ? Math.round(annualEquivalentInCents / 12) : 0;

  return {
    id: row.id,
    name: row.name,
    category: row.category,
    amountInCents: row.amountInCents,
    currency: 'USD',
    frequency: row.frequency,
    paymentDate: row.paymentDate.toISOString(),
    status: row.status,
    description: row.description ?? null,
    annualEquivalentInCents,
    monthlyEquivalentInCents,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Reads all-time USD Outside.vip Net Fee Revenue directly from FinancialLedgerEntry
 * using the exact unmodified formula from GET /api/admin/finance:
 *   PLATFORM_FEE + SERVICE_FEE + ADJUSTMENT (where balanceType = PLATFORM_REVENUE)
 */
async function getAllTimeUsdOutsideVipNetFeeRevenueInCents(): Promise<number> {
  const groups = await prisma.financialLedgerEntry.groupBy({
    by: ['type'],
    where: {
      currency: { equals: 'USD', mode: 'insensitive' },
      balanceType: LedgerBalanceType.PLATFORM_REVENUE,
      type: {
        in: [
          LedgerEntryType.PLATFORM_FEE,
          LedgerEntryType.SERVICE_FEE,
          LedgerEntryType.ADJUSTMENT,
        ],
      },
    },
    _sum: {
      amountInCents: true,
    },
  });

  let platformFeeInCents = 0;
  let serviceFeeInCents = 0;
  let adjustmentsInCents = 0;

  for (const row of groups) {
    const sum = row._sum.amountInCents ?? 0;
    if (row.type === LedgerEntryType.PLATFORM_FEE) {
      platformFeeInCents += sum;
    } else if (row.type === LedgerEntryType.SERVICE_FEE) {
      serviceFeeInCents += sum;
    } else if (row.type === LedgerEntryType.ADJUSTMENT) {
      adjustmentsInCents += sum;
    }
  }

  return platformFeeInCents + serviceFeeInCents + adjustmentsInCents;
}

export async function listAdminOperatingExpenses(
  query: AdminOperatingExpensesQuery = {
    category: undefined,
    status: undefined,
    startDate: undefined,
    endDate: undefined,
  }
): Promise<AdminOperatingExpensesListData> {
  const where: Prisma.OperatingExpenseWhereInput = {
    currency: 'USD',
  };

  if (query.category) {
    where.category = query.category;
  }
  if (query.status) {
    where.status = query.status;
  }
  if (query.startDate && query.endDate) {
    where.paymentDate = {
      gte: query.startDate,
      lte: query.endDate,
    };
  }

  const [filteredRows, allExpenseRows, outsideVipAllTimeNetFeeRevenueInCents] = await Promise.all([
    prisma.operatingExpense.findMany({
      where,
      orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
    }),
    prisma.operatingExpense.findMany({
      where: { currency: 'USD' },
      select: {
        amountInCents: true,
        frequency: true,
        status: true,
      },
    }),
    getAllTimeUsdOutsideVipNetFeeRevenueInCents(),
  ]);

  let totalExpensesRecordedInCents = 0;
  let oneTimeExpensesInCents = 0;
  let oneTimeCount = 0;
  let annualRecurringExpensesInCents = 0;
  let activeRecurringCount = 0;
  let cancelledRecurringCount = 0;

  for (const row of allExpenseRows) {
    totalExpensesRecordedInCents += row.amountInCents;

    if (row.frequency === OperatingExpenseFrequency.ONE_TIME) {
      oneTimeExpensesInCents += row.amountInCents;
      oneTimeCount += 1;
    } else if (row.status === OperatingExpenseStatus.ACTIVE) {
      activeRecurringCount += 1;
      annualRecurringExpensesInCents += computeAnnualRecurringEquivalentInCents(
        row.amountInCents,
        row.frequency,
        row.status
      );
    } else {
      cancelledRecurringCount += 1;
    }
  }

  const monthlyRecurringExpensesInCents =
    annualRecurringExpensesInCents > 0 ? Math.round(annualRecurringExpensesInCents / 12) : 0;

  let filteredTotalExpensesInCents = 0;
  let filteredOneTimeExpensesInCents = 0;
  let filteredRecurringRecordedInCents = 0;

  for (const row of filteredRows) {
    filteredTotalExpensesInCents += row.amountInCents;
    if (row.frequency === OperatingExpenseFrequency.ONE_TIME) {
      filteredOneTimeExpensesInCents += row.amountInCents;
    } else {
      filteredRecurringRecordedInCents += row.amountInCents;
    }
  }

  const revenueAfterRecordedExpensesInCents =
    outsideVipAllTimeNetFeeRevenueInCents - totalExpensesRecordedInCents;

  const isFiltered = Boolean(query.category || query.status || (query.startDate && query.endDate));

  return {
    currency: 'USD',
    generatedAt: new Date().toISOString(),
    filter: {
      category: query.category ?? null,
      status: query.status ?? null,
      startDate: query.startDate ? query.startDate.toISOString() : null,
      endDate: query.endDate ? query.endDate.toISOString() : null,
      isFiltered,
    },
    summary: {
      totalExpensesRecordedInCents,
      totalRecordedCount: allExpenseRows.length,
      oneTimeExpensesInCents,
      oneTimeCount,
      monthlyRecurringExpensesInCents,
      annualRecurringExpensesInCents,
      activeRecurringCount,
      cancelledRecurringCount,
    },
    filteredSummary: {
      count: filteredRows.length,
      totalExpensesRecordedInCents: filteredTotalExpensesInCents,
      oneTimeExpensesInCents: filteredOneTimeExpensesInCents,
      recurringRecordedInCents: filteredRecurringRecordedInCents,
    },
    netOperatingResult: {
      outsideVipAllTimeNetFeeRevenueInCents,
      totalExpensesRecordedInCents,
      revenueAfterRecordedExpensesInCents,
    },
    expenses: filteredRows.map(serializeOperatingExpense),
  };
}

export async function createAdminOperatingExpense(
  input: CreateOperatingExpenseInput,
  actor: AdminExpenseActor
): Promise<AdminOperatingExpenseItem> {
  const created = await prisma.operatingExpense.create({
    data: {
      name: input.name,
      category: input.category,
      amountInCents: input.amountInCents,
      currency: 'USD',
      frequency: input.frequency,
      paymentDate: input.paymentDate,
      status: input.status,
      description: input.description ?? null,
      createdByUserId: actor.userId,
      updatedByUserId: actor.userId,
    },
  });

  await recordAdminAuditLog({
    actorUserId: actor.userId,
    actorEmail: actor.email,
    action: 'ADMIN_OPERATING_EXPENSE_CREATE',
    targetType: 'OperatingExpense',
    targetId: created.id,
    ipAddress: actor.ipAddress ?? null,
    metadata: {
      category: created.category,
      frequency: created.frequency,
      status: created.status,
      amountInCents: created.amountInCents,
      currency: created.currency,
    },
  });

  return serializeOperatingExpense(created);
}

export async function updateAdminOperatingExpense(
  expenseId: string,
  input: UpdateOperatingExpenseInput,
  actor: AdminExpenseActor
): Promise<AdminOperatingExpenseItem> {
  const existing = await prisma.operatingExpense.findUnique({
    where: { id: expenseId },
  });

  if (!existing) {
    throw new NotFoundError('Operating expense not found.', 'OPERATING_EXPENSE_NOT_FOUND');
  }

  const updated = await prisma.operatingExpense.update({
    where: { id: expenseId },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.amountInCents !== undefined ? { amountInCents: input.amountInCents } : {}),
      ...(input.frequency !== undefined ? { frequency: input.frequency } : {}),
      ...(input.paymentDate !== undefined ? { paymentDate: input.paymentDate } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      updatedByUserId: actor.userId,
    },
  });

  await recordAdminAuditLog({
    actorUserId: actor.userId,
    actorEmail: actor.email,
    action: 'ADMIN_OPERATING_EXPENSE_UPDATE',
    targetType: 'OperatingExpense',
    targetId: updated.id,
    ipAddress: actor.ipAddress ?? null,
    metadata: {
      category: updated.category,
      frequency: updated.frequency,
      status: updated.status,
      amountInCents: updated.amountInCents,
      currency: updated.currency,
    },
  });

  return serializeOperatingExpense(updated);
}

export async function deleteAdminOperatingExpense(
  expenseId: string,
  actor: AdminExpenseActor
): Promise<{ deleted: true; id: string }> {
  const existing = await prisma.operatingExpense.findUnique({
    where: { id: expenseId },
  });

  if (!existing) {
    throw new NotFoundError('Operating expense not found.', 'OPERATING_EXPENSE_NOT_FOUND');
  }

  await prisma.operatingExpense.delete({
    where: { id: expenseId },
  });

  await recordAdminAuditLog({
    actorUserId: actor.userId,
    actorEmail: actor.email,
    action: 'ADMIN_OPERATING_EXPENSE_DELETE',
    targetType: 'OperatingExpense',
    targetId: existing.id,
    ipAddress: actor.ipAddress ?? null,
    metadata: {
      category: existing.category,
      frequency: existing.frequency,
      status: existing.status,
      amountInCents: existing.amountInCents,
      currency: existing.currency,
    },
  });

  return { deleted: true, id: existing.id };
}
