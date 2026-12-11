CREATE TABLE "FastrrWebhookReceipt" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "shapeJson" TEXT NOT NULL,
    "payloadBytes" INTEGER NOT NULL,
    "deliveries" INTEGER NOT NULL DEFAULT 1,
    "firstReceivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastReceivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "FastrrWebhookReceipt_shop_source_lastReceivedAt_idx" ON "FastrrWebhookReceipt"("shop", "source", "lastReceivedAt");
