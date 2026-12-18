import { Prisma, type PrismaClient } from "@prisma/client";
import { normalizeE164Phone } from "./whatsapp-shared";

type Db = PrismaClient | Prisma.TransactionClient;
export async function readAutomationControl(db:Db,shop:string){
  const row=await db.whatsAppDeliverySettings.findUnique({where:{shop},select:{automationEnabled:true,automationOwnerOnly:true,automationOwnerPhone:true,automationAudienceChangedAt:true}});
  return {enabled:row?.automationEnabled===true,ownerOnly:row?.automationOwnerOnly!==false,ownerPhone:normalizeE164Phone(row?.automationOwnerPhone??""),changedAt:row?.automationAudienceChangedAt??null};
}
export function automationJobPermitted(control:Awaited<ReturnType<typeof readAutomationControl>>,phone:string,category:string,createdAt:Date){
  if(!control.enabled || (control.changedAt && createdAt < control.changedAt))return false;
  return !control.ownerOnly || (category==="UTILITY" && !!control.ownerPhone && normalizeE164Phone(phone)===control.ownerPhone);
}
export async function changeAutomationControl(db:PrismaClient,shop:string,action:"master"|"audience",enabled:boolean,now=new Date()){
  return db.$transaction(async tx=>{
    const control=await readAutomationControl(tx,shop);
    if(action==="master"){
      if(enabled && control.ownerOnly && !control.ownerPhone)throw new Error("Verified personal test recipient is not configured.");
      await tx.whatsAppDeliverySettings.update({where:{shop},data:{automationEnabled:enabled}});
      return enabled?"Automation sending on. Only started workflows can send.":"Automation sending off. In-flight messages may finish; queued jobs are held.";
    }
    if(control.enabled)throw new Error("Turn automation sending off before changing the audience.");
    if(control.ownerOnly===enabled)return "Automation audience unchanged.";
    await tx.whatsAppDeliverySettings.update({where:{shop},data:{automationOwnerOnly:enabled,automationAudienceChangedAt:now}});
    await tx.automationWorkflowDraft.updateMany({where:{shop,liveEnabledAt:{not:null}},data:{liveEnabledAt:now}});
    await tx.automationTestJob.updateMany({where:{shop,mode:"LIVE",status:"QUEUED"},data:{status:"CANCELLED",reason:"Automation audience changed",finishedAt:now}});
    return enabled?"Owner-only utility testing selected.":"Live customer audience selected. Automation sending remains off.";
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
}
