import {normalizeE164Phone} from "./whatsapp-shared";

export type CommerceFulfillmentEvent = {
  id?: string;
  status?: string | null;
  happenedAt?: string | null;
  message?: string | null;
};

export type CommerceFulfillment = {
  id: string;
  status: string;
  displayStatus: string | null;
  deliveredAt?: string | null;
  inTransitAt?: string | null;
  updatedAt?: string | null;
  destinationPhone?: string | null;
  events?: { nodes?: CommerceFulfillmentEvent[] } | null;
  trackingInfo: Array<{
    company: string | null;
    number: string | null;
    url: string | null;
  }>;
};

export type CommerceProductLink = {
  id?: string;
  handle: string | null;
  onlineStoreUrl: string | null;
};

export type CommerceOrder={
  id:string;name:string;email?:string|null;createdAt?:string|null;processedAt?:string|null;cancelledAt:string|null;displayFinancialStatus:string;displayFulfillmentStatus?:string|null;phone:string|null;
  tags?:string[]|null;
  customAttributes?:Array<{key:string;value?:string|null}>|null;
  currentTotalPriceSet:{shopMoney:{amount:string;currencyCode:string}};
  shippingAddress:{firstName?:string|null;lastName?:string|null;name?:string|null;address1:string|null;address2:string|null;city:string|null;province:string|null;zip:string|null;country:string|null;phone:string|null}|null;
  customer:{id:string;firstName:string|null;lastName:string|null;numberOfOrders:string|number;amountSpent:{amount:string;currencyCode:string};defaultEmailAddress:{emailAddress:string}|null;metafield?:{value?:string|null;updatedAt?:string|null}|null;defaultPhoneNumber:{phoneNumber?:string|null;whatsAppMarketingConsent:{state:string;updatedAt:string|null}|null}|null}|null;
  lineItems:{pageInfo:{hasNextPage:boolean};nodes:{name:string;quantity:number;customAttributes?:Array<{key:string;value?:string|null}>|null;product?:CommerceProductLink|null;variant?:{product?:CommerceProductLink|null}|null}[]};
  fulfillments?: CommerceFulfillment[];
};

const SHIPMENT_STATUS_LABELS: Record<string, string> = {
  CONFIRMED: "Confirmed",
  IN_TRANSIT: "In transit",
  OUT_FOR_DELIVERY: "Out for delivery",
  DELIVERED: "Delivered",
  ATTEMPTED_DELIVERY: "Delivery attempted",
  FAILURE: "Delivery failed",
  NOT_DELIVERED: "Not delivered",
  CARRIER_PICKED_UP: "Picked up by carrier",
  PICKED_UP: "Picked up",
  LABEL_PRINTED: "Label printed",
  LABEL_PURCHASED: "Label purchased",
  READY_FOR_PICKUP: "Ready for pickup",
  DELAYED: "Delayed",
  FULFILLED: "Fulfilled",
  SUBMITTED: "Submitted",
};

const SHIPMENT_TRIGGER_SET = new Set([
  "SHIPMENT_CREATED",
  "TRACKING_ASSIGNED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERY_ATTEMPT_FAILED",
  "DELIVERED",
  "PRODUCT_REVIEW_REQUEST",
]);

function isCancelledFulfillment(f: CommerceFulfillment) {
  const status = f.status?.toUpperCase() ?? "";
  const display = f.displayStatus?.toUpperCase() ?? "";
  return ["CANCELLED","CANCELED","ERROR","FAILURE"].includes(status) || ["CANCELED","CANCELLED","LABEL_VOIDED"].includes(display);
}

function isFulfillmentDelivered(f: CommerceFulfillment): boolean {
  if (f.displayStatus?.toUpperCase() === "DELIVERED") return true;
  if (typeof f.deliveredAt === "string" && f.deliveredAt.trim().length > 0) return true;
  return Boolean(f.events?.nodes?.some((e) => e.status?.toUpperCase() === "DELIVERED"));
}

function selectFulfillment(
  fulfillments: CommerceFulfillment[] | undefined,
  trigger: string,
  fulfillmentId?: string | null,
) {
  if (!fulfillments?.length) return null;
  const active = fulfillments.filter((f) => !isCancelledFulfillment(f));
  if (trigger === "PRODUCT_REVIEW_REQUEST") {
    // Never ask for a review while another active parcel is still undelivered.
    if (!active.length || active.some((f) => !isFulfillmentDelivered(f))) return null;
    if (fulfillmentId) {
      const exact = active.find((f) => f.id === fulfillmentId && isFulfillmentDelivered(f));
      if (exact) return exact;
    }
    return active.find((f) => isFulfillmentDelivered(f)) ?? null;
  }
  // Shipment notifications must correspond to the exact fulfillment that triggered them.
  if (!fulfillmentId) return null;
  return active.find((f) => f.id === fulfillmentId) ?? null;
}

function isFulfillmentStatusCurrent(trigger: string, fulfillment: CommerceFulfillment): boolean {
  const display = fulfillment.displayStatus?.toUpperCase() ?? "";
  if (fulfillment.status?.toUpperCase() !== "SUCCESS") return false;
  const delivered = isFulfillmentDelivered(fulfillment);
  if (trigger === "DELIVERED" || trigger === "PRODUCT_REVIEW_REQUEST") {
    return delivered;
  }
  if (delivered) {
    // Never dispatch obsolete pre-delivery or failed-attempt notifications after delivery.
    return false;
  }
  if (["FAILURE", "NOT_DELIVERED"].includes(display) && trigger !== "DELIVERY_ATTEMPT_FAILED") {
    return false;
  }
  if (trigger === "TRACKING_ASSIGNED") {
    return (
      fulfillment.trackingInfo.some((t) => Boolean(t.number?.trim())) &&
      !["ATTEMPTED_DELIVERY", "FAILURE", "NOT_DELIVERED"].includes(display)
    );
  }
  if (trigger === "OUT_FOR_DELIVERY") return display === "OUT_FOR_DELIVERY";
  if (trigger === "IN_TRANSIT") {
    return (
      display === "IN_TRANSIT" ||
      (Boolean(fulfillment.inTransitAt) && !["OUT_FOR_DELIVERY", "ATTEMPTED_DELIVERY", "FAILURE", "NOT_DELIVERED"].includes(display))
    );
  }
  if (trigger === "DELIVERY_ATTEMPT_FAILED") return ["ATTEMPTED_DELIVERY","FAILURE","NOT_DELIVERED"].includes(display);
  if (trigger === "SHIPMENT_CREATED") {
    return (
      (["CARRIER_PICKED_UP","PICKED_UP","IN_TRANSIT","OUT_FOR_DELIVERY"].includes(display) || Boolean(fulfillment.inTransitAt)) &&
      fulfillment.trackingInfo.some((t) => Boolean(t.number?.trim()))
    );
  }
  return false;
}

export function latestConfirmedDelivery(order: CommerceOrder): Date | null {
  if (order.displayFulfillmentStatus !== "FULFILLED") return null;
  const active=(order.fulfillments??[]).filter(f=>!isCancelledFulfillment(f));
  if(!active.length || active.some(f=>f.status!=="SUCCESS" || !isFulfillmentDelivered(f)))return null;
  const times = active.map((f) => {
    if (f.deliveredAt) return Date.parse(f.deliveredAt);
    const eventTime = f.events?.nodes?.find((e) => e.status?.toUpperCase() === "DELIVERED" && e.happenedAt)?.happenedAt;
    return eventTime ? Date.parse(eventTime) : Number.NaN;
  });
  return times.every(Number.isFinite)?new Date(Math.max(...times)):null;
}

export function resolveProductLink(
  nodes: CommerceOrder["lineItems"]["nodes"] | undefined,
): { url: string; handle: string } {
  if (!nodes?.length) return { url: "", handle: "" };
  for (const node of nodes) {
    const product = node.product ?? node.variant?.product;
    if (!product) continue;
    const handle = product.handle?.trim() ?? "";
    let url = "";
    if (product.onlineStoreUrl) {
      try {
        const parsed = new URL(product.onlineStoreUrl);
        if (parsed.protocol === "https:") url = parsed.toString();
      } catch {
        url = "";
      }
    }
    if (url || handle) return { url, handle };
  }
  return { url: "", handle: "" };
}

export function normalizeOrderPhoneCandidate(
  raw: string | null | undefined,
  countryHint?: string | null,
  currencyOrPrefixHint?: string | null,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/[().\s-]/g, "");
  const indianContext =
    (typeof countryHint === "string" && /^(in|india)$/i.test(countryHint.trim())) ||
    currencyOrPrefixHint === "INR" ||
    Boolean(currencyOrPrefixHint?.startsWith("+91"));
  if (indianContext) {
    const stripped = trimmed.replace(/^\+/, "");
    if (/^0?[6-9]\d{9}$/.test(stripped)) {
      return `+91${stripped.slice(-10)}`;
    }
  }
  return normalizeE164Phone(raw);
}

const TRANSACTIONAL_ORDER_TRIGGER_SET = new Set([
  "ORDER_CREATED",
  "ORDER_PAID",
  "ORDER_CANCELLED",
  "SHIPMENT_CREATED",
  "TRACKING_ASSIGNED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERY_ATTEMPT_FAILED",
  "DELIVERED",
  "MISSING_CUSTOMER_EMAIL",
]);

const ORDER_CONDITIONAL_TRANSACTIONAL_SET = new Set([
  "FIRST_PURCHASE",
  "PRODUCT_REVIEW_REQUEST",
]);

export function usesTransactionalEligibility(trigger: string, templateCategory?: string | null): boolean {
  if (TRANSACTIONAL_ORDER_TRIGGER_SET.has(trigger)) {
    return !templateCategory || templateCategory.toUpperCase() === "UTILITY";
  }
  if (ORDER_CONDITIONAL_TRANSACTIONAL_SET.has(trigger)) {
    return (templateCategory ?? "UTILITY").toUpperCase() === "UTILITY";
  }
  return false;
}

const CONSENT_ATTRIBUTE_KEYS = new Set([
  "whatsapp_opt_in",
  "whatsapp_optin",
  "is_whatsapp_opt_in",
  "opt_in_whatsapp",
  "whatsapp_consent",
  "whatsapp_order_updates",
  "whatsapp_updates",
  "whatsapp_transactional_opt_in",
  "send_whatsapp_updates",
  "order_notifications_whatsapp",
  "whatsapp_notification",
  "whatsapp_notifications",
  "wa_opt_in",
  "wa_consent",
  "wa_order_updates",
  "transactional_whatsapp",
  "transactional_whatsapp_consent",
  "order_whatsapp_consent",
  "order_updates_whatsapp",
  "order_updates_on_whatsapp",
  "notify_on_whatsapp",
  "checkout_whatsapp_opt_in",
  "razorpay_whatsapp_opt_in",
  "razorpay_whatsapp_consent",
  "rzp_whatsapp_opt_in",
  "rzp_whatsapp_consent",
  "whatsapp_transactional_consent",
]);

const CONSENT_TIMESTAMP_ATTRIBUTE_KEYS = new Set([
  "whatsapp_order_updates_at",
  "whatsapp_opt_in_at",
  "razorpay_whatsapp_opt_in_at",
  "whatsapp_consent_at",
  "consent_timestamp",
]);

const CONSENT_TAGS = new Set([
  "whatsapp_opt_in",
  "whatsapp-opt-in",
  "whatsapp_consent",
  "whatsapp-consent",
  "whatsapp_order_updates",
  "whatsapp-order-updates",
  "wa_opt_in",
  "transactional_whatsapp",
]);

const OPT_OUT_TAGS = new Set([
  "whatsapp_opt_out",
  "whatsapp-opt-out",
  "do_not_whatsapp",
  "do-not-whatsapp",
]);

const AFFIRMATIVE_VALUES = new Set(["true", "yes", "1", "on", "checked", "opted_in", "opted-in", "subscribed", "granted", "accept", "accepted"]);
const NEGATIVE_VALUES = new Set(["false", "no", "0", "off", "unchecked", "opted_out", "opted-out", "unsubscribed", "denied", "opt_out"]);

export type OrderPermissionSignal = {
  status: "GRANTED" | "DENIED" | "UNSUBSCRIBED" | "NONE";
  source: string | null;
  evidence: string | null;
  at: Date | null;
};

function parseTimestamp(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

export function extractOrderPermissionSignal(input: {
  customAttributes?: Array<{ key?: string | null; name?: string | null; value?: unknown }> | null;
  tags?: string[] | string | null;
  whatsAppMarketingConsent?: { state?: string | null; updatedAt?: string | null } | null;
  metafield?: { value?: string | null; updatedAt?: string | null } | null;
  orderCreatedAt?: Date | string | null;
}): OrderPermissionSignal {
  const attributes = Array.isArray(input.customAttributes) ? input.customAttributes : [];
  let attrTimestamp: Date | null = null;
  let revokedTimestamp: Date | null = null;
  const orderTimestamp = parseTimestamp(input.orderCreatedAt);
  for (const attr of attributes) {
    const rawKey = typeof attr?.key === "string" ? attr.key : typeof attr?.name === "string" ? attr.name : "";
    const normKey = rawKey.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    if (normKey && CONSENT_TIMESTAMP_ATTRIBUTE_KEYS.has(normKey) && typeof attr?.value === "string") {
      const parsed = parseTimestamp(attr.value);
      if (parsed && (!orderTimestamp || parsed.getTime() <= orderTimestamp.getTime() + 300_000)) {
        if (!attrTimestamp || parsed < attrTimestamp) attrTimestamp = parsed;
      }
    } else if (normKey === "whatsapp_order_updates_revoked_at" && typeof attr?.value === "string") {
      const parsed = parseTimestamp(attr.value);
      if (parsed && (!orderTimestamp || parsed.getTime() <= orderTimestamp.getTime() + 300_000) && (!revokedTimestamp || parsed > revokedTimestamp)) revokedTimestamp = parsed;
    }
  }
  let affirmativeSignal: OrderPermissionSignal | null = null;
  for (const attr of attributes) {
    const rawKey = typeof attr?.key === "string" ? attr.key : typeof attr?.name === "string" ? attr.name : "";
    const normKey = rawKey.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    if (
      normKey === "whatsapp_consent_unverified_fallback" ||
      normKey === "whatsapp_consent_revocation_pending" ||
      normKey === "whatsapp_consent_sync_failed"
    ) {
      return {
        status: "DENIED",
        source: "CHECKOUT_ATTRIBUTE",
        evidence: `attr:${normKey}`,
        at: revokedTimestamp ?? orderTimestamp,
      };
    }
    if (!normKey || !CONSENT_ATTRIBUTE_KEYS.has(normKey)) continue;
    const val = typeof attr?.value === "boolean"
      ? String(attr.value)
      : typeof attr?.value === "number"
        ? String(attr.value)
        : typeof attr?.value === "string"
          ? attr.value.trim().toLowerCase()
          : "";
    if (NEGATIVE_VALUES.has(val)) {
      return { status: "DENIED", source: "CHECKOUT_ATTRIBUTE", evidence: `attr:${normKey}=${val}`, at: revokedTimestamp ?? orderTimestamp };
    }
    if (AFFIRMATIVE_VALUES.has(val)) {
      affirmativeSignal ??= { status: "GRANTED", source: "CHECKOUT_ATTRIBUTE", evidence: `attr:${normKey}=${val}`, at: attrTimestamp };
    }
  }

  if (revokedTimestamp && (!attrTimestamp || revokedTimestamp >= attrTimestamp)) {
    return { status: "DENIED", source: "CHECKOUT_ATTRIBUTE", evidence: "attr:whatsapp_order_updates_revoked_at", at: revokedTimestamp };
  }

  const tagList = Array.isArray(input.tags)
    ? input.tags
    : typeof input.tags === "string"
      ? input.tags.split(",")
      : [];
  for (const rawTag of tagList) {
    const tag = typeof rawTag === "string" ? rawTag.trim().toLowerCase() : "";
    if (!tag) continue;
    if (OPT_OUT_TAGS.has(tag)) {
      return { status: "DENIED", source: "ORDER_CONSENT_TAG", evidence: `tag:${tag}`, at: orderTimestamp };
    }
    if (CONSENT_TAGS.has(tag)) {
      affirmativeSignal ??= { status: "GRANTED", source: "ORDER_CONSENT_TAG", evidence: `tag:${tag}`, at: null };
    }
  }

  const metaVal = typeof input.metafield?.value === "string" ? input.metafield.value.trim().toLowerCase() : "";
  if (NEGATIVE_VALUES.has(metaVal)) {
    return { status: "DENIED", source: "CUSTOMER_METAFIELD", evidence: `metafield:${metaVal}`, at: parseTimestamp(input.metafield?.updatedAt) };
  }
  if (AFFIRMATIVE_VALUES.has(metaVal)) {
    return { status: "GRANTED", source: "CUSTOMER_METAFIELD", evidence: `metafield:${metaVal}`, at: parseTimestamp(input.metafield?.updatedAt) };
  }

  if (affirmativeSignal) return affirmativeSignal;
  const consentState = input.whatsAppMarketingConsent?.state?.toUpperCase() ?? "";
  const consentAt = parseTimestamp(input.whatsAppMarketingConsent?.updatedAt);
  if (consentState === "UNSUBSCRIBED") {
    return { status: "UNSUBSCRIBED", source: "SHOPIFY_WHATSAPP_UNSUBSCRIBED", evidence: "consent:UNSUBSCRIBED", at: consentAt };
  }
  if (consentState === "SUBSCRIBED") {
    return { status: "GRANTED", source: "SHOPIFY_WHATSAPP_SUBSCRIBED", evidence: "consent:SUBSCRIBED", at: consentAt };
  }
  return { status: "NONE", source: null, evidence: null, at: null };
}

export type OrderPhoneResolutionResult =
  | { ok: true; phone: string }
  | { ok: false; code: "MISSING_PHONE" | "INVALID_PHONE" | "PHONE_MISMATCH"; reason: string };

export function resolveOrderPhoneInfo(
  order: Pick<CommerceOrder, "phone" | "shippingAddress" | "customer" | "currentTotalPriceSet">,
  trigger: string,
  options?: { destinationPhone?: string | null; fulfillment?: CommerceFulfillment | null },
): OrderPhoneResolutionResult {
  const c = order.customer, p = c?.defaultPhoneNumber;
  const countryHint = order.shippingAddress?.country ?? null;
  const currencyOrPrefixHint = order.currentTotalPriceSet?.shopMoney?.currencyCode ?? null;
  const rawCustomer = p?.phoneNumber?.trim() ?? "";
  const rawDest = SHIPMENT_TRIGGER_SET.has(trigger)
    ? (options?.destinationPhone ?? options?.fulfillment?.destinationPhone ?? "")?.trim() ?? ""
    : "";
  const rawShipping = order.shippingAddress?.phone?.trim() ?? "";
  const rawOrder = order.phone?.trim() ?? "";

  if (!rawDest && !rawShipping && !rawOrder && !rawCustomer) {
    return { ok: false, code: "MISSING_PHONE", reason: "Missing customer or shipping phone number" };
  }

  const customerPhone = normalizeOrderPhoneCandidate(rawCustomer, countryHint, currencyOrPrefixHint);
  const phonePrefixHint = customerPhone ?? currencyOrPrefixHint;
  const destinationPhone = rawDest ? normalizeOrderPhoneCandidate(rawDest, countryHint, phonePrefixHint) : null;
  const shippingPhone = rawShipping ? normalizeOrderPhoneCandidate(rawShipping, countryHint, phonePrefixHint) : null;
  const orderPhone = rawOrder ? normalizeOrderPhoneCandidate(rawOrder, countryHint, phonePrefixHint) : null;

  if ((rawDest && !destinationPhone) || (rawShipping && !shippingPhone) || (rawOrder && !orderPhone) || (rawCustomer && !customerPhone)) {
    const fallback = destinationPhone ?? shippingPhone ?? orderPhone ?? customerPhone;
    if (!fallback) {
      return { ok: false, code: "INVALID_PHONE", reason: "Invalid customer or shipping phone number" };
    }
  }

  const phone = destinationPhone ?? shippingPhone ?? orderPhone ?? customerPhone;
  if (!phone) {
    return { ok: false, code: "INVALID_PHONE", reason: "Invalid customer or shipping phone number" };
  }

  if (customerPhone && [destinationPhone, shippingPhone, orderPhone].some((candidate) => candidate && candidate !== customerPhone)) {
    return {
      ok: false,
      code: "PHONE_MISMATCH",
      reason: "Conflicting fulfillment destination, shipping, order, or customer phone numbers",
    };
  }
  return { ok: true, phone };
}

export type StoredTransactionalPermission = {
  grantedAt: Date | string;
  revokedAt?: Date | string | null;
  source?: string | null;
  evidence?: string | null;
};

export type OrderEligibilityOptions = {
  fulfillmentId?: string | null;
  destinationPhone?: string | null;
  requirePaid?: boolean;
  templateCategory?: string | null;
  transactionalPermission?: StoredTransactionalPermission | null;
  suppression?: { lastOptOutAt: Date | string } | null;
};

export type VerifiedOrderContextData = {
  phone: string;
  permissionSource: string;
  values: Record<string, string>;
  customer: {
    firstName: string | null;
    lastName: string | null;
    email: string | null | undefined;
    phone: string;
    numberOfOrders: string | number;
    amountSpent: string;
    currencyCode: string;
  };
};

export type OrderEligibilityResult =
  | { eligible: true; context: VerifiedOrderContextData }
  | { eligible: false; code: string; reason: string; phone?: string };

function fulfillmentIneligibilityReason(trigger: string, fulfillment: CommerceFulfillment): string {
  const status = fulfillment.status?.toUpperCase() ?? "";
  const display = fulfillment.displayStatus?.toUpperCase() ?? "";
  if (status !== "SUCCESS") {
    return `Incorrect fulfillment status for ${trigger} (status: ${status || "UNKNOWN"})`;
  }
  if ((trigger === "DELIVERED" || trigger === "PRODUCT_REVIEW_REQUEST") && !isFulfillmentDelivered(fulfillment)) {
    return display === "FULFILLED"
      ? "Fulfillment marked fulfilled without confirmed delivery"
      : `Incorrect fulfillment status for ${trigger} (current: ${display || "UNKNOWN"})`;
  }
  if (isFulfillmentDelivered(fulfillment) && trigger !== "DELIVERED" && trigger !== "PRODUCT_REVIEW_REQUEST") {
    return `Incorrect fulfillment status: shipment already delivered before ${trigger}`;
  }
  if ((trigger === "TRACKING_ASSIGNED" || trigger === "SHIPMENT_CREATED") && !fulfillment.trackingInfo.some((t) => Boolean(t.number?.trim()))) {
    return `Incorrect fulfillment status: no tracking number assigned for ${trigger}`;
  }
  return `Incorrect fulfillment status for ${trigger} (current: ${display || "UNKNOWN"})`;
}

export function evaluateOrderAutomationEligibility(
  order: CommerceOrder,
  trigger: string,
  options?: OrderEligibilityOptions,
): OrderEligibilityResult {
  if (trigger === "ORDER_CANCELLED") {
    if (!order.cancelledAt) {
      return { eligible: false, code: "NOT_CANCELLED", reason: "Order is not cancelled" };
    }
  } else if (order.cancelledAt) {
    return { eligible: false, code: "CANCELLED_ORDER", reason: "Order is cancelled" };
  }

  if (trigger === "ORDER_PAID" && order.displayFinancialStatus !== "PAID") {
    return {
      eligible: false,
      code: "PAYMENT_NOT_CONFIRMED",
      reason: `Order payment is not confirmed (status: ${order.displayFinancialStatus || "UNKNOWN"})`,
    };
  }

  if (trigger === "FIRST_PURCHASE") {
    if (Number(order.customer?.numberOfOrders ?? 0) !== 1) {
      return { eligible: false, code: "NOT_FIRST_PURCHASE", reason: "Customer order count is not 1" };
    }
    if (options?.requirePaid && order.displayFinancialStatus !== "PAID") {
      return {
        eligible: false,
        code: "PAYMENT_NOT_CONFIRMED",
        reason: `Order payment is not confirmed (status: ${order.displayFinancialStatus || "UNKNOWN"})`,
      };
    }
  }

  if (trigger === "MISSING_CUSTOMER_EMAIL") {
    const hasEmail = Boolean(order.email?.trim() || order.customer?.defaultEmailAddress?.emailAddress?.trim());
    if (hasEmail) {
      return { eligible: false, code: "EMAIL_ALREADY_PRESENT", reason: "Customer email already exists on order" };
    }
  }

  let fulfillment: CommerceFulfillment | null = null;
  if (SHIPMENT_TRIGGER_SET.has(trigger)) {
    const list = order.fulfillments ?? [];
    if (trigger === "PRODUCT_REVIEW_REQUEST") {
      const active = list.filter((f) => !isCancelledFulfillment(f));
      if (!list.length) {
        return { eligible: false, code: "FULFILLMENT_NOT_FOUND", reason: "Fulfillment record not found on order" };
      }
      if (!active.length) {
        return { eligible: false, code: "FULFILLMENT_CANCELLED", reason: "All order fulfillments were cancelled or voided" };
      }
      if (active.some((f) => !isFulfillmentDelivered(f))) {
        return { eligible: false, code: "INCORRECT_FULFILLMENT_STATUS", reason: "Partial delivery: awaiting delivery of all active shipments" };
      }
      fulfillment = selectFulfillment(order.fulfillments, trigger, options?.fulfillmentId);
    } else {
      if (!options?.fulfillmentId) {
        return { eligible: false, code: "FULFILLMENT_NOT_FOUND", reason: "Missing fulfillment ID for shipment notification" };
      }
      const matched = list.find((f) => f.id === options.fulfillmentId);
      if (!matched) {
        return { eligible: false, code: "FULFILLMENT_NOT_FOUND", reason: "Fulfillment record not found on order" };
      }
      if (isCancelledFulfillment(matched)) {
        return { eligible: false, code: "FULFILLMENT_CANCELLED", reason: "Fulfillment was cancelled or voided" };
      }
      fulfillment = matched;
    }
    if (!fulfillment || !isFulfillmentStatusCurrent(trigger, fulfillment)) {
      return {
        eligible: false,
        code: "INCORRECT_FULFILLMENT_STATUS",
        reason: fulfillment ? fulfillmentIneligibilityReason(trigger, fulfillment) : "Fulfillment record not found on order",
      };
    }
  }

  const phoneResult = resolveOrderPhoneInfo(order, trigger, {
    destinationPhone: options?.destinationPhone,
    fulfillment,
  });
  if (!phoneResult.ok) {
    return { eligible: false, code: phoneResult.code, reason: phoneResult.reason };
  }
  const phone = phoneResult.phone;

  const c = order.customer;
  const p = c?.defaultPhoneNumber;
  const signal = extractOrderPermissionSignal({
    customAttributes: [
      ...(order.customAttributes ?? []),
      ...order.lineItems.nodes.flatMap((item) => item.customAttributes ?? []),
    ],
    tags: order.tags,
    whatsAppMarketingConsent: p?.whatsAppMarketingConsent,
    metafield: c?.metafield,
    orderCreatedAt: order.processedAt ?? order.createdAt,
  });

  const suppressionAt = parseTimestamp(options?.suppression?.lastOptOutAt);
  const storedPerm = options?.transactionalPermission;
  const storedGrantAt = parseTimestamp(storedPerm?.grantedAt);
  const storedRevokedAt = parseTimestamp(storedPerm?.revokedAt);
  const storedGrantValid = Boolean(
    storedGrantAt &&
    (!storedRevokedAt || storedGrantAt > storedRevokedAt) &&
    (!suppressionAt || storedGrantAt > suppressionAt),
  );
  // An inline order signal can only satisfy permission after a prior revocation/suppression if its
  // timestamp is explicitly known and strictly newer than every revocation/suppression timestamp.
  const latestBlockAt =
    suppressionAt && storedRevokedAt
      ? (suppressionAt > storedRevokedAt ? suppressionAt : storedRevokedAt)
      : suppressionAt ?? storedRevokedAt;
  const signalGrantFresh = Boolean(
    signal.status === "GRANTED" &&
    (!latestBlockAt || (signal.at && signal.at.getTime() > latestBlockAt.getTime())),
  );

  // Explicit opt-outs and suppressions fail closed for both transactional and marketing flows.
  if (suppressionAt && !storedGrantValid && !signalGrantFresh) {
    return { eligible: false, code: "OPTED_OUT", reason: "Recipient opted out via WhatsApp STOP", phone };
  }
  if (signal.status === "DENIED") {
    return { eligible: false, code: "OPTED_OUT", reason: `Order declined WhatsApp permission (${signal.evidence ?? "denied"})`, phone };
  }

  const isTransactional = usesTransactionalEligibility(trigger, options?.templateCategory);
  let permissionSource: string | null = null;

  if (isTransactional) {
    if (storedRevokedAt && (!storedGrantAt || storedRevokedAt >= storedGrantAt) && !signalGrantFresh) {
      return { eligible: false, code: "OPTED_OUT", reason: "Transactional WhatsApp permission was revoked", phone };
    }
    if (signal.status === "UNSUBSCRIBED" && !storedGrantValid) {
      return { eligible: false, code: "OPTED_OUT", reason: "Customer unsubscribed from Shopify WhatsApp messages", phone };
    }

    if (signalGrantFresh) {
      permissionSource = signal.source ?? "ORDER_PERMISSION";
    } else if (storedGrantValid) {
      permissionSource = storedPerm?.source ?? "STORED_TRANSACTIONAL_PERMISSION";
    } else {
      const mktState = p?.whatsAppMarketingConsent?.state ?? "NONE";
      return {
        eligible: false,
        code: "MISSING_PERMISSION",
        reason: `Missing verified transactional WhatsApp permission for order updates (marketing consent: ${mktState})`,
        phone,
      };
    }
  } else {
    if (p?.whatsAppMarketingConsent?.state?.toUpperCase() === "UNSUBSCRIBED") {
      return { eligible: false, code: "OPTED_OUT", reason: "Customer unsubscribed from Shopify WhatsApp marketing", phone };
    }
    if (!c || p?.whatsAppMarketingConsent?.state !== "SUBSCRIBED") {
      const mktState = p?.whatsAppMarketingConsent?.state ?? "NONE";
      return {
        eligible: false,
        code: "MISSING_MARKETING_CONSENT",
        reason: `Missing verified Shopify WhatsApp marketing subscription (current: ${mktState})`,
        phone,
      };
    }
    permissionSource = "SHOPIFY_WHATSAPP_SUBSCRIBED";
  }

  const trackingNumbers = [...new Set((fulfillment?.trackingInfo ?? []).map((t) => t.number?.trim()).filter((v): v is string => Boolean(v)))];
  const trackingCompanies = [...new Set((fulfillment?.trackingInfo ?? []).map((t) => t.company?.trim()).filter((v): v is string => Boolean(v)))];
  const trackingUrl = fulfillment?.trackingInfo.find((t) => Boolean(t.url?.trim()))?.url?.trim() ?? "";
  const rawDisplayStatus = fulfillment?.displayStatus?.toUpperCase() ?? "";
  const displayStatusKey = fulfillment && isFulfillmentDelivered(fulfillment) ? "DELIVERED" : rawDisplayStatus;
  const productLink = resolveProductLink(order.lineItems.nodes);

  const total = order.currentTotalPriceSet.shopMoney;
  const address = order.shippingAddress;
  const nameParts = address?.name?.trim() ? address.name.trim().split(/\s+/) : [];
  const fallbackFirstName = address?.firstName ?? (nameParts[0] || null);
  const fallbackLastName = address?.lastName ?? (nameParts.length > 1 ? nameParts.slice(1).join(" ") : null);

  const customer = {
    firstName: c?.firstName ?? fallbackFirstName,
    lastName: c?.lastName ?? fallbackLastName,
    email: c?.defaultEmailAddress?.emailAddress ?? order.email ?? null,
    phone,
    numberOfOrders: c?.numberOfOrders ?? 1,
    amountSpent: c?.amountSpent?.amount ?? total.amount,
    currencyCode: c?.amountSpent?.currencyCode ?? total.currencyCode,
  };
  const values: Record<string, string> = {
    "order.number": order.name.replace(/^#/, ""),
    "order.products": order.lineItems.pageInfo.hasNextPage ? "" : order.lineItems.nodes.map((i) => i.name + " × " + i.quantity).join(", "),
    "order.total": Number.isFinite(Number(total.amount)) ? Number(total.amount).toFixed(2) : "",
    "order.currency": total.currencyCode,
    "order.shippingAddress": address ? [address.address1, address.address2, address.city, address.province, address.zip, address.country].filter(Boolean).join(", ") : "",
    "shipment.trackingNumber": trackingNumbers.join(", "),
    "shipment.carrier": trackingCompanies.join(", "),
    "shipment.trackingUrl": trackingUrl,
    "shipment.status": SHIPMENT_STATUS_LABELS[displayStatusKey] ?? (displayStatusKey ? displayStatusKey.replaceAll("_", " ").toLowerCase() : ""),
    "product.url": productLink.url,
    "product.handle": productLink.handle,
  };
  return {
    eligible: true,
    context: { phone, permissionSource: permissionSource!, values, customer },
  };
}

export function verifiedOrderContext(
  order: CommerceOrder,
  trigger: string,
  options?: OrderEligibilityOptions,
) {
  const result = evaluateOrderAutomationEligibility(order, trigger, options);
  return result.eligible ? result.context : null;
}

export type CheckoutCustomerInfo = {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string;
  numberOfOrders: number | string;
  amountSpent: number | string;
  currencyCode: string;
};

export function extractCheckoutRecoveryToken(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    const last = parts[parts.length - 1] ?? "";
    const query = parsed.search || "";
    return last ? last + query : "";
  } catch {
    return "";
  }
}

export function verifiedAbandonedCheckoutContext(input: {
  completedAt: Date | null;
  abandonedCheckoutUrl: string | null;
  checkoutToken: string | null;
  checkoutPhone?: string | null;
  totalPrice: number;
  currencyCode: string;
  lineItemsJson: string;
  customer: CheckoutCustomerInfo;
  consentState: string;
}) {
  if (input.completedAt) return null;
  const phone = normalizeE164Phone(input.customer.phone ?? "");
  if (!phone || input.consentState !== "SUBSCRIBED") return null;
  const expectedPhone = normalizeE164Phone(input.checkoutPhone ?? "");
  if (expectedPhone && expectedPhone !== phone) return null;
  let items: Array<{ title?: string; name?: string; quantity?: number }> = [];
  try {
    const parsed = JSON.parse(input.lineItemsJson || "[]");
    if (Array.isArray(parsed)) items = parsed;
  } catch { items = []; }
  if (!items.length) return null;
  const itemsText = items
    .map((i) => `${(i.title || i.name || "Item").trim()} × ${Number(i.quantity || 1)}`)
    .join(", ");
  const token = extractCheckoutRecoveryToken(input.abandonedCheckoutUrl) || input.checkoutToken || "";
  return {
    phone,
    customer: { ...input.customer, phone },
    values: {
      "checkout.items": itemsText,
      "checkout.total": Number.isFinite(input.totalPrice) ? input.totalPrice.toFixed(2) : "",
      "checkout.currency": input.currencyCode || "INR",
      "checkout.recoveryUrl": input.abandonedCheckoutUrl ?? "",
      "checkout.recoveryToken": token,
    },
  };
}
