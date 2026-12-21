import type {ActionFunctionArgs} from "react-router";
import {authenticate} from "../shopify.server";
import prisma from "../db.server";
import {
  normalizeLifecycleReceipt,
  captureLifecycleReceipt,
  extractCheckoutSnapshotFromWebhook,
} from "../shopify-lifecycle.server";
import {
  captureAndPlanTestEvent,
  devAutomationTestAllowed,
  captureAndPlanLiveEvent,
  liveAutomationAllowed,
  productionLifecycleAllowed,
  type LifecycleEventHints,
} from "../automation-test-engine.server";
import {
  extractOrderPermissionSignal,
  normalizeOrderPhoneCandidate,
  type OrderPermissionSignal,
} from "../automation-context";
import { syncOrderPermissionFromSignals } from "../automation-permission.server";
import { cancelAbandonedCheckoutJobsForOrder, upsertAbandonedCheckoutAndPlan } from "../abandoned-checkout.server";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function extractHints(topic: string, payload: unknown): LifecycleEventHints | undefined {
  if (!isRecord(payload)) return undefined;
  if (topic === "CHECKOUTS_CREATE" || topic === "CHECKOUTS_UPDATE") {
    return { checkoutSnapshot: extractCheckoutSnapshotFromWebhook(payload) };
  }
  const customer = isRecord(payload.customer) ? payload.customer : null;
  const customerId =
    customer && typeof customer.id === "number" && Number.isSafeInteger(customer.id) && customer.id > 0
      ? `gid://shopify/Customer/${customer.id}`
      : customer && typeof customer.admin_graphql_api_id === "string"
        ? customer.admin_graphql_api_id
        : null;
  const destination = isRecord(payload.destination) ? payload.destination : null;
  const shipping = isRecord(payload.shipping_address) ? payload.shipping_address : null;
  const billing = isRecord(payload.billing_address) ? payload.billing_address : null;
  const currencyHint = typeof payload.currency === "string" ? payload.currency : null;
  const destCountry =
    (destination && typeof destination.country_code === "string" ? destination.country_code : null) ??
    (destination && typeof destination.country === "string" ? destination.country : null) ??
    (shipping && typeof shipping.country_code === "string" ? shipping.country_code : null) ??
    (shipping && typeof shipping.country === "string" ? shipping.country : null) ??
    (billing && typeof billing.country_code === "string" ? billing.country_code : null) ??
    (billing && typeof billing.country === "string" ? billing.country : null);
  const destinationPhone =
    destination && typeof destination.phone === "string"
      ? normalizeOrderPhoneCandidate(destination.phone, destCountry, currencyHint ?? "INR")
      : null;
  const shippingPhone =
    shipping && typeof shipping.phone === "string"
      ? normalizeOrderPhoneCandidate(shipping.phone, destCountry, currencyHint ?? "INR")
      : null;
  const billingPhone =
    billing && typeof billing.phone === "string"
      ? normalizeOrderPhoneCandidate(billing.phone, destCountry, currencyHint ?? "INR")
      : null;
  const rawPhone =
    (typeof payload.phone === "string" ? payload.phone : null) ??
    (customer && typeof customer.phone === "string" ? customer.phone : null);
  const customerPhone = normalizeOrderPhoneCandidate(rawPhone, destCountry, currencyHint ?? "INR") ?? shippingPhone ?? billingPhone;
  const rawEmail =
    (typeof payload.email === "string" ? payload.email : null) ??
    (customer && typeof customer.email === "string" ? customer.email : null);
  const customerEmail = rawEmail ? rawEmail.trim().toLowerCase() || null : null;
  const first = customer && typeof customer.first_name === "string" ? customer.first_name : "";
  const last = customer && typeof customer.last_name === "string" ? customer.last_name : "";
  const shippingName = shipping && typeof shipping.name === "string" ? shipping.name.trim() : "";
  const customerName = [first, last].filter(Boolean).join(" ").trim() || shippingName || null;
  const ordersCount = customer && typeof customer.orders_count === "number" ? customer.orders_count : null;
  const parseAttrList = (raw: unknown) =>
    Array.isArray(raw)
      ? raw.filter(isRecord).map((a) => ({
          name: typeof a.name === "string" ? a.name : typeof a.key === "string" ? a.key : "",
          value: a.value,
        }))
      : isRecord(raw)
        ? Object.entries(raw).map(([name, value]) => ({ name, value }))
        : [];
  const noteAttributes = parseAttrList(payload.note_attributes);
  const customAttributes = parseAttrList(payload.custom_attributes);
  const lineItemProperties = Array.isArray(payload.line_items)
    ? payload.line_items.filter(isRecord).flatMap((item) =>
        Array.isArray(item.properties)
          ? item.properties.filter(isRecord).map((p) => ({
              name: typeof p.name === "string" ? p.name : typeof p.key === "string" ? p.key : "",
              value: p.value,
            }))
          : [],
      )
    : [];
  const mergedAttributes = [...noteAttributes, ...customAttributes, ...lineItemProperties];
  const tags = typeof payload.tags === "string" || Array.isArray(payload.tags) ? (payload.tags as string | string[]) : null;
  const orderCreatedAt = typeof payload.created_at === "string" ? payload.created_at : null;
  const permissionSignal: OrderPermissionSignal | null =
    ["ORDERS_CREATE", "ORDERS_PAID", "ORDERS_CANCELLED"].includes(topic)
      ? extractOrderPermissionSignal({
          customAttributes: mergedAttributes.length ? mergedAttributes : null,
          tags,
          orderCreatedAt,
        })
      : null;
  const orderCheckoutId =
    typeof payload.checkout_id === "number" && Number.isSafeInteger(payload.checkout_id) && payload.checkout_id > 0
      ? `gid://shopify/Checkout/${payload.checkout_id}`
      : typeof payload.checkout_id === "string" && /^[1-9][0-9]{0,30}$/.test(payload.checkout_id)
        ? `gid://shopify/Checkout/${payload.checkout_id}`
        : null;
  const orderCheckoutToken =
    typeof payload.checkout_token === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(payload.checkout_token)
      ? payload.checkout_token
      : null;
  const orderTotalRaw = Number(payload.total_price ?? payload.subtotal_price ?? NaN);
  const orderTotal = Number.isFinite(orderTotalRaw) ? orderTotalRaw : null;
  return {
    customerId,
    destinationPhone,
    customerPhone,
    customerEmail,
    customerName,
    orderCheckoutId,
    orderCheckoutToken,
    orderTotal,
    hasEmail: Boolean(customerEmail),
    customerNumberOfOrders: ordersCount,
    permissionSignal,
  };
}

export const action=async({request}:ActionFunctionArgs)=>{
  // Capture authenticated events with explicit store gates; no direct provider send in this request.
  if(process.env.BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED!=="true"||(!process.env.BOWCHIKA_DEV_SHOP&&!process.env.BOWCHIKA_PROD_SHOP))return new Response("Not found",{status:404});
  if(request.method!=="POST")return new Response("Method not allowed",{status:405});
  const length=request.headers.get("content-length");
  if(length&&Number(length)>1024*1024)return new Response("Payload too large",{status:413});
  const {shop,topic,payload}=await authenticate.webhook(request);
  const test=devAutomationTestAllowed(shop);
  if(!test&&!productionLifecycleAllowed(shop))return new Response("Not found",{status:404});
  let receipt;
  try{receipt=normalizeLifecycleReceipt(topic,payload,request.headers);}catch{return new Response("Invalid lifecycle event",{status:400});}
  const hints=extractHints(topic,payload);
  try{
    if(test)await captureAndPlanTestEvent(prisma,shop,receipt,hints);
    else if(liveAutomationAllowed(shop))await captureAndPlanLiveEvent(prisma,shop,receipt,hints);
    else {
      await prisma.$transaction(async (tx) => {
        await captureLifecycleReceipt(tx, shop, receipt);
        if (hints?.checkoutSnapshot) {
          await upsertAbandonedCheckoutAndPlan(tx, shop, hints.checkoutSnapshot, null, receipt.triggeredAt ?? new Date());
        }
        if (topic === "ORDERS_CREATE" || topic === "ORDERS_PAID") {
          await cancelAbandonedCheckoutJobsForOrder(tx, shop, {
            orderId: receipt.orderId,
            checkoutId: hints?.orderCheckoutId,
            checkoutToken: hints?.orderCheckoutToken,
            customerId: hints?.customerId,
            phone: hints?.customerPhone,
            email: hints?.customerEmail,
            orderTotal: hints?.orderTotal,
            now: receipt.triggeredAt ?? new Date(),
          });
        }
        if (hints?.permissionSignal && hints.permissionSignal.status !== "NONE" && hints.customerPhone) {
          await syncOrderPermissionFromSignals(tx, {
            shop,
            phoneNumber: hints.customerPhone,
            customerId: hints.customerId,
            orderId: receipt.orderId,
            signal: hints.permissionSignal,
            eventAt: receipt.triggeredAt,
          });
        }
      });
    }
    return new Response(null,{status:200});
  }
  catch{console.error("Lifecycle receipt persistence failed");return new Response("Try again",{status:503});}
};
