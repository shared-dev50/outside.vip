-- Organizer-controlled manual sold-out override on Event

ALTER TABLE "Event"
  ADD COLUMN IF NOT EXISTS "isManuallySoldOut" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "manuallySoldOutAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "manuallySoldOutByUserId" TEXT;
