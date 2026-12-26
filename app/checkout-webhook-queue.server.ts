import { AsyncLocalStorage } from "node:async_hooks";
import type { NormalizedCheckoutSnapshot, normalizeLifecycleReceipt } from "./shopify-lifecycle.server";

type Receipt = ReturnType<typeof normalizeLifecycleReceipt>;
type CheckoutEnvelope = { v: 1; acceptedAt: Date; shop: string; receipt: Receipt; snapshot: NormalizedCheckoutSnapshot; mode: "LIVE" | null };
export type CheckoutQueueWriter = { send(body: string): Promise<void> };
const queueContext = new AsyncLocalStorage<CheckoutQueueWriter>();
export const CHECKOUT_QUEUE_NAME = "bowchika-connect-live-checkouts";
export const CHECKOUT_DLQ_NAME = "bowchika-connect-live-checkouts-dlq";
export const isCheckoutTopic = (topic: string) => topic === "CHECKOUTS_CREATE" || topic === "CHECKOUTS_UPDATE";

// Request-local producer. No scheduler, order, fulfillment or delivery job enters this queue.
export function withCheckoutQueue<T>(queue: CheckoutQueueWriter | undefined, callback: () => T): T {
  return queue ? queueContext.run(queue, callback) : callback();
}

export async function enqueueCheckout(shop: string, receipt: Receipt, snapshot: NormalizedCheckoutSnapshot, mode: "LIVE" | null): Promise<boolean> {
  const queue = queueContext.getStore();
  if (!queue) return false;
  if (!isCheckoutTopic(receipt.topic) || receipt.checkoutId !== snapshot.id || shop !== "2dcdue-dq.myshopify.com") throw new Error("Invalid checkout queue event");
  const envelope: CheckoutEnvelope = { v: 1, acceptedAt: new Date(), shop, receipt, snapshot, mode };
  const wire = JSON.stringify(envelope);
  // Cloudflare limits a queue message to 128 KiB. Oversized normalized events
  // retain the original synchronous path rather than losing the event.
  if (new TextEncoder().encode(wire).byteLength > 120 * 1024) return false;
  await queue.send(wire); // acknowledge Shopify only after durable acceptance
  return true;
}

function date(value: unknown): Date | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error("Invalid checkout event timestamp");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error("Invalid checkout event timestamp");
  return parsed;
}

export function decodeCheckoutEnvelope(body: unknown): CheckoutEnvelope {
  if (typeof body !== "string") throw new Error("Invalid checkout queue body");
  const value = JSON.parse(body) as CheckoutEnvelope;
  if (!value || value.v !== 1 || value.shop !== "2dcdue-dq.myshopify.com" ||
      (value.mode !== null && value.mode !== "LIVE") ||
      !value.receipt || !value.snapshot ||
      !isCheckoutTopic(value.receipt.topic) ||
      typeof value.receipt.deliveryId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value.receipt.deliveryId) ||
      !value.receipt.checkoutId || value.receipt.checkoutId !== value.snapshot.id) {
    throw new Error("Invalid checkout queue envelope");
  }
  const acceptedAt = date(value.acceptedAt);
  if (!acceptedAt) throw new Error("Missing checkout acceptance time");
  return { ...value, acceptedAt,
    receipt: { ...value.receipt, triggeredAt: date(value.receipt.triggeredAt) },
    snapshot: { ...value.snapshot, completedAt: date(value.snapshot.completedAt),
      createdAtShopify: date(value.snapshot.createdAtShopify), updatedAtShopify: date(value.snapshot.updatedAtShopify) },
  };
}

// Never log payloads, contact details, URLs, or the raw database exception.
export function checkoutErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string" &&
      /^[A-Z0-9_]{1,24}$/.test(error.code)) return error.code;
  return "unknown";
}

export type CheckoutQueueMessage = { body: unknown; ack(): void; retry(options?: {delaySeconds:number}): void };
export async function consumeCheckoutMessages(messages: CheckoutQueueMessage[], persist: (body: unknown) => Promise<void>, onError: (code: string) => void) {
  for (const message of messages) {
    try {
      await persist(message.body);
      message.ack();
    } catch (error) {
      onError(checkoutErrorCode(error));
      message.retry({ delaySeconds: 30 });
    }
  }
}
