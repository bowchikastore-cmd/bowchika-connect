import { Prisma, type PrismaClient } from "@prisma/client";
import { parseConditions, planDraftTimes, validateWorkflow, type TemplateDefinition } from "./automation-draft";
import { normalizeE164Phone } from "./whatsapp-shared";
import type { NormalizedCheckoutSnapshot } from "./shopify-lifecycle.server";
import type { unauthenticated } from "./shopify.server";

type Tx = Prisma.TransactionClient;
type Admin = Awaited<ReturnType<typeof unauthenticated.admin>>["admin"];

const templateSelect = { id: true, name: true, language: true, category: true, components: true } as const;

const abandonedCheckoutsWithUrlQuery = `#graphql
query BowchikaAbandonedCheckouts($after: String, $query: String) {
  abandonedCheckouts(first: 25, after: $after, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      createdAt
      updatedAt
      completedAt
      abandonedCheckoutUrl
      totalPriceSet { shopMoney { amount currencyCode } }
      customer {
        id
        firstName
        lastName
        numberOfOrders
        amountSpent { amount currencyCode }
        defaultEmailAddress { emailAddress }
        defaultPhoneNumber {
          phoneNumber
          whatsAppMarketingConsent { state updatedAt }
        }
      }
      lineItems(first: 20) {
        nodes { title quantity }
      }
    }
  }
}`;

const abandonedCheckoutsFallbackQuery = `#graphql
query BowchikaAbandonedCheckoutsNoUrl($after: String, $query: String) {
  abandonedCheckouts(first: 25, after: $after, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      createdAt
      updatedAt
      completedAt
      totalPriceSet { shopMoney { amount currencyCode } }
      customer {
        id
        firstName
        lastName
        numberOfOrders
        amountSpent { amount currencyCode }
        defaultEmailAddress { emailAddress }
        defaultPhoneNumber {
          phoneNumber
          whatsAppMarketingConsent { state updatedAt }
        }
      }
      lineItems(first: 20) {
        nodes { title quantity }
      }
    }
  }
}`;

type AbandonedCheckoutNode = {
  id: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  abandonedCheckoutUrl?: string | null;
  totalPriceSet?: { shopMoney?: { amount: string; currencyCode: string } | null } | null;
  customer?: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    numberOfOrders?: string | number;
    amountSpent?: { amount: string; currencyCode: string };
    defaultEmailAddress?: { emailAddress: string | null } | null;
    defaultPhoneNumber?: {
      phoneNumber: string | null;
      whatsAppMarketingConsent?: { state: string; updatedAt: string | null } | null;
    } | null;
  } | null;
  lineItems?: { nodes?: Array<{ title: string; quantity: number }> | null } | null;
};

export async function cancelAbandonedCheckoutJobsForOrder(
  tx: Tx,
  shop: string,
  input: {
    orderId?: string | null;
    customerId?: string | null;
    phone?: string | null;
    email?: string | null;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  const phone = input.phone ? normalizeE164Phone(input.phone) : null;
  const email = input.email?.trim().toLowerCase() || null;
  const matchingCheckouts = (input.customerId || phone || email)
    ? await tx.shopifyAbandonedCheckoutMirror.findMany({
        where: {
          shop,
          completedAt: null,
          OR: [
            ...(input.customerId ? [{ customerId: input.customerId }] : []),
            ...(phone ? [{ customerPhone: phone }] : []),
            ...(email ? [{ customerEmail: email }] : []),
          ],
        },
        select: { id: true },
        take: 50,
      })
    : [];
  const checkoutIds = matchingCheckouts.map((c) => c.id);
  if (checkoutIds.length) {
    await tx.shopifyAbandonedCheckoutMirror.updateMany({
      where: { shop, id: { in: checkoutIds }, completedAt: null },
      data: { completedAt: now },
    });
  }
  const jobOr = [
    ...(input.customerId ? [{ customerId: input.customerId }] : []),
    ...(phone ? [{ recipientPhone: phone }] : []),
    ...(checkoutIds.length ? [{ checkoutId: { in: checkoutIds } }] : []),
  ];
  if (!jobOr.length) return 0;
  const res = await tx.automationTestJob.updateMany({
    where: {
      shop,
      trigger: "ABANDONED_CHECKOUT",
      status: "QUEUED",
      OR: jobOr,
    },
    data: {
      status: "CANCELLED",
      reason: "Customer completed purchase",
      finishedAt: now,
    },
  });
  return res.count;
}

export async function upsertAbandonedCheckoutAndPlan(
  tx: Tx,
  shop: string,
  snapshot: NormalizedCheckoutSnapshot,
  mode: "TEST" | "LIVE" | null,
  observedAt = new Date(),
) {
  const abandonedAt = snapshot.updatedAtShopify ?? snapshot.createdAtShopify ?? observedAt;
  const existing = await tx.shopifyAbandonedCheckoutMirror.findUnique({
    where: { shop_id: { shop, id: snapshot.id } },
    select: { abandonedCheckoutUrl: true, completedAt: true },
  });
  const effectiveCompletedAt = snapshot.completedAt ?? existing?.completedAt ?? null;
  const effectiveUrl = snapshot.abandonedCheckoutUrl ?? existing?.abandonedCheckoutUrl ?? null;

  const saved = await tx.shopifyAbandonedCheckoutMirror.upsert({
    where: { shop_id: { shop, id: snapshot.id } },
    create: {
      ...snapshot,
      abandonedCheckoutUrl: effectiveUrl,
      completedAt: effectiveCompletedAt,
      shop,
      abandonedAt,
      syncedAt: observedAt,
    },
    update: {
      checkoutToken: snapshot.checkoutToken,
      customerId: snapshot.customerId,
      customerEmail: snapshot.customerEmail,
      customerPhone: snapshot.customerPhone,
      customerName: snapshot.customerName,
      abandonedCheckoutUrl: effectiveUrl,
      totalPrice: snapshot.totalPrice,
      currencyCode: snapshot.currencyCode,
      lineItemsJson: snapshot.lineItemsJson,
      completedAt: effectiveCompletedAt,
      updatedAtShopify: snapshot.updatedAtShopify,
      abandonedAt,
      syncedAt: observedAt,
    },
  });

  if (effectiveCompletedAt) {
    await tx.automationTestJob.updateMany({
      where: { shop, checkoutId: snapshot.id, trigger: "ABANDONED_CHECKOUT", status: "QUEUED" },
      data: { status: "CANCELLED", reason: "Checkout completed", finishedAt: observedAt },
    });
    return { saved, planned: 0 };
  }

  if (!mode) return { saved, planned: 0 };

  let items: unknown[] = [];
  try { items = JSON.parse(snapshot.lineItemsJson || "[]"); } catch { items = []; }
  if (!items.length || !snapshot.customerPhone) return { saved, planned: 0 };

  // Do not start recovery if the customer already placed an order after abandonment.
  const recentOrder = await tx.shopifyOrderMirror.findFirst({
    where: {
      shop,
      createdAtShopify: { gte: abandonedAt },
      OR: [
        ...(snapshot.customerId ? [{ customerId: snapshot.customerId }] : []),
        ...(snapshot.customerPhone ? [{ customerPhone: snapshot.customerPhone }] : []),
        ...(snapshot.customerEmail ? [{ customerEmail: snapshot.customerEmail }] : []),
      ],
    },
    select: { id: true },
  });
  if (recentOrder) return { saved, planned: 0 };

  const enabledField = mode === "LIVE" ? "liveEnabledAt" : "testEnabledAt";
  const pausedField = mode === "LIVE" ? "livePausedAt" : "testPausedAt";
  const workflows = await tx.automationWorkflowDraft.findMany({
    where: {
      shop,
      trigger: "ABANDONED_CHECKOUT",
      [enabledField]: { not: null, lte: abandonedAt },
      [pausedField]: null,
    },
    take: 20,
  });
  if (!workflows.length) return { saved, planned: 0 };

  const templates: TemplateDefinition[] = await tx.approvedWhatsAppTemplate.findMany({
    where: { shop },
    select: templateSelect,
  });

  let planned = 0;
  const eventKey = "ABANDONED_CHECKOUT:" + snapshot.id;
  for (const workflow of workflows) {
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
    const baseDelaySeconds = (valid.conditions.abandonDelayMinutes ?? 0) * 60;
    const baseTime = new Date(abandonedAt.getTime() + baseDelaySeconds * 1000);
    const times = planDraftTimes(valid.steps, baseTime);

    // If step 0 has already fired/finished for this checkout, do not reschedule earlier steps.
    const existingStep0 = await tx.automationTestJob.findUnique({
      where: {
        shop_workflowId_eventKey_stepIndex: {
          shop,
          workflowId: workflow.id,
          eventKey,
          stepIndex: 0,
        },
      },
      select: { id: true, status: true },
    });

    for (const [stepIndex, step] of valid.steps.entries()) {
      const template = templates.find((t) => t.id === step.templateId);
      if (!template) continue;
      if (!existingStep0) {
        await tx.automationTestJob.upsert({
          where: {
            shop_workflowId_eventKey_stepIndex: {
              shop,
              workflowId: workflow.id,
              eventKey,
              stepIndex,
            },
          },
          create: {
            shop,
            mode,
            orderId: "",
            subjectId: snapshot.id,
            checkoutId: snapshot.id,
            customerId: snapshot.customerId,
            recipientPhone: snapshot.customerPhone,
            recipientName: snapshot.customerName,
            workflowId: workflow.id,
            workflowRevision: workflow.revision,
            workflowName: workflow.name,
            eventKey,
            trigger: "ABANDONED_CHECKOUT",
            templateId: step.templateId,
            templateName: template.name,
            stepIndex,
            dueAt: times[stepIndex],
          },
          update: {},
        });
        planned++;
      } else if (existingStep0.status === "QUEUED") {
        // Debounce active shoppers while checkout is still being updated before step 0 sends.
        await tx.automationTestJob.updateMany({
          where: {
            shop,
            workflowId: workflow.id,
            eventKey,
            stepIndex,
            status: "QUEUED",
          },
          data: {
            dueAt: times[stepIndex],
            recipientPhone: snapshot.customerPhone,
            recipientName: snapshot.customerName,
          },
        });
      }
    }
  }
  return { saved, planned };
}

export async function syncAbandonedCheckoutsBatch(
  db: PrismaClient,
  shop: string,
  admin: Admin,
  options?: { since?: Date; mode?: "TEST" | "LIVE" | null },
) {
  const since = options?.since ?? new Date(Date.now() - 48 * 3600_000);
  const queryFilter = `updated_at:>='${since.toISOString()}'`;
  let restrictedRecoveryUrl = false;
  let response = await admin.graphql(abandonedCheckoutsWithUrlQuery, {
    variables: { after: null, query: queryFilter },
    signal: AbortSignal.timeout(20_000),
  });
  let body = (await response.json()) as {
    errors?: Array<{ message?: string; extensions?: { code?: string } }>;
    data?: {
      abandonedCheckouts?: {
        nodes?: AbandonedCheckoutNode[];
        pageInfo?: { hasNextPage: boolean; endCursor: string | null };
      } | null;
    };
  };

  if (body.errors?.some((e) => e.extensions?.code === "ACCESS_DENIED" || /abandonedCheckoutUrl/i.test(e.message ?? ""))) {
    restrictedRecoveryUrl = true;
    response = await admin.graphql(abandonedCheckoutsFallbackQuery, {
      variables: { after: null, query: queryFilter },
      signal: AbortSignal.timeout(20_000),
    });
    body = (await response.json()) as typeof body;
  }

  if (body.errors?.length || !body.data?.abandonedCheckouts) {
    const denied = body.errors?.some((e) => e.extensions?.code === "ACCESS_DENIED");
    return {
      synced: 0,
      planned: 0,
      restrictedRecoveryUrl,
      accessDenied: Boolean(denied),
      error: denied
        ? "Shopify denied access to abandonedCheckouts. Ensure read_orders scope and Protected Customer Data approval."
        : "Shopify abandonedCheckouts query failed.",
    };
  }

  const nodes = body.data.abandonedCheckouts.nodes ?? [];
  const now = new Date();
  let planned = 0;
  for (const node of nodes) {
    const phoneRaw = node.customer?.defaultPhoneNumber?.phoneNumber ?? null;
    const phone = phoneRaw ? normalizeE164Phone(phoneRaw) : null;
    const email = node.customer?.defaultEmailAddress?.emailAddress?.trim().toLowerCase() ?? null;
    const name = [node.customer?.firstName, node.customer?.lastName].filter(Boolean).join(" ").trim() || null;
    const snapshot: NormalizedCheckoutSnapshot = {
      id: node.id,
      checkoutToken: node.id.split("/").pop() ?? null,
      customerId: node.customer?.id ?? null,
      customerEmail: email,
      customerPhone: phone,
      customerName: name,
      abandonedCheckoutUrl: node.abandonedCheckoutUrl ?? null,
      totalPrice: Number(node.totalPriceSet?.shopMoney?.amount ?? 0),
      currencyCode: node.totalPriceSet?.shopMoney?.currencyCode ?? "INR",
      lineItemsJson: JSON.stringify(node.lineItems?.nodes ?? []),
      completedAt: node.completedAt ? new Date(node.completedAt) : null,
      createdAtShopify: node.createdAt ? new Date(node.createdAt) : null,
      updatedAtShopify: node.updatedAt ? new Date(node.updatedAt) : null,
    };
    const res = await db.$transaction(
      (tx) => upsertAbandonedCheckoutAndPlan(tx, shop, snapshot, options?.mode ?? null, now),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    planned += res.planned;
  }
  await db.shopifySyncJob.updateMany({
    where: { id: shop, shop },
    data: { abandonedCheckoutSyncedAt: now },
  });
  return { synced: nodes.length, planned, restrictedRecoveryUrl, accessDenied: false, error: null };
}
