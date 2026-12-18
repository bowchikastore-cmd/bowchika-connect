import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import prisma from "./db.server.ts";
import {normalizeLifecycleReceipt,captureLifecycleReceipt,matchedLifecycleTriggers,extractCheckoutSnapshotFromWebhook} from "./shopify-lifecycle.server.ts";
const shop="lifecycle-ci-"+randomUUID()+".myshopify.com";
const headers=new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Event-Id":randomUUID(),"X-Shopify-Triggered-At":"2026-12-14T00:00:00Z"});
const order=normalizeLifecycleReceipt("ORDERS_CREATE",{id:123,customer:{email:"not-stored@example.test"}},headers);
assert.equal(order.trigger,"ORDER_CREATED");assert.equal(order.orderId,"gid://shopify/Order/123");assert.ok(!JSON.stringify(order).includes("not-stored"));
assert.deepEqual(matchedLifecycleTriggers(order).sort(),["FIRST_PURCHASE","MISSING_CUSTOMER_EMAIL","ORDER_CREATED"]);
const shipment=normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:456,order_id:123,status:"fulfilled",tracking_number:"ABC"},headers);
assert.equal(shipment.trigger,"TRACKING_ASSIGNED");assert.equal(shipment.hasTracking,true);
assert.equal(normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:456,status:"fulfilled"},headers).trigger,null);
assert.equal(normalizeLifecycleReceipt("FULFILLMENTS_CREATE",{id:457,order_id:123,status:"success"},headers).trigger,"SHIPMENT_CREATED");
const createdWithTracking=normalizeLifecycleReceipt("FULFILLMENTS_CREATE",{id:458,order_id:123,status:"success",tracking_number:"TRK1"},headers);
assert.deepEqual(matchedLifecycleTriggers(createdWithTracking).sort(),["SHIPMENT_CREATED","TRACKING_ASSIGNED"]);
assert.equal(normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:459,order_id:123,status:"success",shipment_status:"in_transit"},headers).trigger,"IN_TRANSIT");
assert.equal(normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:460,order_id:123,status:"success",shipment_status:"delivered"},headers).trigger,"DELIVERED");
const deliveredEvent=normalizeLifecycleReceipt("FULFILLMENT_EVENTS_CREATE",{fulfillment_id:456,order_id:123,status:"delivered"},headers);
assert.equal(deliveredEvent.trigger,"DELIVERED");
assert.deepEqual(matchedLifecycleTriggers(deliveredEvent).sort(),["DELIVERED","PRODUCT_REVIEW_REQUEST"]);
assert.equal(normalizeLifecycleReceipt("FULFILLMENT_EVENTS_CREATE",{fulfillment_id:456,status:"fulfilled"},headers).trigger,null);
const checkoutOpen=normalizeLifecycleReceipt("CHECKOUTS_UPDATE",{token:"chk_abc123",line_items:[{title:"Tee",quantity:1}],email:"not-stored@example.test"},headers);
assert.equal(checkoutOpen.trigger,"ABANDONED_CHECKOUT");
assert.ok(!JSON.stringify(checkoutOpen).includes("not-stored"));
assert.equal(normalizeLifecycleReceipt("CHECKOUTS_UPDATE",{token:"chk_abc123",completed_at:"2026-12-14T00:00:00Z",line_items:[{title:"Tee"}]},headers).trigger,null);
const snap=extractCheckoutSnapshotFromWebhook({token:"chk_abc123",phone:"+919000000000",total_price:"1199.00",currency:"INR",line_items:[{title:"Tee",quantity:2}],abandoned_checkout_url:"https://bowchika.in/checkouts/cn/chk_abc123"});
assert.equal(snap?.customerPhone,"+919000000000");assert.equal(snap?.totalPrice,1199);
assert.throws(()=>normalizeLifecycleReceipt("ORDERS_CREATE",{id:123},new Headers()),/identifier/);
assert.throws(()=>normalizeLifecycleReceipt("ORDERS_CREATE",{id:0},headers),/identifier/);
try{
 const r=await Promise.allSettled([captureLifecycleReceipt(prisma,shop,order),captureLifecycleReceipt(prisma,shop,order)]);
 assert.ok(r.some(x=>x.status==="fulfilled"));
 // A concurrent unique conflict can be retried; there is still one immutable receipt.
 await captureLifecycleReceipt(prisma,shop,order);
 assert.equal(await prisma.shopifyLifecycleReceipt.count({where:{shop}}),1);
 await captureLifecycleReceipt(prisma,shop,{...order,trigger:"ORDER_CANCELLED"});
 assert.equal((await prisma.shopifyLifecycleReceipt.findFirstOrThrow({where:{shop}})).trigger,"ORDER_CREATED");
 console.log("Passed lifecycle normalization, delivery semantics, privacy and database idempotency tests.");
}finally{await prisma.shopifyLifecycleReceipt.deleteMany({where:{shop}});}
