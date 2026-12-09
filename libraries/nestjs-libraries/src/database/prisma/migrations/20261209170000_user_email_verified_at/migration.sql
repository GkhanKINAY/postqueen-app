-- When someone first showed they read an account's inbox. A sign-in that
-- proves the inbox of an account nobody has proven yet removes what someone
-- else could have set on it (UsersService.proveEmail).
--
-- Proven unless written otherwise: the default marks every row that exists
-- when the column is added, so nothing changes for anyone who has an account
-- today, and an install that applies the schema with `db push` gets the same.
-- Only an email+password sign-up is written null (createOrgAndUser), until
-- its activation link or a proving sign-in. A default that is not volatile is
-- worked out once and kept in the catalog, so the User table is not rewritten.
-- Guarded like the other recent migrations, so a database that already has
-- it from `db push` finds a no-op.

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP;

-- Rows a column added earlier without the default left empty count as proven
-- since they were made. Only rows still unset, so no proof is ever moved.
UPDATE "User"
SET "emailVerifiedAt" = "createdAt"
WHERE "emailVerifiedAt" IS NULL;
