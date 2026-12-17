import { createHash } from "node:crypto";
import prisma from "./db.server";
import {ownerPayload} from "./dev-utility.server";
import {getWhatsAppConfig, getWhatsAppDeliverySettings, sendAndPersistWhatsAppMessage} from "./whatsapp.server";

const clientRequestId = "connect-v2-owner-acceptance-20261216";
const digest = "b34eb67c869299b90311a7d76a49f87e74d656a2f50625a71d01b4c6018ab40d";
export function releaseWindow(shop:string) {
  return shop==="2dcdue-dq.myshopify.com" && process.env.RENDER==="true" &&
    !process.env.BOWCHIKA_DEV_SHOP && Date.now()<Date.parse("2026-12-16T18:30:00Z");
}

// An authenticated Settings action, never a startup, GET or cron side effect.
// Resolve only the previously verified owner. Form fields cannot change the payload.
export async function checkRelease(shop:string) {
  if(!releaseWindow(shop))return {error:"Release test unavailable."};
  const previous=await prisma.whatsAppMessage.findUnique({
    where:{shop_clientRequestId:{shop,clientRequestId}},select:{status:true}
  });
  if(previous)return {success:"Existing owner check · "+previous.status};
  const rows=await prisma.$queryRaw<{phoneNumber:string}[]>`SELECT "phoneNumber" FROM "WhatsAppConversation"
    WHERE shop=${shop} AND NOT "isDemo" AND encode(sha256(convert_to("phoneNumber",'UTF8')),'hex')=${digest} LIMIT 2`;
  const phone=rows[0]?.phoneNumber;
  if(rows.length!==1 || !phone || createHash("sha256").update(phone).digest("hex")!==digest)
    return {error:"Verified owner unavailable."};
  const template=await prisma.approvedWhatsAppTemplate.findFirst({where:{
    shop,category:"UTILITY",name:"confirm_email",language:"en",syncedAt:{gte:new Date(Date.now()-3600000)}
  }});
  if(!template)return {error:"Sync approved templates in Campaigns first."};
  const body=JSON.parse(template.components).find((c:{type:string})=>c.type==="BODY")?.text;
  if(typeof body!=="string" || !body.includes("{{1}}") || await prisma.whatsAppContactSuppression.findFirst({where:{shop,phoneNumber:phone}}))
    return {error:"Template or owner eligibility check failed."};
  const settings=await getWhatsAppDeliverySettings(prisma,shop);
  if(!settings.master || settings.campaignPreference || settings.inboxPreference || !releaseWindow(shop))
    return {error:"Requires master on and both customer channels off."};
  const result=await sendAndPersistWhatsAppMessage(prisma,getWhatsAppConfig(),ownerPayload(phone),{
    shop,phoneNumber:phone,clientRequestId,type:"TEMPLATE",text:body.replace("{{1}}","Shubham (Bowchika V2 test)")
  });
  return result.error ? {error:"Check the owner message log before any further test."} : {success:"Meta accepted the owner utility test."};
}
