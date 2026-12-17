ALTER TABLE "AutomationWorkflowDraft" ADD COLUMN "testEnabledAt" TIMESTAMP(3);
CREATE TABLE "AutomationTestJob" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "shop" TEXT NOT NULL,
  "workflowId" TEXT NOT NULL,
  "workflowRevision" INTEGER NOT NULL,
  "workflowName" TEXT NOT NULL,
  "eventKey" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "trigger" TEXT NOT NULL,
  "templateId" TEXT NOT NULL,
  "templateName" TEXT NOT NULL,
  "stepIndex" INTEGER NOT NULL,
  "dueAt" TIMESTAMP(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "reason" TEXT,
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "AutomationTestJob_shop_workflowId_eventKey_stepIndex_key" ON "AutomationTestJob"("shop","workflowId","eventKey","stepIndex");
CREATE INDEX "AutomationTestJob_shop_status_dueAt_idx" ON "AutomationTestJob"("shop","status","dueAt");
CREATE INDEX "AutomationTestJob_shop_orderId_status_idx" ON "AutomationTestJob"("shop","orderId","status");
