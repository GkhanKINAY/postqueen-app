-- When a comment automation run took its claim, just before its first call to
-- Facebook or Instagram. A run that holds the claim is never sent again by a
-- retry, and the channel's queue moves on without it: before, a run whose
-- outcome could not be written stayed queued, could send its public reply a
-- second time, and held the channel's later comments back for up to a day.
--
-- One nullable column and no backfill: comment automations are switched off,
-- so no run has been written. Adding a nullable column without a default is a
-- catalog change only, so the AutomationRun table is not rewritten.
-- Generated with `prisma migrate diff`; guarded like the other recent
-- migrations, so a database that already has it from `db push` finds a no-op.

-- AlterTable
ALTER TABLE "AutomationRun" ADD COLUMN IF NOT EXISTS "claimedAt" TIMESTAMP(3);
