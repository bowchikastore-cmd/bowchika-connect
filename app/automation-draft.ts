import { getWhatsAppTemplateRequirements, parseWhatsAppTemplateInput } from "./whatsapp-shared";

export const triggerOptions = [
  {value:"ORDER_CREATED",label:"Order placed"},
  {value:"TRACKING_ASSIGNED",label:"Tracking assigned"},
  {value:"OUT_FOR_DELIVERY",label:"Out for delivery"},
  {value:"DELIVERED",label:"Shipment delivered"},
  {value:"DELIVERY_ATTEMPT_FAILED",label:"Delivery attempt failed"},
  {value:"ORDER_CANCELLED",label:"Order cancelled"},
] as const;

export const sampleValues = {
  "customer.firstName":"Alex",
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
export type DraftStep={templateId:string;delaySeconds:number;mapping:Record<string,VariableSource>};
export type TemplateDefinition={id:string;name:string;language:string;category:string;components:string};
export const variablesFor=(components:string)=>{
  const r=getWhatsAppTemplateRequirements(components);
  if(r.unsupported)throw new Error(r.unsupported);
  return [
    ...(r.header?.format==="TEXT"?r.header.variables.map(v=>({key:"header."+v.key,label:"Header "+v.label})):[]),
    ...(r.header?.format==="IMAGE"?[{key:"image",label:"Header image"}]:[]),
    ...r.bodyVariables.map(v=>({key:"body."+v.key,label:"Body "+v.label})),
    ...r.buttons.flatMap(b=>b.variables.map(v=>({key:"button."+b.index+"."+v.key,label:b.label+" "+v.label}))),
  ];
};
const record=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
export function allowedSources(key:string,trigger:string):VariableSource[]{
  if(key==="image")return ["product.imageUrl"];
  // URL suffixes must be values like AWB, not arbitrary external URLs.
  if(key.startsWith("button."))return trigger==="ORDER_CREATED"||trigger==="ORDER_CANCELLED"?["order.number"]:["shipment.trackingNumber","order.number"];
  return (Object.keys(sampleValues) as VariableSource[]).filter(v=>v!=="product.imageUrl"&&(!v.startsWith("shipment.")||!["ORDER_CREATED","ORDER_CANCELLED"].includes(trigger)));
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
    for(const field of variablesFor(template.components)){
      const source=row.mapping[field.key];
      if(typeof source!=="string"||!allowedSources(field.key,trigger).includes(source as VariableSource))throw new Error("Map "+field.label+" in step "+(index+1)+".");
      mapping[field.key]=source as VariableSource;
    }
    steps.push({templateId:template.id,delaySeconds:row.delaySeconds,mapping});
  }
  return {name:name.trim(),trigger,steps};
}
export function buildDraftPreview(step:DraftStep,template:TemplateDefinition){
  const r=getWhatsAppTemplateRequirements(template.components);
  const val=(key:string)=>sampleValues[step.mapping[key]]??"";
  const input:Record<string,unknown>={};
  if(r.header?.format==="TEXT"&&r.header.variables.length)input.header={values:r.header.variables.map(v=>val("header."+v.key))};
  if(r.header?.format==="IMAGE")input.header={value:val("image"),mediaType:"url"};
  if(r.bodyVariables.length)input.body=r.bodyVariables.map(v=>val("body."+v.key));
  if(r.buttons.length)input.buttons=Object.fromEntries(r.buttons.map(b=>[String(b.index),b.variables.map(v=>val("button."+b.index+"."+v.key))]));
  return parseWhatsAppTemplateInput(JSON.stringify(input),template.components).preview;
}
export function planDraftTimes(steps:DraftStep[],triggerAt:Date){
  let time=triggerAt.getTime();
  if(!Number.isFinite(time))throw new Error("Invalid trigger time");
  return steps.map(step=>{time+=step.delaySeconds*1000;return new Date(time);});
}
