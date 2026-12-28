-- One attempt to buy a workspace's plan, written before Stripe is asked. Additive: nothing existing
-- changes, and older code ignores the table.
CREATE TYPE "BillingCheckoutAttemptState" AS ENUM ('ASKING', 'SETTLED', 'FAILED');

CREATE TABLE "billing_checkout_attempts" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "stripeCustomerId" TEXT NOT NULL,
    "request" TEXT NOT NULL,
    "state" "BillingCheckoutAttemptState" NOT NULL DEFAULT 'ASKING',
    "stripeSubscriptionId" TEXT,
    "workedOnUntil" TIMESTAMP(3) NOT NULL,
    "askedAt" TIMESTAMP(3),
    "stripeFailedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "billing_checkout_attempts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "billing_checkout_attempts_tenantId_createdAt_idx" ON "billing_checkout_attempts"("tenantId", "createdAt");

-- The open attempt is the workspace's lock (Prisma cannot express a partial index; do not drop it).
CREATE UNIQUE INDEX "billing_checkout_attempts_one_open_key" ON "billing_checkout_attempts"("tenantId") WHERE "state" = 'ASKING';

ALTER TABLE "billing_checkout_attempts" ADD CONSTRAINT "billing_checkout_attempts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Only the server reads or writes it: row security with no policy, as for stripe_subscriptions.
ALTER TABLE "billing_checkout_attempts" ENABLE ROW LEVEL SECURITY;
