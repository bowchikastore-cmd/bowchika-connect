import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import prisma from "./db.server.ts";
import { action as realTime, loader as realTimeLoader } from "./routes/webhooks.fastrr.real-time.ts";
import { action as abandonCart } from "./routes/webhooks.fastrr.abandon-cart.ts";

const shop = `fastrr-test-${randomBytes(6).toString("hex")}.myshopify.com`;
const realTimeToken = randomBytes(32).toString("hex");
const abandonToken = randomBytes(32).toString("hex");
const receiptKey = randomBytes(32).toString("hex");
const requestUrl = "https://example.invalid/webhooks/fastrr/real-time";
const secretValue = "sensitive-synthetic-value@example.invalid";
const secretKey = "sensitive-synthetic-key@example.invalid";
const sample = JSON.stringify({
  syntheticFixture: ["1234567890", "https://example.invalid/?token=private-token", 12, false],
  [secretKey]: { password: secretValue, otp: "741928" },
});

function request(body, options = {}) {
  const { token = realTimeToken, headers, ...init } = options;
  return { request: new Request(requestUrl, {
    method: "POST",
    body,
    headers: { "content-type": "application/json; charset=utf-8", "x-bowchika-webhook-token": token, ...headers },
    ...init,
  }) };
}

try {
  delete process.env.FASTRR_WEBHOOK_SHOP;
  assert.equal((await realTime(request(sample))).status, 404);
  process.env.FASTRR_WEBHOOK_SHOP = shop;
  process.env.FASTRR_REAL_TIME_WEBHOOK_TOKEN = realTimeToken;
  process.env.FASTRR_ABANDON_CART_WEBHOOK_TOKEN = abandonToken;
  process.env.FASTRR_WEBHOOK_RECEIPT_KEY = receiptKey;

  const wrongMethod = await realTimeLoader({ request: new Request(requestUrl) });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
  assert.equal((await realTime(request(sample, { token: "" }))).status, 401);
  assert.equal((await abandonCart(request(sample))).status, 401);
  assert.equal((await realTime(request(sample, { headers: { "content-type": "text/plain" } }))).status, 415);
  assert.equal((await realTime(request(sample, { headers: { "content-length": "not-a-number" } }))).status, 400);
  assert.equal((await realTime(request('{"broken"'))).status, 400);
  assert.equal((await realTime(request('"string"'))).status, 400);
  assert.equal((await realTime(request(new Uint8Array([0xff, 0xfe])))).status, 400);
  assert.equal((await realTime(request(sample, { headers: { "content-length": "131073" } }))).status, 413);

  const chunk = new Uint8Array(64 * 1024);
  let streamCancelled = false;
  const oversized = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 3; i++) controller.enqueue(chunk);
    },
    cancel() {
      streamCancelled = true;
    },
  });
  assert.equal((await realTime(request(oversized, { duplex: "half" }))).status, 413);
  assert.equal(streamCancelled, true);
  assert.equal(await prisma.fastrrWebhookReceipt.count({ where: { shop } }), 0);

  const deliveries = await Promise.all(Array.from({ length: 12 }, () => realTime(request(sample))));
  for (const response of deliveries) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { received: true });
  }
  const receipt = await prisma.fastrrWebhookReceipt.findFirstOrThrow({ where: { shop } });
  assert.equal(receipt.source, "REAL_TIME");
  assert.equal(receipt.deliveries, 12);
  assert.equal(receipt.payloadBytes, Buffer.byteLength(sample));
  assert.ok(receipt.lastReceivedAt >= receipt.firstReceivedAt);
  const shape = JSON.parse(receipt.shapeJson);
  assert.equal(shape.type, "object");
  assert.equal(shape.fields[0].shape.type, "array");
  for (const excluded of ["syntheticFixture", secretKey, secretValue, "private-token", "741928", "1234567890", "password", "otp"]) {
    assert.ok(!receipt.shapeJson.includes(excluded));
  }

  assert.equal((await abandonCart(request(sample, { token: abandonToken }))).status, 200);
  process.env.FASTRR_REAL_TIME_WEBHOOK_TOKEN = randomBytes(32).toString("hex");
  assert.equal((await realTime(request(sample))).status, 401);
  assert.equal((await realTime(request(sample, { token: process.env.FASTRR_REAL_TIME_WEBHOOK_TOKEN }))).status, 200);
  assert.equal((await realTime(request("[{}]", { token: process.env.FASTRR_REAL_TIME_WEBHOOK_TOKEN }))).status, 200);
  const receipts = await prisma.fastrrWebhookReceipt.findMany({ where: { shop } });
  assert.equal(receipts.length, 3);
  assert.equal(receipts.find((row) => row.id === receipt.id).deliveries, 13);
  process.env.FASTRR_WEBHOOK_RECEIPT_KEY = abandonToken;
  assert.equal((await abandonCart(request(sample, { token: abandonToken }))).status, 404);
  console.log("Passed FASTRR capture checks with concurrent duplicates, redaction, and input validation.");
} finally {
  await prisma.fastrrWebhookReceipt.deleteMany({ where: { shop } });
  await prisma.$disconnect();
}
