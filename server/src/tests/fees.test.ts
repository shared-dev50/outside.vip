import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import {
  calculateTierEarnings,
  calculateCombinedEarnings,
  calculateFinancialBreakdown,
  calculateCheckoutFeeBreakdown,
  calculateDisplayPriceFromGross,
  calculateGrossPriceFromDisplay,
  resolveOrderFeeBreakdown,
  PLATFORM_FEE_PERCENT,
  SERVICE_FEE_CENTS,
  STRIPE_PERCENT,
  STRIPE_FIXED_CENTS,
} from '../modules/checkout/checkout.financials.js';

describe('Organizer Earnings & Fee Calculations (Server)', () => {
  let organizerToken: string;

  beforeAll(() => {
    // Generate valid organizer JWT token directly without database dependency
    organizerToken = jwt.sign(
      {
        userId: 'organizer-test-id',
        email: 'sol@outside.vip',
        role: 'ORGANIZER',
      },
      env.JWT_SECRET,
      { expiresIn: '1h' }
    );
  });

  it('defines correct fee rule constants and backwards-compatible breakdown', () => {
    expect(PLATFORM_FEE_PERCENT).toBe(10);
    expect(SERVICE_FEE_CENTS).toBe(50);
    expect(STRIPE_PERCENT).toBe(0.029);
    expect(STRIPE_FIXED_CENTS).toBe(30);

    const legacy = calculateFinancialBreakdown(10000, 10);
    expect(legacy.totalInCents).toBe(10000);
    expect(legacy.commissionInCents).toBe(1000);
    expect(legacy.organizerPayoutInCents).toBe(9000);
  });

  describe('calculateTierEarnings', () => {
    it('returns zeroes for free tickets ($0.00)', () => {
      const breakdown = calculateTierEarnings(0, 100);

      expect(breakdown.ticketPriceInCents).toBe(0);
      expect(breakdown.platformFeeInCents).toBe(0);
      expect(breakdown.serviceFeeInCents).toBe(0);
      expect(breakdown.subtotalInCents).toBe(0);
      expect(breakdown.processingFeeInCents).toBe(0);
      expect(breakdown.buyerTotalInCents).toBe(0);
      expect(breakdown.organizerEarningsInCents).toBe(0);
      expect(breakdown.platformRevenueInCents).toBe(0);
      expect(breakdown.capacity).toBe(100);
      expect(breakdown.projectedEarningsInCents).toBe(0);
      expect(breakdown.projectedBuyerTotalInCents).toBe(0);
      expect(breakdown.projectedPlatformRevenueInCents).toBe(0);
    });

    it('correctly calculates breakdown for a $20.00 ticket with capacity 250', () => {
      // 2000 cents ($20.00)
      const breakdown = calculateTierEarnings(2000, 250);

      // Platform fee: 10% = 200 cents ($2.00)
      expect(breakdown.platformFeeInCents).toBe(200);
      // Service fee: 50 cents ($0.50)
      expect(breakdown.serviceFeeInCents).toBe(50);
      // Pre-processing subtotal: 2000 + 200 + 50 = 2250 cents ($22.50)
      expect(breakdown.subtotalInCents).toBe(2250);
      // Buyer total: Math.round((2250 + 30) / (1 - 0.029)) = Math.round(2280 / 0.971) = 2348 cents ($23.48)
      expect(breakdown.buyerTotalInCents).toBe(2348);
      // Processing fee: 2348 - 2250 = 98 cents ($0.98)
      expect(breakdown.processingFeeInCents).toBe(98);
      // Organizer earnings per ticket = 2000 cents ($20.00)
      expect(breakdown.organizerEarningsInCents).toBe(2000);
      // Platform revenue: 200 + 50 = 250 cents ($2.50)
      expect(breakdown.platformRevenueInCents).toBe(250);
      // Projected earnings: 2000 * 250 = 500,000 cents ($5,000.00)
      expect(breakdown.projectedEarningsInCents).toBe(500000);
      // Projected buyer spend: 2348 * 250 = 587,000 cents ($5,870.00)
      expect(breakdown.projectedBuyerTotalInCents).toBe(587000);

        expect(breakdown.buyerTotalInCents).toBe(
        breakdown.organizerEarningsInCents +
          breakdown.platformRevenueInCents +
          breakdown.processingFeeInCents
      );
    });

    it('reconciles exactly across a sweep of 100 different ticket prices', () => {
      for (let dollars = 1; dollars <= 100; dollars++) {
        const priceInCents = dollars * 100;
        const capacity = dollars * 5;
        const b = calculateTierEarnings(priceInCents, capacity);

          expect(Number.isInteger(b.ticketPriceInCents)).toBe(true);
        expect(Number.isInteger(b.platformFeeInCents)).toBe(true);
        expect(Number.isInteger(b.serviceFeeInCents)).toBe(true);
        expect(Number.isInteger(b.processingFeeInCents)).toBe(true);
        expect(Number.isInteger(b.buyerTotalInCents)).toBe(true);
        expect(Number.isInteger(b.organizerEarningsInCents)).toBe(true);

          expect(b.organizerEarningsInCents).toBe(priceInCents);

        // Strict fund preservation: Buyer Total === Organizer + Platform + Stripe
        expect(b.buyerTotalInCents).toBe(
          b.organizerEarningsInCents + b.platformRevenueInCents + b.processingFeeInCents
        );

          expect(b.projectedEarningsInCents).toBe(b.organizerEarningsInCents * capacity);
        expect(b.projectedBuyerTotalInCents).toBe(b.buyerTotalInCents * capacity);
        expect(b.projectedPlatformRevenueInCents).toBe(b.platformRevenueInCents * capacity);
      }
    });

    it('correctly handles fractional rounding on odd cent prices ($19.99, $49.50)', () => {
      const oddPrices = [1999, 4950, 100, 1, 14999];
      for (const price of oddPrices) {
        const b = calculateTierEarnings(price, 10);
        expect(b.organizerEarningsInCents).toBe(price);
        expect(b.buyerTotalInCents).toBe(
          b.organizerEarningsInCents + b.platformFeeInCents + b.serviceFeeInCents + b.processingFeeInCents
        );
      }
    });
  });

  describe('calculateCombinedEarnings', () => {
    it('aggregates multiple tiers and maintains overall fund reconciliation', () => {
      const tiers = [
        { priceInCents: 1500, capacity: 50 },  // Early bird: $15.00 x 50
        { priceInCents: 3000, capacity: 200 }, // GA: $30.00 x 200
        { priceInCents: 10000, capacity: 25 }, // VIP: $100.00 x 25
      ];

      const combined = calculateCombinedEarnings(tiers);

      expect(combined.tiers.length).toBe(3);
      expect(combined.totalCapacity).toBe(275);

      // Expected earnings: 1500*50 + 3000*200 + 10000*25 = 75000 + 600000 + 250000 = 925000 cents ($9,250.00)
      expect(combined.totalProjectedEarningsInCents).toBe(925000);

        expect(combined.totalProjectedBuyerSpendInCents).toBe(
        combined.totalProjectedEarningsInCents +
          combined.totalProjectedPlatformRevenueInCents +
          combined.totalProjectedProcessingFeesInCents
      );
    });
  });

  describe('POST /api/organizer/earnings-preview endpoint', () => {
    it('returns 401 Unauthorized when unauthenticated', async () => {
      const res = await request(app)
        .post('/api/organizer/earnings-preview')
        .send({
          tiers: [{ priceInCents: 2000, capacity: 100 }],
        });

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });

    it('returns 400 Bad Request when tiers input is invalid', async () => {
      const res = await request(app)
        .post('/api/organizer/earnings-preview')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({
          tiers: [{ priceInCents: -50, capacity: 10 }], // negative price
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('returns 200 OK with correct fee breakdown preview for authenticated organizer', async () => {
      const res = await request(app)
        .post('/api/organizer/earnings-preview')
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({
          tiers: [
            { priceInCents: 2500, capacity: 250 },
            { priceInCents: 7500, capacity: 100 },
          ],
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty('preview');

      const preview = res.body.data.preview;
      expect(preview.tiers.length).toBe(2);
      expect(preview.totalCapacity).toBe(350);
      expect(preview.totalProjectedEarningsInCents).toBe(2500 * 250 + 7500 * 100);

      // First tier ($25.00)
      const t1 = preview.tiers[0];
      expect(t1.ticketPriceInCents).toBe(2500);
      expect(t1.platformFeeInCents).toBe(250);
      expect(t1.serviceFeeInCents).toBe(50);
      expect(t1.organizerEarningsInCents).toBe(2500);

      // Second tier ($75.00)
      const t2 = preview.tiers[1];
      expect(t2.ticketPriceInCents).toBe(7500);
      expect(t2.platformFeeInCents).toBe(750);
      expect(t2.serviceFeeInCents).toBe(50);
      expect(t2.organizerEarningsInCents).toBe(7500);

      expect(preview.totalProjectedBuyerSpendInCents).toBe(
        preview.totalProjectedEarningsInCents +
          preview.totalProjectedPlatformRevenueInCents +
          preview.totalProjectedProcessingFeesInCents
      );
    });
  });

  describe('calculateCheckoutFeeBreakdown (Server authoritative fee calculations)', () => {
    it('returns zeroes when total quantity or subtotal is zero', () => {
      const breakdown = calculateCheckoutFeeBreakdown(0, 0);
      expect(breakdown.ticketSubtotalInCents).toBe(0);
      expect(breakdown.platformFeeInCents).toBe(0);
      expect(breakdown.serviceFeeInCents).toBe(0);
      expect(breakdown.processingFeeInCents).toBe(0);
      expect(breakdown.buyerTotalInCents).toBe(0);
      expect(breakdown.organizerEarningsInCents).toBe(0);

      const emptyArrayBreakdown = calculateCheckoutFeeBreakdown([]);
      expect(emptyArrayBreakdown.buyerTotalInCents).toBe(0);
    });

    it('calculates the exact authoritative breakdown for a single $20.00 ticket', () => {
      // 1 ticket @ $20.00 (2000 cents)
      const b = calculateCheckoutFeeBreakdown(2000, 1);

      // Subtotal: 2000 ($20.00)
      expect(b.ticketSubtotalInCents).toBe(2000);
      expect(b.totalTicketQuantity).toBe(1);

      // Platform fee: 10% of $20.00 = 200 cents ($2.00)
      expect(b.platformFeeInCents).toBe(200);

      // Service fee: fixed $0.50 = 50 cents
      expect(b.serviceFeeInCents).toBe(50);

      // Pre-processing total: 2000 + 200 + 50 = 2250 cents ($22.50)
      expect(b.preProcessingTotalInCents).toBe(2250);

      // Buyer total: Math.round((2250 + 30) / (1 - 0.029)) = Math.round(2280 / 0.971) = 2348 cents ($23.48)
      expect(b.buyerTotalInCents).toBe(2348);

      // Processing fee: 2348 - 2250 = 98 cents ($0.98)
      expect(b.processingFeeInCents).toBe(98);

      // Organizer payout: 2000 cents ($20.00)
      expect(b.organizerEarningsInCents).toBe(2000);

      // Invariant: buyerTotal === ticketSubtotal + platformFee + serviceFee + processingFee
      expect(b.buyerTotalInCents).toBe(
        b.ticketSubtotalInCents +
          b.platformFeeInCents +
          b.serviceFeeInCents +
          b.processingFeeInCents
      );
    });

    it('calculates the exact breakdown for multiple tickets in one transaction (2 x $20.00)', () => {
      // 2 tickets @ $20.00 = 4000 cents
      const b = calculateCheckoutFeeBreakdown(4000, 2);

      expect(b.ticketSubtotalInCents).toBe(4000);
      expect(b.totalTicketQuantity).toBe(2);

      // Platform fee: 10% of 4000 = 400 cents ($4.00)
      expect(b.platformFeeInCents).toBe(400);

      // Service fee: 2 x $0.50 = 100 cents ($1.00)
      expect(b.serviceFeeInCents).toBe(100);

      // Pre-processing total: 4000 + 400 + 100 = 4500 cents ($45.00)
      expect(b.preProcessingTotalInCents).toBe(4500);

      // Buyer total: Math.round((4500 + 30) / 0.971) = 4665 cents ($46.65)
      expect(b.buyerTotalInCents).toBe(4665);

      // Processing fee: 4665 - 4500 = 165 cents ($1.65)
      expect(b.processingFeeInCents).toBe(165);

        expect(b.buyerTotalInCents).toBe(
        b.ticketSubtotalInCents +
          b.platformFeeInCents +
          b.serviceFeeInCents +
          b.processingFeeInCents
      );
    });

    it('calculates breakdown for an array of items across multiple tiers', () => {
      // 1 x $25.00 ticket + 2 x $50.00 tickets = 3 tickets, $125.00 subtotal (12500 cents)
      const items = [
        { unitPriceInCents: 2500, quantity: 1 },
        { unitPriceInCents: 5000, quantity: 2 },
      ];

      const b = calculateCheckoutFeeBreakdown(items);

      expect(b.ticketSubtotalInCents).toBe(12500);
      expect(b.totalTicketQuantity).toBe(3);
      expect(b.platformFeeInCents).toBe(1250);
      expect(b.serviceFeeInCents).toBe(150);
      expect(b.preProcessingTotalInCents).toBe(13900);
      expect(b.buyerTotalInCents).toBe(14346);
      expect(b.processingFeeInCents).toBe(446);

        expect(b.buyerTotalInCents).toBe(
        b.ticketSubtotalInCents +
          b.platformFeeInCents +
          b.serviceFeeInCents +
          b.processingFeeInCents
      );
    });

    it('dynamically responds to quantity changes and maintains monotonic increase', () => {
      const ticketPrice = 3000; // $30.00
      let lastTotal = 0;

      for (let qty = 1; qty <= 6; qty++) {
        const subtotal = ticketPrice * qty;
        const b = calculateCheckoutFeeBreakdown(subtotal, qty);

        expect(b.totalTicketQuantity).toBe(qty);
        expect(b.ticketSubtotalInCents).toBe(subtotal);
        expect(b.platformFeeInCents).toBe(Math.round(subtotal * 0.10));
        expect(b.serviceFeeInCents).toBe(qty * 50);
        expect(b.buyerTotalInCents).toBeGreaterThan(lastTotal);
        lastTotal = b.buyerTotalInCents;

        expect(b.buyerTotalInCents).toBe(
          b.ticketSubtotalInCents +
            b.platformFeeInCents +
            b.serviceFeeInCents +
            b.processingFeeInCents
        );
      }
    });

    it('handles cent rounding safely across awkward prices without fractional leakage', () => {
      const prices = [1999, 3333, 4999, 100, 1];

      for (const price of prices) {
        for (const qty of [1, 2, 5]) {
          const subtotal = price * qty;
          const b = calculateCheckoutFeeBreakdown(subtotal, qty);

          expect(Number.isInteger(b.ticketSubtotalInCents)).toBe(true);
          expect(Number.isInteger(b.platformFeeInCents)).toBe(true);
          expect(Number.isInteger(b.serviceFeeInCents)).toBe(true);
          expect(Number.isInteger(b.processingFeeInCents)).toBe(true);
          expect(Number.isInteger(b.buyerTotalInCents)).toBe(true);

          expect(b.buyerTotalInCents).toBe(
            b.ticketSubtotalInCents +
              b.platformFeeInCents +
              b.serviceFeeInCents +
              b.processingFeeInCents
          );
        }
      }
    });

    it('prevents duplicate fee application and reconciles Stripe processing cut', () => {
      const subtotal = 7500; // $75.00
      const qty = 2;
      const b = calculateCheckoutFeeBreakdown(subtotal, qty);

        expect(b.platformFeeInCents).toBe(750);

      // Service fee is $0.50 x 2
      expect(b.serviceFeeInCents).toBe(100);

        expect(b.preProcessingTotalInCents).toBe(8350);

        expect(b.buyerTotalInCents).toBe(8630);

        expect(b.processingFeeInCents).toBe(280);

        const stripeTake = Math.round(b.buyerTotalInCents * STRIPE_PERCENT + STRIPE_FIXED_CENTS);
      expect(b.processingFeeInCents).toBe(stripeTake);
    });
  });

  describe('Gross Price and All-In Display Price Model', () => {
    describe('1. Gross to Display Price Calculation', () => {
      it('calculates Display price correctly for $20.00 gross ticket -> $23.48', () => {
        const display = calculateDisplayPriceFromGross(2000);
        expect(display).toBe(2348); // $23.48
      });

      it('calculates Display price correctly for $0.00 free ticket -> $0.00', () => {
        expect(calculateDisplayPriceFromGross(0)).toBe(0);
        expect(calculateDisplayPriceFromGross(-500)).toBe(0);
      });

      it('calculates Display price correctly for $75.00 gross ticket -> $85.79', () => {
        const display = calculateDisplayPriceFromGross(7500);
        expect(display).toBe(8579); // $85.79
      });
    });

    describe('2. Display to Gross Price Calculation (Reverse)', () => {
      it('reverses $23.48 display price back to $20.00 gross ticket', () => {
        const gross = calculateGrossPriceFromDisplay(2348);
        expect(gross).toBe(2000); // exactly $20.00
      });

      it('returns $0.00 gross for $0.00 display price', () => {
        expect(calculateGrossPriceFromDisplay(0)).toBe(0);
        expect(calculateGrossPriceFromDisplay(-100)).toBe(0);
      });

      it('reverses $85.79 display price back to $75.00 gross ticket', () => {
        const gross = calculateGrossPriceFromDisplay(8579);
        expect(gross).toBe(7500); // exactly $75.00
      });
    });

    describe('3. Rounding and Monetary Precision', () => {
      it('round-trips clean 50-cent gross prices between $1 and $500 with zero drift', () => {
        for (let dollars = 1; dollars <= 500; dollars += 0.5) {
          const grossCents = Math.round(dollars * 100);
          const displayCents = calculateDisplayPriceFromGross(grossCents);
          const backGross = calculateGrossPriceFromDisplay(displayCents);
          expect(backGross).toBe(grossCents);
        }
      });

      it('maintains integer cents across all operations without floating-point artifacts', () => {
        const testPrices = [1999, 2000, 2001, 4999, 5000, 10000, 25000];
        for (const p of testPrices) {
          const d = calculateDisplayPriceFromGross(p);
          expect(Number.isInteger(d)).toBe(true);
          const g = calculateGrossPriceFromDisplay(d);
          expect(Number.isInteger(g)).toBe(true);
        }
      });
    });

    describe('4. Free Tickets', () => {
      it('ensures free tickets have $0.00 gross, $0.00 display, and zero fees', () => {
        const tier = calculateTierEarnings(0, 100);
        expect(tier.grossPriceInCents).toBe(0);
        expect(tier.displayPriceInCents).toBe(0);
        expect(tier.customerServiceFeeInCents).toBe(0);
        expect(tier.platformFeeInCents).toBe(0);
        expect(tier.serviceFeeInCents).toBe(0);
        expect(tier.processingFeeInCents).toBe(0);
        expect(tier.buyerTotalInCents).toBe(0);

        const checkout = calculateCheckoutFeeBreakdown(0, 2);
        expect(checkout.ticketSubtotalInCents).toBe(0);
        expect(checkout.customerServiceFeeInCents).toBe(0);
        expect(checkout.buyerTotalInCents).toBe(0);
      });
    });

    describe('5. Customer-Facing Three-Line Breakdown & Internal Fee Preservation', () => {
      it('produces the exact three-line checkout breakdown for a $20.00 ticket ($20.00 + $3.48 = $23.48)', () => {
        const breakdown = calculateCheckoutFeeBreakdown(2000, 1);

        // Line 1: Ticket price
        expect(breakdown.ticketSubtotalInCents).toBe(2000); // $20.00
        // Line 2: Service fee (combined platform + fixed + processing)
        expect(breakdown.customerServiceFeeInCents).toBe(348); // $3.48
        // Line 3: Total
        expect(breakdown.buyerTotalInCents).toBe(2348); // $23.48

        // Exact match: Ticket price + Service fee === Total
        expect(breakdown.ticketSubtotalInCents + breakdown.customerServiceFeeInCents).toBe(
          breakdown.buyerTotalInCents
        );

        // Underlying accounting components are strictly preserved
        expect(breakdown.platformFeeInCents).toBe(200); // $2.00 (10%)
        expect(breakdown.serviceFeeInCents).toBe(50); // $0.50 ($0.50 fixed)
        expect(breakdown.processingFeeInCents).toBe(98); // $0.98 (Stripe 2.9% + $0.30)
        expect(
          breakdown.platformFeeInCents +
            breakdown.serviceFeeInCents +
            breakdown.processingFeeInCents
        ).toBe(breakdown.customerServiceFeeInCents);

        // Total matches the advertised Display price for 1 ticket
        expect(breakdown.buyerTotalInCents).toBe(calculateDisplayPriceFromGross(2000));
      });

      it('reconciles multi-ticket checkout to exact 3 lines without double charging fees', () => {
        // 3 tickets of $20.00
        const breakdown = calculateCheckoutFeeBreakdown(6000, 3);

        // Line 1: Ticket price (3 x $20.00)
        expect(breakdown.ticketSubtotalInCents).toBe(6000); // $60.00
        // Line 2: Combined Service fee
        expect(breakdown.customerServiceFeeInCents).toBe(982); // $9.82
        // Line 3: Total
        expect(breakdown.buyerTotalInCents).toBe(6982); // $69.82

        // Exact reconciliation
        expect(breakdown.ticketSubtotalInCents + breakdown.customerServiceFeeInCents).toBe(
          breakdown.buyerTotalInCents
        );

        // Internal accounting components
        expect(breakdown.platformFeeInCents).toBe(600); // 10% of $60.00 = $6.00
        expect(breakdown.serviceFeeInCents).toBe(150); // 3 x $0.50 = $1.50
        expect(breakdown.processingFeeInCents).toBe(232); // Stripe 2.9% + $0.30 gross-up
        expect(
          breakdown.platformFeeInCents +
            breakdown.serviceFeeInCents +
            breakdown.processingFeeInCents
        ).toBe(breakdown.customerServiceFeeInCents);
      });
    });

    describe('6. Backward Compatibility with Existing Tiers', () => {
      it('derives correct Display price for existing stored ticket tier priceInCents', () => {
        // Legacy tier with priceInCents: 2500 ($25.00)
        // (2500 * 1.10 + 50 + 30) / (1 - 0.029) = 2830 / 0.971 = 2914.52 -> 2915
        const legacyPriceInCents = 2500;
        const displayPrice = calculateDisplayPriceFromGross(legacyPriceInCents);
        expect(displayPrice).toBe(2915); // $29.15

        // Legacy tier with priceInCents: 4500 ($45.00)
        // (4500 * 1.10 + 50 + 30) / (1 - 0.029) = 5030 / 0.971 = 5180.23 -> 5180
        expect(calculateDisplayPriceFromGross(4500)).toBe(5180); // $51.80
      });
    });

    describe('7. In-Flight & Persisted Order Fee Breakdown Preservation', () => {
      it('prioritizes explicit Order checkout fee snapshot columns over current fee constants', () => {
        const resolved = resolveOrderFeeBreakdown({
          totalInCents: 2394,
          platformFeeInCents: 394,
          organizerNetInCents: 2000,
          checkoutPlatformFeeInCents: 200,
          checkoutServiceFeeInCents: 95,
          checkoutProcessingFeeInCents: 99,
          checkoutServiceFeePerTicketInCents: 95,
          items: [{ unitPriceInCents: 2000, quantity: 1 }],
        });

        expect(resolved.source).toBe('order_columns');
        expect(resolved.platformFeeInCents).toBe(200);
        expect(resolved.serviceFeeInCents).toBe(95);
        expect(resolved.processingFeeInCents).toBe(99);
        expect(resolved.serviceFeePerTicketInCents).toBe(95);
        expect(resolved.buyerTotalInCents).toBe(2394);
      });

      it('preserves pre-deploy $0.95 fee breakdown from Stripe PaymentIntent metadata when Order snapshot columns are null', () => {
        const resolved = resolveOrderFeeBreakdown(
          {
            totalInCents: 2394,
            platformFeeInCents: 394,
            organizerNetInCents: 2000,
            items: [{ unitPriceInCents: 2000, quantity: 1 }],
          },
          {
            paymentIntentMetadata: {
              ticketSubtotalInCents: '2000',
              platformFeeInCents: '200',
              serviceFeeInCents: '95',
              processingFeeInCents: '99',
            },
          }
        );

        expect(resolved.source).toBe('payment_metadata');
        expect(resolved.platformFeeInCents).toBe(200);
        expect(resolved.serviceFeeInCents).toBe(95);
        expect(resolved.processingFeeInCents).toBe(99);
        expect(resolved.serviceFeePerTicketInCents).toBe(95);
        expect(resolved.buyerTotalInCents).toBe(2394);
      });

      it('reconstructs pre-deploy multi-ticket $0.95 fees deterministically without Stripe metadata', () => {
        const resolved = resolveOrderFeeBreakdown({
          totalInCents: 4758,
          platformFeeInCents: 758,
          organizerNetInCents: 4000,
          items: [{ unitPriceInCents: 2000, quantity: 2 }],
        });

        expect(resolved.source).toBe('total_reconstructed');
        expect(resolved.platformFeeInCents).toBe(400);
        expect(resolved.serviceFeeInCents).toBe(190);
        expect(resolved.processingFeeInCents).toBe(168);
        expect(resolved.serviceFeePerTicketInCents).toBe(95);
        expect(resolved.buyerTotalInCents).toBe(4758);
      });

      it('resolves orders created under the current $0.50 fee and free/complimentary $0 orders cleanly', () => {
        const currentPaid = resolveOrderFeeBreakdown({
          totalInCents: 2348,
          platformFeeInCents: 348,
          organizerNetInCents: 2000,
          checkoutPlatformFeeInCents: 200,
          checkoutServiceFeeInCents: 50,
          checkoutProcessingFeeInCents: 98,
          checkoutServiceFeePerTicketInCents: 50,
          items: [{ unitPriceInCents: 2000, quantity: 1 }],
        });

        expect(currentPaid.source).toBe('order_columns');
        expect(currentPaid.serviceFeeInCents).toBe(50);
        expect(currentPaid.processingFeeInCents).toBe(98);
        expect(currentPaid.serviceFeePerTicketInCents).toBe(50);

        const complimentary = resolveOrderFeeBreakdown({
          totalInCents: 0,
          platformFeeInCents: 0,
          organizerNetInCents: 0,
          items: [{ unitPriceInCents: 2000, quantity: 1 }],
        });
        expect(complimentary.source).toBe('free');
        expect(complimentary.buyerTotalInCents).toBe(0);
        expect(complimentary.serviceFeeInCents).toBe(0);
      });
    });
  });
});
