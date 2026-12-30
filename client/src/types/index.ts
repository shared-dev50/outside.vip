export type Role = 'ATTENDEE' | 'ORGANIZER' | 'ADMIN';

export type EventCategory =
  | 'MUSIC'
  | 'NIGHTLIFE'
  | 'FESTIVAL'
  | 'TECH'
  | 'ARTS_CULTURE'
  | 'FOOD_DRINK'
  | 'SPORTS'
  | 'COMMUNITY';

export type EventStatus = 'DRAFT' | 'PRE_LAUNCH' | 'PUBLISHED' | 'ARCHIVED' | 'CANCELLED';

export type RecurrenceFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';

export interface RecurrenceRule {
  frequency: RecurrenceFrequency;
  interval: number;
  byWeekday?: number[];
  endDate?: string | null;
  count?: number | null;
}

export interface EventSeriesSummary {
  id: string;
  title: string;
  frequency: RecurrenceFrequency;
  interval: number;
  byWeekday?: number[];
  startDate?: string;
  endDate?: string | null;
  count?: number | null;
  timezone?: string;
  occurrencesCount?: number;
  events?: Array<{
    id: string;
    slug: string;
    occurrenceIndex?: number | null;
    startAt: string;
    endAt: string;
    status?: string;
    isCustomized?: boolean;
  }>;
  occurrences?: Array<{
    id: string;
    slug: string;
    occurrenceIndex?: number | null;
    startAt: string;
    endAt: string;
    status?: string;
    isCustomized?: boolean;
    totalCapacity?: number;
    ticketsSold?: number;
  }>;
}

export type TicketTierStatus = 'ACTIVE' | 'PAUSED' | 'SOLD_OUT' | 'HIDDEN';

export type OrderStatus = 'PENDING' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED' | 'REFUNDED';

export type TicketStatus = 'ISSUED' | 'CHECKED_IN' | 'CANCELLED' | 'REFUND_PENDING' | 'REFUNDED';

export type CheckInResult =
  | 'SUCCESS'
  | 'ALREADY_CHECKED_IN'
  | 'INVALID_TOKEN'
  | 'WRONG_EVENT'
  | 'CANCELLED_TICKET'
  | 'REFUND_PENDING_TICKET'
  | 'REFUNDED_TICKET'
  | 'TICKET_NOT_YET_VALID'
  | 'TICKET_EXPIRED';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  status?: 'ACTIVE' | 'SUSPENDED' | 'DISABLED';
  emailVerified?: boolean;
  emailVerifiedAt?: string | null;
  avatarUrl?: string | null;
  organizer?: OrganizerProfile | null;
}

export interface OrganizerProfile {
  id: string;
  displayName: string;
  slug: string;
  bio?: string | null;
  websiteUrl?: string | null;
  instagramHandle?: string | null;
  twitterHandle?: string | null;
  logoUrl?: string | null;
}

export interface TicketTier {
  id: string;
  eventId: string;
  name: string;
  description?: string | null;
  priceInCents: number;
  grossPriceInCents?: number;
  displayPriceInCents?: number;
  currency: string;
  totalCapacity: number;
  reservedQuantity: number;
  soldQuantity: number;
  remainingCapacity?: number;
  isSoldOut?: boolean;
  minPerOrder: number;
  maxPerOrder: number;
  salesStartAt?: string | null;
  salesEndAt?: string | null;
  validityStartAt?: string | null;
  validityEndAt?: string | null;
  status: TicketTierStatus;
  isHidden?: boolean;
  salesDisabled?: boolean;
  isManuallySoldOut?: boolean;
  manuallySoldOutAt?: string | null;
  isAvailable?: boolean;
  isSalesPending?: boolean;
  isSalesEnded?: boolean;
  waitlistEnabled?: boolean;
  canJoinWaitlist?: boolean;
  waitlistWaitingCount?: number;
  waitlistOfferedCount?: number;
}

export type EventFeatureType = 'PERFORMER' | 'SPONSOR' | 'SPEAKER' | 'HOST' | 'OTHER';

export interface EventGalleryImage {
  id?: string;
  eventId?: string;
  imageUrl: string;
  publicId?: string | null;
  displayOrder: number;
}

export interface EventFeature {
  id?: string;
  eventId?: string;
  name: string;
  type: EventFeatureType;
  imageUrl?: string | null;
  imagePublicId?: string | null;
  description?: string | null;
  displayOrder: number;
}

export interface Event {
  id: string;
  slug: string;
  organizerId: string;
  organizer: {
    id: string;
    name: string;
    avatarUrl?: string | null;
    organizer?: {
      displayName: string;
      slug: string;
      bio?: string | null;
      websiteUrl?: string | null;
      instagramHandle?: string | null;
      twitterHandle?: string | null;
      logoUrl?: string | null;
    } | null;
  };
  title: string;
  tagline?: string | null;
  description: string;
  category: EventCategory;
  status: EventStatus;
  coverImageUrl: string;
  coverImagePublicId?: string | null;
  thumbnailUrl?: string | null;
  venueName: string;
  venueAddress: string;
  city: string;
  country: string;
  latitude?: number | null;
  longitude?: number | null;
  placeId?: string | null;
  startAt: string;
  endAt: string;
  timezone: string;
  ageRestriction?: string | null;
  dressCode?: string | null;
  isFeatured: boolean;
  showOnExplore?: boolean;
  hideGuestCount?: boolean;
  guestCount?: number | null;
  isPasswordProtected?: boolean;
  isLocked?: boolean;
  hasAccess?: boolean;
  youtubeVideoId?: string | null;
  youtubeVideoUrl?: string | null;
  galleryImages?: EventGalleryImage[];
  features?: EventFeature[];
  ticketTiers: TicketTier[];
  payoutDetails?: OrganizerPayoutDetails | null;
  seriesId?: string | null;
  occurrenceIndex?: number | null;
  isCustomized?: boolean;
  series?: EventSeriesSummary | null;
  minPriceInCents?: number | null;
  currency?: string | null;
  isSoldOut?: boolean | null;
  isPreLaunch?: boolean;
  isManuallySoldOut?: boolean;
  manuallySoldOutAt?: string | null;
  preLaunchNotifiedAt?: string | null;
  preLaunchBroadcastStatus?: PreLaunchBroadcastStatus;
  preLaunchBroadcastEnqueuedAt?: string | null;
  preLaunchBroadcastRecipientCount?: number | null;
  preLaunchBroadcastError?: string | null;
  preLaunchWaitlistActiveCount?: number;
  preLaunchWaitlistTotalCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export type OrgType = 'Company' | 'Partnership' | 'NGO/Non-profit' | 'Other';

export interface OrganizerPayoutDetails {
  id: string;
  userId: string;
  orgType: OrgType;
  orgTypeOther?: string | null;
  registeredName: string;
  registrationNumber?: string | null;
  country: string;
  address?: string | null;
  contactPersonName: string;
  contactEmail: string;
  accountHolderName: string;
  bankName: string;
  bankCountry: string;
  accountCurrency: string;
  accountNumberMasked: string;
  accountNumberLast4: string;
  bankBranch?: string | null;
  swiftBic?: string | null;
  routingCode?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface PayoutDetailsInput {
  orgType: OrgType;
  orgTypeOther?: string | null;
  registeredName: string;
  registrationNumber?: string | null;
  country: string;
  address?: string | null;
  contactPersonName: string;
  contactEmail: string;
  accountHolderName: string;
  bankName: string;
  bankCountry: string;
  accountCurrency: string;
  accountNumber?: string | null;
  confirmAccountNumber?: string | null;
  bankBranch?: string | null;
  swiftBic?: string | null;
  routingCode?: string | null;
}

export interface HumanReadableRequirement {
  code: string;
  description: string;
}

export interface SanitizedExternalAccount {
  id: string;
  bankName: string;
  accountHolderName: string;
  last4: string;
  routingNumber: string | null;
  currency: string;
  isDefault: boolean;
  status: string;
}

export interface StripeConnectCountry {
  code: string;
  name: string;
}

export interface StripeConnectedAccountStatus {
  connected: boolean;
  stripeAccountId: string | null;
  connectionStatus?: 'connected' | 'not_connected' | 'invalid_or_inaccessible' | 'configuration_unavailable' | 'service_unavailable';
  detailsSubmitted: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  sellTickets: {
    enabled: boolean;
    status: 'enabled' | 'action_required' | 'disabled';
    message: string;
  };
  transferBalance: {
    enabled: boolean;
    status: 'enabled' | 'action_required' | 'disabled';
    message: string;
  };
  requirements: {
    currentlyDue: HumanReadableRequirement[];
    eventuallyDue: HumanReadableRequirement[];
    pastDue: HumanReadableRequirement[];
    disabledReason: string | null;
    pendingVerification: string[];
    rawCurrentlyDue: string[];
  };
  payoutSchedule: {
    interval: 'manual' | 'daily' | 'weekly' | 'monthly';
    delayDays: number;
    weeklyAnchor: string | null;
    monthlyAnchor: number | null;
  } | null;
  externalAccounts: SanitizedExternalAccount[];
  defaultCurrency: string | null;
  country: string | null;
  supportedCountries?: StripeConnectCountry[];
}

export interface StripeBalanceCurrencyItem {
  amount: number;
  currency: string;
  sourceTypes?: Record<string, number>;
}

export interface StripeBalanceResponse {
  currency?: string;
  pendingInCents?: number;
  availableInCents?: number;
  netAvailableInCents?: number;
  transferredInCents?: number;
  lifetimeEarningsInCents?: number;
  recoverableInCents?: number;
  lastSettledAt?: string | null;
  stripeBalance?: {
    available: StripeBalanceCurrencyItem[];
    pending: StripeBalanceCurrencyItem[];
  } | null;
  available?: StripeBalanceCurrencyItem[];
  pending?: StripeBalanceCurrencyItem[];
}

export interface OrganizerTransferItem {
  id: string;
  transferNumber: string;
  stripeTransferId: string | null;
  amountInCents: number;
  reversedAmountInCents?: number;
  currency: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REVERSED';
  reconciliationRequired?: boolean;
  sourceType: 'MANUAL_ORGANIZER_REQUEST' | 'ADMIN_INITIATED' | 'AUTOMATIC_SCHEDULED';
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
  initiatedBy?: {
    id: string;
    name: string;
    email: string;
    role: string;
  } | null;
}

export interface FinancialLedgerEntryItem {
  id: string;
  entryType: string;
  balanceType: string;
  amountInCents: number;
  currency: string;
  description: string;
  createdAt: string;
  event?: { id: string; title: string; slug: string } | null;
  order?: { id: string; orderNumber: string } | null;
  stripeReferenceId?: string | null;
}

export type OrganizerEventFinanceStatusFilter = 'all' | 'upcoming' | 'past' | 'cancelled';
export type OrganizerEventFinanceSortOption = 'newest' | 'oldest' | 'highest_net_earnings';

export interface OrganizerEventFinancialBreakdownQueryOptions {
  search?: string;
  status?: OrganizerEventFinanceStatusFilter;
  sort?: OrganizerEventFinanceSortOption;
  page?: number;
  pageSize?: 10 | 25 | 50;
}

export interface OrganizerEventFinancialBreakdownItem {
  eventId: string;
  title: string;
  slug: string;
  status: EventStatus;
  startAt: string;
  endAt?: string;
  currency: string;
  paidOrderCount: number;
  grossSalesInCents: number;
  grossOrganizerEarningsInCents: number;
  organizerRefundsInCents: number;
  disputeLossesInCents: number;
  netOrganizerEarningsInCents: number;
  pendingInCents: number;
  clearedInCents: number;
  openDisputeHoldInCents: number;
  buyerPlatformFeeInCents: number;
  buyerServiceFeeInCents: number;
  platformFeeReversalsInCents: number;
  estimatedStripeFeeInCents: number;
  actualStripeFeeInCents: number;
}

export interface OrganizerEventFinancialBreakdownResponse {
  currency: string;
  events: OrganizerEventFinancialBreakdownItem[];
  totals: {
    paidOrderCount: number;
    grossSalesInCents: number;
    grossOrganizerEarningsInCents: number;
    organizerRefundsInCents: number;
    disputeLossesInCents: number;
    netOrganizerEarningsInCents: number;
    pendingInCents: number;
    clearedInCents: number;
    openDisputeHoldInCents: number;
    buyerPlatformFeeInCents: number;
    buyerServiceFeeInCents: number;
    platformFeeReversalsInCents: number;
    estimatedStripeFeeInCents: number;
    actualStripeFeeInCents: number;
  };
  pagination?: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
    hasPreviousPage: boolean;
    hasNextPage: boolean;
  };
  filters?: {
    search: string;
    status: OrganizerEventFinanceStatusFilter;
    sort: OrganizerEventFinanceSortOption;
  };
  reconciliation: {
    accountPendingInCents: number;
    eventsPendingTotalInCents: number;
    unattributedPendingInCents: number;
    pendingReconciled: boolean;
    unattributedEntryCount: number;
  };
}

export interface WithdrawalRequestPayload {
  amountInCents: number;
  idempotencyKey?: string;
  notes?: string;
}

export interface WithdrawalResponse {
  transferId: string;
  transferNumber: string;
  stripeTransferId: string | null;
  amountInCents: number;
  reversedAmountInCents?: number;
  currency: string;
  status: string;
  reconciliationRequired?: boolean;
  retryable?: boolean;
  idempotencyKey?: string;
  message?: string;
  sourceType: string;
  remainingAvailableInCents: number;
  transferredInCents: number;
  createdAt: string;
}

export interface StripePayoutItem {
  id: string;
  amount: number;
  currency: string;
  status: string;
  arrivalDate: string | null;
  created: string;
  destination: string | null;
  failureCode: string | null;
  failureMessage: string | null;
}

export interface StripeDisputeItem {
  id: string;
  amount: number;
  currency: string;
  status: string;
  reason: string;
  created: string;
  dueBy: string | null;
  isChargeRefundable: boolean;
}



export interface OrderItem {
  id: string;
  orderId: string;
  ticketTierId: string;
  ticketTier: TicketTier;
  quantity: number;
  unitPriceInCents: number;
  subtotalInCents: number;
}

export interface Ticket {
  id: string;
  ticketToken: string | null;
  admissionEligible?: boolean;
  orderId: string;
  eventId: string;
  event?: Event;
  ticketTierId: string;
  ticketTier?: TicketTier;
  attendeeName: string;
  attendeeEmail: string;
  status: TicketStatus;
  checkedInAt?: string | null;
  createdAt: string;
}

export interface Order {
  id: string;
  orderNumber: string;
  userId?: string | null;
  eventId: string;
  event?: Event;
  status: OrderStatus;
  customerEmail: string;
  customerName: string;
  customerPhone?: string | null;
  marketingConsent?: boolean;
  marketingConsentAt?: string | null;
  totalInCents: number;
  currency: string;
  platformFeeInCents?: number;
  organizerNetInCents?: number;
  orderAccessToken?: string | null;
  items: OrderItem[];
  tickets: Ticket[];
  expiresAt: string;
  createdAt: string;
}

export type RefundFeeBearer = 'ORGANIZER' | 'PLATFORM' | 'SHARED' | 'NOT_APPLICABLE';
export type RefundInitiatorRole = 'ORGANIZER' | 'ADMIN' | 'SYSTEM';
export type OrderRefundStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'STRIPE_PENDING'
  | 'SUCCEEDED'
  | 'MANUAL_REVIEW_REQUIRED'
  | 'MANUALLY_RESOLVED'
  | 'CANCELLED';

export type OrganizerOrderCategoryFilter = 'ALL' | 'PAID' | 'FREE' | 'COMPLIMENTARY';

export interface OrganizerOrderItem {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  paymentStatus: string;
  isComplimentary?: boolean;
  issuedByUserId?: string | null;
  complimentaryNote?: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone?: string | null;
  totalInCents: number;
  ticketSubtotalInCents?: number | null;
  refundedAmountInCents?: number;
  pendingRefundAmountInCents?: number;
  canManageRefunds?: boolean;
  currency: string;
  platformFeeInCents: number;
  organizerNetInCents: number;
  paymentProvider: string;
  paymentReference?: string | null;
  createdAt: string;
  updatedAt: string;
  eventId: string;
  event: {
    id: string;
    organizerId?: string;
    title: string;
    slug: string;
    startAt: string;
    endAt: string;
    venueName: string;
    city: string;
    country: string;
  };
  items: Array<{
    id: string;
    ticketTierId: string;
    tierName: string;
    quantity: number;
    unitPriceInCents: number;
    subtotalInCents: number;
  }>;
  ticketQuantity: number;
  ticketsCount: number;
  ticketsSummary?: OrganizerOrderTicketsSummary;
  tickets?: OrganizerOrderCheckInTicket[];
}

export type OrganizerOrderStatusFilter =
  | 'ALL'
  | 'PAID'
  | 'FREE'
  | 'COMPLIMENTARY'
  | OrderStatus;

export interface OrganizerOrderTicketsSummary {
  total: number;
  issued: number;
  checkedIn: number;
  cancelled: number;
  refundPending: number;
  refunded: number;
}

export interface OrganizerOrderCheckInTicket {
  id: string;
  ticketCode: string;
  tierName: string;
  status: TicketStatus;
  checkedInAt: string | null;
}

export interface OrganizerOrdersAttendanceSummary {
  ticketsSold: number;
  ticketsCheckedIn: number;
  ticketsUnscanned: number;
}

export interface OrganizerManualCheckInResult {
  result: 'SUCCESS';
  message: string;
  ticket: {
    id: string;
    ticketCode: string;
    orderId: string;
    orderNumber: string;
    tierName: string;
    status: TicketStatus;
    checkedInAt: string | null;
  };
  ticketsSummary: OrganizerOrderTicketsSummary;
}

export interface RefundSummaryTicket {
  id: string;
  ticketCode: string;
  ticketTierId: string;
  tierName: string;
  status: TicketStatus;
  attendeeName: string | null;
  attendeeEmail: string | null;
  checkedInAt: string | null;
  refundedAt: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  allocatedGrossInCents: number;
  allocatedPlatformFeeInCents: number;
  allocatedServiceFeeInCents: number;
  allocatedProcessingFeeInCents: number;
  allocatedBuyerTotalInCents: number;
  activeRefundLock: boolean;
  refundEligibleForOrganizer: boolean;
  refundEligibleForAdmin: boolean;
}

export interface OrderRefundHistoryItem {
  id: string;
  status: OrderRefundStatus;
  refundKind: string;
  initiatorRole: RefundInitiatorRole;
  feeBearer: RefundFeeBearer;
  refundStripeProcessingFee: boolean;
  amountInCents: number;
  ticketSubtotalInCents: number;
  platformFeeReversedInCents: number;
  serviceFeeReversedInCents: number;
  processingFeeInCents: number;
  organizerDebitInCents: number;
  platformExpenseInCents: number;
  restoreInventory: boolean;
  inventoryRestoredCount: number;
  currency: string;
  reason: string;
  stripeRefundId: string | null;
  requiresManualResolution: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  ticketIds: string[];
  createdAt: string;
  succeededAt: string | null;
  failedAt: string | null;
  cancelledAt: string | null;
}

export interface OrderRefundSummary {
  order: {
    id: string;
    orderNumber: string;
    status: OrderStatus;
    currency: string;
    totalInCents: number;
    refundedAmountInCents: number;
    pendingRefundAmountInCents: number;
    remainingRefundableInCents: number;
    platformFeeInCents: number;
    organizerNetInCents: number;
    paymentProvider: string;
    isFreeOrder: boolean;
    isComplimentary?: boolean;
    issuedByUserId?: string | null;
    complimentaryNote?: string | null;
    customerName: string;
    customerEmail: string;
    eventId: string;
    eventTitle: string;
  };
  capabilities: {
    initiatorRole: RefundInitiatorRole;
    canOverrideCheckedIn: boolean;
    canShiftFeeToPlatform: boolean;
  };
  allocationUnavailableReason?: string | null;
  tickets: RefundSummaryTicket[];
  refunds: OrderRefundHistoryItem[];
}

export interface OrganizerRecoveryTicket {
  id: string;
  ticketCode: string;
  ticketTierId: string;
  tierName: string;
  status: TicketStatus;
  attendeeName: string;
  attendeeEmail: string;
  checkedInAt: string | null;
  refundedAt: string | null;
  cancelledAt: string | null;
  admissionEligible: boolean;
  resendEligible: boolean;
  resendIneligibleReason: string | null;
  qrToken: string | null;
}

export interface OrganizerOrderTicketsResponse {
  order: {
    id: string;
    orderNumber: string;
    status: OrderStatus;
    isComplimentary?: boolean;
    issuedByUserId?: string | null;
    complimentaryNote?: string | null;
    customerName: string;
    customerEmail: string;
    currency: string;
    eventId: string;
    eventTitle: string;
    eventStatus: Event['status'];
  };
  canManageRecovery: boolean;
  eligibleTicketsCount: number;
  tickets: OrganizerRecoveryTicket[];
}

export interface IssueComplimentaryTicketsPayload {
  ticketTierId: string;
  recipientName: string;
  recipientEmail: string;
  complimentaryNote: string;
  quantity: number;
  idempotencyKey?: string;
}

export interface IssuedComplimentaryTicketDto {
  id: string;
  ticketCode: string;
  ticketTierId: string;
  status: TicketStatus;
  attendeeName: string;
  attendeeEmail: string;
  ticketToken: string;
}

export interface IssueComplimentaryTicketsResult {
  replayed: boolean;
  order: {
    id: string;
    orderNumber: string;
    eventId: string;
    status: OrderStatus;
    paymentProvider: string;
    isComplimentary: true;
    issuedByUserId: string;
    complimentaryNote: string | null;
    recipientName: string;
    recipientEmail: string;
    totalInCents: 0;
    platformFeeInCents: 0;
    organizerNetInCents: 0;
    currency: string;
    quantity: number;
    ticketTierId: string;
    ticketTierName: string;
    createdAt: string;
  };
  tickets: IssuedComplimentaryTicketDto[];
  enqueuedEmail: boolean;
}

export interface ContactSubmissionInput {
  name: string;
  email: string;
  subject: string;
  message: string;
  website?: string;
}

export interface ContactSubmissionResult {
  submitted: boolean;
  message: string;
}

export interface ResendTicketsResult {
  replayed: boolean;
  scope: 'ORDER' | 'TICKET';
  orderId: string;
  orderNumber: string;
  recipientEmail: string;
  resentTicketCount: number;
  ticketIds: string[];
  outboxId: string;
  status: 'SENT';
  providerMessageId: string | null;
  sentAt: string | null;
}

export interface RefundQuotePreview {
  orderId: string;
  orderNumber: string;
  currency: string;
  isFreeCancellation: boolean;
  initiatorRole: RefundInitiatorRole;
  checkedInOverrideApplied: boolean;
  buyerRefundAmountInCents: number;
  ticketSubtotalInCents: number;
  platformFeeReversedInCents: number;
  serviceFeeReversedInCents: number;
  stripeProcessingFeeInCents: number;
  refundStripeProcessingFee: boolean;
  feeBearer: RefundFeeBearer;
  organizerDebitInCents: number;
  platformExpenseInCents: number;
  remainingOrderRefundableAfterInCents: number;
  restoreInventory: boolean;
  selectedTicketIds: string[];
  lineItems: Array<{
    ticketId: string;
    allocatedGrossInCents: number;
    allocatedPlatformFeeInCents: number;
    allocatedServiceFeeInCents: number;
    allocatedProcessingFeeInCents: number;
    allocatedBuyerTotalInCents: number;
    refundedAmountInCents: number;
  }>;
}

export interface InitiateOrderRefundPayload {
  ticketIds: string[];
  reason: string;
  refundStripeProcessingFee?: boolean;
  feeBearer?: 'ORGANIZER' | 'PLATFORM' | 'SHARED';
  restoreInventory?: boolean;
  allowCheckedInOverride?: boolean;
  overrideReason?: string;
  idempotencyKey?: string;
  confirm: boolean;
}

export interface InitiateOrderRefundResult {
  mode: 'STRIPE_REFUND_QUEUED' | 'FREE_LOCAL_CANCELLED';
  replayed: boolean;
  orderRefundId: string | null;
  status: string;
  currency: string;
  refundAmountInCents: number;
  organizerDebitInCents: number;
  platformExpenseInCents: number;
  checkedInOverrideAudited: boolean;
  cancelledTicketIds?: string[];
  inventoryRestoredCount?: number;
}

export interface OrganizerOrdersPagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface OrganizerOrdersResponse {
  filter?: {
    status?: OrganizerOrderStatusFilter | null;
  };
  attendanceSummary?: OrganizerOrdersAttendanceSummary;
  orders: OrganizerOrderItem[];
  pagination: OrganizerOrdersPagination;
}

export interface OrganizerOrderAttendanceResponse {
  eventId: string | null;
  attendanceSummary: OrganizerOrdersAttendanceSummary;
}

export interface CheckoutSessionInput {
  eventId: string;
  items: Array<{
    ticketTierId: string;
    quantity: number;
  }>;
  customerEmail: string;
  customerName: string;
  customerPhone: string;
  marketingConsent?: boolean;
  idempotencyKey?: string;
  eventAccessToken?: string;
  offerToken?: string;
}

export type WaitlistEntryStatus =
  | 'WAITING'
  | 'OFFERED'
  | 'PURCHASED'
  | 'EXPIRED'
  | 'DECLINED'
  | 'CANCELLED';

export type WaitlistOfferStatus =
  | 'PENDING'
  | 'ACCEPTED'
  | 'EXPIRED'
  | 'DECLINED'
  | 'CANCELLED';

export interface WaitlistOfferInfo {
  token: string;
  ticketTierId: string;
  tierName: string;
  quantity: number;
  unitPriceInCents: number;
  ticketSubtotalInCents?: number;
  totalInCents: number;
  currency: string;
  status: WaitlistOfferStatus;
  expiresAt: string;
  event: {
    id: string;
    slug: string;
    title: string;
    startAt: string;
    venueName?: string | null;
  };
  customerName: string;
  customerEmail: string;
}

export interface JoinWaitlistInput {
  ticketTierId: string;
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  quantity: number;
}

export interface JoinWaitlistResult {
  entry: {
    id: string;
    ticketTierId: string;
    customerName: string;
    customerEmail: string;
    quantity: number;
    status: WaitlistEntryStatus;
    position: number | null;
  };
  position?: number | null;
  message: string;
}

export interface OrganizerWaitlistEntry {
  id: string;
  customerName: string;
  customerEmail: string;
  customerPhone?: string | null;
  quantity: number;
  status: WaitlistEntryStatus;
  createdAt: string;
  ticketTier: {
    id: string;
    name: string;
    priceInCents: number;
  };
  offers: Array<{
    id: string;
    status: WaitlistOfferStatus;
    expiresAt: string;
    createdAt: string;
  }>;
}

export interface OrganizerWaitlistResponse {
  entries: OrganizerWaitlistEntry[];
  tierSummaries: Array<{
    tierId: string;
    tierName: string;
    waitlistEnabled: boolean;
    totalCapacity: number;
    soldQuantity: number;
    reservedQuantity: number;
    waitingCount: number;
    offeredCount: number;
    purchasedCount: number;
    expiredCount: number;
    declinedCount: number;
  }>;
}

export type PaymentProvider = 'STRIPE' | 'MPESA' | 'FREE';

export interface CheckoutSessionResult {
  orderNumber: string;
  orderAccessToken: string;
  status?: OrderStatus;
  paymentProvider?: PaymentProvider;
  isFreeOrder?: boolean;
  clientSecret: string | null;
  publishableKey?: string;
  totalInCents: number;
  currency: string;
  expiresAt: string;
  breakdown?: import('../lib/fees').CheckoutFeeBreakdown;
}

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  error?: {
    message: string;
    statusCode: number;
    details?: Array<{ field: string; message: string }>;
  };
}

export interface EventListResponse {
  events: Event[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasMore: boolean;
  };
}

export type PreLaunchWaitlistEntryStatus = 'ACTIVE' | 'UNSUBSCRIBED' | 'CANCELLED';

export type PreLaunchBroadcastStatus =
  | 'NOT_STARTED'
  | 'ENQUEUEING'
  | 'ENQUEUED'
  | 'ENQUEUE_FAILED';

export type PreLaunchLaunchEmailDeliveryStatus =
  | 'NOT_QUEUED'
  | 'PENDING'
  | 'PROCESSING'
  | 'SENT'
  | 'FAILED_PERMANENT'
  | 'CANCELLED';

export interface JoinPreLaunchWaitlistInput {
  fullName: string;
  email: string;
}

export interface JoinPreLaunchWaitlistResult {
  registered: boolean;
  alreadyRegistered: boolean;
  entry: {
    id: string;
    status: PreLaunchWaitlistEntryStatus;
    createdAt: string;
  };
  message: string;
}

export interface InspectPreLaunchUnsubscribeResult {
  valid: boolean;
  status?: PreLaunchWaitlistEntryStatus;
  alreadyUnsubscribed?: boolean;
  eventTitle?: string;
  eventSlug?: string;
}

export interface ConfirmPreLaunchUnsubscribeResult {
  unsubscribed: boolean;
  alreadyUnsubscribed: boolean;
  status: PreLaunchWaitlistEntryStatus;
  eventTitle: string;
  eventSlug?: string;
  message: string;
}

export interface OrganizerPreLaunchWaitlistEntry {
  id: string;
  fullName: string;
  email: string;
  status: PreLaunchWaitlistEntryStatus;
  createdAt: string;
  unsubscribedAt?: string | null;
  cancelledAt?: string | null;
  launchEmailStatus: PreLaunchLaunchEmailDeliveryStatus;
  launchEmailSentAt?: string | null;
  launchEmailAttempts: number;
  launchEmailLastError?: string | null;
}

export interface OrganizerPreLaunchWaitlistResponse {
  event: {
    id: string;
    title: string;
    slug: string;
    status: EventStatus;
  };
  summary: {
    totalEntries: number;
    activeCount: number;
    unsubscribedCount: number;
    cancelledCount: number;
  };
  broadcast: {
    status: PreLaunchBroadcastStatus;
    initiatedAt?: string | null;
    initiatedByUserId?: string | null;
    enqueuedAt?: string | null;
    leaseExpiresAt?: string | null;
    isStaleEnqueueing?: boolean;
    recipientCount?: number | null;
    error?: string | null;
    canTrigger: boolean;
    canRecover?: boolean;
  };
  delivery: {
    totalQueuedRecords: number;
    queuedCount: number;
    sentCount: number;
    failedCount: number;
    cancelledCount: number;
  };
  pagination?: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
  entries: OrganizerPreLaunchWaitlistEntry[];
}

export interface TriggerPreLaunchBroadcastResponse {
  broadcast: {
    status: PreLaunchBroadcastStatus;
    initiatedAt: string;
    enqueuedAt: string;
    recipientCount: number;
    enqueuedCount: number;
    alreadyExistedCount?: number;
  };
  message: string;
}

export interface PublishTierOverrideInput {
  tierId: string;
  totalCapacity?: number;
  salesDisabled?: boolean;
}

export interface PublishEventOptions {
  publishSeries?: boolean;
  tierOverrides?: PublishTierOverrideInput[];
}

export interface OrganizerDashboardStats {
  totalEvents: number;
  publishedEvents: number;
  preLaunchEvents?: number;
  draftEvents: number;
  ticketsSold: number;
  grossRevenueInCents: number;
  grossRevenueFormatted: string;
  currency: string;
}

export interface OrganizerEventItem extends Event {
  isOwner?: boolean;
  accessRole?: 'OWNER' | 'ADMIN';
  permissions?: EventAdminPermissions | null;
  totalCapacity: number;
  ticketsSold: number;
  isSoldOut?: boolean;
  isManuallySoldOut?: boolean;
  manuallySoldOutAt?: string | null;
  revenueInCents: number;
  revenueFormatted: string;
  preLaunchBroadcastStatus?: PreLaunchBroadcastStatus;
  preLaunchBroadcastEnqueuedAt?: string | null;
  preLaunchBroadcastRecipientCount?: number | null;
  preLaunchBroadcastError?: string | null;
  preLaunchWaitlistActiveCount?: number;
  preLaunchWaitlistTotalCount?: number;
}

export type EventTeamRole = 'ADMIN' | 'HOST';
export type TeamMemberStatus = 'ACTIVE' | 'INACTIVE' | 'REVOKED';
export type TeamInvitationStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED';

export interface EventAdminPermissions {
  canEditDetails: boolean;
  canManageTickets: boolean;
  canViewOrders: boolean;
  canManageTeam: boolean;
  canManagePromotions: boolean;
  canViewAnalytics: boolean;
  canManageRefunds: boolean;
  canManagePayouts: boolean;
  canCancelEvent: boolean;
  canDeleteEvent: boolean;
}

export interface EventTeamMemberItem {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: EventTeamRole;
  status: TeamMemberStatus;
  permissions: EventAdminPermissions | null;
  hostLink?: {
    id: string;
    slug?: string;
    name: string;
  } | null;
  createdAt: string;
}

export interface EventTeamInvitationItem {
  id: string;
  email: string;
  role: EventTeamRole;
  status: TeamInvitationStatus;
  permissions: EventAdminPermissions | null;
  expiresAt: string;
  createdAt: string;
}

export interface EventTeamData {
  members: EventTeamMemberItem[];
  invitations: EventTeamInvitationItem[];
}

export interface TeamInvitationMetadata {
  id: string;
  eventId: string;
  eventTitle: string;
  eventSlug: string;
  organizerName: string;
  role: EventTeamRole;
  emailMasked: string;
  status: TeamInvitationStatus;
  expiresAt: string;
}

export interface AcceptTeamInvitationResult {
  memberId: string;
  eventId: string;
  role: EventTeamRole;
  status: TeamMemberStatus;
  hostLink?: {
    id: string;
    slug: string;
    name: string;
  };
}

export type PromotionLinkType = 'CAMPAIGN' | 'HOST';
export type PromotionLinkStatus = 'ACTIVE' | 'DISABLED' | 'ARCHIVED';

export interface PromotionLinkItem {
  id: string;
  eventId: string;
  type: PromotionLinkType;
  status: PromotionLinkStatus;
  name: string;
  primarySlug: string | null;
  shortUrl: string | null;
  historicalAliases: string[];
  host?: {
    memberId: string;
    name: string;
    email: string;
  } | null;
  createdAt: string;
}

export interface DailyTrafficItem {
  date: string;
  clicks: number;
  uniqueVisitors: number;
}

export interface ReferrerTrafficItem {
  referrer: string;
  clicks: number;
}

export interface UtmTrafficItem {
  source: string | null;
  clicks: number;
}

export interface LinkTrafficBreakdownItem {
  linkId: string;
  name: string;
  type: PromotionLinkType;
  primarySlug: string | null;
  totalClicks: number;
  uniqueVisitors: number;
}

export interface EventPromotionalAnalytics {
  traffic: {
    totalClicks: number;
    uniqueVisitors: number;
    dailyVisits: DailyTrafficItem[];
    topReferrers: ReferrerTrafficItem[];
    utmBreakdown: UtmTrafficItem[];
    linksBreakdown?: LinkTrafficBreakdownItem[];
  };
}

export interface CustomizeSlugResult {
  success: boolean;
  primarySlug: string;
  previousSlug?: string;
  shortUrl: string;
  unchanged?: boolean;
}

export interface HostAssignedEvent {
  id: string;
  slug: string;
  title: string;
  status: string;
  startAt: string;
  endAt: string;
  venueName: string | null;
  city: string;
  coverImageUrl: string | null;
}

export interface HostLinkSummary {
  id: string;
  name: string;
  status: PromotionLinkStatus;
  slug: string;
  shortUrl: string;
}

export interface HostAssignedEventItem {
  membershipId: string;
  event: HostAssignedEvent;
  hostLink: HostLinkSummary | null;
}

export interface HostPromotionalAnalytics {
  link: {
    id: string;
    name: string;
    primarySlug: string | null;
    shortUrl: string | null;
    status: PromotionLinkStatus;
  };
  traffic: {
    totalClicks: number;
    uniqueVisitors: number;
    dailyVisits: DailyTrafficItem[];
    topReferrers: ReferrerTrafficItem[];
    utmBreakdown?: UtmTrafficItem[];
  };
}

export type {
  TierFeeBreakdown,
  CombinedEarningsBreakdown,
  CheckoutFeeBreakdown,
} from '../lib/fees';


