import {normalizeE164Phone} from "./whatsapp-shared";

export type CommerceFulfillment = {
  id: string;
  status: string;
  displayStatus: string | null;
  deliveredAt?: string | null;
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

function selectFulfillment(
  fulfillments: CommerceFulfillment[] | undefined,
  trigger: string,
  fulfillmentId?: string | null,
) {
  if (!fulfillments?.length) return null;
  const active = fulfillments.filter((f) => !isCancelledFulfillment(f));
  if (trigger === "PRODUCT_REVIEW_REQUEST") {
    // Never ask for a review while another active parcel is still undelivered.
    if (!active.length || active.some(f => f.displayStatus?.toUpperCase() !== "DELIVERED")) return null;
    if (fulfillmentId) {
      const exact = active.find((f) => f.id === fulfillmentId && f.displayStatus?.toUpperCase() === "DELIVERED");
      if (exact) return exact;
    }
    return active.find((f) => f.displayStatus?.toUpperCase() === "DELIVERED") ?? null;
  }
  // Shipment notifications must correspond to the exact fulfillment that triggered them.
  if (!fulfillmentId) return null;
  return active.find((f) => f.id === fulfillmentId) ?? null;
}

function isFulfillmentStatusCurrent(trigger: string, fulfillment: CommerceFulfillment): boolean {
  const display = fulfillment.displayStatus?.toUpperCase() ?? "";
  if (fulfillment.status?.toUpperCase() !== "SUCCESS") return false;
  if (trigger === "DELIVERED" || trigger === "PRODUCT_REVIEW_REQUEST") {
    return display === "DELIVERED";
  }
  if (display === "DELIVERED") {
    // Never dispatch obsolete pre-delivery or failed-attempt notifications after delivery.
    return false;
  }
  if (["FAILURE", "NOT_DELIVERED"].includes(display) && trigger !== "DELIVERY_ATTEMPT_FAILED") {
    return false;
  }
  if (trigger === "TRACKING_ASSIGNED") {
    return fulfillment.trackingInfo.some((t) => Boolean(t.number?.trim())) && ["CONFIRMED","CARRIER_PICKED_UP","PICKED_UP","IN_TRANSIT","OUT_FOR_DELIVERY"].includes(display);
  }
  if (trigger === "OUT_FOR_DELIVERY") return display === "OUT_FOR_DELIVERY";
  if (trigger === "IN_TRANSIT") return display === "IN_TRANSIT";
  if (trigger === "DELIVERY_ATTEMPT_FAILED") return ["ATTEMPTED_DELIVERY","FAILURE","NOT_DELIVERED"].includes(display);
  if (trigger === "SHIPMENT_CREATED") return ["CARRIER_PICKED_UP","PICKED_UP","IN_TRANSIT","OUT_FOR_DELIVERY"].includes(display) && fulfillment.trackingInfo.some(t => Boolean(t.number?.trim()));
  return false;
}

export function latestConfirmedDelivery(order: CommerceOrder): Date | null {
  if (order.displayFulfillmentStatus !== "FULFILLED") return null;
  const active=(order.fulfillments??[]).filter(f=>!isCancelledFulfillment(f));
  if(!active.length || active.some(f=>f.status!=="SUCCESS" || f.displayStatus!=="DELIVERED" || !f.deliveredAt))return null;
  const times=active.map(f=>Date.parse(f.deliveredAt!));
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

export function verifiedOrderContext(
  order: CommerceOrder,
  trigger: string,
  options?: { fulfillmentId?: string | null; requirePaid?: boolean },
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
  const c=order.customer,p=c?.defaultPhoneNumber;
  const phone=normalizeE164Phone(p?.phoneNumber??"");
  // Use the current subscribed Shopify phone only. Never route to a different
  // shipping/billing/order phone or infer consent from the existence of an order.
  if(!c||!phone||p?.whatsAppMarketingConsent?.state!=="SUBSCRIBED")return null;
  const orderPhone=normalizeE164Phone(order.phone??order.shippingAddress?.phone??"");
  if(orderPhone&&orderPhone!==phone)return null;

  const fulfillment = SHIPMENT_TRIGGER_SET.has(trigger)
    ? selectFulfillment(order.fulfillments, trigger, options?.fulfillmentId)
    : null;
  if (SHIPMENT_TRIGGER_SET.has(trigger)) {
    if (!fulfillment || !isFulfillmentStatusCurrent(trigger, fulfillment)) return null;
  }
  const tracking = fulfillment?.trackingInfo.find((t) => Boolean(t.number?.trim())) ?? fulfillment?.trackingInfo[0];
  const displayStatusKey = fulfillment?.displayStatus?.toUpperCase() ?? "";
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
    "shipment.trackingNumber":tracking?.number?.trim()??"",
    "shipment.carrier":tracking?.company?.trim()??"",
    "shipment.trackingUrl":tracking?.url?.trim()??"",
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
