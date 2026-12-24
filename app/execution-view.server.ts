import prisma from "./db.server";
import { getWhatsAppDeliverySettings, getWhatsAppConfig, sendAndPersistWhatsAppMessage } from "./whatsapp.server";
import { normalizeE164Phone, getWhatsAppTemplateRequirements, buildWhatsAppTemplatePayload } from "./whatsapp-shared";
import { compose, campaignKey, templateFields, composeCampaign } from "./composer";
import { validateLiveWorkflow, liveAutomationAllowed } from "./automation-test-engine.server";
import { planDraftTimes, parseConditions } from "./automation-draft";
import { matchedLifecycleTriggers } from "./shopify-lifecycle.server";
import type { ShopifyLifecycleReceipt } from "@prisma/client";

const orderPrefix="gid://shopify/Order/";
const marker=(orderId:string)=>"execution:"+orderId.slice(orderPrefix.length)+":";
const supported=["ORDER_CREATED","ORDER_PAID","ORDER_CANCELLED","TRACKING_ASSIGNED","SHIPMENT_CREATED","IN_TRANSIT","OUT_FOR_DELIVERY","DELIVERED","PRODUCT_REVIEW_REQUEST"];
function evidence(events:ShopifyLifecycleReceipt[],trigger:string){
  if(!supported.includes(trigger))return;
  return events.find(r=>r.triggeredAt && matchedLifecycleTriggers(r).includes(trigger));
}
function itemSummary(raw:string){
  try{
    const items=JSON.parse(raw);
    if(Array.isArray(items))return items.map(i=>[i.name||i.title,i.quantity?"× "+i.quantity:""].join(" ").trim()).filter(Boolean).join(", ");
  }catch{ return ""; }
  return "";
}
export async function readExecutions(shop:string,url:URL){
  const p=url.searchParams;
  const page=Math.max(1,Math.min(100000,Number.parseInt(p.get("ordersPage")||"1",10)||1));
  const q=(p.get("q")||"").trim().slice(0,100);
  const workflowId=p.get("workflowId")||undefined;
  const mode=p.get("mode")==="TEST"?"TEST":p.get("mode")==="ALL"?undefined:"LIVE";
  const match={contains:q,...(process.env.DATABASE_URL?.startsWith("postgres")?{mode:"insensitive" as const}:{})};
  const phoneQ=q.replace(/[^0-9]/g,"");
  const searchOrders=q?await prisma.shopifyOrderMirror.findMany({where:{shop,OR:[
    {orderName:match},{customerName:match},...(phoneQ?[{customerPhone:{contains:phoneQ}}]:[])
  ]},select:{id:true},take:500}):[];
  // Select order groups first. Fetch their entire histories, including other workflows.
  const keys=await prisma.automationTestJob.groupBy({
    by:["orderId","mode"],where:{shop,mode,workflowId,orderId:{startsWith:orderPrefix},
      ...(q?{OR:[{orderId:{in:searchOrders.map(o=>o.id)}},{orderId:match},{recipientName:match},
        {recipientPhone:{contains:phoneQ||q}},{templateName:match},{workflowName:match}]}:{})},
    _max:{createdAt:true},orderBy:[{_max:{createdAt:"desc"}},{orderId:"desc"},{mode:"asc"}],
    take:51,skip:(page-1)*50
  });
  const groups=keys.slice(0,50),ids=groups.map(g=>g.orderId);
  const liveIds=groups.filter(g=>g.mode==="LIVE").map(g=>g.orderId);
  const prefixes=liveIds.map(id=>({startsWith:marker(id)}));
  const [orders,jobs,manual,scheduled,events]=await Promise.all([
    prisma.shopifyOrderMirror.findMany({where:{shop,id:{in:ids}},select:{id:true,orderName:true,customerPhone:true,customerName:true,createdAtShopify:true,processedAt:true,lineItemsJson:true,totalPrice:true,currencyCode:true,financialStatus:true,fulfillmentStatus:true}}),
    prisma.automationTestJob.findMany({where:{shop,orderId:{in:ids},mode},orderBy:[{createdAt:"asc"},{stepIndex:"asc"}]}),
    prefixes.length?prisma.whatsAppMessage.findMany({where:{shop,OR:prefixes.map(clientRequestId=>({clientRequestId}))}}):[],
    prefixes.length?prisma.whatsAppCampaign.findMany({where:{shop,OR:prefixes.map(id=>({id}))},include:{recipients:{where:{shop},take:1}}}):[],
    prisma.shopifyLifecycleReceipt.findMany({where:{shop,orderId:{in:liveIds}},orderBy:{receivedAt:"desc"}})
  ]);
  const messages=await prisma.whatsAppMessage.findMany({where:{shop,OR:[
    {id:{in:jobs.flatMap(j=>j.messageId?[j.messageId]:[])}},
    {whatsappMessageId:{in:scheduled.flatMap(c=>c.recipients.flatMap(r=>r.whatsappMessageId?[r.whatsappMessageId]:[]))}}
  ]}});
  const receipts=await prisma.whatsAppMessageStatusEvent.findMany({where:{shop,whatsappMessageId:{in:[...messages,...manual].flatMap(m=>m.whatsappMessageId?[m.whatsappMessageId]:[])}},select:{status:true,eventAt:true,whatsappMessageId:true},orderBy:{eventAt:"asc"}});
  function details(m?:typeof messages[number]){
    return {text:m?.text||"",conversation:m?.conversationId||"",sent:m?.createdAt.toISOString()||"",providerError:m?.providerError||"",
      receipts:receipts.filter(r=>r.whatsappMessageId===m?.whatsappMessageId).map(r=>({status:r.status,at:r.eventAt.toISOString()}))};
  }
  return {page,hasMore:keys.length>50,rows:groups.map(({orderId,mode})=>{
    const order=orders.find(o=>o.id===orderId);
    const history=jobs.filter(j=>j.orderId===orderId&&j.mode===mode);
    const rows=history.map(j=>{
      const m=messages.find(x=>x.id===j.messageId);
      return {id:j.id,source:j.id.startsWith("attached-")?"Added manually":"Automation",trigger:j.trigger,workflowId:j.workflowId,
        name:j.workflowName,step:j.stepIndex+1,template:j.templateName,templateId:j.templateId,attempts:j.attempts,
        due:j.dueAt.toISOString(),time:(j.status==="QUEUED"?j.nextAttemptAt||j.dueAt:m?.createdAt||j.finishedAt||j.dueAt).toISOString(),
        status:j.status==="SENT"?m?.status||j.status:j.status,reason:j.reason||"",phone:j.recipientPhone||"",...details(m)};
    });
    const prefix=marker(orderId);
    if(mode==="LIVE"){
      for(const m of manual.filter(x=>x.clientRequestId?.startsWith(prefix))){
        const [, ,templateId,trigger]=m.clientRequestId!.split(":");
        rows.push({id:m.id,source:"Manual",trigger,workflowId:"",name:"Manual message",step:1,template:m.text.split("\n")[0],templateId,attempts:1,
          due:"",time:m.createdAt.toISOString(),status:m.status,reason:"",phone:"",...details(m)});
      }
      for(const c of scheduled.filter(x=>x.id.startsWith(prefix))){
        const r=c.recipients[0];if(!r)continue;
        const m=r.whatsappMessageId?messages.find(x=>x.whatsappMessageId===r.whatsappMessageId):undefined;
        let preview="";
        try{preview=composeCampaign(c,r.snapshotJson).preview;}catch{preview="Template unavailable";}
        rows.push({id:c.id,source:"Scheduled manually",trigger:"MANUAL",workflowId:"",name:c.templateName,step:1,template:c.templateName,templateId:c.templateId,
          attempts:r.attempts,due:c.scheduledAt?.toISOString()||"",time:(m?.createdAt||r.sentAt||r.nextAttemptAt||c.scheduledAt||c.createdAt).toISOString(),
          status:m?.status||r.status,reason:r.error||"",phone:r.phoneNumber,...details(m),text:m?.text||preview});
      }
    }
    const evidenceRows=events.filter(r=>r.orderId===orderId);
    const resolved=new Set(manual.filter(m=>m.clientRequestId?.startsWith(prefix)&&["SENT","DELIVERED","READ"].includes(m.status)).map(m=>m.clientRequestId?.split(":")[5]).filter(Boolean));
    return {orderId,mode,number:order?.orderName||"#"+orderId.slice(orderPrefix.length),
      customer:order?.customerName||history.find(j=>j.recipientName)?.recipientName||"Customer",
      phone:normalizeE164Phone(order?.customerPhone||"")||"",placed:(order?.createdAtShopify||order?.processedAt)?.toISOString()||"",
      products:order?itemSummary(order.lineItemsJson):"",total:order?order.currencyCode+" "+order.totalPrice.toLocaleString("en-IN"):"",
      payment:order?.financialStatus||"",fulfilment:order?.fulfillmentStatus||"",tracking:evidenceRows.some(r=>r.hasTracking),
      evidence:supported.filter(t=>evidence(evidenceRows,t)),items:rows.sort((a,b)=>a.time.localeCompare(b.time)).map(e=>({...e,retried:mode==="LIVE"&&resolved.has(e.id)}))};
  })};
}

class ActionError extends Error {}
function requireAction(value:unknown,message:string):asserts value {
  if(!value)throw new ActionError(message);
}
export async function executionAction(shop:string,form:FormData){
  const field=(key:string)=>String(form.get(key)||"").trim();
  const orderId=field("orderId"),op=field("operation"),id=field("target");
  const future=()=>{
    const date=new Date(field("when"));
    requireAction(Number.isFinite(+date)&&+date>Date.now()+30000,"Choose a future time in IST.");
    return date;
  };
  try{
    requireAction(/^gid:\/\/shopify\/Order\/\d+$/.test(orderId),"Invalid order.");
    const scope={shop,orderId,mode:"LIVE"};
    requireAction(await prisma.automationTestJob.findFirst({where:scope,select:{id:true}}),"Refresh the order history.");
    const prefix=marker(orderId);
    if(op==="cancel"||op==="move"){
      const prev=new Date(field("due"));
      requireAction(+prev>Date.now()+30000,"This step is due or already being processed. Refresh first.");
      const dueAt=op==="move"?future():null;
      if(id.startsWith(prefix)){
        await prisma.$transaction(async tx=>{
          const where={shop,id,status:"SCHEDULED",scheduledAt:prev,audienceCount:1};
          const row=await tx.whatsAppCampaign.updateMany({where,data:dueAt?{scheduledAt:dueAt}:{status:"CANCELLED"}});
          requireAction(row.count===1,"Schedule already changed.");
          const r=await tx.whatsAppCampaignRecipient.updateMany({where:{shop,campaignId:id,status:"QUEUED",attempts:0},data:dueAt?{nextAttemptAt:dueAt}:{status:"CANCELLED"}});
          requireAction(r.count===1,"Already claimed. Refresh the order.");
        });
      }else{
        const result=await prisma.automationTestJob.updateMany({where:{...scope,id,status:"QUEUED",attempts:0,dueAt:prev},
          data:dueAt?{dueAt,nextAttemptAt:null}:{status:"CANCELLED",finishedAt:new Date(),reason:"Cancelled from order history"}});
        requireAction(result.count===1,"This step changed. Refresh the order.");
      }
      return {success:dueAt?"Schedule updated":"Message cancelled"};
    }
    const [order,settings]=await Promise.all([prisma.shopifyOrderMirror.findFirst({where:{shop,id:orderId}}),getWhatsAppDeliverySettings(prisma,shop)]);
    requireAction(order&&settings.master&&!settings.automationOwnerOnly,"Live customer actions are unavailable for this order or sending mode.");
    const phone=normalizeE164Phone(order.customerPhone||"");
    requireAction(phone&&phone===field("phone"),"Verify the current order phone before sending.");
    requireAction(!await prisma.whatsAppContactSuppression.findUnique({where:{shop_phoneNumber:{shop,phoneNumber:phone}}}),"This recipient opted out.");
    if(op==="attach"){
      requireAction(settings.automation&&liveAutomationAllowed(shop),"Live automation is off.");
      const [draft,templates,events]=await Promise.all([
        prisma.automationWorkflowDraft.findFirst({where:{shop,id,revision:Number(field("revision")),liveEnabledAt:{not:null},livePausedAt:null}}),
        prisma.approvedWhatsAppTemplate.findMany({where:{shop}}),
        prisma.shopifyLifecycleReceipt.findMany({where:{shop,orderId},orderBy:{receivedAt:"desc"}})
      ]);
      requireAction(draft,"Workflow unavailable or changed.");
      const r=evidence(events,draft.trigger);
      requireAction(r?.triggeredAt,"No matching Shopify event for this workflow.");
      requireAction(draft.trigger==="ORDER_CANCELLED"||!events.some(x=>x.trigger==="ORDER_CANCELLED"),"Order was cancelled.");
      const valid=validateLiveWorkflow(draft.name,draft.trigger,JSON.parse(draft.stepsJson),templates,parseConditions(draft.conditionsJson));
      const times=planDraftTimes(valid.steps,r.triggeredAt);
      requireAction(+times[0]>Date.now()-48*3600000,"This event is too old for automatic delivery.");
      const isTracking=["TRACKING_ASSIGNED","SHIPMENT_CREATED"].includes(draft.trigger);
      const orderLevel=["ORDER_CREATED","ORDER_PAID","ORDER_CANCELLED","PRODUCT_REVIEW_REQUEST"].includes(draft.trigger);
      const subject=orderLevel?orderId:r.fulfillmentId;
      requireAction(subject,"Missing shipment reference.");
      const key=draft.trigger+":"+subject+(draft.trigger==="TRACKING_ASSIGNED"&&r.trackingSignature?":"+r.trackingSignature:"");
      await prisma.$transaction(async tx=>{
        requireAction(!await tx.automationTestJob.findFirst({where:{...scope,OR:[{workflowId:id},{trigger:{in:isTracking?["TRACKING_ASSIGNED","SHIPMENT_CREATED"]:[draft.trigger]}}]}}),"Already recorded for this order. Use the existing step.");
        for(const [stepIndex,step] of valid.steps.entries()){
          const template=templates.find(t=>t.id===step.templateId);
          requireAction(template,"Template unavailable.");
          await tx.automationTestJob.create({data:{...scope,id:"attached-"+crypto.randomUUID(),workflowId:id,workflowRevision:draft.revision,workflowName:draft.name,trigger:draft.trigger,
            stepIndex,eventKey:key,subjectId:orderId,customerId:order.customerId,fulfillmentId:r.fulfillmentId,recipientPhone:phone,recipientName:order.customerName,
            dueAt:times[stepIndex],templateId:template.id,templateName:template.name}});
        }
      },{isolationLevel:"Serializable"});
      return {success:"Workflow queued for this order. Delivery checks still apply."};
    }
    requireAction((op==="send"||op==="schedule")&&settings.inbox,"Inbox sending is off.");
    const nonce=field("nonce");
    requireAction(/^[\da-f-]{36}$/.test(nonce),"Invalid request. Reopen the message.");
    const template=await prisma.approvedWhatsAppTemplate.findFirst({where:{shop,id:field("template")}});
    requireAction(template&&template.components===form.get("components"),"Template changed. Refresh the page.");
    const get=(key:string)=>field("value."+key);
    const parsed=compose(template.components,get);
    const original=id?await prisma.automationTestJob.findFirst({where:{...scope,id,templateId:template.id}}):null;
    const trigger=original?.trigger||"MANUAL";
    const requestId=prefix+template.id+":"+trigger+":"+nonce+(original?":"+original.id:"");
    if(op==="schedule"){
      requireAction(settings.campaign,"Scheduled delivery is disabled in Settings.");
      const mapping:Record<string,string>={};
      for(const {key} of templateFields(getWhatsAppTemplateRequirements(template.components))){
        mapping[campaignKey(key)]="custom";mapping["custom."+campaignKey(key)]=get(key);
      }
      const scheduledAt=future();
      const data={shop,id:requestId,name:"Order "+order.orderName+" · "+template.name,templateName:template.name,templateId:template.id,templateLanguage:template.language,
        templateComponents:template.components,mediaUrl:get("image")||null,variableMappingJson:JSON.stringify(mapping),scheduledAt,status:"SCHEDULED",audienceCount:1};
      requireAction(composeCampaign(data,"{}").preview===parsed.preview,"Scheduled template preview did not match.");
      await prisma.whatsAppCampaign.create({data:{...data,recipients:{create:{shop,phoneNumber:phone,customerName:order.customerName,nextAttemptAt:scheduledAt}}}});
      return {success:"Scheduled for one recipient in the campaign queue."};
    }
    requireAction((await getWhatsAppDeliverySettings(prisma,shop)).inbox,"Inbox sending was disabled.");
    requireAction(!await prisma.whatsAppContactSuppression.findUnique({where:{shop_phoneNumber:{shop,phoneNumber:phone}}}),"This recipient opted out.");
    const result=await sendAndPersistWhatsAppMessage(prisma,getWhatsAppConfig(),buildWhatsAppTemplatePayload(phone,template.name,template.language,parsed.components),
      {shop,phoneNumber:phone,clientRequestId:requestId,type:"TEMPLATE",text:template.name+" · "+template.language+"\n"+parsed.preview});
    return result.error?{error:"Delivery not confirmed. Check the timeline before retrying."}:{success:"Accepted by WhatsApp."};
  }catch(error){
    return {error:error instanceof ActionError?error.message:"Action could not be confirmed. Refresh and check history before trying again."};
  }
}
