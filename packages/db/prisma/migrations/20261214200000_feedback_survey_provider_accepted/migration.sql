-- Customer feedback surveys: record that the mail provider accepted a message (MVP-012).
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only. One nullable column is
-- added to "feedback_surveys"; no row is read, rewritten or deleted and no existing column, index,
-- constraint or RLS policy is touched.
--   "providerAcceptedAt": written in its own statement as soon as the provider accepts the email,
--     before the row is confirmed SENT. It counts toward the 30-day throttle and is never swept, so
--     a failed confirm cannot let a second survey go to the same contact.
--
-- Recovery plan: forward-only; an unused nullable column changes nothing. A down-migration
-- (DROP COLUMN) is Class C, human-only, never autonomous. Production applies only through the gated
-- `prisma migrate deploy` workflow, after the owner's yes.

-- AlterTable
ALTER TABLE "feedback_surveys" ADD COLUMN "providerAcceptedAt" TIMESTAMP(3);
