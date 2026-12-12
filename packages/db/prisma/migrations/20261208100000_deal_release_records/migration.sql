-- LAOS WP-W1-05: the record behind the deal release gate (acceptance, contract, deposit and the
-- owner-only start-unpaid approval id).
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md): additive only. One NEW table; no
-- existing table, column, row, index or constraint is touched.
--
-- Why: a won deal released the client portal with no signature or deposit check. The events-worker
-- now reads this row and holds the release until the facts are recorded. A deal with no row is
-- held (fails closed).
--
-- Order: apply BEFORE the events-worker and API that read it are deployed.
--
-- Recovery plan: roll the application back first, then drop table "deal_releases" (nothing else
-- depends on it). Production applies only through the gated `prisma migrate deploy` workflow.

-- CreateTable
CREATE TABLE "deal_releases" (
    "id" TEXT NOT NULL,
    "acceptanceRef" TEXT,
    "proposalVersion" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "contractDocumentRef" TEXT,
    "termsVersion" TEXT,
    "clientSignedAt" TIMESTAMP(3),
    "countersignedAt" TIMESTAMP(3),
    "depositInvoiceRef" TEXT,
    "depositPaymentRef" TEXT,
    "depositAmountCents" INTEGER,
    "depositConfirmedAt" TIMESTAMP(3),
    "startUnpaidApprovalId" TEXT,
    "startUnpaidApprovedById" TEXT,
    "startUnpaidApprovedAt" TIMESTAMP(3),
    "blockedReason" TEXT,
    "releasedAt" TIMESTAMP(3),
    "releaseBasis" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,

    CONSTRAINT "deal_releases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "deal_releases_opportunityId_key" ON "deal_releases"("opportunityId");

-- CreateIndex
CREATE INDEX "deal_releases_tenantId_idx" ON "deal_releases"("tenantId");

-- AddForeignKey
ALTER TABLE "deal_releases" ADD CONSTRAINT "deal_releases_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "opportunities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deal_releases" ADD CONSTRAINT "deal_releases_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security (defence in depth; shape of 20261127110000_waiting_dismissals). ENABLE only,
-- never FORCE: the explicit tenantId in every query remains the application-level boundary.
ALTER TABLE "deal_releases" ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "deal_releases_tenant_isolation" ON "deal_releases"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
