import { Prisma, type PrismaClient } from "@prisma/client";
import { planDraftTimes, validateWorkflow, type TemplateDefinition } from "./automation-draft";
import type { normalizeLifecycleReceipt } from "./shopify-lifecycle.server";

type Receipt = ReturnType<typeof normalizeLifecycleReceipt>;
type Tx = Prisma.TransactionClient;
const templateSelect = {id:true,name:true,language:true,category:true,components:true} as const;
const serializable = {isolationLevel:Prisma.TransactionIsolationLevel.Serializable} as const;
const devStore = "bowchika-connect-dev.myshopify.com";

// The test engine cannot access providers or real recipient fields. It never
// changes live campaigns/messages, and accepts no provider credentials.
export const devAutomationTestAllowed = (shop: string) =>
  shop === devStore && process.env.BOWCHIKA_DEV_SHOP === devStore &&
  process.env.WHATSAPP_EMERGENCY_STOP === "true";

function eventKey(receipt: Receipt) {
  if (!receipt.orderId || !receipt.trigger) return null;
  const orderEvent = ["ORDER_CREATED","ORDER_PAID","ORDER_CANCELLED"].includes(receipt.trigger);
  const subject = orderEvent ? receipt.orderId : receipt.fulfillmentId;
  return subject ? receipt.trigger + ":" + subject : null;
}

export async function setWorkflowTestMode(db: PrismaClient, shop: string, id: string, revision: number, enabled: boolean, now = new Date()) {
  return db.$transaction(async tx => {
    const draft = await tx.automationWorkflowDraft.findFirst({where:{id,shop,revision}});
    if (!draft) return false;
    if (enabled) {
      const templates = await tx.approvedWhatsAppTemplate.findMany({where:{shop},select:templateSelect});
      validateWorkflow(draft.name,draft.trigger,JSON.parse(draft.stepsJson),templates);
      if (!draft.testEnabledAt && await tx.automationWorkflowDraft.count({where:{shop,testEnabledAt:{not:null}}}) >= 20)
        throw new Error("At most 20 test workflows can be enabled.");
    }
    const changed = await tx.automationWorkflowDraft.updateMany({where:{id,shop,revision},data:{testEnabledAt:enabled?(draft.testEnabledAt??now):null,revision:{increment:1}}});
    if (changed.count !== 1) return false;
    if (!enabled) await tx.automationTestJob.updateMany({where:{shop,workflowId:id,status:"QUEUED"},data:{status:"CANCELLED",reason:"Test workflow disabled",finishedAt:now}});
    return true;
  },serializable);
}

export async function reviseWorkflow(db: PrismaClient, shop: string, id: string, revision: number, data: {name:string;trigger:string;stepsJson:string}, now = new Date()) {
  return db.$transaction(async tx => {
    const changed = await tx.automationWorkflowDraft.updateMany({where:{id,shop,revision},data:{...data,testEnabledAt:null,revision:{increment:1}}});
    if (changed.count !== 1) return false;
    await tx.automationTestJob.updateMany({where:{shop,workflowId:id,status:"QUEUED"},data:{status:"CANCELLED",reason:"Workflow revised",finishedAt:now}});
    return true;
  },serializable);
}

// Capture plus scheduling in one transaction. A redelivery or repeated event
// for the same order/fulfillment cannot create duplicate steps. Out-of-order
// order events cannot resurrect work cancelled by a prior cancellation receipt.
export async function captureAndPlanTestEvent(db: PrismaClient, shop: string, receipt: Receipt) {
  return db.$transaction(async tx => {
    const saved = await tx.shopifyLifecycleReceipt.upsert({where:{shop_deliveryId:{shop,deliveryId:receipt.deliveryId}},create:{shop,...receipt},update:{}});
    const event: Receipt = {deliveryId:saved.deliveryId,eventId:saved.eventId,topic:saved.topic,orderId:saved.orderId,fulfillmentId:saved.fulfillmentId,trigger:saved.trigger,reportedStatus:saved.reportedStatus,hasTracking:saved.hasTracking,triggeredAt:saved.triggeredAt};
    const key = eventKey(event);
    if (!key || !event.orderId || !event.trigger) return saved;
    const now = new Date();
    if (event.trigger === "ORDER_CANCELLED") {
      await tx.automationTestJob.updateMany({where:{shop,orderId:event.orderId,status:"QUEUED",trigger:{not:"ORDER_CANCELLED"}},data:{status:"CANCELLED",reason:"Order cancelled",finishedAt:now}});
    } else if (await tx.shopifyLifecycleReceipt.findFirst({where:{shop,orderId:event.orderId,trigger:"ORDER_CANCELLED"},select:{id:true}})) {
      return saved;
    }
    // If Shopify did not supply an event timestamp, do not schedule: this
    // prevents delayed/redelivered older events from starting new workflows.
    if (!event.triggeredAt) return saved;
    const workflows = await tx.automationWorkflowDraft.findMany({where:{shop,trigger:event.trigger,testEnabledAt:{not:null,lte:event.triggeredAt}},take:20});
    if (!workflows.length) return saved;
    const templates:TemplateDefinition[] = await tx.approvedWhatsAppTemplate.findMany({where:{shop},select:templateSelect});
    for (const workflow of workflows) {
      let valid;
      try { valid=validateWorkflow(workflow.name,workflow.trigger,JSON.parse(workflow.stepsJson),templates); }
      catch { continue; } // deleted or changed template: fail closed
      const times=planDraftTimes(valid.steps,event.triggeredAt);
      for (const [stepIndex,step] of valid.steps.entries()) {
        const template=templates.find(t=>t.id===step.templateId);
        if(!template)continue;
        await tx.automationTestJob.upsert({
          where:{shop_workflowId_eventKey_stepIndex:{shop,workflowId:workflow.id,eventKey:key,stepIndex}},
          create:{shop,workflowId:workflow.id,workflowRevision:workflow.revision,workflowName:workflow.name,eventKey:key,orderId:event.orderId,trigger:event.trigger,templateId:step.templateId,templateName:template.name,stepIndex,dueAt:times[stepIndex]},
          update:{},
        });
      }
    }
    return saved;
  },serializable);
}

// A single durable update is the test execution. No call to Meta, email,
// Shopify Admin or other provider occurs. Overlapping invocations are safe.
export async function processDueTestJobs(db: Tx,shop: string, now = new Date(), limit = 10) {
  const take=Math.max(1,Math.min(20,Math.floor(limit)||1));
  const rows=await db.automationTestJob.findMany({where:{shop,status:"QUEUED",dueAt:{lte:now}},select:{id:true},orderBy:[{dueAt:"asc"},{stepIndex:"asc"},{id:"asc"}],take});
  if(!rows.length)return 0;
  const result=await db.automationTestJob.updateMany({where:{shop,id:{in:rows.map(r=>r.id)},status:"QUEUED",dueAt:{lte:now}},data:{status:"SIMULATED",reason:"Test only; no provider request",finishedAt:now}});
  return result.count;
}
