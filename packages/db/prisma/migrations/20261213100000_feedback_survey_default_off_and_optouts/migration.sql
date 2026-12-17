-- Customer feedback surveys: off until a tenant enables them, and an unsubscribe list (MVP-012).
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only. One nullable column is
-- added to "feedback_surveys", one NEW table "feedback_survey_optouts" is created, and the DEFAULT of
-- the two switch columns in "feedback_survey_settings" changes from true to false. No row is read,
-- rewritten or deleted; no existing constraint or RLS policy is touched. The previous migration
-- (20261212130000_feedback_survey_tokens) is unchanged.
--   "feedback_survey_settings" defaults: a row written from now on starts with both switches OFF
--     (owner ruling: surveys stay off until a tenant enables them). A tenant with no row is OFF in the
--     application too. Rows already saved keep what the admin chose.
--   "feedback_surveys"."unsubscribeTokenHash": SHA-256 hex of the token in the email's unsubscribe link
--     (the token itself is never stored). Unique; NULL in every existing row, so the index is instant.
--   "feedback_survey_optouts": one row per (tenant, lower-cased address) that used the link.
--
-- Recovery plan: forward-only; an unused column and an empty table change nothing. A down-migration
-- (DROP COLUMN / DROP TABLE / SET DEFAULT true) is Class C, human-only, never autonomous. Production
-- applies only through the gated `prisma migrate deploy` workflow, after the owner's yes.

-- AlterTable
ALTER TABLE "feedback_survey_settings"
  ALTER COLUMN "autoSendOnDealWon" SET DEFAULT false,
  ALTER COLUMN "autoSendOnTicketResolved" SET DEFAULT false;

-- AlterTable
ALTER TABLE "feedback_surveys" ADD COLUMN "unsubscribeTokenHash" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "feedback_surveys_unsubscribeTokenHash_key" ON "feedback_surveys"("unsubscribeTokenHash");

-- CreateTable
CREATE TABLE "feedback_survey_optouts" (
    "id" TEXT NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "tenantId" TEXT NOT NULL,

    CONSTRAINT "feedback_survey_optouts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "feedback_survey_optouts_email_check"
        CHECK ("email" = lower(btrim("email")) AND position('@' IN "email") > 1)
);

-- CreateIndex
CREATE UNIQUE INDEX "feedback_survey_optouts_tenantId_email_key" ON "feedback_survey_optouts"("tenantId", "email");

-- AddForeignKey
ALTER TABLE "feedback_survey_optouts" ADD CONSTRAINT "feedback_survey_optouts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Tenant isolation, same shape as "feedback_survey_settings".
ALTER TABLE "feedback_survey_optouts" ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_feedback_survey_optouts ON "feedback_survey_optouts"
  FOR ALL USING ("tenantId" = get_current_tenant_id());
