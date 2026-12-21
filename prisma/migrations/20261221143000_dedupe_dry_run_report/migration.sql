-- AlterTable
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "dedupeDryRunAt" DATETIME;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "dedupeDryRunReviewedAt" DATETIME;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "dedupeDryRunReviewedBy" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "dedupeDryRunReportJson" TEXT;
