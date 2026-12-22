import type { PrismaClient } from "@prisma/client";
import { compose } from "./composer";
import { sampleValues } from "./automation-draft";
import { resolvePresetMappings } from "./automation-preset-map";
import { fetchCurrentApprovedTemplates, presetSetupAllowed } from "./automation-setup.server";
import { getWhatsAppConfig, getWhatsAppDeliverySettings, getWhatsAppTestRecipient, sendAndPersistWhatsAppMessage } from "./whatsapp.server";
import { buildWhatsAppTemplatePayload } from "./whatsapp-shared";

export function ownerTestsAllowed(shop:string,now=new Date()){
  return presetSetupAllowed(shop) && process.env.WHATSAPP_TEST_SENDING_ENABLED==="true" &&
    process.env.WHATSAPP_EMERGENCY_STOP==="false" && process.env.BOWCHIKA_AUTOMATIONS_ENABLED!=="true" &&
    !!getWhatsAppTestRecipient() && now.getTime()<Number(process.env.BOWCHIKA_OWNER_TEST_UNTIL ?? "0");
}
export async function runNextOwnerUtilityTest(db:PrismaClient,shop:string,now=new Date()){
  if(!ownerTestsAllowed(shop,now))return {status:"disabled"};
  const safety=await getWhatsAppDeliverySettings(db,shop);
  if(!safety.master||safety.campaign||safety.inbox)return {status:"blocked by sending settings"};
  const phone=getWhatsAppTestRecipient()!;
  if(await db.whatsAppContactSuppression.findUnique({where:{shop_phoneNumber:{shop,phoneNumber:phone}}}))return {status:"test recipient opted out"};
  const fresh=await fetchCurrentApprovedTemplates(shop);
  const templates=await db.approvedWhatsAppTemplate.findMany({where:{shop,metaTemplateId:{in:fresh.map(t=>t.metaTemplateId)}},select:{id:true,name:true,category:true,language:true,components:true}});
  // One test per approved utility step. Permanent request IDs prevent repeats after restart.
  // Never send marketing tests, use real customer records, or enable any workflow.
  for(const mapped of resolvePresetMappings(templates)){
    if(!mapped.valid)continue;
    for(const step of mapped.valid.steps){
      const template=templates.find(t=>t.id===step.templateId);
      if(!template || template.category!=="UTILITY")continue;
      const requestId="owner-automation-20261218:"+mapped.preset.key+":"+template.name;
      if(await db.whatsAppMessage.findUnique({where:{shop_clientRequestId:{shop,clientRequestId:requestId}},select:{id:true}}))continue;
      const composed=compose(template.components,key=>{
        const source=step.mapping[key];
        return source==="customer.name"||source==="customer.firstName"?"Shubham (TEST)":source==="order.number"?"TEST-1001":sampleValues[source]??"";
      });
      if(!ownerTestsAllowed(shop,new Date())||getWhatsAppTestRecipient()!==phone)return {status:"expired"};
      const sent=await sendAndPersistWhatsAppMessage(db,getWhatsAppConfig(),buildWhatsAppTemplatePayload(phone,template.name,template.language,composed.components),{shop,phoneNumber:phone,clientRequestId:requestId,type:"TEMPLATE",text:composed.preview});
      return {status:sent.whatsappMessageId?"accepted":"not accepted",template:template.name};
    }
  }
  return {status:"no remaining approved utility tests"};
}
