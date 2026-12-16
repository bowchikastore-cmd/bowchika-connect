import { Prisma } from "@prisma/client";
import prisma from "./db.server";
import { spendText } from "./meta-cost";

// Aggregate the whole campaign once, independently of recipient page and filters.
// Only the unique provider delivery ID contributes a price, never a read receipt.
export async function campaignReports(shop:string,ids:string[]){
  type Row={campaignId:string;status:string;n:number|bigint;priced:number|bigint;units:number|bigint;paid:number|bigint;sent:number|bigint};
  const rows=ids.length?await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT r."campaignId", r."status", COUNT(*) AS n, COUNT(r."sentAt") AS sent,
      COUNT(p."units") AS priced, COALESCE(SUM(p."units"),0) AS units,
      SUM(CASE WHEN p."units">0 THEN 1 ELSE 0 END) AS paid
    FROM "WhatsAppCampaignRecipient" r LEFT JOIN "WhatsAppDeliveryPrice" p
      ON p."shop"=r."shop" AND p."whatsappMessageId"=r."whatsappMessageId"
    WHERE r."shop"=${shop} AND r."campaignId" IN (${Prisma.join(ids)})
    GROUP BY r."campaignId",r."status"
  `):[];
  const result=new Map<string,{counts:Record<string,number>;paid:number;spend:string;sent:number;delivered:number}>();
  const totals=new Map(ids.map(id=>[id,{counts:{} as Record<string,number>,paid:0,units:0,priced:0,sent:0}]));
  for(const r of rows){
    const t=totals.get(r.campaignId)!;
    t.counts[r.status]=Number(r.n);
    t.paid+=Number(r.paid);
    t.units+=Number(r.units);
    t.priced+=Number(r.priced);
    t.sent+=Number(r.sent);
  }
  for(const [id,t] of totals){
    const delivered=(t.counts.DELIVERED??0)+(t.counts.READ??0);
    result.set(id,{counts:t.counts,sent:t.sent,paid:t.paid,delivered,spend:spendText(t.units,t.priced,delivered)});
  }
  return result;
}

// Compare timestamp parameters directly to the typed column. In particular,
// PostgreSQL must not infer untyped VALUES parameters as text.
export async function dashboardSpend(shop:string,today:Date,month:Date,now:Date,from:Date,to:Date){
  const rows=await prisma.$queryRaw<Array<{period:string;units:bigint;priced:bigint;total:bigint}>>`
    WITH deliveries AS (
      SELECT COALESCE(p."deliveredAt", e."eventAt", m."createdAt") AS at_time, p.units
      FROM "WhatsAppMessage" m
      JOIN "WhatsAppConversation" c ON c.id=m."conversationId" AND c.shop=m.shop
      LEFT JOIN "WhatsAppDeliveryPrice" p ON p.shop=m.shop AND p."whatsappMessageId"=m."whatsappMessageId"
      LEFT JOIN "WhatsAppMessageStatusEvent" e ON e.shop=m.shop AND e."whatsappMessageId"=m."whatsappMessageId" AND e.status='DELIVERED'
      WHERE m.shop=${shop} AND m.direction='OUTBOUND' AND c."isDemo"=false AND m.status IN ('DELIVERED','READ')
    )
    SELECT 'Today' AS period,COALESCE(SUM(units),0) AS units,COUNT(units) AS priced,COUNT(*) AS total
    FROM deliveries WHERE at_time BETWEEN ${today} AND ${now}
    UNION ALL
    SELECT 'This month',COALESCE(SUM(units),0),COUNT(units),COUNT(*)
    FROM deliveries WHERE at_time BETWEEN ${month} AND ${now}
    UNION ALL
    SELECT 'Selected dates',COALESCE(SUM(units),0),COUNT(units),COUNT(*)
    FROM deliveries WHERE at_time BETWEEN ${from} AND ${to}
  `;
  return rows.map(row=>({period:row.period,amount:spendText(Number(row.units),Number(row.priced),Number(row.total))}));
}
