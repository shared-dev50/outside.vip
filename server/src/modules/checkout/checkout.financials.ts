import { env } from '../../config/env.js';

export interface FinancialBreakdown {
  totalInCents: number;
  platformFeeInCents: number;
  organizerNetInCents: number;
  commissionPercent: number;
  commissionInCents?: number;
  organizerPayoutInCents?: number;
}

// Calculates platform commission and organizer payout breakdown in integer cents.
// Enforces invariant: platformFeeInCents + organizerNetInCents === totalInCents.
export function calculateFinancialBreakdown(
  totalInCents: number,
  commissionPercent: number = env.PLATFORM_COMMISSION_PERCENT
): FinancialBreakdown {
  if (totalInCents < 0) {
    throw new Error('Total amount cannot be negative');
  }

  if (commissionPercent < 0 || commissionPercent > 100) {
    throw new Error('Commission percentage must be between 0 and 100');
  }

  const platformFeeInCents = Math.round(totalInCents * (commissionPercent / 100));
  const organizerNetInCents = totalInCents - platformFeeInCents;

  if (platformFeeInCents + organizerNetInCents !== totalInCents) {
    throw new Error(
      `Financial discrepancy detected: ${platformFeeInCents} + ${organizerNetInCents} !== ${totalInCents}`
    );
  }

  return {
    totalInCents,
    platformFeeInCents,
    organizerNetInCents,
    commissionPercent,
    commissionInCents: platformFeeInCents,
    organizerPayoutInCents: organizerNetInCents,
  };
}

export const PLATFORM_FEE_PERCENT = 10;
export const SERVICE_FEE_CENTS = 50;
export const STRIPE_PERCENT = 0.029;
export const STRIPE_FIXED_CENTS = 30;
export const MIN_POSITIVE_GROSS_PRICE_CENTS = 1;
export const STRIPE_MIN_USD_CHARGE_CENTS = 50;

export interface TierFeeBreakdown {
  ticketPriceInCents: number;
  grossPriceInCents: number;
  displayPriceInCents: number;
  customerServiceFeeInCents: number;
  platformFeeInCents: number;
  serviceFeeInCents: number;
  subtotalInCents: number;
  processingFeeInCents: number;
  buyerTotalInCents: number;
  organizerEarningsInCents: number;
  platformRevenueInCents: number;
  capacity: number;
  projectedEarningsInCents: number;
  projectedBuyerTotalInCents: number;
  projectedPlatformRevenueInCents: number;
}

export interface CombinedEarningsBreakdown {
  tiers: TierFeeBreakdown[];
  totalCapacity: number;
  totalProjectedEarningsInCents: number;
  totalProjectedBuyerSpendInCents: number;
  totalProjectedPlatformRevenueInCents: number;
  totalProjectedProcessingFeesInCents: number;
}

/**
 * Calculates the all-in display price in integer cents for an organizer gross ticket price.
 * Formula: Display price = Math.round((Gross * 1.10 + 50 + 30) / (1 - 0.029))
 */
export function calculateDisplayPriceFromGross(grossInCents: number): number {
  const safeGross = Math.max(0, Math.round(grossInCents));
  if (safeGross === 0) return 0;
  const platformFee = Math.round(safeGross * (PLATFORM_FEE_PERCENT / 100));
  const subtotal = safeGross + platformFee + SERVICE_FEE_CENTS;
  return Math.round((subtotal + STRIPE_FIXED_CENTS) / (1 - STRIPE_PERCENT));
}

/**
 * Calculates the organizer gross ticket price in integer cents from a customer display price.
 * Inverts: Display = (Gross * 1.10 + 50 + 30) / (1 - 0.029)
 * Gross = Math.round((Display * (1 - 0.029) - 50 - 30) / 1.10)
 */
export function calculateGrossPriceFromDisplay(displayInCents: number): number {
  const safeDisplay = Math.max(0, Math.round(displayInCents));
  if (safeDisplay === 0) return 0;
  const netBeforeFees = safeDisplay * (1 - STRIPE_PERCENT) - SERVICE_FEE_CENTS - STRIPE_FIXED_CENTS;
  if (netBeforeFees <= 0) return 0;
  let gross = Math.round(netBeforeFees / (1 + PLATFORM_FEE_PERCENT / 100));

  // Fine-tune to nearest cent if integer rounding causes 1-cent drift
  const candidateDisplay = calculateDisplayPriceFromGross(gross);
  if (candidateDisplay !== safeDisplay) {
    const dMinus = calculateDisplayPriceFromGross(Math.max(0, gross - 1));
    const dPlus = calculateDisplayPriceFromGross(gross + 1);
    const diffCurrent = Math.abs(candidateDisplay - safeDisplay);
    const diffMinus = Math.abs(dMinus - safeDisplay);
    const diffPlus = Math.abs(dPlus - safeDisplay);
    if (diffMinus < diffCurrent && diffMinus <= diffPlus) {
      gross = Math.max(0, gross - 1);
    } else if (diffPlus < diffCurrent) {
      gross = gross + 1;
    }
  }

  return Math.max(0, gross);
}

// Calculates fee breakdown and organizer earnings for a single ticket tier.
// Guarantee: buyerTotalInCents === organizerEarningsInCents + platformRevenueInCents + processingFeeInCents.
export function calculateTierEarnings(
  ticketPriceInCents: number,
  capacity: number = 1
): TierFeeBreakdown {
  const safePrice = Math.max(0, Math.round(ticketPriceInCents));
  const safeCapacity = Math.max(0, Math.round(capacity));

  if (safePrice === 0) {
    return {
      ticketPriceInCents: 0,
      grossPriceInCents: 0,
      displayPriceInCents: 0,
      customerServiceFeeInCents: 0,
      platformFeeInCents: 0,
      serviceFeeInCents: 0,
      subtotalInCents: 0,
      processingFeeInCents: 0,
      buyerTotalInCents: 0,
      organizerEarningsInCents: 0,
      platformRevenueInCents: 0,
      capacity: safeCapacity,
      projectedEarningsInCents: 0,
      projectedBuyerTotalInCents: 0,
      projectedPlatformRevenueInCents: 0,
    };
  }

  const platformFeeInCents = Math.round(safePrice * (PLATFORM_FEE_PERCENT / 100));
  const serviceFeeInCents = SERVICE_FEE_CENTS;
  const subtotalInCents = safePrice + platformFeeInCents + serviceFeeInCents;

  // Gross-up buyer total to cover Stripe's 2.9% + $0.30 fee
  // BuyerTotal = (Subtotal + 30) / (1 - 0.029)
  const buyerTotalInCents = Math.round(
    (subtotalInCents + STRIPE_FIXED_CENTS) / (1 - STRIPE_PERCENT)
  );

  const processingFeeInCents = buyerTotalInCents - subtotalInCents;

  // Buyer pays all platform and processing fees; organizer retains 100% of face value
  const organizerEarningsInCents = safePrice;
  const platformRevenueInCents = platformFeeInCents + serviceFeeInCents;
  const customerServiceFeeInCents = platformFeeInCents + serviceFeeInCents + processingFeeInCents;

  if (buyerTotalInCents !== organizerEarningsInCents + platformRevenueInCents + processingFeeInCents) {
    throw new Error('Reconciliation invariant failed in calculateTierEarnings');
  }

  return {
    ticketPriceInCents: safePrice,
    grossPriceInCents: safePrice,
    displayPriceInCents: buyerTotalInCents,
    customerServiceFeeInCents,
    platformFeeInCents,
    serviceFeeInCents,
    subtotalInCents,
    processingFeeInCents,
    buyerTotalInCents,
    organizerEarningsInCents,
    platformRevenueInCents,
    capacity: safeCapacity,
    projectedEarningsInCents: organizerEarningsInCents * safeCapacity,
    projectedBuyerTotalInCents: buyerTotalInCents * safeCapacity,
    projectedPlatformRevenueInCents: platformRevenueInCents * safeCapacity,
  };
}

/**
 * Calculates combined projected earnings and platform revenue across all configured tiers.
 */
export function calculateCombinedEarnings(
  tiers: Array<{ priceInCents: number; capacity: number }>
): CombinedEarningsBreakdown {
  const breakdowns = tiers.map((t) => calculateTierEarnings(t.priceInCents, t.capacity));

  const totalCapacity = breakdowns.reduce((sum, b) => sum + b.capacity, 0);
  const totalProjectedEarningsInCents = breakdowns.reduce((sum, b) => sum + b.projectedEarningsInCents, 0);
  const totalProjectedBuyerSpendInCents = breakdowns.reduce((sum, b) => sum + b.projectedBuyerTotalInCents, 0);
  const totalProjectedPlatformRevenueInCents = breakdowns.reduce((sum, b) => sum + b.projectedPlatformRevenueInCents, 0);
  const totalProjectedProcessingFeesInCents = breakdowns.reduce(
    (sum, b) => sum + b.processingFeeInCents * b.capacity,
    0
  );

  return {
    tiers: breakdowns,
    totalCapacity,
    totalProjectedEarningsInCents,
    totalProjectedBuyerSpendInCents,
    totalProjectedPlatformRevenueInCents,
    totalProjectedProcessingFeesInCents,
  };
}

export interface CheckoutFeeBreakdown {
  ticketSubtotalInCents: number;
  totalTicketQuantity: number;
  platformFeeInCents: number;
  serviceFeeInCents: number;
  preProcessingTotalInCents: number;
  processingFeeInCents: number;
  customerServiceFeeInCents: number;
  buyerTotalInCents: number;
  organizerEarningsInCents: number;
  platformRevenueInCents: number;
}

// Invariant: buyerTotalInCents === ticketSubtotalInCents + platformFeeInCents + serviceFeeInCents + processingFeeInCents
export function calculateCheckoutFeeBreakdown(
  itemsOrSubtotal:
    | Array<{ priceInCents?: number; unitPriceInCents?: number; quantity: number }>
    | number,
  quantity?: number
): CheckoutFeeBreakdown {
  let ticketSubtotalInCents = 0;
  let totalTicketQuantity = 0;

  if (Array.isArray(itemsOrSubtotal)) {
    for (const item of itemsOrSubtotal) {
      const unitPrice =
        typeof item.priceInCents === 'number'
          ? item.priceInCents
          : typeof item.unitPriceInCents === 'number'
          ? item.unitPriceInCents
          : 0;
      const p = Math.max(0, Math.round(unitPrice));
      const q = Math.max(0, Math.round(item.quantity || 0));
      ticketSubtotalInCents += p * q;
      totalTicketQuantity += q;
    }
  } else {
    ticketSubtotalInCents = Math.max(0, Math.round(itemsOrSubtotal || 0));
    totalTicketQuantity = Math.max(0, Math.round(quantity || 0));
  }

  if (ticketSubtotalInCents === 0 || totalTicketQuantity === 0) {
    return {
      ticketSubtotalInCents,
      totalTicketQuantity,
      platformFeeInCents: 0,
      serviceFeeInCents: 0,
      preProcessingTotalInCents: 0,
      processingFeeInCents: 0,
      customerServiceFeeInCents: 0,
      buyerTotalInCents: 0,
      organizerEarningsInCents: 0,
      platformRevenueInCents: 0,
    };
  }

  const platformFeeInCents = Math.round(ticketSubtotalInCents * (PLATFORM_FEE_PERCENT / 100));
  const serviceFeeInCents = totalTicketQuantity * SERVICE_FEE_CENTS;
  const preProcessingTotalInCents = ticketSubtotalInCents + platformFeeInCents + serviceFeeInCents;

  // buyerTotal = (preProcessingTotal + 0.30) / (1 - 0.029)
  const buyerTotalInCents = Math.round(
    (preProcessingTotalInCents + STRIPE_FIXED_CENTS) / (1 - STRIPE_PERCENT)
  );

  const processingFeeInCents = buyerTotalInCents - preProcessingTotalInCents;
  const organizerEarningsInCents = ticketSubtotalInCents;
  const platformRevenueInCents = platformFeeInCents + serviceFeeInCents;
  const customerServiceFeeInCents = platformFeeInCents + serviceFeeInCents + processingFeeInCents;

  // Enforce fund balance invariant
  if (
    buyerTotalInCents !==
    organizerEarningsInCents + platformRevenueInCents + processingFeeInCents
  ) {
    throw new Error(
      `Financial discrepancy in checkout fee calculation: ${buyerTotalInCents} !== ${organizerEarningsInCents} + ${platformRevenueInCents} + ${processingFeeInCents}`
    );
  }

  return {
    ticketSubtotalInCents,
    totalTicketQuantity,
    platformFeeInCents,
    serviceFeeInCents,
    preProcessingTotalInCents,
    processingFeeInCents,
    customerServiceFeeInCents,
    buyerTotalInCents,
    organizerEarningsInCents,
    platformRevenueInCents,
  };
}

/**
 * Minimum all-in buyer display price in cents for a paid ticket tier,
 * derived strictly from the canonical gross-to-display formula (83 cents = $0.83 for 1-cent gross).
 */
export const MIN_PAID_DISPLAY_PRICE_CENTS = calculateDisplayPriceFromGross(
  MIN_POSITIVE_GROSS_PRICE_CENTS
);

export interface TicketTierPricingInput {
  priceInCents?: number | null;
  displayPriceInCents?: number | null;
}

export interface TicketTierPricingValidationResult {
  valid: boolean;
  resolvedPriceInCents?: number;
  field?: 'priceInCents' | 'displayPriceInCents';
  message?: string;
}

/**
 * Validates ticket-tier gross and display pricing inputs under the canonical formula
 * and prevents silent conversion of positive sub-minimum display prices into free tiers.
 */
export function validateAndResolveTicketTierPricing(
  input: TicketTierPricingInput
): TicketTierPricingValidationResult {
  const hasGross = input.priceInCents !== undefined && input.priceInCents !== null;
  const hasDisplay = input.displayPriceInCents !== undefined && input.displayPriceInCents !== null;

  if (hasDisplay) {
    const display = input.displayPriceInCents!;
    if (display > 0 && display < MIN_PAID_DISPLAY_PRICE_CENTS) {
      return {
        valid: false,
        field: 'displayPriceInCents',
        message: `Paid tickets require an all-in display price of at least $${(
          MIN_PAID_DISPLAY_PRICE_CENTS / 100
        ).toFixed(2)} (${MIN_PAID_DISPLAY_PRICE_CENTS} cents), or enter 0 for a free ticket.`,
      };
    }
  }

  if (hasGross && hasDisplay) {
    const gross = input.priceInCents!;
    const display = input.displayPriceInCents!;
    const expectedDisplay = calculateDisplayPriceFromGross(gross);
    if (display !== expectedDisplay) {
      return {
        valid: false,
        field: 'displayPriceInCents',
        message: `Ticket tier pricing mismatch: priceInCents (${gross}) corresponds to displayPriceInCents (${expectedDisplay}), received ${display}.`,
      };
    }
    return { valid: true, resolvedPriceInCents: gross };
  }

  if (hasGross) {
    return { valid: true, resolvedPriceInCents: input.priceInCents! };
  }

  if (hasDisplay) {
    return {
      valid: true,
      resolvedPriceInCents: calculateGrossPriceFromDisplay(input.displayPriceInCents!),
    };
  }

  return { valid: true, resolvedPriceInCents: 0 };
}

export type ResolvedOrderFeeSourceKind =
  | 'free'
  | 'order_columns'
  | 'payment_metadata'
  | 'total_reconstructed'
  | 'canonical_current'
  | 'canonical_fallback';

export interface PersistedOrderFeeSource {
  totalInCents: number;
  platformFeeInCents?: number | null;
  organizerNetInCents?: number | null;
  checkoutPlatformFeeInCents?: number | null;
  checkoutServiceFeeInCents?: number | null;
  checkoutProcessingFeeInCents?: number | null;
  checkoutServiceFeePerTicketInCents?: number | null;
  items: Array<{ priceInCents?: number; unitPriceInCents?: number; quantity: number }>;
}

export interface ResolvedOrderFeeBreakdown extends CheckoutFeeBreakdown {
  serviceFeePerTicketInCents: number;
  source: ResolvedOrderFeeSourceKind;
}

function parseNonNegativeCents(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function buildResolvedBreakdown(
  params: {
    ticketSubtotalInCents: number;
    totalTicketQuantity: number;
    platformFeeInCents: number;
    serviceFeeInCents: number;
    processingFeeInCents: number;
    serviceFeePerTicketInCents: number;
    buyerTotalInCents: number;
  },
  source: ResolvedOrderFeeSourceKind
): ResolvedOrderFeeBreakdown {
  const preProcessingTotalInCents =
    params.ticketSubtotalInCents + params.platformFeeInCents + params.serviceFeeInCents;
  const platformRevenueInCents = params.platformFeeInCents + params.serviceFeeInCents;
  const customerServiceFeeInCents =
    params.platformFeeInCents + params.serviceFeeInCents + params.processingFeeInCents;

  return {
    ticketSubtotalInCents: params.ticketSubtotalInCents,
    totalTicketQuantity: params.totalTicketQuantity,
    platformFeeInCents: params.platformFeeInCents,
    serviceFeeInCents: params.serviceFeeInCents,
    preProcessingTotalInCents,
    processingFeeInCents: params.processingFeeInCents,
    customerServiceFeeInCents,
    buyerTotalInCents: params.buyerTotalInCents,
    organizerEarningsInCents: params.ticketSubtotalInCents,
    platformRevenueInCents,
    serviceFeePerTicketInCents: params.serviceFeePerTicketInCents,
    source,
  };
}

function tryResolveFromMetadataObject(
  meta: unknown,
  ticketSubtotalInCents: number,
  totalTicketQuantity: number,
  orderTotalInCents: number
): ResolvedOrderFeeBreakdown | null {
  if (!meta || typeof meta !== 'object') {
    return null;
  }
  const record = meta as Record<string, unknown>;
  const metaSubtotal = parseNonNegativeCents(record.ticketSubtotalInCents);
  const metaPlatform = parseNonNegativeCents(record.platformFeeInCents);
  const metaService = parseNonNegativeCents(record.serviceFeeInCents);
  const metaProcessing = parseNonNegativeCents(record.processingFeeInCents);

  if (
    metaSubtotal === null ||
    metaPlatform === null ||
    metaService === null ||
    metaProcessing === null
  ) {
    return null;
  }

  if (metaSubtotal !== ticketSubtotalInCents) {
    return null;
  }

  if (metaSubtotal + metaPlatform + metaService + metaProcessing !== orderTotalInCents) {
    return null;
  }

  const perTicket =
    totalTicketQuantity > 0 ? Math.round(metaService / totalTicketQuantity) : 0;

  return buildResolvedBreakdown(
    {
      ticketSubtotalInCents,
      totalTicketQuantity,
      platformFeeInCents: metaPlatform,
      serviceFeeInCents: metaService,
      processingFeeInCents: metaProcessing,
      serviceFeePerTicketInCents: perTicket,
      buyerTotalInCents: orderTotalInCents,
    },
    'payment_metadata'
  );
}

/**
 * Resolves the authoritative fee breakdown originally applied when an order was created,
 * preventing in-flight orders created under an earlier SERVICE_FEE_CENTS rate from being
 * recomputed with newer fee constants during fulfillment, ledger recording, or ticket allocation.
 */
export function resolveOrderFeeBreakdown(
  order: PersistedOrderFeeSource,
  options?: {
    paymentIntentMetadata?: unknown;
    paymentTransactions?: Array<{ status?: string | null; rawResponse?: unknown }>;
  }
): ResolvedOrderFeeBreakdown {
  let ticketSubtotalInCents = 0;
  let totalTicketQuantity = 0;

  for (const item of order.items || []) {
    const unitPrice =
      typeof item.priceInCents === 'number'
        ? item.priceInCents
        : typeof item.unitPriceInCents === 'number'
        ? item.unitPriceInCents
        : 0;
    const p = Math.max(0, Math.round(unitPrice));
    const q = Math.max(0, Math.round(item.quantity || 0));
    ticketSubtotalInCents += p * q;
    totalTicketQuantity += q;
  }

  const orderTotalInCents = Math.max(0, Math.round(order.totalInCents || 0));

  if (orderTotalInCents === 0 || ticketSubtotalInCents === 0 || totalTicketQuantity === 0) {
    return {
      ticketSubtotalInCents: orderTotalInCents === 0 ? 0 : ticketSubtotalInCents,
      totalTicketQuantity,
      platformFeeInCents: 0,
      serviceFeeInCents: 0,
      preProcessingTotalInCents: 0,
      processingFeeInCents: 0,
      customerServiceFeeInCents: 0,
      buyerTotalInCents: 0,
      organizerEarningsInCents: 0,
      platformRevenueInCents: 0,
      serviceFeePerTicketInCents: 0,
      source: 'free',
    };
  }

  // Priority 1: Explicit snapshot columns persisted on the Order at checkout creation.
  const colPlatform = parseNonNegativeCents(order.checkoutPlatformFeeInCents);
  const colService = parseNonNegativeCents(order.checkoutServiceFeeInCents);
  const colProcessing = parseNonNegativeCents(order.checkoutProcessingFeeInCents);
  const colPerTicket = parseNonNegativeCents(order.checkoutServiceFeePerTicketInCents);

  if (
    colPlatform !== null &&
    colService !== null &&
    colProcessing !== null &&
    ticketSubtotalInCents + colPlatform + colService + colProcessing === orderTotalInCents
  ) {
    return buildResolvedBreakdown(
      {
        ticketSubtotalInCents,
        totalTicketQuantity,
        platformFeeInCents: colPlatform,
        serviceFeeInCents: colService,
        processingFeeInCents: colProcessing,
        serviceFeePerTicketInCents:
          colPerTicket ?? Math.round(colService / totalTicketQuantity),
        buyerTotalInCents: orderTotalInCents,
      },
      'order_columns'
    );
  }

  // Priority 2: Stripe PaymentIntent metadata (live webhook payload or persisted rawResponse).
  const directMetaMatch = tryResolveFromMetadataObject(
    options?.paymentIntentMetadata,
    ticketSubtotalInCents,
    totalTicketQuantity,
    orderTotalInCents
  );
  if (directMetaMatch) {
    return directMetaMatch;
  }

  if (Array.isArray(options?.paymentTransactions) && options.paymentTransactions.length > 0) {
    const orderedTxs = [...options.paymentTransactions].sort((a, b) => {
      const aOk = a.status === 'SUCCEEDED' ? 0 : 1;
      const bOk = b.status === 'SUCCEEDED' ? 0 : 1;
      return aOk - bOk;
    });
    for (const txRow of orderedTxs) {
      const raw = txRow?.rawResponse;
      const meta =
        raw && typeof raw === 'object' ? (raw as Record<string, unknown>).metadata : null;
      const txMatch = tryResolveFromMetadataObject(
        meta,
        ticketSubtotalInCents,
        totalTicketQuantity,
        orderTotalInCents
      );
      if (txMatch) {
        return txMatch;
      }
    }
  }

  // Priority 3: Check current formula first, then reconstruct prior fixed per-ticket service fee
  // using exact forward Stripe gross-up verification against order.totalInCents.
  const canonical = calculateCheckoutFeeBreakdown(ticketSubtotalInCents, totalTicketQuantity);
  if (canonical.buyerTotalInCents === orderTotalInCents) {
    return {
      ...canonical,
      serviceFeePerTicketInCents: SERVICE_FEE_CENTS,
      source: 'canonical_current',
    };
  }

  const platformFeeInCents = Math.round(
    ticketSubtotalInCents * (PLATFORM_FEE_PERCENT / 100)
  );
  const approxPreProcessing = Math.round(
    orderTotalInCents * (1 - STRIPE_PERCENT) - STRIPE_FIXED_CENTS
  );
  const approxServiceFee = approxPreProcessing - ticketSubtotalInCents - platformFeeInCents;
  const approxPerTicket = Math.round(approxServiceFee / totalTicketQuantity);

  for (const offset of [0, -1, 1, -2, 2]) {
    const candidateRate = approxPerTicket + offset;
    if (candidateRate < 0) continue;
    const candidateServiceFee = totalTicketQuantity * candidateRate;
    const preProcessing = ticketSubtotalInCents + platformFeeInCents + candidateServiceFee;
    const forwardTotal = Math.round(
      (preProcessing + STRIPE_FIXED_CENTS) / (1 - STRIPE_PERCENT)
    );
    if (forwardTotal === orderTotalInCents && preProcessing <= orderTotalInCents) {
      return buildResolvedBreakdown(
        {
          ticketSubtotalInCents,
          totalTicketQuantity,
          platformFeeInCents,
          serviceFeeInCents: candidateServiceFee,
          processingFeeInCents: orderTotalInCents - preProcessing,
          serviceFeePerTicketInCents: candidateRate,
          buyerTotalInCents: orderTotalInCents,
        },
        'total_reconstructed'
      );
    }
  }

  for (const offset of [0, -1, 1]) {
    const candidateServiceFee = approxServiceFee + offset;
    if (candidateServiceFee < 0) continue;
    const preProcessing = ticketSubtotalInCents + platformFeeInCents + candidateServiceFee;
    const forwardTotal = Math.round(
      (preProcessing + STRIPE_FIXED_CENTS) / (1 - STRIPE_PERCENT)
    );
    if (forwardTotal === orderTotalInCents && preProcessing <= orderTotalInCents) {
      return buildResolvedBreakdown(
        {
          ticketSubtotalInCents,
          totalTicketQuantity,
          platformFeeInCents,
          serviceFeeInCents: candidateServiceFee,
          processingFeeInCents: orderTotalInCents - preProcessing,
          serviceFeePerTicketInCents: Math.round(candidateServiceFee / totalTicketQuantity),
          buyerTotalInCents: orderTotalInCents,
        },
        'total_reconstructed'
      );
    }
  }

  return {
    ...canonical,
    serviceFeePerTicketInCents: SERVICE_FEE_CENTS,
    source: 'canonical_fallback',
  };
}

