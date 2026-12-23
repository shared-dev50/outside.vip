-- Add transactional TICKET_CANCELLED type to EmailOutboxType for automatic
-- attendee notifications when free or complimentary tickets are cancelled.
ALTER TYPE "EmailOutboxType" ADD VALUE IF NOT EXISTS 'TICKET_CANCELLED';
