-- Additive per-ticket-tier manual sold-out fields, mirroring Event.isManuallySoldOut.
-- Preserves all existing TicketTier rows, capacities, sold/reserved counts, and statuses.
ALTER TABLE "TicketTier"
  ADD COLUMN IF NOT EXISTS "isManuallySoldOut" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "manuallySoldOutAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "manuallySoldOutByUserId" TEXT;
