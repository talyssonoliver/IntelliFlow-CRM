-- LAOS RUL018-WP-I-1: the owner authorises each setup-fee invoice once (RUL-018 D3).
-- Additive: six nullable columns.
-- Recovery plan: ALTER TABLE "setup_instalments" DROP COLUMN "authorisedById", DROP COLUMN "authorisedAt", DROP COLUMN "authorisedAmountCents", DROP COLUMN "authorisedCurrency", DROP COLUMN "authorisedCustomerEmail", DROP COLUMN "authorisedCustomerId";

ALTER TABLE "setup_instalments" ADD COLUMN "authorisedById" TEXT;
ALTER TABLE "setup_instalments" ADD COLUMN "authorisedAt" TIMESTAMP(3);
ALTER TABLE "setup_instalments" ADD COLUMN "authorisedAmountCents" INTEGER;
ALTER TABLE "setup_instalments" ADD COLUMN "authorisedCurrency" TEXT;
ALTER TABLE "setup_instalments" ADD COLUMN "authorisedCustomerEmail" TEXT;
ALTER TABLE "setup_instalments" ADD COLUMN "authorisedCustomerId" TEXT;
