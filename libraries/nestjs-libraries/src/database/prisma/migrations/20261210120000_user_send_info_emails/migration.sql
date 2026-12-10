-- Channel status emails can be turned off (upstream 67527094c): a channel
-- that needs reconnecting, is turned off or was never finished. Only those
-- emails read it; plan, trial and billing notices always go.
--
-- On unless turned off: the default fills every row that exists when the
-- column is added, so nothing changes for anyone until they switch it off. A
-- NOT NULL column with a constant default is a catalog change only, so the
-- User table is not rewritten.
-- Generated with `prisma migrate diff`; guarded like the other recent
-- migrations, so a database that already has it from `db push` finds a no-op.

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "sendInfoEmails" BOOLEAN NOT NULL DEFAULT true;
