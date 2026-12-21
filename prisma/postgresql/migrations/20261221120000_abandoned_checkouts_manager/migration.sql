-- AlterTable
ALTER TABLE "WhatsAppDeliverySettings" ADD COLUMN IF NOT EXISTS "abandonedCheckoutRetentionDays" INTEGER NOT NULL DEFAULT 90;
ALTER TABLE "WhatsAppDeliverySettings" ADD COLUMN IF NOT EXISTS "anonymousSessionRetentionDays" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "dropOffStage" TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "isIdentifiable" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "anonymousSession" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "billingPhone" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "shippingPhone" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "recoveryOrderId" TEXT;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "recoveredRevenue" DOUBLE PRECISION;
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "recoveryAttributedAt" TIMESTAMP(3);
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "lastEventAt" TIMESTAMP(3);
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "expiredAt" TIMESTAMP(3);
ALTER TABLE "ShopifyAbandonedCheckoutMirror" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);

-- Non-destructive backfill of completeness and stage flags without fabricating PII or source
UPDATE "ShopifyAbandonedCheckoutMirror"
SET
  "isIdentifiable" = (
    ("customerPhone" IS NOT NULL AND BTRIM("customerPhone") <> '')
    OR ("customerEmail" IS NOT NULL AND BTRIM("customerEmail") <> '')
  ),
  "anonymousSession" = (
    ("customerPhone" IS NULL OR BTRIM("customerPhone") = '')
    AND ("customerEmail" IS NULL OR BTRIM("customerEmail") = '')
  ),
  "dropOffStage" = CASE
    WHEN "completedAt" IS NOT NULL THEN 'COMPLETED'
    WHEN ("customerPhone" IS NULL OR BTRIM("customerPhone") = '')
      AND ("customerEmail" IS NULL OR BTRIM("customerEmail") = '') THEN 'ANONYMOUS'
    ELSE 'CONTACT_INFO'
  END
WHERE "dropOffStage" = 'UNKNOWN';

-- CreateTable
CREATE TABLE IF NOT EXISTS "ShopifyCheckoutHistoryEvent" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "checkoutId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "source" TEXT,
    "stage" TEXT,
    "payloadSummary" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShopifyCheckoutHistoryEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "WhatsAppConsentAuditEvent" (
    "id" TEXT NOT NULL,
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
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppConsentAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ShopifyAbandonedCheckoutMirror_shop_isIdentifiable_abandonedAt_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "isIdentifiable", "abandonedAt");
CREATE INDEX IF NOT EXISTS "ShopifyAbandonedCheckoutMirror_shop_source_abandonedAt_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "source", "abandonedAt");
CREATE INDEX IF NOT EXISTS "ShopifyAbandonedCheckoutMirror_shop_dropOffStage_abandonedAt_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "dropOffStage", "abandonedAt");
CREATE INDEX IF NOT EXISTS "ShopifyAbandonedCheckoutMirror_shop_checkoutToken_idx" ON "ShopifyAbandonedCheckoutMirror"("shop", "checkoutToken");

CREATE INDEX IF NOT EXISTS "ShopifyCheckoutHistoryEvent_shop_checkoutId_occurredAt_idx" ON "ShopifyCheckoutHistoryEvent"("shop", "checkoutId", "occurredAt");
CREATE INDEX IF NOT EXISTS "ShopifyCheckoutHistoryEvent_shop_occurredAt_idx" ON "ShopifyCheckoutHistoryEvent"("shop", "occurredAt");

CREATE INDEX IF NOT EXISTS "WhatsAppConsentAuditEvent_shop_phoneNumber_occurredAt_idx" ON "WhatsAppConsentAuditEvent"("shop", "phoneNumber", "occurredAt");
CREATE INDEX IF NOT EXISTS "WhatsAppConsentAuditEvent_shop_checkoutId_occurredAt_idx" ON "WhatsAppConsentAuditEvent"("shop", "checkoutId", "occurredAt");
CREATE INDEX IF NOT EXISTS "WhatsAppConsentAuditEvent_shop_customerId_occurredAt_idx" ON "WhatsAppConsentAuditEvent"("shop", "customerId", "occurredAt");
