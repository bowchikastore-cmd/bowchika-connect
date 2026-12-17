import type { Prisma } from "@prisma/client";

export function findDueCampaigns(prisma: Prisma.TransactionClient, configuredShop: string, now: Date, requestedCampaignId = "") {
  const activeStatuses = ["QUEUED", "SCHEDULED", "SENDING"];
  const finalRecipientStatuses = ["SENT", "DELIVERED", "READ", "FAILED", "SKIPPED", "CANCELLED", "NEEDS_REVIEW"];
  return prisma.whatsAppCampaign.findMany({
    where: {
      shop: configuredShop,
      ...(requestedCampaignId ? { id: requestedCampaignId } : {}),
      status: { in: activeStatuses },
      AND: [
        { OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }] },
        { OR: [
          // Future retry backoffs and in-flight recipients must not occupy all worker slots.
          { recipients: { some: { status: "QUEUED", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] } } },
          // Recovery can leave only terminal/review recipients; finalize those campaigns too.
          { recipients: { some: {}, every: { status: { in: finalRecipientStatuses } } } },
        ] },
      ],
    },
    orderBy:{createdAt:"asc"},take:3,
  });
}

export function claimRecipient(prisma: Prisma.TransactionClient, campaign: {id:string;shop:string}, recipient: {id:string;attempts:number}) {
      return prisma.whatsAppCampaignRecipient.updateMany({
        where:{id:recipient.id,shop:campaign.shop,campaignId:campaign.id,status:"QUEUED",attempts:recipient.attempts},
        data:{status:"PROCESSING",attempts:{increment:1},nextAttemptAt:null},
      });
}
