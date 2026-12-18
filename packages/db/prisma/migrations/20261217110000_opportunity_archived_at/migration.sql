-- PG-074: a deal can be archived (hidden from lists, pipeline and forecast) without being trashed.
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only.
--   * One NEW nullable column with no default, so ADD COLUMN is a catalog-only change: no existing
--     row is read or rewritten, and every existing deal keeps archivedAt NULL (NULL = live).
--   * One index on the new column; CREATE INDEX IF NOT EXISTS is safe to re-run.
-- lock_timeout bounds how long the statement waits to acquire its lock.
--
-- Order: apply this migration BEFORE the API that reads the column is deployed. Prisma selects every
-- scalar column of "opportunities", so an API built from this schema fails on a database without it.
--
-- Recovery plan: forward-only. Operational rollback = deploy the previous API; nothing else reads the
-- column. A down-migration (DROP INDEX, DROP COLUMN) loses which deals were archived; unarchiving them
-- first from the deal page is the lossless way back.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "opportunities" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "opportunities_archivedAt_idx" ON "opportunities"("archivedAt");
