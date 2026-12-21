import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { parseConditions, planDraftTimes, validateWorkflow, type TemplateDefinition } from "./automation-draft";
import { devAutomationTestAllowed, liveAutomationAllowed } from "./automation-test-engine.server";
import { readAutomationControl } from "./automation-control.server";
import { normalizeE164Phone } from "./whatsapp-shared";
import { getWhatsAppDeliverySettings } from "./whatsapp.server";
import type { CheckoutDropOffStage, CheckoutSource, NormalizedCheckoutSnapshot } from "./shopify-lifecycle.server";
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
      email
      phone
      totalPriceSet { shopMoney { amount currencyCode } }
      shippingAddress { phone firstName lastName }
      billingAddress { phone firstName lastName }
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
      email
      phone
      totalPriceSet { shopMoney { amount currencyCode } }
      shippingAddress { phone firstName lastName }
      billingAddress { phone firstName lastName }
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
  email?: string | null;
  phone?: string | null;
  totalPriceSet?: { shopMoney?: { amount: string; currencyCode: string } | null } | null;
  shippingAddress?: { phone?: string | null; firstName?: string | null; lastName?: string | null } | null;
  billingAddress?: { phone?: string | null; firstName?: string | null; lastName?: string | null } | null;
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

function buildSnapshotFromAbandonedNode(node: AbandonedCheckoutNode): NormalizedCheckoutSnapshot {
  const shippingPhone = node.shippingAddress?.phone ? normalizeE164Phone(node.shippingAddress.phone) : null;
  const billingPhone = node.billingAddress?.phone ? normalizeE164Phone(node.billingAddress.phone) : null;
  const phone =
    (node.phone ? normalizeE164Phone(node.phone) : null) ??
    (node.customer?.defaultPhoneNumber?.phoneNumber ? normalizeE164Phone(node.customer.defaultPhoneNumber.phoneNumber) : null) ??
    shippingPhone ??
    billingPhone ??
    null;
  const emailRaw = node.email ?? node.customer?.defaultEmailAddress?.emailAddress ?? "";
  const email = emailRaw.trim().toLowerCase().slice(0, 200) || null;
  const name =
    [node.customer?.firstName, node.customer?.lastName].filter(Boolean).join(" ").trim() ||
    [node.shippingAddress?.firstName, node.shippingAddress?.lastName].filter(Boolean).join(" ").trim() ||
    [node.billingAddress?.firstName, node.billingAddress?.lastName].filter(Boolean).join(" ").trim() ||
    null;
  const completedAt = node.completedAt ? new Date(node.completedAt) : null;
  const hasIdentity = Boolean(phone || email);
  const dropOffStage = completedAt
    ? "COMPLETED"
    : !hasIdentity
      ? "ANONYMOUS"
      : shippingPhone
        ? "SHIPPING"
        : "CONTACT_INFO";
  return {
    id: node.id,
    checkoutToken: extractCanonicalCheckoutToken(node.abandonedCheckoutUrl) || node.id.split("/").pop() || null,
    customerId: node.customer?.id ?? null,
    customerEmail: email,
    customerPhone: phone,
    customerName: name,
    shippingPhone,
    billingPhone,
    abandonedCheckoutUrl: node.abandonedCheckoutUrl ?? null,
    totalPrice: Number(node.totalPriceSet?.shopMoney?.amount ?? 0),
    currencyCode: node.totalPriceSet?.shopMoney?.currencyCode ?? "INR",
    lineItemsJson: JSON.stringify(node.lineItems?.nodes ?? []),
    completedAt,
    createdAtShopify: node.createdAt ? new Date(node.createdAt) : null,
    updatedAtShopify: node.updatedAt ? new Date(node.updatedAt) : null,
    source: "SHOPIFY_NATIVE",
    dropOffStage,
  };
}

function extractNumericCheckoutId(id: string): string | null {
  const match = /^gid:\/\/shopify\/(?:AbandonedCheckout|Checkout)\/(\d{1,30})$/.exec(id);
  return match ? match[1] : null;
}

function extractCanonicalCheckoutToken(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const match = /\/checkouts\/(?:c|cn|do|r)\/([A-Za-z0-9_-]{4,128})(?:\/|$)/i.exec(parsed.pathname)
      ?? /\/checkouts\/([A-Za-z0-9_-]{4,128})\/recover(?:\/|$)/i.exec(parsed.pathname);
    if (match?.[1]) return match[1];
    const parts = parsed.pathname.split("/").filter(Boolean);
    const last = parts[parts.length - 1] ?? "";
    if (!last || /^recover$/i.test(last)) return null;
    return /^[A-Za-z0-9_-]{4,128}$/.test(last) ? last : null;
  } catch {
    return null;
  }
}

export async function findCanonicalCheckout(
  tx: Tx,
  shop: string,
  snapshot: Pick<NormalizedCheckoutSnapshot, "id" | "checkoutToken" | "abandonedCheckoutUrl">,
) {
  const token = snapshot.checkoutToken || extractCanonicalCheckoutToken(snapshot.abandonedCheckoutUrl) || null;
  const numericId = extractNumericCheckoutId(snapshot.id);
  const candidateIds = [
    snapshot.id,
    ...(numericId
      ? [`gid://shopify/Checkout/${numericId}`, `gid://shopify/AbandonedCheckout/${numericId}`]
      : []),
    ...(token ? [`gid://shopify/Checkout/${token}`, `gid://shopify/AbandonedCheckout/${token}`] : []),
  ];
  const uniqueIds = [...new Set(candidateIds)];
  return tx.shopifyAbandonedCheckoutMirror.findFirst({
    where: {
      shop,
      OR: [
        { id: { in: uniqueIds } },
        ...(token ? [{ checkoutToken: token }] : []),
        ...(snapshot.abandonedCheckoutUrl ? [{ abandonedCheckoutUrl: snapshot.abandonedCheckoutUrl }] : []),
      ],
    },
  });
}

const SOURCE_RANK: Record<string, number> = {
  UNKNOWN: 0,
  SHOPIFY_WEBHOOK: 1,
  SHOPIFY_GRAPHQL: 2,
  SHOPIFY_NATIVE: 3,
  RAZORPAY: 4,
};

function mergeCheckoutSource(incoming?: CheckoutSource | string | null, existing?: string | null): string {
  const inc = incoming && incoming in SOURCE_RANK ? incoming : "UNKNOWN";
  const cur = existing && existing in SOURCE_RANK ? existing : "UNKNOWN";
  if (inc === "UNKNOWN") return cur;
  if (cur === "UNKNOWN") return inc;
  return SOURCE_RANK[inc] >= SOURCE_RANK[cur] ? inc : cur;
}

function resolveDropOffStage(
  completedAt: Date | null,
  hasIdentity: boolean,
  incoming?: CheckoutDropOffStage | string | null,
  existing?: string | null,
  hasShippingPhone?: boolean,
): string {
  if (completedAt) return "COMPLETED";
  if (!hasIdentity) return "ANONYMOUS";
  if (incoming && incoming !== "UNKNOWN" && incoming !== "ANONYMOUS") return incoming;
  if (existing && existing !== "UNKNOWN" && existing !== "ANONYMOUS" && existing !== "COMPLETED") return existing;
  if (hasShippingPhone) return "SHIPPING";
  return "CONTACT_INFO";
}

export async function cancelAbandonedCheckoutJobsForOrder(
  tx: Tx,
  shop: string,
  input: {
    orderId?: string | null;
    customerId?: string | null;
    phone?: string | null;
    email?: string | null;
    orderTotal?: number | null;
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
          deletedAt: null,
          completedAt: null,
          OR: [
            ...(input.customerId ? [{ customerId: input.customerId }] : []),
            ...(phone ? [{ customerPhone: phone }] : []),
            ...(email ? [{ customerEmail: email }] : []),
          ],
        },
        select: { id: true, source: true, totalPrice: true },
        take: 50,
      })
    : [];
  const checkoutIds = matchingCheckouts.map((c) => c.id);
  let resolvedOrderTotal = typeof input.orderTotal === "number" && Number.isFinite(input.orderTotal) ? input.orderTotal : null;
  if (resolvedOrderTotal === null && input.orderId) {
    const orderMirror = await tx.shopifyOrderMirror.findUnique({
      where: { shop_id: { shop, id: input.orderId } },
      select: { totalPrice: true },
    });
    if (orderMirror && Number.isFinite(orderMirror.totalPrice)) {
      resolvedOrderTotal = orderMirror.totalPrice;
    }
  }
  if (checkoutIds.length) {
    // Attribute order revenue once to the primary matching checkout (avoid multiplying revenue across duplicate mirrors).
    const primaryCheckoutId = checkoutIds[0];
    await tx.shopifyAbandonedCheckoutMirror.updateMany({
      where: { shop, id: { in: checkoutIds }, completedAt: null },
      data: {
        completedAt: now,
        dropOffStage: "COMPLETED",
        recoveryOrderId: input.orderId ?? null,
        recoveryAttributedAt: now,
        lastEventAt: now,
      },
    });
    if (resolvedOrderTotal !== null) {
      await tx.shopifyAbandonedCheckoutMirror.updateMany({
        where: { shop, id: primaryCheckoutId, recoveredRevenue: null },
        data: { recoveredRevenue: resolvedOrderTotal },
      });
    }
    await tx.shopifyCheckoutHistoryEvent.createMany({
      data: matchingCheckouts.map((c) => ({
        shop,
        checkoutId: c.id,
        eventType: "RECOVERED",
        source: c.source,
        stage: "COMPLETED",
        payloadSummary: JSON.stringify({
          orderId: input.orderId ?? null,
          recoveredRevenue: c.id === primaryCheckoutId ? resolvedOrderTotal : null,
        }),
        occurredAt: now,
      })),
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
  if (res.count > 0 && checkoutIds.length) {
    await tx.shopifyCheckoutHistoryEvent.createMany({
      data: checkoutIds.map((checkoutId) => ({
        shop,
        checkoutId,
        eventType: "REMINDER_CANCELLED",
        source: "SHOPIFY_ORDER",
        stage: "COMPLETED",
        payloadSummary: JSON.stringify({ reason: "Customer completed purchase", orderId: input.orderId ?? null, count: res.count }),
        occurredAt: now,
      })),
    });
  }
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
  if (existing?.deletedAt) {
    // Respect GDPR / merchant deletion: never resurrect a deleted checkout mirror from webhook retries or polls.
    return { saved: existing, planned: 0 };
  }
  const existingUpdatedAt = existing ? (existing.updatedAtShopify ?? existing.abandonedAt) : null;
  const isStaleSnapshot = Boolean(
    existingUpdatedAt && incomingUpdatedAt.getTime() < existingUpdatedAt.getTime(),
  );

  const effectiveToken = snapshot.checkoutToken || extractCanonicalCheckoutToken(snapshot.abandonedCheckoutUrl) || existing?.checkoutToken || null;
  const effectiveCompletedAt = snapshot.completedAt ?? existing?.completedAt ?? null;
  const effectiveUrl = isStaleSnapshot
    ? (existing?.abandonedCheckoutUrl ?? snapshot.abandonedCheckoutUrl)
    : (snapshot.abandonedCheckoutUrl ?? existing?.abandonedCheckoutUrl ?? null);
  const effectiveAbandonedAt = isStaleSnapshot ? existing!.abandonedAt : incomingUpdatedAt;

  const effectivePhone = isStaleSnapshot
    ? (existing?.customerPhone ?? snapshot.customerPhone ?? null)
    : (snapshot.customerPhone ?? existing?.customerPhone ?? null);
  const effectiveEmail = isStaleSnapshot
    ? (existing?.customerEmail ?? snapshot.customerEmail ?? null)
    : (snapshot.customerEmail ?? existing?.customerEmail ?? null);
  const effectiveShippingPhone = snapshot.shippingPhone ?? existing?.shippingPhone ?? null;
  const effectiveBillingPhone = snapshot.billingPhone ?? existing?.billingPhone ?? null;
  const hasIdentity = Boolean(effectivePhone || effectiveEmail);
  const mergedSource = mergeCheckoutSource(snapshot.source, existing?.source);
  const mergedStage = resolveDropOffStage(
    effectiveCompletedAt,
    hasIdentity,
    isStaleSnapshot ? existing?.dropOffStage : snapshot.dropOffStage,
    existing?.dropOffStage,
    Boolean(effectiveShippingPhone),
  );
  const isIdentifiable = hasIdentity;
  const anonymousSession = !hasIdentity;

  const updateFields = isStaleSnapshot
    ? {
        // Older webhook/snapshot cannot overwrite newer checkout amounts, items, or timestamps.
        checkoutToken: existing?.checkoutToken ?? effectiveToken,
        customerId: existing?.customerId ?? snapshot.customerId,
        abandonedCheckoutUrl: effectiveUrl,
        completedAt: effectiveCompletedAt,
        source: mergedSource,
        dropOffStage: effectiveCompletedAt ? "COMPLETED" : existing?.dropOffStage ?? mergedStage,
        isIdentifiable,
        anonymousSession,
        syncedAt: observedAt,
      }
    : {
        checkoutToken: effectiveToken,
        customerId: snapshot.customerId ?? existing?.customerId ?? null,
        customerEmail: effectiveEmail,
        customerPhone: effectivePhone,
        customerName: snapshot.customerName ?? existing?.customerName ?? null,
        shippingPhone: effectiveShippingPhone,
        billingPhone: effectiveBillingPhone,
        abandonedCheckoutUrl: effectiveUrl,
        totalPrice: snapshot.totalPrice,
        currencyCode: snapshot.currencyCode,
        lineItemsJson: snapshot.lineItemsJson,
        completedAt: effectiveCompletedAt,
        updatedAtShopify: snapshot.updatedAtShopify ?? existing?.updatedAtShopify ?? null,
        abandonedAt: effectiveAbandonedAt,
        source: mergedSource,
        dropOffStage: mergedStage,
        isIdentifiable,
        anonymousSession,
        lastEventAt: incomingUpdatedAt,
        syncedAt: observedAt,
      };

  const saved = existing
    ? await tx.shopifyAbandonedCheckoutMirror.update({
        where: { id: canonicalId },
        data: updateFields,
      })
    : await tx.shopifyAbandonedCheckoutMirror.create({
        data: {
          id: canonicalId,
          shop,
          checkoutToken: effectiveToken,
          customerId: snapshot.customerId,
          customerEmail: snapshot.customerEmail,
          customerPhone: snapshot.customerPhone,
          customerName: snapshot.customerName,
          shippingPhone: snapshot.shippingPhone ?? null,
          billingPhone: snapshot.billingPhone ?? null,
          abandonedCheckoutUrl: effectiveUrl,
          totalPrice: snapshot.totalPrice,
          currencyCode: snapshot.currencyCode,
          lineItemsJson: snapshot.lineItemsJson,
          completedAt: effectiveCompletedAt,
          createdAtShopify: snapshot.createdAtShopify,
          updatedAtShopify: snapshot.updatedAtShopify,
          abandonedAt: effectiveAbandonedAt,
          syncedAt: observedAt,
          source: mergedSource,
          dropOffStage: mergedStage,
          isIdentifiable,
          anonymousSession,
          lastEventAt: incomingUpdatedAt,
        },
      });

  const summaryPayload = JSON.stringify({
    totalPrice: saved.totalPrice,
    currencyCode: saved.currencyCode,
    hasPhone: Boolean(saved.customerPhone),
    hasEmail: Boolean(saved.customerEmail),
    identifiable: saved.isIdentifiable,
  });

  if (!existing) {
    await tx.shopifyCheckoutHistoryEvent.create({
      data: {
        shop,
        checkoutId: canonicalId,
        eventType: mergedSource === "SHOPIFY_GRAPHQL" || mergedSource === "SHOPIFY_NATIVE" ? "CREATED" : "WEBHOOK_CAPTURE",
        source: mergedSource,
        stage: mergedStage,
        payloadSummary: summaryPayload,
        occurredAt: snapshot.createdAtShopify ?? effectiveAbandonedAt,
      },
    });
  } else if (!isStaleSnapshot) {
    const newlyCompleted = !existing.completedAt && Boolean(effectiveCompletedAt);
    const meaningfulChange =
      newlyCompleted ||
      existing.dropOffStage !== mergedStage ||
      existing.customerPhone !== saved.customerPhone ||
      existing.customerEmail !== saved.customerEmail ||
      existing.totalPrice !== saved.totalPrice ||
      existing.lineItemsJson !== saved.lineItemsJson;
    if (meaningfulChange) {
      await tx.shopifyCheckoutHistoryEvent.create({
        data: {
          shop,
          checkoutId: canonicalId,
          eventType: newlyCompleted ? "RECOVERED" : existing.dropOffStage !== mergedStage ? "STAGE_ADVANCED" : "UPDATED",
          source: mergedSource,
          stage: mergedStage,
          payloadSummary: summaryPayload,
          occurredAt: incomingUpdatedAt,
        },
      });
    }
  }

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
    if (planned > 0) {
      await tx.shopifyCheckoutHistoryEvent.create({
        data: {
          shop,
          checkoutId: canonicalId,
          eventType: "REMINDER_PLANNED",
          source: "AUTOMATION_ENGINE",
          stage: saved.dropOffStage,
          payloadSummary: JSON.stringify({ workflowId: workflow.id, workflowName: workflow.name, steps: valid.steps.length, mode }),
          occurredAt: observedAt,
        },
      });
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
        const snapshot = buildSnapshotFromAbandonedNode(node);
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

async function enrichSnapshotFromMirrors(tx: Tx, shop: string, snapshot: NormalizedCheckoutSnapshot): Promise<NormalizedCheckoutSnapshot> {
  if (snapshot.customerPhone && snapshot.customerEmail && snapshot.customerName && snapshot.customerId) {
    return snapshot;
  }
  let matchedCustomer: { id: string; email: string | null; phone: string | null; firstName: string | null; lastName: string | null } | null = null;
  if (snapshot.customerId) {
    matchedCustomer = await tx.shopifyCustomerMirror.findUnique({
      where: { shop_id: { shop, id: snapshot.customerId } },
      select: { id: true, email: true, phone: true, firstName: true, lastName: true },
    });
  } else if (snapshot.customerEmail) {
    const byEmail = await tx.shopifyCustomerMirror.findMany({
      where: { shop, email: snapshot.customerEmail },
      select: { id: true, email: true, phone: true, firstName: true, lastName: true },
      take: 2,
    });
    if (byEmail.length === 1) matchedCustomer = byEmail[0];
  } else if (snapshot.customerPhone) {
    const byPhone = await tx.shopifyCustomerMirror.findMany({
      where: { shop, phone: snapshot.customerPhone },
      select: { id: true, email: true, phone: true, firstName: true, lastName: true },
      take: 2,
    });
    if (byPhone.length === 1) matchedCustomer = byPhone[0];
  }
  if (!matchedCustomer) return snapshot;
  const mirroredPhone = matchedCustomer.phone ? normalizeE164Phone(matchedCustomer.phone) : null;
  const mirroredEmail = matchedCustomer.email?.trim().toLowerCase() || null;
  const mirroredName = [matchedCustomer.firstName, matchedCustomer.lastName].filter(Boolean).join(" ").trim() || null;
  return {
    ...snapshot,
    customerId: snapshot.customerId ?? matchedCustomer.id,
    customerPhone: snapshot.customerPhone ?? mirroredPhone,
    customerEmail: snapshot.customerEmail ?? mirroredEmail,
    customerName: snapshot.customerName ?? mirroredName,
  };
}

/**
 * Bounded, checkpointed historical Shopify abandonedCheckouts backfill.
 * Never schedules automation messages (mode is fixed to null) so historical sync is safe while sending is OFF.
 */
export async function reconcileHistoricalAbandonedCheckoutsBatch(
  db: PrismaClient,
  shop: string,
  admin: Admin,
  options?: { maxPages?: number; reset?: boolean; now?: Date },
) {
  const now = options?.now ?? new Date();
  await db.shopifyAbandonedCheckoutSyncState.upsert({
    where: { shop },
    create: { shop },
    update: {},
  });

  if (options?.reset) {
    await db.shopifyAbandonedCheckoutSyncState.update({
      where: { shop },
      data: {
        backfillCursor: null,
        backfillCompletedAt: null,
        backfillSyncedCount: 0,
        dedupeCursorId: null,
        dedupeCompletedAt: null,
        dedupeMergedCount: 0,
        dedupeEnrichedCount: 0,
        consecutiveErrors: 0,
        nextAttemptAt: null,
        lastError: null,
      },
    });
  }

  const preState = await db.shopifyAbandonedCheckoutSyncState.findUniqueOrThrow({ where: { shop } });
  if (preState.backfillCompletedAt && !options?.reset) {
    return { synced: 0, hasMore: false, alreadyCompleted: true, restrictedRecoveryUrl: false, skippedBackoff: false, busy: false, error: null };
  }
  if (!options?.reset && preState.nextAttemptAt && preState.nextAttemptAt > now) {
    return { synced: 0, hasMore: Boolean(!preState.backfillCompletedAt), alreadyCompleted: false, restrictedRecoveryUrl: false, skippedBackoff: true, busy: false, error: null };
  }

  const leaseToken = randomUUID();
  const lease = await db.shopifyAbandonedCheckoutSyncState.updateMany({
    where: { shop, OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] },
    data: { leaseToken, leaseExpiresAt: new Date(now.getTime() + 120_000), lastRunAt: now },
  });
  if (lease.count !== 1) {
    return { synced: 0, hasMore: Boolean(!preState.backfillCompletedAt), alreadyCompleted: false, restrictedRecoveryUrl: false, skippedBackoff: false, busy: true, error: null };
  }

  const maxPages = Math.max(1, Math.min(3, Math.floor(options?.maxPages ?? 1) || 1));
  let after = preState.backfillCursor ?? null;
  let totalSynced = 0;
  let hasMore = false;
  let restrictedRecoveryUrl = false;

  try {
    for (let page = 0; page < maxPages; page++) {
      let response = await admin.graphql(abandonedCheckoutsWithUrlQuery, {
        variables: { after, query: null },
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
          variables: { after, query: null },
          signal: AbortSignal.timeout(20_000),
        });
        body = (await response.json()) as typeof body;
      }
      if (body.errors?.length || !body.data?.abandonedCheckouts) {
        const msg = body.errors?.some((e) => e.extensions?.code === "ACCESS_DENIED")
          ? "Shopify denied access to abandonedCheckouts during historical backfill."
          : "Shopify historical abandonedCheckouts backfill failed.";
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
        return { synced: totalSynced, hasMore: false, alreadyCompleted: false, restrictedRecoveryUrl, skippedBackoff: false, busy: false, error: msg };
      }

      const connection = body.data.abandonedCheckouts;
      const nodes = connection.nodes ?? [];
      const pageInfo = connection.pageInfo;
      for (const node of nodes) {
        const rawSnapshot = buildSnapshotFromAbandonedNode(node);
        await db.$transaction(
          async (tx) => {
            const enriched = await enrichSnapshotFromMirrors(tx, shop, rawSnapshot);
            // Backfill strictly sets mode = null so no reminder messages are ever scheduled.
            await upsertAbandonedCheckoutAndPlan(tx, shop, enriched, null, now);
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        totalSynced++;
      }

      hasMore = Boolean(pageInfo?.hasNextPage);
      const nextCursor = hasMore ? pageInfo?.endCursor ?? null : null;
      if (hasMore && (!nextCursor || nextCursor === after)) {
        throw new Error("Shopify abandonedCheckouts historical backfill returned a missing or repeated cursor.");
      }
      after = nextCursor;
      if (!hasMore) break;
    }

    await db.shopifyAbandonedCheckoutSyncState.updateMany({
      where: { shop, leaseToken },
      data: {
        backfillCursor: hasMore ? after : null,
        backfillCompletedAt: hasMore ? null : now,
        backfillSyncedCount: { increment: totalSynced },
        consecutiveErrors: 0,
        nextAttemptAt: null,
        lastError: null,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
    return { synced: totalSynced, hasMore, alreadyCompleted: false, restrictedRecoveryUrl, skippedBackoff: false, busy: false, error: null };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Historical checkout backfill failed.";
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
    return { synced: totalSynced, hasMore: false, alreadyCompleted: false, restrictedRecoveryUrl, skippedBackoff: false, busy: false, error: msg };
  }
}

/**
 * Bounded keyset-paginated mirror deduplication and genuine customer/order enrichment pass.
 * Keeps each invocation small enough for Cloudflare Workers Free CPU budget and never schedules messages.
 */
export async function deduplicateAndEnrichCheckoutMirrorsBatch(
  db: PrismaClient,
  shop: string,
  options?: { batchSize?: number; reset?: boolean; now?: Date },
) {
  const now = options?.now ?? new Date();
  await db.shopifyAbandonedCheckoutSyncState.upsert({
    where: { shop },
    create: { shop },
    update: {},
  });

  if (options?.reset) {
    await db.shopifyAbandonedCheckoutSyncState.update({
      where: { shop },
      data: { dedupeCursorId: null, dedupeCompletedAt: null, dedupeMergedCount: 0, dedupeEnrichedCount: 0 },
    });
  }

  const preState = await db.shopifyAbandonedCheckoutSyncState.findUniqueOrThrow({ where: { shop } });
  if (preState.dedupeCompletedAt && !options?.reset) {
    return { scanned: 0, merged: 0, enriched: 0, hasMore: false, alreadyCompleted: true, busy: false };
  }

  const leaseToken = randomUUID();
  const lease = await db.shopifyAbandonedCheckoutSyncState.updateMany({
    where: { shop, OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] },
    data: { leaseToken, leaseExpiresAt: new Date(now.getTime() + 120_000), lastRunAt: now },
  });
  if (lease.count !== 1) {
    return { scanned: 0, merged: 0, enriched: 0, hasMore: Boolean(!preState.dedupeCompletedAt), alreadyCompleted: false, busy: true };
  }

  const batchSize = Math.max(1, Math.min(25, Math.floor(options?.batchSize ?? 25) || 25));
  let merged = 0;
  let enriched = 0;

  try {
    const batch = await db.shopifyAbandonedCheckoutMirror.findMany({
      where: {
        shop,
        deletedAt: null,
        ...(preState.dedupeCursorId ? { id: { gt: preState.dedupeCursorId } } : {}),
      },
      orderBy: [{ id: "asc" }],
      take: batchSize,
    });

    if (batch.length) {
      const custIds = [...new Set(batch.map((r) => r.customerId).filter((v): v is string => Boolean(v)))];
      const emails = [...new Set(batch.map((r) => r.customerEmail?.trim().toLowerCase()).filter((v): v is string => Boolean(v)))];
      const phones = [...new Set(batch.map((r) => r.customerPhone).filter((v): v is string => Boolean(v)))];
      const tokens = [...new Set(batch.map((r) => r.checkoutToken || extractCanonicalCheckoutToken(r.abandonedCheckoutUrl)).filter((v): v is string => Boolean(v)))];

      const [customers, siblingDuplicates, recentOrders] = await Promise.all([
        custIds.length || emails.length || phones.length
          ? db.shopifyCustomerMirror.findMany({
              where: {
                shop,
                OR: [
                  ...(custIds.length ? [{ id: { in: custIds } }] : []),
                  ...(emails.length ? [{ email: { in: emails } }] : []),
                  ...(phones.length ? [{ phone: { in: phones } }] : []),
                ],
              },
              select: { id: true, email: true, phone: true, firstName: true, lastName: true },
            })
          : [],
        tokens.length
          ? db.shopifyAbandonedCheckoutMirror.findMany({
              where: { shop, deletedAt: null, checkoutToken: { in: tokens } },
              orderBy: [{ updatedAtShopify: "desc" }, { syncedAt: "desc" }, { id: "asc" }],
            })
          : [],
        custIds.length || emails.length || phones.length
          ? db.shopifyOrderMirror.findMany({
              where: {
                shop,
                OR: [
                  ...(custIds.length ? [{ customerId: { in: custIds } }] : []),
                  ...(emails.length ? [{ customerEmail: { in: emails } }] : []),
                  ...(phones.length ? [{ customerPhone: { in: phones } }] : []),
                ],
              },
              select: { id: true, customerId: true, customerEmail: true, customerPhone: true, customerName: true, totalPrice: true, createdAtShopify: true },
              orderBy: [{ createdAtShopify: "desc" }],
              take: 100,
            })
          : [],
      ]);

      const custById = new Map(customers.map((c) => [c.id, c]));
      const custByEmailCount = new Map<string, typeof customers>();
      for (const c of customers) {
        const em = c.email?.trim().toLowerCase();
        if (!em) continue;
        const list = custByEmailCount.get(em) ?? [];
        list.push(c);
        custByEmailCount.set(em, list);
      }
      const deletedDuplicateIds = new Set<string>();

      for (const row of batch) {
        if (deletedDuplicateIds.has(row.id)) continue;
        const rowToken = row.checkoutToken || extractCanonicalCheckoutToken(row.abandonedCheckoutUrl);
        const tokenSiblings = rowToken
          ? siblingDuplicates.filter(
              (s) => !deletedDuplicateIds.has(s.id) && (s.checkoutToken === rowToken || extractCanonicalCheckoutToken(s.abandonedCheckoutUrl) === rowToken),
            )
          : [row];

        const keeper = tokenSiblings[0] ?? row;
        const duplicates = tokenSiblings.filter((s) => s.id !== keeper.id);

        await db.$transaction(async (tx) => {
          const allInGroup = [keeper, ...duplicates];
          const pickNonEmpty = <T,>(getter: (x: typeof row) => T | null | undefined) => {
            for (const item of allInGroup) {
              const v = getter(item);
              if (v !== null && v !== undefined && v !== "") return v;
            }
            return null;
          };

          let nextCustomerId = pickNonEmpty((x) => x.customerId);
          let nextEmail = pickNonEmpty((x) => x.customerEmail?.trim().toLowerCase() || null);
          let nextPhone =
            pickNonEmpty((x) => x.customerPhone) ??
            pickNonEmpty((x) => x.shippingPhone) ??
            pickNonEmpty((x) => x.billingPhone);
          let nextName = pickNonEmpty((x) => x.customerName);
          const nextShippingPhone = pickNonEmpty((x) => x.shippingPhone);
          const nextBillingPhone = pickNonEmpty((x) => x.billingPhone);
          const nextUrl = pickNonEmpty((x) => x.abandonedCheckoutUrl);
          let nextCompletedAt = pickNonEmpty((x) => x.completedAt);
          let nextOrderId = pickNonEmpty((x) => x.recoveryOrderId);
          let nextRevenue = pickNonEmpty((x) => x.recoveredRevenue);

          // Genuine enrichment from linked ShopifyCustomerMirror (by ID or unambiguous unique email)
          const matchedCust =
            (nextCustomerId ? custById.get(nextCustomerId) ?? null : null) ??
            (nextEmail && (custByEmailCount.get(nextEmail)?.length ?? 0) === 1 ? custByEmailCount.get(nextEmail)![0] : null);
          if (matchedCust) {
            nextCustomerId = nextCustomerId ?? matchedCust.id;
            nextEmail = nextEmail ?? (matchedCust.email?.trim().toLowerCase() || null);
            nextPhone = nextPhone ?? (matchedCust.phone ? normalizeE164Phone(matchedCust.phone) : null);
            const fullName = [matchedCust.firstName, matchedCust.lastName].filter(Boolean).join(" ").trim() || null;
            nextName = nextName ?? fullName;
          }

          // Genuine enrichment & order recovery attribution from ShopifyOrderMirror
          const matchedOrder = recentOrders.find(
            (o) =>
              o.createdAtShopify &&
              o.createdAtShopify >= keeper.abandonedAt &&
              ((nextCustomerId && o.customerId === nextCustomerId) ||
                (nextPhone && o.customerPhone === nextPhone) ||
                (nextEmail && o.customerEmail?.toLowerCase() === nextEmail)),
          );
          if (matchedOrder) {
            nextCompletedAt = nextCompletedAt ?? matchedOrder.createdAtShopify ?? now;
            nextOrderId = nextOrderId ?? matchedOrder.id;
            nextRevenue = nextRevenue ?? matchedOrder.totalPrice;
            nextPhone = nextPhone ?? (matchedOrder.customerPhone ? normalizeE164Phone(matchedOrder.customerPhone) : null);
            nextEmail = nextEmail ?? (matchedOrder.customerEmail?.trim().toLowerCase() || null);
            nextName = nextName ?? matchedOrder.customerName ?? null;
          }

          const hasIdentity = Boolean(nextPhone || nextEmail);
          const mergedStage = resolveDropOffStage(nextCompletedAt, hasIdentity, keeper.dropOffStage, keeper.dropOffStage, Boolean(nextShippingPhone));
          const mergedSource = allInGroup.reduce((acc, item) => mergeCheckoutSource(item.source, acc), keeper.source);

          const changed =
            duplicates.length > 0 ||
            nextCustomerId !== keeper.customerId ||
            nextEmail !== keeper.customerEmail ||
            nextPhone !== keeper.customerPhone ||
            nextName !== keeper.customerName ||
            nextShippingPhone !== keeper.shippingPhone ||
            nextBillingPhone !== keeper.billingPhone ||
            nextUrl !== keeper.abandonedCheckoutUrl ||
            (nextCompletedAt?.getTime() ?? null) !== (keeper.completedAt?.getTime() ?? null) ||
            hasIdentity !== keeper.isIdentifiable ||
            mergedStage !== keeper.dropOffStage ||
            mergedSource !== keeper.source;

          if (duplicates.length) {
            const dupIds = duplicates.map((d) => d.id);
            await tx.shopifyCheckoutHistoryEvent.updateMany({
              where: { shop, checkoutId: { in: dupIds } },
              data: { checkoutId: keeper.id },
            });
            // Keep existing jobs pointing cleanly to canonical checkout ID when no conflicting unique key exists.
            await tx.automationTestJob.updateMany({
              where: { shop, checkoutId: { in: dupIds } },
              data: { checkoutId: keeper.id, subjectId: keeper.id },
            });
            await tx.shopifyAbandonedCheckoutMirror.deleteMany({
              where: { shop, id: { in: dupIds } },
            });
            for (const dupId of dupIds) deletedDuplicateIds.add(dupId);
            merged += dupIds.length;
          }

          if (changed) {
            await tx.shopifyAbandonedCheckoutMirror.update({
              where: { id: keeper.id },
              data: {
                checkoutToken: rowToken,
                customerId: nextCustomerId,
                customerEmail: nextEmail,
                customerPhone: nextPhone,
                customerName: nextName,
                shippingPhone: nextShippingPhone,
                billingPhone: nextBillingPhone,
                abandonedCheckoutUrl: nextUrl,
                completedAt: nextCompletedAt,
                recoveryOrderId: nextOrderId,
                recoveredRevenue: nextRevenue,
                recoveryAttributedAt: nextOrderId && !keeper.recoveryAttributedAt ? now : keeper.recoveryAttributedAt,
                isIdentifiable: hasIdentity,
                anonymousSession: !hasIdentity,
                dropOffStage: mergedStage,
                source: mergedSource,
                syncedAt: now,
              },
            });
            if (
              nextPhone !== keeper.customerPhone ||
              nextEmail !== keeper.customerEmail ||
              nextName !== keeper.customerName ||
              nextCustomerId !== keeper.customerId
            ) {
              enriched++;
            }
          }
        });
      }
    }

    const hasMore = batch.length === batchSize;
    const nextCursor = hasMore ? batch[batch.length - 1].id : null;
    await db.shopifyAbandonedCheckoutSyncState.updateMany({
      where: { shop, leaseToken },
      data: {
        dedupeCursorId: nextCursor,
        dedupeCompletedAt: hasMore ? null : now,
        dedupeMergedCount: { increment: merged },
        dedupeEnrichedCount: { increment: enriched },
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });

    return { scanned: batch.length, merged, enriched, hasMore, alreadyCompleted: false, busy: false };
  } catch (err) {
    await db.shopifyAbandonedCheckoutSyncState.updateMany({
      where: { shop, leaseToken },
      data: { leaseToken: null, leaseExpiresAt: null, lastError: err instanceof Error ? err.message.slice(0, 1000) : "Dedupe batch failed" },
    });
    throw err;
  }
}
