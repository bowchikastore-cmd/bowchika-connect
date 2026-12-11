-- AlterTable
ALTER TABLE "FastrrWebhookReceipt" ADD COLUMN "normalizationStatus" TEXT;

-- CreateTable
CREATE TABLE "FastrrAbandonedCheckout" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "contractVersion" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "phoneNumber" TEXT,
    "recoveryUrl" TEXT,
    "shopifyCustomerId" TEXT,
    "currencyCode" TEXT,
    "cartAmountMinor" INTEGER,
    "itemTitle" TEXT,
    "abandonedAt" DATETIME NOT NULL,
    "lastObservedAt" DATETIME NOT NULL,
    "excludedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "FastrrRecoveryPreviewStep" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "checkoutId" TEXT NOT NULL,
    "step" INTEGER NOT NULL,
    "dueAt" DATETIME NOT NULL,
    "decision" TEXT NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "reviewedAt" DATETIME,
    CONSTRAINT "FastrrRecoveryPreviewStep_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "FastrrAbandonedCheckout" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FastrrRecoveryPreviewSettings" (
    "shop" TEXT NOT NULL PRIMARY KEY,
    "firstMinutes" INTEGER NOT NULL DEFAULT 30,
    "secondMinutes" INTEGER NOT NULL DEFAULT 240,
    "thirdMinutes" INTEGER NOT NULL DEFAULT 1440
);

-- CreateIndex
CREATE INDEX "FastrrAbandonedCheckout_shop_abandonedAt_id_idx" ON "FastrrAbandonedCheckout"("shop", "abandonedAt", "id");

-- CreateIndex
CREATE INDEX "FastrrRecoveryPreviewStep_shop_decision_dueAt_idx" ON "FastrrRecoveryPreviewStep"("shop", "decision", "dueAt");

-- CreateIndex
CREATE UNIQUE INDEX "FastrrRecoveryPreviewStep_checkoutId_step_key" ON "FastrrRecoveryPreviewStep"("checkoutId", "step");
