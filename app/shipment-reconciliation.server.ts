import type { PrismaClient } from "@prisma/client";
import type { unauthenticated } from "./shopify.server";
import { normalizeOrderPhoneCandidate } from "./automation-context";
import {
  captureAndPlanLiveEvent,
  captureAndPlanTestEvent,
  devAutomationTestAllowed,
  liveAutomationAllowed,
  type LifecycleEventHints,
} from "./automation-test-engine.server";
import { computeTrackingSignature } from "./shopify-lifecycle.server";
import { getWhatsAppDeliverySettings } from "./whatsapp.server";

type Admin = Awaited<ReturnType<typeof unauthenticated.admin>>["admin"];

const PAGE_SIZE = 15;
const RECONCILE_INTERVAL_MS = 15 * 60_000;
const ACTIVE_ORDER_LOOKBACK_MS = 14 * 86400_000;
const RECEIPT_LOOKBACK_MS = 30 * 86400_000;
const LEASE_MS = 120_000;

const SHIPMENT_TRIGGERS = [
  "SHIPMENT_CREATED",
  "TRACKING_ASSIGNED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERY_ATTEMPT_FAILED",
  "DELIVERED",
  "PRODUCT_REVIEW_REQUEST",
];

const ORDER_SHIPMENT_FIELDS = `
  id
  name
  cancelledAt
  updatedAt
  displayFulfillmentStatus
  phone
  shippingAddress {
    phone
    country
  }
  customer {
    id
    firstName
    lastName
    numberOfOrders
    defaultEmailAddress {
      emailAddress
    }
    defaultPhoneNumber {
      phoneNumber
    }
  }
  fulfillments {
    id
    status
    displayStatus
    createdAt
    updatedAt
    inTransitAt
    deliveredAt
    trackingInfo {
      company
      number
      url
    }
    events(first: 10) {
      nodes {
        id
        status
        happenedAt
      }
    }
  }
`;

const SHIPMENT_RECONCILIATION_QUERY = `#graphql
query ConnectShipmentReconciliation($first: Int!, $after: String, $query: String!) {
  orders(first: $first, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      ${ORDER_SHIPMENT_FIELDS}
    }
  }
}`;

const SHIPMENT_NODES_REFRESH_QUERY = `#graphql
query ConnectShipmentNodesRefresh($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Order {
      ${ORDER_SHIPMENT_FIELDS}
    }
  }
}`;

type GraphqlFulfillmentEvent = {
  id?: string | null;
  status?: string | null;
  happenedAt?: string | null;
};

type GraphqlFulfillment = {
  id: string;
  status?: string | null;
  displayStatus?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  inTransitAt?: string | null;
  deliveredAt?: string | null;
  trackingInfo?: Array<{
    company?: string | null;
    number?: string | null;
    url?: string | null;
  }> | null;
  events?: { nodes?: GraphqlFulfillmentEvent[] | null } | null;
};

type GraphqlOrder = {
  id: string;
  name?: string | null;
  cancelledAt?: string | null;
  updatedAt?: string | null;
  displayFulfillmentStatus?: string | null;
  phone?: string | null;
  shippingAddress?: { phone?: string | null; country?: string | null } | null;
  customer?: {
    id?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    numberOfOrders?: number | string | null;
    defaultEmailAddress?: { emailAddress?: string | null } | null;
    defaultPhoneNumber?: { phoneNumber?: string | null } | null;
  } | null;
  fulfillments?: GraphqlFulfillment[] | null;
};

function parseIsoDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function numericIdSuffix(gid: string): string {
  const parts = gid.split("/");
  return parts[parts.length - 1] || gid.replace(/[^A-Za-z0-9_-]/g, "");
}

function latestEventDate(events: GraphqlFulfillmentEvent[], statuses: string[]): Date | null {
  const wanted = new Set(statuses);
  let latest: Date | null = null;
  for (const event of events) {
    const status = event.status?.toUpperCase() ?? "";
    if (!wanted.has(status)) continue;
    const happened = parseIsoDate(event.happenedAt);
    if (happened && (!latest || happened > latest)) {
      latest = happened;
    }
  }
  return latest;
}

export type ReconciledShipmentEvent = {
  deliveryId: string;
  eventId: string | null;
  topic: string;
  orderId: string;
  fulfillmentId: string;
  checkoutId: null;
  trigger: string;
  reportedStatus: string | null;
  shipmentStatus: string | null;
  hasTracking: boolean;
  trackingSignature: string | null;
  triggeredAt: Date;
};

export function extractReconciledEventsForOrder(order: GraphqlOrder): ReconciledShipmentEvent[] {
  if (!order.id || order.cancelledAt) return [];
  const fulfillments = Array.isArray(order.fulfillments) ? order.fulfillments : [];
  const results: ReconciledShipmentEvent[] = [];

  for (const f of fulfillments) {
    if (!f.id) continue;
    const status = f.status?.toUpperCase() ?? "";
    const displayStatus = f.displayStatus?.toUpperCase() ?? "";
    if (status !== "SUCCESS") continue;
    if (["CANCELED", "CANCELLED", "LABEL_VOIDED", "ERROR", "FAILURE"].includes(displayStatus)) continue;

    const events = Array.isArray(f.events?.nodes) ? f.events.nodes : [];
    const trackingInfo = Array.isArray(f.trackingInfo) ? f.trackingInfo : [];
    const trackingSignature = computeTrackingSignature(trackingInfo);
    const hasTracking = Boolean(trackingSignature);
    const fid = numericIdSuffix(f.id);

    const deliveredEventAt = latestEventDate(events, ["DELIVERED"]);
    const deliveredAt = parseIsoDate(f.deliveredAt) ?? deliveredEventAt;
    const isDelivered = displayStatus === "DELIVERED" || Boolean(deliveredAt);
    const isFailed = ["ATTEMPTED_DELIVERY", "FAILURE", "NOT_DELIVERED"].includes(displayStatus);

    if (isDelivered) {
      const triggeredAt = deliveredAt ?? parseIsoDate(f.updatedAt);
      if (triggeredAt) {
        results.push({
          deliveryId: `reconcile_${fid}_delivered`,
          eventId: `reconcile_${fid}_delivered`,
          topic: "FULFILLMENT_EVENTS_CREATE",
          orderId: order.id,
          fulfillmentId: f.id,
          checkoutId: null,
          trigger: "DELIVERED",
          reportedStatus: "DELIVERED",
          shipmentStatus: "DELIVERED",
          hasTracking,
          trackingSignature,
          triggeredAt,
        });
      }
      continue;
    }

    if (hasTracking && !isFailed && trackingSignature) {
      const trackingAt = parseIsoDate(f.updatedAt) ?? parseIsoDate(f.createdAt);
      if (trackingAt) {
        results.push({
          deliveryId: `reconcile_${fid}_tracking_${trackingSignature}`,
          eventId: `reconcile_${fid}_tracking_${trackingSignature}`,
          topic: "FULFILLMENTS_UPDATE",
          orderId: order.id,
          fulfillmentId: f.id,
          checkoutId: null,
          trigger: "TRACKING_ASSIGNED",
          reportedStatus: "SUCCESS",
          shipmentStatus: displayStatus || null,
          hasTracking: true,
          trackingSignature,
          triggeredAt: trackingAt,
        });
      }
    }

    if (isFailed) {
      const failedAt = latestEventDate(events, ["ATTEMPTED_DELIVERY", "FAILURE", "NOT_DELIVERED"]) ?? parseIsoDate(f.updatedAt);
      if (failedAt) {
        results.push({
          deliveryId: `reconcile_${fid}_failed_${displayStatus.toLowerCase()}`,
          eventId: `reconcile_${fid}_failed_${displayStatus.toLowerCase()}`,
          topic: "FULFILLMENT_EVENTS_CREATE",
          orderId: order.id,
          fulfillmentId: f.id,
          checkoutId: null,
          trigger: "DELIVERY_ATTEMPT_FAILED",
          reportedStatus: displayStatus,
          shipmentStatus: displayStatus,
          hasTracking,
          trackingSignature,
          triggeredAt: failedAt,
        });
      }
      continue;
    }

    if (displayStatus === "OUT_FOR_DELIVERY") {
      const ofdAt = latestEventDate(events, ["OUT_FOR_DELIVERY"]) ?? parseIsoDate(f.updatedAt);
      if (ofdAt) {
        results.push({
          deliveryId: `reconcile_${fid}_out_for_delivery`,
          eventId: `reconcile_${fid}_out_for_delivery`,
          topic: "FULFILLMENT_EVENTS_CREATE",
          orderId: order.id,
          fulfillmentId: f.id,
          checkoutId: null,
          trigger: "OUT_FOR_DELIVERY",
          reportedStatus: "OUT_FOR_DELIVERY",
          shipmentStatus: "OUT_FOR_DELIVERY",
          hasTracking,
          trackingSignature,
          triggeredAt: ofdAt,
        });
      }
      continue;
    }

    const inTransitAt = parseIsoDate(f.inTransitAt) ?? latestEventDate(events, ["IN_TRANSIT"]);
    if (displayStatus === "IN_TRANSIT" || inTransitAt) {
      const transitAt = inTransitAt ?? parseIsoDate(f.updatedAt);
      if (transitAt) {
        results.push({
          deliveryId: `reconcile_${fid}_in_transit`,
          eventId: `reconcile_${fid}_in_transit`,
          topic: "FULFILLMENT_EVENTS_CREATE",
          orderId: order.id,
          fulfillmentId: f.id,
          checkoutId: null,
          trigger: "IN_TRANSIT",
          reportedStatus: "IN_TRANSIT",
          shipmentStatus: "IN_TRANSIT",
          hasTracking,
          trackingSignature,
          triggeredAt: transitAt,
        });
      }
      continue;
    }

    const pickedUpAt = latestEventDate(events, ["CARRIER_PICKED_UP", "PICKED_UP"]);
    if (displayStatus === "CARRIER_PICKED_UP" || displayStatus === "PICKED_UP" || pickedUpAt) {
      const at = pickedUpAt ?? parseIsoDate(f.updatedAt);
      if (at) {
        const pickedStatus = displayStatus === "PICKED_UP" ? "PICKED_UP" : "CARRIER_PICKED_UP";
        results.push({
          deliveryId: `reconcile_${fid}_picked_up`,
          eventId: `reconcile_${fid}_picked_up`,
          topic: "FULFILLMENT_EVENTS_CREATE",
          orderId: order.id,
          fulfillmentId: f.id,
          checkoutId: null,
          trigger: "SHIPMENT_CREATED",
          reportedStatus: pickedStatus,
          shipmentStatus: pickedStatus,
          hasTracking,
          trackingSignature,
          triggeredAt: at,
        });
      }
    }
  }

  return results;
}

function buildOrderHints(order: GraphqlOrder): LifecycleEventHints {
  const c = order.customer;
  const email = c?.defaultEmailAddress?.emailAddress?.trim().toLowerCase() || null;
  const rawPhone = order.shippingAddress?.phone ?? order.phone ?? c?.defaultPhoneNumber?.phoneNumber ?? "";
  const phone = normalizeOrderPhoneCandidate(rawPhone, order.shippingAddress?.country ?? null, c?.defaultPhoneNumber?.phoneNumber ?? "INR");
  const name = [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() || null;
  const numOrders = c?.numberOfOrders !== undefined && c?.numberOfOrders !== null ? Number(c.numberOfOrders) : null;
  return {
    customerId: c?.id ?? null,
    customerPhone: phone,
    customerEmail: email,
    customerName: name,
    hasEmail: Boolean(email),
    customerNumberOfOrders: Number.isFinite(numOrders) ? numOrders : null,
  };
}

export async function shouldReconcileShipments(db: PrismaClient, shop: string): Promise<"LIVE" | "TEST" | null> {
  if (liveAutomationAllowed(shop)) {
    const settings = await getWhatsAppDeliverySettings(db, shop);
    if (settings.automation) {
      const activeLive = await db.automationWorkflowDraft.findFirst({
        where: {
          shop,
          trigger: { in: SHIPMENT_TRIGGERS },
          liveEnabledAt: { not: null },
          livePausedAt: null,
        },
        select: { id: true },
      });
      if (activeLive) return "LIVE";
    }
  }
  if (devAutomationTestAllowed(shop)) {
    const activeTest = await db.automationWorkflowDraft.findFirst({
      where: {
        shop,
        trigger: { in: SHIPMENT_TRIGGERS },
        testEnabledAt: { not: null },
        testPausedAt: null,
      },
      select: { id: true },
    });
    if (activeTest) return "TEST";
  }
  return null;
}

export async function reconcileActiveShipmentsBatch(
  db: PrismaClient,
  shop: string,
  admin: Admin,
  options?: { since?: Date; mode?: "TEST" | "LIVE" | null; force?: boolean; maxPages?: number; now?: Date },
) {
  const now = options?.now ?? new Date();
  await db.shopifyShipmentSyncState.upsert({
    where: { shop },
    create: { shop },
    update: {},
  });

  const preState = await db.shopifyShipmentSyncState.findUniqueOrThrow({ where: { shop } });
  if (!options?.force && preState.nextAttemptAt && preState.nextAttemptAt > now) {
    return { scanned: 0, events: 0, hasMore: Boolean(preState.cursor), skippedBackoff: true };
  }

  const leaseToken = crypto.randomUUID();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  const leaseClaim = await db.shopifyShipmentSyncState.updateMany({
    where: {
      shop,
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
    },
    data: { leaseToken, leaseExpiresAt: leaseUntil, lastRunAt: now },
  });
  if (leaseClaim.count !== 1) {
    return { scanned: 0, events: 0, hasMore: Boolean(preState.cursor), busy: true };
  }

  const mode = options?.mode !== undefined ? options.mode : await shouldReconcileShipments(db, shop);
  const maxPages = Math.max(1, Math.min(options?.maxPages ?? 3, 10));
  const resuming = Boolean(preState.cursor && preState.windowSince);
  const windowSince = resuming && preState.windowSince
    ? preState.windowSince
    : options?.since ?? new Date(now.getTime() - ACTIVE_ORDER_LOOKBACK_MS);
  let cursor = resuming ? preState.cursor : null;
  let hasMore = false;
  let scanned = 0;
  let eventsPlanned = 0;
  const scannedOrderIds = new Set<string>();

  const processOrders = async (ordersList: GraphqlOrder[]) => {
    for (const order of ordersList) {
      if (!order?.id) continue;
      scannedOrderIds.add(order.id);
      scanned++;
      const events = extractReconciledEventsForOrder(order);
      if (!events.length) continue;
      const hints = buildOrderHints(order);
      for (const event of events) {
        if (mode === "LIVE") {
          await captureAndPlanLiveEvent(db, shop, event, hints);
        } else if (mode === "TEST") {
          await captureAndPlanTestEvent(db, shop, event, hints);
        }
        eventsPlanned++;
      }
    }
  };

  try {
    // Filter by created_at + shipped/partial status instead of order.updatedAt so manual delivery
    // marks are still discovered even if Shopify did not bump the parent order updatedAt field.
    const safeSince = new Date(Math.min(windowSince.getTime(), now.getTime())).toISOString();
    const query = `(fulfillment_status:shipped OR fulfillment_status:partial) created_at:>='${safeSince}'`;
    for (let page = 0; page < maxPages; page++) {
      const response = await admin.graphql(SHIPMENT_RECONCILIATION_QUERY, {
        variables: { first: PAGE_SIZE, after: cursor, query },
      });
      const payload = (await response.json()) as {
        errors?: Array<{ message?: string }>;
        data?: {
          orders?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: GraphqlOrder[];
          };
        };
      };
      if (payload.errors?.length) {
        throw new Error(payload.errors.map((e) => e.message).filter(Boolean).join("; ") || "Shopify GraphQL error");
      }

      const connection = payload.data?.orders;
      await processOrders(connection?.nodes ?? []);

      const pageHasNext = Boolean(connection?.pageInfo?.hasNextPage && connection?.pageInfo?.endCursor);
      cursor = pageHasNext ? (connection?.pageInfo?.endCursor ?? null) : null;
      hasMore = pageHasNext;

      await db.shopifyShipmentSyncState.updateMany({
        where: { shop, leaseToken },
        data: {
          cursor,
          windowSince: hasMore ? windowSince : null,
          consecutiveErrors: 0,
          nextAttemptAt: null,
          lastError: null,
          ...(hasMore ? {} : { lastCompletedAt: now }),
        },
      });
      if (!hasMore) break;
    }

    // Directly refresh unconfirmed fulfilled orders tracked locally that were not in the page sweep,
    // guaranteeing detection even when parent order search timestamps or cursors lag behind.
    {
      const receiptSince = new Date(now.getTime() - RECEIPT_LOOKBACK_MS);
      const [openFulfillments, terminalOrders] = await Promise.all([
        db.shopifyLifecycleReceipt.findMany({
          where: { shop, orderId: { not: null }, fulfillmentId: { not: null }, receivedAt: { gte: receiptSince } },
          orderBy: { receivedAt: "desc" },
          distinct: ["orderId"],
          take: 40,
          select: { orderId: true },
        }),
        db.shopifyLifecycleReceipt.findMany({
          where: { shop, orderId: { not: null }, trigger: { in: ["DELIVERED", "ORDER_CANCELLED"] }, receivedAt: { gte: receiptSince } },
          distinct: ["orderId"],
          select: { orderId: true },
        }),
      ]);
      const terminalSet = new Set(terminalOrders.map((r) => r.orderId).filter((v): v is string => Boolean(v)));
      const directIds = openFulfillments
        .map((r) => r.orderId)
        .filter((id): id is string => Boolean(id))
        .filter((id) => !terminalSet.has(id) && !scannedOrderIds.has(id))
        .slice(0, PAGE_SIZE);
      if (directIds.length > 0) {
        const directRes = await admin.graphql(SHIPMENT_NODES_REFRESH_QUERY, {
          variables: { ids: directIds },
        });
        const directPayload = (await directRes.json()) as {
          errors?: Array<{ message?: string }>;
          data?: { nodes?: Array<GraphqlOrder | null> };
        };
        if (!directPayload.errors?.length && Array.isArray(directPayload.data?.nodes)) {
          await processOrders(directPayload.data.nodes.filter((n): n is GraphqlOrder => Boolean(n && n.id)));
        }
      }
    }

    await db.shopifyShipmentSyncState.updateMany({
      where: { shop, leaseToken },
      data: { leaseToken: null, leaseExpiresAt: null },
    });
    return { scanned, events: eventsPlanned, hasMore };
  } catch (error) {
    const nextErrors = preState.consecutiveErrors + 1;
    const backoffMinutes = Math.min(60, 2 ** Math.min(nextErrors, 6));
    const nextAttemptAt = new Date(now.getTime() + backoffMinutes * 60_000);
    const message = error instanceof Error ? error.message : "Shipment reconciliation failed";
    await db.shopifyShipmentSyncState.updateMany({
      where: { shop, leaseToken },
      data: {
        leaseToken: null,
        leaseExpiresAt: null,
        consecutiveErrors: nextErrors,
        nextAttemptAt,
        lastError: message.slice(0, 1000),
      },
    });
    return { scanned, events: eventsPlanned, hasMore, error: message };
  }
}

export function isShipmentReconciliationDue(
  state: { cursor?: string | null; windowSince?: Date | null; lastCompletedAt?: Date | null; nextAttemptAt?: Date | null } | null,
  now = new Date(),
): boolean {
  if (state?.nextAttemptAt && state.nextAttemptAt > now) return false;
  const resuming = Boolean(state?.cursor && state?.windowSince);
  const elapsed = !state?.lastCompletedAt || now.getTime() - state.lastCompletedAt.getTime() >= RECONCILE_INTERVAL_MS;
  return resuming || elapsed;
}
