import { Request, Response, NextFunction } from 'express';
import {
  adminOperatingExpensesQuerySchema,
  createOperatingExpenseSchema,
  operatingExpenseIdParamsSchema,
  updateOperatingExpenseSchema,
} from './admin.expenses.schemas.js';
import {
  createAdminOperatingExpense,
  deleteAdminOperatingExpense,
  listAdminOperatingExpenses,
  updateAdminOperatingExpense,
} from './admin.expenses.service.js';

export async function handleListAdminOperatingExpenses(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = adminOperatingExpensesQuerySchema.parse({
      category: req.query.category,
      status: req.query.status,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
    });
    const result = await listAdminOperatingExpenses(query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleCreateAdminOperatingExpense(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const input = createOperatingExpenseSchema.parse(req.body);
    const created = await createAdminOperatingExpense(input, {
      userId: req.user!.userId,
      email: req.user!.email,
      ipAddress: req.ip || null,
    });
    res.status(201).json({
      success: true,
      data: created,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleUpdateAdminOperatingExpense(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { expenseId } = operatingExpenseIdParamsSchema.parse(req.params);
    const input = updateOperatingExpenseSchema.parse(req.body);
    const updated = await updateAdminOperatingExpense(expenseId, input, {
      userId: req.user!.userId,
      email: req.user!.email,
      ipAddress: req.ip || null,
    });
    res.json({
      success: true,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleDeleteAdminOperatingExpense(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { expenseId } = operatingExpenseIdParamsSchema.parse(req.params);
    const result = await deleteAdminOperatingExpense(expenseId, {
      userId: req.user!.userId,
      email: req.user!.email,
      ipAddress: req.ip || null,
    });
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
