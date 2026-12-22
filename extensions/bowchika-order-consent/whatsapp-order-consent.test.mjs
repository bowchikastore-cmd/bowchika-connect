import assert from "node:assert/strict";
import "./assets/whatsapp-order-consent.js";

const api = globalThis.BowchikaWhatsAppConsent;
assert.ok(api, "No-op global object should be defined");
assert.equal(api.removed, true, "Storefront consent script is disabled");
const controller = api.createConsentController();
assert.equal(controller.getState().removed, true);
assert.doesNotThrow(() => controller.destroy());

console.log("Passed storefront order-consent no-op extension test.");
