-- AlterTable
ALTER TABLE "ShopifyLifecycleReceipt" ADD COLUMN "trackingSignature" TEXT;

-- CreateTable
CREATE TABLE "ShopifyShipmentSyncState" (
    "shop" TEXT NOT NULL PRIMARY KEY,
    "cursor" TEXT,
    "windowSince" DATETIME,
    "leaseToken" TEXT,
    "leaseExpiresAt" DATETIME,
    "consecutiveErrors" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME,
    "lastError" TEXT,
    "lastRunAt" DATETIME,
    "lastCompletedAt" DATETIME
);
