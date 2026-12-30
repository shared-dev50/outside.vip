import { Router } from 'express';
import { requireAdmin, requireAuth } from '../../middleware/auth.js';
import {
  handleGetAdminActivity,
  handleGetAdminFinance,
  handleGetAdminStripePlatformBalance,
  handleGetAdminOrganizerDetail,
  handleGetAdminOverview,
  handleListAdminEvents,
  handleListAdminOrders,
  handleListAdminOrganizerEvents,
  handleListAdminOrganizerOrders,
  handleListAdminOrganizers,
  handleListAdminUsers,
} from './admin.controller.js';

export const adminRouter = Router();

// Prevent caching of privileged platform admin responses in browsers or intermediaries
adminRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Every admin endpoint inherits mandatory fresh PostgreSQL-backed ADMIN verification
adminRouter.use(requireAuth);
adminRouter.use(requireAdmin);

// Strictly read-only endpoints (GET only; no mutating handlers registered)
adminRouter.get('/overview', handleGetAdminOverview);
adminRouter.get('/finance', handleGetAdminFinance);
adminRouter.get('/finance/stripe-platform-balance', handleGetAdminStripePlatformBalance);
adminRouter.get('/organizers', handleListAdminOrganizers);
adminRouter.get('/organizers/:organizerId', handleGetAdminOrganizerDetail);
adminRouter.get('/organizers/:organizerId/events', handleListAdminOrganizerEvents);
adminRouter.get('/organizers/:organizerId/orders', handleListAdminOrganizerOrders);
adminRouter.get('/users', handleListAdminUsers);
adminRouter.get('/events', handleListAdminEvents);
adminRouter.get('/orders', handleListAdminOrders);
adminRouter.get('/activity', handleGetAdminActivity);
