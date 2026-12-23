-- Phase A1: Pre-launch event lifecycle status and one-time broadcast tracking columns

ALTER TYPE "EventStatus" ADD VALUE IF NOT EXISTS 'PRE_LAUNCH';

ALTER TABLE "Event"
  ADD COLUMN IF NOT EXISTS "preLaunchNotifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "preLaunchNotifiedByUserId" TEXT;
