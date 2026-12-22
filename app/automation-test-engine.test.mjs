import { automationJobPermitted, readAutomationControl, changeAutomationControl } from "./automation-control.server.ts";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import prisma from "./db.server.ts";
import {normalizeLifecycleReceipt} from "./shopify-lifecycle.server.ts";
import {captureAndPlanTestEvent,processDueTestJobs,setWorkflowTestMode,pauseWorkflowMode,reviseWorkflow,deleteWorkflow,validateLiveWorkflow,liveAutomationAllowed} from "./automation-test-engine.server.ts";
import {planRetentionJobsForShop} from "./retention-automation.server.ts";
import {shouldPollAbandonedCheckouts,syncAbandonedCheckoutsBatch,upsertAbandonedCheckoutAndPlan} from "./abandoned-checkout.server.ts";
import {processDueLiveAutomation} from "./automation-delivery.server.ts";
import {reconcileActiveShipmentsBatch,shouldReconcileShipments} from "./shipment-reconciliation.server.ts";
import {WhatsAppApiError} from "./whatsapp.server.ts";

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

  // Retention workflow evaluation (VIP) respects consent, suppression, early filtering, and resumable keyset pagination.
  const vipCust=await prisma.shopifyCustomerMirror.create({data:{id:"gid://shopify/Customer/vip1",shop,firstName:"Maya",phone:"+919000000902",numberOfOrders:4,amountSpent:8000,whatsappOptIn:true,whatsappConsentState:"SUBSCRIBED",syncedAt:time}});
  await prisma.shopifyOrderMirror.create({data:{id:"gid://shopify/Order/vipord1",shop,customerId:vipCust.id,orderName:"#902",processedAt:at(-5),createdAtShopify:at(-5),totalPrice:2000,syncedAt:time}});
  const vipCust2=await prisma.shopifyCustomerMirror.create({data:{id:"gid://shopify/Customer/vip2",shop,firstName:"Riya",phone:"+919000000903",numberOfOrders:5,amountSpent:9000,whatsappOptIn:true,whatsappConsentState:"SUBSCRIBED",syncedAt:time}});
  await prisma.shopifyOrderMirror.create({data:{id:"gid://shopify/Order/vipord2",shop,customerId:vipCust2.id,orderName:"#903",processedAt:at(-5),createdAtShopify:at(-5),totalPrice:3000,syncedAt:time}});
  const vipStep={templateId:mktTemplate.id,delaySeconds:0,mapping:{"body.1":"customer.firstName"}};
  const vipDraft=await prisma.automationWorkflowDraft.create({data:{shop,name:"VIP Thanks",category:"RETENTION",trigger:"VIP_APPRECIATION",conditionsJson:JSON.stringify({vipMinOrders:3,vipMinSpend:5000}),stepsJson:JSON.stringify([vipStep])}});
  assert.equal(await setWorkflowTestMode(prisma,shop,vipDraft.id,1,true,time),true);
  const retPage1=await planRetentionJobsForShop(prisma,shop,"TEST",at(120),{batchSize:1});
  assert.equal(retPage1.planned,1);assert.equal(retPage1.hasMore,true,"Keyset cursor advances past batch 1");
  const retPage2=await planRetentionJobsForShop(prisma,shop,"TEST",at(121),{batchSize:1});
  assert.equal(retPage2.planned,1);assert.equal(retPage2.hasMore,true);
  const retPage3=await planRetentionJobsForShop(prisma,shop,"TEST",at(122),{batchSize:1});
  assert.equal(retPage3.planned,0);assert.equal(retPage3.hasMore,false,"Sweep finished");
  const retCooldown=await planRetentionJobsForShop(prisma,shop,"TEST",at(125),{batchSize:1});
  assert.equal(retCooldown.planned,0,"Cooldown skips immediate re-scan");
  assert.equal(await processDueTestJobs(prisma,shop,at(130)),2);

  // Split shipments do not duplicate PRODUCT_REVIEW_REQUEST for the same order.
  const reviewDraft=await prisma.automationWorkflowDraft.create({data:{shop,name:"Review 7d",category:"RETENTION",trigger:"PRODUCT_REVIEW_REQUEST",conditionsJson:"{}",stepsJson:JSON.stringify([{templateId:mktTemplate.id,delaySeconds:604800,mapping:{"body.1":"order.number"}}])}});
  assert.equal(await setWorkflowTestMode(prisma,shop,reviewDraft.id,1,true,time),true);
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENT_EVENTS_CREATE",{fulfillment_id:701,order_id:700,status:"delivered"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(10).toISOString()})));
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENT_EVENTS_CREATE",{fulfillment_id:702,order_id:700,status:"delivered"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(15).toISOString()})));
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:reviewDraft.id}}),1,"Split shipments schedule one review request per order");

  // Genuine tracking updates on same fulfillment reschedule TRACKING_ASSIGNED, cancel stale QUEUED jobs, and work via SHIPMENT_CREATED preset fallback.
  const trkDraft=await prisma.automationWorkflowDraft.create({data:{shop,name:"Tracking Notify",category:"TRANSACTIONAL",trigger:"TRACKING_ASSIGNED",conditionsJson:"{}",stepsJson:JSON.stringify([step])}});
  assert.equal(await setWorkflowTestMode(prisma,shop,trkDraft.id,1,true,time),true);
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:801,order_id:800,status:"success",tracking_number:"AWB111",tracking_company:"Delhivery",destination:{phone:"+919000000811"}},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(20).toISOString()})),{destinationPhone:"+919000000811"});
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:801,order_id:800,status:"success",tracking_number:"AWB111",tracking_company:"Delhivery"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(25).toISOString()})));
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:trkDraft.id}}),1,"Identical tracking notification deduplicates");
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:801,order_id:800,status:"success",tracking_number:"AWB222",tracking_company:"BlueDart"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(30).toISOString()})));
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:trkDraft.id}}),2,"Genuine tracking number/carrier change creates updated job");
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:trkDraft.id,status:"CANCELLED"}}),1,"Rapid tracking change cancels superseded QUEUED tracking job");
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:trkDraft.id,status:"QUEUED"}}),1,"Only latest tracking update stays QUEUED");
  // Delayed out-of-order tracking webhook must not supersede newer tracking.
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:801,order_id:800,status:"success",tracking_number:"AWB000",tracking_company:"Old"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(22).toISOString()})));
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:trkDraft.id}}),2,"Out-of-order stale tracking webhook ignored");
  const trkFirstJob=await prisma.automationTestJob.findFirstOrThrow({where:{shop,workflowId:trkDraft.id,eventKey:{startsWith:"TRACKING_ASSIGNED:gid://shopify/Fulfillment/801:"}},orderBy:{createdAt:"asc"}});
  assert.equal(trkFirstJob.recipientPhone,"+919000000811","Fulfillment destination phone persisted on job");

  // Disable dedicated TRACKING_ASSIGNED workflow to verify fallback onto SHIPMENT_CREATED workflow (production preset setup).
  await prisma.automationWorkflowDraft.update({where:{id:trkDraft.id},data:{testPausedAt:time}});
  const shipFallbackDraft=await prisma.automationWorkflowDraft.create({data:{shop,name:"Shipment confirmation",category:"TRANSACTIONAL",trigger:"SHIPMENT_CREATED",conditionsJson:"{}",stepsJson:JSON.stringify([step])}});
  assert.equal(await setWorkflowTestMode(prisma,shop,shipFallbackDraft.id,1,true,time),true);
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENTS_CREATE",{id:810,order_id:809,status:"success",tracking_number:"FB111",tracking_company:"Delhivery"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(31).toISOString()})));
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:810,order_id:809,status:"success",shipment_status:"in_transit",tracking_number:"FB111",tracking_company:"Delhivery"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(32).toISOString()})));
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:shipFallbackDraft.id}}),1,"Fallback SHIPMENT_CREATED handles tracking-added without duplicating IN_TRANSIT on same tracking");
  await captureAndPlanTestEvent(prisma,shop,normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:810,order_id:809,status:"success",tracking_number:"FB222",tracking_company:"Delhivery"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(33).toISOString()})));
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:shipFallbackDraft.id,status:"CANCELLED"}}),1,"Fallback cancels prior QUEUED tracking on rapid update");
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:shipFallbackDraft.id,status:"QUEUED"}}),1,"Fallback queues only new tracking FB222");

  // Periodic active shipment reconciliation: disabled check, created_at+status scan with stale order.updatedAt, direct nodes refresh, historical safety, & backoff.
  let shipPageCalls=0;
  let directNodeDelivered=false;
  const mockShipmentAdmin={graphql:async(q,{variables})=>{
    if(q.includes("nodes(")){
      return Response.json({data:{nodes:directNodeDelivered?[{id:"gid://shopify/Order/809",name:"#809",cancelledAt:null,updatedAt:at(-259200).toISOString(),displayFulfillmentStatus:"FULFILLED",phone:"+919000000809",shippingAddress:{phone:"+919000000809",country:"India"},customer:{id:"gid://shopify/Customer/809",firstName:"Direct",lastName:"Buyer",numberOfOrders:1,defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000000809"}},fulfillments:[{id:"gid://shopify/Fulfillment/810",status:"SUCCESS",displayStatus:"FULFILLED",createdAt:at(31).toISOString(),updatedAt:at(45).toISOString(),deliveredAt:at(45).toISOString(),trackingInfo:[{company:"Delhivery",number:"FB222",url:null}],events:{nodes:[]}}]}]:[]}});
    }
    shipPageCalls++;
    assert.ok(variables.query.includes("fulfillment_status:shipped OR fulfillment_status:partial"),"Query does not filter by order.updatedAt");
    if(shipPageCalls===1){
      assert.equal(variables.after,null);
      return Response.json({data:{orders:{pageInfo:{hasNextPage:true,endCursor:"ship_cur_1"},nodes:[{id:"gid://shopify/Order/850",name:"#850",cancelledAt:null,updatedAt:at(-30).toISOString(),displayFulfillmentStatus:"FULFILLED",phone:"+919000000850",shippingAddress:{phone:"+919000000850",country:"India"},customer:{id:"gid://shopify/Customer/850",firstName:"Old",lastName:"Buyer",numberOfOrders:1,defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000000850"}},fulfillments:[{id:"gid://shopify/Fulfillment/8501",status:"SUCCESS",displayStatus:"FULFILLED",createdAt:at(-60).toISOString(),updatedAt:at(-30).toISOString(),deliveredAt:at(-30).toISOString(),trackingInfo:[{company:"Delhivery",number:"HIST1",url:null}],events:{nodes:[]}}]}]}}});
    }
    if(shipPageCalls===2){
      assert.equal(variables.after,"ship_cur_1");
      // Parent order.updatedAt stayed -3 days stale, while fulfillment.deliveredAt reflects manual delivery at at(40).
      return Response.json({data:{orders:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[{id:"gid://shopify/Order/851",name:"#851",cancelledAt:null,updatedAt:at(-259200).toISOString(),displayFulfillmentStatus:"FULFILLED",phone:"+919000000851",shippingAddress:{phone:"+919000000851",country:"India"},customer:{id:"gid://shopify/Customer/851",firstName:"New",lastName:"Buyer",numberOfOrders:1,defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000000851"}},fulfillments:[{id:"gid://shopify/Fulfillment/8511",status:"SUCCESS",displayStatus:"DELIVERED",createdAt:at(35).toISOString(),updatedAt:at(40).toISOString(),deliveredAt:at(40).toISOString(),trackingInfo:[{company:"Delhivery",number:"LIVE1",url:null}],events:{nodes:[{id:"ev851",status:"DELIVERED",happenedAt:at(40).toISOString()}]}}]}]}}});
    }
    return Response.json({errors:[{message:"Rate limited"}]});
  }};
  const delivDraft=await prisma.automationWorkflowDraft.create({data:{shop,name:"Delivery Notify",category:"TRANSACTIONAL",trigger:"DELIVERED",conditionsJson:"{}",stepsJson:JSON.stringify([step])}});
  assert.equal(await setWorkflowTestMode(prisma,shop,delivDraft.id,1,true,time),true);
  assert.equal(await shouldReconcileShipments(prisma,shop),null,"Reconciliation stays gated off when shop is not active dev/prod");
  const sp1=await reconcileActiveShipmentsBatch(prisma,shop,mockShipmentAdmin,{mode:"TEST",maxPages:1,now:at(50)});
  assert.equal(sp1.scanned,1);assert.equal(sp1.hasMore,true);
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:delivDraft.id}}),0,"Historical delivery before workflow enablement never schedules");
  directNodeDelivered=true;
  const sp2=await reconcileActiveShipmentsBatch(prisma,shop,mockShipmentAdmin,{mode:"TEST",maxPages:1,now:at(51)});
  assert.equal(sp2.scanned,2,"Scanned order page plus direct unconfirmed fulfillment node refresh");
  assert.equal(sp2.hasMore,false);
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:delivDraft.id,orderId:"gid://shopify/Order/851"}}),1,"Manual deliveredAt catchup works even with stale parent order.updatedAt");
  assert.equal(await prisma.automationTestJob.count({where:{shop,workflowId:delivDraft.id,orderId:"gid://shopify/Order/809"}}),1,"Direct nodes refresh detects manual delivery when orders scan skips it");
  const spErr=await reconcileActiveShipmentsBatch(prisma,shop,mockShipmentAdmin,{mode:"TEST",force:true,maxPages:1,now:at(52)});
  assert.ok(spErr.error);
  const spBackoff=await reconcileActiveShipmentsBatch(prisma,shop,mockShipmentAdmin,{mode:"TEST",maxPages:1,now:at(53)});
  assert.equal(spBackoff.skippedBackoff,true,"Shipment reconciliation honors error backoff");

  // Disabled abandoned checkout polling stays off; canonical identity + out-of-order + pagination + backoff work.
  assert.equal(await shouldPollAbandonedCheckouts(prisma,shop),null,"Polling disabled when no abandoned checkout workflow active");
  await prisma.$transaction(async tx=>{
    await upsertAbandonedCheckoutAndPlan(tx,shop,{id:"gid://shopify/Checkout/tok_canon",checkoutToken:"tok_canon",customerId:"gid://shopify/Customer/c1",customerEmail:"c1@test.invalid",customerPhone:"+919000000904",customerName:"Sam",abandonedCheckoutUrl:null,totalPrice:1500,currencyCode:"INR",lineItemsJson:JSON.stringify([{title:"Hoodie",quantity:1}]),completedAt:null,createdAtShopify:at(10),updatedAtShopify:at(50)},null,at(50));
    // Older snapshot must not overwrite newer totalPrice 1500, and GraphQL ID must merge into canonical checkout row.
    await upsertAbandonedCheckoutAndPlan(tx,shop,{id:"gid://shopify/AbandonedCheckout/9988",checkoutToken:null,customerId:"gid://shopify/Customer/c1",customerEmail:"c1@test.invalid",customerPhone:"+919000000904",customerName:"Old Sam",abandonedCheckoutUrl:"https://bowchika.in/checkouts/cn/tok_canon",totalPrice:999,currencyCode:"INR",lineItemsJson:JSON.stringify([{title:"Tee",quantity:1}]),completedAt:null,createdAtShopify:at(10),updatedAtShopify:at(20)},null,at(55));
  });
  assert.equal(await prisma.shopifyAbandonedCheckoutMirror.count({where:{shop,customerId:"gid://shopify/Customer/c1"}}),1,"Canonical checkout identity merges webhook & GraphQL");
  const canonRow=await prisma.shopifyAbandonedCheckoutMirror.findFirstOrThrow({where:{shop,customerId:"gid://shopify/Customer/c1"}});
  assert.equal(canonRow.totalPrice,1500,"Older snapshot did not overwrite newer totalPrice");
  assert.equal(canonRow.abandonedCheckoutUrl,"https://bowchika.in/checkouts/cn/tok_canon");

  let pageCalls=0;
  const mockAdmin={graphql:async(_q,{variables})=>{
    pageCalls++;
    if(pageCalls===1){
      assert.equal(variables.after,null);
      return Response.json({data:{abandonedCheckouts:{pageInfo:{hasNextPage:true,endCursor:"cur_1"},nodes:[{id:"gid://shopify/AbandonedCheckout/501",createdAt:at(10).toISOString(),updatedAt:at(10).toISOString(),completedAt:null,abandonedCheckoutUrl:null,totalPriceSet:{shopMoney:{amount:"500",currencyCode:"INR"}},shippingAddress:null,customer:{id:"gid://shopify/Customer/501",firstName:"A",lastName:"B",numberOfOrders:0,amountSpent:{amount:"0",currencyCode:"INR"},defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000000501",whatsAppMarketingConsent:{state:"SUBSCRIBED",updatedAt:null}}},lineItems:{nodes:[{title:"Cap",quantity:1}]}}]}}});
    }
    if(pageCalls===2){
      assert.equal(variables.after,"cur_1");
      return Response.json({data:{abandonedCheckouts:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[{id:"gid://shopify/AbandonedCheckout/502",createdAt:at(11).toISOString(),updatedAt:at(11).toISOString(),completedAt:null,abandonedCheckoutUrl:null,totalPriceSet:{shopMoney:{amount:"600",currencyCode:"INR"}},shippingAddress:null,customer:{id:"gid://shopify/Customer/502",firstName:"C",lastName:"D",numberOfOrders:0,amountSpent:{amount:"0",currencyCode:"INR"},defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000000502",whatsAppMarketingConsent:{state:"SUBSCRIBED",updatedAt:null}}},lineItems:{nodes:[{title:"Socks",quantity:1}]}}]}}});
    }
    return Response.json({errors:[{message:"Transient error"}]});
  }};
  const p1=await syncAbandonedCheckoutsBatch(prisma,shop,mockAdmin,{maxPages:1,now:at(60)});
  assert.equal(p1.synced,1);assert.equal(p1.hasMore,true);
  const p2=await syncAbandonedCheckoutsBatch(prisma,shop,mockAdmin,{maxPages:1,now:at(61)});
  assert.equal(p2.synced,1);assert.equal(p2.hasMore,false);
  const pErr=await syncAbandonedCheckoutsBatch(prisma,shop,mockAdmin,{maxPages:1,now:at(62)});
  assert.ok(pErr.error);
  const pBackoff=await syncAbandonedCheckoutsBatch(prisma,shop,mockAdmin,{maxPages:1,now:at(63)});
  assert.equal(pBackoff.skippedBackoff,true,"Error backoff blocks immediate retry");

  // Live delivery: consent fail-closed, retry sequencing (deferral + backoff), and post-sent progression.
  const prodShop="2dcdue-dq.myshopify.com";
  const prevEnv={
    BOWCHIKA_PROD_SHOP:process.env.BOWCHIKA_PROD_SHOP,
    BOWCHIKA_DEV_SHOP:process.env.BOWCHIKA_DEV_SHOP,
    SHOPIFY_APP_URL:process.env.SHOPIFY_APP_URL,
    BOWCHIKA_SENDER_ENGINE:process.env.BOWCHIKA_SENDER_ENGINE,
    BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED:process.env.BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED,
    BOWCHIKA_AUTOMATIONS_ENABLED:process.env.BOWCHIKA_AUTOMATIONS_ENABLED,
    WHATSAPP_EMERGENCY_STOP:process.env.WHATSAPP_EMERGENCY_STOP,
    WHATSAPP_SHOP_DOMAIN:process.env.WHATSAPP_SHOP_DOMAIN,
    WHATSAPP_PHONE_NUMBER_ID:process.env.WHATSAPP_PHONE_NUMBER_ID,
    WHATSAPP_ACCESS_TOKEN:process.env.WHATSAPP_ACCESS_TOKEN,
  };
  try {
    Object.assign(process.env,{
      BOWCHIKA_PROD_SHOP:prodShop,
      BOWCHIKA_DEV_SHOP:"",
      SHOPIFY_APP_URL:"https://bowchika-connect-live.bowchika-global.workers.dev",
      BOWCHIKA_SENDER_ENGINE:"cloudflare",
      BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED:"true",
      BOWCHIKA_AUTOMATIONS_ENABLED:"true",
      WHATSAPP_EMERGENCY_STOP:"false",
      WHATSAPP_SHOP_DOMAIN:prodShop,
      WHATSAPP_PHONE_NUMBER_ID:"1234567890",
      WHATSAPP_ACCESS_TOKEN:"ci-fake-token",
    });
    await prisma.whatsAppDeliverySettings.upsert({where:{shop:prodShop},create:{shop:prodShop,masterEnabled:true,senderEngine:"cloudflare",automationEnabled:true,automationOwnerOnly:false},update:{masterEnabled:true,senderEngine:"cloudflare",automationEnabled:true,automationOwnerOnly:false}});
    const control=await readAutomationControl(prisma,prodShop);
    const owner={...control,ownerOnly:true,ownerPhone:"+919000000802",changedAt:at(0)};
    assert.equal(automationJobPermitted(owner,"+919000000802","UTILITY",at(1)),true);
    assert.equal(automationJobPermitted(owner,"+919000000803","UTILITY",at(1)),false);
    assert.equal(automationJobPermitted(owner,"+919000000802","MARKETING",at(1)),false);
    assert.equal(automationJobPermitted({...owner,enabled:false},"+919000000802","UTILITY",at(1)),false);
    assert.equal(automationJobPermitted({...owner,changedAt:at(2)},"+919000000802","UTILITY",at(1)),false);
    const liveTpl=await prisma.approvedWhatsAppTemplate.create({data:{shop:prodShop,metaTemplateId:randomUUID(),name:"ci_live_abandon",language:"en",category:"MARKETING",components:JSON.stringify([{type:"BODY",text:"Hi {{1}}"}])}});
    const liveDraft=await prisma.automationWorkflowDraft.create({data:{shop:prodShop,name:"Live Abandon",category:"ABANDONED_CHECKOUT",trigger:"ABANDONED_CHECKOUT",conditionsJson:"{}",stepsJson:JSON.stringify([{templateId:liveTpl.id,delaySeconds:0,mapping:{"body.1":"customer.firstName"}},{templateId:liveTpl.id,delaySeconds:0,mapping:{"body.1":"customer.firstName"}}]),liveEnabledAt:at(0),revision:1}});
    // 1. Checkout without verified customerId fails closed (even if mirror customer exists with SUBSCRIBED!).
    await prisma.shopifyAbandonedCheckoutMirror.create({data:{id:"gid://shopify/Checkout/no_cust",shop:prodShop,customerId:null,customerPhone:"+919000000801",customerName:"Guest",totalPrice:500,currencyCode:"INR",lineItemsJson:JSON.stringify([{title:"Tee",quantity:1}]),abandonedAt:at(5)}});
    await prisma.automationTestJob.create({data:{shop:prodShop,mode:"LIVE",workflowId:liveDraft.id,workflowRevision:1,workflowName:liveDraft.name,eventKey:"ABANDONED_CHECKOUT:gid://shopify/Checkout/no_cust",orderId:"",checkoutId:"gid://shopify/Checkout/no_cust",trigger:"ABANDONED_CHECKOUT",templateId:liveTpl.id,templateName:liveTpl.name,stepIndex:0,dueAt:at(10)}});
    await changeAutomationControl(prisma,prodShop,"master",false);
    const disabled=await processDueLiveAutomation(prisma,prodShop,at(10),{readCustomer:async()=>{throw Error("No customer lookup while off");}});
    assert.equal(disabled.disabled,true);
    assert.equal((await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,checkoutId:"gid://shopify/Checkout/no_cust"}})).status,"QUEUED");
    await changeAutomationControl(prisma,prodShop,"master",true);
    await processDueLiveAutomation(prisma,prodShop,at(10),{readCustomer:async()=>null,hasLiveOrderSince:async()=>false});
    const noCustJob=await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,checkoutId:"gid://shopify/Checkout/no_cust"}});
    assert.equal(noCustJob.status,"SKIPPED","Missing Shopify customer fails closed");

    // 2. Step 0 throttles -> retries; step 1 defers while step 0 is QUEUED -> sends after step 0 is SENT!
    await prisma.shopifyAbandonedCheckoutMirror.create({data:{id:"gid://shopify/Checkout/seq_1",shop:prodShop,customerId:"gid://shopify/Customer/seq1",customerPhone:"+919000000802",customerName:"Neha",totalPrice:800,currencyCode:"INR",lineItemsJson:JSON.stringify([{title:"Cap",quantity:1}]),abandonedAt:at(5)}});
    await prisma.automationTestJob.createMany({data:[
      {shop:prodShop,mode:"LIVE",workflowId:liveDraft.id,workflowRevision:1,workflowName:liveDraft.name,eventKey:"ABANDONED_CHECKOUT:gid://shopify/Checkout/seq_1",orderId:"",checkoutId:"gid://shopify/Checkout/seq_1",customerId:"gid://shopify/Customer/seq1",trigger:"ABANDONED_CHECKOUT",templateId:liveTpl.id,templateName:liveTpl.name,stepIndex:0,dueAt:at(10)},
      {shop:prodShop,mode:"LIVE",workflowId:liveDraft.id,workflowRevision:1,workflowName:liveDraft.name,eventKey:"ABANDONED_CHECKOUT:gid://shopify/Checkout/seq_1",orderId:"",checkoutId:"gid://shopify/Checkout/seq_1",customerId:"gid://shopify/Customer/seq1",trigger:"ABANDONED_CHECKOUT",templateId:liveTpl.id,templateName:liveTpl.name,stepIndex:1,dueAt:at(10)},
    ]});
    let attemptNum=0;
    const mockDeps={
      hasLiveOrderSince:async()=>false,
      readCustomer:async()=>({id:"gid://shopify/Customer/seq1",firstName:"Neha",lastName:"K",numberOfOrders:1,amountSpent:{amount:"800",currencyCode:"INR"},defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000000802",whatsAppMarketingConsent:{state:"SUBSCRIBED",updatedAt:null}}}),
      sendMessage:async(db,_cfg,_payload,input)=>{
        attemptNum++;
        const conv=await db.whatsAppConversation.upsert({where:{shop_phoneNumber:{shop:prodShop,phoneNumber:input.phoneNumber}},create:{shop:prodShop,phoneNumber:input.phoneNumber},update:{}});
        const msg=await db.whatsAppMessage.create({data:{shop:prodShop,conversationId:conv.id,direction:"OUTBOUND",type:"TEMPLATE",text:input.text,status:attemptNum===1?"FAILED":"SENT",clientRequestId:input.clientRequestId,whatsappMessageId:attemptNum===1?null:"wamid.seq."+attemptNum}});
        return attemptNum===1
          ? {pendingMessage:{conversationId:conv.id,messageId:msg.id},whatsappMessageId:null,error:new WhatsAppApiError(429,130429,"Throttle",true)}
          : {pendingMessage:{conversationId:conv.id,messageId:msg.id},whatsappMessageId:"wamid.seq."+attemptNum,error:null};
      },
    };
    await processDueLiveAutomation(prisma,prodShop,at(10),mockDeps);
    const step0AfterThrottle=await prisma.automationTestJob.findUniqueOrThrow({where:{shop_workflowId_eventKey_stepIndex:{shop:prodShop,workflowId:liveDraft.id,eventKey:"ABANDONED_CHECKOUT:gid://shopify/Checkout/seq_1",stepIndex:0}}});
    assert.equal(step0AfterThrottle.status,"QUEUED","Throttled step 0 stays QUEUED for retry");
    // Now step 1 runs at at(11) while step 0 is waiting for retry at at(130): step 1 must DEFER, not SKIP!
    await processDueLiveAutomation(prisma,prodShop,at(11),mockDeps);
    const step1Deferred=await prisma.automationTestJob.findUniqueOrThrow({where:{shop_workflowId_eventKey_stepIndex:{shop:prodShop,workflowId:liveDraft.id,eventKey:"ABANDONED_CHECKOUT:gid://shopify/Checkout/seq_1",stepIndex:1}}});
    assert.equal(step1Deferred.status,"QUEUED","Step 1 defers while step 0 is still queued for retry");
    // Fast-forward past retry backoff: step 0 succeeds, then step 1 succeeds!
    await processDueLiveAutomation(prisma,prodShop,at(200),mockDeps);
    const step0Sent=await prisma.automationTestJob.findUniqueOrThrow({where:{shop_workflowId_eventKey_stepIndex:{shop:prodShop,workflowId:liveDraft.id,eventKey:"ABANDONED_CHECKOUT:gid://shopify/Checkout/seq_1",stepIndex:0}}});
    assert.equal(step0Sent.status,"SENT");
    await processDueLiveAutomation(prisma,prodShop,at(300),mockDeps);
    const step1Sent=await prisma.automationTestJob.findUniqueOrThrow({where:{shop_workflowId_eventKey_stepIndex:{shop:prodShop,workflowId:liveDraft.id,eventKey:"ABANDONED_CHECKOUT:gid://shopify/Checkout/seq_1",stepIndex:1}}});
    assert.equal(step1Sent.status,"SENT");

    // 3. Stale queued/in-flight tracking job (AWB_OLD) skips safely when Shopify order already holds AWB_NEW.
    const shipTpl=await prisma.approvedWhatsAppTemplate.create({data:{shop:prodShop,metaTemplateId:randomUUID(),name:"bc_shipment_confirmed_v1",language:"en",category:"UTILITY",components:JSON.stringify([{type:"BODY",text:"Hi {{1}} order {{2}} AWB {{3}} via {{4}}"}])}});
    const shipDraft=await prisma.automationWorkflowDraft.create({data:{shop:prodShop,name:"Shipment confirmation",category:"TRANSACTIONAL",trigger:"SHIPMENT_CREATED",conditionsJson:"{}",stepsJson:JSON.stringify([{templateId:shipTpl.id,delaySeconds:0,mapping:{"body.1":"customer.firstName","body.2":"order.number","body.3":"shipment.trackingNumber","body.4":"shipment.carrier"}}]),liveEnabledAt:at(0),revision:1}});
    const staleSig=(await import("./shopify-lifecycle.server.ts")).computeTrackingSignature([{number:"AWB_OLD",company:"Delhivery"}]);
    await prisma.automationTestJob.create({data:{shop:prodShop,mode:"LIVE",workflowId:shipDraft.id,workflowRevision:1,workflowName:shipDraft.name,eventKey:`TRACKING_ASSIGNED:gid://shopify/Fulfillment/911:${staleSig}`,orderId:"gid://shopify/Order/910",fulfillmentId:"gid://shopify/Fulfillment/911",customerId:"gid://shopify/Customer/seq1",trigger:"TRACKING_ASSIGNED",templateId:shipTpl.id,templateName:shipTpl.name,stepIndex:0,dueAt:at(310)}});
    let shipSendCount=0;
    await processDueLiveAutomation(prisma,prodShop,at(310),{
      readOrder:async()=>({id:"gid://shopify/Order/910",name:"#910",email:null,cancelledAt:null,displayFinancialStatus:"PAID",displayFulfillmentStatus:"FULFILLED",phone:"+919000000802",currentTotalPriceSet:{shopMoney:{amount:"999",currencyCode:"INR"}},shippingAddress:{address1:"A",address2:null,city:"Delhi",province:null,zip:null,country:"India",phone:"+919000000802"},customer:{id:"gid://shopify/Customer/seq1",firstName:"Neha",lastName:"K",numberOfOrders:1,amountSpent:{amount:"800",currencyCode:"INR"},defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000000802",whatsAppMarketingConsent:{state:"SUBSCRIBED",updatedAt:null}}},lineItems:{pageInfo:{hasNextPage:false},nodes:[{name:"Tee",quantity:1}]},fulfillments:[{id:"gid://shopify/Fulfillment/911",status:"SUCCESS",displayStatus:"IN_TRANSIT",trackingInfo:[{company:"Delhivery",number:"AWB_NEW",url:null}]}]}),
      sendMessage:async()=>{shipSendCount++;throw Error("Stale tracking job must not send newer tracking");},
    });
    assert.equal(shipSendCount,0,"Stale tracking job does not send duplicate AWB_NEW");
    const skippedStale=await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,workflowId:shipDraft.id,fulfillmentId:"gid://shopify/Fulfillment/911"}});
    assert.equal(skippedStale.status,"SKIPPED");

    // 4. Transactional Order #1595 lifecycle: first-time & guest customers with NEVER_SUBSCRIBED + recorded permission send, missing permission & STOP opt-out skip cleanly.
    const {recordTransactionalPermission,revokeTransactionalPermission}=await import("./automation-permission.server.ts");
    const orderTpl=await prisma.approvedWhatsAppTemplate.create({data:{shop:prodShop,metaTemplateId:randomUUID(),name:"order_details2",language:"en",category:"UTILITY",components:JSON.stringify([{type:"BODY",text:"Hi {{1}} order {{2}}"}])}});
    const orderDraft=await prisma.automationWorkflowDraft.create({data:{shop:prodShop,name:"Order Confirm Live",category:"TRANSACTIONAL",trigger:"ORDER_CREATED",conditionsJson:"{}",stepsJson:JSON.stringify([{templateId:orderTpl.id,delaySeconds:0,mapping:{"body.1":"customer.firstName","body.2":"order.number"}}]),liveEnabledAt:at(0),revision:1}});
    const delivTpl=await prisma.approvedWhatsAppTemplate.create({data:{shop:prodShop,metaTemplateId:randomUUID(),name:"bc_delivered_v1",language:"en",category:"UTILITY",components:JSON.stringify([{type:"BODY",text:"Delivered {{1}} order {{2}}"}])}});
    const delivLiveDraft=await prisma.automationWorkflowDraft.create({data:{shop:prodShop,name:"Delivered Live",category:"TRANSACTIONAL",trigger:"DELIVERED",conditionsJson:"{}",stepsJson:JSON.stringify([{templateId:delivTpl.id,delaySeconds:0,mapping:{"body.1":"customer.firstName","body.2":"order.number"}}]),liveEnabledAt:at(0),revision:1}});
    const reviewUtlTpl=await prisma.approvedWhatsAppTemplate.create({data:{shop:prodShop,metaTemplateId:randomUUID(),name:"bc_product_review_v1",language:"en",category:"UTILITY",components:JSON.stringify([{type:"BODY",text:"Review {{1}} order {{2}}"}])}});
    const reviewLiveDraft=await prisma.automationWorkflowDraft.create({data:{shop:prodShop,name:"Review Live",category:"RETENTION",trigger:"PRODUCT_REVIEW_REQUEST",conditionsJson:"{}",stepsJson:JSON.stringify([{templateId:reviewUtlTpl.id,delaySeconds:0,mapping:{"body.1":"customer.firstName","body.2":"order.number"}}]),liveEnabledAt:at(0),revision:1}});

    // A) Order #1595 without permission -> SKIPS with exact missing transactional permission reason (phone alone is never consent).
    await prisma.automationTestJob.create({data:{shop:prodShop,mode:"LIVE",workflowId:orderDraft.id,workflowRevision:1,workflowName:orderDraft.name,eventKey:"ORDER_CREATED:gid://shopify/Order/15950",orderId:"gid://shopify/Order/15950",customerId:"gid://shopify/Customer/15950",trigger:"ORDER_CREATED",templateId:orderTpl.id,templateName:orderTpl.name,stepIndex:0,dueAt:at(320)}});
    let sentTxCount=0;
    const txSendStub=async(db,_cfg,_payload,input)=>{
      sentTxCount++;
      const conv=await db.whatsAppConversation.upsert({where:{shop_phoneNumber:{shop:prodShop,phoneNumber:input.phoneNumber}},create:{shop:prodShop,phoneNumber:input.phoneNumber},update:{}});
      const msg=await db.whatsAppMessage.create({data:{shop:prodShop,conversationId:conv.id,direction:"OUTBOUND",type:"TEMPLATE",text:input.text,status:"SENT",clientRequestId:input.clientRequestId,whatsappMessageId:"wamid.tx."+sentTxCount}});
      return {pendingMessage:{conversationId:conv.id,messageId:msg.id},whatsappMessageId:"wamid.tx."+sentTxCount,error:null};
    };
    const makeOrder1595=(extra={})=>({
      id:"gid://shopify/Order/15950",name:"#1595",email:null,cancelledAt:null,displayFinancialStatus:"PENDING",displayFulfillmentStatus:"FULFILLED",phone:"+919000001595",tags:[],customAttributes:[],
      currentTotalPriceSet:{shopMoney:{amount:"1499",currencyCode:"INR"}},
      shippingAddress:{firstName:"Rohan",lastName:"V",name:"Rohan V",address1:"12 Park St",address2:null,city:"Mumbai",province:"MH",zip:"400001",country:"India",phone:"9000001595"},
      customer:{id:"gid://shopify/Customer/15950",firstName:"Rohan",lastName:"V",numberOfOrders:1,amountSpent:{amount:"1499",currencyCode:"INR"},defaultEmailAddress:null,metafield:null,defaultPhoneNumber:{phoneNumber:"+919000001595",whatsAppMarketingConsent:{state:"NEVER_SUBSCRIBED",updatedAt:null}}},
      lineItems:{pageInfo:{hasNextPage:false},nodes:[{name:"Jacket",quantity:1}]},
      fulfillments:[{id:"gid://shopify/Fulfillment/15951",status:"SUCCESS",displayStatus:"FULFILLED",deliveredAt:at(319).toISOString(),trackingInfo:[{company:"Delhivery",number:"TRK1595",url:null}],events:{nodes:[{id:"e1595",status:"DELIVERED",happenedAt:at(319).toISOString()}]}}],
      ...extra,
    });
    await processDueLiveAutomation(prisma,prodShop,at(320),{readOrder:async()=>makeOrder1595(),sendMessage:txSendStub});
    const skipped1595=await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,eventKey:"ORDER_CREATED:gid://shopify/Order/15950"}});
    assert.equal(skipped1595.status,"SKIPPED");
    assert.match(skipped1595.reason??"",/Missing verified transactional WhatsApp permission/);
    assert.equal(sentTxCount,0,"Phone alone does not grant transactional permission");

    // B) Record independent transactional permission (or checkout attribute) -> COD Order #1595 + manual delivery + review request succeed even with NEVER_SUBSCRIBED!
    await recordTransactionalPermission(prisma,{shop:prodShop,phoneNumber:"+919000001595",customerId:"gid://shopify/Customer/15950",orderId:"gid://shopify/Order/15950",source:"CHECKOUT_ATTRIBUTE",grantedAt:at(321)});
    await prisma.automationTestJob.createMany({data:[
      {shop:prodShop,mode:"LIVE",workflowId:orderDraft.id,workflowRevision:1,workflowName:orderDraft.name,eventKey:"ORDER_CREATED:gid://shopify/Order/15951",orderId:"gid://shopify/Order/15950",customerId:"gid://shopify/Customer/15950",trigger:"ORDER_CREATED",templateId:orderTpl.id,templateName:orderTpl.name,stepIndex:0,dueAt:at(322)},
      {shop:prodShop,mode:"LIVE",workflowId:delivLiveDraft.id,workflowRevision:1,workflowName:delivLiveDraft.name,eventKey:"DELIVERED:gid://shopify/Fulfillment/15951",orderId:"gid://shopify/Order/15950",fulfillmentId:"gid://shopify/Fulfillment/15951",customerId:"gid://shopify/Customer/15950",trigger:"DELIVERED",templateId:delivTpl.id,templateName:delivTpl.name,stepIndex:0,dueAt:at(323)},
      {shop:prodShop,mode:"LIVE",workflowId:reviewLiveDraft.id,workflowRevision:1,workflowName:reviewLiveDraft.name,eventKey:"PRODUCT_REVIEW_REQUEST:gid://shopify/Order/15950",orderId:"gid://shopify/Order/15950",customerId:"gid://shopify/Customer/15950",trigger:"PRODUCT_REVIEW_REQUEST",templateId:reviewUtlTpl.id,templateName:reviewUtlTpl.name,stepIndex:0,dueAt:at(324)},
    ]});
    for (const ts of [322,323,324]) {
      await processDueLiveAutomation(prisma,prodShop,at(ts),{readOrder:async()=>makeOrder1595(),sendMessage:txSendStub});
    }
    assert.equal(sentTxCount,3,"Order confirm, manual deliveredAt delivery confirm, and utility review request all send with NEVER_SUBSCRIBED");

    // C) Marketing workflow for same NEVER_SUBSCRIBED phone still stays strictly blocked.
    await prisma.shopifyAbandonedCheckoutMirror.create({data:{id:"gid://shopify/Checkout/1595_ab",shop:prodShop,customerId:"gid://shopify/Customer/15950",customerPhone:"+919000001595",customerName:"Rohan",totalPrice:1499,currencyCode:"INR",lineItemsJson:JSON.stringify([{title:"Jacket",quantity:1}]),abandonedAt:at(320)}});
    await prisma.automationTestJob.create({data:{shop:prodShop,mode:"LIVE",workflowId:liveDraft.id,workflowRevision:1,workflowName:liveDraft.name,eventKey:"ABANDONED_CHECKOUT:gid://shopify/Checkout/1595_ab",orderId:"",checkoutId:"gid://shopify/Checkout/1595_ab",customerId:"gid://shopify/Customer/15950",trigger:"ABANDONED_CHECKOUT",templateId:liveTpl.id,templateName:liveTpl.name,stepIndex:0,dueAt:at(325)}});
    await processDueLiveAutomation(prisma,prodShop,at(325),{
      hasLiveOrderSince:async()=>false,
      readCustomer:async()=>({id:"gid://shopify/Customer/15950",firstName:"Rohan",lastName:"V",numberOfOrders:1,amountSpent:{amount:"1499",currencyCode:"INR"},defaultEmailAddress:null,defaultPhoneNumber:{phoneNumber:"+919000001595",whatsAppMarketingConsent:{state:"NEVER_SUBSCRIBED",updatedAt:null}}}),
      sendMessage:txSendStub,
    });
    const skippedAbandon1595=await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,checkoutId:"gid://shopify/Checkout/1595_ab"}});
    assert.equal(skippedAbandon1595.status,"SKIPPED","Marketing checkout still blocked without SUBSCRIBED marketing consent");
    assert.match(skippedAbandon1595.reason??"",/NEVER_SUBSCRIBED/);

    // D) Revoking transactional permission (STOP/opt-out) immediately blocks future transactional orders.
    await revokeTransactionalPermission(prisma,{shop:prodShop,phoneNumber:"+919000001595",source:"WHATSAPP_OPT_OUT",revokedAt:at(326)});
    await prisma.automationTestJob.create({data:{shop:prodShop,mode:"LIVE",workflowId:orderDraft.id,workflowRevision:1,workflowName:orderDraft.name,eventKey:"ORDER_CREATED:gid://shopify/Order/15952",orderId:"gid://shopify/Order/15952",customerId:"gid://shopify/Customer/15950",trigger:"ORDER_CREATED",templateId:orderTpl.id,templateName:orderTpl.name,stepIndex:0,dueAt:at(327)}});
    await processDueLiveAutomation(prisma,prodShop,at(327),{readOrder:async()=>makeOrder1595({id:"gid://shopify/Order/15952",name:"#15952"}),sendMessage:txSendStub});
    const revokedJob=await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,eventKey:"ORDER_CREATED:gid://shopify/Order/15952"}});
    assert.equal(revokedJob.status,"SKIPPED");
    assert.match(revokedJob.reason??"",/revoked/);
    assert.equal(sentTxCount,3,"No message sent after STOP/revocation");

    // E) Webhook order hint (guest checkout note_attributes) stores transactional permission & works for returning customers + tracking updates.
    const {captureAndPlanLiveEvent}=await import("./automation-test-engine.server.ts");
    const {extractOrderPermissionSignal}=await import("./automation-context.ts");
    const guestSignal=extractOrderPermissionSignal({customAttributes:[{name:"whatsapp_order_updates",value:"true"}]});
    await captureAndPlanLiveEvent(prisma,prodShop,normalizeLifecycleReceipt("ORDERS_CREATE",{id:1600},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(328).toISOString()})),{customerId:null,customerPhone:"+919000001600",customerName:"Guest Buyer",permissionSignal:guestSignal});
    const storedGuestPerm=await prisma.whatsAppTransactionalPermission.findUniqueOrThrow({where:{shop_phoneNumber:{shop:prodShop,phoneNumber:"+919000001600"}}});
    assert.equal(storedGuestPerm.source,"CHECKOUT_ATTRIBUTE");
    await captureAndPlanLiveEvent(prisma,prodShop,normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:1601,order_id:1600,status:"success",tracking_number:"GST1",tracking_company:"Delhivery"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(329).toISOString()})));
    const guestOrderMock=async()=>({id:"gid://shopify/Order/1600",name:"#1600",email:null,cancelledAt:null,displayFinancialStatus:"PAID",displayFulfillmentStatus:"FULFILLED",phone:"+919000001600",tags:[],customAttributes:[],currentTotalPriceSet:{shopMoney:{amount:"799",currencyCode:"INR"}},shippingAddress:{name:"Guest Buyer",address1:"Bandra",address2:null,city:"Mumbai",province:"MH",zip:"400050",country:"India",phone:"+919000001600"},customer:null,lineItems:{pageInfo:{hasNextPage:false},nodes:[{name:"Cap",quantity:1}]},fulfillments:[{id:"gid://shopify/Fulfillment/1601",status:"SUCCESS",displayStatus:"IN_TRANSIT",trackingInfo:[{company:"Delhivery",number:"GST1",url:null}]}]});
    await processDueLiveAutomation(prisma,prodShop,at(329),{readOrder:guestOrderMock,sendMessage:txSendStub});
    await processDueLiveAutomation(prisma,prodShop,at(329),{readOrder:guestOrderMock,sendMessage:txSendStub});
    assert.equal(sentTxCount,5,"Guest checkout order confirm + tracking notification both send cleanly");

    // F) App Proxy rejects unauthenticated visitors & arbitrary unowned phone submissions, accepts verified customer phone.
    const {processVerifiedAppProxyConsent}=await import("./automation-permission.server.ts");
    const anonProxy=await processVerifiedAppProxyConsent({shop:prodShop,loggedInCustomerId:null,body:{phoneNumber:"+919000001777",consent:true}},{db:prisma,lookupCustomerPhones:async()=>new Set(["+919000001777"])});
    assert.equal(anonProxy.status,401,"Anonymous App Proxy write rejected");
    assert.equal(await prisma.whatsAppTransactionalPermission.findUnique({where:{shop_phoneNumber:{shop:prodShop,phoneNumber:"+919000001777"}}}),null);
    const foreignProxy=await processVerifiedAppProxyConsent({shop:prodShop,loggedInCustomerId:"777",body:{phoneNumber:"+919000001888",consent:true}},{db:prisma,lookupCustomerPhones:async()=>new Set(["+919000001777"])});
    assert.equal(foreignProxy.status,403,"App Proxy rejects arbitrary phone not owned by signed-in customer");
    assert.equal(await prisma.whatsAppTransactionalPermission.findUnique({where:{shop_phoneNumber:{shop:prodShop,phoneNumber:"+919000001888"}}}),null);
    const validProxy=await processVerifiedAppProxyConsent({shop:prodShop,loggedInCustomerId:"777",body:{phoneNumber:"9000001777",consent:true,channel:"shopify_checkout"}},{db:prisma,lookupCustomerPhones:async()=>new Set(["+919000001777"])});
    assert.equal(validProxy.status,200);
    assert.equal((await prisma.whatsAppTransactionalPermission.findUniqueOrThrow({where:{shop_phoneNumber:{shop:prodShop,phoneNumber:"+919000001777"}}})).source,"STOREFRONT_CHECKOUT_OPT_IN");

    // G) Stale order checkout attributes on an earlier order cannot revive permission after later WhatsApp STOP/revocation.
    await captureAndPlanLiveEvent(prisma,prodShop,normalizeLifecycleReceipt("ORDERS_CREATE",{id:1700},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(330).toISOString()})),{customerId:"gid://shopify/Customer/1700",customerPhone:"+919000001700",customerName:"First Buyer",permissionSignal:{status:"GRANTED",source:"CHECKOUT_ATTRIBUTE",evidence:"attr:whatsapp_order_updates=true",at:at(330)}});
    await revokeTransactionalPermission(prisma,{shop:prodShop,phoneNumber:"+919000001700",source:"WHATSAPP_OPT_OUT",revokedAt:at(335)});
    await captureAndPlanLiveEvent(prisma,prodShop,normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:1701,order_id:1700,status:"success",tracking_number:"TRK1700",tracking_company:"Delhivery"},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(340).toISOString()})),{customerId:"gid://shopify/Customer/1700",customerPhone:"+919000001700"});
    const staleOrderPayload=async()=>({id:"gid://shopify/Order/1700",name:"#1700",email:null,createdAt:at(330).toISOString(),processedAt:at(330).toISOString(),cancelledAt:null,displayFinancialStatus:"PAID",displayFulfillmentStatus:"FULFILLED",phone:"+919000001700",tags:[],customAttributes:[{key:"whatsapp_order_updates",value:"true"}],currentTotalPriceSet:{shopMoney:{amount:"599",currencyCode:"INR"}},shippingAddress:{firstName:"First",lastName:"Buyer",name:"First Buyer",address1:"Delhi",address2:null,city:"Delhi",province:"DL",zip:"110001",country:"India",phone:"+919000001700"},customer:{id:"gid://shopify/Customer/1700",firstName:"First",lastName:"Buyer",numberOfOrders:1,amountSpent:{amount:"599",currencyCode:"INR"},defaultEmailAddress:null,metafield:null,defaultPhoneNumber:{phoneNumber:"+919000001700",whatsAppMarketingConsent:{state:"NEVER_SUBSCRIBED",updatedAt:null}}},lineItems:{pageInfo:{hasNextPage:false},nodes:[{name:"Socks",quantity:1}]},fulfillments:[{id:"gid://shopify/Fulfillment/1701",status:"SUCCESS",displayStatus:"IN_TRANSIT",trackingInfo:[{company:"Delhivery",number:"TRK1700",url:null}]}]});
    // Flush queued jobs for Order 1700; BOTH order_created & tracking_assigned must SKIP as revoked (stale attribute from at(330) must NOT override STOP at(335)).
    await processDueLiveAutomation(prisma,prodShop,at(340),{readOrder:staleOrderPayload,sendMessage:txSendStub});
    await processDueLiveAutomation(prisma,prodShop,at(340),{readOrder:staleOrderPayload,sendMessage:txSendStub});
    assert.equal(sentTxCount,5,"Stale order attributes after STOP never send");
    const trk1700=await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,orderId:"gid://shopify/Order/1700",fulfillmentId:"gid://shopify/Fulfillment/1701"}});
    assert.equal(trk1700.status,"SKIPPED");
    assert.match(trk1700.reason??"",/revoked/);

    // H) Direct checkout link after failed cart revocation: customer granted at at(345), opted out via App Proxy at at(350) without entering phone on cart, then Shopify order arrives with stale cart true + at(345) -> MUST fail closed (OPTED_OUT)!
    const customer888Revoke=await processVerifiedAppProxyConsent(
      {shop:prodShop,loggedInCustomerId:"888",body:{consent:false,revokedAt:at(350).toISOString(),cartToken:"cart_direct_888"}},
      {db:prisma,lookupCustomerPhones:async()=>new Set()},
    );
    assert.equal(customer888Revoke.status,200,"Customer-scoped App Proxy revocation succeeds even before shipping phone is entered at checkout");
    await captureAndPlanLiveEvent(
      prisma,
      prodShop,
      normalizeLifecycleReceipt("ORDERS_CREATE",{id:1888},new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Triggered-At":at(352).toISOString()})),
      {
        customerId:"gid://shopify/Customer/888",
        customerPhone:"+919000001888",
        customerName:"Direct Checkout OptOut",
        permissionSignal:{status:"GRANTED",source:"CHECKOUT_ATTRIBUTE",evidence:"attr:whatsapp_order_updates=true",at:at(345)},
      },
    );
    const staleCartOrder888=async()=>({
      id:"gid://shopify/Order/1888",
      name:"#1888",
      email:null,
      createdAt:at(352).toISOString(),
      processedAt:at(352).toISOString(),
      cancelledAt:null,
      displayFinancialStatus:"PAID",
      displayFulfillmentStatus:"UNFULFILLED",
      phone:"+919000001888",
      tags:[],
      customAttributes:[
        {key:"whatsapp_order_updates",value:"true"},
        {key:"whatsapp_order_updates_at",value:at(345).toISOString()},
      ],
      currentTotalPriceSet:{shopMoney:{amount:"799",currencyCode:"INR"}},
      shippingAddress:{firstName:"Direct",lastName:"OptOut",name:"Direct OptOut",address1:"Delhi",address2:null,city:"Delhi",province:"DL",zip:"110001",country:"India",phone:"+919000001888"},
      customer:{id:"gid://shopify/Customer/888",firstName:"Direct",lastName:"OptOut",numberOfOrders:1,amountSpent:{amount:"799",currencyCode:"INR"},defaultEmailAddress:null,metafield:null,defaultPhoneNumber:{phoneNumber:"+919000001888",whatsAppMarketingConsent:{state:"NEVER_SUBSCRIBED",updatedAt:null}}},
      lineItems:{pageInfo:{hasNextPage:false},nodes:[{name:"Scarf",quantity:1}]},
      fulfillments:[],
    });
    await processDueLiveAutomation(prisma,prodShop,at(352),{readOrder:staleCartOrder888,sendMessage:txSendStub});
    assert.equal(sentTxCount,5,"Stale cart=true on direct checkout after App Proxy revocation MUST NOT send WhatsApp message");
    const job1888=await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,orderId:"gid://shopify/Order/1888"}});
    assert.equal(job1888.status,"SKIPPED");
    assert.match(job1888.reason??"",/revoked/i);

    // I) New customer with verified transactional checkout permission sends ORDER_CREATED even when Shopify marketing is UNSUBSCRIBED; marketing opt-out does not revoke stored transactional permission, while STOP blocks both.
    const unsubPhone="+919000001899";
    await recordTransactionalPermission(prisma,{shop:prodShop,phoneNumber:unsubPhone,customerId:"gid://shopify/Customer/1899",orderId:"gid://shopify/Order/1899",source:"CHECKOUT_ATTRIBUTE",grantedAt:at(360)});
    await prisma.automationTestJob.create({data:{shop:prodShop,mode:"LIVE",workflowId:orderDraft.id,workflowRevision:1,workflowName:orderDraft.name,eventKey:"ORDER_CREATED:gid://shopify/Order/1899",orderId:"gid://shopify/Order/1899",customerId:"gid://shopify/Customer/1899",trigger:"ORDER_CREATED",templateId:orderTpl.id,templateName:orderTpl.name,stepIndex:0,dueAt:at(365)}});
    const unsubOrder1899=async()=>({
      id:"gid://shopify/Order/1899",name:"#1899",email:null,createdAt:at(365).toISOString(),processedAt:at(365).toISOString(),cancelledAt:null,displayFinancialStatus:"PAID",displayFulfillmentStatus:"UNFULFILLED",phone:unsubPhone,tags:[],
      customAttributes:[{key:"whatsapp_order_updates",value:"true"},{key:"whatsapp_order_updates_at",value:at(360).toISOString()}],
      currentTotalPriceSet:{shopMoney:{amount:"899",currencyCode:"INR"}},
      shippingAddress:{firstName:"New",lastName:"Buyer",name:"New Buyer",address1:"Delhi",address2:null,city:"Delhi",province:"DL",zip:"110001",country:"India",phone:unsubPhone},
      customer:{id:"gid://shopify/Customer/1899",firstName:"New",lastName:"Buyer",numberOfOrders:1,amountSpent:{amount:"899",currencyCode:"INR"},defaultEmailAddress:null,metafield:null,defaultPhoneNumber:{phoneNumber:unsubPhone,whatsAppMarketingConsent:{state:"UNSUBSCRIBED",updatedAt:at(370).toISOString()}}},
      lineItems:{pageInfo:{hasNextPage:false},nodes:[{name:"Hat",quantity:1}]},
      fulfillments:[],
    });
    await processDueLiveAutomation(prisma,prodShop,at(365),{readOrder:unsubOrder1899,sendMessage:txSendStub});
    const job1899=await prisma.automationTestJob.findFirstOrThrow({where:{shop:prodShop,orderId:"gid://shopify/Order/1899"}});
    assert.equal(job1899.status,"SENT","New customer with verified transactional permission sends ORDER_CREATED even with marketing UNSUBSCRIBED");
    assert.equal(sentTxCount,6);
    const perm1899=await prisma.whatsAppTransactionalPermission.findUniqueOrThrow({where:{shop_phoneNumber:{shop:prodShop,phoneNumber:unsubPhone}}});
    assert.equal(perm1899.revokedAt,null,"Marketing UNSUBSCRIBED must not revoke verified transactional permission");
  } finally {
    for(const [k,v] of Object.entries(prevEnv)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    await prisma.whatsAppTransactionalPermission.deleteMany({where:{shop:prodShop}});
    await prisma.shopifyLifecycleReceipt.deleteMany({where:{shop:prodShop}});
    await prisma.whatsAppContactSuppression.deleteMany({where:{shop:prodShop}});
    await prisma.whatsAppMessage.deleteMany({where:{shop:prodShop}});
    await prisma.whatsAppConversation.deleteMany({where:{shop:prodShop}});
    await prisma.automationTestJob.deleteMany({where:{shop:prodShop}});
    await prisma.shopifyAbandonedCheckoutMirror.deleteMany({where:{shop:prodShop}});
    await prisma.automationWorkflowDraft.deleteMany({where:{shop:prodShop}});
    await prisma.approvedWhatsAppTemplate.deleteMany({where:{shop:prodShop}});
    await prisma.whatsAppDeliverySettings.deleteMany({where:{shop:prodShop}});
  }

  console.log("Passed durable workflow scheduling, event deduplication, pause/resume/delete, split-shipment review dedupe, resumable checkout/retention pagination, fail-closed consent, retry sequencing, and zero-message safety.");
} finally {
  await prisma.whatsAppTransactionalPermission.deleteMany({where:{shop}});
  await prisma.whatsAppContactSuppression.deleteMany({where:{shop}});
  await prisma.shopifyShipmentSyncState.deleteMany({where:{shop}});
  await prisma.automationRetentionState.deleteMany({where:{shop}});
  await prisma.shopifyAbandonedCheckoutSyncState.deleteMany({where:{shop}});
  await prisma.shopifyOrderMirror.deleteMany({where:{shop}});
  await prisma.shopifyCustomerMirror.deleteMany({where:{shop}});
  await prisma.shopifyAbandonedCheckoutMirror.deleteMany({where:{shop}});
  await prisma.automationTestJob.deleteMany({where:{shop}});
  await prisma.shopifyLifecycleReceipt.deleteMany({where:{shop}});
  await prisma.automationWorkflowDraft.deleteMany({where:{shop}});
  await prisma.approvedWhatsAppTemplate.deleteMany({where:{shop}});
}
