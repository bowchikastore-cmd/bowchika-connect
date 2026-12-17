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

export const productionLifecycleAllowed=(shop:string)=>shop==="2dcdue-dq.myshopify.com" && process.env.BOWCHIKA_PROD_SHOP===shop && !process.env.BOWCHIKA_DEV_SHOP && process.env.SHOPIFY_APP_URL==="https://bowchika-connect-live.bowchika-global.workers.dev" && process.env.BOWCHIKA_SENDER_ENGINE==="cloudflare" && process.env.BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED==="true";
export const liveAutomationAllowed=(shop:string)=>productionLifecycleAllowed(shop)&&process.env.BOWCHIKA_AUTOMATIONS_ENABLED==="true";
export type AutomationMode="TEST"|"LIVE";

// Utility workflows are the only initial production release; marketing needs
// separate consent, content/offer verification, and a distinct activation.
export function validateLiveWorkflow(name:unknown,trigger:unknown,steps:unknown,templates:TemplateDefinition[]){
  const valid=validateWorkflow(name,trigger,steps,templates);
  if(!["ORDER_CREATED","ORDER_PAID","ORDER_CANCELLED"].includes(valid.trigger))
    throw new Error("This release supports verified order events only.");
  if(valid.steps.some(s=>templates.find(t=>t.id===s.templateId)?.category!=="UTILITY"))
    throw new Error("Only approved utility templates can be activated in this release.");
  if(valid.steps.some(s=>Object.values(s.mapping).some(source=>source.startsWith("latestOrder.")||source==="product.imageUrl")))
    throw new Error("Use trigger-order fields rather than unrelated recent-order or product-image fields.");
  return valid;
}
function eventKey(receipt: Receipt) {
  if (!receipt.orderId || !receipt.trigger) return null;
  const orderEvent = ["ORDER_CREATED","ORDER_PAID","ORDER_CANCELLED"].includes(receipt.trigger);
  const subject = orderEvent ? receipt.orderId : receipt.fulfillmentId;
  return subject ? receipt.trigger + ":" + subject : null;
}

export async function setWorkflowTestMode(db: PrismaClient, shop: string, id: string, revision: number, enabled: boolean, now = new Date()) {
  return setWorkflowMode(db,shop,id,revision,enabled,"TEST",now);
}
export async function setWorkflowLiveMode(db:PrismaClient,shop:string,id:string,revision:number,enabled:boolean,now=new Date()){
  if(!liveAutomationAllowed(shop))return false;
  return setWorkflowMode(db,shop,id,revision,enabled,"LIVE",now);
}
async function setWorkflowMode(db:PrismaClient,shop:string,id:string,revision:number,enabled:boolean,mode:AutomationMode,now:Date){
  const field=mode==="LIVE"?"liveEnabledAt":"testEnabledAt";
  return db.$transaction(async tx => {
    const draft = await tx.automationWorkflowDraft.findFirst({where:{id,shop,revision}});
    if (!draft) return false;
    if (enabled) {
      const templates = await tx.approvedWhatsAppTemplate.findMany({where:{shop},select:templateSelect});
      (mode==="LIVE"?validateLiveWorkflow:validateWorkflow)(draft.name,draft.trigger,JSON.parse(draft.stepsJson),templates);
      if (!draft[field] && await tx.automationWorkflowDraft.count({where:{shop,[field]:{not:null}}}) >= 20)
        throw new Error("At most 20 workflows can be enabled.");
    }
    const changed = await tx.automationWorkflowDraft.updateMany({where:{id,shop,revision},data:{[field]:enabled?(draft[field]??now):null,revision:{increment:1}}});
    if (changed.count !== 1) return false;
    if (!enabled) await tx.automationTestJob.updateMany({where:{shop,workflowId:id,mode,status:"QUEUED"},data:{status:"CANCELLED",reason:"Workflow disabled",finishedAt:now}});
    return true;
  },serializable);
}

export async function reviseWorkflow(db: PrismaClient, shop: string, id: string, revision: number, data: {name:string;trigger:string;stepsJson:string}, now = new Date()) {
  return db.$transaction(async tx => {
    const changed = await tx.automationWorkflowDraft.updateMany({where:{id,shop,revision},data:{...data,testEnabledAt:null,liveEnabledAt:null,revision:{increment:1}}});
    if (changed.count !== 1) return false;
    await tx.automationTestJob.updateMany({where:{shop,workflowId:id,status:"QUEUED"},data:{status:"CANCELLED",reason:"Workflow revised",finishedAt:now}});
    return true;
  },serializable);
}

// Capture plus scheduling in one transaction. A redelivery or repeated event
// for the same order/fulfillment cannot create duplicate steps. Out-of-order
// order events cannot resurrect work cancelled by a prior cancellation receipt.
export async function captureAndPlanTestEvent(db: PrismaClient,shop:string,receipt:Receipt){
  return captureAndPlanEvent(db,shop,receipt,"TEST");
}
export async function captureAndPlanLiveEvent(db: PrismaClient,shop:string,receipt:Receipt){
  if(!liveAutomationAllowed(shop))throw new Error("Live automation disabled");
  return captureAndPlanEvent(db,shop,receipt,"LIVE");
}
async function captureAndPlanEvent(db:PrismaClient,shop:string,receipt:Receipt,mode:AutomationMode) {
  const field=mode==="LIVE"?"liveEnabledAt":"testEnabledAt";
  return db.$transaction(async tx => {
    const saved = await tx.shopifyLifecycleReceipt.upsert({where:{shop_deliveryId:{shop,deliveryId:receipt.deliveryId}},create:{shop,...receipt},update:{}});
    const event: Receipt = {deliveryId:saved.deliveryId,eventId:saved.eventId,topic:saved.topic,orderId:saved.orderId,fulfillmentId:saved.fulfillmentId,trigger:saved.trigger,reportedStatus:saved.reportedStatus,hasTracking:saved.hasTracking,triggeredAt:saved.triggeredAt};
    const key = eventKey(event);
    if (!key || !event.orderId || !event.trigger) return saved;
    const now = new Date();
    if (event.trigger === "ORDER_CANCELLED") {
      await tx.automationTestJob.updateMany({where:{shop,mode,orderId:event.orderId,status:"QUEUED",trigger:{not:"ORDER_CANCELLED"}},data:{status:"CANCELLED",reason:"Order cancelled",finishedAt:now}});
    } else if (await tx.shopifyLifecycleReceipt.findFirst({where:{shop,orderId:event.orderId,trigger:"ORDER_CANCELLED"},select:{id:true}})) {
      return saved;
    }
    // If Shopify did not supply an event timestamp, do not schedule: this
    // prevents delayed/redelivered older events from starting new workflows.
    if (!event.triggeredAt) return saved;
    const workflows = await tx.automationWorkflowDraft.findMany({where:{shop,trigger:event.trigger,[field]:{not:null,lte:event.triggeredAt}},take:20});
    if (!workflows.length) return saved;
    const templates:TemplateDefinition[] = await tx.approvedWhatsAppTemplate.findMany({where:{shop},select:templateSelect});
    for (const workflow of workflows) {
      let valid;
      try { valid=(mode==="LIVE"?validateLiveWorkflow:validateWorkflow)(workflow.name,workflow.trigger,JSON.parse(workflow.stepsJson),templates); }
      catch { continue; } // deleted or changed template: fail closed
      const times=planDraftTimes(valid.steps,event.triggeredAt);
      for (const [stepIndex,step] of valid.steps.entries()) {
        const template=templates.find(t=>t.id===step.templateId);
        if(!template)continue;
        await tx.automationTestJob.upsert({
          where:{shop_workflowId_eventKey_stepIndex:{shop,workflowId:workflow.id,eventKey:key,stepIndex}},
          create:{shop,mode,fulfillmentId:event.fulfillmentId,workflowId:workflow.id,workflowRevision:workflow.revision,workflowName:workflow.name,eventKey:key,orderId:event.orderId,trigger:event.trigger,templateId:step.templateId,templateName:template.name,stepIndex,dueAt:times[stepIndex]},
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
  const rows=await db.automationTestJob.findMany({where:{shop,mode:"TEST",status:"QUEUED",dueAt:{lte:now}},select:{id:true},orderBy:[{dueAt:"asc"},{stepIndex:"asc"},{id:"asc"}],take});
  if(!rows.length)return 0;
  const result=await db.automationTestJob.updateMany({where:{shop,mode:"TEST",id:{in:rows.map(r=>r.id)},status:"QUEUED",dueAt:{lte:now}},data:{status:"SIMULATED",reason:"Test only; no provider request",finishedAt:now}});
  return result.count;
}
