import { createHash } from "node:crypto";

export const devShop = "bowchika-connect-dev.myshopify.com";
export const requestKey = "dev-utility:phase1:20261215:v1";
export const ownerTestEnabled = (phone: string | null, env: NodeJS.ProcessEnv = process.env) =>
  !!phone && env.BOWCHIKA_DEV_SHOP === devShop && env.WHATSAPP_SHOP_DOMAIN === devShop &&
  env.SHOPIFY_APP_URL === "https://bowchika-connect-dev.bowchika-global.workers.dev" &&
  env.BOWCHIKA_SCHEDULER_MODE === "probe" && env.BOWCHIKA_SENDER_ENGINE === "cloudflare" &&
  env.WHATSAPP_EMERGENCY_STOP === "false" && env.WHATSAPP_TEST_SENDING_ENABLED === "true" &&
  env.WHATSAPP_CAMPAIGN_SENDING_ENABLED === "false" && env.WHATSAPP_INBOX_SENDING_ENABLED === "false" &&
  Date.now() < Math.min(Number(env.BOWCHIKA_DEV_PROBE_UNTIL), Date.parse("2026-12-15T11:20:00Z")) &&
  createHash("sha256").update(phone).digest("hex") === "b34eb67c869299b90311a7d76a49f87e74d656a2f50625a71d01b4c6018ab40d";

// No caller-supplied recipient, message, URL or template parameters.
export const ownerPayload = (phone: string) => ({
  messaging_product: "whatsapp",
  to: phone.slice(1),
  type: "template",
  template: {
    name: "confirm_email",
    language: {code: "en"},
    components: [{type: "body", parameters: [{type: "text", text: "Shubham (Bowchika V2 test)"}]}],
  },
});
