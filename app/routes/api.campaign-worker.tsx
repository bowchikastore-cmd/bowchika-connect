import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { getWhatsAppConfig, sendAndPersistWhatsAppMessage, getConfiguredWhatsAppShop, getWhatsAppDeliverySettings, isRetryableWhatsAppRejection, WhatsAppApiError, whatsAppApiErrorMessage, safeStringEqual } from "../whatsapp.server";
import { buildWhatsAppTemplatePayload, normalizeE164Phone, parseWhatsAppTemplateInput } from "../whatsapp-shared";

const json=(body:object,status=200)=>Response.json(body,{status});
const isAuthorized=(request:Request)=>{
  const secret=(process.env.CAMPAIGN_WORKER_SECRET??"").trim();
  const authorization=request.headers.get("authorization")??"";
  const match=/^Bearer\s+(.+)$/i.exec(authorization);
  const supplied=match?.[1]?.trim()??"";
  return secret.length>=32 && safeStringEqual(secret,supplied);
};
export const loader=async({request}:LoaderFunctionArgs)=>{
  if(!isAuthorized(request)) return new Response("Not found",{status:404});
  return json({ok:true,service:"campaign-worker"});
};
type JsonRecord = Record<string, unknown>;
type TemplateButton = { url?: string };
type TemplateComponent = { type?: string; format?: string; text?: string; buttons?: TemplateButton[] };
const asRecord = (value: unknown): JsonRecord => value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
const resolveValue=(path:string,snapshot:JsonRecord,campaign:JsonRecord):unknown=>{
  if(path==="custom") return "";
  if(path==="mediaUrl") return String(campaign.mediaUrl??"");
  if(path==="latestOrder.orderDate"){
    const order=asRecord(snapshot.latestOrder);
    const raw=order.orderDate??order.processedAt??order.createdAtShopify;
    if(!raw) return "";
    const date=new Date(String(raw));
    return Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat("en-IN",{day:"numeric",month:"short",year:"numeric",timeZone:"Asia/Kolkata"}).format(date)
      : "";
  }
  if(path==="latestOrder.productName"){
    const order=asRecord(snapshot.latestOrder);
    try { const items=JSON.parse(String(order.lineItemsJson??"[]")) as unknown; return Array.isArray(items)?asRecord(items[0]).name??"":""; } catch { return ""; }
  }
  return path.split(".").reduce<unknown>((value,key)=>asRecord(value)[key],snapshot);
};
export const action=async({request}:ActionFunctionArgs)=>{
  if(request.method!=="POST") return new Response("Method not allowed",{status:405});
  if(!isAuthorized(request)) return new Response("Not found",{status:404});
  const configuredShop=getConfiguredWhatsAppShop();
  if(!configuredShop) return json({error:"WhatsApp shop configuration missing."},503);
  if(!(await getWhatsAppDeliverySettings(prisma, configuredShop)).campaign) return json({ok:true,disabled:true,processed:0,campaigns:0});
  const deadline = Date.now() + 120_000;
  await prisma.whatsAppDeliverySettings.upsert({where:{shop:configuredShop},create:{shop:configuredShop,lastWorkerAt:new Date(),lastWorkerResult:"RUNNING"},update:{lastWorkerAt:new Date(),lastWorkerResult:"RUNNING"}});
  let config;
  try { config=getWhatsAppConfig(); } catch { return json({error:"WhatsApp API configuration missing."},503); }
  // A timed-out worker may have reached Meta before persisting its recipient result.
  // Never automatically resend an ambiguous PROCESSING recipient; send it to manual reconciliation.
  const staleBefore = new Date(Date.now() - 15 * 60 * 1000);
  const staleProcessing = await prisma.whatsAppCampaignRecipient.findMany({
    where: { shop: configuredShop, status: "PROCESSING", updatedAt: { lt: staleBefore } },
    select: { id: true, attempts: true },
    take: 20,
    orderBy: { updatedAt: "asc" },
  });
  if (staleProcessing.length) {
    for(const recipient of staleProcessing){
      const requestId="campaign-recipient:"+recipient.id+(recipient.attempts>1?":attempt-"+recipient.attempts:"");
      const message=await prisma.whatsAppMessage.findUnique({where:{shop_clientRequestId:{shop:configuredShop,clientRequestId:requestId}},select:{whatsappMessageId:true,status:true,createdAt:true,providerError:true}});
      const known=Boolean(message?.whatsappMessageId && ["SENT","DELIVERED","READ","FAILED"].includes(message.status));
      await prisma.whatsAppCampaignRecipient.updateMany({
        where:{id:recipient.id,shop:configuredShop,status:"PROCESSING",updatedAt:{lt:staleBefore}},
        data:known&&message?{status:message.status,whatsappMessageId:message.whatsappMessageId,sentAt:message.createdAt,error:message.providerError,...(message.status==="FAILED"?{failedAt:new Date()}: {})}:{status:"NEEDS_REVIEW",error:"Worker stopped during processing; reconcile the provider message before any manual retry."},
      });
    }
  }
  let requestedCampaignId = "";
  let batchLimit = 100;
  try {
    const payload = await request.json() as { campaignId?: unknown; batchLimit?: unknown };
    if (typeof payload.batchLimit === "number" && Number.isSafeInteger(payload.batchLimit) && payload.batchLimit >= 1 && payload.batchLimit <= 100) batchLimit=payload.batchLimit;
    if (typeof payload.campaignId === "string") {
      requestedCampaignId = payload.campaignId.trim().slice(0, 128);
    }
  } catch {
    // The scheduled GitHub Actions worker sends an empty POST body and processes
    // all due campaigns. Manual UI triggers include one campaignId to scope the run.
  }
  const now=new Date();
  const activeStatuses = ["QUEUED", "SCHEDULED", "SENDING"];
  const finalRecipientStatuses = ["SENT", "DELIVERED", "READ", "FAILED", "SKIPPED", "CANCELLED", "NEEDS_REVIEW"];
  const campaigns=await prisma.whatsAppCampaign.findMany({
    where: {
      shop: configuredShop,
      ...(requestedCampaignId ? { id: requestedCampaignId } : {}),
      status: { in: activeStatuses },
      AND: [
        { OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }] },
        { OR: [
          // Future retry backoffs and in-flight recipients must not occupy all worker slots.
          { recipients: { some: { status: "QUEUED", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] } } },
          // Recovery can leave only terminal/review recipients; finalize those campaigns too.
          { recipients: { some: {}, every: { status: { in: finalRecipientStatuses } } } },
        ] },
      ],
    },
    orderBy:{createdAt:"asc"},take:3,
  });
  const canSendCampaign = (campaignId: string, shop: string) =>
    prisma.whatsAppCampaign.findFirst({
      where: {
        id: campaignId, shop, status: { in: activeStatuses },
        OR: [{ scheduledAt: null }, { scheduledAt: { lte: new Date() } }],
      },
      select: { id: true },
    });
  const releaseUnsentClaim = async (recipientId: string, shop: string, campaignId: string, attempts: number) => {
    const stopped = await prisma.whatsAppCampaign.findFirst({
      where: { id: campaignId, shop }, select: { status: true },
    });
    await prisma.whatsAppCampaignRecipient.updateMany({
      where: { id: recipientId, shop, campaignId, status: "PROCESSING", attempts: attempts + 1 },
      data: {
        status: stopped?.status === "CANCELLED" ? "CANCELLED" : "QUEUED",
        error: stopped?.status === "CANCELLED" ? "Campaign cancelled by an operator." : null,
        attempts: { decrement: 1 },
      },
    });
  };
  let processed=0;
  for(const campaign of campaigns){
    if(processed>=batchLimit)break;
    const pending=await prisma.whatsAppCampaignRecipient.findMany({
      where:{campaignId:campaign.id,shop:campaign.shop,status:"QUEUED",OR:[{nextAttemptAt:null},{nextAttemptAt:{lte:now}}]},
      orderBy:{queuedAt:"asc"},take:batchLimit,
    });
    if(campaign.status==="SCHEDULED") await prisma.whatsAppCampaign.updateMany({where:{id:campaign.id,shop:campaign.shop,status:"SCHEDULED",OR:[{scheduledAt:null},{scheduledAt:{lte:new Date()}}]},data:{status:"SENDING"}});
    for(const recipient of pending){
      if(processed>=batchLimit)break;
      if (Date.now() >= deadline || !(await getWhatsAppDeliverySettings(prisma, configuredShop)).campaign) break;
      const campaignBeforeClaim = await canSendCampaign(campaign.id, campaign.shop);
      if (!campaignBeforeClaim) break;
      // Claim each queued recipient atomically so overlapping worker invocations cannot both send it.
      const claim = await prisma.whatsAppCampaignRecipient.updateMany({
        where:{id:recipient.id,shop:campaign.shop,campaignId:campaign.id,status:"QUEUED",attempts:recipient.attempts},
        data:{status:"PROCESSING",attempts:{increment:1},nextAttemptAt:null},
      });
      if(claim.count!==1) continue;
      const campaignAfterClaim = await canSendCampaign(campaign.id, campaign.shop);
      if (!campaignAfterClaim) {
        await releaseUnsentClaim(recipient.id, campaign.shop, campaign.id, recipient.attempts);
        break;
      }
      const current=recipient.customerId?await prisma.shopifyCustomerMirror.findFirst({
        where:{id:recipient.customerId,shop:campaign.shop},
        select:{whatsappOptIn:true,whatsappConsentState:true,phone:true},
      }):null;
      const phone=normalizeE164Phone(current?.phone??recipient.phoneNumber);
      const suppression = await prisma.whatsAppContactSuppression.findUnique({
        where:{shop_phoneNumber:{shop:campaign.shop,phoneNumber:normalizeE164Phone(recipient.phoneNumber)??recipient.phoneNumber}},
        select:{id:true},
      });
      if(!current?.whatsappOptIn || current.whatsappConsentState!=="SUBSCRIBED" || suppression || !phone || phone!==normalizeE164Phone(recipient.phoneNumber)){
        await prisma.whatsAppCampaignRecipient.update({where:{id:recipient.id},data:{status:"SKIPPED",error:"Verified Shopify WhatsApp marketing consent is missing/revoked, the phone is suppressed, or the recipient phone changed."}});
        processed++; continue;
      }
      try {
      const snapshot=JSON.parse(recipient.snapshotJson||"{}") as JsonRecord;
      const mapping=JSON.parse(campaign.variableMappingJson||"{}") as Record<string,string>;
      const requirementsInput:JsonRecord={};
      const get=(section:string,key:string)=>{const path=mapping[section+"."+key]??"name";return String(path==="custom"?(mapping["custom."+section+"."+key]??""):resolveValue(path,snapshot,campaign)??"").trim();};
      const templateComponents=JSON.parse(campaign.templateComponents) as TemplateComponent[];
      const bodyVars=[...new Set([...(templateComponents.find(c=>String(c.type??"").toUpperCase()==="BODY")?.text?.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)??[])].map((m:RegExpMatchArray)=>m[1]))];
      const headerText=templateComponents.find(c=>String(c.type).toUpperCase()==="HEADER"&&String(c.format??"").toUpperCase()==="TEXT")?.text as string|undefined;
      const headerVars=[...new Set([...(headerText?.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)??[])].map(m=>m[1]))];
      const headerImage=templateComponents.some(c=>String(c.type).toUpperCase()==="HEADER"&&String(c.format).toUpperCase()==="IMAGE");
      if(headerVars.length) requirementsInput.header={values:headerVars.map(key=>get("header",key))};
      if(headerImage) requirementsInput.header={value:campaign.mediaUrl??"",mediaType:"url"};
      if(bodyVars.length) requirementsInput.body=bodyVars.map(key=>get("body",key));
      const buttonInputs:Record<string,string[]>={};
      templateComponents.filter(c=>String(c.type).toUpperCase()==="BUTTONS").forEach(component=>component.buttons?.forEach((button,index:number)=>{
        const matches=[...(String(button.url??"").matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g))].map(m=>m[1]);
        if(matches.length) buttonInputs[String(index)]=matches.map(key=>get("button"+index,key));
      }));
      if(Object.keys(buttonInputs).length) requirementsInput.buttons=buttonInputs;
        const parsed=parseWhatsAppTemplateInput(JSON.stringify(requirementsInput),campaign.templateComponents);
        // Recheck the global switch, due time and campaign state immediately before dispatch.
        // A provider request already in flight may still finish after an operator pauses it.
        if (!(await getWhatsAppDeliverySettings(prisma, configuredShop)).campaign ||
            !(await canSendCampaign(campaign.id, campaign.shop))) {
          await releaseUnsentClaim(recipient.id, campaign.shop, campaign.id, recipient.attempts);
          break;
        }
        const result=await sendAndPersistWhatsAppMessage(prisma,config,buildWhatsAppTemplatePayload(phone,campaign.templateName,campaign.templateLanguage,parsed.components),{
          shop:campaign.shop,phoneNumber:phone,clientRequestId:"campaign-recipient:"+recipient.id+(recipient.attempts ? ":attempt-"+(recipient.attempts+1) : ""),type:"TEMPLATE",text:parsed.preview,
        });
        if(result.error) {
          const apiError = result.error instanceof WhatsAppApiError ? result.error : null;
          const retry = isRetryableWhatsAppRejection(result.error) && recipient.attempts < 3;
          const ambiguous = !apiError?.explicitlyRejected || apiError.status >= 500;
          const reason = apiError?.providerError ?? whatsAppApiErrorMessage(result.error);
          await prisma.whatsAppCampaignRecipient.update({where:{id:recipient.id},data:{
            status: ambiguous ? "NEEDS_REVIEW" : retry ? "QUEUED" : "FAILED",
            error: ambiguous ? "Uncertain delivery; review before resending. " + reason : reason,
            nextAttemptAt: retry ? new Date(Date.now() + [60_000,300_000,900_000][recipient.attempts]) : null,
            ...(!retry && !ambiguous ? {failedAt:new Date()} : {}),
          }});
        } else {
          const acceptedMessageId = result.whatsappMessageId;
          if (!acceptedMessageId) throw new Error("WhatsApp provider message ID was not returned.");
          await prisma.whatsAppCampaignRecipient.update({where:{id:recipient.id},data:{status:"SENT",whatsappMessageId:acceptedMessageId,sentAt:new Date(),error:null}});
          // Reconcile a status webhook that arrived before the send response persisted its message ID.
          const earlyStatus = await prisma.whatsAppMessageStatusEvent.findMany({
            where:{shop:campaign.shop,whatsappMessageId:acceptedMessageId},
            orderBy:{eventAt:"desc"},
            select:{status:true,eventAt:true,providerError:true},
          });
          const terminalStatus = earlyStatus.find((event)=>["READ","DELIVERED","FAILED"].includes(event.status));
          if(terminalStatus){
            await prisma.whatsAppCampaignRecipient.updateMany({
              where:{id:recipient.id,shop:campaign.shop,whatsappMessageId:acceptedMessageId,status:"SENT"},
              data:{
                status:terminalStatus.status,
                ...(terminalStatus.status==="DELIVERED"?{deliveredAt:terminalStatus.eventAt}:{}),
                ...(terminalStatus.status==="READ"?{readAt:terminalStatus.eventAt}:{}),
                ...(terminalStatus.status==="FAILED"?{failedAt:terminalStatus.eventAt,error:terminalStatus.providerError??"Meta reported delivery failure."}:{}),
              },
            });
          }
        }
      } catch {
        // Could be an interrupted write after Meta accepted the request. Never resend blindly.
        await prisma.whatsAppCampaignRecipient.updateMany({where:{id:recipient.id,status:"PROCESSING"},data:{status:"NEEDS_REVIEW",error:"Processing interrupted; reconcile the message record before resending."}});
      }
      processed++;
    }
    const counts=await prisma.whatsAppCampaignRecipient.groupBy({by:["status"],where:{campaignId:campaign.id},_count:{_all:true}});
    const hasUnprocessed = counts.some((count) => ["QUEUED", "PROCESSING"].includes(count.status));
    const needsReview = counts.some((count) => count.status === "NEEDS_REVIEW");
    const terminal = counts.length > 0 && counts.every((count) =>
      ["SENT", "DELIVERED", "READ", "FAILED", "SKIPPED", "CANCELLED"].includes(count.status)
    );
    if (needsReview && !hasUnprocessed) {
      await prisma.whatsAppCampaign.updateMany({
        where: { id: campaign.id, shop: campaign.shop, status: { in: ["QUEUED", "SENDING"] } },
        data: { status: "NEEDS_REVIEW" },
      });
    } else if (terminal) {
      await prisma.whatsAppCampaign.updateMany({
        where: { id: campaign.id, shop: campaign.shop, status: { in: ["QUEUED", "SENDING"] } },
        data: { status: counts.some((count) => count.status === "FAILED") ? "COMPLETED_WITH_ERRORS" : "COMPLETED" },
      });
    }
  }
  const dueCount=await prisma.whatsAppCampaignRecipient.count({where:{shop:configuredShop,status:"QUEUED",OR:[{nextAttemptAt:null},{nextAttemptAt:{lte:new Date()}}],campaign:{status:{in:["QUEUED","SCHEDULED","SENDING"]},OR:[{scheduledAt:null},{scheduledAt:{lte:new Date()}}],...(requestedCampaignId?{id:requestedCampaignId}:{})}}});
  await prisma.whatsAppDeliverySettings.update({where:{shop:configuredShop},data:{lastWorkerAt:new Date(),lastWorkerResult:JSON.stringify({processed,dueCount})}});
  return json({ok:true,processed,campaigns:campaigns.length,dueCount});
};
