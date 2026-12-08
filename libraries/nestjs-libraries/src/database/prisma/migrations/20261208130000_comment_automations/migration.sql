-- Comment automations for Facebook and Instagram: an organization's rules
-- (`Automation`), one row per comment a rule answered or skipped
-- (`AutomationRun`), and the people who asked not to get messages again
-- (`AutomationOptOut`).
--
-- Additive: three new tables, one enum, two nullable columns and one index.
-- Nothing writes to the new tables or columns until automations are switched
-- on with AUTOMATIONS_VERIFY_TOKEN. `Integration.scopes` keeps the permissions
-- a channel granted at connect time, so an automation can tell which actions
-- the channel allows; existing rows stay NULL and read as "the provider's
-- base scopes". `Post.automationId` is a plain column without a foreign key.
--
-- Locks: the two ADD COLUMNs are nullable without a default, so Postgres only
-- changes the catalog and does not rewrite either table. The index on
-- "Integration"("internalId") is a plain CREATE INDEX like the other recent
-- migrations; it holds writes to the channels table for as long as the build
-- takes, which is milliseconds at its size. Generated with
-- `prisma migrate diff`; guarded like the other recent migrations, so a
-- database that already has these from `db push` finds a no-op.

-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'AutomationRunStatus') THEN
    CREATE TYPE "AutomationRunStatus" AS ENUM ('QUEUED', 'SENT', 'SKIPPED', 'FAILED');
  END IF;
END $$;

-- AlterTable
ALTER TABLE "Integration" ADD COLUMN IF NOT EXISTS "scopes" TEXT;

-- AlterTable
ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "automationId" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "Automation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "channels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "activated" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Automation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AutomationRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "postId" TEXT,
    "releaseId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "senderName" TEXT,
    "text" TEXT NOT NULL,
    "status" "AutomationRunStatus" NOT NULL DEFAULT 'QUEUED',
    "reason" TEXT,
    "replyId" TEXT,
    "messageId" TEXT,
    "recipientId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AutomationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AutomationOptOut" (
    "id" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutomationOptOut_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Automation_organizationId_idx" ON "Automation"("organizationId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Automation_deletedAt_idx" ON "Automation"("deletedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AutomationRun_organizationId_status_createdAt_idx" ON "AutomationRun"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AutomationRun_organizationId_senderId_createdAt_idx" ON "AutomationRun"("organizationId", "senderId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AutomationRun_integrationId_status_createdAt_idx" ON "AutomationRun"("integrationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AutomationRun_automationId_senderId_createdAt_idx" ON "AutomationRun"("automationId", "senderId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AutomationRun_platform_accountId_senderId_idx" ON "AutomationRun"("platform", "accountId", "senderId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AutomationRun_platform_accountId_recipientId_idx" ON "AutomationRun"("platform", "accountId", "recipientId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AutomationRun_postId_idx" ON "AutomationRun"("postId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AutomationRun_createdAt_idx" ON "AutomationRun"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AutomationRun_integrationId_eventId_key" ON "AutomationRun"("integrationId", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AutomationRun_automationId_releaseId_senderId_key" ON "AutomationRun"("automationId", "releaseId", "senderId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AutomationOptOut_platform_accountId_senderId_key" ON "AutomationOptOut"("platform", "accountId", "senderId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Integration_internalId_idx" ON "Integration"("internalId");

-- AddForeignKey
ALTER TABLE "Automation" DROP CONSTRAINT IF EXISTS "Automation_organizationId_fkey";
ALTER TABLE "Automation" ADD CONSTRAINT "Automation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRun" DROP CONSTRAINT IF EXISTS "AutomationRun_automationId_fkey";
ALTER TABLE "AutomationRun" ADD CONSTRAINT "AutomationRun_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRun" DROP CONSTRAINT IF EXISTS "AutomationRun_organizationId_fkey";
ALTER TABLE "AutomationRun" ADD CONSTRAINT "AutomationRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
