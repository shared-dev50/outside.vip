import { Request, Response, NextFunction } from 'express';
import {
  adminActivityQuerySchema,
  adminEventsQuerySchema,
  adminFinanceQuerySchema,
  adminStripePlatformBalanceQuerySchema,
  adminOrdersQuerySchema,
  adminOrganizerDetailQuerySchema,
  adminOrganizerEventsQuerySchema,
  adminOrganizerOrdersQuerySchema,
  adminOrganizerParamsSchema,
  adminOrganizersQuerySchema,
  adminUsersQuerySchema,
} from './admin.schemas.js';
import { getAdminFinanceReport, getAdminOverview } from './admin.service.js';
import { getAdminStripePlatformBalance } from './admin.treasury.service.js';
import {
  getAdminOrganizerDetail,
  listAdminOrganizerEvents,
  listAdminOrganizerOrders,
  listAdminOrganizers,
} from './admin.organizers.service.js';
import {
  listAdminEvents,
  listAdminOrders,
  listAdminUsers,
} from './admin.directory.service.js';
import { getAdminActivity } from './admin.activity.service.js';

export async function handleGetAdminOverview(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const overview = await getAdminOverview();
    res.json({
      success: true,
      data: overview,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetAdminFinance(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = adminFinanceQuerySchema.parse({
      startDate: req.query.startDate,
      endDate: req.query.endDate,
    });
    const report = await getAdminFinanceReport(query);
    res.json({
      success: true,
      data: report,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetAdminStripePlatformBalance(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = adminStripePlatformBalanceQuerySchema.parse({
      refresh: req.query.refresh,
    });
    const snapshot = await getAdminStripePlatformBalance({
      refresh: query.refresh,
    });
    res.json({
      success: true,
      data: snapshot,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleListAdminOrganizers(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = adminOrganizersQuerySchema.parse(req.query);
    const result = await listAdminOrganizers(query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetAdminOrganizerDetail(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { organizerId } = adminOrganizerParamsSchema.parse(req.params);
    const query = adminOrganizerDetailQuerySchema.parse({
      startDate: req.query.startDate,
      endDate: req.query.endDate,
    });
    const result = await getAdminOrganizerDetail(organizerId, query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleListAdminOrganizerEvents(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { organizerId } = adminOrganizerParamsSchema.parse(req.params);
    const query = adminOrganizerEventsQuerySchema.parse(req.query);
    const result = await listAdminOrganizerEvents(organizerId, query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleListAdminOrganizerOrders(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { organizerId } = adminOrganizerParamsSchema.parse(req.params);
    const query = adminOrganizerOrdersQuerySchema.parse(req.query);
    const result = await listAdminOrganizerOrders(organizerId, query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleListAdminUsers(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = adminUsersQuerySchema.parse(req.query);
    const result = await listAdminUsers(query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleListAdminEvents(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = adminEventsQuerySchema.parse(req.query);
    const result = await listAdminEvents(query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleListAdminOrders(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = adminOrdersQuerySchema.parse(req.query);
    const result = await listAdminOrders(query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handleGetAdminActivity(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = adminActivityQuerySchema.parse(req.query);
    const result = await getAdminActivity(query);
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
