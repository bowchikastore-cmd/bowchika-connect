-- AlterTable
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "backfillCursor" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "backfillCompletedAt" TIMESTAMP(3);
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "backfillSyncedCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "dedupeCursorId" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "dedupeCompletedAt" TIMESTAMP(3);
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "dedupeMergedCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ShopifyAbandonedCheckoutSyncState" ADD COLUMN IF NOT EXISTS "dedupeEnrichedCount" INTEGER NOT NULL DEFAULT 0;
