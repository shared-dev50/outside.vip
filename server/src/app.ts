import express, { Request } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';
import { env } from './config/env.js';
import { sanitizeUrlForLog } from './utils/logRedaction.js';
import { corsOptions } from './config/cors.js';
import { authenticateUser } from './middleware/auth.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { csrfProtection } from './middleware/csrf.js';
import { errorHandler } from './middleware/errorHandler.js';
import { healthRouter } from './modules/health/health.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { eventsRouter } from './modules/events/events.routes.js';
import { handlePublicEventCrawler } from './modules/events/events.controller.js';
import { organizerRouter } from './modules/organizer/organizer.routes.js';
import { checkoutRouter } from './modules/checkout/checkout.routes.js';
import { webhookRouter } from './modules/webhooks/webhook.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { waitlistRouter } from './modules/waitlist/waitlist.routes.js';
import { preLaunchWaitlistRouter } from './modules/preLaunchWaitlist/preLaunchWaitlist.routes.js';
import { placesRouter } from './modules/places/places.routes.js';
import { staffInvitationRouter } from './modules/staff/staffInvitation.routes.js';
import { scannerRouter } from './modules/scanner/scanner.routes.js';
import promotionsRouter from './modules/promotions/promotions.routes.js';
import { contactRouter } from './modules/contact/contact.routes.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { adminOperatingExpensesRouter } from './modules/admin/admin.expenses.routes.js';
import {
  teamRouter,
  hostRouter,
  eventTeamRouter,
  eventPromotionsRouter,
} from './modules/eventTeam/eventTeam.routes.js';

export const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(securityHeaders);
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

morgan.token('safe-url', (req) => {
  const expressReq = req as Partial<Request>;
  return sanitizeUrlForLog(expressReq.originalUrl || expressReq.url || '/');
});

export function createHttpRequestLogger(options?: morgan.Options<any, any>) {
  return morgan(':method :safe-url :status :res[content-length] - :response-time ms', options);
}

if ((process.env.NODE_ENV || env.NODE_ENV) !== 'test') {
  app.use(createHttpRequestLogger());
}

// Preserve raw body for webhook verification with headroom for large Stripe payloads
app.use(
  express.json({
    limit: '1mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(authenticateUser);
app.use(csrfProtection);

app.use('/api/health', healthRouter);
app.use('/api/auth', authRouter);
app.use('/api/team', teamRouter);
app.use('/api/host', hostRouter);
app.use('/api/events/:eventId/team', eventTeamRouter);
app.use('/api/events/:eventId/promotions', eventPromotionsRouter);
app.use('/api/events', eventsRouter);
app.use('/api/organizer', organizerRouter);
app.use('/api/checkout', checkoutRouter);
app.use('/api/webhooks', webhookRouter);
app.use('/api/orders', ordersRouter);
app.use('/api/waitlist', waitlistRouter);
app.use('/api/pre-launch-waitlist', preLaunchWaitlistRouter);
app.use('/api/places', placesRouter);
app.use('/api/staff/invitations', staffInvitationRouter);
app.use('/api/scanner', scannerRouter);
app.use('/api/contact', contactRouter);
app.use('/api/admin/finance/operating-expenses', adminOperatingExpensesRouter);
app.use('/api/admin', adminRouter);
app.use('/r', promotionsRouter);
app.use('/api/r', promotionsRouter);
app.get('/events/:slug', handlePublicEventCrawler);

app.use('/api/*', (_req, res) => {
  res.status(404).json({
    success: false,
    error: {
      message: 'API route not found',
      statusCode: 404,
    },
  });
});

app.use(errorHandler);
