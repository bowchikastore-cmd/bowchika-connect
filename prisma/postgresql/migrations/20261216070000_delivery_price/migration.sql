CREATE TABLE "WhatsAppDeliveryPrice" (
  "shop" TEXT NOT NULL,
  "whatsappMessageId" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "units" INTEGER NOT NULL,
  "deliveredAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("shop", "whatsappMessageId")
);
CREATE INDEX "WhatsAppDeliveryPrice_shop_deliveredAt_idx" ON "WhatsAppDeliveryPrice"("shop","deliveredAt");
