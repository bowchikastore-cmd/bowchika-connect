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
import { checkoutErrorCode, enqueueCheckout, isCheckoutTopic } from "../checkout-webhook-queue.server";
import { normalizeOrderPhoneCandidate } from "../automation-context";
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
    // Only authenticated production checkout events use the dedicated durable queue.
    if (!test && isCheckoutTopic(receipt.topic) && hints?.checkoutSnapshot &&
        await enqueueCheckout(shop, receipt, hints.checkoutSnapshot, liveAutomationAllowed(shop) ? "LIVE" : null)) {
      return new Response(null, { status: 200 });
    }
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
      });
    }
    return new Response(null,{status:200});
  }
  catch(error){
    if (isCheckoutTopic(receipt.topic)) console.error(JSON.stringify({event:"connect.checkout.ingress.failed",topic:receipt.topic,deliveryId:receipt.deliveryId,code:checkoutErrorCode(error)}));
    else console.error("Lifecycle receipt persistence failed");
    return new Response("Try again",{status:503});
  }
};
