import {getWhatsAppTemplateRequirements,parseWhatsAppTemplateInput,type WhatsAppTemplateInput,type WhatsAppTemplateRequirements} from "./whatsapp-shared";

export const customerFields=[
  ["firstName","customer.firstName","First name"],
  ["lastName","customer.lastName","Last name"],
  ["name","customer.name","Full name"],
  ["email","customer.email","Email"],
  ["phone","customer.phone","Phone"],
  ["latestOrder.orderDate","latestOrder.orderDate","Recent order date"],
  ["latestOrder.orderName","latestOrder.orderName","Latest order number"],
  ["latestOrder.totalPrice","latestOrder.totalPrice","Latest order total"],
  ["latestOrder.productName","latestOrder.productName","Latest product name"],
  ["numberOfOrders","customer.numberOfOrders","Order count"],
  ["amountSpent","customer.amountSpent","Total spend"],
  ["custom","custom","Custom text"],
] as const;

type Data=Record<string,unknown>;
const asRecord=(v:unknown):Data=>v&&typeof v==="object"&&!Array.isArray(v)?v as Data:{};
export function customerValue(path:string,customer:unknown,custom=""){
  if(!customerFields.some(([key])=>key===path))return "";
  if(path==="custom")return custom.trim();
  const c=asRecord(customer), order=asRecord(c.latestOrder);
  if(path==="name")return [c.firstName,c.lastName].filter(Boolean).join(" ").trim()||String(c.name??"").trim();
  if(path==="latestOrder.orderDate"){
    const raw=order.orderDate??order.processedAt??order.createdAtShopify;
    const date=new Date(String(raw??""));
    return Number.isFinite(date.getTime())?new Intl.DateTimeFormat("en-IN",{day:"numeric",month:"short",year:"numeric",timeZone:"Asia/Kolkata"}).format(date):"";
  }
  if(path==="latestOrder.productName"){
    try{
      const items=JSON.parse(String(order.lineItemsJson??"[]"));
      const first=asRecord(items[0]);
      return String(first.name||first.title||"").trim();
    }catch{return "";}
  }
  const source=path.startsWith("latestOrder.")?order:c;
  const value=source[path.split(".").pop()!];
  if(value==null||value==="")return "";
  if(path==="amountSpent"||path==="latestOrder.totalPrice"){
    const code=String(source.currencyCode||"INR");
    return Number.isFinite(Number(value))&&/^[A-Z]{3}$/.test(code)
      ?new Intl.NumberFormat("en-IN",{style:"currency",currency:code,maximumFractionDigits:2}).format(Number(value)):"";
  }
  return String(value).trim();
}

// Preserve existing campaign keys (button0.1) when reading saved mappings.
export const campaignKey=(key:string)=>key.replace(/^button\.(\d+)\./,"button$1.");
export function templateFields(r:WhatsAppTemplateRequirements){
  return [
    ...(r.header?.format==="TEXT"?r.header.variables.map(v=>({key:"header."+v.key,label:"Header "+v.label})):[]),
    ...(r.header?.format==="IMAGE"?[{key:"image",label:"Header image"}]:[]),
    ...r.bodyVariables.map(v=>({key:"body."+v.key,label:"Body "+v.label})),
    ...r.buttons.flatMap(b=>b.variables.map(v=>({key:"button."+b.index+"."+v.key,label:b.label+" "+v.label}))),
  ];
}

export function inputMap(r:WhatsAppTemplateRequirements,input:WhatsAppTemplateInput){
  const values:Record<string,string>={};
  r.header?.variables.forEach((v,i)=>values["header."+v.key]=input.header?.values?.[i]??"");
  r.bodyVariables.forEach((v,i)=>values["body."+v.key]=input.body?.[i]??"");
  for(const b of r.buttons)b.variables.forEach((v,i)=>values["button."+b.index+"."+v.key]=input.buttons?.[String(b.index)]?.[i]??"");
  return values;
}

export function compose(components:string,val:(key:string)=>string){
  const r=getWhatsAppTemplateRequirements(components);
  const input:WhatsAppTemplateInput={};
  if(r.header?.format==="TEXT"&&r.header.variables.length)input.header={format:"TEXT",values:r.header.variables.map(v=>val("header."+v.key))};
  if(r.header?.format==="IMAGE")input.header={format:"IMAGE",value:val("image"),mediaType:"url"};
  if(r.bodyVariables.length)input.body=r.bodyVariables.map(v=>val("body."+v.key));
  if(r.buttons.length)input.buttons=Object.fromEntries(r.buttons.map(b=>[String(b.index),b.variables.map(v=>val("button."+b.index+"."+v.key))]));
  return parseWhatsAppTemplateInput(JSON.stringify(input),components);
}
export function composeCampaign(campaign:{templateComponents:string;variableMappingJson:string;mediaUrl:string|null},snapshotJson:string){
  const snapshot=JSON.parse(snapshotJson);
  const mapping=JSON.parse(campaign.variableMappingJson) as Record<string,string>;
  return compose(campaign.templateComponents,key=>{
    if(key==="image")return campaign.mediaUrl??"";
    const k=campaignKey(key);
    return customerValue(mapping[k]||"firstName",snapshot,mapping["custom."+k]);
  });
}
