-- PG-074: a revision that counts archive state changes, so archive and unarchive can match the exact
-- archive they read (two archives can share one millisecond timestamp).
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only.
--   * One NEW NOT NULL column with a constant default. On PostgreSQL 11+ ADD COLUMN with a constant
--     default is a catalog-only change: no existing row is rewritten, every deal reads 0.
-- lock_timeout bounds how long the statement waits to acquire its lock.
--
-- Order: apply this migration BEFORE the API that reads the column is deployed. Prisma selects every
-- scalar column of "opportunities", so an API built from this schema fails on a database without it.
--
-- Recovery plan: forward-only. Operational rollback = deploy the previous API; nothing else reads the
-- column. A down-migration (DROP COLUMN) loses only the revision counter, which restarts at 0.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "opportunities" ADD COLUMN IF NOT EXISTS "archiveRevision" INTEGER NOT NULL DEFAULT 0;
