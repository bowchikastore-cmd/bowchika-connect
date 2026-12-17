import type { PrismaClient } from "@prisma/client";
import {compose,customerValue} from "./composer";
import {verifiedOrderContext,type CommerceOrder} from "./automation-context";
import {liveAutomationAllowed,validateLiveWorkflow} from "./automation-test-engine.server";
import {unauthenticated} from "./shopify.server";
import {buildWhatsAppTemplatePayload} from "./whatsapp-shared";
import {getWhatsAppDeliverySettings,getWhatsAppConfig,sendAndPersistWhatsAppMessage,uncertainSend} from "./whatsapp.server";

const query=`#graphql
query ConnectAutomationOrder($id:ID!){
  order(id:$id){
    id name cancelledAt displayFinancialStatus phone
    currentTotalPriceSet{shopMoney{amount currencyCode}}
    shippingAddress{address1 address2 city province zip country phone}
    customer{id firstName lastName numberOfOrders amountSpent{amount currencyCode} defaultEmailAddress{emailAddress} defaultPhoneNumber{phoneNumber whatsAppMarketingConsent{state updatedAt}}}
    lineItems(first:20){pageInfo{hasNextPage} nodes{name quantity}}
  }
}`;
async function readOrder(shop:string,id:string){
  const {admin}=await unauthenticated.admin(shop);
  const response=await admin.graphql(query,{variables:{id}});
  const body=await response.json() as {data?:{order:CommerceOrder|null};errors?:unknown[]};
  if(!response.ok||body.errors?.length)throw new Error("Shopify order lookup failed");
  return body.data?.order??null;
}
const successStates=["SENT","DELIVERED","READ"];
export async function processDueLiveAutomation(db:PrismaClient,shop:string,now=new Date()){
  if(!liveAutomationAllowed(shop))return {processed:0,dueCount:0,disabled:true};
  if(!(await getWhatsAppDeliverySettings(db,shop)).master)return {processed:0,dueCount:0,disabled:true};
  // Interrupted claims are never blindly resent. Reconcile the existing
  // message record, or expose an uncertain result for manual review.
  const stalled=await db.automationTestJob.findFirst({where:{shop,mode:"LIVE",status:"PROCESSING",startedAt:{lt:new Date(now.getTime()-15*60_000)}},select:{id:true}});
  if(stalled){
    const prior=await db.whatsAppMessage.findUnique({where:{shop_clientRequestId:{shop,clientRequestId:"automation:"+stalled.id}},select:{id:true,status:true}});
    await db.automationTestJob.updateMany({where:{shop,id:stalled.id,status:"PROCESSING"},data:{status:prior&&successStates.includes(prior.status)?"SENT":prior?.status==="FAILED"?"FAILED":"NEEDS_REVIEW",messageId:prior?.id,reason:"Recovered interrupted execution; never automatically resend",finishedAt:now}});
  }
  const job=await db.automationTestJob.findFirst({where:{shop,mode:"LIVE",status:"QUEUED",dueAt:{lte:now}},orderBy:[{dueAt:"asc"},{stepIndex:"asc"},{id:"asc"}]});
  if(!job)return {processed:0,dueCount:0};
  let claimed=false;
  const finish=async(status:string,reason:string,messageId?:string)=>{
    await db.automationTestJob.updateMany({where:{shop,id:job.id,mode:"LIVE",status:claimed?"PROCESSING":"QUEUED"},data:{status,reason,finishedAt:new Date(),messageId}});
    return {processed:1,dueCount:1};
  };
  if(now.getTime()-job.dueAt.getTime()>48*3600_000)return finish("SKIPPED","Stale event; not sent");
  const draft=await db.automationWorkflowDraft.findFirst({where:{shop,id:job.workflowId,revision:job.workflowRevision,liveEnabledAt:{not:null}}});
  if(!draft)return finish("CANCELLED","Workflow changed or disabled");
  const templates=await db.approvedWhatsAppTemplate.findMany({where:{shop},select:{id:true,name:true,language:true,category:true,components:true}});
  let valid;
  try{valid=validateLiveWorkflow(draft.name,draft.trigger,JSON.parse(draft.stepsJson),templates);}catch{return finish("SKIPPED","Template or workflow no longer eligible");}
  const step=valid.steps[job.stepIndex],template=templates.find(t=>t.id===job.templateId);
  if(!step||step.templateId!==job.templateId||!template)return finish("SKIPPED","Template mapping changed");
  // Later steps must not send after a prior failed/skipped/unresolved step.
  if(job.stepIndex>0){
    const prior=await db.automationTestJob.findFirst({where:{shop,mode:"LIVE",workflowId:job.workflowId,eventKey:job.eventKey,stepIndex:job.stepIndex-1},select:{status:true}});
    if(!prior||prior.status!=="SENT")return finish("SKIPPED","Previous step was not accepted");
  }
  const order=await readOrder(shop,job.orderId);
  const context=order?verifiedOrderContext(order,job.trigger):null;
  if(!context)return finish("SKIPPED","Current order or WhatsApp consent not eligible");
  if(await db.whatsAppContactSuppression.findUnique({where:{shop_phoneNumber:{shop,phoneNumber:context.phone}}}))return finish("SKIPPED","Recipient opted out");
  let composed;
  try{
    composed=compose(template.components,key=>{
      const source=step.mapping[key];
      if(source==="custom")return step.custom?.[key]??"";
      if(source.startsWith("customer."))return customerValue(source.slice(9),context.customer);
      return context.values[source]??"";
    });
  }catch{return finish("SKIPPED","Required live template field unavailable");}
  // India-specific utility templates containing a currency symbol must not use
  // a foreign currency value. The verified initial production store is INR.
  if(context.values["order.currency"]!=="INR")return finish("SKIPPED","Unexpected order currency");
  const config=getWhatsAppConfig();
  const claim=await db.automationTestJob.updateMany({where:{shop,id:job.id,mode:"LIVE",status:"QUEUED"},data:{status:"PROCESSING",startedAt:now}});
  if(claim.count!==1)return {processed:0,dueCount:0};
  claimed=true;
  try{
    if(!(await getWhatsAppDeliverySettings(db,shop)).master||
      !(await db.automationWorkflowDraft.findFirst({where:{shop,id:job.workflowId,revision:job.workflowRevision,liveEnabledAt:{not:null}},select:{id:true}}))||
      await db.whatsAppContactSuppression.findUnique({where:{shop_phoneNumber:{shop,phoneNumber:context.phone}}})||
      (job.trigger!=="ORDER_CANCELLED"&&await db.shopifyLifecycleReceipt.findFirst({where:{shop,orderId:job.orderId,trigger:"ORDER_CANCELLED"},select:{id:true}})))
      return finish("CANCELLED","Eligibility changed before sending");
    const sent=await sendAndPersistWhatsAppMessage(db,config,buildWhatsAppTemplatePayload(context.phone,template.name,template.language,composed.components),{shop,phoneNumber:context.phone,clientRequestId:"automation:"+job.id,type:"TEMPLATE",text:composed.preview});
    return finish(sent.whatsappMessageId?"SENT":uncertainSend(sent.error)?"NEEDS_REVIEW":"FAILED",sent.whatsappMessageId?"Accepted by Meta; delivery is tracked in Message Logs":"Provider rejected or acceptance uncertain",sent.pendingMessage.messageId);
  }catch{return finish("NEEDS_REVIEW","Send outcome unknown; do not retry automatically");}
}
