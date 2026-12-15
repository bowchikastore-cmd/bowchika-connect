import type { Prisma } from "@prisma/client";
import { getRequestPrisma, ownerFeedConnection, withRequestPrisma } from "./db.server";
import { getWhatsAppTestRecipient } from "./whatsapp.server";
import { getWhatsAppStatusTransition } from "./whatsapp-shared";
import { devShop } from "./dev-utility.server";
import { isOwnerChat } from "./inbox-read.server";

type EventRow = {
  kind: string; mid:string; direction:string|null; type:string|null;
  text:string|null; status:string; at:Date;
};

export async function mergeOwnerEvents(tx:Prisma.TransactionClient, shop:string, phoneNumber:string, rows:EventRow[]) {
  if (!rows.length) return;
  const current = await tx.whatsAppConversation.upsert({
    where:{shop_phoneNumber:{shop,phoneNumber}},create:{shop,phoneNumber,lastMessageAt:rows[0].at},update:{},
  });
  if (current.isDemo) throw new Error("Unexpected demo conversation");
  const known = await tx.whatsAppMessage.findMany({
    where:{shop,conversationId:current.id,whatsappMessageId:{in:rows.map(r=>r.mid)}},
    select:{whatsappMessageId:true,direction:true,status:true},
  });
  const messages = new Map(known.map(m=>[m.whatsappMessageId,m]));
  let unread=0, latest=current.lastMessageAt, inbound=current.lastInboundAt;
  for (const r of rows) {
    if(r.kind!=="message" || !r.mid || messages.has(r.mid) || !r.direction || !["INBOUND","OUTBOUND"].includes(r.direction)) continue;
    const data={shop,conversationId:current.id,whatsappMessageId:r.mid,direction:r.direction,
      type:r.type||"TEXT",text:r.text||"",status:r.status,createdAt:r.at};
    await tx.whatsAppMessage.create({data});
    messages.set(r.mid,data);
    if (r.at>latest) latest=r.at;
    if (r.direction==="INBOUND") {
      unread++;
      if(!inbound || r.at>inbound)inbound=r.at;
    }
  }
  if(unread || latest>current.lastMessageAt) {
    await tx.whatsAppConversation.update({where:{id:current.id},data:{
      unreadCount:{increment:unread},lastMessageAt:latest,lastInboundAt:inbound,
    }});
  }
  const receipts=[];
  for(const r of rows) {
    if(r.kind!=="receipt")continue;
    const message=messages.get(r.mid);
    const transition=getWhatsAppStatusTransition(r.status.toLowerCase());
    if(!message || message.direction!=="OUTBOUND" || !transition)continue;
    receipts.push({shop,whatsappMessageId:r.mid,status:transition.status,eventAt:r.at});
    const allowed:string[]=[...transition.allowed];
    if (!allowed.includes(message.status))continue;
    const where={shop,whatsappMessageId:r.mid,status:{in:allowed}};
    await tx.whatsAppMessage.updateMany({where:{...where,conversationId:current.id},data:{status:transition.status}});
    const field={SENT:"sentAt",READ:"readAt",FAILED:"failedAt",DELIVERED:"deliveredAt"}[transition.status as "SENT"|"READ"|"FAILED"|"DELIVERED"];
    await tx.whatsAppCampaignRecipient.updateMany({where:{...where,phoneNumber},data:{status:transition.status,[field]:r.at}});
    message.status=transition.status;
  }
  if(receipts.length) {
    const stored=await tx.whatsAppMessageStatusEvent.findMany({
      where:{shop,whatsappMessageId:{in:receipts.map(r=>r.whatsappMessageId)}},select:{whatsappMessageId:true,status:true},
    });
    const keys=new Set(stored.map(r=>r.whatsappMessageId+":"+r.status));
    const fresh=receipts.filter(r=>{
      const key=r.whatsappMessageId+":"+r.status;
      if(keys.has(key))return false;
      keys.add(key);
      return true;
    });
    if(fresh.length)await tx.whatsAppMessageStatusEvent.createMany({data:fresh});
  }
}

// Only the owner-scoped read-only view is available on this second binding.
// Its connection never leaves the server. All writes go to the isolated Dev DB.
export async function refreshOwnerFeed(shop:string,background=false) {
  const source=ownerFeedConnection(),phone=getWhatsAppTestRecipient();
  if(!source || !phone || !isOwnerChat(shop,phone))return;
  const db=getRequestPrisma();
  let stage="check";
  try {
  const state=await db.$queryRaw<Array<{recent:boolean;ok:boolean}>>`
    SELECT EXISTS(SELECT 1 FROM connect_dev_probe.owner_feed WHERE id='owner-feed' AND received_at>now()-interval '10 seconds') as recent,
      current_database()='bowchika_cloudflare_smoke' AND current_user='bowchika_cloudflare_dashboard' AS ok`;
  if(!state[0]?.ok)throw new Error("Unexpected sync destination");
  if(state[0].recent && !background)return;
  stage="source";
  const rows=await withRequestPrisma(source,()=>getRequestPrisma().$queryRaw<EventRow[]>`
    SELECT kind,mid,direction,type,text,status,at FROM connect_dev_owner_feed.events
    WHERE current_user='connect_dev_owner_reader' ORDER BY at DESC,mid DESC,kind DESC LIMIT 500`);
  stage="merge";
  rows.reverse();
  await db.$transaction(async tx=>{
    const locked=await tx.$queryRaw<Array<{ok:boolean}>>`SELECT pg_try_advisory_xact_lock(831459026) as ok`;
    if(!locked[0]?.ok)return;
    await mergeOwnerEvents(tx,shop,phone,rows);
    stage="checkpoint";
    const events=rows.filter(r=>r.kind==="receipt").length;
    await tx.$executeRaw`INSERT INTO connect_dev_probe.owner_feed AS f (id,received_at,source_count,receipt_count,last_background_at)
      VALUES ('owner-feed',now(),${rows.length}::int,${events}::int,CASE WHEN ${background} THEN now() ELSE NULL END)
      ON CONFLICT(id) DO UPDATE SET received_at=EXCLUDED.received_at,source_count=EXCLUDED.source_count,
        receipt_count=EXCLUDED.receipt_count,last_background_at=COALESCE(EXCLUDED.last_background_at,f.last_background_at)`;
  },{timeout:15000});
  } catch (e) {
    const raw=(e as {meta?:{code?:string}})?.meta?.code;
    console.error("connect.owner.sync.stage",stage,raw && /^[A-Z0-9]{5}$/.test(raw)?raw:"unknown");
    throw e;
  }
}

export async function syncInBackground(destination:string,source:string) {
  return withRequestPrisma(destination,()=>refreshOwnerFeed(devShop,true),source);
}
