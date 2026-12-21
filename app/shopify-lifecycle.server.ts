import type { Prisma, PrismaClient } from "@prisma/client";
import { normalizeE164Phone } from "./whatsapp-shared";

const record=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
const id=(v:unknown,kind:"Order"|"Fulfillment")=>{
  if(typeof v==="number"&&Number.isSafeInteger(v)&&v>0)return "gid://shopify/"+kind+"/"+v;
  if(typeof v!=="string")return null;
  if(/^[1-9][0-9]{0,30}$/.test(v))return "gid://shopify/"+kind+"/"+v;
  const prefix="gid://shopify/"+kind+"/";
  return v.startsWith(prefix)&&/^[1-9][0-9]{0,30}$/.test(v.slice(prefix.length))?v:null;
};
const checkoutGid = (payload: Record<string, unknown>) => {
  if (typeof payload.admin_graphql_api_id === "string" && /^gid:\/\/shopify\/(AbandonedCheckout|Checkout)\/[^/\s]{1,128}$/.test(payload.admin_graphql_api_id)) {
    return payload.admin_graphql_api_id;
  }
  if (typeof payload.token === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(payload.token)) {
    return "gid://shopify/Checkout/" + payload.token;
  }
  if (typeof payload.id === "number" && Number.isSafeInteger(payload.id) && payload.id > 0) {
    return "gid://shopify/Checkout/" + payload.id;
  }
  if (typeof payload.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(payload.id)) {
    return "gid://shopify/Checkout/" + payload.id;
  }
  return null;
};
const boundedId=(v:string|null)=>v&&/^[A-Za-z0-9_-]{1,128}$/.test(v)?v:null;
const statuses=new Set(["CONFIRMED","IN_TRANSIT","OUT_FOR_DELIVERY","DELIVERED","ATTEMPTED_DELIVERY","FAILURE","NOT_DELIVERED","CANCELED","CANCELLED","FULFILLED","SUCCESS","PENDING","ERROR","OPEN","CARRIER_PICKED_UP","PICKED_UP","LABEL_PRINTED","LABEL_PURCHASED","LABEL_VOIDED","MARKED_AS_FULFILLED","READY_FOR_PICKUP","DELAYED","SUBMITTED"]);
const topics=new Set(["ORDERS_CREATE","ORDERS_PAID","ORDERS_CANCELLED","FULFILLMENTS_CREATE","FULFILLMENTS_UPDATE","FULFILLMENT_EVENTS_CREATE","CHECKOUTS_CREATE","CHECKOUTS_UPDATE"]);

export type CheckoutSource = "SHOPIFY_NATIVE" | "SHOPIFY_WEBHOOK" | "SHOPIFY_GRAPHQL" | "RAZORPAY" | "UNKNOWN";
export type CheckoutDropOffStage = "ANONYMOUS" | "CONTACT_INFO" | "SHIPPING" | "PAYMENT" | "COMPLETED" | "UNKNOWN";

export type NormalizedCheckoutSnapshot = {
  id: string;
  checkoutToken: string | null;
  customerId: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  customerName: string | null;
  shippingPhone?: string | null;
  billingPhone?: string | null;
  abandonedCheckoutUrl: string | null;
  totalPrice: number;
  currencyCode: string;
  lineItemsJson: string;
  completedAt: Date | null;
  createdAtShopify: Date | null;
  updatedAtShopify: Date | null;
  source?: CheckoutSource;
  dropOffStage?: CheckoutDropOffStage;
};

export function extractCheckoutSnapshotFromWebhook(payload: unknown): NormalizedCheckoutSnapshot | null {
  if (!record(payload)) return null;
  const cid = checkoutGid(payload);
  if (!cid) return null;
  const token = typeof payload.token === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(payload.token) ? payload.token : null;
  const customer = record(payload.customer) ? payload.customer : null;
  const shipping = record(payload.shipping_address) ? payload.shipping_address : null;
  const billing = record(payload.billing_address) ? payload.billing_address : null;
  const customerId = customer && typeof customer.id === "number" && Number.isSafeInteger(customer.id) && customer.id > 0
    ? `gid://shopify/Customer/${customer.id}`
    : customer && typeof customer.admin_graphql_api_id === "string" && customer.admin_graphql_api_id.startsWith("gid://shopify/Customer/")
      ? customer.admin_graphql_api_id
      : null;
  const shippingPhone = shipping && typeof shipping.phone === "string" ? normalizeE164Phone(shipping.phone) : null;
  const billingPhone = billing && typeof billing.phone === "string" ? normalizeE164Phone(billing.phone) : null;
  const rawPhone =
    (typeof payload.phone === "string" ? payload.phone : null) ??
    (customer && typeof customer.phone === "string" ? customer.phone : null) ??
    (shipping && typeof shipping.phone === "string" ? shipping.phone : null) ??
    (billing && typeof billing.phone === "string" ? billing.phone : null);
  const customerPhone = rawPhone ? normalizeE164Phone(rawPhone) : null;
  const rawEmail =
    (typeof payload.email === "string" ? payload.email : null) ??
    (customer && typeof customer.email === "string" ? customer.email : null);
  const customerEmail = rawEmail ? rawEmail.trim().toLowerCase().slice(0, 200) || null : null;
  const first = customer && typeof customer.first_name === "string" ? customer.first_name : "";
  const last = customer && typeof customer.last_name === "string" ? customer.last_name : "";
  const customerName = [first, last].filter(Boolean).join(" ").trim()
    || (shipping && typeof shipping.name === "string" ? shipping.name.trim() : "")
    || (billing && typeof billing.name === "string" ? billing.name.trim() : "")
    || null;
  const lineItemsRaw = Array.isArray(payload.line_items) ? payload.line_items.filter(record) : [];
  const items = lineItemsRaw.slice(0, 25).map((item) => ({
    title: typeof item.title === "string" ? item.title : typeof item.name === "string" ? item.name : "Item",
    quantity: typeof item.quantity === "number" && Number.isFinite(item.quantity) ? item.quantity : 1,
  }));
  const rawUrl = typeof payload.abandoned_checkout_url === "string" ? payload.abandoned_checkout_url.trim() : null;
  let abandonedCheckoutUrl: string | null = null;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "https:") abandonedCheckoutUrl = parsed.toString().slice(0, 1024);
    } catch { /* ignore invalid URL */ }
  }
  const parseTime = (v: unknown) => {
    if (typeof v !== "string") return null;
    const d = new Date(v);
    return Number.isFinite(d.getTime()) ? d : null;
  };
  const completedAt = parseTime(payload.completed_at);
  const createdAtShopify = parseTime(payload.created_at);
  const updatedAtShopify = parseTime(payload.updated_at);
  const noteAttrs = Array.isArray(payload.note_attributes) ? payload.note_attributes.filter(record) : [];
  const sourceName = typeof payload.source_name === "string" ? payload.source_name.trim().toLowerCase() : "";
  const hasExplicitRazorpay =
    sourceName.includes("razorpay") ||
    noteAttrs.some((a) => {
      const key = typeof a.name === "string" ? a.name.toLowerCase() : typeof a.key === "string" ? a.key.toLowerCase() : "";
      return key === "razorpay_order_id" || key === "razorpay_checkout_id" || key === "rzp_checkout_id";
    });
  const source: CheckoutSource = hasExplicitRazorpay
    ? "RAZORPAY"
    : sourceName
      ? "SHOPIFY_NATIVE"
      : "SHOPIFY_WEBHOOK";
  const hasShippingSignal = Boolean(
    shippingPhone ||
    (shipping && ((typeof shipping.city === "string" && shipping.city.trim()) || (typeof shipping.address1 === "string" && shipping.address1.trim()))) ||
    (Array.isArray(payload.shipping_lines) && payload.shipping_lines.length > 0),
  );
  const hasPaymentSignal =
    (Array.isArray(payload.payments) && payload.payments.length > 0) ||
    (Array.isArray(payload.payment_gateway_names) && payload.payment_gateway_names.length > 0);
  const dropOffStage: CheckoutDropOffStage = completedAt
    ? "COMPLETED"
    : !customerPhone && !customerEmail
      ? "ANONYMOUS"
      : hasPaymentSignal
        ? "PAYMENT"
        : hasShippingSignal
          ? "SHIPPING"
          : "CONTACT_INFO";
  const totalPrice = Number(payload.total_price ?? payload.subtotal_price ?? 0);
  const currencyCode = typeof payload.currency === "string" && /^[A-Z]{3}$/.test(payload.currency) ? payload.currency : "INR";
  return {
    id: cid,
    checkoutToken: token,
    customerId,
    customerEmail,
    customerPhone,
    customerName,
    shippingPhone,
    billingPhone,
    abandonedCheckoutUrl,
    totalPrice: Number.isFinite(totalPrice) ? totalPrice : 0,
    currencyCode,
    lineItemsJson: JSON.stringify(items),
    completedAt,
    createdAtShopify,
    updatedAtShopify,
    source,
    dropOffStage,
  };
}

export type TrackingSignatureInput = {
  number?: string | null;
  company?: string | null;
  url?: string | null;
};

export function computeTrackingSignature(entries: TrackingSignatureInput[] | null | undefined): string | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const normalized = entries
    .map((entry) => {
      const number = typeof entry.number === "string" ? entry.number.trim() : "";
      const company = typeof entry.company === "string" ? entry.company.trim().toLowerCase() : "";
      const url = typeof entry.url === "string" ? entry.url.trim() : "";
      if (!number && !url) return null;
      // Key by (number, company); fall back to url only if number is absent so REST webhooks and GraphQL match identically.
      return `${number}\u0001${company}\u0001${number ? "" : url}`;
    })
    .filter((v): v is string => v !== null);
  if (normalized.length === 0) return null;
  const canonical = [...new Set(normalized)].sort().join("\u0002");
  // Two independent 32-bit FNV-1a passes produce a compact, deterministic 16-char digest without Node crypto.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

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
  const rawShipmentStatus=typeof payload.shipment_status==="string"?payload.shipment_status.toUpperCase():"";
  const shipmentStatus=statuses.has(rawShipmentStatus)?rawShipmentStatus:null;
  let orderId:string|null=null,fulfillmentId:string|null=null,checkoutId:string|null=null,trigger:string|null=null,hasTracking=false,trackingSignature:string|null=null;
  if(["ORDERS_CREATE","ORDERS_PAID","ORDERS_CANCELLED"].includes(topic)){
    orderId=id(payload.admin_graphql_api_id,"Order")??id(payload.id,"Order");
    if(!orderId)throw new Error("Missing order identifier");
    trigger=topic==="ORDERS_CREATE"?"ORDER_CREATED":topic==="ORDERS_PAID"?"ORDER_PAID":"ORDER_CANCELLED";
  }else if(topic==="CHECKOUTS_CREATE"||topic==="CHECKOUTS_UPDATE"){
    checkoutId=checkoutGid(payload);
    if(!checkoutId)throw new Error("Missing checkout identifier");
    const completed = typeof payload.completed_at === "string" && payload.completed_at.trim().length > 0;
    const hasItems = Array.isArray(payload.line_items) && payload.line_items.length > 0;
    if(!completed && hasItems) trigger="ABANDONED_CHECKOUT";
  }else if(topic==="FULFILLMENTS_CREATE"||topic==="FULFILLMENTS_UPDATE"){
    orderId=id(payload.order_id,"Order");
    fulfillmentId=id(payload.admin_graphql_api_id,"Fulfillment")??id(payload.id,"Fulfillment");
    if(!fulfillmentId)throw new Error("Missing fulfillment identifier");
    const company = typeof payload.tracking_company === "string" ? payload.tracking_company : null;
    const numbers = Array.isArray(payload.tracking_numbers)
      ? payload.tracking_numbers.filter((n): n is string => typeof n === "string" && !!n.trim())
      : typeof payload.tracking_number === "string" && payload.tracking_number.trim()
        ? [payload.tracking_number]
        : [];
    const urls = Array.isArray(payload.tracking_urls)
      ? payload.tracking_urls.filter((u): u is string => typeof u === "string" && !!u.trim())
      : typeof payload.tracking_url === "string" && payload.tracking_url.trim()
        ? [payload.tracking_url]
        : [];
    hasTracking = numbers.length > 0;
    trackingSignature = computeTrackingSignature(
      numbers.map((number, index) => ({ number, company, url: urls[index] ?? urls[0] ?? null })),
    );
    const cancelled=["CANCELED","CANCELLED","FAILURE","ERROR"].includes(rawStatus);
    if(rawShipmentStatus==="DELIVERED")trigger="DELIVERED";
    else if(rawShipmentStatus==="OUT_FOR_DELIVERY")trigger="OUT_FOR_DELIVERY";
    else if(rawShipmentStatus==="IN_TRANSIT")trigger="IN_TRANSIT";
    else if(rawShipmentStatus==="CARRIER_PICKED_UP"||rawShipmentStatus==="PICKED_UP")trigger="SHIPMENT_CREATED";
    else if(["ATTEMPTED_DELIVERY","FAILURE","NOT_DELIVERED"].includes(rawShipmentStatus))trigger="DELIVERY_ATTEMPT_FAILED";
    else if(hasTracking&&!cancelled)trigger="TRACKING_ASSIGNED";
    else if(topic==="FULFILLMENTS_CREATE"&&rawStatus==="SUCCESS")trigger="SHIPMENT_CREATED";
  }else{
    orderId=id(payload.order_id,"Order");
    fulfillmentId=id(payload.fulfillment_id,"Fulfillment");
    if(!fulfillmentId)throw new Error("Missing fulfillment identifier");
    // A fulfillment record marked fulfilled is not evidence of physical delivery.
    if(rawStatus==="DELIVERED")trigger="DELIVERED";
    else if(rawStatus==="OUT_FOR_DELIVERY")trigger="OUT_FOR_DELIVERY";
    else if(rawStatus==="IN_TRANSIT")trigger="IN_TRANSIT";
    else if(rawStatus==="CARRIER_PICKED_UP"||rawStatus==="PICKED_UP")trigger="SHIPMENT_CREATED";
    else if(["ATTEMPTED_DELIVERY","FAILURE","NOT_DELIVERED"].includes(rawStatus))trigger="DELIVERY_ATTEMPT_FAILED";
  }
  return {deliveryId,eventId,topic,orderId,fulfillmentId,checkoutId,trigger,reportedStatus,shipmentStatus,hasTracking,trackingSignature,triggeredAt};
}

export function matchedLifecycleTriggers(receipt: Pick<ReturnType<typeof normalizeLifecycleReceipt>, "topic" | "trigger" | "hasTracking" | "reportedStatus" | "shipmentStatus">): string[] {
  const out = new Set<string>();
  // A fulfillment creation without physical carrier movement is not dispatch.
  if (receipt.trigger && receipt.trigger !== "SHIPMENT_CREATED") out.add(receipt.trigger);
  if (
    receipt.shipmentStatus === "CARRIER_PICKED_UP" ||
    receipt.shipmentStatus === "PICKED_UP" ||
    (receipt.topic === "FULFILLMENT_EVENTS_CREATE" &&
      (receipt.reportedStatus === "CARRIER_PICKED_UP" || receipt.reportedStatus === "PICKED_UP"))
  ) {
    out.add("SHIPMENT_CREATED");
  }
  if (receipt.topic === "ORDERS_CREATE") {
    out.add("MISSING_CUSTOMER_EMAIL");
    out.add("FIRST_PURCHASE");
  }
  if (receipt.topic === "ORDERS_PAID") {
    out.add("FIRST_PURCHASE");
  }
  if (
    (receipt.topic === "FULFILLMENTS_CREATE" || receipt.topic === "FULFILLMENTS_UPDATE") &&
    receipt.hasTracking &&
    receipt.reportedStatus !== "CANCELED" &&
    receipt.reportedStatus !== "CANCELLED" &&
    receipt.reportedStatus !== "FAILURE" &&
    receipt.reportedStatus !== "ERROR" &&
    receipt.shipmentStatus !== "DELIVERED" &&
    receipt.shipmentStatus !== "ATTEMPTED_DELIVERY" &&
    receipt.shipmentStatus !== "FAILURE" &&
    receipt.shipmentStatus !== "NOT_DELIVERED"
  ) {
    out.add("TRACKING_ASSIGNED");
  }
  // A created fulfillment may only have a label. A later carrier event can
  // schedule dispatch once there is evidence of physical shipment.
  if (receipt.trigger === "IN_TRANSIT" || receipt.trigger === "OUT_FOR_DELIVERY") out.add("SHIPMENT_CREATED");
  if (receipt.trigger === "DELIVERED") {
    out.add("PRODUCT_REVIEW_REQUEST");
  }
  return [...out];
}

export async function captureLifecycleReceipt(db: PrismaClient | Prisma.TransactionClient, shop: string, receipt: ReturnType<typeof normalizeLifecycleReceipt>){
  // Store the first event as immutable evidence, including on concurrent retries.
  return db.shopifyLifecycleReceipt.upsert({where:{shop_deliveryId:{shop,deliveryId:receipt.deliveryId}},create:{shop,...receipt},update:{}});
}
