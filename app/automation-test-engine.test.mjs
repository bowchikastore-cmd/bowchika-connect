import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import prisma from "./db.server.ts";
import {normalizeLifecycleReceipt} from "./shopify-lifecycle.server.ts";
import {captureAndPlanTestEvent,processDueTestJobs,setWorkflowTestMode,pauseWorkflowMode,reviseWorkflow,deleteWorkflow,validateLiveWorkflow,liveAutomationAllowed} from "./automation-test-engine.server.ts";
import {planRetentionJobsForShop} from "./retention-automation.server.ts";

const shop="automation-ci-"+randomUUID()+".myshopify.com";
const other=shop.replace("automation-ci","other-ci");
const time=new Date("2026-12-15T06:00:00Z");
const at=seconds=>new Date(time.getTime()+seconds*1000);
const event=(topic,id,seconds,deliveryId=randomUUID())=>normalizeLifecycleReceipt(topic,{id},new Headers({"X-Shopify-Webhook-Id":deliveryId,"X-Shopify-Event-Id":randomUUID(),"X-Shopify-Triggered-At":at(seconds).toISOString()}));
try {
  const template=await prisma.approvedWhatsAppTemplate.create({data:{shop,metaTemplateId:randomUUID(),name:"ci_order",language:"en",category:"UTILITY",components:JSON.stringify([{type:"BODY",text:"Order {{1}}"}])}});
  const step={templateId:template.id,delaySeconds:0,mapping:{"body.1":"order.number"}};
  assert.equal(liveAutomationAllowed(shop),false);
  assert.doesNotThrow(()=>validateLiveWorkflow("Payment","ORDER_PAID",[step],[template]));
  assert.throws(()=>validateLiveWorkflow("Marketing","ORDER_PAID",[step],[{...template,category:"MARKETING"}]),/utility/);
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
  const paid=await prisma.automationWorkflowDraft.create({data:{shop,...data,name:"Payment received",trigger:"ORDER_PAID",stepsJson:JSON.stringify([step])}});
  assert.equal(await setWorkflowTestMode(prisma,shop,paid.id,1,true,time),true);
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CREATE",106,5));
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:paid.id}}),0,"An order is not proof of payment");
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_PAID",106,6));
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_PAID",106,7));
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:paid.id}}),1,"Duplicate payment events schedule once");
  assert.equal(await processDueTestJobs(prisma,shop,at(7)),1);
  assert.equal(await prisma.whatsAppMessage.count({where:{shop}}),0,"No provider messages");

  // Pause & resume preserves queued jobs while holding execution; delete cancels queued jobs.
  const mktTemplate=await prisma.approvedWhatsAppTemplate.create({data:{shop,metaTemplateId:randomUUID(),name:"ci_abandon",language:"en",category:"MARKETING",components:JSON.stringify([{type:"BODY",text:"Left {{1}} in cart"}])}});
  const abandonStep={templateId:mktTemplate.id,delaySeconds:60,mapping:{"body.1":"checkout.items"}};
  assert.doesNotThrow(()=>validateLiveWorkflow("Abandon","ABANDONED_CHECKOUT",[abandonStep],[mktTemplate]));
  const abandonDraft=await prisma.automationWorkflowDraft.create({data:{shop,name:"Abandoned Cart",category:"ABANDONED_CHECKOUT",trigger:"ABANDONED_CHECKOUT",conditionsJson:"{}",stepsJson:JSON.stringify([abandonStep])}});
  assert.equal(await setWorkflowTestMode(prisma,shop,abandonDraft.id,1,true,time),true);
  const checkoutEvt=normalizeLifecycleReceipt("CHECKOUTS_UPDATE",{token:"tok_pause_1",line_items:[{title:"Tee",quantity:1}]},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(10).toISOString()}));
  await captureAndPlanTestEvent(prisma,shop,checkoutEvt,{checkoutSnapshot:{id:"gid://shopify/Checkout/tok_pause_1",checkoutToken:"tok_pause_1",customerId:"gid://shopify/Customer/901",customerEmail:"a@test.invalid",customerPhone:"+919000000901",customerName:"Alex",abandonedCheckoutUrl:null,totalPrice:999,currencyCode:"INR",lineItemsJson:JSON.stringify([{title:"Tee",quantity:1}]),completedAt:null,createdAtShopify:at(10),updatedAtShopify:at(10)}});
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:abandonDraft.id,status:"QUEUED"}}),1);
  assert.equal(await pauseWorkflowMode(prisma,shop,abandonDraft.id,2,"TEST",true,at(20)),true);
  assert.equal(await processDueTestJobs(prisma,shop,at(100)),0,"Paused workflow holds queued jobs");
  assert.equal(await pauseWorkflowMode(prisma,shop,abandonDraft.id,2,"TEST",false,at(101)),true);
  // Simulate order completion stopping abandoned checkout before job runs.
  await captureAndPlanTestEvent(prisma,shop,event("ORDERS_CREATE",901,102),{customerId:"gid://shopify/Customer/901",customerPhone:"+919000000901",customerEmail:"a@test.invalid"});
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:abandonDraft.id,status:"CANCELLED"}}),1,"Order creation cancels abandoned checkout job");
  assert.equal(await deleteWorkflow(prisma,shop,abandonDraft.id,at(105)),true);
  assert.equal(await prisma.automationWorkflowDraft.count({where:{shop,id:abandonDraft.id}}),0);

  // Retention workflow evaluation (Win-back) respects consent, suppression and deduplication.
  const vipCust=await prisma.shopifyCustomerMirror.create({data:{id:"gid://shopify/Customer/vip1",shop,firstName:"Maya",phone:"+919000000902",numberOfOrders:4,amountSpent:8000,whatsappOptIn:true,whatsappConsentState:"SUBSCRIBED",syncedAt:time}});
  await prisma.shopifyOrderMirror.create({data:{id:"gid://shopify/Order/vipord1",shop,customerId:vipCust.id,orderName:"#902",processedAt:at(-5),createdAtShopify:at(-5),totalPrice:2000,syncedAt:time}});
  const vipStep={templateId:mktTemplate.id,delaySeconds:0,mapping:{"body.1":"customer.firstName"}};
  const vipDraft=await prisma.automationWorkflowDraft.create({data:{shop,name:"VIP Thanks",category:"RETENTION",trigger:"VIP_APPRECIATION",conditionsJson:JSON.stringify({vipMinOrders:3,vipMinSpend:5000}),stepsJson:JSON.stringify([vipStep])}});
  assert.equal(await setWorkflowTestMode(prisma,shop,vipDraft.id,1,true,time),true);
  assert.equal(await planRetentionJobsForShop(prisma,shop,"TEST",at(120)),1);
  assert.equal(await planRetentionJobsForShop(prisma,shop,"TEST",at(125)),0,"Retention deduplicates per customer");
  assert.equal(await processDueTestJobs(prisma,shop,at(130)),1);

  console.log("Passed durable test workflow scheduling, event deduplication, pause/resume/delete, abandoned-checkout purchase stop, retention planning, and zero-message safety.");
} finally {
  await prisma.shopifyOrderMirror.deleteMany({where:{shop}});
  await prisma.shopifyCustomerMirror.deleteMany({where:{shop}});
  await prisma.shopifyAbandonedCheckoutMirror.deleteMany({where:{shop}});
  await prisma.automationTestJob.deleteMany({where:{shop}});
  await prisma.shopifyLifecycleReceipt.deleteMany({where:{shop}});
  await prisma.automationWorkflowDraft.deleteMany({where:{shop}});
  await prisma.approvedWhatsAppTemplate.deleteMany({where:{shop}});
}
