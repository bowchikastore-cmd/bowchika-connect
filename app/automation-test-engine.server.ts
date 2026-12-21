import { Prisma, type PrismaClient } from "@prisma/client";
import type { OrderPermissionSignal } from "./automation-context";
import { syncOrderPermissionFromSignals } from "./automation-permission.server";
import { readAutomationControl } from "./automation-control.server";
import {
  TRANSACTIONAL_TRIGGERS,
  parseConditions,
  planDraftTimes,
  validateWorkflow,
  type TemplateDefinition,
} from "./automation-draft";
import {
  matchedLifecycleTriggers,
  type NormalizedCheckoutSnapshot,
  type normalizeLifecycleReceipt,
} from "./shopify-lifecycle.server";
import {
  cancelAbandonedCheckoutJobsForOrder,
  upsertAbandonedCheckoutAndPlan,
} from "./abandoned-checkout.server";

type Receipt = ReturnType<typeof normalizeLifecycleReceipt>;
type Tx = Prisma.TransactionClient;
const templateSelect = { id: true, name: true, language: true, category: true, components: true } as const;
const serializable = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;
const devStore = "bowchika-connect-dev.myshopify.com";

export type LifecycleEventHints = {
  checkoutSnapshot?: NormalizedCheckoutSnapshot | null;
  customerId?: string | null;
  destinationPhone?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  customerName?: string | null;
  orderCheckoutId?: string | null;
  orderCheckoutToken?: string | null;
  orderTotal?: number | null;
  hasEmail?: boolean | null;
  customerNumberOfOrders?: number | null;
  permissionSignal?: OrderPermissionSignal | null;
};

// The test engine cannot access providers or real recipient fields. It never
// changes live campaigns/messages, and accepts no provider credentials.
export const devAutomationTestAllowed = (shop: string) =>
  shop === devStore && process.env.BOWCHIKA_DEV_SHOP === devStore &&
  process.env.WHATSAPP_EMERGENCY_STOP === "true";

export const productionLifecycleAllowed=(shop:string)=>shop==="2dcdue-dq.myshopify.com" && process.env.BOWCHIKA_PROD_SHOP===shop && !process.env.BOWCHIKA_DEV_SHOP && process.env.SHOPIFY_APP_URL==="https://bowchika-connect-live.bowchika-global.workers.dev" && process.env.BOWCHIKA_SENDER_ENGINE==="cloudflare" && process.env.BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED==="true";
export const liveAutomationAllowed=(shop:string)=>productionLifecycleAllowed(shop)&&process.env.BOWCHIKA_AUTOMATIONS_ENABLED==="true";
export type AutomationMode="TEST"|"LIVE";

// Transactional live workflows must use approved UTILITY templates.
// Abandoned checkout and retention workflows may use UTILITY or MARKETING
// templates, always gated by Shopify WhatsApp marketing consent and opt-out suppression.
export function validateLiveWorkflow(name:unknown,trigger:unknown,steps:unknown,templates:TemplateDefinition[],conditions?:unknown){
  const valid=validateWorkflow(name,trigger,steps,templates,conditions);
  if(TRANSACTIONAL_TRIGGERS.has(valid.trigger)){
    if(valid.steps.some(s=>templates.find(t=>t.id===s.templateId)?.category!=="UTILITY"))
      throw new Error("Only approved utility templates can be activated for transactional workflows.");
  }else{
    if(valid.steps.some(s=>{
      const cat=templates.find(t=>t.id===s.templateId)?.category;
      return cat!=="UTILITY"&&cat!=="MARKETING";
    }))
      throw new Error("Only approved utility or marketing templates can be activated.");
  }
  const retentionScheduled=["REPEAT_PURCHASE","WIN_BACK","VIP_APPRECIATION"].includes(valid.trigger);
  if(valid.steps.some(s=>Object.values(s.mapping).some(source=>(!retentionScheduled&&source.startsWith("latestOrder."))||source==="product.imageUrl")))
    throw new Error("Use trigger-event fields rather than unrelated recent-order or product-image fields.");
  return valid;
}

function eventKey(receipt: Receipt, trigger: string) {
  if (trigger === "ABANDONED_CHECKOUT") {
    return receipt.checkoutId ? "ABANDONED_CHECKOUT:" + receipt.checkoutId : null;
  }
  if (!receipt.orderId) return null;
  if (trigger === "TRACKING_ASSIGNED") {
    if (!receipt.fulfillmentId) return null;
    return receipt.trackingSignature
      ? `TRACKING_ASSIGNED:${receipt.fulfillmentId}:${receipt.trackingSignature}`
      : `TRACKING_ASSIGNED:${receipt.fulfillmentId}`;
  }
  const orderEvent = [
    "ORDER_CREATED",
    "ORDER_PAID",
    "ORDER_CANCELLED",
    "MISSING_CUSTOMER_EMAIL",
    "FIRST_PURCHASE",
    "PRODUCT_REVIEW_REQUEST",
  ].includes(trigger);
  const subject = orderEvent ? receipt.orderId : receipt.fulfillmentId;
  return subject ? trigger + ":" + subject : null;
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
  const pausedField=mode==="LIVE"?"livePausedAt":"testPausedAt";
  return db.$transaction(async tx => {
    const draft = await tx.automationWorkflowDraft.findFirst({where:{id,shop,revision}});
    if (!draft) return false;
    if (enabled) {
      const templates = await tx.approvedWhatsAppTemplate.findMany({where:{shop},select:templateSelect});
      (mode==="LIVE"?validateLiveWorkflow:validateWorkflow)(
        draft.name,
        draft.trigger,
        JSON.parse(draft.stepsJson),
        templates,
        parseConditions(draft.conditionsJson),
      );
      if (!draft[field] && await tx.automationWorkflowDraft.count({where:{shop,[field]:{not:null}}}) >= 20)
        throw new Error("At most 20 workflows can be enabled.");
    }
    const changed = await tx.automationWorkflowDraft.updateMany({
      where:{id,shop,revision},
      data:{[field]:enabled?(draft[field]??now):null,[pausedField]:null,revision:{increment:1}},
    });
    if (changed.count !== 1) return false;
    if (!enabled) await tx.automationTestJob.updateMany({where:{shop,workflowId:id,mode,status:"QUEUED"},data:{status:"CANCELLED",reason:"Workflow disabled",finishedAt:now}});
    return true;
  },serializable);
}

export async function pauseWorkflowMode(
  db: PrismaClient,
  shop: string,
  id: string,
  revision: number,
  mode: AutomationMode,
  paused: boolean,
  now = new Date(),
) {
  if (mode === "LIVE" && !liveAutomationAllowed(shop)) return false;
  const enabledField = mode === "LIVE" ? "liveEnabledAt" : "testEnabledAt";
  const pausedField = mode === "LIVE" ? "livePausedAt" : "testPausedAt";
  const changed = await db.automationWorkflowDraft.updateMany({
    where: {
      id,
      shop,
      revision,
      [enabledField]: { not: null },
      [pausedField]: paused ? null : { not: null },
    },
    data: { [pausedField]: paused ? now : null },
  });
  return changed.count === 1;
}

export async function reviseWorkflow(
  db: PrismaClient,
  shop: string,
  id: string,
  revision: number,
  data: { name: string; category?: string; trigger: string; conditionsJson?: string; stepsJson: string },
  now = new Date(),
) {
  return db.$transaction(async tx => {
    const changed = await tx.automationWorkflowDraft.updateMany({
      where:{id,shop,revision},
      data:{...data,testEnabledAt:null,testPausedAt:null,liveEnabledAt:null,livePausedAt:null,revision:{increment:1}},
    });
    if (changed.count !== 1) return false;
    await tx.automationTestJob.updateMany({where:{shop,workflowId:id,status:"QUEUED"},data:{status:"CANCELLED",reason:"Workflow revised",finishedAt:now}});
    return true;
  },serializable);
}

export async function deleteWorkflow(db: PrismaClient, shop: string, id: string, now = new Date()) {
  return db.$transaction(async tx => {
    const existing = await tx.automationWorkflowDraft.findFirst({ where: { id, shop }, select: { id: true } });
    if (!existing) return false;
    await tx.automationTestJob.updateMany({
      where: { shop, workflowId: id, status: "QUEUED" },
      data: { status: "CANCELLED", reason: "Workflow deleted", finishedAt: now },
    });
    const deleted = await tx.automationWorkflowDraft.deleteMany({ where: { id, shop } });
    return deleted.count === 1;
  }, serializable);
}

// Capture plus scheduling in one transaction. A redelivery or repeated event
// for the same order/fulfillment cannot create duplicate steps. Out-of-order
// order events cannot resurrect work cancelled by a prior cancellation receipt.
export async function captureAndPlanTestEvent(db: PrismaClient,shop:string,receipt:Receipt,hints?:LifecycleEventHints){
  return captureAndPlanEvent(db,shop,receipt,"TEST",hints);
}
export async function captureAndPlanLiveEvent(db: PrismaClient,shop:string,receipt:Receipt,hints?:LifecycleEventHints){
  if(!liveAutomationAllowed(shop))throw new Error("Live automation disabled");
  return captureAndPlanEvent(db,shop,receipt,"LIVE",hints);
}
async function captureAndPlanEvent(db:PrismaClient,shop:string,receipt:Receipt,mode:AutomationMode,hints?:LifecycleEventHints) {
  const field=mode==="LIVE"?"liveEnabledAt":"testEnabledAt";
  const pausedField=mode==="LIVE"?"livePausedAt":"testPausedAt";
  return db.$transaction(async tx => {
    const saved = await tx.shopifyLifecycleReceipt.upsert({where:{shop_deliveryId:{shop,deliveryId:receipt.deliveryId}},create:{shop,...receipt},update:{}});
    const event: Receipt = {
      deliveryId:saved.deliveryId,
      eventId:saved.eventId,
      topic:saved.topic,
      orderId:saved.orderId,
      fulfillmentId:saved.fulfillmentId,
      checkoutId:saved.checkoutId,
      trigger:saved.trigger,
      reportedStatus:saved.reportedStatus,
      shipmentStatus:saved.shipmentStatus,
      hasTracking:saved.hasTracking,
      trackingSignature:saved.trackingSignature,
      triggeredAt:saved.triggeredAt,
    };

    const now = new Date();
    const control = mode === "LIVE" ? await readAutomationControl(tx,shop) : null;
    const eligible = !control || (control.enabled && (!control.changedAt || (!!event.triggeredAt && event.triggeredAt >= control.changedAt)));
    if (event.topic === "CHECKOUTS_CREATE" || event.topic === "CHECKOUTS_UPDATE") {
      if (hints?.checkoutSnapshot) {
        await upsertAbandonedCheckoutAndPlan(tx, shop, hints.checkoutSnapshot, eligible && !control?.ownerOnly ? mode : null, event.triggeredAt ?? now);
      }
      return saved;
    }

    if (event.topic === "ORDERS_CREATE" || event.topic === "ORDERS_PAID") {
      await cancelAbandonedCheckoutJobsForOrder(tx, shop, {
        orderId: event.orderId,
        checkoutId: hints?.orderCheckoutId,
        checkoutToken: hints?.orderCheckoutToken,
        customerId: hints?.customerId,
        phone: hints?.customerPhone,
        email: hints?.customerEmail,
        orderTotal: hints?.orderTotal,
        now,
      });
    }

    if (
      ["ORDERS_CREATE", "ORDERS_PAID", "ORDERS_CANCELLED"].includes(event.topic) &&
      hints?.permissionSignal &&
      hints.permissionSignal.status !== "NONE" &&
      hints.customerPhone
    ) {
      await syncOrderPermissionFromSignals(tx, {
        shop,
        phoneNumber: hints.customerPhone,
        customerId: hints.customerId,
        orderId: event.orderId,
        signal: hints.permissionSignal,
        eventAt: event.triggeredAt ?? now,
      });
    }

    if (event.trigger === "ORDER_CANCELLED" && event.orderId) {
      await tx.automationTestJob.updateMany({where:{shop,mode,orderId:event.orderId,status:"QUEUED",trigger:{not:"ORDER_CANCELLED"}},data:{status:"CANCELLED",reason:"Order cancelled",finishedAt:now}});
    } else if (event.orderId && await tx.shopifyLifecycleReceipt.findFirst({where:{shop,orderId:event.orderId,trigger:"ORDER_CANCELLED"},select:{id:true}})) {
      return saved;
    }

    if (!eligible) return saved;
    // If Shopify did not supply an event timestamp, do not schedule: this
    // prevents delayed/redelivered older events from starting new workflows.
    if (!event.triggeredAt) return saved;
    const triggers = matchedLifecycleTriggers(event);
    if (!triggers.length) return saved;
    const queryTriggers = triggers.includes("TRACKING_ASSIGNED") && !triggers.includes("SHIPMENT_CREATED")
      ? [...triggers, "SHIPMENT_CREATED"]
      : triggers;

    const workflows = await tx.automationWorkflowDraft.findMany({
      where:{shop,trigger:{in:queryTriggers},[field]:{not:null,lte:event.triggeredAt},[pausedField]:null},
      take:20,
    });
    if (!workflows.length) return saved;
    const hasDedicatedTrackingWorkflow = workflows.some((w) => w.trigger === "TRACKING_ASSIGNED");
    const templates:TemplateDefinition[] = await tx.approvedWhatsAppTemplate.findMany({where:{shop},select:templateSelect});
    for (const workflow of workflows) {
      let effectiveTrigger = workflow.trigger;
      if (workflow.trigger === "SHIPMENT_CREATED") {
        if (triggers.includes("TRACKING_ASSIGNED") && !hasDedicatedTrackingWorkflow) {
          effectiveTrigger = "TRACKING_ASSIGNED";
        } else if (!triggers.includes("SHIPMENT_CREATED")) {
          continue;
        }
      }
      if (workflow.trigger === "MISSING_CUSTOMER_EMAIL" && hints?.hasEmail === true) continue;
      if (workflow.trigger === "FIRST_PURCHASE") {
        const cond = parseConditions(workflow.conditionsJson);
        if (cond.requirePaid && event.topic !== "ORDERS_PAID") continue;
        if (!cond.requirePaid && event.topic === "ORDERS_PAID") continue;
        if (typeof hints?.customerNumberOfOrders === "number" && hints.customerNumberOfOrders !== 1) continue;
      }
      const key = eventKey(event, effectiveTrigger);
      if (!key) continue;
      // Avoid resending shipment confirmation when physical pickup/transit reports the same tracking already confirmed.
      if (
        workflow.trigger === "SHIPMENT_CREATED" &&
        effectiveTrigger === "SHIPMENT_CREATED" &&
        event.fulfillmentId
      ) {
        const existingShipmentJob = await tx.automationTestJob.findFirst({
          where: {
            shop,
            mode,
            workflowId: workflow.id,
            fulfillmentId: event.fulfillmentId,
            trigger: { in: ["TRACKING_ASSIGNED", "SHIPMENT_CREATED"] },
            status: { in: ["QUEUED", "PROCESSING", "SENT", "SIMULATED"] },
          },
          orderBy: { createdAt: "desc" },
          select: { eventKey: true },
        });
        if (
          existingShipmentJob &&
          (!event.trackingSignature || existingShipmentJob.eventKey.endsWith(`:${event.trackingSignature}`))
        ) {
          continue;
        }
      }
      let valid;
      try {
        valid=(mode==="LIVE"?validateLiveWorkflow:validateWorkflow)(
          workflow.name,
          workflow.trigger,
          JSON.parse(workflow.stepsJson),
          templates,
          parseConditions(workflow.conditionsJson),
        );
      }
      catch { continue; } // deleted or changed template: fail closed
      // Skip stale out-of-order tracking events if a newer tracking receipt was already captured.
      if (
        (effectiveTrigger === "TRACKING_ASSIGNED" || effectiveTrigger === "SHIPMENT_CREATED") &&
        event.fulfillmentId &&
        event.triggeredAt
      ) {
        const newerTracking = await tx.shopifyLifecycleReceipt.findFirst({
          where: {
            shop,
            fulfillmentId: event.fulfillmentId,
            triggeredAt: { gt: event.triggeredAt },
            trackingSignature: { not: null },
          },
          select: { id: true },
        });
        if (newerTracking) continue;
      }
      // Cancel older queued tracking jobs for this fulfillment before scheduling newer tracking details.
      if (
        (effectiveTrigger === "TRACKING_ASSIGNED" || effectiveTrigger === "SHIPMENT_CREATED") &&
        event.fulfillmentId
      ) {
        await tx.automationTestJob.updateMany({
          where: {
            shop,
            mode,
            workflowId: workflow.id,
            fulfillmentId: event.fulfillmentId,
            trigger: { in: ["TRACKING_ASSIGNED", "SHIPMENT_CREATED"] },
            status: "QUEUED",
            eventKey: { not: key },
          },
          data: {
            status: "CANCELLED",
            reason: "Superseded by newer tracking details",
            finishedAt: now,
          },
        });
      }
      const times=planDraftTimes(valid.steps,event.triggeredAt);
      for (const [stepIndex,step] of valid.steps.entries()) {
        const template=templates.find(t=>t.id===step.templateId);
        if(!template || (control?.ownerOnly && template.category !== "UTILITY"))continue;
        await tx.automationTestJob.upsert({
          where:{shop_workflowId_eventKey_stepIndex:{shop,workflowId:workflow.id,eventKey:key,stepIndex}},
          create:{
            shop,
            mode,
            fulfillmentId:event.fulfillmentId,
            subjectId:event.orderId??event.checkoutId,
            checkoutId:event.checkoutId,
            customerId:hints?.customerId??null,
            recipientPhone:hints?.destinationPhone??hints?.customerPhone??null,
            recipientName:hints?.customerName??null,
            workflowId:workflow.id,
            workflowRevision:workflow.revision,
            workflowName:workflow.name,
            eventKey:key,
            orderId:event.orderId??"",
            trigger:effectiveTrigger,
            templateId:step.templateId,
            templateName:template.name,
            stepIndex,
            dueAt:times[stepIndex],
          },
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
  const pausedDrafts = await db.automationWorkflowDraft.findMany({
    where: { shop, testPausedAt: { not: null } },
    select: { id: true },
  });
  const pausedIds = pausedDrafts.map((d) => d.id);
  const rows=await db.automationTestJob.findMany({
    where:{
      shop,
      mode:"TEST",
      status:"QUEUED",
      dueAt:{lte:now},
      ...(pausedIds.length ? { workflowId: { notIn: pausedIds } } : {}),
    },
    select:{id:true},
    orderBy:[{dueAt:"asc"},{stepIndex:"asc"},{id:"asc"}],
    take,
  });
  if(!rows.length)return 0;
  const result=await db.automationTestJob.updateMany({where:{shop,mode:"TEST",id:{in:rows.map(r=>r.id)},status:"QUEUED",dueAt:{lte:now}},data:{status:"SIMULATED",reason:"Test only; no provider request",finishedAt:now}});
  return result.count;
}
