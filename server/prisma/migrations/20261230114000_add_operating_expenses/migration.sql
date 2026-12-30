-- Additive manual operating expenses tracking table for Platform Admins.
-- Strictly independent of orders, ledger entries, organizer balances, transfers, refunds, and Stripe data.

CREATE TYPE "OperatingExpenseCategory" AS ENUM (
  'HOSTING',
  'EMAIL',
  'DOMAIN',
  'SOFTWARE',
  'MARKETING',
  'PROFESSIONAL_SERVICES',
  'OTHER'
);

CREATE TYPE "OperatingExpenseFrequency" AS ENUM (
  'ONE_TIME',
  'MONTHLY',
  'QUARTERLY',
  'ANNUALLY'
);

CREATE TYPE "OperatingExpenseStatus" AS ENUM (
  'ACTIVE',
  'CANCELLED'
);

CREATE TABLE "OperatingExpense" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "category" "OperatingExpenseCategory" NOT NULL,
  "amountInCents" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'USD',
  "frequency" "OperatingExpenseFrequency" NOT NULL,
  "paymentDate" TIMESTAMP(3) NOT NULL,
  "status" "OperatingExpenseStatus" NOT NULL DEFAULT 'ACTIVE',
  "description" TEXT,
  "createdByUserId" TEXT,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "OperatingExpense_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OperatingExpense_amountInCents_positive" CHECK ("amountInCents" > 0),
  CONSTRAINT "OperatingExpense_currency_usd" CHECK ("currency" = 'USD')
);

CREATE INDEX "OperatingExpense_paymentDate_idx" ON "OperatingExpense"("paymentDate");
CREATE INDEX "OperatingExpense_category_idx" ON "OperatingExpense"("category");
CREATE INDEX "OperatingExpense_status_idx" ON "OperatingExpense"("status");
CREATE INDEX "OperatingExpense_frequency_status_idx" ON "OperatingExpense"("frequency", "status");
