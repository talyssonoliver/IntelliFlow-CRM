-- PG-074: remember when a deal was archived and when it was restored, so a count of the deals open on
-- a past date does not change when a deal is later unarchived (Opportunity.archivedAt is cleared on
-- unarchive and holds only the current state).
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only. One NEW table; no
-- existing table, column, row, index or constraint is touched. Deals archived before this table
-- existed have no row: they are read from Opportunity.archivedAt as before, and a deal restored
-- before it existed has no history to recover.
--
-- Order: apply BEFORE the API that reads or writes it is deployed.
--
-- Recovery plan: roll the application back first, then drop the table (nothing depends on it).
-- Production applies only through the gated `prisma migrate deploy` workflow.

-- CreateTable
CREATE TABLE "opportunity_archive_periods" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "archivedAt" TIMESTAMP(3) NOT NULL,
    "unarchivedAt" TIMESTAMP(3),

    CONSTRAINT "opportunity_archive_periods_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "opportunity_archive_periods_restored_after_archived" CHECK ("unarchivedAt" IS NULL OR "unarchivedAt" >= "archivedAt")
);

-- CreateIndex
CREATE INDEX "opportunity_archive_periods_opportunityId_idx" ON "opportunity_archive_periods"("opportunityId");

-- CreateIndex
CREATE INDEX "opportunity_archive_periods_tenantId_archivedAt_idx" ON "opportunity_archive_periods"("tenantId", "archivedAt");

-- AddForeignKey
ALTER TABLE "opportunity_archive_periods" ADD CONSTRAINT "opportunity_archive_periods_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "opportunity_archive_periods" ADD CONSTRAINT "opportunity_archive_periods_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "opportunities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security (defence in depth; shape of 20261217130000_forecast_period_actuals). ENABLE only,
-- never FORCE: the explicit tenantId in every query remains the application-level boundary.
ALTER TABLE "opportunity_archive_periods" ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "opportunity_archive_periods_tenant_isolation" ON "opportunity_archive_periods"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;