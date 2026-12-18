-- INT-02 / INT-03 (ADR-090), review round 8: one ownership number for the calendar connection.
--
-- `generation` moves on every connect, reconnect, disconnect and account switch, in the same transaction
-- that changes the credential or the status. A sync round reads it once, when it claims the connection,
-- and every write it makes (appointments, links, cursor) is made only while the number is still the one
-- it read. Replaces the lease and credential-version checks that each guarded one write only.
--
-- Class A (additive): a NOT NULL column with a constant default is a metadata-only change on
-- PostgreSQL 11+, so the table is not rewritten and no long lock is held.
--
-- Recovery plan: forward-only and reversible without data loss: ALTER TABLE "calendar_connections" DROP
-- COLUMN "generation" (the API of the previous release ignores the column).
--
-- Merged, NOT applied: production applies only through the gated `prisma migrate deploy` workflow.

SET lock_timeout = '10s';

ALTER TABLE "calendar_connections" ADD COLUMN "generation" INTEGER NOT NULL DEFAULT 0;
