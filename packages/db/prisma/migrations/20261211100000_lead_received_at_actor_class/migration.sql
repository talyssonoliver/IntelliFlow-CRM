-- LAOS WP-W1-03: the lead row holds the time the enquiry was received and who made it.
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only.
--   * Three NEW nullable columns with no default, so each ADD COLUMN is a catalog-only change: no
--     existing row is read, copied or rewritten, and every existing lead keeps all three NULL
--     (NULL = stored before the column).
--   * No index, constraint, trigger or RLS policy is created or altered.
-- lock_timeout bounds how long the statement waits to acquire its lock.
--
-- Order: apply this migration BEFORE the API that reads the columns is deployed. Prisma selects every
-- scalar column of "leads", so an API built from this schema fails on a database without them.
--
-- Recovery plan: forward-only. Operational rollback = deploy the previous API; nothing else reads the
-- columns. A down-migration (DROP COLUMN x3) loses the stored values, which the sources can resend.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "leads" ADD COLUMN "receivedAt" TIMESTAMP(3),
ADD COLUMN "actorClass" TEXT,
ADD COLUMN "actorReason" TEXT;
