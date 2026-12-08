-- When the platform confirmed a publish (upstream ec6dddc51). Set by
-- PostsRepository.updatePost, the one write that marks a post PUBLISHED;
-- publishDate stays the time it was due. A repeat post holds its latest
-- occurrence, thread children their own time.
--
-- One nullable column and no backfill: posts published before it stay NULL.
-- Adding a nullable column without a default is a catalog change only, so the
-- Post table is not rewritten.
-- Generated with `prisma migrate diff`; guarded like the other recent
-- migrations, so a database that already has it from `db push` finds a no-op.

-- AlterTable
ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "publishedAt" TIMESTAMP(3);
