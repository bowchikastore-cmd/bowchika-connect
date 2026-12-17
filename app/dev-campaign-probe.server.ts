import type { Prisma } from "@prisma/client";
import { claimRecipient, findDueCampaigns } from "./campaign-queue.server";

const shop = "bowchika-connect-dev.myshopify.com";
const id = "connect-dev-scheduler-acceptance-v1";

// Called inside the isolated heartbeat transaction only. The fixed sentinel
// has no addressable phone, no customer and no provider or template access.
export async function simulateScheduledCampaign(tx: Prisma.TransactionClient, now: Date) {
  if (process.env.BOWCHIKA_DEV_SHOP !== shop || process.env.WHATSAPP_EMERGENCY_STOP !== "true"
    || process.env.BOWCHIKA_SCHEDULER_MODE !== "probe") return;
  const [campaign] = await findDueCampaigns(tx, shop, now, id);
  if (!campaign || campaign.templateId !== "dev-no-provider" || campaign.status !== "SCHEDULED") return;
  const recipients = await tx.whatsAppCampaignRecipient.findMany({where:{campaignId:id},take:2});
  const [recipient] = recipients;
  if (recipients.length !== 1 || !recipient || recipient.id !== id || recipient.shop !== shop ||
    recipient.phoneNumber !== "NO_DESTINATION" || recipient.customerId !== null ||
    recipient.status !== "QUEUED" || recipient.attempts !== 0) return;
  const locked = await tx.whatsAppCampaign.updateMany({
    where:{id,shop,status:"SCHEDULED",scheduledAt:{lte:now},templateId:"dev-no-provider"},
    data:{status:"SIMULATED"},
  });
  if (!locked.count) return;
  const claim = await claimRecipient(tx,campaign,recipient);
  if (claim.count !== 1) throw new Error("Simulation claim changed");
  await tx.whatsAppCampaignRecipient.update({where:{id},data:{status:"SIMULATED"}});
}
