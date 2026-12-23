/**
 * Shared fee and organizer earnings calculation logic for Outside.vip.
 * All monetary amounts are computed authoritatively in integer minor currency units (cents).
 */

export const PLATFORM_FEE_PERCENT = 10;
export const SERVICE_FEE_CENTS = 50;
export const STRIPE_PERCENT = 0.029;
export const STRIPE_FIXED_CENTS = 30;
export const MIN_POSITIVE_GROSS_PRICE_CENTS = 1;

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
 * Minimum all-in buyer display price in cents for a paid ticket tier,
 * derived strictly from the canonical gross-to-display formula (83 cents = $0.83 for 1-cent gross).
 */
export const MIN_PAID_DISPLAY_PRICE_CENTS = calculateDisplayPriceFromGross(
  MIN_POSITIVE_GROSS_PRICE_CENTS
);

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

  // Gross-up buyer charge to cover Stripe 2.9% + $0.30
  // Formula: BuyerTotal = (Subtotal + 30) / (1 - 0.029)
  const buyerTotalInCents = Math.round(
    (subtotalInCents + STRIPE_FIXED_CENTS) / (1 - STRIPE_PERCENT)
  );

  const processingFeeInCents = buyerTotalInCents - subtotalInCents;

  // Organizer receives 100% of face value; buyer absorbs fees
  const organizerEarningsInCents = safePrice;
  const platformRevenueInCents = platformFeeInCents + serviceFeeInCents;
  const customerServiceFeeInCents = platformFeeInCents + serviceFeeInCents + processingFeeInCents;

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

/**
 * Normalizes a currency code, falling back safely to 'USD' when missing, empty, or malformed.
 */
export function normalizeCurrencyCode(
  currency?: string | null,
  fallback: string = 'USD'
): string {
  if (typeof currency !== 'string') return fallback;
  const normalized = currency.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : fallback;
}

/**
 * Formats an amount in integer cents to a standard currency string (e.g. $20.00).
 */
export function formatCents(cents: number, currency?: string | null): string {
  const safeCents = Number.isFinite(cents) ? cents : 0;
  const safeCurrency = normalizeCurrencyCode(currency);

  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: safeCurrency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(safeCents / 100);
  } catch {
    return `${safeCurrency} ${(safeCents / 100).toFixed(2)}`;
  }
}

export interface FormatPriceOptions {
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  hiddenLabel?: string;
}

/**
 * Shared safe currency/price formatter for cards, detail views, and checkout summaries.
 * - Explicit `null` (or non-finite numeric values) represent hidden/redacted pricing and
 *   return `hiddenLabel` (default '—') rather than 'Free' or '$0'.
 * - `0` or `undefined` return 'Free' (unless caller handles locked state separately).
 * - Preserves valid ISO-4217 currency codes (e.g. KES, USD, EUR) while never throwing
 *   RangeError on null, undefined, empty, or malformed currency codes.
 */
export function formatPrice(
  cents?: number | null,
  currency?: string | null,
  options?: FormatPriceOptions
): string {
  const hiddenLabel = options?.hiddenLabel ?? '—';
  if (cents === null) {
    return hiddenLabel;
  }
  if (cents === undefined) {
    return 'Free';
  }
  if (typeof cents !== 'number' || !Number.isFinite(cents)) {
    return hiddenLabel;
  }
  if (cents === 0) {
    return 'Free';
  }

  const safeCurrency = normalizeCurrencyCode(currency);
  const maxDigits = options?.maximumFractionDigits ?? 0;
  const minDigits = Math.min(options?.minimumFractionDigits ?? 0, maxDigits);

  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: safeCurrency,
      minimumFractionDigits: minDigits,
      maximumFractionDigits: maxDigits,
    }).format(cents / 100);
  } catch {
    return `${safeCurrency} ${(cents / 100).toFixed(maxDigits)}`;
  }
}

/**
 * Formats discovery/poster card price labels cleanly, keeping locked or redacted
 * password-protected events labeled as 'Private' instead of 'Free' or crashing.
 */
export function formatDiscoveryPriceLabel(event: {
  status?: string | null;
  isPreLaunch?: boolean | null;
  isSoldOut?: boolean | null;
  isLocked?: boolean;
  isPasswordProtected?: boolean;
  minPriceInCents?: number | null;
  currency?: string | null;
}): string {
  if (event.status === 'PRE_LAUNCH' || event.isPreLaunch) {
    return 'Coming Soon';
  }
  if (event.isSoldOut) {
    return 'SOLD OUT';
  }
  if ((event.isLocked || event.isPasswordProtected) && event.minPriceInCents == null) {
    return 'Private';
  }
  return formatPrice(event.minPriceInCents, event.currency, {
    hiddenLabel: 'Private',
  });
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

  // Formula: BuyerTotal = (PreProcessingTotal + 0.30) / (1 - 0.029)
  const buyerTotalInCents = Math.round(
    (preProcessingTotalInCents + STRIPE_FIXED_CENTS) / (1 - STRIPE_PERCENT)
  );

  const processingFeeInCents = buyerTotalInCents - preProcessingTotalInCents;
  const organizerEarningsInCents = ticketSubtotalInCents;
  const platformRevenueInCents = platformFeeInCents + serviceFeeInCents;
  const customerServiceFeeInCents = platformFeeInCents + serviceFeeInCents + processingFeeInCents;

  // Financial balance invariant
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
