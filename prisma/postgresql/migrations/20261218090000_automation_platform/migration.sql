ALTER TABLE "ShopifySyncJob" ADD COLUMN "abandonedCheckoutSyncedAt" TIMESTAMP(3);

ALTER TABLE "AutomationWorkflowDraft" ADD COLUMN "testPausedAt" TIMESTAMP(3);
ALTER TABLE "AutomationWorkflowDraft" ADD COLUMN "livePausedAt" TIMESTAMP(3);
ALTER TABLE "AutomationWorkflowDraft" ADD COLUMN "category" TEXT NOT NULL DEFAULT 'TRANSACTIONAL';
ALTER TABLE "AutomationWorkflowDraft" ADD COLUMN "conditionsJson" TEXT NOT NULL DEFAULT '{}';

ALTER TABLE "ShopifyLifecycleReceipt" ADD COLUMN "checkoutId" TEXT;
ALTER TABLE "ShopifyLifecycleReceipt" ADD COLUMN "shipmentStatus" TEXT;

ALTER TABLE "AutomationTestJob" ADD COLUMN "subjectId" TEXT;
ALTER TABLE "AutomationTestJob" ADD COLUMN "checkoutId" TEXT;
ALTER TABLE "AutomationTestJob" ADD COLUMN "customerId" TEXT;
ALTER TABLE "AutomationTestJob" ADD COLUMN "recipientPhone" TEXT;
ALTER TABLE "AutomationTestJob" ADD COLUMN "recipientName" TEXT;
ALTER TABLE "AutomationTestJob" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "AutomationTestJob" ADD COLUMN "nextAttemptAt" TIMESTAMP(3);

CREATE INDEX "AutomationTestJob_shop_workflowId_status_idx" ON "AutomationTestJob"("shop", "workflowId", "status");
CREATE INDEX "AutomationTestJob_shop_customerId_status_idx" ON "AutomationTestJob"("shop", "customerId", "status");
CREATE INDEX "AutomationTestJob_shop_checkoutId_status_idx" ON "AutomationTestJob"("shop", "checkoutId", "status");

CREATE TABLE "ShopifyAbandonedCheckoutMirror" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "checkoutToken" TEXT,
    "customerId" TEXT,
    "customerEmail" TEXT,
    "customerPhone" TEXT,
    "customerName" TEXT,
    "abandonedCheckoutUrl" TEXT,
    "totalPrice" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "currencyCode" TEXT NOT NULL DEFAULT 'INR',
    "lineItemsJson" TEXT NOT NULL DEFAULT '[]',
    "completedAt" TIMESTAMP(3),
    "createdAtShopify" TIMESTAMP(3),
    "updatedAtShopify" TIMESTAMP(3),
    "abandonedAt" TIMESTAMP(3) NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShopifyAbandonedCheckoutMirror_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ShopifyAbandonedCheckoutMirror_shop_id_key" ON "ShopifyAbandonedCheckoutMirror"("shop", "id");
CREATE INDEX "ShopifyAbandonedCheckoutMirror_shop_abandonedAt_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "abandonedAt");
CREATE INDEX "ShopifyAbandonedCheckoutMirror_shop_completedAt_updatedAtShopify_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "completedAt", "updatedAtShopify");
CREATE INDEX "ShopifyAbandonedCheckoutMirror_shop_customerPhone_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "customerPhone");
CREATE INDEX "ShopifyAbandonedCheckoutMirror_shop_customerEmail_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "customerEmail");
