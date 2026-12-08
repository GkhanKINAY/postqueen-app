-- Whether one of our generators made a media row (AI image, AI video, the post
-- generator's pictures). Set when the generator saves the file; attaching such
-- media ticks the platform's "Made with AI" label in the composer, and a post
-- made over MCP or the public API carries it unless the caller set it.
--
-- One nullable column and no backfill: media saved before it stays NULL and
-- reads as not made by us. Adding a nullable column without a default is a
-- catalog change only, so the Media table is not rewritten.
-- Generated with `prisma migrate diff`; guarded like the other recent
-- migrations, so a database that already has it from `db push` finds a no-op.

-- AlterTable
ALTER TABLE "Media" ADD COLUMN IF NOT EXISTS "aiGenerated" BOOLEAN;
