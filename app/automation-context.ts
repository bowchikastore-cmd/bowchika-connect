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
  id:string;name:string;email?:string|null;cancelledAt:string|null;displayFinancialStatus:string;displayFulfillmentStatus?:string|null;phone:string|null;
  currentTotalPriceSet:{shopMoney:{amount:string;currencyCode:string}};
  shippingAddress:{address1:string|null;address2:string|null;city:string|null;province:string|null;zip:string|null;country:string|null;phone:string|null}|null;
  customer:{id:string;firstName:string|null;lastName:string|null;numberOfOrders:string|number;amountSpent:{amount:string;currencyCode:string};defaultEmailAddress:{emailAddress:string}|null;defaultPhoneNumber:{phoneNumber:string;whatsAppMarketingConsent:{state:string;updatedAt:string|null}|null}|null}|null;
  lineItems:{pageInfo:{hasNextPage:boolean};nodes:{name:string;quantity:number;product?:CommerceProductLink|null;variant?:{product?:CommerceProductLink|null}|null}[]};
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

export function verifiedOrderContext(
  order: CommerceOrder,
  trigger: string,
  options?: { fulfillmentId?: string | null; destinationPhone?: string | null; requirePaid?: boolean },
) {
  if(trigger==="ORDER_CANCELLED"?!order.cancelledAt:!!order.cancelledAt)return null;
  if(trigger==="ORDER_PAID"&&order.displayFinancialStatus!=="PAID")return null;
  if(trigger==="FIRST_PURCHASE"){
    if(Number(order.customer?.numberOfOrders??0)!==1)return null;
    if(options?.requirePaid&&order.displayFinancialStatus!=="PAID")return null;
  }
  if(trigger==="MISSING_CUSTOMER_EMAIL"){
    const hasEmail = Boolean(order.email?.trim() || order.customer?.defaultEmailAddress?.emailAddress?.trim());
    if(hasEmail)return null;
  }
  const fulfillment = SHIPMENT_TRIGGER_SET.has(trigger)
    ? selectFulfillment(order.fulfillments, trigger, options?.fulfillmentId)
    : null;
  if (SHIPMENT_TRIGGER_SET.has(trigger)) {
    if (!fulfillment || !isFulfillmentStatusCurrent(trigger, fulfillment)) return null;
  }
  const c=order.customer,p=c?.defaultPhoneNumber;
  const countryHint = order.shippingAddress?.country ?? null;
  const currencyOrPrefixHint = order.currentTotalPriceSet?.shopMoney?.currencyCode ?? null;
  const customerPhone=normalizeOrderPhoneCandidate(p?.phoneNumber,countryHint,currencyOrPrefixHint);
  const phonePrefixHint = customerPhone ?? currencyOrPrefixHint;
  const destinationPhone=SHIPMENT_TRIGGER_SET.has(trigger)?normalizeOrderPhoneCandidate(options?.destinationPhone??fulfillment?.destinationPhone,countryHint,phonePrefixHint):null;
  const shippingPhone=normalizeOrderPhoneCandidate(order.shippingAddress?.phone,countryHint,phonePrefixHint);
  const orderPhone=normalizeOrderPhoneCandidate(order.phone,countryHint,phonePrefixHint);
  const phone=destinationPhone??shippingPhone??orderPhone??customerPhone;
  // Require verified Shopify SUBSCRIBED consent and prevent routing to a phone
  // that conflicts with the subscribed Shopify customer number.
  if(!c||!phone||p?.whatsAppMarketingConsent?.state!=="SUBSCRIBED")return null;
  if(customerPhone && ([destinationPhone,shippingPhone,orderPhone].some(candidate=>candidate && candidate!==customerPhone)))return null;

  const trackingNumbers = [...new Set((fulfillment?.trackingInfo ?? []).map((t) => t.number?.trim()).filter((v): v is string => Boolean(v)))];
  const trackingCompanies = [...new Set((fulfillment?.trackingInfo ?? []).map((t) => t.company?.trim()).filter((v): v is string => Boolean(v)))];
  const trackingUrl = fulfillment?.trackingInfo.find((t) => Boolean(t.url?.trim()))?.url?.trim() ?? "";
  const rawDisplayStatus = fulfillment?.displayStatus?.toUpperCase() ?? "";
  const displayStatusKey = fulfillment && isFulfillmentDelivered(fulfillment) ? "DELIVERED" : rawDisplayStatus;
  const productLink = resolveProductLink(order.lineItems.nodes);

  const total=order.currentTotalPriceSet.shopMoney;
  const address=order.shippingAddress;
  const customer={firstName:c.firstName,lastName:c.lastName,email:c.defaultEmailAddress?.emailAddress,phone,numberOfOrders:c.numberOfOrders,amountSpent:c.amountSpent.amount,currencyCode:c.amountSpent.currencyCode};
  const values:Record<string,string>={
    "order.number":order.name.replace(/^#/,""),
    "order.products":order.lineItems.pageInfo.hasNextPage?"":order.lineItems.nodes.map(i=>i.name+" × "+i.quantity).join(", "),
    "order.total":Number.isFinite(Number(total.amount))?Number(total.amount).toFixed(2):"",
    "order.currency":total.currencyCode,
    "order.shippingAddress":address?[address.address1,address.address2,address.city,address.province,address.zip,address.country].filter(Boolean).join(", "):"",
    "shipment.trackingNumber":trackingNumbers.join(", "),
    "shipment.carrier":trackingCompanies.join(", "),
    "shipment.trackingUrl":trackingUrl,
    "shipment.status":SHIPMENT_STATUS_LABELS[displayStatusKey]??(displayStatusKey?displayStatusKey.replaceAll("_"," ").toLowerCase():""),
    "product.url":productLink.url,
    "product.handle":productLink.handle,
  };
  return {phone,values,customer};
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
