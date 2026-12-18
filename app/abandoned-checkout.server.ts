import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { parseConditions, planDraftTimes, validateWorkflow, type TemplateDefinition } from "./automation-draft";
import { extractCheckoutRecoveryToken } from "./automation-context";
import { devAutomationTestAllowed, liveAutomationAllowed } from "./automation-test-engine.server";
import { readAutomationControl } from "./automation-control.server";
import { normalizeE164Phone } from "./whatsapp-shared";
import { getWhatsAppDeliverySettings } from "./whatsapp.server";
import type { NormalizedCheckoutSnapshot } from "./shopify-lifecycle.server";
import type { unauthenticated } from "./shopify.server";

type Tx = Prisma.TransactionClient;
type Admin = Awaited<ReturnType<typeof unauthenticated.admin>>["admin"];

const templateSelect = { id: true, name: true, language: true, category: true, components: true } as const;

const abandonedCheckoutsWithUrlQuery = `#graphql
query BowchikaAbandonedCheckouts($after: String, $query: String) {
  abandonedCheckouts(first: 25, after: $after, sortKey: CREATED_AT, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      createdAt
      updatedAt
      completedAt
      abandonedCheckoutUrl
      totalPriceSet { shopMoney { amount currencyCode } }
      shippingAddress { phone }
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
  abandonedCheckouts(first: 25, after: $after, sortKey: CREATED_AT, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      createdAt
      updatedAt
      completedAt
      totalPriceSet { shopMoney { amount currencyCode } }
      shippingAddress { phone }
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
  shippingAddress?: { phone?: string | null } | null;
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

function extractNumericCheckoutId(id: string): string | null {
  const match = /^gid:\/\/shopify\/(?:AbandonedCheckout|Checkout)\/(\d{1,30})$/.exec(id);
  return match ? match[1] : null;
}

export async function findCanonicalCheckout(
  tx: Tx,
  shop: string,
  snapshot: Pick<NormalizedCheckoutSnapshot, "id" | "checkoutToken" | "abandonedCheckoutUrl">,
) {
  const token = snapshot.checkoutToken || extractCheckoutRecoveryToken(snapshot.abandonedCheckoutUrl) || null;
  const numericId = extractNumericCheckoutId(snapshot.id);
  const candidateIds = [
    snapshot.id,
    ...(numericId
      ? [`gid://shopify/Checkout/${numericId}`, `gid://shopify/AbandonedCheckout/${numericId}`]
      : []),
    ...(token ? [`gid://shopify/Checkout/${token}`] : []),
  ];
  const uniqueIds = [...new Set(candidateIds)];
  return tx.shopifyAbandonedCheckoutMirror.findFirst({
    where: {
      shop,
      OR: [
        { id: { in: uniqueIds } },
        ...(token ? [{ checkoutToken: token }] : []),
      ],
    },
  });
}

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
  const incomingUpdatedAt = snapshot.updatedAtShopify ?? snapshot.createdAtShopify ?? observedAt;
  const existing = await findCanonicalCheckout(tx, shop, snapshot);
  const canonicalId = existing?.id ?? snapshot.id;
  const existingUpdatedAt = existing ? (existing.updatedAtShopify ?? existing.abandonedAt) : null;
  const isStaleSnapshot = Boolean(
    existingUpdatedAt && incomingUpdatedAt.getTime() < existingUpdatedAt.getTime(),
  );

  const effectiveToken = snapshot.checkoutToken || extractCheckoutRecoveryToken(snapshot.abandonedCheckoutUrl) || existing?.checkoutToken || null;
  const effectiveCompletedAt = snapshot.completedAt ?? existing?.completedAt ?? null;
  const effectiveUrl = isStaleSnapshot
    ? (existing?.abandonedCheckoutUrl ?? snapshot.abandonedCheckoutUrl)
    : (snapshot.abandonedCheckoutUrl ?? existing?.abandonedCheckoutUrl ?? null);
  const effectiveAbandonedAt = isStaleSnapshot ? existing!.abandonedAt : incomingUpdatedAt;

  const updateFields = isStaleSnapshot
    ? {
        // Older webhook/snapshot cannot overwrite newer checkout amounts, items, or timestamps.
        checkoutToken: existing?.checkoutToken ?? effectiveToken,
        customerId: existing?.customerId ?? snapshot.customerId,
        abandonedCheckoutUrl: effectiveUrl,
        completedAt: effectiveCompletedAt,
        syncedAt: observedAt,
      }
    : {
        checkoutToken: effectiveToken,
        customerId: snapshot.customerId ?? existing?.customerId ?? null,
        customerEmail: snapshot.customerEmail ?? existing?.customerEmail ?? null,
        customerPhone: snapshot.customerPhone ?? existing?.customerPhone ?? null,
        customerName: snapshot.customerName ?? existing?.customerName ?? null,
        abandonedCheckoutUrl: effectiveUrl,
        totalPrice: snapshot.totalPrice,
        currencyCode: snapshot.currencyCode,
        lineItemsJson: snapshot.lineItemsJson,
        completedAt: effectiveCompletedAt,
        updatedAtShopify: snapshot.updatedAtShopify ?? existing?.updatedAtShopify ?? null,
        abandonedAt: effectiveAbandonedAt,
        syncedAt: observedAt,
      };

  const saved = existing
    ? await tx.shopifyAbandonedCheckoutMirror.update({
        where: { id: canonicalId },
        data: updateFields,
      })
    : await tx.shopifyAbandonedCheckoutMirror.create({
        data: {
          ...snapshot,
          id: canonicalId,
          checkoutToken: effectiveToken,
          abandonedCheckoutUrl: effectiveUrl,
          completedAt: effectiveCompletedAt,
          shop,
          abandonedAt: effectiveAbandonedAt,
          syncedAt: observedAt,
        },
      });

  if (effectiveCompletedAt) {
    await tx.automationTestJob.updateMany({
      where: { shop, checkoutId: canonicalId, trigger: "ABANDONED_CHECKOUT", status: "QUEUED" },
      data: { status: "CANCELLED", reason: "Checkout completed", finishedAt: observedAt },
    });
    return { saved, planned: 0 };
  }

  if (!mode || isStaleSnapshot) return { saved, planned: 0 };
  if(mode==="LIVE"){
    const control=await readAutomationControl(tx,shop);
    if(!control.enabled||control.ownerOnly||(control.changedAt && effectiveAbandonedAt < control.changedAt))return {saved,planned:0};
  }

  let items: unknown[] = [];
  try { items = JSON.parse(saved.lineItemsJson || "[]"); } catch { items = []; }
  if (!items.length || !saved.customerPhone) return { saved, planned: 0 };

  // Do not start recovery if the customer already placed an order after abandonment.
  const recentOrder = await tx.shopifyOrderMirror.findFirst({
    where: {
      shop,
      createdAtShopify: { gte: effectiveAbandonedAt },
      OR: [
        ...(saved.customerId ? [{ customerId: saved.customerId }] : []),
        ...(saved.customerPhone ? [{ customerPhone: saved.customerPhone }] : []),
        ...(saved.customerEmail ? [{ customerEmail: saved.customerEmail }] : []),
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
      [enabledField]: { not: null, lte: effectiveAbandonedAt },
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
  const eventKey = "ABANDONED_CHECKOUT:" + canonicalId;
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
    const baseTime = new Date(effectiveAbandonedAt.getTime() + baseDelaySeconds * 1000);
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
            subjectId: canonicalId,
            checkoutId: canonicalId,
            customerId: saved.customerId,
            recipientPhone: saved.customerPhone,
            recipientName: saved.customerName,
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
            recipientPhone: saved.customerPhone,
            recipientName: saved.customerName,
          },
        });
      }
    }
  }
  return { saved, planned };
}

export async function shouldPollAbandonedCheckouts(db: PrismaClient, shop: string): Promise<"LIVE" | "TEST" | null> {
  if (liveAutomationAllowed(shop)) {
    const settings = await getWhatsAppDeliverySettings(db, shop);
    if (settings.automation && !settings.automationOwnerOnly) {
      const activeLive = await db.automationWorkflowDraft.findFirst({
        where: { shop, trigger: "ABANDONED_CHECKOUT", liveEnabledAt: { not: null }, livePausedAt: null },
        select: { id: true },
      });
      if (activeLive) return "LIVE";
    }
  }
  if (devAutomationTestAllowed(shop)) {
    const activeTest = await db.automationWorkflowDraft.findFirst({
      where: { shop, trigger: "ABANDONED_CHECKOUT", testEnabledAt: { not: null }, testPausedAt: null },
      select: { id: true },
    });
    if (activeTest) return "TEST";
  }
  return null;
}

export async function syncAbandonedCheckoutsBatch(
  db: PrismaClient,
  shop: string,
  admin: Admin,
  options?: { since?: Date; mode?: "TEST" | "LIVE" | null; force?: boolean; maxPages?: number; now?: Date },
) {
  const now = options?.now ?? new Date();
  await db.shopifyAbandonedCheckoutSyncState.upsert({
    where: { shop },
    create: { shop },
    update: {},
  });

  const preState = await db.shopifyAbandonedCheckoutSyncState.findUniqueOrThrow({ where: { shop } });
  if (!options?.force && preState.nextAttemptAt && preState.nextAttemptAt > now) {
    return { synced: 0, planned: 0, hasMore: false, restrictedRecoveryUrl: false, accessDenied: false, skippedBackoff: true, busy: false, error: null };
  }

  const leaseToken = randomUUID();
  const lease = await db.shopifyAbandonedCheckoutSyncState.updateMany({
    where: {
      shop,
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
    },
    data: {
      leaseToken,
      leaseExpiresAt: new Date(now.getTime() + 120_000),
      lastRunAt: now,
    },
  });
  if (lease.count !== 1) {
    return { synced: 0, planned: 0, hasMore: false, restrictedRecoveryUrl: false, accessDenied: false, skippedBackoff: false, busy: true, error: null };
  }

  const maxPages = Math.max(1, Math.min(10, Math.floor(options?.maxPages ?? 1) || 1));
  let after = preState.cursor && preState.windowSince ? preState.cursor : null;
  const windowSince =
    options?.since ??
    (after && preState.windowSince
      ? preState.windowSince
      : preState.lastCompletedAt
        ? new Date(preState.lastCompletedAt.getTime() - 2 * 3600_000)
        : new Date(now.getTime() - 48 * 3600_000));
  const queryFilter = `updated_at:>='${windowSince.toISOString()}'`;

  let totalSynced = 0;
  let totalPlanned = 0;
  let restrictedRecoveryUrl = false;
  let hasMore = false;

  try {
    for (let page = 0; page < maxPages; page++) {
      let response = await admin.graphql(abandonedCheckoutsWithUrlQuery, {
        variables: { after, query: queryFilter },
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
          variables: { after, query: queryFilter },
          signal: AbortSignal.timeout(20_000),
        });
        body = (await response.json()) as typeof body;
      }

      if (body.errors?.length || !body.data?.abandonedCheckouts) {
        const denied = body.errors?.some((e) => e.extensions?.code === "ACCESS_DENIED");
        const msg = denied
          ? "Shopify denied access to abandonedCheckouts. Ensure read_orders scope and Protected Customer Data approval."
          : "Shopify abandonedCheckouts query failed.";
        const nextErrors = preState.consecutiveErrors + 1;
        const backoffMs = Math.min(3600_000, 60_000 * 2 ** Math.min(6, nextErrors));
        await db.shopifyAbandonedCheckoutSyncState.updateMany({
          where: { shop, leaseToken },
          data: {
            consecutiveErrors: nextErrors,
            nextAttemptAt: new Date(now.getTime() + backoffMs),
            lastError: msg.slice(0, 1000),
            leaseToken: null,
            leaseExpiresAt: null,
          },
        });
        return {
          synced: totalSynced,
          planned: totalPlanned,
          hasMore: false,
          restrictedRecoveryUrl,
          accessDenied: Boolean(denied),
          skippedBackoff: false,
          busy: false,
          error: msg,
        };
      }

      const connection = body.data.abandonedCheckouts;
      const nodes = connection.nodes ?? [];
      const pageInfo = connection.pageInfo;
      for (const node of nodes) {
        const phoneRaw = node.customer?.defaultPhoneNumber?.phoneNumber ?? node.shippingAddress?.phone ?? null;
        const phone = phoneRaw ? normalizeE164Phone(phoneRaw) : null;
        const email = node.customer?.defaultEmailAddress?.emailAddress?.trim().toLowerCase() ?? null;
        const name = [node.customer?.firstName, node.customer?.lastName].filter(Boolean).join(" ").trim() || null;
        const snapshot: NormalizedCheckoutSnapshot = {
          id: node.id,
          checkoutToken: extractCheckoutRecoveryToken(node.abandonedCheckoutUrl) || node.id.split("/").pop() || null,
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
        totalSynced++;
        totalPlanned += res.planned;
      }

      hasMore = Boolean(pageInfo?.hasNextPage);
      const nextCursor = hasMore ? pageInfo?.endCursor ?? null : null;
      if (hasMore && (!nextCursor || nextCursor === after)) {
        throw new Error("Shopify abandonedCheckouts pagination returned a missing or repeated cursor.");
      }
      after = nextCursor;
      if (!hasMore) break;
    }

    await db.shopifyAbandonedCheckoutSyncState.updateMany({
      where: { shop, leaseToken },
      data: {
        cursor: hasMore ? after : null,
        windowSince: hasMore ? windowSince : null,
        lastCompletedAt: hasMore ? preState.lastCompletedAt : now,
        consecutiveErrors: 0,
        nextAttemptAt: null,
        lastError: null,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });

    await db.shopifySyncJob.updateMany({
      where: { id: shop, shop },
      data: { abandonedCheckoutSyncedAt: now },
    });

    return {
      synced: totalSynced,
      planned: totalPlanned,
      hasMore,
      restrictedRecoveryUrl,
      accessDenied: false,
      skippedBackoff: false,
      busy: false,
      error: null,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Shopify abandonedCheckouts sync failed.";
    const nextErrors = preState.consecutiveErrors + 1;
    const backoffMs = Math.min(3600_000, 60_000 * 2 ** Math.min(6, nextErrors));
    await db.shopifyAbandonedCheckoutSyncState.updateMany({
      where: { shop, leaseToken },
      data: {
        consecutiveErrors: nextErrors,
        nextAttemptAt: new Date(now.getTime() + backoffMs),
        lastError: msg.slice(0, 1000),
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
    return {
      synced: totalSynced,
      planned: totalPlanned,
      hasMore: false,
      restrictedRecoveryUrl,
      accessDenied: false,
      skippedBackoff: false,
      busy: false,
      error: msg,
    };
  }
}
