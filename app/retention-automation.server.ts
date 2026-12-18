import { Prisma, type PrismaClient } from "@prisma/client";
import { parseConditions, planDraftTimes, validateWorkflow, type TemplateDefinition } from "./automation-draft";
import { normalizeE164Phone } from "./whatsapp-shared";
import { readAutomationControl } from "./automation-control.server";

const RETENTION_EVALUATED_TRIGGERS = ["REPEAT_PURCHASE", "WIN_BACK", "VIP_APPRECIATION"] as const;
const templateSelect = { id: true, name: true, language: true, category: true, components: true } as const;
const BATCH_SIZE = 50;
const SWEEP_COOLDOWN_MS = 15 * 60_000;

function orderTimeRangeFilter(minAge: Date, maxAge: Date) {
  return {
    OR: [
      { processedAt: { gte: minAge, lte: maxAge } },
      { processedAt: null, createdAtShopify: { gte: minAge, lte: maxAge } },
    ],
  };
}

function orderAfterFilter(afterDate: Date) {
  return {
    OR: [
      { processedAt: { gt: afterDate } },
      { processedAt: null, createdAtShopify: { gt: afterDate } },
    ],
  };
}

export async function planRetentionJobsForShop(
  db: PrismaClient,
  shop: string,
  mode: "TEST" | "LIVE",
  now = new Date(),
  options?: { force?: boolean; batchSize?: number },
) {
  if(mode==="LIVE"){const control=await readAutomationControl(db,shop);if(!control.enabled||control.ownerOnly)return {planned:0,hasMore:false};}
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
  if (!workflows.length) return { planned: 0, hasMore: false };

  const templates: TemplateDefinition[] = await db.approvedWhatsAppTemplate.findMany({
    where: { shop },
    select: templateSelect,
  });
  const suppressions = await db.whatsAppContactSuppression.findMany({
    where: { shop },
    select: { phoneNumber: true },
  });
  const suppressedSet = new Set(suppressions.map((s) => s.phoneNumber));
  const take = Math.max(1, Math.min(100, Math.floor(options?.batchSize ?? BATCH_SIZE) || BATCH_SIZE));

  let planned = 0;
  let hasMore = false;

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

    const state = await db.automationRetentionState.findUnique({
      where: { shop_workflowId_mode: { shop, workflowId: workflow.id, mode } },
    });

    if (
      !options?.force &&
      !state?.cursorCustomerId &&
      state?.lastCompletedAt &&
      now.getTime() - state.lastCompletedAt.getTime() < SWEEP_COOLDOWN_MS
    ) {
      continue;
    }

    const cond = valid.conditions;
    const minOrders = workflow.trigger === "VIP_APPRECIATION" ? (cond.vipMinOrders ?? 3) : 1;
    const minSpend = workflow.trigger === "VIP_APPRECIATION" ? (cond.vipMinSpend ?? 0) : 0;

    let orderScopeWhere: Record<string, unknown> = {};
    let repeatWindow: { minAge: Date; maxAge: Date } | null = null;
    let vipCutoff: Date | null = null;

    if (workflow.trigger === "REPEAT_PURCHASE") {
      const days = cond.repeatDays ?? 30;
      const maxAge = new Date(now.getTime() - days * 86_400_000);
      const minAge = new Date(now.getTime() - (days + 7) * 86_400_000);
      repeatWindow = { minAge, maxAge };
      orderScopeWhere = {
        orders: {
          some: orderTimeRangeFilter(minAge, maxAge),
          none: orderAfterFilter(maxAge),
        },
      };
    } else if (workflow.trigger === "WIN_BACK") {
      const days = cond.winbackDays ?? 60;
      const maxAge = new Date(now.getTime() - days * 86_400_000);
      const minAge = new Date(now.getTime() - (days + 14) * 86_400_000);
      repeatWindow = { minAge, maxAge };
      orderScopeWhere = {
        orders: {
          some: orderTimeRangeFilter(minAge, maxAge),
          none: orderAfterFilter(maxAge),
        },
      };
    } else if (workflow.trigger === "VIP_APPRECIATION") {
      vipCutoff = new Date(enabledAt.getTime() - 24 * 3600_000);
      orderScopeWhere = {
        OR: [
          { numberOfOrders: { gte: minOrders } },
          ...(minSpend > 0 ? [{ amountSpent: { gte: minSpend } }] : []),
        ],
        orders: {
          some: {
            OR: [
              { processedAt: { gte: vipCutoff } },
              { processedAt: null, createdAtShopify: { gte: vipCutoff } },
            ],
          },
        },
      };
    }

    const candidates = await db.shopifyCustomerMirror.findMany({
      where: {
        shop,
        whatsappOptIn: true,
        whatsappConsentState: "SUBSCRIBED",
        phone: { not: null },
        numberOfOrders: { gte: 1 },
        ...(state?.cursorCustomerId ? { id: { gt: state.cursorCustomerId } } : {}),
        ...orderScopeWhere,
      },
      orderBy: { id: "asc" },
      take,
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

      if (repeatWindow && (orderTime > repeatWindow.maxAge || orderTime < repeatWindow.minAge)) continue;
      if (vipCutoff && orderTime < vipCutoff) continue;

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

    const morePages = candidates.length === take;
    if (morePages) hasMore = true;
    const nextCursor = morePages ? candidates[candidates.length - 1].id : null;
    await db.automationRetentionState.upsert({
      where: { shop_workflowId_mode: { shop, workflowId: workflow.id, mode } },
      create: {
        shop,
        workflowId: workflow.id,
        mode,
        cursorCustomerId: nextCursor,
        lastEvaluatedAt: now,
        lastCompletedAt: morePages ? null : now,
      },
      update: {
        cursorCustomerId: nextCursor,
        lastEvaluatedAt: now,
        ...(morePages ? {} : { lastCompletedAt: now }),
      },
    });
  }

  return { planned, hasMore };
}
