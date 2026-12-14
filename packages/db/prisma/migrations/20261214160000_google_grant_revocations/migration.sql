-- INT-02 (round 10): pending revocations of a Google grant.
--
-- Class A (ADR-069), purely additive: ONE NEW table, with its constraints, indexes and row-level
-- security policy. Nothing existing is changed or rewritten.
--
-- A Google revoke ends the whole grant of a user and app, in every tenant, and cannot be undone or
-- cancelled once sent. No request path sends it any more: a disconnect records a row here and a
-- background job gives the grant back later, after checking under the grant lock that nothing holds
-- it. "refreshToken" is the token to revoke (field-encrypted, like every credential).
--
-- Recovery plan: forward-only; DROP TABLE "google_grant_revocations" is Class C (human only). With the
-- table empty, nothing is ever revoked, which is the safe state.

SET lock_timeout = '30s';

CREATE TABLE "google_grant_revocations" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "providerAccountId" VARCHAR(255),
    "accountAddress" VARCHAR(320),
    "refreshToken" TEXT NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'PENDING',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),

    CONSTRAINT "google_grant_revocations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "google_grant_revocations_status_check" CHECK ("status" IN ('PENDING', 'REVOKING')),
    CONSTRAINT "google_grant_revocations_account_check"
        CHECK ("providerAccountId" IS NOT NULL OR "accountAddress" IS NOT NULL)
);

CREATE INDEX "google_grant_revocations_status_requestedAt_idx" ON "google_grant_revocations"("status", "requestedAt");
CREATE INDEX "google_grant_revocations_providerAccountId_idx" ON "google_grant_revocations"("providerAccountId");
CREATE INDEX "google_grant_revocations_accountAddress_idx" ON "google_grant_revocations"("accountAddress");

ALTER TABLE "google_grant_revocations" ADD CONSTRAINT "google_grant_revocations_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "google_grant_revocations" ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "google_grant_revocations_tenant_isolation" ON "google_grant_revocations"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

RESET lock_timeout;
