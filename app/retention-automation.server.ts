import { Prisma, type PrismaClient } from "@prisma/client";
import { parseConditions, planDraftTimes, validateWorkflow, type TemplateDefinition } from "./automation-draft";
import { normalizeE164Phone } from "./whatsapp-shared";

const RETENTION_EVALUATED_TRIGGERS = ["REPEAT_PURCHASE", "WIN_BACK", "VIP_APPRECIATION"] as const;
const templateSelect = { id: true, name: true, language: true, category: true, components: true } as const;

export async function planRetentionJobsForShop(
  db: PrismaClient,
  shop: string,
  mode: "TEST" | "LIVE",
  now = new Date(),
) {
  const enabledField = mode === "LIVE" ? "liveEnabledAt" : "testEnabledAt";
  const pausedField = mode === "LIVE" ? "livePausedAt" : "testPausedAt";

  const workflows = await db.automationWorkflowDraft.findMany({
    where: {
      shop,
      trigger: { in: [...RETENTION_EVALUATED_TRIGGERS] },
      [enabledField]: { not: null },
      [pausedField]: null,
    },
    take: 20,
  });
  if (!workflows.length) return 0;

  const templates: TemplateDefinition[] = await db.approvedWhatsAppTemplate.findMany({
    where: { shop },
    select: templateSelect,
  });
  const suppressions = await db.whatsAppContactSuppression.findMany({
    where: { shop },
    select: { phoneNumber: true },
  });
  const suppressedSet = new Set(suppressions.map((s) => s.phoneNumber));

  let planned = 0;

  for (const workflow of workflows) {
    const enabledAt = mode === "LIVE" ? workflow.liveEnabledAt : workflow.testEnabledAt;
    if (!enabledAt) continue;

    let valid;
    try {
      valid = validateWorkflow(
        workflow.name,
        workflow.trigger,
        JSON.parse(workflow.stepsJson),
        templates,
        parseConditions(workflow.conditionsJson),
      );
    } catch {
      continue;
    }

    const cond = valid.conditions;
    const minOrders = workflow.trigger === "VIP_APPRECIATION" ? (cond.vipMinOrders ?? 3) : 1;
    const minSpend = workflow.trigger === "VIP_APPRECIATION" ? (cond.vipMinSpend ?? 0) : 0;

    const candidates = await db.shopifyCustomerMirror.findMany({
      where: {
        shop,
        whatsappOptIn: true,
        whatsappConsentState: "SUBSCRIBED",
        phone: { not: null },
        ...(workflow.trigger === "VIP_APPRECIATION"
          ? {
              OR: [
                { numberOfOrders: { gte: minOrders } },
                ...(minSpend > 0 ? [{ amountSpent: { gte: minSpend } }] : []),
              ],
            }
          : { numberOfOrders: { gte: 1 } }),
      },
      orderBy: { syncedAt: "desc" },
      take: 50,
      include: {
        orders: {
          orderBy: [{ processedAt: "desc" }, { createdAtShopify: "desc" }],
          take: 1,
        },
      },
    });

    for (const customer of candidates) {
      const phone = normalizeE164Phone(customer.phone ?? "");
      if (!phone || suppressedSet.has(phone)) continue;
      const latestOrder = customer.orders[0];
      if (!latestOrder) continue;
      const orderTime = latestOrder.processedAt ?? latestOrder.createdAtShopify;
      if (!orderTime) continue;

      if (workflow.trigger === "REPEAT_PURCHASE") {
        const days = cond.repeatDays ?? 30;
        const maxAge = new Date(now.getTime() - days * 86_400_000);
        const minAge = new Date(now.getTime() - (days + 7) * 86_400_000);
        if (orderTime > maxAge || orderTime < minAge) continue;
      } else if (workflow.trigger === "WIN_BACK") {
        const days = cond.winbackDays ?? 60;
        const maxAge = new Date(now.getTime() - days * 86_400_000);
        const minAge = new Date(now.getTime() - (days + 14) * 86_400_000);
        if (orderTime > maxAge || orderTime < minAge) continue;
      } else if (workflow.trigger === "VIP_APPRECIATION") {
        // Only enroll customers whose qualifying order happened around/after activation.
        const recentCutoff = new Date(enabledAt.getTime() - 24 * 3600_000);
        if (orderTime < recentCutoff) continue;
      }

      const eventKey = workflow.trigger === "VIP_APPRECIATION"
        ? `VIP_APPRECIATION:${customer.id}`
        : `${workflow.trigger}:${customer.id}:${latestOrder.id}`;
      const customerName = [customer.firstName, customer.lastName].filter(Boolean).join(" ").trim() || null;
      const times = planDraftTimes(valid.steps, now);

      await db.$transaction(async (tx) => {
        for (const [stepIndex, step] of valid.steps.entries()) {
          const template = templates.find((t) => t.id === step.templateId);
          if (!template) continue;
          const existing = await tx.automationTestJob.findUnique({
            where: {
              shop_workflowId_eventKey_stepIndex: {
                shop,
                workflowId: workflow.id,
                eventKey,
                stepIndex,
              },
            },
            select: { id: true },
          });
          if (existing) continue;
          await tx.automationTestJob.create({
            data: {
              shop,
              mode,
              orderId: latestOrder.id,
              subjectId: customer.id,
              customerId: customer.id,
              recipientPhone: phone,
              recipientName: customerName,
              workflowId: workflow.id,
              workflowRevision: workflow.revision,
              workflowName: workflow.name,
              eventKey,
              trigger: workflow.trigger,
              templateId: step.templateId,
              templateName: template.name,
              stepIndex,
              dueAt: times[stepIndex],
            },
          });
          planned++;
        }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    }
  }
  return planned;
}
