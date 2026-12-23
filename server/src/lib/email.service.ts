import crypto from 'crypto';
import { Resend } from 'resend';
import { env, normalizeEmail } from '../config/env.js';
import { ServiceUnavailableError } from '../utils/errors.js';
import { redactLogString } from '../utils/logRedaction.js';

export const DEFAULT_EMAIL_FROM = 'Outside.vip <no-reply@out-side.vip>';
export const OUTSIDE_CONTACT_RECIPIENT_EMAIL = 'outsidevip.events@gmail.com';
export const DEFAULT_EMAIL_TIMEOUT_MS = 10_000;
export const DEFAULT_EMAIL_RETRY_DELAY_MS = 150;
export const DEFAULT_EMAIL_MAX_RETRIES = 1;
export const MAX_CAPTURED_EMAILS = 200;

export interface VerificationEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  code: string;
  expiresInMinutes: number;
  sentAt: Date;
}

export interface EmailDeliveryResult {
  sent: boolean;
  status: 'sent' | 'recorded';
  provider: 'resend' | 'test-recorder';
  messageId: string;
  from: string;
  to: string;
  expiresInMinutes: number;
  sentAt: Date;
}

export class EmailDeliveryError extends ServiceUnavailableError {
  public readonly providerStatusCode: number | null;
  public readonly providerErrorName: string | null;
  public readonly retryable: boolean;
  public readonly timedOut: boolean;
  public readonly providerDetail?: string;

  constructor(
    message: string,
    options?: {
      code?: string;
      providerStatusCode?: number | null;
      providerErrorName?: string | null;
      retryable?: boolean;
      timedOut?: boolean;
      providerDetail?: string;
    }
  ) {
    super(message, options?.code || 'EMAIL_DELIVERY_FAILED');
    this.name = 'EmailDeliveryError';
    this.providerStatusCode = options?.providerStatusCode ?? null;
    this.providerErrorName = options?.providerErrorName ?? null;
    this.retryable = options?.retryable ?? false;
    this.timedOut = options?.timedOut ?? false;
    this.providerDetail = options?.providerDetail;
  }
}

interface EmailServiceTestOptions {
  useResendInTest?: boolean;
  timeoutMs?: number;
  retryDelayMs?: number;
  maxRetries?: number;
}

let testOptions: EmailServiceTestOptions = {};

/**
 * Configures email transport options exclusively during automated Vitest execution.
 * Ignored in all non-test runtimes.
 */
export function setEmailServiceTestOptions(options: EmailServiceTestOptions): void {
  if (env.NODE_ENV !== 'test') return;
  testOptions = { ...options };
}

export function resetEmailServiceTestOptions(): void {
  testOptions = {};
}

// Test-only in-memory recorder. Never populated outside NODE_ENV=test.
export const sentVerificationEmails: VerificationEmailMessage[] = [];
export const sentLoginOtpEmails: LoginOtpEmailMessage[] = [];
export const sentStaffInvitationEmails: StaffInvitationEmailMessage[] = [];
export const sentStaffOtpEmails: StaffOtpEmailMessage[] = [];
export const sentTeamInvitationEmails: TeamInvitationEmailMessage[] = [];
export const sentOrderConfirmationEmails: OrderConfirmationEmailMessage[] = [];
export const sentLatePaymentRefundEmails: LatePaymentRefundEmailMessage[] = [];
export const sentBuyerRefundEmails: BuyerRefundEmailMessage[] = [];
export const sentEventCancelledBuyerEmails: EventCancelledBuyerEmailMessage[] = [];
export const sentEventCancelledOrganizerEmails: EventCancelledOrganizerEmailMessage[] = [];
export const sentPasswordResetEmails: PasswordResetEmailMessage[] = [];
export const sentPreLaunchConfirmationEmails: PreLaunchConfirmationEmailMessage[] = [];
export const sentPreLaunchTicketsLiveEmails: PreLaunchTicketsLiveEmailMessage[] = [];
export const sentWaitlistOfferEmails: WaitlistOfferEmailMessage[] = [];
export const sentTicketCancelledEmails: TicketCancelledEmailMessage[] = [];

export interface ContactFormEmailMessage {
  to: string;
  from: string;
  replyTo: string;
  subject: string;
  text: string;
  html: string;
  senderName: string;
  visitorSubject: string;
  messageBody: string;
  submittedAt: Date;
}

export const sentContactFormEmails: ContactFormEmailMessage[] = [];

export const ORDER_CONFIRMATION_TEMPLATE_VERSION = 1;
export const LATE_PAYMENT_REFUND_TEMPLATE_VERSION = 1;
export const BUYER_REFUND_TEMPLATE_VERSION = 1;
export const EVENT_CANCELLED_TEMPLATE_VERSION = 1;
export const PASSWORD_RESET_TEMPLATE_VERSION = 1;
export const PRE_LAUNCH_CONFIRMATION_TEMPLATE_VERSION = 1;
export const PRE_LAUNCH_TICKETS_LIVE_TEMPLATE_VERSION = 1;
export const WAITLIST_OFFER_TEMPLATE_VERSION = 1;
export const TICKET_CANCELLED_TEMPLATE_VERSION = 1;

export interface TicketCancelledSnapshotItem {
  tierName: string;
  quantity: number;
}

/**
 * Immutable cancellation-time snapshot for individual free/complimentary ticket
 * cancellation emails. Never stores QR codes, QR tokens, or access secrets.
 */
export interface TicketCancelledContentSnapshot {
  templateVersion: 1;
  eventId: string;
  orderId: string;
  fromEmail: string;
  orderNumber: string;
  recipientName: string;
  eventTitle: string;
  eventStartAtIso: string | null;
  eventTimezone: string | null;
  venueName: string | null;
  cancelledQuantity: number;
  isPartialCancellation: boolean;
  recipientRemainingActiveCount: number;
  orderRemainingActiveCount: number;
  isComplimentary: boolean;
  cancellationReason: string | null;
  cancelledAtIso: string;
  items: TicketCancelledSnapshotItem[];
}

export interface TicketCancelledEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  eventId: string;
  orderId: string;
  orderNumber: string;
  cancelledQuantity: number;
  isPartialCancellation: boolean;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
}

export interface WaitlistOfferContentSnapshot {
  templateVersion: 1;
  waitlistOfferId: string;
  eventId: string;
  clientOrigin: string;
  fromEmail: string;
  customerName: string;
  eventTitle: string;
  eventSlug: string;
  tierName: string;
  quantity: number;
  expiresInMinutes: number;
  expiresAtIso: string;
}

export interface WaitlistOfferEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  waitlistOfferId: string;
  eventTitle: string;
  eventSlug: string;
  tierName: string;
  quantity: number;
  claimUrl: string;
  declineUrl: string;
  expiresAt: Date;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
}

export interface PreLaunchConfirmationContentSnapshot {
  templateVersion: 1;
  eventId: string;
  entryId: string;
  clientOrigin: string;
  fromEmail: string;
  recipientName: string;
  eventTitle: string;
  eventSlug: string;
  eventStartAtIso: string | null;
  eventTimezone: string;
  venueName: string;
  city: string;
  organizerName: string;
}

export interface PreLaunchConfirmationEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  eventId: string;
  entryId: string;
  unsubscribeUrl: string;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
}

export interface PreLaunchTicketsLiveContentSnapshot {
  templateVersion: 1;
  eventId: string;
  entryId: string;
  clientOrigin: string;
  fromEmail: string;
  recipientName: string;
  eventTitle: string;
  eventSlug: string;
  eventStartAtIso: string | null;
  eventTimezone: string;
  venueName: string;
  city: string;
  organizerName: string;
}

export interface PreLaunchTicketsLiveEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  eventId: string;
  entryId: string;
  eventUrl: string;
  unsubscribeUrl: string;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
}

export interface EventCancelledBuyerContentSnapshot {
  templateVersion: 1;
  eventId: string;
  orderId: string;
  fromEmail: string;
  orderNumber: string;
  buyerName: string;
  eventTitle: string;
  eventStartAtIso?: string | null;
  cancelledAtIso: string;
  cancellationReason: string;
  ticketCount: number;
  orderTotalInCents: number;
  currency: string;
}

export interface EventCancelledBuyerEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  eventId: string;
  orderId: string;
  orderNumber: string;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
}

export interface EventCancelledOrganizerContentSnapshot {
  templateVersion: 1;
  eventId: string;
  fromEmail: string;
  organizerName: string;
  eventTitle: string;
  eventStartAtIso?: string | null;
  cancelledAtIso: string;
  actorEmail: string;
  cancellationReason: string;
  affectedOrdersCount: number;
  cancelledPendingOrdersCount: number;
}

export interface EventCancelledOrganizerEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  eventId: string;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
}

export type BuyerRefundNotificationKind = 'CONFIRMED' | 'MANUAL_REVIEW';

export interface BuyerRefundContentSnapshot {
  templateVersion: 1;
  orderRefundId: string;
  fromEmail: string;
  orderNumber: string;
  refundAmountInCents: number;
  currency: string;
  buyerName: string;
  eventTitle: string;
  ticketCount: number;
  isPartialRefund: boolean;
  stripeRefundId?: string | null;
  confirmedAtIso?: string | null;
  reasonSummary: string;
}

export interface BuyerRefundEmailMessage {
  kind: BuyerRefundNotificationKind;
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  orderNumber: string;
  orderRefundId: string;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
}

export type LatePaymentRefundNotificationKind = 'CONFIRMED' | 'MANUAL_REVIEW';

export interface LatePaymentRefundContentSnapshot {
  templateVersion: 1;
  orderRefundId: string;
  fromEmail: string;
  orderNumber: string;
  refundAmountInCents: number;
  currency: string;
  buyerName: string;
  eventTitle: string;
  stripeRefundId?: string | null;
  confirmedAtIso?: string | null;
  reasonSummary: string;
}

export interface LatePaymentRefundEmailMessage {
  kind: LatePaymentRefundNotificationKind;
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  orderNumber: string;
  orderRefundId: string;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
}

export interface EmailAttachment {
  filename: string;
  content: Buffer;
}

export interface OrderConfirmationSnapshotItem {
  tierName: string;
  quantity: number;
  unitPriceInCents: number;
  subtotalInCents: number;
  currency: string;
  validityStartAtIso: string | null;
  validityEndAtIso: string | null;
}

/**
 * Immutable fulfillment-time snapshot used to render buyer confirmation emails deterministically
 * across retries so Resend idempotency payload checks always see an identical message body.
 * Must NEVER contain bearer tokens (orderAccessToken) or individual QR ticket tokens.
 */
export interface OrderConfirmationContentSnapshot {
  templateVersion: 1;
  clientOrigin: string;
  fromEmail: string;
  orderNumber: string;
  purchaseDateIso: string;
  totalInCents: number;
  currency: string;
  buyerName: string;
  eventTitle: string;
  eventStartAtIso: string;
  eventEndAtIso: string | null;
  eventTimezone: string;
  venueName: string;
  venueAddress: string;
  city: string;
  country: string;
  organizerName: string;
  totalTickets: number;
  items: OrderConfirmationSnapshotItem[];
  isComplimentary?: boolean;
  complimentaryNote?: string | null;
  recoveryScope?: 'ORDER' | 'TICKET';
  targetTicketId?: string;
  targetTicketCode?: string;
  attachPdf?: boolean;
}

export interface OrderConfirmationEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  orderNumber: string;
  ticketAccessUrl: string;
  idempotencyKey: string;
  templateVersion: number;
  sentAt: Date;
  recoveryScope?: 'ORDER' | 'TICKET';
  targetTicketId?: string;
  attachmentFilenames?: string[];
}

export interface LoginOtpEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  code: string;
  expiresInMinutes: number;
  sentAt: Date;
}

export interface TeamInvitationEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  inviteUrl: string;
  eventTitle: string;
  organizerName: string;
  role: 'ADMIN' | 'HOST';
  expiresInDays: number;
  sentAt: Date;
}

export interface StaffOtpEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  code: string;
  eventTitle: string;
  expiresInMinutes: number;
  sentAt: Date;
}

export interface StaffInvitationEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  inviteUrl: string;
  eventTitle: string;
  organizerName: string;
  expiresInDays: number;
  sentAt: Date;
}

export interface PasswordResetContentSnapshot {
  templateVersion: 1;
  clientOrigin: string;
  fromEmail: string;
  recipientName: string;
  passwordResetTokenId: string;
  expiresInMinutes: number;
  expiresAtIso: string;
}

export interface PasswordResetEmailMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  resetUrl: string;
  passwordResetTokenId: string;
  idempotencyKey: string;
  templateVersion: number;
  expiresInMinutes: number;
  sentAt: Date;
}

function getActiveNodeEnv(): string {
  return (process.env.NODE_ENV || env.NODE_ENV || 'development').trim().toLowerCase();
}

function isTestCaptureActive(): boolean {
  if (env.NODE_ENV === 'production') {
    return false;
  }
  if (getActiveNodeEnv() !== 'test') {
    return false;
  }
  return !testOptions.useResendInTest;
}

function recordCapturedEmail<T>(bucket: T[], item: T): void {
  if (!isTestCaptureActive()) {
    return;
  }
  while (bucket.length >= MAX_CAPTURED_EMAILS) {
    bucket.shift();
  }
  bucket.push(item);
}

export function resetSentVerificationEmails(): void {
  sentVerificationEmails.length = 0;
}

export function resetSentLoginOtpEmails(): void {
  sentLoginOtpEmails.length = 0;
}

export function resetSentStaffInvitationEmails(): void {
  sentStaffInvitationEmails.length = 0;
}

export function resetSentStaffOtpEmails(): void {
  sentStaffOtpEmails.length = 0;
}

export function resetSentOrderConfirmationEmails(): void {
  sentOrderConfirmationEmails.length = 0;
}

export function resetSentBuyerRefundEmails(): void {
  sentBuyerRefundEmails.length = 0;
}

export function resetSentPasswordResetEmails(): void {
  sentPasswordResetEmails.length = 0;
}

export function resetSentContactFormEmails(): void {
  sentContactFormEmails.length = 0;
}

export function resetSentPreLaunchEmails(): void {
  sentPreLaunchConfirmationEmails.length = 0;
  sentPreLaunchTicketsLiveEmails.length = 0;
}

export function resetSentWaitlistOfferEmails(): void {
  sentWaitlistOfferEmails.length = 0;
}

export function resetSentTicketCancelledEmails(): void {
  sentTicketCancelledEmails.length = 0;
}

export function getLatestTicketCancelledEmail(
  email: string
): TicketCancelledEmailMessage | undefined {
  if (getActiveNodeEnv() !== 'test') {
    return undefined;
  }
  const normalized = normalizeEmail(email);
  for (let i = sentTicketCancelledEmails.length - 1; i >= 0; i--) {
    if (normalizeEmail(sentTicketCancelledEmails[i].to) === normalized) {
      return sentTicketCancelledEmails[i];
    }
  }
  return undefined;
}

export function getLatestWaitlistOfferEmail(
  email: string
): WaitlistOfferEmailMessage | undefined {
  if (getActiveNodeEnv() !== 'test') {
    return undefined;
  }
  const normalized = normalizeEmail(email);
  for (let i = sentWaitlistOfferEmails.length - 1; i >= 0; i--) {
    if (normalizeEmail(sentWaitlistOfferEmails[i].to) === normalized) {
      return sentWaitlistOfferEmails[i];
    }
  }
  return undefined;
}

export function getLatestPasswordResetEmail(
  email: string
): PasswordResetEmailMessage | undefined {
  if (getActiveNodeEnv() !== 'test') {
    return undefined;
  }
  const normalized = normalizeEmail(email);
  for (let i = sentPasswordResetEmails.length - 1; i >= 0; i--) {
    if (normalizeEmail(sentPasswordResetEmails[i].to) === normalized) {
      return sentPasswordResetEmails[i];
    }
  }
  return undefined;
}

export function getLatestOrderConfirmationEmail(
  email: string
): OrderConfirmationEmailMessage | undefined {
  if (getActiveNodeEnv() !== 'test') {
    return undefined;
  }
  const normalized = normalizeEmail(email);
  for (let i = sentOrderConfirmationEmails.length - 1; i >= 0; i--) {
    if (normalizeEmail(sentOrderConfirmationEmails[i].to) === normalized) {
      return sentOrderConfirmationEmails[i];
    }
  }
  return undefined;
}

export function getLatestVerificationEmail(email: string): VerificationEmailMessage | undefined {
  if (getActiveNodeEnv() !== 'test') {
    return undefined;
  }
  const normalized = normalizeEmail(email);
  for (let i = sentVerificationEmails.length - 1; i >= 0; i--) {
    if (normalizeEmail(sentVerificationEmails[i].to) === normalized) {
      return sentVerificationEmails[i];
    }
  }
  return undefined;
}

export function getLatestLoginOtpEmail(email: string): LoginOtpEmailMessage | undefined {
  if (getActiveNodeEnv() !== 'test') {
    return undefined;
  }
  const normalized = normalizeEmail(email);
  for (let i = sentLoginOtpEmails.length - 1; i >= 0; i--) {
    if (normalizeEmail(sentLoginOtpEmails[i].to) === normalized) {
      return sentLoginOtpEmails[i];
    }
  }
  return undefined;
}

export function getLatestStaffInvitationEmail(email: string): StaffInvitationEmailMessage | undefined {
  if (getActiveNodeEnv() !== 'test') {
    return undefined;
  }
  const normalized = normalizeEmail(email);
  for (let i = sentStaffInvitationEmails.length - 1; i >= 0; i--) {
    if (normalizeEmail(sentStaffInvitationEmails[i].to) === normalized) {
      return sentStaffInvitationEmails[i];
    }
  }
  return undefined;
}

export function getLatestStaffOtpEmail(email: string): StaffOtpEmailMessage | undefined {
  if (getActiveNodeEnv() !== 'test') {
    return undefined;
  }
  const normalized = normalizeEmail(email);
  for (let i = sentStaffOtpEmails.length - 1; i >= 0; i--) {
    if (normalizeEmail(sentStaffOtpEmails[i].to) === normalized) {
      return sentStaffOtpEmails[i];
    }
  }
  return undefined;
}

export function resolveEmailFrom(): string {
  const raw = sanitizeHeaderField(
    (process.env.EMAIL_FROM ?? env.EMAIL_FROM ?? '')
      .trim()
      .replace(/^["']+|["']+$/g, '')
      .trim()
  );
  return raw || DEFAULT_EMAIL_FROM;
}

function resolveResendApiKey(): string {
  return (process.env.RESEND_API_KEY ?? env.RESEND_API_KEY ?? '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

function sanitizeHeaderField(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export function sanitizeEmailLogMessage(raw: string, sensitiveValues: string[] = []): string {
  const clean = redactLogString(raw || 'Unknown error', sensitiveValues);
  return (clean || 'Unknown error').slice(0, 300);
}

export function maskEmailForLog(email: string): string {
  const atIndex = email.indexOf('@');
  if (atIndex <= 0) return '[redacted-email]';
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***${domain}`;
}

function getEffectiveTimeoutMs(): number {
  if (env.NODE_ENV === 'test' && typeof testOptions.timeoutMs === 'number' && testOptions.timeoutMs > 0) {
    return testOptions.timeoutMs;
  }
  return DEFAULT_EMAIL_TIMEOUT_MS;
}

function getEffectiveRetryDelayMs(): number {
  if (env.NODE_ENV === 'test' && typeof testOptions.retryDelayMs === 'number' && testOptions.retryDelayMs >= 0) {
    return testOptions.retryDelayMs;
  }
  return DEFAULT_EMAIL_RETRY_DELAY_MS;
}

function getEffectiveMaxRetries(): number {
  if (env.NODE_ENV === 'test' && typeof testOptions.maxRetries === 'number' && testOptions.maxRetries >= 0) {
    return testOptions.maxRetries;
  }
  return DEFAULT_EMAIL_MAX_RETRIES;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function classifyProviderError(error: {
  name?: string;
  statusCode?: number | null;
  message?: string;
}): EmailDeliveryError {
  const statusCode = typeof error.statusCode === 'number' ? error.statusCode : null;
  const providerErrorName = typeof error.name === 'string' && error.name.trim() ? error.name.trim() : null;
  const providerDetail = error.message ? `${error.name || 'error'}: ${error.message}` : error.name;

  if (statusCode === 401 || statusCode === 403) {
    return new EmailDeliveryError(
      'Verification email delivery failed due to provider authentication configuration.',
      {
        code: 'EMAIL_PROVIDER_AUTH_FAILED',
        providerStatusCode: statusCode,
        providerErrorName,
        retryable: false,
        providerDetail,
      }
    );
  }

  if (statusCode === 409) {
    const lowerName = (providerErrorName || '').toLowerCase();
    const lowerMsg = (error.message || '').toLowerCase();
    const isConcurrent =
      lowerName === 'concurrent_idempotent_requests' ||
      lowerMsg.includes('concurrent') ||
      lowerMsg.includes('still being processed') ||
      lowerMsg.includes('in progress');

    if (isConcurrent) {
      return new EmailDeliveryError(
        'An identical email request is currently being processed by the provider. Retry later.',
        {
          code: 'EMAIL_IDEMPOTENCY_CONCURRENT',
          providerStatusCode: 409,
          providerErrorName: providerErrorName || 'concurrent_idempotent_requests',
          retryable: true,
          providerDetail,
        }
      );
    }

    return new EmailDeliveryError(
      'Idempotency key conflict: email payload differs from an earlier request using the same key.',
      {
        code: 'EMAIL_IDEMPOTENCY_PAYLOAD_CONFLICT',
        providerStatusCode: 409,
        providerErrorName: providerErrorName || 'invalid_idempotent_request',
        retryable: false,
        providerDetail,
      }
    );
  }

  if (statusCode === 429) {
    return new EmailDeliveryError(
      'Email delivery provider is temporarily rate-limited. Please try again shortly.',
      {
        code: 'EMAIL_PROVIDER_RATE_LIMITED',
        providerStatusCode: 429,
        providerErrorName,
        retryable: false,
        providerDetail,
      }
    );
  }

  if (statusCode !== null && statusCode >= 400 && statusCode < 500) {
    return new EmailDeliveryError(
      'Unable to send verification email. Please verify your email address and try again.',
      {
        code: 'EMAIL_DELIVERY_REJECTED',
        providerStatusCode: statusCode,
        providerErrorName,
        retryable: false,
        providerDetail,
      }
    );
  }

  if (statusCode !== null && statusCode >= 500) {
    return new EmailDeliveryError(
      'Verification email service is temporarily unavailable. Please try again shortly.',
      {
        code: 'EMAIL_PROVIDER_UNAVAILABLE',
        providerStatusCode: statusCode,
        providerErrorName,
        retryable: true,
        providerDetail,
      }
    );
  }

  return new EmailDeliveryError(
    'Unable to reach the email delivery service. Please try again shortly.',
    {
      code: 'EMAIL_NETWORK_ERROR',
      providerStatusCode: null,
      providerErrorName,
      retryable: true,
      providerDetail,
    }
  );
}

async function sendSingleResendAttempt(params: {
  resend: Resend;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  attachments?: EmailAttachment[];
  idempotencyKey?: string;
  timeoutMs: number;
}): Promise<{ messageId: string }> {
  const controller = new AbortController();
  let didTimeout = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      didTimeout = true;
      controller.abort();
      reject(
        new EmailDeliveryError(
          'Email delivery timed out while contacting the email provider. Please try again.',
          {
            code: 'EMAIL_DELIVERY_TIMEOUT',
            providerStatusCode: null,
            retryable: true,
            timedOut: true,
          }
        )
      );
    }, params.timeoutMs);
  });

  try {
    const requestOptions: Record<string, unknown> = {
      signal: controller.signal,
    };
    if (params.idempotencyKey) {
      requestOptions.idempotencyKey = params.idempotencyKey;
    }

    const sendPromise = params.resend.emails.send(
      {
        from: params.from,
        to: [params.to],
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
        subject: params.subject,
        text: params.text,
        html: params.html,
        ...(params.attachments && params.attachments.length > 0
          ? {
            attachments: params.attachments.map((att) => ({
              filename: att.filename,
              content: att.content,
            })),
          }
          : {}),
      },
      requestOptions as any
    );
    // Prevent unhandled rejection warnings if timeout rejects first
    sendPromise.catch(() => { });

    const response = await Promise.race([sendPromise, timeoutPromise]);

    if (didTimeout) {
      throw new EmailDeliveryError(
        'Email delivery timed out while contacting the email provider. Please try again.',
        {
          code: 'EMAIL_DELIVERY_TIMEOUT',
          providerStatusCode: null,
          retryable: true,
          timedOut: true,
        }
      );
    }

    if (response.error) {
      throw classifyProviderError(response.error);
    }

    const messageId = response.data?.id;
    if (!messageId) {
      throw new EmailDeliveryError('Email provider did not return a message identifier.', {
        code: 'EMAIL_INVALID_PROVIDER_RESPONSE',
        providerStatusCode: null,
        retryable: true,
      });
    }

    return { messageId };
  } catch (err: any) {
    if (err instanceof EmailDeliveryError) {
      throw err;
    }

    if (didTimeout || err?.name === 'AbortError') {
      throw new EmailDeliveryError(
        'Email delivery timed out while contacting the email provider. Please try again.',
        {
          code: 'EMAIL_DELIVERY_TIMEOUT',
          providerStatusCode: null,
          retryable: true,
          timedOut: true,
        }
      );
    }

    throw new EmailDeliveryError(
      'Unable to reach the email delivery service. Please try again shortly.',
      {
        code: 'EMAIL_NETWORK_ERROR',
        providerStatusCode: null,
        retryable: true,
      }
    );
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function sendVerificationOtpEmail(params: {
  to: string;
  name: string;
  code: string;
  expiresInMinutes?: number;
  idempotencyKey?: string;
}): Promise<EmailDeliveryResult> {
  const expiresInMinutes = params.expiresInMinutes ?? 10;
  const from = resolveEmailFrom();
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanName = sanitizeHeaderField(params.name || 'there') || 'there';
  const cleanCode = sanitizeHeaderField(params.code);
  const subject = `${cleanCode} is your Outside.vip verification code`;

  const text = [
    `Hi ${cleanName},`,
    '',
    `Your Outside.vip verification code is: ${cleanCode}`,
    '',
    `This single-use code expires in ${expiresInMinutes} minutes.`,
    'If you did not request this code, you can safely ignore this email.',
  ].join('\n');

  const escapedName = escapeHtml(cleanName);
  const escapedCode = escapeHtml(cleanCode);
  const escapedExpiry = escapeHtml(String(expiresInMinutes));

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0A0A0C; color: #F5F5F7; padding: 32px; border-radius: 16px; max-width: 520px; margin: 0 auto;">
      <p style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; margin: 0 0 8px;">Outside.vip Security</p>
      <h1 style="font-size: 24px; margin: 0 0 16px; color: #FFFFFF;">Verify your email address</h1>
      <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2;">
        Hi ${escapedName}, enter the 6-digit verification code below to verify your email address and unlock organizer capabilities on Outside.vip:
      </p>
      <div style="margin: 24px 0; padding: 18px 24px; background: #141418; border: 1px solid #2A2A32; border-radius: 12px; text-align: center;">
        <span style="font-family: monospace; font-size: 32px; font-weight: 700; letter-spacing: 0.25em; color: #FF5500;">${escapedCode}</span>
      </div>
      <p style="font-size: 13px; color: #8E8E99; margin-top: 16px;">
        This code is single-use and expires in <strong>${escapedExpiry} minutes</strong>.
      </p>
    </div>
  `.trim();

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  // Preserve the in-memory test recorder strictly for isolated Vitest runs
  if (activeNodeEnv === 'test' && !shouldUseResendInTest) {
    const message: VerificationEmailMessage = {
      to,
      from,
      subject,
      text,
      html,
      code: cleanCode,
      expiresInMinutes,
      sentAt,
    };
    recordCapturedEmail(sentVerificationEmails, message);
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from,
      to,
      expiresInMinutes,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Verification email aborted for ${maskEmailForLog(to)}: RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Email delivery service is not configured. Please try again later.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const retryDelayMs = getEffectiveRetryDelayMs();
  const maxRetries = getEffectiveMaxRetries();
  const sensitiveValues = [resendApiKey, cleanCode, params.code];

  let lastError: EmailDeliveryError | null = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const { messageId } = await sendSingleResendAttempt({
        resend,
        from,
        to,
        subject,
        text,
        html,
        idempotencyKey: params.idempotencyKey,
        timeoutMs,
      });

      return {
        sent: true,
        status: 'sent',
        provider: 'resend',
        messageId,
        from,
        to,
        expiresInMinutes,
        sentAt,
      };
    } catch (err) {
      const deliveryError =
        err instanceof EmailDeliveryError
          ? err
          : classifyProviderError({ message: err instanceof Error ? err.message : undefined });
      lastError = deliveryError;

      const canRetry = deliveryError.retryable && attempt <= maxRetries;
      const safeDetail = sanitizeEmailLogMessage(
        deliveryError.providerDetail || deliveryError.message,
        sensitiveValues
      );

      if (canRetry) {
        console.warn(
          `[EmailService] Transient Resend failure on attempt ${attempt} for ${maskEmailForLog(to)} (code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}. Retrying with matching idempotency key.`
        );
        await sleep(retryDelayMs);
        continue;
      }

      console.error(
        `[EmailService] Verification email delivery failed for ${maskEmailForLog(to)} after ${attempt} attempt(s) (code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}`
      );
      throw deliveryError;
    }
  }

  throw lastError!;
}

export async function sendStaffInvitationEmail(params: {
  to: string;
  eventTitle: string;
  organizerName: string;
  inviteUrl: string;
  expiresInDays?: number;
  idempotencyKey?: string;
}): Promise<EmailDeliveryResult> {
  const expiresInDays = params.expiresInDays ?? 7;
  const from = resolveEmailFrom();
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanTitle = sanitizeHeaderField(params.eventTitle);
  const cleanOrganizer = sanitizeHeaderField(params.organizerName || 'An event organizer');
  const cleanUrl = params.inviteUrl.trim();
  const subject = `You're invited to scan tickets for ${cleanTitle} on Outside.vip`;

  const text = [
    `Hi,`,
    '',
    `${cleanOrganizer} has invited you to join the door check-in staff for "${cleanTitle}" on Outside.vip.`,
    '',
    `Accept your invitation and access the ticket scanner here:`,
    cleanUrl,
    '',
    `This invitation link expires in ${expiresInDays} days.`,
    'You will need to verify your email and authenticate appropriately before receiving scanner access.',
    '',
    'If you were not expecting this invitation, you can safely ignore this email.',
  ].join('\n');

  const escapedTitle = escapeHtml(cleanTitle);
  const escapedOrganizer = escapeHtml(cleanOrganizer);
  const escapedUrl = escapeHtml(cleanUrl);
  const escapedDays = escapeHtml(String(expiresInDays));

  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapedTitle} - Staff Invitation</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 540px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; font-weight: 700; margin: 0 0 12px 0;">Outside.vip Event Staff</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 16px 0; color: #FFFFFF; line-height: 1.3;">You're invited to scan tickets</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 14px 0;">
            <strong style="color: #FFFFFF;">${escapedOrganizer}</strong> has invited you to join the door staff team for <strong style="color: #FFFFFF;">${escapedTitle}</strong> on Outside.vip.
          </p>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 28px 0;">
            As a scanner staff member, you will be able to scan attendee tickets and admit guests at the door.
          </p>
          
          <!-- Bulletproof Email CTA Button -->
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin: 0 auto 28px auto;">
            <tr>
              <td align="center" bgcolor="#FF5500" style="border-radius: 10px;">
                <a href="${escapedUrl}" target="_blank" rel="noopener noreferrer" style="font-size: 15px; font-weight: 600; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #FFFFFF; text-decoration: none; padding: 14px 32px; border-radius: 10px; border: 1px solid #FF5500; display: inline-block; mso-padding-alt: 0;">
                  <!--[if mso]><i style="letter-spacing: 32px; mso-font-width: -100%; mso-text-raise: 20pt">&nbsp;</i><![endif]-->
                  <span style="mso-text-raise: 10pt; font-weight: 600; color: #FFFFFF;">Accept Staff Invitation</span>
                  <!--[if mso]><i style="letter-spacing: 32px; mso-font-width: -100%">&nbsp;</i><![endif]-->
                </a>
              </td>
            </tr>
          </table>

          <p style="font-size: 13px; line-height: 1.5; color: #8E8E99; margin: 0 0 16px 0; border-top: 1px solid #22222A; padding-top: 20px;">
            This invitation link is valid for <strong style="color: #FFFFFF;">${escapedDays} days</strong>. You will need to verify your email and authenticate appropriately before receiving scanner access.
          </p>
          <p style="font-size: 12px; line-height: 1.5; color: #6E6E78; margin: 0;">
            If the button above does not work, click or copy and paste this link in your browser:<br/>
            <a href="${escapedUrl}" target="_blank" rel="noopener noreferrer" style="color: #FF5500; text-decoration: underline; word-break: break-all; font-size: 12px; display: inline-block; margin-top: 4px;">${escapedUrl}</a>
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (activeNodeEnv === 'test' && !shouldUseResendInTest) {
    const message: StaffInvitationEmailMessage = {
      to,
      from,
      subject,
      text,
      html,
      inviteUrl: params.inviteUrl,
      eventTitle: cleanTitle,
      organizerName: cleanOrganizer,
      expiresInDays,
      sentAt,
    };
    recordCapturedEmail(sentStaffInvitationEmails, message);
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from,
      to,
      expiresInMinutes: expiresInDays * 24 * 60,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Staff invitation email aborted for ${maskEmailForLog(to)}: RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Email delivery service is not configured. Please try again later.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const retryDelayMs = getEffectiveRetryDelayMs();
  const maxRetries = getEffectiveMaxRetries();
  const sensitiveValues = [resendApiKey, params.inviteUrl];

  let lastError: EmailDeliveryError | null = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const { messageId } = await sendSingleResendAttempt({
        resend,
        from,
        to,
        subject,
        text,
        html,
        idempotencyKey: params.idempotencyKey,
        timeoutMs,
      });

      return {
        sent: true,
        status: 'sent',
        provider: 'resend',
        messageId,
        from,
        to,
        expiresInMinutes: expiresInDays * 24 * 60,
        sentAt,
      };
    } catch (err) {
      const deliveryError =
        err instanceof EmailDeliveryError
          ? err
          : classifyProviderError({ message: err instanceof Error ? err.message : undefined });
      lastError = deliveryError;

      const canRetry = deliveryError.retryable && attempt <= maxRetries;
      const safeDetail = sanitizeEmailLogMessage(
        deliveryError.providerDetail || deliveryError.message,
        sensitiveValues
      );

      if (canRetry) {
        console.warn(
          `[EmailService] Transient Resend failure on attempt ${attempt} for ${maskEmailForLog(to)}: ${safeDetail}. Retrying.`
        );
        await sleep(retryDelayMs);
        continue;
      }

      console.error(
        `[EmailService] Staff invitation email delivery failed for ${maskEmailForLog(to)} after ${attempt} attempt(s): ${safeDetail}`
      );
      throw deliveryError;
    }
  }

  throw lastError!;
}

export async function sendStaffOtpEmail(params: {
  to: string;
  code: string;
  eventTitle: string;
  expiresInMinutes?: number;
  idempotencyKey?: string;
}): Promise<EmailDeliveryResult> {
  const expiresInMinutes = params.expiresInMinutes ?? 10;
  const from = resolveEmailFrom();
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanTitle = sanitizeHeaderField(params.eventTitle);
  const cleanCode = sanitizeHeaderField(params.code);
  const subject = `${cleanCode} is your Outside.vip scanner staff access code`;

  const text = [
    `Hi,`,
    '',
    `Your verification code to access ticket scanning for "${cleanTitle}" on Outside.vip is: ${cleanCode}`,
    '',
    `This single-use code expires in ${expiresInMinutes} minutes.`,
    'If you did not request this code, you can safely ignore this email.',
  ].join('\n');

  const escapedTitle = escapeHtml(cleanTitle);
  const escapedCode = escapeHtml(cleanCode);
  const escapedExpiry = escapeHtml(String(expiresInMinutes));

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0A0A0C; color: #F5F5F7; padding: 32px; border-radius: 16px; max-width: 520px; margin: 0 auto;">
      <p style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; margin: 0 0 8px;">Outside.vip Staff Security</p>
      <h1 style="font-size: 24px; margin: 0 0 16px; color: #FFFFFF;">Scanner Verification Code</h1>
      <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2;">
        Enter the 6-digit verification code below to verify your email and access ticket scanning for <strong>${escapedTitle}</strong>:
      </p>
      <div style="margin: 24px 0; padding: 18px 24px; background: #141418; border: 1px solid #2A2A32; border-radius: 12px; text-align: center;">
        <span style="font-family: monospace; font-size: 32px; font-weight: 700; letter-spacing: 0.25em; color: #FF5500;">${escapedCode}</span>
      </div>
      <p style="font-size: 13px; color: #8E8E99; margin-top: 16px;">
        This code is single-use and expires in <strong>${escapedExpiry} minutes</strong>.
      </p>
    </div>
  `.trim();

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (activeNodeEnv === 'test' && !shouldUseResendInTest) {
    const message: StaffOtpEmailMessage = {
      to,
      from,
      subject,
      text,
      html,
      code: cleanCode,
      eventTitle: cleanTitle,
      expiresInMinutes,
      sentAt,
    };
    recordCapturedEmail(sentStaffOtpEmails, message);
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from,
      to,
      expiresInMinutes,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Staff OTP email aborted for ${maskEmailForLog(to)}: RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Email delivery service is not configured. Please try again later.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const retryDelayMs = getEffectiveRetryDelayMs();
  const maxRetries = getEffectiveMaxRetries();
  const sensitiveValues = [resendApiKey, cleanCode, params.code];

  let lastError: EmailDeliveryError | null = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const { messageId } = await sendSingleResendAttempt({
        resend,
        from,
        to,
        subject,
        text,
        html,
        idempotencyKey: params.idempotencyKey,
        timeoutMs,
      });

      return {
        sent: true,
        status: 'sent',
        provider: 'resend',
        messageId,
        from,
        to,
        expiresInMinutes,
        sentAt,
      };
    } catch (err) {
      const deliveryError =
        err instanceof EmailDeliveryError
          ? err
          : classifyProviderError({ message: err instanceof Error ? err.message : undefined });
      lastError = deliveryError;

      const canRetry = deliveryError.retryable && attempt <= maxRetries;
      const safeDetail = sanitizeEmailLogMessage(
        deliveryError.providerDetail || deliveryError.message,
        sensitiveValues
      );

      if (canRetry) {
        console.warn(
          `[EmailService] Transient Resend failure on attempt ${attempt} for ${maskEmailForLog(to)}: ${safeDetail}. Retrying.`
        );
        await sleep(retryDelayMs);
        continue;
      }

      console.error(
        `[EmailService] Staff OTP email delivery failed for ${maskEmailForLog(to)} after ${attempt} attempt(s): ${safeDetail}`
      );
      throw deliveryError;
    }
  }

  throw lastError!;
}

export async function sendTeamInvitationEmail(params: {
  to: string;
  eventTitle: string;
  organizerName: string;
  role: 'ADMIN' | 'HOST';
  inviteUrl: string;
  expiresInDays?: number;
  idempotencyKey?: string;
}): Promise<EmailDeliveryResult> {
  const expiresInDays = params.expiresInDays ?? 7;
  const from = resolveEmailFrom();
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanTitle = sanitizeHeaderField(params.eventTitle);
  const cleanOrganizer = sanitizeHeaderField(params.organizerName || 'An event organizer');
  const roleName = params.role === 'HOST' ? 'Event Host' : 'Event Admin';
  const cleanUrl = params.inviteUrl.trim();
  const subject = `You're invited to join the event team as ${roleName} for ${cleanTitle} on Outside.vip`;

  const text = [
    `Hi,`,
    '',
    `${cleanOrganizer} has invited you to join the event team as ${roleName} for "${cleanTitle}" on Outside.vip.`,
    '',
    `Accept your invitation here:`,
    cleanUrl,
    '',
    `This invitation link expires in ${expiresInDays} days.`,
    'You must sign in with a verified Outside.vip account matching this email address to accept.',
    '',
    'If you were not expecting this invitation, you can safely ignore this email.',
  ].join('\n');

  const escapedTitle = escapeHtml(cleanTitle);
  const escapedOrganizer = escapeHtml(cleanOrganizer);
  const escapedUrl = escapeHtml(cleanUrl);
  const escapedRole = escapeHtml(roleName);
  const escapedDays = escapeHtml(String(expiresInDays));

  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapedTitle} - ${escapedRole} Invitation</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 540px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; font-weight: 700; margin: 0 0 12px 0;">Outside.vip Event Team</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 16px 0; color: #FFFFFF; line-height: 1.3;">You're invited as ${escapedRole}</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 14px 0;">
            <strong style="color: #FFFFFF;">${escapedOrganizer}</strong> has invited you to join the team for <strong style="color: #FFFFFF;">${escapedTitle}</strong> on Outside.vip as <strong style="color: #FFFFFF;">${escapedRole}</strong>.
          </p>
          
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin: 0 auto 28px auto;">
            <tr>
              <td align="center" bgcolor="#FF5500" style="border-radius: 10px;">
                <a href="${escapedUrl}" target="_blank" rel="noopener noreferrer" style="font-size: 15px; font-weight: 600; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #FFFFFF; text-decoration: none; padding: 14px 32px; border-radius: 10px; border: 1px solid #FF5500; display: inline-block;">
                  <span style="font-weight: 600; color: #FFFFFF;">Accept Invitation</span>
                </a>
              </td>
            </tr>
          </table>

          <p style="font-size: 13px; line-height: 1.5; color: #8E8E99; margin: 0 0 16px 0; border-top: 1px solid #22222A; padding-top: 20px;">
            This invitation link is valid for <strong style="color: #FFFFFF;">${escapedDays} days</strong>. You must sign in with a verified Outside.vip account matching this email address to accept.
          </p>
          <p style="font-size: 12px; line-height: 1.5; color: #6E6E78; margin: 0;">
            If the button above does not work, paste this link into your browser:<br/>
            <a href="${escapedUrl}" target="_blank" rel="noopener noreferrer" style="color: #FF5500; text-decoration: underline; word-break: break-all; font-size: 12px; display: inline-block; margin-top: 4px;">${escapedUrl}</a>
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (activeNodeEnv === 'test' && !shouldUseResendInTest) {
    const message: TeamInvitationEmailMessage = {
      to,
      from,
      subject,
      text,
      html,
      inviteUrl: params.inviteUrl,
      eventTitle: cleanTitle,
      organizerName: cleanOrganizer,
      role: params.role,
      expiresInDays,
      sentAt,
    };
    recordCapturedEmail(sentTeamInvitationEmails, message);
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from,
      to,
      expiresInMinutes: expiresInDays * 24 * 60,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Team invitation email aborted for ${maskEmailForLog(to)}: RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Email delivery service is not configured. Please try again later.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const retryDelayMs = getEffectiveRetryDelayMs();
  const maxRetries = getEffectiveMaxRetries();
  const sensitiveValues = [resendApiKey];

  let lastError: EmailDeliveryError | null = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const { messageId } = await sendSingleResendAttempt({
        resend,
        from,
        to,
        subject,
        text,
        html,
        idempotencyKey: params.idempotencyKey,
        timeoutMs,
      });

      return {
        sent: true,
        status: 'sent',
        provider: 'resend',
        messageId,
        from,
        to,
        expiresInMinutes: expiresInDays * 24 * 60,
        sentAt,
      };
    } catch (err) {
      const deliveryError =
        err instanceof EmailDeliveryError
          ? err
          : classifyProviderError({ message: err instanceof Error ? err.message : undefined });
      lastError = deliveryError;

      const canRetry = deliveryError.retryable && attempt <= maxRetries;
      const safeDetail = sanitizeEmailLogMessage(
        deliveryError.providerDetail || deliveryError.message,
        sensitiveValues
      );

      if (canRetry) {
        console.warn(
          `[EmailService] Transient Resend failure on attempt ${attempt} for ${maskEmailForLog(to)}: ${safeDetail}. Retrying.`
        );
        await sleep(retryDelayMs);
        continue;
      }

      console.error(
        `[EmailService] Team invitation email delivery failed for ${maskEmailForLog(to)} after ${attempt} attempt(s): ${safeDetail}`
      );
      throw deliveryError;
    }
  }

  throw lastError!;
}

export async function sendLoginOtpEmail(params: {
  to: string;
  name?: string;
  code: string;
  expiresInMinutes?: number;
  idempotencyKey?: string;
}): Promise<EmailDeliveryResult> {
  const expiresInMinutes = params.expiresInMinutes ?? 10;
  const from = resolveEmailFrom();
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanName = sanitizeHeaderField(params.name || 'there') || 'there';
  const cleanCode = sanitizeHeaderField(params.code);
  const subject = `${cleanCode} is your Outside.vip sign-in code`;

  const text = [
    `Hi ${cleanName},`,
    '',
    `Your Outside.vip sign-in code is: ${cleanCode}`,
    '',
    `This single-use code expires in ${expiresInMinutes} minutes.`,
    'If you did not request this sign-in code, you can safely ignore this email.',
  ].join('\n');

  const escapedName = escapeHtml(cleanName);
  const escapedCode = escapeHtml(cleanCode);
  const escapedExpiry = escapeHtml(String(expiresInMinutes));

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0A0A0C; color: #F5F5F7; padding: 32px; border-radius: 16px; max-width: 520px; margin: 0 auto;">
      <p style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; margin: 0 0 8px;">Outside.vip Security</p>
      <h1 style="font-size: 24px; margin: 0 0 16px; color: #FFFFFF;">Your Sign-In Code</h1>
      <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2;">
        Hi ${escapedName}, enter the 6-digit single-use code below to sign in to your Outside.vip account:
      </p>
      <div style="margin: 24px 0; padding: 18px 24px; background: #141418; border: 1px solid #2A2A32; border-radius: 12px; text-align: center;">
        <span style="font-family: monospace; font-size: 32px; font-weight: 700; letter-spacing: 0.25em; color: #FF5500;">${escapedCode}</span>
      </div>
      <p style="font-size: 13px; color: #8E8E99; margin-top: 16px;">
        This code is single-use and expires in <strong>${escapedExpiry} minutes</strong>. If you did not request this code, you can safely ignore this email.
      </p>
    </div>
  `.trim();

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (activeNodeEnv === 'test' && !shouldUseResendInTest) {
    const message: LoginOtpEmailMessage = {
      to,
      from,
      subject,
      text,
      html,
      code: cleanCode,
      expiresInMinutes,
      sentAt,
    };
    recordCapturedEmail(sentLoginOtpEmails, message);
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from,
      to,
      expiresInMinutes,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Login OTP email aborted for ${maskEmailForLog(to)}: RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Email delivery service is not configured. Please try again later.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const retryDelayMs = getEffectiveRetryDelayMs();
  const maxRetries = getEffectiveMaxRetries();
  const sensitiveValues = [resendApiKey, cleanCode, params.code];

  let lastError: EmailDeliveryError | null = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const { messageId } = await sendSingleResendAttempt({
        resend,
        from,
        to,
        subject,
        text,
        html,
        idempotencyKey: params.idempotencyKey,
        timeoutMs,
      });

      return {
        sent: true,
        status: 'sent',
        provider: 'resend',
        messageId,
        from,
        to,
        expiresInMinutes,
        sentAt,
      };
    } catch (err) {
      const deliveryError =
        err instanceof EmailDeliveryError
          ? err
          : classifyProviderError({ message: err instanceof Error ? err.message : undefined });
      lastError = deliveryError;

      const canRetry = deliveryError.retryable && attempt <= maxRetries;
      const safeDetail = sanitizeEmailLogMessage(
        deliveryError.providerDetail || deliveryError.message,
        sensitiveValues
      );

      if (canRetry) {
        console.warn(
          `[EmailService] Transient Resend failure on attempt ${attempt} for ${maskEmailForLog(to)}: ${safeDetail}. Retrying.`
        );
        await sleep(retryDelayMs);
        continue;
      }

      console.error(
        `[EmailService] Login OTP email delivery failed for ${maskEmailForLog(to)} after ${attempt} attempt(s): ${safeDetail}`
      );
      throw deliveryError;
    }
  }

  throw lastError!;
}

function formatDeterministicDateTime(isoDate: string, timeZone?: string | null): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) {
    return isoDate;
  }
  const safeTz = (timeZone || '').trim() || 'UTC';
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: safeTz,
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'UTC',
      timeZoneName: 'short',
    }).format(date);
  }
}

function formatDeterministicDateRange(
  startIso: string,
  endIso?: string | null,
  timeZone?: string | null
): string {
  const startFormatted = formatDeterministicDateTime(startIso, timeZone);
  if (!endIso) {
    return startFormatted;
  }
  const endFormatted = formatDeterministicDateTime(endIso, timeZone);
  return `${startFormatted} – ${endFormatted}`;
}

function formatDeterministicMoney(
  cents: number,
  currency: string,
  zeroLabel = 'Free'
): string {
  const safeCurrency = (currency || 'USD').trim().toUpperCase() || 'USD';
  let formatted: string;
  try {
    formatted = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: safeCurrency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(cents / 100);
  } catch {
    formatted = `${safeCurrency} ${(cents / 100).toFixed(2)}`;
  }
  return cents === 0 ? `${formatted} (${zeroLabel})` : formatted;
}

/**
 * Normalizes a client base origin (http/https scheme + host + optional non-root path, no trailing slashes)
 * for snapshotting at fulfillment time so confirmation URLs stay identical across retries even
 * if CLIENT_URL changes later. Rejects unsupported protocols or malformed URLs.
 */
export function normalizeClientOrigin(rawOrigin?: string | null): string {
  const candidate = (rawOrigin ?? process.env.CLIENT_URL ?? env.CLIENT_URL ?? 'http://localhost:5173')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim()
    .replace(/\/+$/, '');

  if (!candidate) {
    return 'http://localhost:5173';
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Invalid CLIENT_URL: must be a valid http or https URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported CLIENT_URL protocol "${parsed.protocol}": only http: and https: are allowed`
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Builds the canonical buyer ticket-access URL reusing the existing /orders/:orderNumber route
 * and orderAccessToken bearer credential. Prefers the snapshotted clientOrigin when provided so
 * retries produce identical URLs regardless of subsequent CLIENT_URL changes.
 * Never includes PII or individual QR ticket tokens.
 */
export function buildOrderTicketAccessUrl(
  orderNumber: string,
  orderAccessToken: string,
  clientOrigin?: string | null
): string {
  const baseUrl = normalizeClientOrigin(clientOrigin);
  return `${baseUrl}/orders/${encodeURIComponent(orderNumber)}?token=${encodeURIComponent(orderAccessToken)}`;
}

function getScopedTicketAccessSecret(): string {
  return (
    process.env.SESSION_SECRET?.trim() ||
    env.SESSION_SECRET?.trim() ||
    env.JWT_SECRET.trim()
  );
}

export const SCOPED_TICKET_ACCESS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SCOPED_TICKET_TOKEN_RE = /^st_([0-9a-z]+)\.([A-Za-z0-9_-]{43})$/;

/**
 * Computes a bounded-lifetime deterministic HMAC bearer token scoped strictly to one
 * (orderId, ticketId) pair without exposing the order-wide orderAccessToken or the QR ticketToken.
 */
export function computeScopedTicketAccessToken(params: {
  orderId: string;
  ticketId: string;
  orderAccessToken: string;
  expiresAtMs?: number;
}): string {
  const expiresAtMs =
    typeof params.expiresAtMs === 'number' && Number.isFinite(params.expiresAtMs)
      ? Math.floor(params.expiresAtMs)
      : Date.now() + SCOPED_TICKET_ACCESS_TTL_MS;
  const expBase36 = Math.max(0, expiresAtMs).toString(36);
  const mac = crypto
    .createHmac('sha256', getScopedTicketAccessSecret())
    .update(
      `single_ticket_access_v2:${params.orderId}:${params.ticketId}:${expBase36}:${params.orderAccessToken}`,
      'utf8'
    )
    .digest('base64url');
  return `st_${expBase36}.${mac}`;
}

export function verifyScopedTicketAccessToken(params: {
  orderId: string;
  ticketId: string;
  orderAccessToken: string;
  suppliedToken: string;
  nowMs?: number;
}): boolean {
  if (
    !params.orderId ||
    !params.ticketId ||
    !params.orderAccessToken ||
    !params.suppliedToken
  ) {
    return false;
  }
  const match = SCOPED_TICKET_TOKEN_RE.exec(params.suppliedToken);
  if (!match) {
    return false;
  }
  const expiresAtMs = Number.parseInt(match[1], 36);
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs) {
    return false;
  }
  const expected = computeScopedTicketAccessToken({
    orderId: params.orderId,
    ticketId: params.ticketId,
    orderAccessToken: params.orderAccessToken,
    expiresAtMs,
  });
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(params.suppliedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function buildSingleTicketAccessUrl(
  orderNumber: string,
  ticketId: string,
  ticketAccessToken: string,
  clientOrigin?: string | null
): string {
  const baseUrl = normalizeClientOrigin(clientOrigin);
  return `${baseUrl}/orders/${encodeURIComponent(orderNumber)}?ticketId=${encodeURIComponent(ticketId)}&ticketAccess=${encodeURIComponent(ticketAccessToken)}`;
}

/**
 * Builds the canonical frontend password-reset URL from CLIENT_URL (or snapshotted origin).
 */
export function buildPasswordResetUrl(
  resetToken: string,
  clientOrigin?: string | null
): string {
  const baseUrl = normalizeClientOrigin(clientOrigin);
  return `${baseUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;
}

/**
 * Builds the canonical frontend waitlist-offer claim URL from CLIENT_URL (or snapshotted origin).
 */
export function buildWaitlistOfferClaimUrl(
  eventSlug: string,
  offerToken: string,
  clientOrigin?: string | null
): string {
  const baseUrl = normalizeClientOrigin(clientOrigin);
  return `${baseUrl}/events/${encodeURIComponent(eventSlug)}?offerToken=${encodeURIComponent(offerToken)}`;
}

/**
 * Builds the canonical frontend waitlist-offer decline confirmation URL.
 * Points to an explicit confirmation action on the event page (never auto-declining on GET).
 */
export function buildWaitlistOfferDeclineUrl(
  eventSlug: string,
  offerToken: string,
  clientOrigin?: string | null
): string {
  const baseUrl = normalizeClientOrigin(clientOrigin);
  return `${baseUrl}/events/${encodeURIComponent(eventSlug)}?offerToken=${encodeURIComponent(offerToken)}&action=decline`;
}

/**
 * Pure deterministic renderer for buyer ticket confirmation emails.
 * Given an immutable fulfillment snapshot and canonical ticket-access URL, produces identical
 * subject, plain text, and HTML across retries to satisfy Resend idempotency payload rules.
 */
export function renderOrderConfirmationEmail(params: {
  to: string;
  from?: string;
  snapshot: OrderConfirmationContentSnapshot;
  ticketAccessUrl: string;
}): {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
} {
  const { snapshot } = params;
  const from = sanitizeHeaderField(
    params.from || snapshot.fromEmail || resolveEmailFrom()
  );
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanTitle = sanitizeHeaderField(snapshot.eventTitle || 'Outside.vip Event');
  const cleanOrderNumber = sanitizeHeaderField(snapshot.orderNumber);
  const cleanBuyerName = sanitizeHeaderField(snapshot.buyerName || 'Attendee') || 'Attendee';
  const cleanOrganizer = sanitizeHeaderField(snapshot.organizerName || 'Outside.vip');
  const cleanUrl = params.ticketAccessUrl.trim();

  const isComplimentary = Boolean(snapshot.isComplimentary);
  const zeroMoneyLabel = isComplimentary ? 'Complimentary' : 'Free';

  const eventDateRange = formatDeterministicDateRange(
    snapshot.eventStartAtIso,
    snapshot.eventEndAtIso,
    snapshot.eventTimezone
  );
  const purchaseDateFormatted = formatDeterministicDateTime(
    snapshot.purchaseDateIso,
    snapshot.eventTimezone
  );
  const totalFormatted = formatDeterministicMoney(
    snapshot.totalInCents,
    snapshot.currency,
    zeroMoneyLabel
  );

  const venueParts = [
    snapshot.venueName,
    snapshot.venueAddress,
    snapshot.city,
    snapshot.country,
  ]
    .map((p) => (p || '').trim())
    .filter(Boolean);
  const venueSummary = venueParts.join(', ') || 'See event page for venue details';

  const isSingleTicketRecovery = snapshot.recoveryScope === 'TICKET';
  const cleanNote = snapshot.complimentaryNote
    ? sanitizeHeaderField(snapshot.complimentaryNote)
    : null;
  const cleanTicketCode = snapshot.targetTicketCode
    ? sanitizeHeaderField(snapshot.targetTicketCode)
    : null;
  const ticketPlural = snapshot.totalTickets === 1 ? 'ticket' : 'tickets';

  const subject = sanitizeHeaderField(
    isComplimentary
      ? isSingleTicketRecovery && cleanTicketCode
        ? `Your complimentary ticket #${cleanTicketCode} for ${cleanTitle} — Order #${cleanOrderNumber}`
        : `Your complimentary ${ticketPlural} for ${cleanTitle} — Order #${cleanOrderNumber}`
      : isSingleTicketRecovery && cleanTicketCode
        ? `Your ticket #${cleanTicketCode} for ${cleanTitle} — Order #${cleanOrderNumber}`
        : `Your tickets for ${cleanTitle} — Order #${cleanOrderNumber}`
  );

  const ticketLinesText: string[] = [];
  const ticketRowsHtml: string[] = [];

  for (const item of snapshot.items) {
    const tierName = sanitizeHeaderField(item.tierName || 'Ticket Pass');
    const qty = item.quantity;
    const subtotalStr = formatDeterministicMoney(
      item.subtotalInCents,
      item.currency || snapshot.currency,
      zeroMoneyLabel
    );
    const hasCustomValidity = Boolean(item.validityStartAtIso || item.validityEndAtIso);
    const validityLabel = hasCustomValidity
      ? formatDeterministicDateRange(
        item.validityStartAtIso || snapshot.eventStartAtIso,
        item.validityEndAtIso || snapshot.eventEndAtIso,
        snapshot.eventTimezone
      )
      : eventDateRange;

    ticketLinesText.push(
      `- ${qty}x ${tierName} (${subtotalStr})` +
      (hasCustomValidity ? `\n  Entry validity: ${validityLabel}` : '')
    );

    ticketRowsHtml.push(`
      <tr>
        <td style="padding: 12px 0; border-bottom: 1px solid #22222A; vertical-align: top;">
          <div style="font-size: 14px; font-weight: 600; color: #FFFFFF;">${escapeHtml(String(qty))} &times; ${escapeHtml(tierName)}</div>
          <div style="font-size: 12px; color: #8E8E99; margin-top: 4px;">
            Entry validity: ${escapeHtml(validityLabel)}
          </div>
        </td>
        <td align="right" style="padding: 12px 0; border-bottom: 1px solid #22222A; vertical-align: top; font-size: 14px; font-weight: 600; color: #F5F5F7; white-space: nowrap;">
          ${escapeHtml(subtotalStr)}
        </td>
      </tr>
    `.trim());
  }

  const headerEyebrow = isComplimentary
    ? isSingleTicketRecovery
      ? 'Outside.vip Complimentary Pass'
      : 'Outside.vip Complimentary Ticket'
    : isSingleTicketRecovery
      ? 'Outside.vip Ticket Pass'
      : 'Outside.vip Order Confirmation';
  const headerTitle = isComplimentary
    ? isSingleTicketRecovery
      ? 'Your complimentary ticket pass'
      : snapshot.totalTickets === 1
        ? 'Your complimentary ticket is ready'
        : 'Your complimentary tickets are ready'
    : isSingleTicketRecovery
      ? 'Your ticket pass'
      : 'Your tickets are confirmed';
  const ctaLabel = isSingleTicketRecovery ? 'View &amp; Download Ticket' : 'View &amp; Download Tickets';
  const ticketRefTextLine =
    isSingleTicketRecovery && cleanTicketCode ? `Ticket Reference: #${cleanTicketCode}\n` : '';
  const introText = isComplimentary
    ? isSingleTicketRecovery
      ? `Here is your complimentary ticket pass${cleanTicketCode ? ` (#${cleanTicketCode})` : ''} issued by ${cleanOrganizer} for "${cleanTitle}" on Outside.vip.`
      : `You have been issued ${snapshot.totalTickets} complimentary ${ticketPlural} by ${cleanOrganizer} for "${cleanTitle}" on Outside.vip.`
    : isSingleTicketRecovery
      ? `Here is your requested ticket pass${cleanTicketCode ? ` (#${cleanTicketCode})` : ''} for "${cleanTitle}" on Outside.vip.`
      : `Your order is confirmed! Thank you for purchasing ${snapshot.totalTickets} ${ticketPlural} for "${cleanTitle}" on Outside.vip.`;

  const dateLabelText = isComplimentary ? 'Issued Date' : 'Purchase Date';
  const totalLabelText = isComplimentary ? 'Amount Paid' : 'Total Paid';
  const totalValueText = totalFormatted;

  const text = [
    `Hi ${cleanBuyerName},`,
    '',
    introText,
    '',
    `ORDER SUMMARY`,
    `Order Reference: #${cleanOrderNumber}`,
    ...(ticketRefTextLine ? [`Ticket Reference: #${cleanTicketCode}`] : []),
    ...(isComplimentary && cleanNote ? [`Pass Type: ${cleanNote}`] : []),
    `${dateLabelText}: ${purchaseDateFormatted}`,
    `${totalLabelText}: ${totalValueText}`,
    '',
    `EVENT DETAILS`,
    `Event: ${cleanTitle}`,
    `Organizer: ${cleanOrganizer}`,
    `Date & Time: ${eventDateRange}`,
    `Location: ${venueSummary}`,
    '',
    `${isSingleTicketRecovery ? 'YOUR TICKET (1)' : `YOUR TICKETS (${snapshot.totalTickets})`}`,
    ...ticketLinesText,
    '',
    `${isSingleTicketRecovery ? 'HOW TO ACCESS YOUR TICKET' : 'HOW TO ACCESS YOUR TICKETS'}`,
    isSingleTicketRecovery
      ? `Open your private ticket link below to view your QR pass on your phone or download your printable PDF pass for entry:`
      : `Open your private ticket link below to view your QR passes on your phone or download printable PDF passes for entry:`,
    cleanUrl,
    '',
    isSingleTicketRecovery
      ? `Keep this link private — anyone with this link can view and download this pass.`
      : `Keep this link private — anyone with this link can view and download your passes.`,
    '',
    `Outside.vip`,
  ].join('\n');

  const escapedBuyerName = escapeHtml(cleanBuyerName);
  const escapedTitle = escapeHtml(cleanTitle);
  const escapedOrderNumber = escapeHtml(cleanOrderNumber);
  const escapedPurchaseDate = escapeHtml(purchaseDateFormatted);
  const escapedTotal = escapeHtml(totalFormatted);
  const escapedOrganizer = escapeHtml(cleanOrganizer);
  const escapedEventDate = escapeHtml(eventDateRange);
  const escapedVenue = escapeHtml(venueSummary);
  const escapedUrl = escapeHtml(cleanUrl);
  const escapedTotalTickets = escapeHtml(String(snapshot.totalTickets));
  const escapedTicketCode = cleanTicketCode ? escapeHtml(cleanTicketCode) : null;
  const escapedCleanNote = cleanNote ? escapeHtml(cleanNote) : null;

  const introHtml = isComplimentary
    ? isSingleTicketRecovery
      ? `Hi <strong style="color: #FFFFFF;">${escapedBuyerName}</strong>, here is your complimentary ticket pass${escapedTicketCode ? ` (<strong style="color: #FFFFFF;">#${escapedTicketCode}</strong>)` : ''} issued by <strong style="color: #FFFFFF;">${escapedOrganizer}</strong> for <strong style="color: #FFFFFF;">${escapedTitle}</strong>.`
      : `Hi <strong style="color: #FFFFFF;">${escapedBuyerName}</strong>, you have been issued <strong style="color: #FFFFFF;">${escapedTotalTickets} complimentary ${ticketPlural}</strong> by <strong style="color: #FFFFFF;">${escapedOrganizer}</strong> for <strong style="color: #FFFFFF;">${escapedTitle}</strong>.`
    : isSingleTicketRecovery
      ? `Hi <strong style="color: #FFFFFF;">${escapedBuyerName}</strong>, here is your requested ticket pass${escapedTicketCode ? ` (<strong style="color: #FFFFFF;">#${escapedTicketCode}</strong>)` : ''} for <strong style="color: #FFFFFF;">${escapedTitle}</strong>.`
      : `Hi <strong style="color: #FFFFFF;">${escapedBuyerName}</strong>, your purchase of <strong style="color: #FFFFFF;">${escapedTotalTickets} ${ticketPlural}</strong> for <strong style="color: #FFFFFF;">${escapedTitle}</strong> is confirmed.`;

  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapedTitle} - Order #${escapedOrderNumber}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 580px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; font-weight: 700; margin: 0 0 10px 0;">${headerEyebrow}</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 12px 0; color: #FFFFFF; line-height: 1.3;">${headerTitle}</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 24px 0;">
            ${introHtml}
          </p>

          <!-- Primary CTA Button -->
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin: 0 auto 28px auto;">
            <tr>
              <td align="center" bgcolor="#FF5500" style="border-radius: 10px;">
                <a href="${escapedUrl}" target="_blank" rel="noopener noreferrer" style="font-size: 15px; font-weight: 600; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #FFFFFF; text-decoration: none; padding: 14px 32px; border-radius: 10px; border: 1px solid #FF5500; display: inline-block; mso-padding-alt: 0;">
                  <!--[if mso]><i style="letter-spacing: 32px; mso-font-width: -100%; mso-text-raise: 20pt">&nbsp;</i><![endif]-->
                  <span style="mso-text-raise: 10pt; font-weight: 600; color: #FFFFFF;">${ctaLabel}</span>
                  <!--[if mso]><i style="letter-spacing: 32px; mso-font-width: -100%">&nbsp;</i><![endif]-->
                </a>
              </td>
            </tr>
          </table>

          <!-- Event Details Card -->
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background: #18181F; border: 1px solid #262630; border-radius: 12px; margin-bottom: 20px;">
            <tr>
              <td style="padding: 18px 20px;">
                <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.12em; color: #8E8E99; font-weight: 700; margin: 0 0 8px 0;">Event Details</p>
                <p style="font-size: 16px; font-weight: 700; color: #FFFFFF; margin: 0 0 6px 0;">${escapedTitle}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 4px 0;"><strong style="color: #E5E5EC;">Presented by:</strong> ${escapedOrganizer}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 4px 0;"><strong style="color: #E5E5EC;">When:</strong> ${escapedEventDate}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0;"><strong style="color: #E5E5EC;">Where:</strong> ${escapedVenue}</p>
              </td>
            </tr>
          </table>

          <!-- Order & Ticket Breakdown -->
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 20px;">
            <tr>
              <td style="padding-bottom: 8px;">
                <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.12em; color: #8E8E99; font-weight: 700; margin: 0;">Order Summary</p>
              </td>
            </tr>
            <tr>
              <td style="font-size: 13px; color: #B8B8C2; padding-bottom: 12px;">
                Order <strong style="color: #FFFFFF; font-family: monospace;">#${escapedOrderNumber}</strong> &middot; ${isComplimentary ? 'Issued' : 'Purchased'} ${escapedPurchaseDate}${isComplimentary && escapedCleanNote ? ` &middot; ${escapedCleanNote}` : ''}
              </td>
            </tr>
            <tr>
              <td>
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                  ${ticketRowsHtml.join('\n')}
                  <tr>
                    <td style="padding: 14px 0 4px 0; font-size: 14px; font-weight: 700; color: #FFFFFF;">${isComplimentary ? 'Amount Paid' : 'Total Paid'}</td>
                    <td align="right" style="padding: 14px 0 4px 0; font-size: 16px; font-weight: 700; color: #FF5500; white-space: nowrap;">${escapedTotal}</td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>

          <!-- Retrieval Instructions -->
          <div style="border-top: 1px solid #22222A; padding-top: 20px; margin-top: 8px;">
            <p style="font-size: 13px; line-height: 1.6; color: #B8B8C2; margin: 0 0 12px 0;">
              <strong style="color: #FFFFFF;">How to use your tickets:</strong> Click the button above anytime to view your QR passes on your phone for scanning at the door or download PDF passes for offline access.
            </p>
            <p style="font-size: 12px; line-height: 1.5; color: #8E8E99; margin: 0 0 14px 0;">
              Keep this link private &mdash; anyone with this link can view and download your passes.
            </p>
            <p style="font-size: 12px; line-height: 1.5; color: #6E6E78; margin: 0;">
              If the button above does not work, copy and paste this secure link into your browser:<br />
              <a href="${escapedUrl}" target="_blank" rel="noopener noreferrer" style="color: #FF5500; text-decoration: underline; word-break: break-all; font-size: 12px; display: inline-block; margin-top: 4px;">${escapedUrl}</a>
            </p>
          </div>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  return { to, from, subject, text, html };
}

/**
 * Dispatches a single attempt of a buyer ticket confirmation email via Resend.
 * Intentionally performs NO inline retries: durable retries, exponential backoff, and
 * lease management are owned by the PostgreSQL EmailOutbox worker.
 *
 * A resolved result indicates provider acceptance (Resend HTTP 200), not confirmed inbox delivery.
 */
export async function sendOrderConfirmationEmail(params: {
  to: string;
  snapshot: OrderConfirmationContentSnapshot;
  ticketAccessUrl: string;
  orderAccessToken: string;
  idempotencyKey: string;
  attachments?: EmailAttachment[];
}): Promise<EmailDeliveryResult> {
  const rendered = renderOrderConfirmationEmail({
    to: params.to,
    from: params.snapshot.fromEmail,
    snapshot: params.snapshot,
    ticketAccessUrl: params.ticketAccessUrl,
  });

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (activeNodeEnv === 'test' && !shouldUseResendInTest) {
    const message: OrderConfirmationEmailMessage = {
      to: rendered.to,
      from: rendered.from,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      orderNumber: params.snapshot.orderNumber,
      ticketAccessUrl: params.ticketAccessUrl,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
      ...(params.snapshot.recoveryScope ? { recoveryScope: params.snapshot.recoveryScope } : {}),
      ...(params.snapshot.targetTicketId ? { targetTicketId: params.snapshot.targetTicketId } : {}),
      ...(params.attachments?.length
        ? {
          attachmentFilenames: params.attachments.map((a) => a.filename),
          attachments: params.attachments,
        }
        : {}),
    };
    recordCapturedEmail(sentOrderConfirmationEmails, message);
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Order confirmation email aborted for ${maskEmailForLog(rendered.to)} (order=${params.snapshot.orderNumber}): RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [resendApiKey, params.orderAccessToken, params.ticketAccessUrl];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from: rendered.from,
      to: rendered.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      attachments: params.attachments,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    console.error(
      `[EmailService] Order confirmation dispatch failed for ${maskEmailForLog(rendered.to)} (order=${params.snapshot.orderNumber}, code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}`
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}
/**
 * Pure deterministic renderer for late-payment refund notifications.
 * Produces identical subject/text/HTML across retries for Resend idempotency compliance.
 */
export function renderLatePaymentRefundEmail(params: {
  kind: LatePaymentRefundNotificationKind;
  to: string;
  from?: string;
  snapshot: LatePaymentRefundContentSnapshot;
}): {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
} {
  const { kind, snapshot } = params;
  const from = sanitizeHeaderField(
    params.from || snapshot.fromEmail || resolveEmailFrom()
  );
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanTitle = sanitizeHeaderField(snapshot.eventTitle || 'Outside.vip Event');
  const cleanOrderNumber = sanitizeHeaderField(snapshot.orderNumber || 'N/A');
  const cleanBuyerName = sanitizeHeaderField(snapshot.buyerName || 'Customer') || 'Customer';
  const cleanReasonSummary = sanitizeHeaderField(
    snapshot.reasonSummary ||
    'Your ticket reservation expired before payment settled and the capacity was no longer available.'
  );
  const amountFormatted = formatDeterministicMoney(
    snapshot.refundAmountInCents,
    snapshot.currency
  );
  const refundRef = snapshot.stripeRefundId
    ? sanitizeHeaderField(snapshot.stripeRefundId)
    : null;
  const confirmedAtFormatted = snapshot.confirmedAtIso
    ? formatDeterministicDateTime(snapshot.confirmedAtIso, 'UTC')
    : null;

  if (kind === 'CONFIRMED') {
    const subject = sanitizeHeaderField(
      `Refund confirmed for ${cleanTitle} — Order #${cleanOrderNumber}`
    );

    const text = [
      `Hi ${cleanBuyerName},`,
      '',
      `We were unable to issue tickets for your order #${cleanOrderNumber} (${cleanTitle}) because ${cleanReasonSummary}`,
      '',
      `Your full refund has been confirmed:`,
      `Order Reference: #${cleanOrderNumber}`,
      `Refund Amount: ${amountFormatted}`,
      ...(refundRef ? [`Refund Reference: ${refundRef}`] : []),
      ...(confirmedAtFormatted ? [`Confirmed At: ${confirmedAtFormatted}`] : []),
      '',
      `Depending on your bank or card issuer, funds typically appear on your statement within 5–10 business days.`,
      '',
      `Outside.vip`,
    ].join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 580px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; font-weight: 700; margin: 0 0 10px 0;">Outside.vip Refund Confirmation</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 12px 0; color: #FFFFFF; line-height: 1.3;">Your full refund is confirmed</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 20px 0;">
            Hi <strong style="color: #FFFFFF;">${escapeHtml(cleanBuyerName)}</strong>, we could not issue tickets for <strong style="color: #FFFFFF;">${escapeHtml(cleanTitle)}</strong> (Order <strong style="color: #FFFFFF;">#${escapeHtml(cleanOrderNumber)}</strong>) because ${escapeHtml(cleanReasonSummary)}
          </p>
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background: #18181F; border: 1px solid #262630; border-radius: 12px; margin-bottom: 20px;">
            <tr>
              <td style="padding: 18px 20px;">
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Refund Amount:</strong> ${escapeHtml(amountFormatted)}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Order Reference:</strong> #${escapeHtml(cleanOrderNumber)}</p>
                ${refundRef ? `<p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Refund Reference:</strong> ${escapeHtml(refundRef)}</p>` : ''}
                ${confirmedAtFormatted ? `<p style="font-size: 13px; color: #B8B8C2; margin: 0;"><strong style="color: #FFFFFF;">Confirmed At:</strong> ${escapeHtml(confirmedAtFormatted)}</p>` : ''}
              </td>
            </tr>
          </table>
          <p style="font-size: 13px; line-height: 1.6; color: #8E8E99; margin: 0;">
            Depending on your bank or card issuer, funds typically appear on your statement within 5–10 business days.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

    return { to, from, subject, text, html };
  }

  const subject = sanitizeHeaderField(
    `Action in progress on your refund for ${cleanTitle} — Order #${cleanOrderNumber}`
  );

  const text = [
    `Hi ${cleanBuyerName},`,
    '',
    `We were unable to issue tickets for your order #${cleanOrderNumber} (${cleanTitle}) because ${cleanReasonSummary}`,
    '',
    `Our support team has been alerted and is handling your full refund of ${amountFormatted} manually.`,
    `Order Reference: #${cleanOrderNumber}`,
    `Expected Refund Amount: ${amountFormatted}`,
    '',
    `You do not need to take any action — we will update you once the refund is completed.`,
    '',
    `Outside.vip`,
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 580px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; font-weight: 700; margin: 0 0 10px 0;">Outside.vip Order &amp; Refund Update</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 12px 0; color: #FFFFFF; line-height: 1.3;">Your refund is being handled by our team</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 20px 0;">
            Hi <strong style="color: #FFFFFF;">${escapeHtml(cleanBuyerName)}</strong>, we could not issue tickets for <strong style="color: #FFFFFF;">${escapeHtml(cleanTitle)}</strong> (Order <strong style="color: #FFFFFF;">#${escapeHtml(cleanOrderNumber)}</strong>) because ${escapeHtml(cleanReasonSummary)}
          </p>
          <p style="font-size: 14px; line-height: 1.6; color: #B8B8C2; margin: 0 0 16px 0;">
            Our team has been alerted and is manually processing your full refund of <strong style="color: #FFFFFF;">${escapeHtml(amountFormatted)}</strong>. No action is needed from you.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  return { to, from, subject, text, html };
}

export async function sendLatePaymentRefundEmail(params: {
  kind: LatePaymentRefundNotificationKind;
  to: string;
  snapshot: LatePaymentRefundContentSnapshot;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const rendered = renderLatePaymentRefundEmail({
    kind: params.kind,
    to: params.to,
    from: params.snapshot.fromEmail,
    snapshot: params.snapshot,
  });

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (isTestCaptureActive()) {
    recordCapturedEmail(sentLatePaymentRefundEmails, {
      kind: params.kind,
      to: rendered.to,
      from: rendered.from,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      orderNumber: params.snapshot.orderNumber,
      orderRefundId: params.snapshot.orderRefundId,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
    });

    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [resendApiKey];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from: rendered.from,
      to: rendered.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}
/**
 * Pure deterministic renderer for organizer/admin ticket-refund notifications.
 * Confirmation emails only reflect confirmed Stripe refunds; manual-review emails
 * notify the buyer without claiming completion.
 */
export function renderBuyerRefundEmail(params: {
  kind: BuyerRefundNotificationKind;
  to: string;
  from?: string;
  snapshot: BuyerRefundContentSnapshot;
}): {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
} {
  const { kind, snapshot } = params;
  const from = sanitizeHeaderField(
    params.from || snapshot.fromEmail || resolveEmailFrom() || DEFAULT_EMAIL_FROM
  );
  const to = normalizeEmail(params.to);
  const cleanTitle = sanitizeHeaderField(snapshot.eventTitle || 'Outside.vip Event');
  const cleanBuyerName = (snapshot.buyerName || 'Customer').trim() || 'Customer';
  const cleanOrderNumber = sanitizeHeaderField(snapshot.orderNumber);
  const cleanReason = (snapshot.reasonSummary || 'requested refund').trim();
  const amountFormatted = `${(snapshot.refundAmountInCents / 100).toFixed(2)} ${(snapshot.currency || 'USD').toUpperCase()}`;
  const ticketLabel = snapshot.ticketCount === 1 ? '1 ticket' : `${snapshot.ticketCount} tickets`;
  const scopeLabel = snapshot.isPartialRefund ? `partial ticket refund (${ticketLabel})` : `refund (${ticketLabel})`;

  if (kind === 'CONFIRMED') {
    const subject = sanitizeHeaderField(
      `Refund confirmed for ${cleanTitle} — Order #${cleanOrderNumber}`
    );
    const refundRefLine = snapshot.stripeRefundId ? `Stripe Refund Reference: ${snapshot.stripeRefundId}` : '';

    const text = [
      `Hi ${cleanBuyerName},`,
      '',
      `Your ${scopeLabel} of ${amountFormatted} for ${cleanTitle} (Order #${cleanOrderNumber}) has been confirmed.`,
      refundRefLine,
      `Reason: ${cleanReason}`,
      '',
      'Funds typically appear on your payment statement within 5–10 business days.',
      '',
      'Outside.vip',
    ]
      .filter(Boolean)
      .join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 580px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #22C55E; font-weight: 700; margin: 0 0 10px 0;">Outside.vip Refund Confirmed</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 12px 0; color: #FFFFFF; line-height: 1.3;">Your ticket refund has been confirmed</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 20px 0;">
            Hi <strong style="color: #FFFFFF;">${escapeHtml(cleanBuyerName)}</strong>, your ${escapeHtml(scopeLabel)} of <strong style="color: #FFFFFF;">${escapeHtml(amountFormatted)}</strong> for <strong style="color: #FFFFFF;">${escapeHtml(cleanTitle)}</strong> (Order <strong style="color: #FFFFFF;">#${escapeHtml(cleanOrderNumber)}</strong>) has been processed.
          </p>
          <p style="font-size: 13px; line-height: 1.6; color: #8E8E99; margin: 0;">
            Depending on your bank or card issuer, funds typically appear on your statement within 5–10 business days.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

    return { to, from, subject, text, html };
  }

  const subject = sanitizeHeaderField(
    `Refund review in progress for ${cleanTitle} — Order #${cleanOrderNumber}`
  );
  const text = [
    `Hi ${cleanBuyerName},`,
    '',
    `Your ${scopeLabel} of ${amountFormatted} for ${cleanTitle} (Order #${cleanOrderNumber}) requires manual review by our support team.`,
    `Reason: ${cleanReason}`,
    '',
    'This refund has not yet been confirmed as completed. No action is required from you—we will follow up once resolved.',
    '',
    'Outside.vip',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 580px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #F59E0B; font-weight: 700; margin: 0 0 10px 0;">Outside.vip Refund Update</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 12px 0; color: #FFFFFF; line-height: 1.3;">Your refund is under manual review</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 20px 0;">
            Hi <strong style="color: #FFFFFF;">${escapeHtml(cleanBuyerName)}</strong>, your ${escapeHtml(scopeLabel)} of <strong style="color: #FFFFFF;">${escapeHtml(amountFormatted)}</strong> for <strong style="color: #FFFFFF;">${escapeHtml(cleanTitle)}</strong> (Order <strong style="color: #FFFFFF;">#${escapeHtml(cleanOrderNumber)}</strong>) is awaiting manual verification by our support team.
          </p>
          <p style="font-size: 13px; line-height: 1.6; color: #8E8E99; margin: 0;">
            We will send confirmation as soon as processing completes.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  return { to, from, subject, text, html };
}

export async function sendBuyerRefundEmail(params: {
  kind: BuyerRefundNotificationKind;
  to: string;
  snapshot: BuyerRefundContentSnapshot;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const rendered = renderBuyerRefundEmail({
    kind: params.kind,
    to: params.to,
    from: params.snapshot.fromEmail,
    snapshot: params.snapshot,
  });

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (isTestCaptureActive()) {
    recordCapturedEmail(sentBuyerRefundEmails, {
      kind: params.kind,
      to: rendered.to,
      from: rendered.from,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      orderNumber: params.snapshot.orderNumber,
      orderRefundId: params.snapshot.orderRefundId,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
    });

    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [resendApiKey];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from: rendered.from,
      to: rendered.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}
export function renderEventCancelledBuyerEmail(params: {
  to: string;
  from?: string;
  snapshot: EventCancelledBuyerContentSnapshot;
}): {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
} {
  const { snapshot } = params;
  const from = sanitizeHeaderField(
    params.from || snapshot.fromEmail || resolveEmailFrom() || DEFAULT_EMAIL_FROM
  );
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanTitle = sanitizeHeaderField(snapshot.eventTitle || 'Outside.vip Event');
  const cleanBuyerName = (snapshot.buyerName || 'Customer').trim() || 'Customer';
  const cleanOrderNumber = sanitizeHeaderField(snapshot.orderNumber || 'N/A');
  const cleanReason = (snapshot.cancellationReason || 'Cancelled by event organizer').trim();
  const ticketLabel = snapshot.ticketCount === 1 ? '1 ticket' : `${snapshot.ticketCount} tickets`;
  const paidNotice =
    snapshot.orderTotalInCents > 0
      ? `Order Total: ${formatDeterministicMoney(snapshot.orderTotalInCents, snapshot.currency)}`
      : 'Order Type: Free Registration';

  const subject = sanitizeHeaderField(
    `Event cancelled: ${cleanTitle} — Order #${cleanOrderNumber}`
  );

  const text = [
    `Hi ${cleanBuyerName},`,
    '',
    `We are writing to inform you that "${cleanTitle}" has been cancelled.`,
    `Order Reference: #${cleanOrderNumber} (${ticketLabel})`,
    paidNotice,
    `Reason: ${cleanReason}`,
    '',
    'Important Notice:',
    '- Your tickets for this cancelled event are no longer valid for admission.',
    '- Refunds are NOT issued automatically. Refund requests and payouts are handled manually by the event organizer or Outside.vip support.',
    snapshot.orderTotalInCents > 0
      ? '- You will receive a separate refund confirmation email only after a refund is manually initiated and completed.'
      : '- No payment was charged for your free registration.',
    '',
    'Outside.vip',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 580px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #F43F5E; font-weight: 700; margin: 0 0 10px 0;">Outside.vip Event Update</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 12px 0; color: #FFFFFF; line-height: 1.3;">${escapeHtml(cleanTitle)} has been cancelled</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 18px 0;">
            Hi <strong style="color: #FFFFFF;">${escapeHtml(cleanBuyerName)}</strong>, <strong style="color: #FFFFFF;">${escapeHtml(cleanTitle)}</strong> (Order <strong style="color: #FFFFFF;">#${escapeHtml(cleanOrderNumber)}</strong> · ${escapeHtml(ticketLabel)}) has been cancelled.
          </p>
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background: #18181F; border: 1px solid #262630; border-radius: 12px; margin-bottom: 18px;">
            <tr>
              <td style="padding: 16px 20px;">
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Cancellation Reason:</strong> ${escapeHtml(cleanReason)}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Admission Status:</strong> Cancelled — tickets are no longer valid for entry.</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0;"><strong style="color: #FFFFFF;">Refund Policy:</strong> Refunds are handled manually and have not been automatically issued.</p>
              </td>
            </tr>
          </table>
          <p style="font-size: 13px; line-height: 1.6; color: #8E8E99; margin: 0;">
            ${snapshot.orderTotalInCents > 0 ? 'You will receive a separate confirmation email once a manual refund has been processed and confirmed.' : 'No payment was charged for this free ticket order.'}
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  return { to, from, subject, text, html };
}

export async function sendEventCancelledBuyerEmail(params: {
  to: string;
  snapshot: EventCancelledBuyerContentSnapshot;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const rendered = renderEventCancelledBuyerEmail({
    to: params.to,
    from: params.snapshot.fromEmail,
    snapshot: params.snapshot,
  });

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (isTestCaptureActive()) {
    recordCapturedEmail(sentEventCancelledBuyerEmails, {
      to: rendered.to,
      from: rendered.from,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      eventId: params.snapshot.eventId,
      orderId: params.snapshot.orderId,
      orderNumber: params.snapshot.orderNumber,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
    });

    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [resendApiKey];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from: rendered.from,
      to: rendered.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}
export function renderEventCancelledOrganizerEmail(params: {
  to: string;
  from?: string;
  snapshot: EventCancelledOrganizerContentSnapshot;
}): {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
} {
  const { snapshot } = params;
  const from = sanitizeHeaderField(
    params.from || snapshot.fromEmail || resolveEmailFrom() || DEFAULT_EMAIL_FROM
  );
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanTitle = sanitizeHeaderField(snapshot.eventTitle || 'Outside.vip Event');
  const cleanOrgName = (snapshot.organizerName || 'Organizer').trim() || 'Organizer';
  const cleanActor = sanitizeHeaderField(snapshot.actorEmail || 'system');
  const cleanReason = (snapshot.cancellationReason || 'Cancelled').trim();

  const subject = sanitizeHeaderField(`Event cancelled confirmation: ${cleanTitle}`);

  const text = [
    `Hi ${cleanOrgName},`,
    '',
    `Your event "${cleanTitle}" has been marked as cancelled.`,
    `Cancelled By: ${cleanActor}`,
    `Cancelled At: ${formatDeterministicDateTime(snapshot.cancelledAtIso, 'UTC')}`,
    `Reason: ${cleanReason}`,
    `Affected Completed Orders: ${snapshot.affectedOrdersCount}`,
    `Pending Checkouts Released: ${snapshot.cancelledPendingOrdersCount}`,
    '',
    'Important Financial & Refund Reminders:',
    '- Buyer refunds were NOT issued automatically. You must initiate refunds manually per order in your Organizer Orders dashboard.',
    '- Waitlist offers and active check-in admissions for this event have been disabled.',
    '- Unsettled and unwithdrawn earnings associated with this cancelled event remain held against withdrawal while refunds are processed.',
    '',
    'Outside.vip',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 580px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #F59E0B; font-weight: 700; margin: 0 0 10px 0;">Outside.vip Organizer Notice</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 12px 0; color: #FFFFFF; line-height: 1.3;">${escapeHtml(cleanTitle)} cancelled</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 18px 0;">
            Hi <strong style="color: #FFFFFF;">${escapeHtml(cleanOrgName)}</strong>, your event <strong style="color: #FFFFFF;">${escapeHtml(cleanTitle)}</strong> has been cancelled by <strong style="color: #FFFFFF;">${escapeHtml(cleanActor)}</strong>.
          </p>
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background: #18181F; border: 1px solid #262630; border-radius: 12px; margin-bottom: 18px;">
            <tr>
              <td style="padding: 16px 20px;">
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Reason:</strong> ${escapeHtml(cleanReason)}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Affected Completed Orders:</strong> ${snapshot.affectedOrdersCount}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0;"><strong style="color: #FFFFFF;">Buyer Refunds:</strong> Manual action required — no automatic refunds were issued.</p>
              </td>
            </tr>
          </table>
          <p style="font-size: 13px; line-height: 1.6; color: #8E8E99; margin: 0;">
            Ticket sales, admission scans, and future earnings settlements/withdrawals for this event have been disabled/held. Existing completed orders remain visible in your Orders dashboard for manual refund processing.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  return { to, from, subject, text, html };
}

export async function sendEventCancelledOrganizerEmail(params: {
  to: string;
  snapshot: EventCancelledOrganizerContentSnapshot;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const rendered = renderEventCancelledOrganizerEmail({
    to: params.to,
    from: params.snapshot.fromEmail,
    snapshot: params.snapshot,
  });

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (isTestCaptureActive()) {
    recordCapturedEmail(sentEventCancelledOrganizerEmails, {
      to: rendered.to,
      from: rendered.from,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      eventId: params.snapshot.eventId,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
    });

    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [resendApiKey];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from: rendered.from,
      to: rendered.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}
/**
 * Deterministic renderer for Outside.vip password-reset emails.
 * Produces identical subject/text/HTML across outbox retries for Resend idempotency.
 */
export function renderPasswordResetEmail(params: {
  to: string;
  from?: string;
  snapshot: PasswordResetContentSnapshot;
  resetUrl: string;
}): {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
} {
  const { snapshot } = params;
  const from = sanitizeHeaderField(
    params.from || snapshot.fromEmail || resolveEmailFrom() || DEFAULT_EMAIL_FROM
  );
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanName = sanitizeHeaderField(snapshot.recipientName || 'there') || 'there';
  const cleanUrl = params.resetUrl.trim();
  const expiresInMinutes = Math.max(1, snapshot.expiresInMinutes || 30);

  const subject = 'Reset your Outside.vip password';

  const text = [
    `Hi ${cleanName},`,
    '',
    'We received a request to reset the password for your Outside.vip account.',
    '',
    'Open the secure link below to choose a new password:',
    cleanUrl,
    '',
    `This link is single-use and expires in ${expiresInMinutes} minutes.`,
    'For your security, do not share this link with anyone.',
    '',
    'If you did not request a password reset, you can safely ignore this email — your password will remain unchanged.',
    '',
    'Outside.vip',
  ].join('\n');

  const escapedName = escapeHtml(cleanName);
  const escapedUrl = escapeHtml(cleanUrl);
  const escapedExpiry = escapeHtml(String(expiresInMinutes));

  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 540px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #FF5500; font-weight: 700; margin: 0 0 12px 0;">Outside.vip Security</p>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 14px 0; color: #FFFFFF; line-height: 1.3;">Reset your password</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 14px 0;">
            Hi <strong style="color: #FFFFFF;">${escapedName}</strong>, we received a request to reset the password for your Outside.vip account.
          </p>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 26px 0;">
            Click the button below to choose a new password and regain access to your account.
          </p>

          <!-- Bulletproof Email CTA Button -->
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin: 0 auto 28px auto;">
            <tr>
              <td align="center" bgcolor="#FF5500" style="border-radius: 10px;">
                <a href="${escapedUrl}" target="_blank" rel="noopener noreferrer" style="font-size: 15px; font-weight: 600; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #FFFFFF; text-decoration: none; padding: 14px 32px; border-radius: 10px; border: 1px solid #FF5500; display: inline-block; mso-padding-alt: 0;">
                  <!--[if mso]><i style="letter-spacing: 32px; mso-font-width: -100%; mso-text-raise: 20pt">&nbsp;</i><![endif]-->
                  <span style="mso-text-raise: 10pt; font-weight: 600; color: #FFFFFF;">Reset Password</span>
                  <!--[if mso]><i style="letter-spacing: 32px; mso-font-width: -100%">&nbsp;</i><![endif]-->
                </a>
              </td>
            </tr>
          </table>

          <p style="font-size: 13px; line-height: 1.6; color: #8E8E99; margin: 0 0 12px 0; border-top: 1px solid #22222A; padding-top: 20px;">
            This link is single-use and expires in <strong style="color: #FFFFFF;">${escapedExpiry} minutes</strong>.
          </p>
          <p style="font-size: 13px; line-height: 1.6; color: #8E8E99; margin: 0 0 16px 0;">
            If you did not request a password reset, you can safely ignore this email &mdash; your password will remain unchanged.
          </p>
          <p style="font-size: 12px; line-height: 1.5; color: #6E6E78; margin: 0;">
            If the button above does not work, copy and paste this link into your browser:<br />
            <a href="${escapedUrl}" target="_blank" rel="noopener noreferrer" style="color: #FF5500; text-decoration: underline; word-break: break-all; font-size: 12px; display: inline-block; margin-top: 4px;">${escapedUrl}</a>
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  return { to, from, subject, text, html };
}

/**
 * Dispatches a single attempt of a password-reset email via Resend.
 * Retries and backoff are managed by the PostgreSQL EmailOutbox service.
 */
export async function sendPasswordResetEmail(params: {
  to: string;
  snapshot: PasswordResetContentSnapshot;
  resetUrl: string;
  resetToken: string;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const rendered = renderPasswordResetEmail({
    to: params.to,
    from: params.snapshot.fromEmail,
    snapshot: params.snapshot,
    resetUrl: params.resetUrl,
  });

  const sentAt = new Date();
  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (isTestCaptureActive()) {
    recordCapturedEmail(sentPasswordResetEmails, {
      to: rendered.to,
      from: rendered.from,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      resetUrl: params.resetUrl,
      passwordResetTokenId: params.snapshot.passwordResetTokenId,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      expiresInMinutes: params.snapshot.expiresInMinutes,
      sentAt,
    });

    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: params.snapshot.expiresInMinutes,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Password reset email aborted for ${maskEmailForLog(rendered.to)}: RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [resendApiKey, params.resetToken, params.resetUrl];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from: rendered.from,
      to: rendered.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: params.snapshot.expiresInMinutes,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    console.error(
      `[EmailService] Password reset dispatch failed for ${maskEmailForLog(rendered.to)} (code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}`
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}

/**
 * Pure deterministic renderer for timed sold-out ticket waitlist offer emails.
 * Produces identical subject, text, and HTML across retries for Resend idempotency compliance.
 */
export function renderWaitlistOfferEmail(params: {
  to: string;
  from?: string;
  snapshot: WaitlistOfferContentSnapshot;
  claimUrl: string;
  declineUrl: string;
}): {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
} {
  const { snapshot } = params;
  const from = sanitizeHeaderField(
    params.from || snapshot.fromEmail || resolveEmailFrom()
  );
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanName = sanitizeHeaderField(snapshot.customerName || 'Guest') || 'Guest';
  const cleanTitle = sanitizeHeaderField(snapshot.eventTitle || 'Outside.vip Event');
  const cleanTier = sanitizeHeaderField(snapshot.tierName || 'Ticket');
  const cleanClaimUrl = params.claimUrl.trim();
  const cleanDeclineUrl = params.declineUrl.trim();
  const qty = Math.max(1, Math.round(snapshot.quantity));
  const mins = Math.max(1, Math.round(snapshot.expiresInMinutes || 30));
  const expiresFormatted = formatDeterministicDateTime(snapshot.expiresAtIso, 'UTC');

  const subject = `Tickets available: ${qty}x ${cleanTier} for ${cleanTitle}`;

  const text = [
    `Hi ${cleanName},`,
    '',
    `Good news! ${qty}x ${cleanTier} ticket(s) for ${cleanTitle} are now reserved for you from the waitlist.`,
    '',
    `This exclusive offer expires in ${mins} minutes (${expiresFormatted}).`,
    '',
    'Claim your tickets:',
    cleanClaimUrl,
    '',
    'No longer need these tickets? Release them to the next person in line:',
    cleanDeclineUrl,
    '',
    'If you do not complete checkout before the offer expires, your reservation will automatically be released to the next person on the waitlist.',
    '',
    '— Outside.vip',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#FAF8F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1C1917;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#FAF8F5;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border:1px solid #E7E5E4;border-radius:16px;overflow:hidden;">
            <tr>
              <td style="padding:28px 28px 16px 28px;border-bottom:1px solid #F5F5F4;">
                <p style="margin:0 0 8px 0;font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#B45309;">Outside.vip Waitlist Offer</p>
                <h1 style="margin:0;font-size:22px;line-height:1.3;color:#1C1917;">Your tickets are ready to claim</h1>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 28px;">
                <p style="margin:0 0 14px 0;font-size:15px;line-height:1.5;color:#292524;">Hi ${escapeHtml(cleanName)},</p>
                <p style="margin:0 0 16px 0;font-size:15px;line-height:1.5;color:#292524;">
                  <strong>${qty}x ${escapeHtml(cleanTier)}</strong> for <strong>${escapeHtml(cleanTitle)}</strong> ${qty === 1 ? 'is' : 'are'} currently reserved for you.
                </p>
                <p style="margin:0 0 22px 0;font-size:13px;line-height:1.5;color:#57534E;background-color:#FFFBEB;border:1px solid #FDE68A;border-radius:10px;padding:12px 14px;">
                  <strong>Time-limited offer:</strong> This reservation expires in ${mins} minutes (${escapeHtml(expiresFormatted)}).
                </p>
                <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 18px 0;">
                  <tr>
                    <td style="border-radius:10px;background-color:#1C1917;">
                      <a href="${escapeHtml(cleanClaimUrl)}" style="display:inline-block;padding:13px 24px;font-size:14px;font-weight:700;color:#FFFFFF;text-decoration:none;">Claim &amp; Checkout</a>
                    </td>
                  </tr>
                </table>
                <p style="margin:0 0 12px 0;font-size:13px;line-height:1.5;color:#57534E;">
                  Can't make it? <a href="${escapeHtml(cleanDeclineUrl)}" style="color:#B45309;font-weight:600;">Decline this offer</a> so the tickets go straight to the next person in line.
                </p>
                <p style="margin:16px 0 0 0;font-size:12px;line-height:1.5;color:#78716C;">
                  If the offer expires before checkout completes, the held tickets will automatically be released to the waitlist queue.
                </p>
              </td>
            </tr>
          </table>
          <p style="margin:16px 0 0 0;font-size:11px;color:#A8A29E;">Outside.vip</p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  return { to, from, subject, text, html };
}

/**
 * Dispatches a single attempt of a waitlist ticket offer email via Resend.
 * Retries and backoff are managed by the PostgreSQL EmailOutbox service.
 */
export async function sendWaitlistOfferResendEmail(params: {
  to: string;
  snapshot: WaitlistOfferContentSnapshot;
  claimUrl: string;
  declineUrl: string;
  offerToken: string;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const rendered = renderWaitlistOfferEmail({
    to: params.to,
    from: params.snapshot.fromEmail,
    snapshot: params.snapshot,
    claimUrl: params.claimUrl,
    declineUrl: params.declineUrl,
  });

  const sentAt = new Date();

  if (isTestCaptureActive()) {
    recordCapturedEmail(sentWaitlistOfferEmails, {
      to: rendered.to,
      from: rendered.from,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      waitlistOfferId: params.snapshot.waitlistOfferId,
      eventTitle: params.snapshot.eventTitle,
      eventSlug: params.snapshot.eventSlug,
      tierName: params.snapshot.tierName,
      quantity: params.snapshot.quantity,
      claimUrl: params.claimUrl,
      declineUrl: params.declineUrl,
      expiresAt: new Date(params.snapshot.expiresAtIso),
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
    });

    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: params.snapshot.expiresInMinutes,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Waitlist offer email aborted for ${maskEmailForLog(rendered.to)}: RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [
    resendApiKey,
    params.offerToken,
    params.claimUrl,
    params.declineUrl,
  ].filter(Boolean);

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from: rendered.from,
      to: rendered.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: params.snapshot.expiresInMinutes,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    console.error(
      `[EmailService] Waitlist offer dispatch failed for ${maskEmailForLog(rendered.to)} (code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}`
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}

/**
 * Pure deterministic renderer for individual free/complimentary ticket cancellation emails.
 * Produces identical subject, text, and HTML across retries for Resend idempotency compliance.
 * Never includes QR codes, QR tokens, access secrets, or refund claims.
 */
export function renderTicketCancelledEmail(params: {
  to: string;
  from?: string;
  snapshot: TicketCancelledContentSnapshot;
}): {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
} {
  const { snapshot } = params;
  const from = sanitizeHeaderField(
    params.from || snapshot.fromEmail || resolveEmailFrom() || DEFAULT_EMAIL_FROM
  );
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanTitle = sanitizeHeaderField(snapshot.eventTitle || 'Outside.vip Event');
  const cleanRecipientName =
    sanitizeHeaderField(snapshot.recipientName || 'Guest') || 'Guest';
  const cleanOrderNumber = sanitizeHeaderField(snapshot.orderNumber || 'N/A');
  const cleanReason =
    typeof snapshot.cancellationReason === 'string' && snapshot.cancellationReason.trim().length > 0
      ? snapshot.cancellationReason.trim()
      : null;

  const qty = Math.max(1, Math.round(snapshot.cancelledQuantity));
  const isSingular = qty === 1;

  const items = Array.isArray(snapshot.items) && snapshot.items.length > 0
    ? snapshot.items
    : [{ tierName: 'Event Ticket', quantity: qty }];

  const tierSummary =
    items.length === 1
      ? sanitizeHeaderField(items[0].tierName || 'Event Ticket')
      : items
          .map((item) => `${sanitizeHeaderField(item.tierName || 'Event Ticket')} (x${Math.max(1, Math.round(item.quantity))})`)
          .join(', ');

  const subject = sanitizeHeaderField(
    isSingular
      ? `Your ticket for ${cleanTitle} has been cancelled`
      : `Your tickets for ${cleanTitle} have been cancelled`
  );

  const partialOrFullNotice =
    snapshot.recipientRemainingActiveCount > 0
      ? 'Any other active tickets in your order remain valid.'
      : snapshot.orderRemainingActiveCount === 0
        ? 'All tickets in this order have been cancelled.'
        : 'All of your tickets in this order have been cancelled.';

  const admissionNotice = isSingular
    ? 'The cancelled ticket is no longer valid for admission.'
    : 'The cancelled tickets are no longer valid for admission.';

  const openingLine = isSingular
    ? `We're writing to let you know that your ticket for ${cleanTitle} has been cancelled.`
    : `We're writing to let you know that ${qty} tickets for ${cleanTitle} have been cancelled.`;

  const detailLines = [
    `- Event: ${cleanTitle}`,
    `- Ticket: ${tierSummary}`,
    `- Quantity cancelled: ${qty}`,
    `- Order reference: #${cleanOrderNumber}`,
    ...(cleanReason ? [`- Reason: ${cleanReason}`] : []),
  ];

  const text = [
    `Hi ${cleanRecipientName},`,
    '',
    openingLine,
    '',
    'Cancellation details',
    ...detailLines,
    '',
    partialOrFullNotice,
    '',
    admissionNotice,
    '',
    'If you have any questions, please contact the event organizer.',
    '',
    'Regards,',
    'Outside.vip Team',
  ].join('\n');

  const reasonHtmlRow = cleanReason
    ? `<p style="font-size: 13px; color: #B8B8C2; margin: 0;"><strong style="color: #FFFFFF;">Reason:</strong> ${escapeHtml(cleanReason)}</p>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #0A0A0C; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #F5F5F7;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 580px; margin: 0 auto; background: #121216; border: 1px solid #22222A; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: #F43F5E; font-weight: 700; margin: 0 0 10px 0;">Outside.vip Ticket Update</p>
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 14px 0; color: #FFFFFF; line-height: 1.3;">${escapeHtml(subject)}</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #B8B8C2; margin: 0 0 18px 0;">
            Hi <strong style="color: #FFFFFF;">${escapeHtml(cleanRecipientName)}</strong>,<br /><br />
            ${escapeHtml(openingLine)}
          </p>
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background: #18181F; border: 1px solid #262630; border-radius: 12px; margin-bottom: 18px;">
            <tr>
              <td style="padding: 16px 20px;">
                <p style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #8E8E99; font-weight: 700; margin: 0 0 10px 0;">Cancellation Details</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Event:</strong> ${escapeHtml(cleanTitle)}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Ticket:</strong> ${escapeHtml(tierSummary)}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 0 6px 0;"><strong style="color: #FFFFFF;">Quantity cancelled:</strong> ${qty}</p>
                <p style="font-size: 13px; color: #B8B8C2; margin: 0 ${cleanReason ? '0 6px 0' : '0 0 0'};"><strong style="color: #FFFFFF;">Order reference:</strong> #${escapeHtml(cleanOrderNumber)}</p>
                ${reasonHtmlRow}
              </td>
            </tr>
          </table>
          <p style="font-size: 14px; line-height: 1.6; color: #E4E4EA; margin: 0 0 12px 0;">
            ${escapeHtml(partialOrFullNotice)}
          </p>
          <p style="font-size: 14px; line-height: 1.6; color: #FCA5A5; margin: 0 0 18px 0;">
            ${escapeHtml(admissionNotice)}
          </p>
          <p style="font-size: 13px; line-height: 1.6; color: #8E8E99; margin: 0;">
            If you have any questions, please contact the event organizer.<br /><br />
            Regards,<br />
            <strong style="color: #FFFFFF;">Outside.vip Team</strong>
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  return { to, from, subject, text, html };
}

/**
 * Dispatches a single attempt of an individual ticket cancellation email via Resend.
 * Retries and backoff are managed by the PostgreSQL EmailOutbox service.
 */
export async function sendTicketCancelledEmail(params: {
  to: string;
  snapshot: TicketCancelledContentSnapshot;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const rendered = renderTicketCancelledEmail({
    to: params.to,
    from: params.snapshot.fromEmail,
    snapshot: params.snapshot,
  });

  const sentAt = new Date();

  if (isTestCaptureActive()) {
    recordCapturedEmail(sentTicketCancelledEmails, {
      to: rendered.to,
      from: rendered.from,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      eventId: params.snapshot.eventId,
      orderId: params.snapshot.orderId,
      orderNumber: params.snapshot.orderNumber,
      cancelledQuantity: params.snapshot.cancelledQuantity,
      isPartialCancellation: params.snapshot.isPartialCancellation,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
    });

    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_rec_${crypto.randomUUID()}`,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [resendApiKey];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from: rendered.from,
      to: rendered.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from: rendered.from,
      to: rendered.to,
      expiresInMinutes: 0,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    console.error(
      `[EmailService] Ticket cancellation dispatch failed for ${maskEmailForLog(rendered.to)} (code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}`
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}

/**
 * Delivers a visitor Contact Form submission strictly to the fixed Outside.vip inbox
 * (`outsidevip.events@gmail.com`) with sanitized Reply-To set to the visitor's email.
 */
export async function sendContactFormEmail(params: {
  name: string;
  senderEmail: string;
  subject: string;
  message: string;
  submittedAt?: Date;
}): Promise<EmailDeliveryResult> {
  const from = resolveEmailFrom();
  const to = OUTSIDE_CONTACT_RECIPIENT_EMAIL;
  const cleanName = sanitizeHeaderField(params.name).replace(/[\u0000-\u001F\u007F]/g, '').trim();
  const cleanReplyTo = sanitizeHeaderField(normalizeEmail(params.senderEmail))
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  const cleanVisitorSubject = sanitizeHeaderField(params.subject)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  const cleanMessage = String(params.message || '')
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .trim();

  const formattedSubject = `Outside.vip Contact: ${cleanVisitorSubject}`;
  const submittedAt = params.submittedAt ?? new Date();
  const submittedIso = submittedAt.toISOString();

  const text = [
    'New message from Outside.vip Contact Form',
    '===========================================',
    `From: ${cleanName} <${cleanReplyTo}>`,
    `Reply-To: ${cleanReplyTo}`,
    `Subject: ${cleanVisitorSubject}`,
    `Submitted At: ${submittedIso}`,
    '',
    'Message:',
    cleanMessage,
  ].join('\n');

  const escapedName = escapeHtml(cleanName);
  const escapedEmail = escapeHtml(cleanReplyTo);
  const escapedSubject = escapeHtml(cleanVisitorSubject);
  const escapedTimestamp = escapeHtml(submittedIso);
  const escapedMessageHtml = escapeHtml(cleanMessage).replace(/\n/g, '<br />');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #FAF9F6; color: #1C1917; padding: 28px; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #E7E5E4;">
      <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.16em; color: #78716C; margin: 0 0 8px; font-family: monospace;">Outside.vip Contact Inquiry</p>
      <h1 style="font-size: 20px; margin: 0 0 18px; color: #1C1917;">${escapedSubject}</h1>
      <div style="background: #FFFFFF; border: 1px solid #E7E5E4; border-radius: 12px; padding: 16px; margin-bottom: 18px; font-size: 14px; line-height: 1.6;">
        <p style="margin: 0 0 6px;"><strong>Name:</strong> ${escapedName}</p>
        <p style="margin: 0 0 6px;"><strong>Email:</strong> ${escapedEmail}</p>
        <p style="margin: 0;"><strong>Submitted:</strong> <span style="font-family: monospace; font-size: 12px; color: #57534E;">${escapedTimestamp}</span></p>
      </div>
      <div style="background: #FFFFFF; border: 1px solid #E7E5E4; border-radius: 12px; padding: 18px; font-size: 14px; line-height: 1.65; color: #1C1917;">
        ${escapedMessageHtml}
      </div>
      <p style="font-size: 12px; color: #78716C; margin: 16px 0 0;">
        Replying to this email goes directly to ${escapedName} (${escapedEmail}).
      </p>
    </div>
  `.trim();

  const activeNodeEnv = getActiveNodeEnv();
  const shouldUseResendInTest = env.NODE_ENV === 'test' && Boolean(testOptions.useResendInTest);

  if (activeNodeEnv === 'test' && !shouldUseResendInTest) {
    const captured: ContactFormEmailMessage = {
      to,
      from,
      replyTo: cleanReplyTo,
      subject: formattedSubject,
      text,
      html,
      senderName: cleanName,
      visitorSubject: cleanVisitorSubject,
      messageBody: cleanMessage,
      submittedAt,
    };
    recordCapturedEmail(sentContactFormEmails, captured);
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_contact_${crypto.randomUUID()}`,
      from,
      to,
      expiresInMinutes: 0,
      sentAt: submittedAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    console.error(
      `[EmailService] Contact email aborted (${maskEmailForLog(cleanReplyTo)} -> ${maskEmailForLog(to)}): RESEND_API_KEY is not configured.`
    );
    throw new EmailDeliveryError(
      'Unable to deliver your message right now. Please try again later.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const retryDelayMs = getEffectiveRetryDelayMs();
  const maxRetries = getEffectiveMaxRetries();
  const sensitiveValues = [resendApiKey];

  let lastError: EmailDeliveryError | null = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const { messageId } = await sendSingleResendAttempt({
        resend,
        from,
        to,
        replyTo: cleanReplyTo,
        subject: formattedSubject,
        text,
        html,
        timeoutMs,
      });

      return {
        sent: true,
        status: 'sent',
        provider: 'resend',
        messageId,
        from,
        to,
        expiresInMinutes: 0,
        sentAt: submittedAt,
      };
    } catch (err) {
      const deliveryError =
        err instanceof EmailDeliveryError
          ? err
          : classifyProviderError({ message: err instanceof Error ? err.message : undefined });
      lastError = deliveryError;

      const canRetry = deliveryError.retryable && attempt <= maxRetries;
      const safeDetail = sanitizeEmailLogMessage(
        deliveryError.providerDetail || deliveryError.message,
        sensitiveValues
      );

      if (canRetry) {
        console.warn(
          `[EmailService] Contact email retry ${attempt}/${maxRetries} from ${maskEmailForLog(cleanReplyTo)} (${deliveryError.code}): ${safeDetail}`
        );
        await sleep(retryDelayMs * attempt);
        continue;
      }

      console.error(
        `[EmailService] Contact email failed from ${maskEmailForLog(cleanReplyTo)} (code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}`
      );
      throw deliveryError;
    }
  }

  throw (
    lastError ??
    new EmailDeliveryError('Unable to deliver your message right now. Please try again later.')
  );
}

export function buildPreLaunchUnsubscribeUrl(
  token: string,
  clientOrigin?: string | null
): string {
  const origin = normalizeClientOrigin(clientOrigin);
  return `${origin}/pre-launch/unsubscribe?token=${encodeURIComponent(token)}`;
}

export function buildPublicEventUrl(
  eventSlug: string,
  clientOrigin?: string | null
): string {
  const origin = normalizeClientOrigin(clientOrigin);
  return `${origin}/events/${encodeURIComponent(eventSlug)}`;
}

function formatPreLaunchEventDate(startAtIso: string | null, timezone: string): string | null {
  if (!startAtIso) return null;
  const d = new Date(startAtIso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(d);
  } catch {
    return d.toUTCString();
  }
}

export async function sendPreLaunchConfirmationEmail(params: {
  to: string;
  snapshot: PreLaunchConfirmationContentSnapshot;
  unsubscribeUrl: string;
  unsubscribeToken?: string;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const from = sanitizeHeaderField(params.snapshot.fromEmail || resolveEmailFrom());
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanName = sanitizeHeaderField(params.snapshot.recipientName || 'there') || 'there';
  const cleanTitle = sanitizeHeaderField(params.snapshot.eventTitle);
  const cleanOrganizer = sanitizeHeaderField(params.snapshot.organizerName || 'Outside.vip');
  const cleanVenue = sanitizeHeaderField(params.snapshot.venueName || '');
  const cleanCity = sanitizeHeaderField(params.snapshot.city || '');
  const formattedDate = formatPreLaunchEventDate(
    params.snapshot.eventStartAtIso,
    params.snapshot.eventTimezone
  );
  const locationLine = [cleanVenue, cleanCity].filter(Boolean).join(', ');
  const subject = `You're on the pre-launch list for ${cleanTitle}`;

  const textLines = [
    `Hi ${cleanName},`,
    '',
    `You're registered to be notified when tickets go on sale for "${cleanTitle}" hosted by ${cleanOrganizer}.`,
    ...(formattedDate ? [`Date: ${formattedDate}`] : []),
    ...(locationLine ? [`Location: ${locationLine}`] : []),
    '',
    'We will send you an email as soon as ticket sales open. Joining this list does not reserve a ticket or guarantee availability—tickets will be available through standard public checkout once sales go live.',
    '',
    'No longer interested? Unsubscribe from this event notification list:',
    params.unsubscribeUrl,
  ];
  const text = textLines.join('\n');

  const escapedName = escapeHtml(cleanName);
  const escapedTitle = escapeHtml(cleanTitle);
  const escapedOrganizer = escapeHtml(cleanOrganizer);
  const escapedDate = formattedDate ? escapeHtml(formattedDate) : '';
  const escapedLocation = locationLine ? escapeHtml(locationLine) : '';
  const escapedUnsubscribeUrl = escapeHtml(params.unsubscribeUrl);

  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapedTitle} - Pre-launch Notification List</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #FAF8F5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1C1917;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; margin: 0 auto; background: #FFFFFF; border: 1px solid #E7E5E4; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.16em; color: #4F46E5; font-weight: 700; margin: 0 0 10px 0;">Outside.vip Pre-launch</p>
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 14px 0; color: #1C1917; line-height: 1.3;">You're on the notification list</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #44403C; margin: 0 0 16px 0;">
            Hi ${escapedName}, you're signed up to receive an email when tickets become available for <strong style="color: #1C1917;">${escapedTitle}</strong> by ${escapedOrganizer}.
          </p>
          ${
            escapedDate || escapedLocation
              ? `<div style="background: #FAF8F5; border: 1px solid #E7E5E4; border-radius: 12px; padding: 14px 16px; margin: 0 0 18px 0; font-size: 13px; color: #44403C;">
                  ${escapedDate ? `<p style="margin: 0 0 4px 0;"><strong>Date:</strong> ${escapedDate}</p>` : ''}
                  ${escapedLocation ? `<p style="margin: 0;"><strong>Location:</strong> ${escapedLocation}</p>` : ''}
                </div>`
              : ''
          }
          <p style="font-size: 13px; line-height: 1.6; color: #57534E; margin: 0 0 22px 0;">
            Please note: joining this pre-launch notification list does not reserve a ticket or grant priority access. Once sales open, tickets are purchased through standard public checkout subject to remaining availability.
          </p>
          <p style="font-size: 12px; line-height: 1.5; color: #78716C; margin: 0; border-top: 1px solid #E7E5E4; padding-top: 18px;">
            Changed your mind? You can <a href="${escapedUnsubscribeUrl}" target="_blank" rel="noopener noreferrer" style="color: #4F46E5; text-decoration: underline;">unsubscribe from notifications for this event</a> at any time.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  const sentAt = new Date();
  if (isTestCaptureActive()) {
    recordCapturedEmail(sentPreLaunchConfirmationEmails, {
      to,
      from,
      subject,
      text,
      html,
      eventId: params.snapshot.eventId,
      entryId: params.snapshot.entryId,
      unsubscribeUrl: params.unsubscribeUrl,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
    });
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_pl_conf_${crypto.randomUUID()}`,
      from,
      to,
      expiresInMinutes: 0,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [
    resendApiKey,
    ...(params.unsubscribeToken ? [params.unsubscribeToken] : []),
    params.unsubscribeUrl,
  ];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from,
      to,
      subject,
      text,
      html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from,
      to,
      expiresInMinutes: 0,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    console.error(
      `[EmailService] Pre-launch confirmation dispatch failed for ${maskEmailForLog(to)} (code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}`
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}

export async function sendPreLaunchTicketsLiveEmail(params: {
  to: string;
  snapshot: PreLaunchTicketsLiveContentSnapshot;
  eventUrl: string;
  unsubscribeUrl: string;
  unsubscribeToken?: string;
  idempotencyKey: string;
}): Promise<EmailDeliveryResult> {
  const from = sanitizeHeaderField(params.snapshot.fromEmail || resolveEmailFrom());
  const to = sanitizeHeaderField(normalizeEmail(params.to));
  const cleanName = sanitizeHeaderField(params.snapshot.recipientName || 'there') || 'there';
  const cleanTitle = sanitizeHeaderField(params.snapshot.eventTitle);
  const cleanOrganizer = sanitizeHeaderField(params.snapshot.organizerName || 'Outside.vip');
  const cleanVenue = sanitizeHeaderField(params.snapshot.venueName || '');
  const cleanCity = sanitizeHeaderField(params.snapshot.city || '');
  const formattedDate = formatPreLaunchEventDate(
    params.snapshot.eventStartAtIso,
    params.snapshot.eventTimezone
  );
  const locationLine = [cleanVenue, cleanCity].filter(Boolean).join(', ');
  const subject = `Tickets are now available for ${cleanTitle}`;

  const textLines = [
    `Hi ${cleanName},`,
    '',
    `Ticket sales are now open for "${cleanTitle}" hosted by ${cleanOrganizer}!`,
    ...(formattedDate ? [`Date: ${formattedDate}`] : []),
    ...(locationLine ? [`Location: ${locationLine}`] : []),
    '',
    'View available ticket tiers and complete your purchase here:',
    params.eventUrl,
    '',
    'Tickets are sold through standard public checkout on a first-come, first-served basis while supplies last.',
    '',
    'Unsubscribe from pre-launch notifications for this event:',
    params.unsubscribeUrl,
  ];
  const text = textLines.join('\n');

  const escapedName = escapeHtml(cleanName);
  const escapedTitle = escapeHtml(cleanTitle);
  const escapedOrganizer = escapeHtml(cleanOrganizer);
  const escapedDate = formattedDate ? escapeHtml(formattedDate) : '';
  const escapedLocation = locationLine ? escapeHtml(locationLine) : '';
  const escapedEventUrl = escapeHtml(params.eventUrl);
  const escapedUnsubscribeUrl = escapeHtml(params.unsubscribeUrl);

  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Tickets Now Available - ${escapedTitle}</title>
  </head>
  <body style="margin: 0; padding: 24px; background-color: #FAF8F5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1C1917;">
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; margin: 0 auto; background: #FFFFFF; border: 1px solid #E7E5E4; border-radius: 16px; overflow: hidden;">
      <tr>
        <td style="padding: 32px;">
          <p style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.16em; color: #059669; font-weight: 700; margin: 0 0 10px 0;">Tickets Now Available</p>
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 14px 0; color: #1C1917; line-height: 1.3;">${escapedTitle}</h1>
          <p style="font-size: 15px; line-height: 1.6; color: #44403C; margin: 0 0 18px 0;">
            Hi ${escapedName}, tickets are now live for <strong style="color: #1C1917;">${escapedTitle}</strong> by ${escapedOrganizer}. Visit the event page to choose your ticket tier.
          </p>
          ${
            escapedDate || escapedLocation
              ? `<div style="background: #FAF8F5; border: 1px solid #E7E5E4; border-radius: 12px; padding: 14px 16px; margin: 0 0 22px 0; font-size: 13px; color: #44403C;">
                  ${escapedDate ? `<p style="margin: 0 0 4px 0;"><strong>Date:</strong> ${escapedDate}</p>` : ''}
                  ${escapedLocation ? `<p style="margin: 0;"><strong>Location:</strong> ${escapedLocation}</p>` : ''}
                </div>`
              : ''
          }
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin: 0 auto 22px auto;">
            <tr>
              <td align="center" bgcolor="#1C1917" style="border-radius: 10px;">
                <a href="${escapedEventUrl}" target="_blank" rel="noopener noreferrer" style="font-size: 15px; font-weight: 600; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #FFFFFF; text-decoration: none; padding: 14px 32px; border-radius: 10px; display: inline-block;">
                  View Tickets
                </a>
              </td>
            </tr>
          </table>
          <p style="font-size: 12px; line-height: 1.6; color: #57534E; margin: 0 0 18px 0;">
            Tickets are available through normal public checkout subject to remaining availability.
          </p>
          <p style="font-size: 12px; line-height: 1.5; color: #78716C; margin: 0; border-top: 1px solid #E7E5E4; padding-top: 16px;">
            If the button does not work, copy this link: <a href="${escapedEventUrl}" target="_blank" rel="noopener noreferrer" style="color: #1C1917; word-break: break-all;">${escapedEventUrl}</a><br /><br />
            <a href="${escapedUnsubscribeUrl}" target="_blank" rel="noopener noreferrer" style="color: #78716C; text-decoration: underline;">Unsubscribe from this event's pre-launch list</a>
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();

  const sentAt = new Date();
  if (isTestCaptureActive()) {
    recordCapturedEmail(sentPreLaunchTicketsLiveEmails, {
      to,
      from,
      subject,
      text,
      html,
      eventId: params.snapshot.eventId,
      entryId: params.snapshot.entryId,
      eventUrl: params.eventUrl,
      unsubscribeUrl: params.unsubscribeUrl,
      idempotencyKey: params.idempotencyKey,
      templateVersion: params.snapshot.templateVersion,
      sentAt,
    });
    return {
      sent: true,
      status: 'recorded',
      provider: 'test-recorder',
      messageId: `test_pl_live_${crypto.randomUUID()}`,
      from,
      to,
      expiresInMinutes: 0,
      sentAt,
    };
  }

  const resendApiKey = resolveResendApiKey();
  if (!resendApiKey) {
    throw new EmailDeliveryError(
      'Email delivery service is not configured. RESEND_API_KEY is missing.',
      {
        code: 'EMAIL_SERVICE_UNCONFIGURED',
        providerStatusCode: null,
        retryable: false,
      }
    );
  }

  const resend = new Resend(resendApiKey);
  const timeoutMs = getEffectiveTimeoutMs();
  const sensitiveValues = [
    resendApiKey,
    ...(params.unsubscribeToken ? [params.unsubscribeToken] : []),
    params.unsubscribeUrl,
  ];

  try {
    const { messageId } = await sendSingleResendAttempt({
      resend,
      from,
      to,
      subject,
      text,
      html,
      idempotencyKey: params.idempotencyKey,
      timeoutMs,
    });

    return {
      sent: true,
      status: 'sent',
      provider: 'resend',
      messageId,
      from,
      to,
      expiresInMinutes: 0,
      sentAt,
    };
  } catch (err) {
    const deliveryError =
      err instanceof EmailDeliveryError
        ? err
        : classifyProviderError({ message: err instanceof Error ? err.message : undefined });

    const safeDetail = sanitizeEmailLogMessage(
      deliveryError.providerDetail || deliveryError.message,
      sensitiveValues
    );

    console.error(
      `[EmailService] Pre-launch tickets-live dispatch failed for ${maskEmailForLog(to)} (code=${deliveryError.code}, status=${deliveryError.providerStatusCode ?? 'network'}): ${safeDetail}`
    );

    throw new EmailDeliveryError(deliveryError.message, {
      code: deliveryError.code,
      providerStatusCode: deliveryError.providerStatusCode,
      providerErrorName: deliveryError.providerErrorName,
      retryable: deliveryError.retryable,
      timedOut: deliveryError.timedOut,
      providerDetail: safeDetail,
    });
  }
}
