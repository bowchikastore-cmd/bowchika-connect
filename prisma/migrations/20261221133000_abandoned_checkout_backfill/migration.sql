-- AlterTable
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "backfillCursor" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "backfillCompletedAt" DATETIME;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "backfillSyncedCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "dedupeCursorId" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "dedupeCompletedAt" DATETIME;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "dedupeMergedCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN "dedupeEnrichedCount" INTEGER NOT NULL DEFAULT 0;
