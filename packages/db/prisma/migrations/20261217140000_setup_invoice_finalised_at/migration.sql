-- LAOS RUL018-WP-I-1: the invoice id is now stored before finalisation, so finalisation is recorded.
-- Additive: one nullable column. Ids stored until now were stored after finalisation.
-- Recovery plan: ALTER TABLE "setup_instalments" DROP COLUMN "invoiceFinalizedAt";

ALTER TABLE "setup_instalments" ADD COLUMN "invoiceFinalizedAt" TIMESTAMP(3);
UPDATE "setup_instalments" SET "invoiceFinalizedAt" = "updatedAt" WHERE "stripeInvoiceId" IS NOT NULL;
