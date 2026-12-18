ALTER TABLE "AutomationWorkflowDraft" ADD COLUMN "liveEnabledAt" DATETIME;
ALTER TABLE "AutomationTestJob" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'TEST';
ALTER TABLE "AutomationTestJob" ADD COLUMN "fulfillmentId" TEXT;
ALTER TABLE "AutomationTestJob" ADD COLUMN "startedAt" DATETIME;
ALTER TABLE "AutomationTestJob" ADD COLUMN "messageId" TEXT;
