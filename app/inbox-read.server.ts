import type { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { devShop } from "./dev-utility.server";
import { getConfiguredWhatsAppShop, getWhatsAppConfig, getWhatsAppTestRecipient } from "./whatsapp.server";

export function isOwnerChat(shop:string, phone:string) {
  return process.env.BOWCHIKA_DEV_SHOP === devShop && shop === devShop &&
    getConfiguredWhatsAppShop() === shop && phone === getWhatsAppTestRecipient() &&
    process.env.SHOPIFY_APP_URL === "https://bowchika-connect-dev.bowchika-global.workers.dev" &&
    createHash("sha256").update(phone).digest("hex") === "b34eb67c869299b90311a7d76a49f87e74d656a2f50625a71d01b4c6018ab40d";
}

// Only acknowledge a provider ID retrieved from this conversation on the server.
// No message body or destination may be supplied by the browser.
async function acknowledge(messageId:string) {
  const config=getWhatsAppConfig();
  const res=await fetch("https://graph.facebook.com/"+config.apiVersion+"/"+encodeURIComponent(config.phoneNumberId)+"/messages",{
    method:"POST",redirect:"error",signal:AbortSignal.timeout(8000),
    headers:{Authorization:"Bearer "+config.accessToken,"Content-Type":"application/json"},
    body:JSON.stringify({messaging_product:"whatsapp",status:"read",message_id:messageId}),
  });
  return res.ok && (await res.json() as {success?:boolean}).success === true;
}

export async function readSnapshot(db:PrismaClient,shop:string,id:string,version:string,unread:number) {
  if(!id || !Number.isSafeInteger(unread) || unread<1 || !Number.isFinite(Date.parse(version))) return "invalid";
  const where={id,shop,isDemo:false,updatedAt:new Date(version),unreadCount:unread};
  const item=await db.whatsAppConversation.findFirst({where,select:{
    phoneNumber:true,messages:{where:{shop,direction:"INBOUND"},orderBy:[{createdAt:"desc"},{id:"desc"}],take:1,
      select:{whatsappMessageId:true}}
  }});
  if(!item) return "stale";
  // A concurrent inbound write changes this predicate, including messages
  // with the same provider timestamp. Revalidate instead of clearing them.
  if(!(await db.whatsAppConversation.updateMany({where,data:{unreadCount:0}})).count) return "stale";
  const mid=item.messages[0]?.whatsappMessageId;
  if(mid?.startsWith("wamid.") && isOwnerChat(shop,item.phoneNumber)) {
    const confirmed=await acknowledge(mid).catch(()=>false);
    return confirmed ? "confirmed" : "unconfirmed";
  }
  return "local";
}
