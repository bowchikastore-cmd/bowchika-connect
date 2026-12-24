import assert from "node:assert/strict";
import prisma from "./db.server.ts";
import {readExecutions,executionAction} from "./execution-view.server.ts";

const shop="execution-view-ci.myshopify.com", orderId="gid://shopify/Order/81591599441";
const dueAt=new Date(Date.now()+3600000);
const base={shop,orderId,mode:"LIVE",workflowId:"tracking",workflowRevision:1,workflowName:"Tracking",trigger:"TRACKING_ASSIGNED",templateName:"tracking",templateId:"sample",stepIndex:0,dueAt};
const url=q=>new URL("https://example.invalid/app/automations?tab=logs&"+q);
try{
  await prisma.shopifyOrderMirror.create({data:{shop,id:orderId,orderName:"#1594",customerName:"Example",customerPhone:"+919000000112"}});
  await prisma.automationTestJob.createMany({data:[
    ...Array.from({length:27},(_,i)=>({...base,eventKey:"track-"+i,status:"SENT"})),
    {...base,eventKey:"test",mode:"TEST"},
    {...base,eventKey:"other",orderId:orderId+"1",recipientPhone:"+919000000112"},
    {...base,eventKey:"checkout",orderId:"",checkoutId:"abc"}
  ]});
  const review=await prisma.automationTestJob.create({data:{...base,workflowId:"review",trigger:"PRODUCT_REVIEW_REQUEST",eventKey:"review"}});
  const result=await readExecutions(shop,url("workflowId=review&q=1594"));
  assert.equal(result.rows.length,1);
  assert.equal(result.rows[0].items.length,28);
  assert.equal(result.rows[0].customer,"Example");
  assert.equal((await readExecutions(shop,url(""))).rows.length,2);
  assert.equal((await readExecutions(shop,url("mode=ALL"))).rows.length,3);
  assert.equal((await readExecutions("other.myshopify.com",url(""))).rows.length,0);
  const form=new FormData();
  for(const [k,v] of Object.entries({orderId,target:review.id,due:dueAt.toISOString(),operation:"move",when:new Date(+dueAt+3600000).toISOString()}))form.set(k,v);
  assert.ok((await executionAction("other.myshopify.com",form)).error);
  assert.ok((await executionAction(shop,form)).success);
  form.set("operation","cancel");
  assert.ok((await executionAction(shop,form)).error);
  form.set("due",form.get("when"));
  assert.ok((await executionAction(shop,form)).success);
  const scheduled=await prisma.whatsAppCampaign.create({data:{id:"execution:81591599441:mock:MANUAL:mock",shop,name:"ci",templateId:"test",templateName:"test",templateLanguage:"en",templateComponents:"[]",audienceCount:1,scheduledAt:dueAt,status:"SCHEDULED",recipients:{create:{shop,phoneNumber:"+919000000112",nextAttemptAt:dueAt}}}});
  form.set("target",scheduled.id);
  form.set("due",dueAt.toISOString());
  assert.ok((await executionAction(shop,form)).success);
  assert.equal((await readExecutions(shop,url("q=1594"))).rows[0].items.find(i=>i.id===scheduled.id)?.status,"CANCELLED");
  assert.equal(await prisma.automationTestJob.count({where:{shop,status:"CANCELLED"}}),1);
} finally {
  await prisma.whatsAppCampaign.deleteMany({where:{shop}});
  await prisma.automationTestJob.deleteMany({where:{shop}});
  await prisma.shopifyOrderMirror.deleteMany({where:{shop}});
}
