import type { PrismaClient } from "@prisma/client";
const record=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
const id=(v:unknown,kind:"Order"|"Fulfillment")=>{
  if(typeof v==="number"&&Number.isSafeInteger(v)&&v>0)return "gid://shopify/"+kind+"/"+v;
  if(typeof v!=="string")return null;
  if(/^[1-9][0-9]{0,30}$/.test(v))return "gid://shopify/"+kind+"/"+v;
  const prefix="gid://shopify/"+kind+"/";
  return v.startsWith(prefix)&&/^[1-9][0-9]{0,30}$/.test(v.slice(prefix.length))?v:null;
};
const boundedId=(v:string|null)=>v&&/^[A-Za-z0-9_-]{1,128}$/.test(v)?v:null;
const statuses=new Set(["CONFIRMED","IN_TRANSIT","OUT_FOR_DELIVERY","DELIVERED","ATTEMPTED_DELIVERY","FAILURE","NOT_DELIVERED","CANCELED","CANCELLED","FULFILLED","SUCCESS","PENDING","ERROR","OPEN","CARRIER_PICKED_UP","PICKED_UP","LABEL_PRINTED","LABEL_PURCHASED","READY_FOR_PICKUP","DELAYED"]);
const topics=new Set(["ORDERS_CREATE","ORDERS_PAID","ORDERS_CANCELLED","FULFILLMENTS_CREATE","FULFILLMENTS_UPDATE","FULFILLMENT_EVENTS_CREATE"]);
export function normalizeLifecycleReceipt(topic:string,payload:unknown,headers:Headers){
  if(!topics.has(topic)||!record(payload))throw new Error("Unsupported event");
  const deliveryId=boundedId(headers.get("X-Shopify-Webhook-Id"));
  if(!deliveryId)throw new Error("Missing delivery identifier");
  const eventId=boundedId(headers.get("X-Shopify-Event-Id"));
  const rawTime=headers.get("X-Shopify-Triggered-At");
  const parsed=rawTime?new Date(rawTime):null;
  const triggeredAt=parsed&&Number.isFinite(parsed.getTime())?parsed:null;
  const rawStatus=typeof payload.status==="string"?payload.status.toUpperCase():"";
  const reportedStatus=statuses.has(rawStatus)?rawStatus:null;
  let orderId:string|null=null,fulfillmentId:string|null=null,trigger:string|null=null,hasTracking=false;
  if(["ORDERS_CREATE","ORDERS_PAID","ORDERS_CANCELLED"].includes(topic)){
    orderId=id(payload.admin_graphql_api_id,"Order")??id(payload.id,"Order");
    if(!orderId)throw new Error("Missing order identifier");
    trigger=topic==="ORDERS_CREATE"?"ORDER_CREATED":topic==="ORDERS_PAID"?"ORDER_PAID":"ORDER_CANCELLED";
  }else if(topic==="FULFILLMENTS_CREATE"||topic==="FULFILLMENTS_UPDATE"){
    orderId=id(payload.order_id,"Order");
    fulfillmentId=id(payload.admin_graphql_api_id,"Fulfillment")??id(payload.id,"Fulfillment");
    if(!fulfillmentId)throw new Error("Missing fulfillment identifier");
    hasTracking=(typeof payload.tracking_number==="string"&&!!payload.tracking_number.trim())||(Array.isArray(payload.tracking_numbers)&&payload.tracking_numbers.some(n=>typeof n==="string"&&!!n.trim()));
    if(hasTracking&&!["CANCELED","CANCELLED","FAILURE","ERROR"].includes(rawStatus))trigger="TRACKING_ASSIGNED";
  }else{
    orderId=id(payload.order_id,"Order");
    fulfillmentId=id(payload.fulfillment_id,"Fulfillment");
    if(!fulfillmentId)throw new Error("Missing fulfillment identifier");
    // A fulfillment record marked fulfilled is not evidence of physical delivery.
    if(rawStatus==="DELIVERED")trigger="DELIVERED";
    else if(rawStatus==="OUT_FOR_DELIVERY")trigger="OUT_FOR_DELIVERY";
    else if(["ATTEMPTED_DELIVERY","FAILURE","NOT_DELIVERED"].includes(rawStatus))trigger="DELIVERY_ATTEMPT_FAILED";
  }
  return {deliveryId,eventId,topic,orderId,fulfillmentId,trigger,reportedStatus,hasTracking,triggeredAt};
}
export async function captureLifecycleReceipt(db:PrismaClient,shop:string,receipt:ReturnType<typeof normalizeLifecycleReceipt>){
  // Store the first event as immutable evidence, including on concurrent retries.
  return db.shopifyLifecycleReceipt.upsert({where:{shop_deliveryId:{shop,deliveryId:receipt.deliveryId}},create:{shop,...receipt},update:{}});
}
