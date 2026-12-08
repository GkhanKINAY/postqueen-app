-- The review ask (upstream 88de107f3), off unless REVIEW_ASK_URL is set: how
-- many digest emails asked in the year since the last ask and when, and the
-- three ways a person ends it (the review link, "Don't ask me again", and
-- closing the banner above the calendar, which ends the banner only).
--
-- Additive, no backfill: every existing user starts at zero asks, and the
-- first ask waits 30 days after sign-up whatever the column says. A NOT NULL
-- column with a constant default and four nullable ones are catalog changes
-- only, so the User table is not rewritten.
-- Generated with `prisma migrate diff`; guarded like the other recent
-- migrations, so a database that already has them from `db push` finds a no-op.

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "reviewAskCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "reviewAskedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "reviewBannerClosedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "reviewClickedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "reviewOptOutAt" TIMESTAMP(3);
