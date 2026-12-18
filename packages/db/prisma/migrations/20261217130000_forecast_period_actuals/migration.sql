-- PG-074: freeze what each closed month won, so a later archive, unarchive or edit of a deal never
-- changes a month that forecast accuracy has already scored (owner ruling 2026-12-17).
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only. One NEW table; no
-- existing table, column, row, index or constraint is touched.
--
-- Why: accuracy compared stored forecasts with the deals' CURRENT state. Archiving a won deal after
-- its month (and later restoring it) moved that month's actual. The events-worker now writes one row
-- per tenant per closed month, the first run after the month ends, and accuracy reads only that row.
--
-- Idempotent: UNIQUE (tenantId, period) plus `INSERT ... ON CONFLICT DO NOTHING` (Prisma
-- `skipDuplicates`), so a row is written once and never updated.
--
-- Order: apply BEFORE the events-worker and API that read or write it are deployed.
--
-- Recovery plan: roll the application back first, then drop the table (nothing depends on it).
-- Production applies only through the gated `prisma migrate deploy` workflow.

-- CreateTable
CREATE TABLE "forecast_period_actuals" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "period" DATE NOT NULL,
    "actualValue" DECIMAL(15,2) NOT NULL,
    "wonDealCount" INTEGER NOT NULL,
    "wins" JSONB NOT NULL,
    "frozenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "forecast_period_actuals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "forecast_period_actuals_period_first_of_month" CHECK (EXTRACT(DAY FROM "period") = 1),
    CONSTRAINT "forecast_period_actuals_values_nonnegative" CHECK ("actualValue" >= 0 AND "wonDealCount" >= 0),
    CONSTRAINT "forecast_period_actuals_wins_is_array" CHECK (jsonb_typeof("wins") = 'array')
);

-- CreateIndex
CREATE UNIQUE INDEX "forecast_period_actuals_tenantId_period_key" ON "forecast_period_actuals"("tenantId", "period");

-- AddForeignKey
ALTER TABLE "forecast_period_actuals" ADD CONSTRAINT "forecast_period_actuals_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security (defence in depth; shape of 20261212170000_forecast_snapshots). ENABLE only,
-- never FORCE: the explicit tenantId in every query remains the application-level boundary.
ALTER TABLE "forecast_period_actuals" ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "forecast_period_actuals_tenant_isolation" ON "forecast_period_actuals"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
