-- When someone first showed they read an account's inbox. A sign-in that
-- proves the inbox of an account nobody has proven yet removes what someone
-- else could have set on it (UsersService.proveEmail).
--
-- One nullable column without a default, a catalog change only, so the User
-- table is not rewritten. Guarded like the other recent migrations, so a
-- database that already has it from `db push` finds a no-op.

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP(3);

-- Backfill: every account that exists now counts as proven since it was
-- made, so nothing changes for anyone who has an account today. Only an
-- account made after this, which waits on its activation link, can be one
-- nobody has proven. Only rows still unset, so no proof is ever moved.
UPDATE "User"
SET "emailVerifiedAt" = "createdAt"
WHERE "emailVerifiedAt" IS NULL;
