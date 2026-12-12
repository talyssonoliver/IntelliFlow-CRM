-- IFC-333: enquiry triage. An inbound email from an unknown sender is read by a chain; its class,
-- confidence, one-line reason, model version and the job details a new enquiry states are kept on
-- the email record, with the lead it became and a person's overrule.
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only.
--   * Eleven NEW nullable columns with no default: each ADD COLUMN is a catalog-only change, no
--     existing row is read, copied or rewritten, and every existing record keeps them NULL
--     (NULL = not triaged).
--   * Two indexes on the new columns (plain CREATE INDEX: email_records is small, one tenant's mail).
--   * One trigger is added on "leads" (BEFORE DELETE, clears triage fields on the linked mail, see
--     below); no constraint or RLS policy is created or altered (the existing tenant policy covers
--     the table's new columns).
-- lock_timeout bounds how long a statement waits to acquire its lock.
--
-- Order: apply BEFORE the API and ai-worker that read the columns are deployed (Prisma selects every
-- scalar column of "email_records").
--
-- Recovery plan: forward-only. Operational rollback = deploy the previous API and worker; nothing else
-- reads the columns. A down-migration (DROP INDEX x2, DROP COLUMN x11) loses the stored readings,
-- which a re-run of the triage job rebuilds from the stored mail.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "email_records"
  ADD COLUMN "triageStatus" VARCHAR(12),
  ADD COLUMN "triageClass" VARCHAR(20),
  ADD COLUMN "triageConfidence" DOUBLE PRECISION,
  ADD COLUMN "triageReason" VARCHAR(300),
  ADD COLUMN "triageModel" VARCHAR(60),
  ADD COLUMN "triageExtracted" JSONB,
  ADD COLUMN "triagedAt" TIMESTAMP(3),
  ADD COLUMN "triageLeadId" TEXT,
  ADD COLUMN "triageOverrideClass" VARCHAR(20),
  ADD COLUMN "triageOverriddenBy" TEXT,
  ADD COLUMN "triageOverriddenAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "email_records_tenantId_triageStatus_createdAt_idx" ON "email_records"("tenantId", "triageStatus", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "email_records_tenantId_triageLeadId_idx" ON "email_records"("tenantId", "triageLeadId");

-- Erasure: what the AI read from a mail (job details, class, reason) is personal data about the
-- sender. The DSAR erasure clears it with the mail (subject-communications.ts). This trigger covers
-- every other way a lead goes (single delete, bulk delete, cascade): the mail it was made from is
-- put back to "not triaged" with all triage fields cleared, so nothing dangles and nothing can
-- make the lead again. Tenant scoped by the lead's own tenant.
CREATE OR REPLACE FUNCTION email_records_clear_triage_on_lead_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE email_records SET
    "triageStatus" = NULL, "triageClass" = NULL, "triageConfidence" = NULL,
    "triageReason" = NULL, "triageModel" = NULL, "triageExtracted" = NULL, "triagedAt" = NULL,
    "triageLeadId" = NULL, "triageOverrideClass" = NULL, "triageOverriddenBy" = NULL,
    "triageOverriddenAt" = NULL
  WHERE "tenantId" = OLD."tenantId" AND "triageLeadId" = OLD.id;
  RETURN OLD;
END $$;

CREATE TRIGGER leads_clear_email_triage_on_delete
  BEFORE DELETE ON "leads"
  FOR EACH ROW EXECUTE FUNCTION email_records_clear_triage_on_lead_delete();
