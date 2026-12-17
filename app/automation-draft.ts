import {compose,templateFields} from "./composer";
import { getWhatsAppTemplateRequirements } from "./whatsapp-shared";

export const triggerOptions = [
  {value:"ORDER_CREATED",label:"Order placed"},
  {value:"ORDER_PAID",label:"Payment confirmed"},
  {value:"TRACKING_ASSIGNED",label:"Tracking assigned"},
  {value:"OUT_FOR_DELIVERY",label:"Out for delivery"},
  {value:"DELIVERED",label:"Shipment delivered"},
  {value:"DELIVERY_ATTEMPT_FAILED",label:"Delivery attempt failed"},
  {value:"ORDER_CANCELLED",label:"Order cancelled"},
] as const;

export const sampleValues = {
  "customer.firstName":"Alex",
  "customer.lastName":"Shah","customer.name":"Alex Shah","customer.email":"alex@example.com",
  "customer.phone":"+919000000000","customer.numberOfOrders":"3","customer.amountSpent":"₹3,597.00",
  "latestOrder.orderDate":"10 Dec 2026","latestOrder.orderName":"1001",
  "latestOrder.totalPrice":"₹1,199.00","latestOrder.productName":"Gaming T-shirt","custom":"",
  "order.number":"1001",
  "order.products":"Gaming T-shirt · Black · L",
  "order.total":"1199.00",
  "order.currency":"INR",
  "order.shippingAddress":"Example address, New Delhi",
  "shipment.trackingNumber":"EXAMPLE123456",
  "shipment.carrier":"Example Courier",
  "shipment.trackingUrl":"https://example.com/tracking",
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
  // URL suffixes must be values like AWB, not arbitrary external URLs.
  if(key.startsWith("button."))return ["ORDER_CREATED","ORDER_PAID","ORDER_CANCELLED"].includes(trigger)?["order.number"]:["shipment.trackingNumber","order.number"];
  return (Object.keys(sampleValues) as VariableSource[]).filter(v=>v!=="product.imageUrl"&&(!v.startsWith("shipment.")||!["ORDER_CREATED","ORDER_PAID","ORDER_CANCELLED"].includes(trigger)));
}
export function validateWorkflow(name:unknown,trigger:unknown,value:unknown,templates:TemplateDefinition[]){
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
  return {name:name.trim(),trigger,steps};
}
export function buildDraftPreview(step:DraftStep,template:TemplateDefinition){
  return compose(template.components,key=>step.mapping[key]==="custom"?step.custom?.[key]??"":sampleValues[step.mapping[key]]??"").preview;
}
export function planDraftTimes(steps:DraftStep[],triggerAt:Date){
  let time=triggerAt.getTime();
  if(!Number.isFinite(time))throw new Error("Invalid trigger time");
  return steps.map(step=>{time+=step.delaySeconds*1000;return new Date(time);});
}
