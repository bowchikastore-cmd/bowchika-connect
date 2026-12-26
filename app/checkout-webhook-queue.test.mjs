import assert from "node:assert/strict";
import { checkoutErrorCode, consumeCheckoutMessages, decodeCheckoutEnvelope, enqueueCheckout, withCheckoutQueue, isCheckoutTopic } from "./checkout-webhook-queue.server.ts";

const shop = "2dcdue-dq.myshopify.com";
const receipt = { deliveryId:"checkout-delivery-1", eventId:"event-1", topic:"CHECKOUTS_UPDATE", checkoutId:"gid://shopify/Checkout/test-token", triggeredAt:new Date("2026-12-26T08:00:00Z"), orderId:null, fulfillmentId:null, trigger:"ABANDONED_CHECKOUT", reportedStatus:null, shipmentStatus:null, hasTracking:false, trackingSignature:null };
const snapshot = { id:receipt.checkoutId, checkoutToken:"test-token", customerId:null, customerEmail:null, customerPhone:null, customerName:null, abandonedCheckoutUrl:null, totalPrice:699, currencyCode:"INR", lineItemsJson:"[]", completedAt:null, createdAtShopify:receipt.triggeredAt, updatedAtShopify:receipt.triggeredAt, source:"SHOPIFY_WEBHOOK", dropOffStage:"ANONYMOUS" };
assert.equal(await enqueueCheckout(shop, receipt, snapshot, "LIVE"), false, "Unbound runtimes retain existing path");
let messages = [];
await withCheckoutQueue({ send: async body => {messages.push(body);} }, async () => {
  assert.equal(await enqueueCheckout(shop, receipt, snapshot, "LIVE"), true);
  await assert.rejects(() => enqueueCheckout(shop, {...receipt,topic:"ORDERS_CREATE"}, snapshot, "LIVE"));
  await assert.rejects(() => enqueueCheckout("other.myshopify.com", receipt, snapshot, "LIVE"));
  assert.equal(await enqueueCheckout(shop, receipt, {...snapshot,lineItemsJson:"x".repeat(130*1024)}, "LIVE"), false);
});
assert.equal(messages.length,1);
const decoded = decodeCheckoutEnvelope(messages[0]);
assert.ok(decoded.acceptedAt instanceof Date);
assert.deepEqual(decoded,{v:1,acceptedAt:decoded.acceptedAt,shop,receipt,snapshot,mode:"LIVE"});
assert.equal(await enqueueCheckout(shop, receipt, snapshot, "LIVE"), false, "No queue binding escapes request context");
await withCheckoutQueue({send: async()=>{throw Object.assign(new Error("queue down"),{code:"QUEUE_DOWN"});}}, async()=> {
  await assert.rejects(()=>enqueueCheckout(shop,receipt,snapshot,"LIVE"), /queue down/);
});
for (const bad of [null, "not JSON", JSON.stringify({...JSON.parse(messages[0]),shop:"other.myshopify.com"}), JSON.stringify({...JSON.parse(messages[0]),receipt:{...receipt,topic:"FULFILLMENTS_CREATE"}})]) assert.throws(()=>decodeCheckoutEnvelope(bad));
assert.equal(isCheckoutTopic("ORDERS_CREATE"),false);
assert.equal(isCheckoutTopic("FULFILLMENTS_UPDATE"),false);
assert.equal(checkoutErrorCode({code:"P2034",message:"private"}),"P2034");
assert.equal(checkoutErrorCode({code:"private@example.com"}),"unknown");
const consumed = [];
await consumeCheckoutMessages([
  {body:"success",ack:()=>consumed.push("ack"),retry:()=>assert.fail("Successful delivery retried")},
  {body:"failure",ack:()=>assert.fail("Failed delivery acknowledged"),retry:opts=>consumed.push(opts.delaySeconds)},
], async body => {
  consumed.push(body);
  if (body==="failure") throw {code:"P2034"};
}, code=>consumed.push(code));
assert.deepEqual(consumed,["success","ack","failure","P2034",30]);
console.log("checkout queue regressions passed");
