ALTER TABLE "WhatsAppDeliverySettings" ADD COLUMN "automationEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WhatsAppDeliverySettings" ADD COLUMN "automationOwnerOnly" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "WhatsAppDeliverySettings" ADD COLUMN "automationOwnerPhone" TEXT;
ALTER TABLE "WhatsAppDeliverySettings" ADD COLUMN "automationAudienceChangedAt" DATETIME;
