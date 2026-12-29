-- Which card pays for a plan from now on is decided after it was bought, and that can fail. The time
-- says that it is done. Additive: older code ignores the column, and what it settles is looked at once.
ALTER TABLE "billing_checkout_attempts" ADD COLUMN "cardSettledAt" TIMESTAMP(3);

-- What was bought before is as the customer left it, so nothing decides it again.
UPDATE "billing_checkout_attempts" SET "cardSettledAt" = "settledAt" WHERE "state" = 'SETTLED';
