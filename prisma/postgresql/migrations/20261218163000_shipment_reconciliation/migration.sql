-- AlterTable
ALTER TABLE "ShopifyLifecycleReceipt" ADD COLUMN IF NOT EXISTS "trackingSignature" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "ShopifyShipmentSyncState" (
    "shop" TEXT NOT NULL,
    "cursor" TEXT,
    "windowSince" TIMESTAMP(3),
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "consecutiveErrors" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastRunAt" TIMESTAMP(3),
    "lastCompletedAt" TIMESTAMP(3),

    CONSTRAINT "ShopifyShipmentSyncState_pkey" PRIMARY KEY ("shop")
);
