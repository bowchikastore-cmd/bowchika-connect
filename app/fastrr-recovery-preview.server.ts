import type { Prisma } from "@prisma/client";
import prisma from "./db.server";
import type { NormalizedFastrrAbandonment } from "./fastrr-recovery-contract.server";

export const recoveryPreviewDefaults = { firstMinutes: 30, secondMinutes: 240, thirdMinutes: 1440 };
const previewStageMinutesLimit = 7 * 24 * 60;

export async function saveFastrrRecoveryPreview(
  receipt: Prisma.FastrrWebhookReceiptUpsertArgs,
  { recoveryLinkStatus, ...event }: NormalizedFastrrAbandonment,
) {
  const timing = await prisma.fastrrRecoveryPreviewSettings.findUnique({ where: { shop: event.shop } }) ?? recoveryPreviewDefaults;
  const delays = [timing.firstMinutes, timing.secondMinutes, timing.thirdMinutes];
  const steps = delays.map((minutes, index) => ({
    shop: event.shop,
    step: index + 1,
    dueAt: new Date(event.abandonedAt.getTime() + minutes * 60_000),
  }));
  // The nested create anchors the plan to the first saved cart. A batch transaction
  // leaves SQLite writers free of interleaved JavaScript callbacks while locks are held.
  await prisma.$transaction([
    prisma.fastrrWebhookReceipt.upsert({
      ...receipt,
      create: { ...receipt.create, recoveryLinkStatus },
      update: { ...receipt.update, recoveryLinkStatus },
    }),
    prisma.fastrrAbandonedCheckout.upsert({
      where: { id: event.id },
      create: { ...event, steps: { createMany: { data: steps } } },
      update: { shop: event.shop },
    }),
    prisma.fastrrAbandonedCheckout.updateMany({
      where: { id: event.id, shop: event.shop, lastObservedAt: { lt: event.lastObservedAt } },
      data: { lastObservedAt: event.lastObservedAt },
    }),
  ]);
}

export function parseRecoveryPreviewTiming(form: FormData) {
  const values = (["firstMinutes", "secondMinutes", "thirdMinutes"] as const).map(key => {
    const raw = form.get(key);
    return typeof raw === "string" && /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  });
  const [firstMinutes, secondMinutes, thirdMinutes] = values;
  if (values.some(value => !Number.isInteger(value) || value < 1 || value > previewStageMinutesLimit) ||
    firstMinutes >= secondMinutes || secondMinutes >= thirdMinutes) return null;
  return { firstMinutes, secondMinutes, thirdMinutes };
}

type PreviewResult = {
  decision: "BLOCKED" | "ELIGIBLE_FOR_REVIEW";
  reason: string;
};

export async function evaluateFastrrRecoveryPreview(tx: Prisma.TransactionClient, event: {
  shop: string;
  phoneNumber: string | null;
  shopifyCustomerId: string | null;
  excludedAt: Date | null;
  recoveryUrl: string | null;
  abandonedAt: Date;
}, now: Date): Promise<PreviewResult> {
  const blocked = (reason: string): PreviewResult => ({ decision: "BLOCKED", reason });
  if (event.excludedAt) return blocked("EXCLUDED");
  if (!event.phoneNumber) return blocked("PHONE_UNAVAILABLE");
  const phone = event.phoneNumber;
  const verifiedPhoneFormats = [phone, phone.slice(1)];
  const [suppressed, customers] = await Promise.all([
    tx.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop: event.shop, phoneNumber: phone } }, select: { id: true },
    }),
    tx.shopifyCustomerMirror.findMany({
      where: { shop: event.shop, phone: { in: verifiedPhoneFormats }, ...(event.shopifyCustomerId ? { id: event.shopifyCustomerId } : {}) },
      take: 2,
      select: { id: true, whatsappOptIn: true, whatsappConsentState: true, whatsappConsentUpdatedAt: true, whatsappOptOutAt: true },
    }),
  ]);
  if (suppressed) return blocked("SUPPRESSED");
  const customer = customers.length === 1 ? customers[0] : null;
  const id = customer?.id ?? event.shopifyCustomerId;
  const laterOrder = await tx.shopifyOrderMirror.findFirst({
    where: {
      shop: event.shop,
      AND: [
        { OR: [{ customerPhone: { in: verifiedPhoneFormats } }, ...(id ? [{ customerId: id }] : [])] },
        { OR: [
          { processedAt: { gte: event.abandonedAt } },
          { processedAt: null, createdAtShopify: { gte: event.abandonedAt } },
        ] },
      ],
    },
    select: { id: true },
  });
  if (laterOrder) return blocked("LATER_ORDER");
  if (!customer?.whatsappOptIn || customer.whatsappConsentState !== "SUBSCRIBED" ||
    !customer.whatsappConsentUpdatedAt || customer.whatsappConsentUpdatedAt > now ||
    (customer.whatsappOptOutAt && customer.whatsappOptOutAt >= customer.whatsappConsentUpdatedAt)) {
    return blocked("CONSENT_UNVERIFIED");
  }
  if (!event.recoveryUrl) return blocked("RECOVERY_LINK_UNAVAILABLE");
  return { decision: "ELIGIBLE_FOR_REVIEW", reason: "CHECKED_MIRROR" };
}

export async function reviewOneFastrrCart(shop: string, checkoutId: string, now = new Date()) {
  return prisma.$transaction(async tx => {
    // Serialize review with an operator exclusion of the same cart.
    const lock = await tx.fastrrAbandonedCheckout.updateMany({ where: { shop, id: checkoutId }, data: { shop } });
    if (!lock.count) return "not-found";
    const cart = await tx.fastrrAbandonedCheckout.findFirst({
      where: { shop, id: checkoutId },
      select: { id: true, shop: true, phoneNumber: true, recoveryUrl: true, shopifyCustomerId: true, abandonedAt: true, excludedAt: true },
    });
    if (!cart) return "not-found";
    const due = await tx.fastrrRecoveryPreviewStep.count({ where: { shop, checkoutId: cart.id, dueAt: { lte: now } } });
    if (!due) return "not-due";
    const result = await evaluateFastrrRecoveryPreview(tx, cart, now);
    await tx.fastrrRecoveryPreviewStep.updateMany({
      where: { shop, checkoutId: cart.id, dueAt: { lte: now } },
      data: { ...result, reviewedAt: now },
    });
    return "reviewed";
  });
}

export async function excludeFastrrCart(shop: string, checkoutId: string, now = new Date()) {
  return prisma.$transaction(async tx => {
    const changed = await tx.fastrrAbandonedCheckout.updateMany({
      where: { id: checkoutId, shop, excludedAt: null }, data: { excludedAt: now },
    });
    if (!changed.count) return false;
    await tx.fastrrRecoveryPreviewStep.updateMany({
      where: { shop, checkoutId }, data: { decision: "BLOCKED", reason: "EXCLUDED", reviewedAt: now },
    });
    return true;
  });
}
