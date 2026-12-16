import {Prisma} from "@prisma/client";

const schemas = {
  ShopifyCustomerMirror: [
    "id","shop","firstName","lastName","email","phone","numberOfOrders","amountSpent","currencyCode","tagsJson",
    "createdAtShopify","updatedAtShopify","whatsappConsentState","whatsappConsentUpdatedAt","whatsappConsentCollectedFrom",
    "whatsappConsentOptInLevel","whatsappOptOutAt","whatsappOptIn","syncedAt"
  ],
  ShopifyOrderMirror: [
    "id","shop","customerId","customerEmail","customerPhone","customerName","orderName","orderNumber","createdAtShopify",
    "processedAt","updatedAtShopify","financialStatus","fulfillmentStatus","totalPrice","currencyCode","lineItemsJson","lineItemsSearch","syncedAt"
  ]
} as const;
type Table = keyof typeof schemas;
type Cell = string | number | boolean | Date | null | undefined;
type Row = {id:string;shop:string} & Record<string,Cell>;

// Identifiers come only from the fixed schemas above. Every value is bound.
// Existing CSV metadata and primary IDs survive; foreign-shop rows are never
// overwritten. 40 rows stays below SQLite's traditional 999-variable limit.
export async function upsertMirrorRows(tx: Prisma.TransactionClient, table: Table, rows: Row[]) {
  if(!rows.length)return;
  const columns = schemas[table];
  const name = Prisma.raw('"'+table+'"');
  const identifiers = Prisma.join(columns.map(c=>Prisma.raw('"'+c+'"')));
  const assignments = Prisma.join(columns.filter(c=>c!=="id"&&c!=="shop").map(c=>{
    const field='"'+c+'"';
    return Prisma.raw(c==="createdAtShopify"&&table==="ShopifyCustomerMirror"
      ? field+'=COALESCE(excluded.'+field+','+'"'+table+'".'+field+')'
      : field+'=excluded.'+field);
  }));
  for(let offset=0;offset<rows.length;offset+=40){
    const slice=rows.slice(offset,offset+40);
    const values=Prisma.join(slice.map(row=>Prisma.sql`(${Prisma.join(columns.map(c=>row[c]??null))})`));
    const affected=await tx.$executeRaw(Prisma.sql`INSERT INTO ${name} (${identifiers}) VALUES ${values}
       ON CONFLICT ("id") DO UPDATE SET ${assignments} WHERE ${name}."shop"=excluded."shop"`);
    if(affected!==slice.length)throw new Error("A Shopify mirror ID belongs to a different store. No changes committed.");
  }
}
