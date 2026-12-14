CREATE TABLE "ShopifyLifecycleReceipt" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "shop" TEXT NOT NULL,
  "deliveryId" TEXT NOT NULL,
  "eventId" TEXT,
  "topic" TEXT NOT NULL,
  "orderId" TEXT,
  "fulfillmentId" TEXT,
  "trigger" TEXT,
  "reportedStatus" TEXT,
  "hasTracking" BOOLEAN NOT NULL DEFAULT false,
  "triggeredAt" TIMESTAMP(3),
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ShopifyLifecycleReceipt_shop_deliveryId_key" ON "ShopifyLifecycleReceipt"("shop", "deliveryId");
CREATE INDEX "ShopifyLifecycleReceipt_shop_receivedAt_idx" ON "ShopifyLifecycleReceipt"("shop", "receivedAt");
CREATE INDEX "ShopifyLifecycleReceipt_shop_eventId_idx" ON "ShopifyLifecycleReceipt"("shop", "eventId");
