-- AlterTable
ALTER TABLE "WhatsAppDeliverySettings" ADD COLUMN "abandonedCheckoutRetentionDays" INTEGER NOT NULL DEFAULT 90;
ALTER TABLE "WhatsAppDeliverySettings" ADD COLUMN "anonymousSessionRetentionDays" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "dropOffStage" TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "isIdentifiable" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "anonymousSession" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "billingPhone" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "shippingPhone" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "recoveryOrderId" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "recoveredRevenue" REAL;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "recoveryAttributedAt" DATETIME;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "lastEventAt" DATETIME;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "expiredAt" DATETIME;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN "deletedAt" DATETIME;

-- Backfill non-PII completeness flags from existing mirrored columns without fabricating missing data
UPDATE "ShopifyAbandonedCheckoutMirror"
SET
  "isIdentifiable" = CASE
    WHEN ("customerPhone" IS NOT NULL AND TRIM("customerPhone") <> '')
      OR ("customerEmail" IS NOT NULL AND TRIM("customerEmail") <> '') THEN 1
    ELSE 0
  END,
  "anonymousSession" = CASE
    WHEN ("customerPhone" IS NULL OR TRIM("customerPhone") = '')
      AND ("customerEmail" IS NULL OR TRIM("customerEmail") = '') THEN 1
    ELSE 0
  END,
  "dropOffStage" = CASE
    WHEN "completedAt" IS NOT NULL THEN 'COMPLETED'
    WHEN ("customerPhone" IS NULL OR TRIM("customerPhone") = '')
      AND ("customerEmail" IS NULL OR TRIM("customerEmail") = '') THEN 'ANONYMOUS'
    ELSE 'CONTACT_INFO'
  END;

-- CreateTable
CREATE TABLE "ShopifyCheckoutHistoryEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "checkoutId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "source" TEXT,
    "stage" TEXT,
    "payloadSummary" TEXT,
    "occurredAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "WhatsAppConsentAuditEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "customerId" TEXT,
    "checkoutId" TEXT,
    "orderId" TEXT,
    "scope" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "staffIdentity" TEXT,
    "evidence" TEXT NOT NULL,
    "shopifySyncStatus" TEXT,
    "shopifySyncError" TEXT,
    "occurredAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "ShopifyAbandonedCheckoutMirror_shop_isIdentifiable_abandonedAt_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "isIdentifiable", "abandonedAt");
CREATE INDEX "ShopifyAbandonedCheckoutMirror_shop_source_abandonedAt_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "source", "abandonedAt");
CREATE INDEX "ShopifyAbandonedCheckoutMirror_shop_dropOffStage_abandonedAt_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "dropOffStage", "abandonedAt");
CREATE INDEX "ShopifyAbandonedCheckoutMirror_shop_checkoutToken_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "checkoutToken");

CREATE INDEX "ShopifyCheckoutHistoryEvent_shop_checkoutId_occurredAt_idx" ON "ShopifyCheckoutHistoryEvent"("shop", "checkoutId", "occurredAt");
CREATE INDEX "ShopifyCheckoutHistoryEvent_shop_occurredAt_idx" ON "ShopifyCheckoutHistoryEvent"("shop", "occurredAt");

CREATE INDEX "WhatsAppConsentAuditEvent_shop_phoneNumber_occurredAt_idx" ON "WhatsAppConsentAuditEvent"("shop", "phoneNumber", "occurredAt");
CREATE INDEX "WhatsAppConsentAuditEvent_shop_checkoutId_occurredAt_idx" ON "WhatsAppConsentAuditEvent"("shop", "checkoutId", "occurredAt");
CREATE INDEX "WhatsAppConsentAuditEvent_shop_customerId_occurredAt_idx" ON "WhatsAppConsentAuditEvent"("shop", "customerId", "occurredAt");
