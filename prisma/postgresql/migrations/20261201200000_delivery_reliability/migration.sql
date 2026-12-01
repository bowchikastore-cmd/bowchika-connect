ALTER TABLE "WhatsAppCampaignRecipient" ADD COLUMN "nextAttemptAt" TIMESTAMP(3);
ALTER TABLE "WhatsAppMessage" ADD COLUMN "providerError" TEXT;
ALTER TABLE "WhatsAppMessageStatusEvent" ADD COLUMN "providerError" TEXT;
CREATE INDEX "WhatsAppCampaignRecipient_campaignId_status_nextAttemptAt_idx" ON "WhatsAppCampaignRecipient" ("campaignId", "status", "nextAttemptAt");
CREATE TABLE "WhatsAppDeliverySettings" (
  "shop" TEXT NOT NULL PRIMARY KEY,
  "masterEnabled" BOOLEAN NOT NULL DEFAULT TRUE,
  "campaignEnabled" BOOLEAN,
  "inboxEnabled" BOOLEAN,
  "lastWorkerAt" TIMESTAMP(3),
  "lastWorkerResult" TEXT
);
