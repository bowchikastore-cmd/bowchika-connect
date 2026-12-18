CREATE INDEX "AutomationTestJob_shop_createdAt_id_idx" ON "AutomationTestJob"("shop", "createdAt", "id");

CREATE TABLE "ShopifyAbandonedCheckoutSyncState" (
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

CREATE TABLE "AutomationRetentionState" (
    "shop" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "cursorCustomerId" TEXT,
    "lastEvaluatedAt" DATETIME,
    "lastCompletedAt" DATETIME,

    PRIMARY KEY ("shop", "workflowId", "mode")
);
