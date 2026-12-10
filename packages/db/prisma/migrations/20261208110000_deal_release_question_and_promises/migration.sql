-- LAOS WP-W1-05: open acceptance question and promises on the deal release record.
-- Additive: two nullable columns.
-- Recovery plan: ALTER TABLE "deal_releases" DROP COLUMN "acceptanceQuestion", DROP COLUMN "promises";

ALTER TABLE "deal_releases" ADD COLUMN "acceptanceQuestion" TEXT;
ALTER TABLE "deal_releases" ADD COLUMN "promises" JSONB;
