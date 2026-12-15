import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import prisma from "./db.server.ts";
import {normalizeLifecycleReceipt} from "./shopify-lifecycle.server.ts";
import {captureAndPlanTestEvent,processDueTestJobs,setWorkflowTestMode,reviseWorkflow} from "./automation-test-engine.server.ts";

const shop="automation-ci-"+randomUUID()+".myshopify.com";
const other=shop.replace("automation-ci","other-ci");
const time=new Date("2026-12-15T06:00:00Z");
const at=seconds=>new Date(time.getTime()+seconds*1000);
const event=(topic,id,seconds,deliveryId=randomUUID())=>normalizeLifecycleReceipt(topic,{id},new Headers({"X-Shopify-Webhook-Id":deliveryId,"X-Shopify-Event-Id":randomUUID(),"X-Shopify-Triggered-At":at(seconds).toISOString()}));
try {
  const template=await prisma.approvedWhatsAppTemplate.create({data:{shop,metaTemplateId:randomUUID(),name:"ci_order",language:"en",category:"UTILITY",components:JSON.stringify([{type:"BODY",text:"Order {{1}}"}])}});
  const step={templateId:template.id,delaySeconds:0,mapping:{"body.1":"order.number"}};
  const data={name:"Test order workflow",trigger:"ORDER_CREATED",stepsJson:JSON.stringify([step,{...step,delaySeconds:60}])};
  const draft=await prisma.automationWorkflowDraft.create({data:{shop,...data}});
  assert.equal(await setWorkflowTestMode(prisma,other,draft.id,1,true,time),false);
  assert.equal(await setWorkflowTestMode(prisma,shop,draft.id,1,true,time),true);
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CREATE",101,-1));
  assert.equal(await prisma.automationTestJob.count({where:{shop}}),0,"No retrospective schedule");
  const created=event("ORDERS_CREATE",102,0);
  await captureAndPlanTestEvent(prisma,shop,created);
  await captureAndPlanTestEvent(prisma,shop,created);
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CREATE",102,1));
  assert.equal(await prisma.automationTestJob.count({where:{shop}}),2,"One workflow per semantic event");
  assert.equal(await processDueTestJobs(prisma,other,at(0)),0);
  assert.equal(await processDueTestJobs(prisma,shop,at(0)),1);
  assert.equal(await processDueTestJobs(prisma,shop,at(0)),0);
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CANCELLED",102,1));
  assert.equal(await processDueTestJobs(prisma,shop,at(60)),0,"Cancellation blocks delayed job");
  assert.equal(await prisma.automationTestJob.count({where:{shop,status:"SIMULATED"}}),1);
  assert.equal(await prisma.automationTestJob.count({where:{shop,status:"CANCELLED"}}),1);
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CANCELLED",103,2));
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CREATE",103,1));
  assert.equal(await prisma.automationTestJob.count({where:{shop}}),2,"No resurrection after out-of-order cancellation");
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CREATE",104,3));
  assert.equal(await reviseWorkflow(prisma,shop,draft.id,1,data),false,"Stale revision rejected");
  assert.equal(await reviseWorkflow(prisma,shop,draft.id,2,data),true);
  assert.equal(await prisma.automationTestJob.count({where:{shop,status:"QUEUED"}}),0);
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CREATE",105,4));
  assert.equal(await prisma.automationTestJob.count({where:{shop}}),4,"Editing disables test workflow");
  assert.equal(await prisma.whatsAppMessage.count({where:{shop}}),0,"No provider messages");
  console.log("Passed durable test workflow scheduling, event deduplication, due-time execution, tenant isolation, cancellation, revision protection and zero-message safety.");
} finally {
  await prisma.automationTestJob.deleteMany({where:{shop}});
  await prisma.shopifyLifecycleReceipt.deleteMany({where:{shop}});
  await prisma.automationWorkflowDraft.deleteMany({where:{shop}});
  await prisma.approvedWhatsAppTemplate.deleteMany({where:{shop}});
}
