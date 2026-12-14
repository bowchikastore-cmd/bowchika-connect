import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import prisma from "./db.server.ts";
import {normalizeLifecycleReceipt,captureLifecycleReceipt} from "./shopify-lifecycle.server.ts";
const shop="lifecycle-ci-"+randomUUID()+".myshopify.com";
const headers=new Headers({"X-Shopify-Webhook-Id":randomUUID(),"X-Shopify-Event-Id":randomUUID(),"X-Shopify-Triggered-At":"2026-12-14T00:00:00Z"});
const order=normalizeLifecycleReceipt("ORDERS_CREATE",{id:123,customer:{email:"not-stored@example.test"}},headers);
assert.equal(order.trigger,"ORDER_CREATED");assert.equal(order.orderId,"gid://shopify/Order/123");assert.ok(!JSON.stringify(order).includes("not-stored"));
const shipment=normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:456,order_id:123,status:"fulfilled",tracking_number:"ABC"},headers);
assert.equal(shipment.trigger,"TRACKING_ASSIGNED");assert.equal(shipment.hasTracking,true);
assert.equal(normalizeLifecycleReceipt("FULFILLMENTS_UPDATE",{id:456,status:"fulfilled"},headers).trigger,null);
assert.equal(normalizeLifecycleReceipt("FULFILLMENT_EVENTS_CREATE",{fulfillment_id:456,order_id:123,status:"delivered"},headers).trigger,"DELIVERED");
assert.equal(normalizeLifecycleReceipt("FULFILLMENT_EVENTS_CREATE",{fulfillment_id:456,status:"fulfilled"},headers).trigger,null);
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
