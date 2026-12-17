-- PG-079: forecast snapshots (what the forecast said each day) and manual forecast adjustments.
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only. Two NEW tables; no
-- existing table, column, row, index or constraint is touched.
--
-- Why: forecast accuracy was a back-test of a pro-rata split, not forecast against actual. The
-- events-worker now stores a snapshot per tenant (and per owner with open deals) per month per day;
-- the accuracy tracker compares it with what was won once the month closes. Adjustments are a
-- manager's override of a month's forecast, kept as history.
--
-- Uniqueness: (tenantId, period, ownerId, snapshotDay) cannot cover the tenant-wide row because a
-- NULL owner never collides in a regular unique index, so a second PARTIAL unique index covers
-- WHERE "ownerId" IS NULL. Both back `INSERT ... ON CONFLICT DO NOTHING` (idempotent per day).
--
-- Order: apply BEFORE the events-worker and API that read or write them are deployed.
--
-- Recovery plan: roll the application back first, then drop the two tables (nothing else depends
-- on them). Production applies only through the gated `prisma migrate deploy` workflow.

-- CreateTable
CREATE TABLE "forecast_snapshots" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "period" DATE NOT NULL,
    "ownerId" TEXT,
    "snapshotDay" DATE NOT NULL,
    "forecastValue" DECIMAL(15,2) NOT NULL,
    "committedValue" DECIMAL(15,2) NOT NULL,
    "openDealCount" INTEGER NOT NULL,
    "methodVersion" VARCHAR(40) NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "forecast_snapshots_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "forecast_snapshots_period_first_of_month" CHECK (EXTRACT(DAY FROM "period") = 1),
    CONSTRAINT "forecast_snapshots_values_nonnegative" CHECK ("forecastValue" >= 0 AND "committedValue" >= 0 AND "openDealCount" >= 0)
);

-- CreateTable
CREATE TABLE "forecast_adjustments" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "period" DATE NOT NULL,
    "adjustedValue" DECIMAL(15,2) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "forecast_adjustments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "forecast_adjustments_period_first_of_month" CHECK (EXTRACT(DAY FROM "period") = 1),
    CONSTRAINT "forecast_adjustments_value_nonnegative" CHECK ("adjustedValue" >= 0),
    CONSTRAINT "forecast_adjustments_reason_not_blank" CHECK (length(btrim("reason")) > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "forecast_snapshots_tenantId_period_ownerId_snapshotDay_key" ON "forecast_snapshots"("tenantId", "period", "ownerId", "snapshotDay");

-- CreateIndex (SQL-only: Prisma cannot express a partial unique index)
CREATE UNIQUE INDEX "forecast_snapshots_tenant_wide_day_key" ON "forecast_snapshots"("tenantId", "period", "snapshotDay") WHERE "ownerId" IS NULL;

-- CreateIndex
CREATE INDEX "forecast_snapshots_tenantId_period_snapshotDay_idx" ON "forecast_snapshots"("tenantId", "period", "snapshotDay");

-- CreateIndex
CREATE INDEX "forecast_adjustments_tenantId_period_createdAt_idx" ON "forecast_adjustments"("tenantId", "period", "createdAt");

-- AddForeignKey
ALTER TABLE "forecast_snapshots" ADD CONSTRAINT "forecast_snapshots_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "forecast_adjustments" ADD CONSTRAINT "forecast_adjustments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security (defence in depth; shape of 20261208100000_deal_release_records). ENABLE only,
-- never FORCE: the explicit tenantId in every query remains the application-level boundary.
ALTER TABLE "forecast_snapshots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "forecast_adjustments" ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "forecast_snapshots_tenant_isolation" ON "forecast_snapshots"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "forecast_adjustments_tenant_isolation" ON "forecast_adjustments"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
