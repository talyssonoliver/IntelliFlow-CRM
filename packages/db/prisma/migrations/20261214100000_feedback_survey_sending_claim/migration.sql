-- Customer feedback surveys: a send is claimed before it is confirmed (MVP-012).
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only. One nullable column is
-- added to "feedback_surveys"; no row is read, rewritten or deleted and no existing column, index,
-- constraint or RLS policy is touched.
--   "sendingAt": set when a survey row is claimed for a send. The row stays PENDING with no "sentAt"
--     until the mail provider accepts the message, then it becomes SENT. A claim that was never
--     confirmed (a crash between the two steps) is stale after ten minutes and is ignored by the
--     30-day throttle and by every response-rate count, which only read "sentAt".
--
-- Recovery plan: forward-only; an unused nullable column changes nothing. A down-migration
-- (DROP COLUMN) is Class C, human-only, never autonomous. Production applies only through the gated
-- `prisma migrate deploy` workflow, after the owner's yes.

-- AlterTable
ALTER TABLE "feedback_surveys" ADD COLUMN "sendingAt" TIMESTAMP(3);
