import { Router } from 'express';
import { Role } from '@prisma/client';
import {
  requireAuth,
  requireVerifiedEmail,
  requireFreshUserVerification,
  requireRole,
} from '../../middleware/auth.js';
import {
  getDashboardStats,
  listOrganizerEvents,
  getOrganizerEventById,
  createOrganizerEvent,
  updateOrganizerEvent,
  preLaunchEvent,
  publishEvent,
  unpublishEvent,
  setEventManualSoldOut,
  setTicketTierManualSoldOut,
  deleteOrganizerEvent,
  cancelOrganizerEvent,
  cancelOrganizerSeries,
  getOrganizerSeries,
  getUploadSignature,
  handleDirectUpload,
  requireUploadAuthorization,
  enforceUploadSignRateLimit,
  enforceDirectUploadRateLimit,
  getOrganizerPayoutDetails,
  updateOrganizerPayoutDetails,
  checkInTicket,
  getOrganizerEarningsPreview,
  getOrganizerWorkspace,
  upsertOrganizerWorkspace,
  getOrganizerOrders,
  getOrganizerOrderAttendance,
  handleGetOrganizerOrderTickets,
  handleResendOrganizerOrderTickets,
  handleResendOrganizerSingleTicket,
  handleManualCheckInOrganizerOrderTicket,
} from './organizer.controller.js';
import {
  handleGetOrderRefunds,
  handleInitiateOrderRefund,
  handlePreviewOrderRefund,
} from '../refunds/refund.controller.js';
import { handleIssueComplimentaryTickets } from './complimentaryTickets.controller.js';
import { handleGetOrganizerWaitlist } from '../waitlist/waitlist.controller.js';
import {
  handleGetOrganizerPreLaunchWaitlist,
  handleNotifyPreLaunchWaitlist,
  handleRecoverPreLaunchWaitlistBroadcast,
} from '../preLaunchWaitlist/preLaunchWaitlist.controller.js';
import { uploadCoverMiddleware } from '../../middleware/upload.js';
import { financeRouter } from '../finance/finance.routes.js';
import {
  getEventTeam,
  inviteStaff,
  resendInvitation,
  revokeInvitation,
  revokeStaffMember,
} from '../staff/staff.controller.js';

export const organizerRouter = Router();

organizerRouter.use('/finance', financeRouter);

organizerRouter.use(requireAuth);
organizerRouter.use(requireVerifiedEmail);

organizerRouter.get('/workspace', getOrganizerWorkspace);
organizerRouter.post('/workspace', upsertOrganizerWorkspace);
organizerRouter.put('/workspace', upsertOrganizerWorkspace);
organizerRouter.post('/onboarding', upsertOrganizerWorkspace);

organizerRouter.post('/check-in', checkInTicket);
organizerRouter.post(
  '/upload/sign',
  requireUploadAuthorization,
  enforceUploadSignRateLimit,
  getUploadSignature
);

organizerRouter.post(
  '/upload',
  requireUploadAuthorization,
  enforceDirectUploadRateLimit,
  uploadCoverMiddleware.single('image'),
  handleDirectUpload
);

organizerRouter.get('/dashboard', getDashboardStats);
organizerRouter.get('/orders', getOrganizerOrders);
organizerRouter.get('/orders/attendance', getOrganizerOrderAttendance);
organizerRouter.get('/orders/:orderId/tickets', handleGetOrganizerOrderTickets);
organizerRouter.post('/orders/:orderId/tickets/resend', handleResendOrganizerOrderTickets);
organizerRouter.post(
  '/orders/:orderId/tickets/:ticketId/resend',
  handleResendOrganizerSingleTicket
);
organizerRouter.post(
  '/orders/:orderId/tickets/:ticketId/check-in',
  handleManualCheckInOrganizerOrderTicket
);
organizerRouter.get(
  '/orders/:orderId/refunds',
  requireRole(Role.ORGANIZER, Role.ADMIN),
  handleGetOrderRefunds
);
organizerRouter.post(
  '/orders/:orderId/refunds/preview',
  requireRole(Role.ORGANIZER, Role.ADMIN),
  handlePreviewOrderRefund
);
organizerRouter.post(
  '/orders/:orderId/refunds',
  requireRole(Role.ORGANIZER, Role.ADMIN),
  handleInitiateOrderRefund
);
organizerRouter.post('/earnings-preview', getOrganizerEarningsPreview);
organizerRouter.get('/payout-details', requireRole(Role.ORGANIZER, Role.ADMIN), getOrganizerPayoutDetails);
organizerRouter.put(
  '/payout-details',
  requireFreshUserVerification,
  requireRole(Role.ORGANIZER, Role.ADMIN),
  updateOrganizerPayoutDetails
);
organizerRouter.get('/events', listOrganizerEvents);
organizerRouter.post('/events', createOrganizerEvent);
organizerRouter.get('/events/:id', getOrganizerEventById);
organizerRouter.get('/events/:id/waitlist', handleGetOrganizerWaitlist);
organizerRouter.get('/events/:id/pre-launch-waitlist', handleGetOrganizerPreLaunchWaitlist);
organizerRouter.post('/events/:id/pre-launch-waitlist/notify', handleNotifyPreLaunchWaitlist);
organizerRouter.post(
  '/events/:id/pre-launch-waitlist/notify/recover',
  handleRecoverPreLaunchWaitlistBroadcast
);
organizerRouter.post('/events/:eventId/complimentary-tickets', handleIssueComplimentaryTickets);
organizerRouter.put('/events/:id', updateOrganizerEvent);
organizerRouter.patch('/events/:id', updateOrganizerEvent);
organizerRouter.post('/events/:id/pre-launch', preLaunchEvent);
organizerRouter.post('/events/:id/publish', publishEvent);
organizerRouter.post('/events/:id/unpublish', unpublishEvent);
organizerRouter.post('/events/:id/sold-out', setEventManualSoldOut);
organizerRouter.patch('/events/:id/sold-out', setEventManualSoldOut);
organizerRouter.post('/events/:id/tiers/:tierId/sold-out', setTicketTierManualSoldOut);
organizerRouter.patch('/events/:id/tiers/:tierId/sold-out', setTicketTierManualSoldOut);
organizerRouter.post('/events/:id/cancel', cancelOrganizerEvent);
organizerRouter.delete('/events/:id', deleteOrganizerEvent);
organizerRouter.get('/series/:id', getOrganizerSeries);
organizerRouter.post('/series/:id/cancel', cancelOrganizerSeries);

organizerRouter.get(['/events/:eventId/team', '/events/:id/team'], getEventTeam);
organizerRouter.post(['/events/:eventId/team/invitations', '/events/:id/team/invitations'], inviteStaff);
organizerRouter.post(
  [
    '/events/:eventId/team/invitations/:invitationId/resend',
    '/events/:id/team/invitations/:invitationId/resend',
  ],
  resendInvitation
);
organizerRouter.delete(
  [
    '/events/:eventId/team/invitations/:invitationId',
    '/events/:id/team/invitations/:invitationId',
  ],
  revokeInvitation
);
organizerRouter.delete(
  ['/events/:eventId/team/members/:userId', '/events/:id/team/members/:userId'],
  revokeStaffMember
);
