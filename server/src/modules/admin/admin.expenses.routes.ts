import { Router } from 'express';
import { requireAdmin, requireAuth } from '../../middleware/auth.js';
import {
  handleCreateAdminOperatingExpense,
  handleDeleteAdminOperatingExpense,
  handleListAdminOperatingExpenses,
  handleUpdateAdminOperatingExpense,
} from './admin.expenses.controller.js';

export const adminOperatingExpensesRouter = Router();

// Prevent caching of privileged platform admin responses
adminOperatingExpensesRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Enforce fresh PostgreSQL-backed Platform ADMIN authorization on every endpoint
adminOperatingExpensesRouter.use(requireAuth);
adminOperatingExpensesRouter.use(requireAdmin);

adminOperatingExpensesRouter.get('/', handleListAdminOperatingExpenses);
adminOperatingExpensesRouter.post('/', handleCreateAdminOperatingExpense);
adminOperatingExpensesRouter.patch('/:expenseId', handleUpdateAdminOperatingExpense);
adminOperatingExpensesRouter.delete('/:expenseId', handleDeleteAdminOperatingExpense);
