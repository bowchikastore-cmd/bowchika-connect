-- AlterTable
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "dedupeDryRunAt" TIMESTAMP(3);
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "dedupeDryRunReviewedAt" TIMESTAMP(3);
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "dedupeDryRunReviewedBy" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "dedupeDryRunReportJson" TEXT;
