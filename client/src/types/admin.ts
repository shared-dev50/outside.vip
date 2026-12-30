import type { EventCategory, EventStatus, OrderStatus, Role, TicketStatus } from './index';

export interface AdminPaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface AdminOverviewCurrencySummary {
  currency: string;
  grossBuyerVolumeInCents: number;
  outsideVipGrossFeeRevenueInCents: number;
  refundFeeReversalsInCents: number;
  outsideVipNetFeeRevenueInCents: number;
  refundTotalsInCents: number;
  confirmedRefundCount: number;
  pendingRefundTotalsInCents: number;
  latePaymentRefundTotalsInCents: number;
}

export interface AdminOverviewData {
  generatedAt: string;
  users: {
    total: number;
    organizers: number;
    organizerProfiles: number;
    active: number;
    suspended: number;
    disabled: number;
    verified: number;
    byRole: {
      attendee: number;
      organizer: number;
      admin: number;
    };
  };
  events: {
    total: number;
    byStatus: {
      draft: number;
      published: number;
      archived: number;
      cancelled: number;
    };
    upcomingPublished: number;
    pastPublished: number;
  };
  orders: {
    paidCompleted: number;
    paidRefunded: number;
    freeCompleted: number;
    byStatus: {
      pending: number;
      completed: number;
      cancelled: number;
      expired: number;
      refunded: number;
    };
  };
  tickets: {
    issued: number;
    checkedIn: number;
    byStatus: {
      issued: number;
      checkedIn: number;
      cancelled: number;
      refundPending: number;
      refunded: number;
    };
  };
  financialsByCurrency: AdminOverviewCurrencySummary[];
  alerts: {
    failedEmails: number;
    stuckSettlements: number;
    stuckSettlementsBreakdown: {
      failedPermanent: number;
      overduePending: number;
    };
    manualReviewRefunds: number;
    reconciliationRequiredTransfers: number;
    failedTransfers: number;
    failedPayouts: number;
  };
}

export interface AdminStatusAmountBucket {
  count: number;
  amountInCents: number;
}

export interface AdminTransferStatusBucket extends AdminStatusAmountBucket {
  reversedAmountInCents: number;
}

export interface AdminCurrencyFinanceReport {
  currency: string;
  orders: {
    paidOrderCount: number;
    completedPaidOrderCount: number;
    fullyRefundedOrderCount: number;
    freeOrderCount: number;
  };
  grossBuyerVolumeInCents: number;
  organizerTicketSalesInCents: number;
  ledgerOrganizerTicketSalesInCents: number;
  platformRevenue: {
    platformFeeInCents: number;
    serviceFeeInCents: number;
    grossOutsideVipFeeRevenueInCents: number;
    platformRevenueAdjustmentsInCents: number;
    refundFeeReversalsInCents: number;
    outsideVipNetFeeRevenueInCents: number;
    stripeProcessingFeesCollectedInCents: number;
    totalPlatformRevenueEntriesInCents: number;
  };
  platformExpenses: {
    actualStripeProcessingExpensesInCents: number;
    totalPlatformExpensesInCents: number;
  };
  stripeProcessingFeeNetVarianceInCents: number;
  netPlatformMarginInCents: number;
  refunds: {
    confirmed: {
      count: number;
      amountInCents: number;
      platformFeeReversedInCents: number;
      serviceFeeReversedInCents: number;
      organizerDebitInCents: number;
      platformExpenseInCents: number;
    };
    pending: AdminStatusAmountBucket;
    manualReview: AdminStatusAmountBucket;
    latePayment: AdminStatusAmountBucket;
  };
  organizerBalances: {
    isSnapshot: true;
    organizerCount: number;
    pendingBalanceInCents: number;
    availableBalanceInCents: number;
    transferredBalanceInCents: number;
    recoverableLiabilityInCents: number;
  };
  transfers: {
    totalCount: number;
    reconciliationRequiredCount: number;
    byStatus: {
      pending: AdminTransferStatusBucket;
      succeeded: AdminTransferStatusBucket;
      failed: AdminTransferStatusBucket;
      reversed: AdminTransferStatusBucket;
    };
  };
  connectedPayouts: {
    totalCount: number;
    byStatus: {
      pending: AdminStatusAmountBucket;
      paid: AdminStatusAmountBucket;
      failed: AdminStatusAmountBucket;
      cancelled: AdminStatusAmountBucket;
    };
  };
  unrecordedActualStripeFeeOrders: {
    count: number;
    grossBuyerVolumeInCents: number;
  };
}

export interface AdminFinanceReportData {
  generatedAt: string;
  filter: {
    isFiltered: boolean;
    startDate: string | null;
    endDate: string | null;
    dateFilterBasis: {
      orders: 'createdAt';
      ledgerEntries: 'createdAt';
      refunds: 'createdAt';
      transfers: 'createdAt';
      connectedPayouts: 'createdAt';
      organizerBalances: 'current_snapshot';
    };
  };
  currencies: AdminCurrencyFinanceReport[];
}

export type AdminStripePlatformPayoutCategory =
  | 'external_withdrawal'
  | 'internal_stripe_transfer'
  | 'other';

export interface AdminStripePlatformPayoutItem {
  id: string;
  amountInCents: number;
  currency: 'USD';
  status: string;
  payoutType?: string | null;
  category?: AdminStripePlatformPayoutCategory;
  description?: string | null;
  createdAt: string;
  arrivalDate: string | null;
  method: string | null;
  failureCode: string | null;
  failureMessage: string | null;
}

export interface AdminStripePlatformBalanceData {
  currency: 'USD';
  lastUpdatedAt: string;
  cached: boolean;
  cacheTtlSeconds: number;
  stripeStatus: {
    available: boolean;
    errorCode: string | null;
    errorMessage: string | null;
  };
  stripeBalance: {
    availableInCents: number;
    pendingInCents: number;
  } | null;
  bankPayouts: {
    totalPaidOutInCents: number;
    paidOutCount: number;
    internalTransfersInCents: number;
    internalTransferCount: number;
    pendingInCents: number;
    pendingCount: number;
    failedInCents: number;
    failedCount: number;
    canceledInCents: number;
    canceledCount: number;
    scannedPayoutCount: number;
    isPartialHistory: boolean;
    recentPayouts: AdminStripePlatformPayoutItem[];
  } | null;
  organizerFunds: {
    isSnapshot: true;
    organizerCount: number;
    pendingTransferInCents: number;
    availableForTransferInCents: number;
    inFlightTransfersInCents: number;
    inFlightTransferCount: number;
    reconciliationRequiredTransferCount: number;
    totalOwedInPlatformInCents: number;
    alreadyTransferredInCents: number;
    transferredNetByTransfersInCents: number;
    transferLedgerVarianceInCents: number;
    succeededTransferCount: number;
    reversedTransferCount: number;
    failedTransferCount: number;
    failedTransferAmountInCents: number;
    recoverableLiabilityInCents: number;
  };
  outsideVip: {
    isAllTimeUsdLedger: true;
    platformFeeInCents: number;
    serviceFeeInCents: number;
    grossOutsideVipFeeRevenueInCents: number;
    refundFeeReversalsInCents: number;
    outsideVipNetFeeRevenueInCents: number;
  };
}

export type OperatingExpenseCategory =
  | 'HOSTING'
  | 'EMAIL'
  | 'DOMAIN'
  | 'SOFTWARE'
  | 'MARKETING'
  | 'PROFESSIONAL_SERVICES'
  | 'OTHER';

export type OperatingExpenseFrequency =
  | 'ONE_TIME'
  | 'MONTHLY'
  | 'QUARTERLY'
  | 'ANNUALLY';

export type OperatingExpenseStatus = 'ACTIVE' | 'CANCELLED';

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

export interface CreateOperatingExpensePayload {
  name: string;
  category: OperatingExpenseCategory;
  amountInCents: number;
  currency?: 'USD';
  frequency: OperatingExpenseFrequency;
  paymentDate: string;
  status?: OperatingExpenseStatus;
  description?: string | null;
}

export interface UpdateOperatingExpensePayload {
  name?: string;
  category?: OperatingExpenseCategory;
  amountInCents?: number;
  currency?: 'USD';
  frequency?: OperatingExpenseFrequency;
  paymentDate?: string;
  status?: OperatingExpenseStatus;
  description?: string | null;
}

export type AdminAccountStatus = 'ACTIVE' | 'SUSPENDED' | 'DISABLED';

export type AdminOrganizerVerificationFilter =
  | 'EMAIL_VERIFIED'
  | 'EMAIL_UNVERIFIED'
  | 'STRIPE_CONNECTED'
  | 'STRIPE_NOT_CONNECTED'
  | 'STRIPE_VERIFIED'
  | 'STRIPE_INCOMPLETE';

export interface AdminOrganizerSalesCurrencySummary {
  currency: string;
  paidOrderCount: number;
  grossBuyerVolumeInCents: number;
  organizerNetTicketSalesInCents: number;
}

export interface AdminOrganizerListItem {
  id: string;
  name: string;
  email: string;
  displayName: string;
  role: Role;
  accountStatus: AdminAccountStatus;
  emailVerified: boolean;
  emailVerifiedAt: string | null;
  createdAt: string;
  profile: {
    id: string;
    displayName: string;
    slug: string;
    logoUrl: string | null;
    websiteUrl: string | null;
    createdAt: string;
  } | null;
  stripeConnect: {
    isConnected: boolean;
    detailsSubmitted: boolean;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    country: string | null;
    defaultCurrency: string | null;
    disabledReason: string | null;
    syncedAt: string | null;
  };
  counts: {
    totalEvents: number;
    publishedEvents: number;
    draftEvents: number;
    paidOrders: number;
    freeOrders: number;
  };
  salesByCurrency: AdminOrganizerSalesCurrencySummary[];
}

export interface AdminOrganizersListData {
  organizers: AdminOrganizerListItem[];
  pagination: AdminPaginationMeta;
}

export interface AdminOrganizerDetailData {
  generatedAt: string;
  filter: {
    isFiltered: boolean;
    startDate: string | null;
    endDate: string | null;
  };
  account: {
    id: string;
    name: string;
    email: string;
    displayName: string;
    role: Role;
    accountStatus: AdminAccountStatus;
    emailVerified: boolean;
    emailVerifiedAt: string | null;
    createdAt: string;
    updatedAt: string;
    profile: {
      id: string;
      displayName: string;
      slug: string;
      bio: string | null;
      websiteUrl: string | null;
      instagramHandle: string | null;
      twitterHandle: string | null;
      logoUrl: string | null;
      createdAt: string;
      updatedAt: string;
    } | null;
    verification: {
      emailVerified: boolean;
      stripeConnected: boolean;
      stripeDetailsSubmitted: boolean;
      stripeChargesEnabled: boolean;
      stripePayoutsEnabled: boolean;
      stripeCountry: string | null;
      stripeDefaultCurrency: string | null;
      stripeDisabledReason: string | null;
      stripeSyncedAt: string | null;
      hasPayoutDetails: boolean;
      payoutDetailsCountry: string | null;
      payoutDetailsCurrency: string | null;
    };
  };
  events: {
    total: number;
    byStatus: {
      draft: number;
      published: number;
      archived: number;
      cancelled: number;
    };
    upcomingPublished: number;
    pastPublished: number;
    recentEvents: Array<{
      id: string;
      slug: string;
      title: string;
      status: EventStatus;
      startAt: string;
      endAt: string;
      city: string;
      country: string;
      currencies: string[];
      totalCapacity: number;
      soldQuantity: number;
      reservedQuantity: number;
    }>;
  };
  financialsByCurrency: AdminCurrencyFinanceReport[];
  orders: {
    total: number;
    paidCompleted: number;
    paidRefunded: number;
    freeCompleted: number;
    byStatus: {
      pending: number;
      completed: number;
      cancelled: number;
      expired: number;
      refunded: number;
    };
  };
}

export interface AdminEventSalesCurrencySummary {
  currency: string;
  paidOrderCount: number;
  refundedOrderCount: number;
  grossBuyerVolumeInCents: number;
  organizerNetTicketSalesInCents: number;
}

export interface AdminEventItem {
  id: string;
  slug: string;
  title: string;
  status: EventStatus;
  category: EventCategory;
  venueName: string;
  city: string;
  country: string;
  startAt: string;
  endAt: string;
  createdAt: string;
  updatedAt: string;
  isManuallySoldOut: boolean;
  isPasswordProtected: boolean;
  organizer?: {
    id: string;
    name: string;
    displayName: string;
    slug: string | null;
  };
  currencies: string[];
  primaryCurrency: string;
  ticketSummary: {
    tiersCount: number;
    totalCapacity: number;
    soldQuantity: number;
    reservedQuantity: number;
  };
  orderSummary: {
    paidOrders: number;
    freeOrders: number;
  };
  salesByCurrency: AdminEventSalesCurrencySummary[];
}

export interface AdminEventsListData {
  filter: {
    dateBasis: 'startAt' | 'createdAt';
    startDate: string | null;
    endDate: string | null;
  };
  events: AdminEventItem[];
  pagination: AdminPaginationMeta;
}

export interface AdminOrganizerEventsData extends AdminEventsListData {
  organizerId: string;
}

export interface AdminOrderItem {
  id: string;
  orderNumber: string;
  createdAt: string;
  updatedAt: string;
  event: {
    id: string;
    title: string;
    slug: string;
    startAt: string;
  };
  organizer: {
    id: string;
    name: string;
    displayName: string;
    slug: string | null;
  };
  ticketQuantity: number;
  ticketsSummary: {
    total: number;
    issued: number;
    checkedIn: number;
    cancelled: number;
    refundPending: number;
    refunded: number;
  };
  tickets: Array<{
    id: string;
    tierName: string;
    status: TicketStatus;
    checkedInAt: string | null;
  }>;
  currency: string;
  totalInCents: number;
  organizerNetInCents: number;
  orderStatus: OrderStatus;
  paymentProvider: 'STRIPE' | 'MPESA' | 'FREE';
  paymentStatus: string;
  refundStatus: 'NONE' | 'PENDING' | 'PARTIAL' | 'FULL' | 'MANUAL_REVIEW_REQUIRED';
  refundedAmountInCents: number;
  pendingRefundAmountInCents: number;
  stripeSettlementStatus: 'PENDING' | 'SETTLED' | 'FAILED_PERMANENT' | null;
}

export type AdminOrderStatusFilter =
  | 'ALL'
  | 'PAID'
  | 'FREE'
  | OrderStatus;

export interface AdminOrdersListData {
  filter: {
    status?: AdminOrderStatusFilter | null;
    startDate: string | null;
    endDate: string | null;
  };
  orders: AdminOrderItem[];
  pagination: AdminPaginationMeta;
}

export interface AdminOrganizerOrdersData extends AdminOrdersListData {
  organizerId: string;
}

export interface AdminUserItem {
  id: string;
  name: string;
  email: string;
  role: Role;
  accountStatus: AdminAccountStatus;
  emailVerified: boolean;
  emailVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  hasOrganizerProfile: boolean;
  organizerProfile: {
    id: string;
    displayName: string;
    slug: string;
  } | null;
  stripeConnected: boolean;
  counts: {
    eventsOwned: number;
    ordersPlaced: number;
    activeEventTeamMemberships: number;
    activeEventStaffAssignments: number;
  };
}

export interface AdminUsersListData {
  users: AdminUserItem[];
  pagination: AdminPaginationMeta;
}

export type AdminActivityCategory =
  | 'AUDIT'
  | 'EMAIL'
  | 'PAYMENT'
  | 'SETTLEMENT'
  | 'REFUND'
  | 'TRANSFER'
  | 'PAYOUT';

export type AdminActivityStatusFilter =
  | 'ISSUES'
  | 'ALL'
  | 'FAILED'
  | 'PENDING'
  | 'MANUAL_REVIEW'
  | 'RECONCILIATION_REQUIRED'
  | 'SUCCEEDED';

export interface AdminActivityItem {
  id: string;
  category: AdminActivityCategory;
  timestamp: string;
  severity: 'INFO' | 'WARNING' | 'ERROR';
  status: string;
  title: string;
  details: Record<string, unknown>;
}

export interface AdminActivityData {
  generatedAt: string;
  filter: {
    types: AdminActivityCategory[];
    status: AdminActivityStatusFilter;
    startDate: string | null;
    endDate: string | null;
  };
  countsByCategory: {
    audit: number;
    email: number;
    payment: number;
    settlement: number;
    refund: number;
    transfer: number;
    payout: number;
  };
  limitations: {
    historicalFailedWebhooksPersisted: boolean;
    note: string;
  };
  items: AdminActivityItem[];
  pagination: AdminPaginationMeta;
}
