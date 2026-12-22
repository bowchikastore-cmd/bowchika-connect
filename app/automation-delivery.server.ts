import type { PrismaClient } from "@prisma/client";
import { compose, customerValue } from "./composer";
import {
  evaluateOrderAutomationEligibility,
  extractOrderPermissionSignal,
  latestConfirmedDelivery,
  normalizeOrderPhoneCandidate,
  resolveOrderPhoneInfo,
  resolveProductLink,
  usesTransactionalEligibility,
  verifiedAbandonedCheckoutContext,
  type CommerceOrder,
  type CommerceProductLink,
} from "./automation-context";
import {
  readTransactionalPermissionState,
  syncOrderPermissionFromSignals,
} from "./automation-permission.server";
import { parseConditions } from "./automation-draft";
import { liveAutomationAllowed, validateLiveWorkflow } from "./automation-test-engine.server";
import { readAutomationControl, automationJobPermitted } from "./automation-control.server";
import { planRetentionJobsForShop } from "./retention-automation.server";
import { computeTrackingSignature } from "./shopify-lifecycle.server";
import { unauthenticated } from "./shopify.server";
import { buildWhatsAppTemplatePayload, normalizeE164Phone } from "./whatsapp-shared";
import {
  getWhatsAppDeliverySettings,
  getWhatsAppConfig,
  isRetryableWhatsAppRejection,
  sendAndPersistWhatsAppMessage,
  uncertainSend,
} from "./whatsapp.server";

const orderQuery = `#graphql
query ConnectAutomationOrder($id:ID!){
  order(id:$id){
    id name email createdAt processedAt cancelledAt displayFinancialStatus displayFulfillmentStatus phone
    tags
    customAttributes{key value}
    currentTotalPriceSet{shopMoney{amount currencyCode}}
    shippingAddress{firstName lastName name address1 address2 city province zip country phone}
    customer{id firstName lastName numberOfOrders amountSpent{amount currencyCode} defaultEmailAddress{emailAddress} metafield(namespace:"bowchika",key:"transactional_whatsapp"){value updatedAt} defaultPhoneNumber{phoneNumber whatsAppMarketingConsent{state updatedAt}}}
    lineItems(first:20){
      pageInfo{hasNextPage}
      nodes{
        name quantity
        customAttributes{key value}
        product{id handle onlineStoreUrl}
        variant{product{id handle onlineStoreUrl}}
      }
    }
    fulfillments{id status displayStatus deliveredAt inTransitAt updatedAt trackingInfo{company number url} events(first:10){nodes{id status happenedAt message}}}
  }
}`;

const customerQuery = `#graphql
query ConnectAutomationCustomer($id:ID!){
  customer(id:$id){
    id firstName lastName numberOfOrders
    amountSpent{amount currencyCode}
    defaultEmailAddress{emailAddress}
    defaultPhoneNumber{phoneNumber whatsAppMarketingConsent{state updatedAt}}
    orders(first:1,sortKey:PROCESSED_AT,reverse:true){
      nodes{
        id name processedAt createdAt cancelledAt displayFinancialStatus
        currentTotalPriceSet{shopMoney{amount currencyCode}}
        lineItems(first:20){
          pageInfo{hasNextPage}
          nodes{
            name quantity
            product{id handle onlineStoreUrl}
            variant{product{id handle onlineStoreUrl}}
          }
        }
      }
    }
  }
}`;

const recentOrderCheckQuery = `#graphql
query ConnectAutomationRecentOrders($query:String!){
  orders(first:1,query:$query){
    nodes{id createdAt cancelledAt}
  }
}`;

export type CustomerLookupNode = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  numberOfOrders: string | number;
  amountSpent: { amount: string; currencyCode: string };
  defaultEmailAddress: { emailAddress: string } | null;
  defaultPhoneNumber: {
    phoneNumber: string;
    whatsAppMarketingConsent: { state: string; updatedAt: string | null } | null;
  } | null;
  orders?: {
    nodes?: Array<{
      id: string;
      name: string;
      processedAt: string | null;
      createdAt: string | null;
      cancelledAt: string | null;
      displayFinancialStatus: string | null;
      currentTotalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
      lineItems: {
        pageInfo: { hasNextPage: boolean };
        nodes: Array<{
          name: string;
          quantity: number;
          product?: CommerceProductLink | null;
          variant?: { product?: CommerceProductLink | null } | null;
        }>;
      };
    }>;
  };
};

export type AutomationDeliveryDeps = {
  readOrder?: (shop: string, id: string) => Promise<CommerceOrder | null>;
  readCustomer?: (shop: string, id: string) => Promise<CustomerLookupNode | null>;
  hasLiveOrderSince?: (shop: string, customerId: string | null, phone: string | null, since: Date) => Promise<boolean>;
  sendMessage?: typeof sendAndPersistWhatsAppMessage;
};

async function readOrderFromShopify(shop: string, id: string) {
  const { admin } = await unauthenticated.admin(shop);
  const response = await admin.graphql(orderQuery, { variables: { id } });
  const body = (await response.json()) as { data?: { order: CommerceOrder | null }; errors?: unknown[] };
  if (!response.ok || body.errors?.length) throw new Error("Shopify order lookup failed");
  return body.data?.order ?? null;
}

async function readCustomerFromShopify(shop: string, id: string) {
  const { admin } = await unauthenticated.admin(shop);
  const response = await admin.graphql(customerQuery, { variables: { id } });
  const body = (await response.json()) as { data?: { customer: CustomerLookupNode | null }; errors?: unknown[] };
  if (!response.ok || body.errors?.length) throw new Error("Shopify customer lookup failed");
  return body.data?.customer ?? null;
}

async function hasLiveOrderSinceFromShopify(shop: string, customerId: string | null, phone: string | null, since: Date) {
  const terms: string[] = [`created_at:>='${since.toISOString()}'`];
  if (customerId) {
    const numericId = customerId.split("/").pop();
    if (numericId && /^\d+$/.test(numericId)) terms.push(`customer_id:${numericId}`);
  } else if (phone) {
    terms.push(`phone:${phone}`);
  } else {
    return false;
  }
  const { admin } = await unauthenticated.admin(shop);
  const response = await admin.graphql(recentOrderCheckQuery, {
    variables: { query: terms.join(" ") },
  });
  const body = (await response.json()) as {
    data?: { orders?: { nodes?: Array<{ id: string; cancelledAt: string | null }> } };
    errors?: unknown[];
  };
  if (!response.ok || body.errors?.length) throw new Error("Shopify order verification failed");
  return (body.data?.orders?.nodes ?? []).some((o) => !o.cancelledAt);
}

const successStates = ["SENT", "DELIVERED", "READ"];

export async function runScheduledLiveAutomation(
  db: PrismaClient,
  shop: string,
  options?: { now?: Date; evaluateRetention?: boolean },
) {
  const now = options?.now ?? new Date();
  if (!liveAutomationAllowed(shop)) return { processed: 0, dueCount: 0, disabled: true };
  const settings=await getWhatsAppDeliverySettings(db,shop);
  if (!settings.automation) return { processed: 0, dueCount: 0, disabled: true };

  if (options?.evaluateRetention && !settings.automationOwnerOnly) {
    await planRetentionJobsForShop(db, shop, "LIVE", now).catch((err) => {
      console.warn("Retention planning skipped", err instanceof Error ? err.message : "unknown");
    });
  }

  return processDueLiveAutomation(db, shop, now);
}

export async function processDueLiveAutomation(
  db: PrismaClient,
  shop: string,
  now = new Date(),
  deps?: AutomationDeliveryDeps,
) {
  if (!liveAutomationAllowed(shop)) return { processed: 0, dueCount: 0, disabled: true };
  if (!(await getWhatsAppDeliverySettings(db, shop)).automation) return { processed: 0, dueCount: 0, disabled: true };

  const readOrder = deps?.readOrder ?? readOrderFromShopify;
  const readCustomer = deps?.readCustomer ?? readCustomerFromShopify;
  const hasLiveOrderSince = deps?.hasLiveOrderSince ?? hasLiveOrderSinceFromShopify;
  const sendMessage = deps?.sendMessage ?? sendAndPersistWhatsAppMessage;

  // Interrupted claims are never blindly resent. Reconcile the existing
  // message record, or expose an uncertain result for manual review.
  const stalled = await db.automationTestJob.findFirst({
    where: { shop, mode: "LIVE", status: "PROCESSING", startedAt: { lt: new Date(now.getTime() - 15 * 60_000) } },
    select: { id: true, attempts: true },
  });
  if (stalled) {
    const reqId = "automation:" + stalled.id + (stalled.attempts > 1 ? ":attempt-" + stalled.attempts : "");
    const prior = await db.whatsAppMessage.findUnique({
      where: { shop_clientRequestId: { shop, clientRequestId: reqId } },
      select: { id: true, status: true },
    });
    await db.automationTestJob.updateMany({
      where: { shop, id: stalled.id, status: "PROCESSING" },
      data: {
        status: prior && successStates.includes(prior.status) ? "SENT" : prior?.status === "FAILED" ? "FAILED" : "NEEDS_REVIEW",
        messageId: prior?.id,
        reason: "Recovered interrupted execution; never automatically resend",
        finishedAt: now,
      },
    });
  }

  const pausedWorkflows = await db.automationWorkflowDraft.findMany({
    where: { shop, livePausedAt: { not: null } },
    select: { id: true },
  });
  const pausedIds = pausedWorkflows.map((w) => w.id);

  const job = await db.automationTestJob.findFirst({
    where: {
      shop,
      mode: "LIVE",
      status: "QUEUED",
      dueAt: { lte: now },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      ...(pausedIds.length ? { workflowId: { notIn: pausedIds } } : {}),
    },
    orderBy: [{ dueAt: "asc" }, { stepIndex: "asc" }, { id: "asc" }],
  });
  if (!job) return { processed: 0, dueCount: 0 };

  let claimed = false;
  const finish = async (
    status: string,
    reason: string,
    extra?: { messageId?: string; recipientPhone?: string; recipientName?: string | null; nextAttemptAt?: Date | null; dueAt?:Date; dueCount?: number },
  ) => {
    await db.automationTestJob.updateMany({
      where: { shop, id: job.id, mode: "LIVE", status: claimed ? "PROCESSING" : "QUEUED" },
      data: {
        status,
        reason,
        finishedAt: status === "QUEUED" ? null : new Date(),
        nextAttemptAt: extra?.nextAttemptAt ?? null,
        ...(extra?.dueAt ? {dueAt:extra.dueAt} : {}),
        ...(extra?.messageId ? { messageId: extra.messageId } : {}),
        ...(extra?.recipientPhone ? { recipientPhone: extra.recipientPhone } : {}),
        ...(extra?.recipientName !== undefined ? { recipientName: extra.recipientName } : {}),
      },
    });
    return { processed: 1, dueCount: extra?.dueCount ?? 1 };
  };

  if (now.getTime() - job.dueAt.getTime() > 48 * 3600_000) return finish("SKIPPED", "Stale event; not sent");
  const draft = await db.automationWorkflowDraft.findFirst({
    where: { shop, id: job.workflowId, revision: job.workflowRevision, liveEnabledAt: { not: null }, livePausedAt: null },
  });
  if (!draft) return finish("CANCELLED", "Workflow changed, paused, or disabled");
  const templates = await db.approvedWhatsAppTemplate.findMany({
    where: { shop },
    select: { id: true, name: true, language: true, category: true, components: true },
  });
  let valid;
  try {
    valid = validateLiveWorkflow(
      draft.name,
      draft.trigger,
      JSON.parse(draft.stepsJson),
      templates,
      parseConditions(draft.conditionsJson),
    );
  } catch {
    return finish("SKIPPED", "Template or workflow no longer eligible");
  }
  const step = valid.steps[job.stepIndex];
  const template = templates.find((t) => t.id === job.templateId);
  if (!step || step.templateId !== job.templateId || !template) return finish("SKIPPED", "Template mapping changed");
  const audience=await readAutomationControl(db,shop);
  if (!audience.enabled) return {processed:0,dueCount:0,disabled:true};
  if ((audience.changedAt && job.createdAt < audience.changedAt) || (audience.ownerOnly && template.category!=="UTILITY")) return finish("SKIPPED","Outside selected automation audience");

  // Later steps defer while a prior step is still queued/processing/retrying,
  // and skip only after a prior step reaches a non-sent terminal state.
  if (job.stepIndex > 0) {
    const prior = await db.automationTestJob.findFirst({
      where: { shop, mode: "LIVE", workflowId: job.workflowId, eventKey: job.eventKey, stepIndex: job.stepIndex - 1 },
      select: { status: true, nextAttemptAt: true, messageId: true },
    });
    if (!prior) return finish("SKIPPED", "Previous step record missing");
    if (prior.status === "QUEUED" || prior.status === "PROCESSING") {
      const deferUntil = new Date(Math.max(now.getTime() + 60_000, prior.nextAttemptAt?.getTime() ?? 0));
      return finish("QUEUED", "Waiting for previous step to complete", { nextAttemptAt: deferUntil, dueCount: 0 });
    }
    if (prior.status !== "SENT") return finish("SKIPPED", "Previous step was not accepted");
    if (prior.messageId) {
      const priorMessage = await db.whatsAppMessage.findUnique({
        where: { id: prior.messageId },
        select: { status: true },
      });
      if (priorMessage?.status === "FAILED") {
        return finish("SKIPPED", "Previous step failed delivery");
      }
    }
  }

  let phone = "";
  let recipientName: string | null = job.recipientName ?? null;
  let customerObj: Record<string, unknown> = {};
  let values: Record<string, string> = {};
  let currencyCode = "INR";

  if (job.trigger === "ABANDONED_CHECKOUT") {
    const checkout = job.checkoutId
      ? await db.shopifyAbandonedCheckoutMirror.findUnique({ where: { shop_id: { shop, id: job.checkoutId } } })
      : null;
    if (!checkout || checkout.completedAt) return finish("CANCELLED", "Checkout already completed or unavailable");

    // Check mirrored orders + live Shopify orders created since abandonment.
    const mirrorOrder = await db.shopifyOrderMirror.findFirst({
      where: {
        shop,
        createdAtShopify: { gte: checkout.abandonedAt },
        OR: [
          ...(checkout.customerId ? [{ customerId: checkout.customerId }] : []),
          ...(checkout.customerPhone ? [{ customerPhone: checkout.customerPhone }] : []),
          ...(checkout.customerEmail ? [{ customerEmail: checkout.customerEmail }] : []),
        ],
      },
      select: { id: true },
    });
    if (mirrorOrder) return finish("CANCELLED", "Customer completed purchase");

    // Fail closed: require live Shopify Customer verification for consent and phone.
    // Never fall back to stale mirror consent or unverified checkout phone.
    if (!checkout.customerId) {
      return finish("SKIPPED", "Abandoned checkout lacks a verified Shopify customer record");
    }
    const liveCustomer = await readCustomer(shop, checkout.customerId);
    const livePhone = normalizeE164Phone(liveCustomer?.defaultPhoneNumber?.phoneNumber ?? "");
    const liveConsent = liveCustomer?.defaultPhoneNumber?.whatsAppMarketingConsent?.state ?? "NEVER_SUBSCRIBED";
    if (!liveCustomer) {
      return finish("SKIPPED", "Current Shopify customer record not found", { recipientName });
    }
    if (!livePhone) {
      return finish("SKIPPED", liveCustomer.defaultPhoneNumber?.phoneNumber ? "Invalid customer phone number" : "Missing customer phone number", { recipientName });
    }
    if (liveConsent === "UNSUBSCRIBED") {
      return finish("SKIPPED", "Customer unsubscribed from Shopify WhatsApp marketing", { recipientPhone: livePhone, recipientName });
    }
    if (liveConsent !== "SUBSCRIBED") {
      return finish("SKIPPED", `Missing verified Shopify WhatsApp marketing subscription (current: ${liveConsent})`, {
        recipientPhone: livePhone,
        recipientName,
      });
    }

    if (await hasLiveOrderSince(shop, checkout.customerId, livePhone, checkout.abandonedAt)) {
      return finish("CANCELLED", "Customer completed purchase in Shopify");
    }

    const checkoutContext = verifiedAbandonedCheckoutContext({
      completedAt: checkout.completedAt,
      abandonedCheckoutUrl: checkout.abandonedCheckoutUrl,
      checkoutToken: checkout.checkoutToken,
      checkoutPhone: checkout.customerPhone,
      totalPrice: checkout.totalPrice,
      currencyCode: checkout.currencyCode,
      lineItemsJson: checkout.lineItemsJson,
      consentState: liveConsent,
      customer: {
        firstName: liveCustomer.firstName,
        lastName: liveCustomer.lastName,
        email: liveCustomer.defaultEmailAddress?.emailAddress ?? checkout.customerEmail ?? null,
        phone: livePhone,
        numberOfOrders: liveCustomer.numberOfOrders,
        amountSpent: liveCustomer.amountSpent.amount,
        currencyCode: liveCustomer.amountSpent.currencyCode,
      },
    });
    if (!checkoutContext) {
      return finish("SKIPPED", "Checkout phone mismatch or ineligible checkout", {
        recipientPhone: livePhone,
        recipientName,
      });
    }
    phone = checkoutContext.phone;
    customerObj = checkoutContext.customer;
    values = checkoutContext.values;
    currencyCode = checkoutContext.values["checkout.currency"] || "INR";
    recipientName = [checkoutContext.customer.firstName, checkoutContext.customer.lastName].filter(Boolean).join(" ") || recipientName;
  } else if (["REPEAT_PURCHASE", "WIN_BACK", "VIP_APPRECIATION"].includes(job.trigger)) {
    if (!job.customerId) return finish("SKIPPED", "Missing customer reference for retention message");
    const liveCustomer = await readCustomer(shop, job.customerId);
    const livePhone = normalizeOrderPhoneCandidate(liveCustomer?.defaultPhoneNumber?.phoneNumber, "India", "INR");
    const liveConsent = liveCustomer?.defaultPhoneNumber?.whatsAppMarketingConsent?.state ?? "NONE";
    if (!liveCustomer) return finish("SKIPPED", "Current Shopify customer record not found");
    if (!livePhone) return finish("SKIPPED", liveCustomer.defaultPhoneNumber?.phoneNumber ? "Invalid customer phone number" : "Missing customer phone number");
    if (liveConsent === "UNSUBSCRIBED") {
      return finish("SKIPPED", "Customer unsubscribed from Shopify WhatsApp marketing", { recipientPhone: livePhone, recipientName });
    }
    if (liveConsent !== "SUBSCRIBED") {
      return finish("SKIPPED", `Missing verified Shopify WhatsApp marketing subscription (current: ${liveConsent})`, {
        recipientPhone: livePhone,
        recipientName,
      });
    }
    const latest = liveCustomer.orders?.nodes?.[0] ?? null;
    if (latest && !latest.cancelledAt && job.orderId && latest.id !== job.orderId && (job.trigger === "REPEAT_PURCHASE" || job.trigger === "WIN_BACK")) {
      return finish("CANCELLED", "Customer placed a newer order");
    }
    phone = livePhone;
    recipientName = [liveCustomer.firstName, liveCustomer.lastName].filter(Boolean).join(" ") || recipientName;
    const latestTotal = latest?.currentTotalPriceSet?.shopMoney;
    const productLink = resolveProductLink(latest?.lineItems.nodes);
    customerObj = {
      firstName: liveCustomer.firstName,
      lastName: liveCustomer.lastName,
      email: liveCustomer.defaultEmailAddress?.emailAddress ?? null,
      phone: livePhone,
      numberOfOrders: liveCustomer.numberOfOrders,
      amountSpent: liveCustomer.amountSpent.amount,
      currencyCode: liveCustomer.amountSpent.currencyCode,
      latestOrder: latest
        ? {
            orderName: latest.name.replace(/^#/, ""),
            processedAt: latest.processedAt ?? latest.createdAt,
            totalPrice: latestTotal?.amount ?? "0",
            currencyCode: latestTotal?.currencyCode ?? "INR",
            lineItemsJson: JSON.stringify(latest.lineItems.nodes ?? []),
          }
        : undefined,
    };
    values = latest
      ? {
          "order.number": latest.name.replace(/^#/, ""),
          "order.products": latest.lineItems.pageInfo.hasNextPage ? "" : latest.lineItems.nodes.map((i) => i.name + " × " + i.quantity).join(", "),
          "order.total": Number.isFinite(Number(latestTotal?.amount)) ? Number(latestTotal?.amount).toFixed(2) : "",
          "order.currency": latestTotal?.currencyCode ?? "INR",
          "order.shippingAddress": "",
          "product.url": productLink.url,
          "product.handle": productLink.handle,
        }
      : {};
    currencyCode = latestTotal?.currencyCode ?? liveCustomer.amountSpent.currencyCode ?? "INR";
  } else {
    if ((job.trigger === "TRACKING_ASSIGNED" || job.trigger === "SHIPMENT_CREATED") && job.fulfillmentId) {
      const newerTrackingJob = await db.automationTestJob.findFirst({
        where: {
          shop,
          mode: "LIVE",
          workflowId: job.workflowId,
          fulfillmentId: job.fulfillmentId,
          stepIndex: job.stepIndex,
          trigger: { in: ["TRACKING_ASSIGNED", "SHIPMENT_CREATED"] },
          status: { in: ["QUEUED", "PROCESSING", "SENT"] },
          createdAt: { gt: job.createdAt },
          id: { not: job.id },
        },
        select: { id: true },
      });
      if (newerTrackingJob) {
        return finish("SKIPPED", "Superseded by newer tracking event");
      }
    }
    const dupSent = await db.automationTestJob.findFirst({
      where: {
        shop,
        mode: "LIVE",
        workflowId: job.workflowId,
        eventKey: job.eventKey,
        stepIndex: job.stepIndex,
        status: { in: ["SENT", "DELIVERED", "READ"] },
        id: { not: job.id },
      },
      select: { id: true },
    });
    if (dupSent) {
      return finish("SKIPPED", "Duplicate event: notification already sent");
    }

    const order = await readOrder(shop, job.orderId);
    if (!order) {
      return finish("SKIPPED", "Order not found in Shopify");
    }
    if(job.trigger==="PRODUCT_REVIEW_REQUEST" && !order.cancelledAt){
      const delivered=latestConfirmedDelivery(order);
      const eligibleAt=delivered?new Date(delivered.getTime()+step.delaySeconds*1000):null;
      if(!eligibleAt || eligibleAt>now){
        // Wait for the last parcel; never request an order-level review before confirmed delivery.
        if(now.getTime()-job.createdAt.getTime()>30*86400_000)return finish("SKIPPED","Full delivery could not be verified within 30 days");
        const next=eligibleAt && eligibleAt>now?eligibleAt:new Date(now.getTime()+24*3600_000);
        return finish("QUEUED","Waiting for full delivery and review delay",{dueAt:next,nextAttemptAt:next,dueCount:0});
      }
    }
    const expectedSigMatch = /^TRACKING_ASSIGNED:.+:([0-9a-f]{16})$/.exec(job.eventKey);
    if (expectedSigMatch && job.fulfillmentId) {
      const targetFulfillment = order.fulfillments?.find((f) => f.id === job.fulfillmentId);
      const liveSig = targetFulfillment ? computeTrackingSignature(targetFulfillment.trackingInfo) : null;
      if (liveSig && liveSig !== expectedSigMatch[1]) {
        return finish("SKIPPED", "Tracking changed before send; superseded by newer tracking");
      }
    }

    const phoneResolution = resolveOrderPhoneInfo(order, job.trigger, { destinationPhone: job.recipientPhone });
    const customerIdForPerm = order.customer?.id ?? job.customerId ?? null;
    const permState = phoneResolution.ok
      ? await readTransactionalPermissionState(db, shop, phoneResolution.phone, customerIdForPerm)
      : { transactionalPermission: null, suppression: null };

    if (phoneResolution.ok && usesTransactionalEligibility(job.trigger, template.category)) {
      const rawOrderTime = order.processedAt ?? order.createdAt ?? null;
      const parsedOrderTime = rawOrderTime ? new Date(rawOrderTime) : null;
      const orderTimestamp = parsedOrderTime && Number.isFinite(parsedOrderTime.getTime()) ? parsedOrderTime : null;
      const orderSignal = extractOrderPermissionSignal({
        customAttributes: [
          ...(order.customAttributes ?? []),
          ...order.lineItems.nodes.flatMap((item) => item.customAttributes ?? []),
        ],
        tags: order.tags,
        whatsAppMarketingConsent: order.customer?.defaultPhoneNumber?.whatsAppMarketingConsent,
        metafield: order.customer?.metafield,
        orderCreatedAt: orderTimestamp,
      });
      if (orderSignal.status !== "NONE") {
        await syncOrderPermissionFromSignals(db, {
          shop,
          phoneNumber: phoneResolution.phone,
          customerId: order.customer?.id ?? job.customerId,
          orderId: order.id,
          signal: orderSignal,
          eventAt: orderTimestamp,
        });
      }
    }

    const refreshedPermState = phoneResolution.ok && usesTransactionalEligibility(job.trigger, template.category)
      ? await readTransactionalPermissionState(db, shop, phoneResolution.phone, customerIdForPerm)
      : permState;

    const eligibility = evaluateOrderAutomationEligibility(order, job.trigger, {
      fulfillmentId: job.fulfillmentId,
      destinationPhone: job.recipientPhone,
      requirePaid: valid.conditions.requirePaid,
      templateCategory: template.category,
      transactionalPermission: refreshedPermState.transactionalPermission,
      suppression: refreshedPermState.suppression,
    });
    if (!eligibility.eligible) {
      return finish("SKIPPED", eligibility.reason, {
        recipientPhone: eligibility.phone,
        recipientName,
      });
    }
    const context = eligibility.context;
    phone = context.phone;
    customerObj = context.customer;
    values = context.values;
    currencyCode = context.values["order.currency"] || "INR";
    recipientName = [context.customer.firstName, context.customer.lastName].filter(Boolean).join(" ") || recipientName;
  }

  if (!automationJobPermitted(audience,phone,template.category,job.createdAt)) return finish("SKIPPED","Outside selected automation audience");
  if (await db.whatsAppContactSuppression.findUnique({ where: { shop_phoneNumber: { shop, phoneNumber: phone } } })) {
    return finish("SKIPPED", "Recipient opted out", { recipientPhone: phone, recipientName });
  }

  let composed;
  try {
    composed = compose(template.components, (key) => {
      const source = step.mapping[key];
      if (source === "custom") return step.custom?.[key] ?? "";
      if (source.startsWith("customer.") || source.startsWith("latestOrder.")) {
        const path = source.startsWith("customer.") ? source.slice(9) : source;
        return customerValue(path, customerObj);
      }
      return values[source] ?? "";
    });
  } catch {
    return finish("SKIPPED", "Required live template field unavailable", { recipientPhone: phone, recipientName });
  }

  // India-specific utility templates containing a currency symbol must not use
  // a foreign currency value. The verified initial production store is INR.
  if (currencyCode !== "INR") return finish("SKIPPED", "Unexpected order currency", { recipientPhone: phone, recipientName });

  const config = getWhatsAppConfig();
  const nextAttempts = job.attempts + 1;
  const claim = await db.automationTestJob.updateMany({
    where: { shop, id: job.id, mode: "LIVE", status: "QUEUED", attempts: job.attempts },
    data: {
      status: "PROCESSING",
      startedAt: now,
      attempts: nextAttempts,
      nextAttemptAt: null,
      recipientPhone: phone,
      recipientName,
    },
  });
  if (claim.count !== 1) return { processed: 0, dueCount: 0 };
  claimed = true;

  try {
    if (
      !(await getWhatsAppDeliverySettings(db, shop)).automation ||
      !automationJobPermitted(await readAutomationControl(db,shop),phone,template.category,job.createdAt) ||
      !(await db.automationWorkflowDraft.findFirst({
        where: { shop, id: job.workflowId, revision: job.workflowRevision, liveEnabledAt: { not: null }, livePausedAt: null },
        select: { id: true },
      })) ||
      (await db.whatsAppContactSuppression.findUnique({ where: { shop_phoneNumber: { shop, phoneNumber: phone } } })) ||
      (job.orderId &&
        job.trigger !== "ORDER_CANCELLED" &&
        (await db.shopifyLifecycleReceipt.findFirst({ where: { shop, orderId: job.orderId, trigger: "ORDER_CANCELLED" }, select: { id: true } })))
    ) {
      return finish("CANCELLED", "Eligibility changed before sending");
    }

    const clientRequestId = "automation:" + job.id + (nextAttempts > 1 ? ":attempt-" + nextAttempts : "");
    const sent = await sendMessage(
      db,
      config,
      buildWhatsAppTemplatePayload(phone, template.name, template.language, composed.components),
      { shop, phoneNumber: phone, clientRequestId, type: "TEMPLATE", text: composed.preview },
    );

    if (!sent.whatsappMessageId && isRetryableWhatsAppRejection(sent.error) && nextAttempts < 3) {
      const backoffMs = (2 ** nextAttempts) * 60_000;
      return finish("QUEUED", "Meta rate-limited; retry scheduled", {
        messageId: sent.pendingMessage.messageId,
        nextAttemptAt: new Date(now.getTime() + backoffMs),
      });
    }

    return finish(
      sent.whatsappMessageId ? "SENT" : uncertainSend(sent.error) ? "NEEDS_REVIEW" : "FAILED",
      sent.whatsappMessageId
        ? "Accepted by Meta; delivery is tracked in Message Logs"
        : "Provider rejected or acceptance uncertain",
      { messageId: sent.pendingMessage.messageId },
    );
  } catch {
    return finish("NEEDS_REVIEW", "Send outcome unknown; do not retry automatically");
  }
}
