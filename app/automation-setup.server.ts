import type { PrismaClient } from "@prisma/client";
import { getConfiguredWhatsAppShop, getWhatsAppBusinessAccountId, getWhatsAppConfig } from "./whatsapp.server";
import { persistApprovedTemplates, type ApprovedTemplateInput } from "./template-sync.server";
import { resolvePresetMappings } from "./automation-preset-map";

const select = {id:true,name:true,language:true,category:true,components:true} as const;
const productionShop = "2dcdue-dq.myshopify.com";
export function presetSetupAllowed(shop:string) {
  return shop === productionShop && process.env.BOWCHIKA_PROD_SHOP === shop && !process.env.BOWCHIKA_DEV_SHOP &&
    process.env.SHOPIFY_APP_URL === "https://bowchika-connect-live.bowchika-global.workers.dev" && getConfiguredWhatsAppShop() === shop;
}
export async function fetchCurrentApprovedTemplates(shop: string) {
  if (!presetSetupAllowed(shop)) throw new Error("Preset setup is restricted to Bowchika India.");
  const config = getWhatsAppConfig();
  const waba = getWhatsAppBusinessAccountId();
  if (!waba || !/^\d{5,30}$/.test(waba)) throw new Error("Missing configured WABA.");
  const approved = new Map<string, ApprovedTemplateInput>();
  const seen = new Set<string>();
  let after: string | undefined;
  do {
    const url = new URL("https://graph.facebook.com/"+config.apiVersion+"/"+waba+"/message_templates");
    url.searchParams.set("fields","id,name,language,category,status,components");
    url.searchParams.set("limit","100");
    if(after) url.searchParams.set("after",after);
    const response = await fetch(url,{headers:{Authorization:"Bearer "+config.accessToken},cache:"no-store",signal:AbortSignal.timeout(15_000)});
    const page = await response.json() as {data?:Array<{id?:string;name?:string;language?:string;category?:string;status?:string;components?:unknown}>;error?:unknown;paging?:{next?:string;cursors?:{after?:string}}};
    if(!response.ok || page.error || !Array.isArray(page.data)) throw new Error("Meta template lookup failed.");
    for(const item of page.data){
      if(item.status!=="APPROVED") continue;
      if(!item.id || !item.name || !item.language || !item.category || !Array.isArray(item.components)) throw new Error("Incomplete Meta template.");
      approved.set(item.id,{metaTemplateId:item.id,name:item.name,language:item.language,category:item.category,components:JSON.stringify(item.components)});
    }
    after=page.paging?.next ? page.paging.cursors?.after : undefined;
    if(page.paging?.next && (!after || seen.has(after))) throw new Error("Invalid Meta pagination.");
    if(after)seen.add(after);
    if(seen.size>25)throw new Error("Too many template pages.");
  }while(after);
  return [...approved.values()];
}

export async function setupApprovedPresets(db:PrismaClient,shop:string) {
  const approved=await fetchCurrentApprovedTemplates(shop);
  await persistApprovedTemplates(db,shop,approved);
  // A complete current provider response, not a stale previous local approval,
  // authorizes mapping. Never create a partially mapped three-stage workflow.
  const templates=await db.approvedWhatsAppTemplate.findMany({where:{shop,metaTemplateId:{in:approved.map(t=>t.metaTemplateId)}},select});
  const plans=resolvePresetMappings(templates);
  let created=0;
  for(const {preset,valid} of plans){
    if(!valid)continue;
    // Stable IDs make recurring sync idempotent; never overwrite a user's draft.
    const id="bc-preset-"+preset.key;
    if(await db.automationWorkflowDraft.findFirst({where:{shop,OR:[{id},{trigger:preset.trigger,name:preset.name}]},select:{id:true}}))continue;
    try {
      await db.automationWorkflowDraft.create({data:{id,shop,name:valid.name,trigger:valid.trigger,category:valid.category,conditionsJson:JSON.stringify(valid.conditions),stepsJson:JSON.stringify(valid.steps)}});
      created++;
    } catch(error) {
      if(!(await db.automationWorkflowDraft.findFirst({where:{shop,id},select:{id:true}})))throw error;
    }
  }
  return {created,ready:plans.filter(p=>p.valid).length,pending:plans.flatMap(p=>p.missing)};
}

export async function checkPresetApprovals(db:PrismaClient,shop:string,now=new Date()){
  if(!presetSetupAllowed(shop)||process.env.BOWCHIKA_PRESET_SETUP_ENABLED!=="true")return;
  // Poll at a bounded cadence, independent of automation sending. No messages.
  const newest=await db.approvedWhatsAppTemplate.findFirst({where:{shop},orderBy:{syncedAt:"desc"},select:{syncedAt:true}});
  if(newest && now.getTime()-newest.syncedAt.getTime()<15*60_000)return;
  await setupApprovedPresets(db,shop);
}
