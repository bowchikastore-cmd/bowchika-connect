import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import prisma from "./db.server.ts";
import { captureFastrrWebhook } from "./fastrr-webhook.server.ts";
import { loadFastrrRecoveryContract, normalizeFastrrAbandonment } from "./fastrr-recovery-contract.server.ts";
import { excludeFastrrCart, parseRecoveryPreviewTiming, reviewOneFastrrCart } from "./fastrr-recovery-preview.server.ts";

const shop = `fastrr-preview-${randomBytes(6).toString("hex")}.myshopify.com`;
const [abandonToken, realTimeToken, receiptKey] = Array.from({ length: 3 }, () => randomBytes(32).toString("hex"));
Object.assign(process.env, {
  FASTRR_WEBHOOK_SHOP: shop,
  FASTRR_ABANDON_CART_WEBHOOK_TOKEN: abandonToken,
  FASTRR_REAL_TIME_WEBHOOK_TOKEN: realTimeToken,
  FASTRR_WEBHOOK_RECEIPT_KEY: receiptKey,
});
const checkoutUrl = "https://checkout.example.invalid/?cart-resume-id=verification-123";
const rawContract = {
  version: "fixture-v1",
  checkoutId: "/cart_id",
  abandonedAt: "/fixture_abandoned_at",
  phone: "/phone_number",
  phoneCountryCode: "91",
  currency: "/currency",
  amount: "/total_price",
  amountUnit: "major",
  itemTitle: "/items/0/title",
  recovery: { kind: "url", field: "/checkout_url", origin: "https://checkout.example.invalid", path: "/", parameter: "cart-resume-id" },
};
const fixture = {
  cart_id: "local-cart-42",
  fixture_abandoned_at: "2026-01-01T04:00:00Z",
  checkout_url: checkoutUrl,
  phone_number: "+15550102030",
  items: [{ title: "Synthetic item" }],
  currency: "INR",
  total_price: "1599.50",
  billing_address: { street: "synthetic private address" },
  email: "fixture-privacy@example.invalid",
  otp: "784239",
};
const contract = loadFastrrRecoveryContract(JSON.stringify(rawContract));
assert.equal(contract.status, "ready");
const fakeReceipt = { id: "fixture-receipt", shop, receivedAt: new Date("2026-01-01T04:01:00Z"), key: Buffer.from(receiptKey, "hex") };
const expectedPhone = "+15550102030";

function post(payload, source = "ABANDON_CART") {
  const token = source === "ABANDON_CART" ? abandonToken : realTimeToken;
  return captureFastrrWebhook(new Request("https://example.invalid/webhooks/fastrr/abandon-cart", {
    method: "POST",
    headers: { "content-type": "application/json", "x-bowchika-webhook-token": token },
    body: JSON.stringify(payload),
  }), source);
}

try {
  assert.equal(loadFastrrRecoveryContract(JSON.stringify({ ...rawContract, phone: "/otp" })).status, "invalid");
  assert.equal(loadFastrrRecoveryContract(JSON.stringify({ ...rawContract, recovery: { ...rawContract.recovery, origin: "http://checkout.example.invalid" } })).status, "invalid");
  assert.equal(normalizeFastrrAbandonment({ ...fixture, fixture_abandoned_at: "2026-01-02T00:01:00Z" }, contract.contract, fakeReceipt), null);
  assert.equal(normalizeFastrrAbandonment({ ...fixture, cart_id: null }, contract.contract, fakeReceipt), null);
  const mapped = normalizeFastrrAbandonment(fixture, contract.contract, fakeReceipt);
  assert.equal(mapped.cartAmountMinor, 159950);
  assert.equal(mapped.recoveryUrl, checkoutUrl);
  assert.equal(mapped.recoveryLinkStatus, "VALIDATED");
  assert.equal(mapped.phoneNumber, expectedPhone);
  assert.equal(mapped.id.length, 64);
  assert.equal(normalizeFastrrAbandonment({ ...fixture, cart_id: "gid://shopify/Cart/opaque?key=abc" }, contract.contract, fakeReceipt).id.length, 64);
  assert.equal(normalizeFastrrAbandonment({ ...fixture, phone_number: "9000000000" }, contract.contract, fakeReceipt).phoneNumber, "+919000000000");
  for (const [badLink, reason] of [
    [null, "MISSING"],
    ["https://checkout.example.invalid.evil.invalid/?cart-resume-id=verification-123", "ORIGIN_MISMATCH"],
    ["https://checkout.example.invalid/a?cart-resume-id=verification-123", "PATH_MISMATCH"],
    [`${checkoutUrl}&next=https://example.invalid`, "UNEXPECTED_PARAMETERS"],
    [`${checkoutUrl}#fragment`, "INVALID_FORMAT"],
    [`${checkoutUrl}&cart-resume-id=second`, "INVALID_RESUME_ID"],
    ["https://user@checkout.example.invalid/?cart-resume-id=verification-123", "INVALID_FORMAT"],
  ]) {
    const rejected = normalizeFastrrAbandonment({ ...fixture, checkout_url: badLink }, contract.contract, fakeReceipt);
    assert.equal(rejected.recoveryUrl, null);
    assert.equal(rejected.recoveryLinkStatus, reason);
  }
  assert.ok(!JSON.stringify(mapped).includes(fixture.otp));
  assert.ok(!JSON.stringify(mapped).includes(fixture.email));
  assert.ok(!JSON.stringify(mapped).includes(fixture.billing_address.street));

  delete process.env.FASTRR_ABANDON_CONTRACT_JSON;
  assert.equal((await post(fixture)).status, 200);
  assert.equal(await prisma.fastrrAbandonedCheckout.count({ where: { shop } }), 0);
  process.env.FASTRR_ABANDON_CONTRACT_JSON = JSON.stringify(rawContract);
  assert.equal((await post(fixture, "REAL_TIME")).status, 200);
  assert.equal(await prisma.fastrrAbandonedCheckout.count({ where: { shop } }), 0);
  await prisma.fastrrRecoveryPreviewSettings.create({ data: { shop, firstMinutes: 15, secondMinutes: 45, thirdMinutes: 90 } });
  const incomplete = await post({ ...fixture, cart_id: null });
  assert.equal(incomplete.status, 200);
  assert.equal(await prisma.fastrrWebhookReceipt.count({ where: { shop, normalizationStatus: "CHECKOUT_ID_OR_TIME_UNAVAILABLE" } }), 1);
  const duplicates = await Promise.all(Array.from({ length: 8 }, () => post(fixture)));
  for (const duplicate of duplicates) assert.equal(duplicate.status, 200);
  assert.equal((await post({ ...fixture, fixture_abandoned_at: "2025-12-31T03:00:00Z", checkout_url: null })).status, 200);
  assert.equal(await prisma.fastrrWebhookReceipt.count({ where: { shop, recoveryLinkStatus: "MISSING" } }), 1);
  const checkout = await prisma.fastrrAbandonedCheckout.findUniqueOrThrow({ where: { id: mapped.id } });
  assert.equal(checkout.recoveryUrl, checkoutUrl);
  const steps = await prisma.fastrrRecoveryPreviewStep.findMany({ where: { shop }, orderBy: { step: "asc" } });
  assert.deepEqual(steps.map(({ dueAt, decision }) => [dueAt.toISOString(), decision]), [
    ["2026-01-01T04:15:00.000Z", "PENDING"], ["2026-01-01T04:45:00.000Z", "PENDING"], ["2026-01-01T05:30:00.000Z", "PENDING"],
  ]);
  assert.equal(await prisma.fastrrAbandonedCheckout.count({ where: { shop } }), 1);
  assert.equal((await prisma.fastrrWebhookReceipt.findUniqueOrThrow({ where: { id: checkout.receiptId } })).deliveries, 9);
  assert.equal(await reviewOneFastrrCart(`${shop}-different`, checkout.id), "not-found");
  assert.equal(await reviewOneFastrrCart(shop, checkout.id, new Date("2026-01-01T04:01:00Z")), "not-due");
  const after = new Date("2026-01-01T06:00:00Z");
  async function expectReview(reason) {
    assert.equal(await reviewOneFastrrCart(shop, checkout.id, after), "reviewed");
    const reviewed = await prisma.fastrrRecoveryPreviewStep.findMany({ where: { shop } });
    assert.equal(reviewed.length, 3);
    assert.ok(reviewed.every(step => step.reason === reason && step.reviewedAt?.getTime() === after.getTime()));
  }
  await expectReview("CONSENT_UNVERIFIED");
  await prisma.shopifyCustomerMirror.create({ data: {
    id: `local-${shop}`, shop, phone: expectedPhone, whatsappOptIn: true, whatsappConsentState: "SUBSCRIBED",
    whatsappConsentUpdatedAt: new Date("2025-12-31T23:00:00Z"),
  } });
  await expectReview("CHECKED_MIRROR");
  await prisma.whatsAppContactSuppression.create({ data: { shop, phoneNumber: expectedPhone } });
  await expectReview("SUPPRESSED");
  await prisma.whatsAppContactSuppression.deleteMany({ where: { shop } });
  await prisma.shopifyOrderMirror.create({ data: { id: `order-${shop}`, shop, orderName: "Synthetic order", customerPhone: expectedPhone, processedAt: new Date("2026-01-01T04:30:00Z") } });
  await expectReview("LATER_ORDER");
  assert.equal(await excludeFastrrCart(shop, checkout.id, after), true);
  await expectReview("EXCLUDED");
  assert.equal(await prisma.whatsAppMessage.count({ where: { shop } }), 0);

  const timing = new FormData();
  timing.set("firstMinutes", "45"); timing.set("secondMinutes", "45"); timing.set("thirdMinutes", "800");
  assert.equal(parseRecoveryPreviewTiming(timing), null);
  timing.set("secondMinutes", "55");
  assert.deepEqual(parseRecoveryPreviewTiming(timing), { firstMinutes: 45, secondMinutes: 55, thirdMinutes: 800 });
  console.log("Passed abandon-only intake, deduplication, recovery URL, timing, consent, purchase and exclusion tests.");
} finally {
  await prisma.fastrrAbandonedCheckout.deleteMany({ where: { shop } });
  await prisma.fastrrRecoveryPreviewSettings.deleteMany({ where: { shop } });
  await prisma.fastrrWebhookReceipt.deleteMany({ where: { shop } });
  await prisma.whatsAppContactSuppression.deleteMany({ where: { shop } });
  await prisma.shopifyOrderMirror.deleteMany({ where: { shop } });
  await prisma.shopifyCustomerMirror.deleteMany({ where: { shop } });
  await prisma.$disconnect();
}
