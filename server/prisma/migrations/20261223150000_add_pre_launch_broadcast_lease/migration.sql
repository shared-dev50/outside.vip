-- Additive, metadata-only lease timestamp for safe recovery of stale ENQUEUEING broadcasts.
ALTER TABLE "Event"
  ADD COLUMN "preLaunchBroadcastLeaseUntil" TIMESTAMP(3);
