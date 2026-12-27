-- Who changes something at Stripe for one Stripe customer: their cards, and what pays for every
-- workspace they pay for. Additive: nothing existing changes, and older code ignores the table.
-- With time zone, as only the database's own clock is ever written or compared here.
CREATE TABLE "billing_customer_locks" (
    "stripeCustomerId" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "heldUntil" TIMESTAMPTZ(3) NOT NULL,
    "askedAt" TIMESTAMPTZ(3),

    CONSTRAINT "billing_customer_locks_pkey" PRIMARY KEY ("stripeCustomerId")
);

-- Only the server reads or writes it: row security with no policy, as for billing_checkout_attempts.
ALTER TABLE "billing_customer_locks" ENABLE ROW LEVEL SECURITY;