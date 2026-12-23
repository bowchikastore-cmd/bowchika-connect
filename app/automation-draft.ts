import {compose,templateFields} from "./composer";
import { getWhatsAppTemplateRequirements } from "./whatsapp-shared";

export type WorkflowCategory = "TRANSACTIONAL" | "ABANDONED_CHECKOUT" | "RETENTION";

export const triggerOptions = [
  { value: "ORDER_CREATED", label: "Order placed", category: "TRANSACTIONAL" as WorkflowCategory, description: "Order confirmation when a Shopify order is created." },
  { value: "ORDER_PAID", label: "Payment confirmed", category: "TRANSACTIONAL" as WorkflowCategory, description: "Payment confirmation when an order is marked paid." },
  { value: "ORDER_CANCELLED", label: "Order cancelled", category: "TRANSACTIONAL" as WorkflowCategory, description: "Cancellation notice when a Shopify order is cancelled." },
  { value: "SHIPMENT_CREATED", label: "Shipment confirmed", category: "TRANSACTIONAL" as WorkflowCategory, description: "Sent when a Shopify fulfillment is created." },
  { value: "TRACKING_ASSIGNED", label: "Tracking assigned", category: "TRANSACTIONAL" as WorkflowCategory, description: "Sent when tracking details are added to a fulfillment." },
  { value: "IN_TRANSIT", label: "Shipment in transit", category: "TRANSACTIONAL" as WorkflowCategory, description: "Sent when Shopify fulfillment events report in transit." },
  { value: "OUT_FOR_DELIVERY", label: "Out for delivery", category: "TRANSACTIONAL" as WorkflowCategory, description: "Sent when Shopify fulfillment events report out for delivery." },
  { value: "DELIVERY_ATTEMPT_FAILED", label: "Delivery attempt failed", category: "TRANSACTIONAL" as WorkflowCategory, description: "Sent when carrier reports a failed or attempted delivery." },
  { value: "DELIVERED", label: "Shipment delivered", category: "TRANSACTIONAL" as WorkflowCategory, description: "Confirmed delivery notice from Shopify fulfillment events." },
  { value: "MISSING_CUSTOMER_EMAIL", label: "Missing customer email", category: "TRANSACTIONAL" as WorkflowCategory, description: "Ask for email when an order is placed without one." },
  { value: "ABANDONED_CHECKOUT", label: "Abandoned checkout", category: "ABANDONED_CHECKOUT" as WorkflowCategory, description: "Recover uncompleted Shopify checkouts (stops automatically after purchase)." },
  { value: "FIRST_PURCHASE", label: "First purchase thank-you", category: "RETENTION" as WorkflowCategory, description: "Thank-you message for first-time customers." },
  { value: "PRODUCT_REVIEW_REQUEST", label: "Product review & photo request", category: "RETENTION" as WorkflowCategory, description: "Request a review and photo after confirmed delivery." },
  { value: "REPEAT_PURCHASE", label: "Repeat purchase recommendations", category: "RETENTION" as WorkflowCategory, description: "Re-engage past buyers after a configurable number of days." },
  { value: "WIN_BACK", label: "Win-back campaign", category: "RETENTION" as WorkflowCategory, description: "Reconnect with lapsed customers who have not ordered recently." },
  { value: "VIP_APPRECIATION", label: "VIP customer appreciation", category: "RETENTION" as WorkflowCategory, description: "Reward loyal customers meeting order count or spend thresholds." },
] as const;

export type TriggerValue = (typeof triggerOptions)[number]["value"];

export const TRANSACTIONAL_TRIGGERS = new Set<string>(
  triggerOptions.filter((t) => t.category === "TRANSACTIONAL").map((t) => t.value),
);

export const SHIPMENT_TRIGGERS = new Set<string>([
  "SHIPMENT_CREATED",
  "TRACKING_ASSIGNED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERY_ATTEMPT_FAILED",
  "DELIVERED",
  "PRODUCT_REVIEW_REQUEST",
]);

export const ORDER_ONLY_TRIGGERS = new Set<string>([
  "ORDER_CREATED",
  "ORDER_PAID",
  "ORDER_CANCELLED",
  "MISSING_CUSTOMER_EMAIL",
  "FIRST_PURCHASE",
]);

export function workflowCategoryForTrigger(trigger: string): WorkflowCategory {
  return triggerOptions.find((t) => t.value === trigger)?.category ?? "TRANSACTIONAL";
}

export type WorkflowConditions = {
  requirePaid?: boolean;
  repeatDays?: number;
  winbackDays?: number;
  winbackSegment?: string;
  vipMinOrders?: number;
  vipMinSpend?: number;
  abandonDelayMinutes?: number;
};

export function parseConditions(raw: unknown): WorkflowConditions {
  if (typeof raw === "string") {
    let decoded: unknown;
    try { decoded = JSON.parse(raw); } catch { return {}; }
    return parseConditions(decoded);
  }
  if (!record(raw)) return {};
  const out: WorkflowConditions = {};
  if (typeof raw.requirePaid === "boolean") out.requirePaid = raw.requirePaid;
  if (typeof raw.repeatDays === "number" && Number.isSafeInteger(raw.repeatDays) && raw.repeatDays >= 1 && raw.repeatDays <= 365) out.repeatDays = raw.repeatDays;
  if (raw.winbackSegment !== undefined) {
    if (typeof raw.winbackSegment !== "string" || !/^gid:\/\/shopify\/Segment\/\d+$/.test(raw.winbackSegment)) throw new Error("Choose a valid Shopify segment.");
    out.winbackSegment = raw.winbackSegment;
  }
  if (typeof raw.winbackDays === "number" && Number.isSafeInteger(raw.winbackDays) && raw.winbackDays >= 7 && raw.winbackDays <= 730) out.winbackDays = raw.winbackDays;
  if (typeof raw.vipMinOrders === "number" && Number.isSafeInteger(raw.vipMinOrders) && raw.vipMinOrders >= 1 && raw.vipMinOrders <= 1000) out.vipMinOrders = raw.vipMinOrders;
  if (typeof raw.vipMinSpend === "number" && Number.isFinite(raw.vipMinSpend) && raw.vipMinSpend >= 0 && raw.vipMinSpend <= 10_000_000) out.vipMinSpend = Math.round(raw.vipMinSpend * 100) / 100;
  if (typeof raw.abandonDelayMinutes === "number" && Number.isSafeInteger(raw.abandonDelayMinutes) && raw.abandonDelayMinutes >= 1 && raw.abandonDelayMinutes <= 1440) out.abandonDelayMinutes = raw.abandonDelayMinutes;
  return out;
}

export const sampleValues = {
  "customer.firstName":"Alex",
  "customer.lastName":"Shah","customer.name":"Alex Shah","customer.email":"alex@example.com",
  "customer.phone":"+919000000000","customer.numberOfOrders":"3","customer.amountSpent":"₹3,597.00",
  "latestOrder.orderDate":"10 Dec 2026","latestOrder.orderName":"1001",
  "latestOrder.totalPrice":"₹1,199.00","latestOrder.productName":"Gaming T-shirt","custom":"",
  "order.number":"1001",
  "order.products":"Gaming T-shirt × 1",
  "order.total":"1199.00",
  "order.currency":"INR",
  "order.shippingAddress":"Example address, New Delhi",
  "shipment.trackingNumber":"EXAMPLE123456",
  "shipment.carrier":"Example Courier",
  "shipment.trackingUrl":"https://example.com/tracking",
  "shipment.status":"Out for delivery",
  "checkout.items":"Gaming T-shirt × 1",
  "checkout.total":"1199.00",
  "checkout.currency":"INR",
  "checkout.recoveryUrl":"https://bowchika.in/checkouts/cn/example",
  "checkout.recoveryToken":"example-checkout-token",
  "product.url":"https://bowchika.in/products/gaming-t-shirt",
  "product.handle":"gaming-t-shirt",
  "product.imageUrl":"https://example.com/product.jpg",
} as const;
export type VariableSource=keyof typeof sampleValues;
export type DraftStep={templateId:string;delaySeconds:number;mapping:Record<string,VariableSource>;custom?:Record<string,string>};
export type TemplateDefinition={id:string;name:string;language:string;category:string;components:string};
export const variablesFor=(components:string)=>{
  const r=getWhatsAppTemplateRequirements(components);
  if(r.unsupported)throw new Error(r.unsupported);
  return templateFields(r);
};
const record=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
export function allowedSources(key:string,trigger:string):VariableSource[]{
  if(key==="image")return ["product.imageUrl"];
  // URL suffixes must be values like AWB, product handle, or checkout token, not arbitrary URLs.
  if(key.startsWith("button.")){
    if(trigger==="ABANDONED_CHECKOUT")return ["checkout.recoveryToken","custom"];
    if(trigger==="PRODUCT_REVIEW_REQUEST")return ["product.handle","order.number"];
    if(SHIPMENT_TRIGGERS.has(trigger))return ["shipment.trackingNumber","order.number"];
    if(["REPEAT_PURCHASE","WIN_BACK","VIP_APPRECIATION"].includes(trigger))return ["order.number","product.handle"];
    return ["order.number"];
  }
  return (Object.keys(sampleValues) as VariableSource[]).filter(v=>{
    if(v==="product.imageUrl")return false;
    if(v.startsWith("shipment.")&&!SHIPMENT_TRIGGERS.has(trigger))return false;
    if(v.startsWith("checkout.")&&trigger!=="ABANDONED_CHECKOUT")return false;
    if(v.startsWith("order.")&&trigger==="ABANDONED_CHECKOUT")return false;
    if((v==="product.url"||v==="product.handle")&&trigger==="ABANDONED_CHECKOUT")return false;
    return true;
  });
}
export function validateWorkflow(name:unknown,trigger:unknown,value:unknown,templates:TemplateDefinition[],conditions?:unknown){
  if(typeof name!=="string"||!name.trim()||name.length>100)throw new Error("Enter a workflow name (1–100 characters).");
  if(typeof trigger!=="string"||!triggerOptions.some(t=>t.value===trigger))throw new Error("Choose a supported trigger.");
  if(!Array.isArray(value)||value.length<1||value.length>10)throw new Error("Add 1–10 message steps.");
  const steps:DraftStep[]=[];
  let total=0;
  for(const [index,row] of value.entries()){
    if(!record(row)||typeof row.templateId!=="string"||typeof row.delaySeconds!=="number"||!Number.isSafeInteger(row.delaySeconds)||row.delaySeconds<0||row.delaySeconds>30*86400||!record(row.mapping))throw new Error("Invalid message step "+(index+1)+".");
    total+=row.delaySeconds;
    if(total>30*86400)throw new Error("Total workflow delay cannot exceed 30 days.");
    const template=templates.find(t=>t.id===row.templateId);
    if(!template)throw new Error("Choose an approved template from this store for step "+(index+1)+".");
    const mapping:Record<string,VariableSource>={};
    const custom:Record<string,string>={};
    for(const field of variablesFor(template.components)){
      const source=row.mapping[field.key];
      if(typeof source!=="string"||!allowedSources(field.key,trigger).includes(source as VariableSource))throw new Error("Map "+field.label+" in step "+(index+1)+".");
      if(source==="custom"){
        const text=record(row.custom)?row.custom[field.key]:null;
        if(typeof text!=="string"||!text.trim()||text.length>1024)throw new Error("Enter custom text for "+field.label+".");
        custom[field.key]=text.trim();
      }
      mapping[field.key]=source as VariableSource;
    }
    steps.push({templateId:template.id,delaySeconds:row.delaySeconds,mapping,custom});
  }
  const parsedConditions = parseConditions(conditions);
  return {name:name.trim(),trigger,category:workflowCategoryForTrigger(trigger),conditions:parsedConditions,steps};
}
export function buildDraftPreview(step:DraftStep,template:TemplateDefinition){
  return compose(template.components,key=>step.mapping[key]==="custom"?step.custom?.[key]??"":sampleValues[step.mapping[key]]??"").preview;
}
export function planDraftTimes(steps:DraftStep[],triggerAt:Date){
  let time=triggerAt.getTime();
  if(!Number.isFinite(time))throw new Error("Invalid trigger time");
  return steps.map(step=>{time+=step.delaySeconds*1000;return new Date(time);});
}

export const automationPresets: Array<{
  key: string;
  name: string;
  trigger: TriggerValue;
  delays: number[];
  conditions?: WorkflowConditions;
}> = [
  { key: "order-confirm", name: "Order confirmation", trigger: "ORDER_CREATED", delays: [0] },
  { key: "payment-confirm", name: "Payment confirmation", trigger: "ORDER_PAID", delays: [0] },
  { key: "order-cancel", name: "Order cancellation", trigger: "ORDER_CANCELLED", delays: [0] },
  { key: "shipment-confirm", name: "Shipment confirmation", trigger: "SHIPMENT_CREATED", delays: [0] },
  { key: "tracking-updates", name: "Shipment tracking updates", trigger: "OUT_FOR_DELIVERY", delays: [0] },
  { key: "delivery-confirm", name: "Delivery confirmation", trigger: "DELIVERED", delays: [0] },
  { key: "missing-email", name: "Missing customer email request", trigger: "MISSING_CUSTOMER_EMAIL", delays: [60] },
  { key: "abandoned-checkout-3", name: "Abandoned checkout recovery (3 steps)", trigger: "ABANDONED_CHECKOUT", delays: [1800, 21600, 64800] },
  { key: "first-purchase", name: "First purchase thank-you", trigger: "FIRST_PURCHASE", delays: [300] },
  { key: "review-request", name: "Product review & photo request", trigger: "PRODUCT_REVIEW_REQUEST", delays: [604800] },
  { key: "repeat-purchase", name: "Repeat purchase recommendations", trigger: "REPEAT_PURCHASE", delays: [0], conditions: { repeatDays: 30 } },
  { key: "win-back", name: "Win-back campaign", trigger: "WIN_BACK", delays: [0], conditions: { winbackDays: 60 } },
  { key: "vip-appreciation", name: "VIP customer appreciation", trigger: "VIP_APPRECIATION", delays: [0], conditions: { vipMinOrders: 3, vipMinSpend: 5000 } },
];
