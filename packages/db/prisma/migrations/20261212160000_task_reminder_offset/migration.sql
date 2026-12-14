-- PG-081: an optional per-task reminder offset.
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only.
--   * One NEW nullable column with no default: ADD COLUMN is a catalog-only change, no existing row
--     is read, copied or rewritten. Every existing task keeps NULL = "use the tenant default"
--     (TaskSettings.reminderDefaults), so existing tasks behave as the tenant already configured.
--   * One CHECK keeping a stored offset in 0..40320 (0 = off, otherwise minutes, at most 28 days).
--     It is added NOT VALID (no table scan under the lock) and validated afterwards, which only
--     takes a SHARE UPDATE EXCLUSIVE lock, so reads and writes continue.
--   * No index, trigger or RLS policy is created or altered: "tasks" keeps its existing policies.
-- lock_timeout bounds how long the statements wait to acquire their lock.
--
-- Order: apply this migration BEFORE the API/worker that reads the column is deployed. Prisma
-- selects every scalar column of "tasks", so an API built from this schema fails without it.
--
-- Recovery plan: forward-only. Operational rollback = deploy the previous API and worker; nothing
-- else reads the column. A down-migration (DROP COLUMN) loses only the per-task choices.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "reminderMinutesBefore" INTEGER;

ALTER TABLE "tasks"
  ADD CONSTRAINT "tasks_reminderMinutesBefore_range"
  CHECK ("reminderMinutesBefore" IS NULL OR ("reminderMinutesBefore" >= 0 AND "reminderMinutesBefore" <= 40320))
  NOT VALID;

ALTER TABLE "tasks" VALIDATE CONSTRAINT "tasks_reminderMinutesBefore_range";
