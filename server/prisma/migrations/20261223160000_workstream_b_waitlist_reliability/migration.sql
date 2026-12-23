-- Workstream B: Sold-Out Ticket Waitlist Reliability
-- 1. Add transactional WAITLIST_OFFER type to EmailOutboxType.
ALTER TYPE "EmailOutboxType" ADD VALUE IF NOT EXISTS 'WAITLIST_OFFER';

-- 2. Enforce at most one active (WAITING or OFFERED) waitlist registration per
--    (ticketTierId, LOWER(BTRIM(customerEmail))) while preserving legitimate
--    re-registration after PURCHASED, EXPIRED, DECLINED, or CANCELLED.
--    Note: Before deploying to production, verify zero active duplicates exist.
CREATE UNIQUE INDEX "TicketWaitlistEntry_ticketTierId_customerEmail_active_key"
  ON "TicketWaitlistEntry" ("ticketTierId", LOWER(BTRIM("customerEmail")))
  WHERE "status" IN ('WAITING'::"WaitlistEntryStatus", 'OFFERED'::"WaitlistEntryStatus");
