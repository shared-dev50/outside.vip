-- Phase A2: Event-wide Pre-launch Waitlist registrations, explicit one-time broadcast state,
-- and EmailOutbox support for PRE_LAUNCH_CONFIRMATION / PRE_LAUNCH_TICKETS_LIVE.

ALTER TYPE "EmailOutboxType" ADD VALUE IF NOT EXISTS 'PRE_LAUNCH_CONFIRMATION';
ALTER TYPE "EmailOutboxType" ADD VALUE IF NOT EXISTS 'PRE_LAUNCH_TICKETS_LIVE';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PreLaunchWaitlistEntryStatus') THEN
    CREATE TYPE "PreLaunchWaitlistEntryStatus" AS ENUM ('ACTIVE', 'UNSUBSCRIBED', 'CANCELLED');
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PreLaunchBroadcastStatus') THEN
    CREATE TYPE "PreLaunchBroadcastStatus" AS ENUM ('NOT_STARTED', 'ENQUEUEING', 'ENQUEUED', 'ENQUEUE_FAILED');
  END IF;
END
$$;

ALTER TABLE "Event"
  ADD COLUMN IF NOT EXISTS "preLaunchBroadcastStatus" "PreLaunchBroadcastStatus" NOT NULL DEFAULT 'NOT_STARTED',
  ADD COLUMN IF NOT EXISTS "preLaunchBroadcastEnqueuedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "preLaunchBroadcastRecipientCount" INTEGER,
  ADD COLUMN IF NOT EXISTS "preLaunchBroadcastError" TEXT;

ALTER TABLE "EmailOutbox"
  ADD COLUMN IF NOT EXISTS "eventId" TEXT,
  ADD COLUMN IF NOT EXISTS "preLaunchEntryId" TEXT;

CREATE INDEX IF NOT EXISTS "EmailOutbox_eventId_type_status_idx"
  ON "EmailOutbox" ("eventId", "type", "status");

CREATE INDEX IF NOT EXISTS "EmailOutbox_preLaunchEntryId_type_idx"
  ON "EmailOutbox" ("preLaunchEntryId", "type");

CREATE TABLE IF NOT EXISTS "PreLaunchWaitlistEntry" (
  "id" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "fullName" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "normalizedEmail" TEXT NOT NULL,
  "status" "PreLaunchWaitlistEntryStatus" NOT NULL DEFAULT 'ACTIVE',
  "unsubscribedAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PreLaunchWaitlistEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PreLaunchWaitlistEntry_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "PreLaunchWaitlistEntry_eventId_status_createdAt_idx"
  ON "PreLaunchWaitlistEntry" ("eventId", "status", "createdAt");

CREATE INDEX IF NOT EXISTS "PreLaunchWaitlistEntry_eventId_normalizedEmail_idx"
  ON "PreLaunchWaitlistEntry" ("eventId", "normalizedEmail");

-- Enforce at most one ACTIVE registration per (eventId, normalizedEmail) while allowing
-- subsequent fresh registrations after UNSUBSCRIBED or CANCELLED (preserving token isolation).
CREATE UNIQUE INDEX IF NOT EXISTS "PreLaunchWaitlistEntry_eventId_normalizedEmail_active_key"
  ON "PreLaunchWaitlistEntry" ("eventId", "normalizedEmail")
  WHERE status = 'ACTIVE'::"PreLaunchWaitlistEntryStatus";
