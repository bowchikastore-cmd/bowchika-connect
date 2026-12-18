CREATE INDEX "AutomationTestJob_shop_createdAt_id_idx" ON "AutomationTestJob"("shop", "createdAt", "id");

CREATE TABLE "ShopifyAbandonedCheckoutSyncState" (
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

    CONSTRAINT "ShopifyAbandonedCheckoutSyncState_pkey" PRIMARY KEY ("shop")
);

CREATE TABLE "AutomationRetentionState" (
    "shop" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "cursorCustomerId" TEXT,
    "lastEvaluatedAt" TIMESTAMP(3),
    "lastCompletedAt" TIMESTAMP(3),

    CONSTRAINT "AutomationRetentionState_pkey" PRIMARY KEY ("shop", "workflowId", "mode")
);
