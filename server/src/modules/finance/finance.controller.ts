import { Request, Response, NextFunction } from 'express';
import { Role, TransferStatus } from '@prisma/client';
import {
  getConnectedAccountStatus,
  createOnboardingLink,
  adminReplaceConnectedAccount,
  createAccountLoginOrUpdateLink,
  getConnectedAccountBalance,
  getConnectedAccountPayouts,
  getConnectedAccountDisputes,
  updateConnectedAccountPayoutSchedule,
} from './finance.service.js';
import {
  getOrganizerFinancialSummary,
  getOrganizerEventFinancialBreakdown,
  getOrganizerLedgerEntries,
  reconcileOrganizerFinance,
} from './ledger.service.js';
import { executeWithdrawal, getOrganizerTransfers } from './transfer.service.js';
import {
  onboardingLinkSchema,
  loginLinkSchema,
  updatePayoutScheduleSchema,
  withdrawFundsSchema,
  adminWithdrawFundsSchema,
  adminReplaceConnectedAccountSchema,
  eventFinancialBreakdownQuerySchema,
} from './finance.schema.js';
import { prisma } from '../../db/prisma.js';
import { recordAdminAuditLog } from '../../lib/auditLogger.js';
import {
  getConfiguredStripeConnectCountries,
  DEFAULT_STRIPE_CONNECT_COUNTRY,
} from './stripeCountries.js';

export async function handleGetSupportedCountries(
  _req: Request,
  res: Response
): Promise<void> {
  res.json({
    success: true,
    data: {
      countries: getConfiguredStripeConnectCountries(),
      defaultCountry: DEFAULT_STRIPE_CONNECT_COUNTRY,
    },
  });
}

export async function handleGetAccountStatus(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const status = await getConnectedAccountStatus(userId);
    res.json({
      success: true,
      data: status,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleCreateOnboardingLink(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const { returnUrl, refreshUrl, reconnect, country } = onboardingLinkSchema.parse(req.body || {});
    const result = await createOnboardingLink(userId, returnUrl, refreshUrl, reconnect, country);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleCreateLoginLink(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const { returnUrl } = loginLinkSchema.parse(req.body || {});
    const result = await createAccountLoginOrUpdateLink(userId, returnUrl);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

// Returns organizer ledger balances and Stripe Express account balance
export async function handleGetBalance(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const summary = await getOrganizerFinancialSummary(userId);

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { stripeAccountId: true },
    });

    let stripeBalance: { available: any[]; pending: any[] } = { available: [], pending: [] };
    if (user?.stripeAccountId) {
      stripeBalance = await getConnectedAccountBalance(userId);
    }

    res.json({
      success: true,
      data: {
        ...summary,
        available: stripeBalance.available,
        pending: stripeBalance.pending,
        stripeBalance,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function handleExecuteWithdrawal(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const input = withdrawFundsSchema.parse(req.body);
    const result = await executeWithdrawal({
      userId,
      amountInCents: input.amountInCents,
      idempotencyKey: input.idempotencyKey,
      notes: input.notes,
      isAdmin: false,
    });
    const statusCode =
      result.status === TransferStatus.PENDING && result.reconciliationRequired ? 202 : 200;
    res.status(statusCode).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleAdminWithdrawal(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const adminUserId = req.user!.userId;
    const input = adminWithdrawFundsSchema.parse(req.body);
    const result = await executeWithdrawal({
      userId: input.organizerId,
      amountInCents: input.amountInCents,
      idempotencyKey: input.idempotencyKey,
      notes: input.notes,
      initiatedByUserId: adminUserId,
      isAdmin: true,
    });
    await recordAdminAuditLog({
      actorUserId: adminUserId,
      actorEmail: req.user!.email,
      action: 'ADMIN_WITHDRAWAL_INITIATED',
      targetType: 'User',
      targetId: input.organizerId,
      metadata: {
        amountInCents: input.amountInCents,
        idempotencyKey: input.idempotencyKey,
        transferId: result.transferId,
        status: result.status,
        reconciliationRequired: result.reconciliationRequired,
        notes: input.notes ?? null,
      },
      ipAddress: req.ip,
    });
    const statusCode =
      result.status === TransferStatus.PENDING && result.reconciliationRequired ? 202 : 200;
    res.status(statusCode).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleAdminReplaceConnectedAccount(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const adminUserId = req.user!.userId;
    const input = adminReplaceConnectedAccountSchema.parse(req.body);
    const result = await adminReplaceConnectedAccount({
      adminUserId,
      adminEmail: req.user!.email,
      organizerId: input.organizerId,
      country: input.country,
      reason: input.reason,
      ipAddress: req.ip,
    });
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetTransfers(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 20;
    const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
    const result = await getOrganizerTransfers(userId, { page, limit });
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetEventFinancialBreakdown(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const query = eventFinancialBreakdownQuerySchema.parse(req.query || {});
    const result = await getOrganizerEventFinancialBreakdown(userId, query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetLedger(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 20;
    const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
    const eventId = req.query.eventId as string | undefined;
    const result = await getOrganizerLedgerEntries(userId, { page, limit, eventId });
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetPayouts(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 20;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { stripeAccountId: true },
    });

    if (!user || !user.stripeAccountId) {
      res.json({
        success: true,
        data: { payouts: [] },
      });
      return;
    }

    const stripePayoutsRes = await getConnectedAccountPayouts(userId, limit);

    if (stripePayoutsRes.payouts.length > 0) {
      res.json({
        success: true,
        data: stripePayoutsRes,
      });
      return;
    }

    // Fallback to local ConnectedPayout table
    const dbPayouts = await prisma.connectedPayout.findMany({
      where: { organizerId: userId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    res.json({
      success: true,
      data: {
        payouts: dbPayouts.map((p) => ({
          id: p.stripePayoutId,
          amount: p.amountInCents,
          currency: p.currency.toUpperCase(),
          status: p.status.toLowerCase(),
          arrivalDate: p.arrivalDate ? p.arrivalDate.toISOString() : null,
          created: p.createdAt.toISOString(),
          destination: p.destinationBankMasked || null,
          failureCode: p.failureCode,
          failureMessage: p.failureMessage,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetDisputes(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const rawLimit = req.query.limit ? parseInt(req.query.limit as string, 10) : 10;
    const limit = Number.isFinite(rawLimit) ? rawLimit : 10;
    const disputes = await getConnectedAccountDisputes(userId, limit, {
      isPlatformAdmin: req.user!.role === Role.ADMIN,
    });
    res.json({
      success: true,
      data: disputes,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleUpdatePayoutSchedule(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const input = updatePayoutScheduleSchema.parse(req.body);
    const result = await updateConnectedAccountPayoutSchedule(userId, input);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleReconcile(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = req.user!.userId;
    const result = await reconcileOrganizerFinance(userId);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
