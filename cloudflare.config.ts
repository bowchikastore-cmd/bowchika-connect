import { bindings, defineConfig } from "cf/config";

const stagingHyperdriveId = process.env.BOWCHIKA_STAGING_HYPERDRIVE_ID?.trim();

// Isolated deployment for testing the existing app on Workers.
export default defineConfig({
  worker: {
    name: "bowchika-connect-staging",
    entrypoint: "./workers/app.ts",
    compatibilityDate: "2026-12-11",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      ...(stagingHyperdriveId ? { HYPERDRIVE: bindings.hyperdrive({ id: stagingHyperdriveId }) } : {}),
      SHOPIFY_APP_URL: bindings.text("https://bowchika-connect-staging.bowchika-global.workers.dev"),
      SHOPIFY_API_KEY: bindings.text("cf-test-placeholder"),
      SHOPIFY_API_SECRET: bindings.text("cf-test-placeholder-secret"),
      SCOPES: bindings.text("read_customers,read_orders"),
      WHATSAPP_EMERGENCY_STOP: bindings.text("true"),
      WHATSAPP_CAMPAIGN_SENDING_ENABLED: bindings.text("false"),
      WHATSAPP_INBOX_SENDING_ENABLED: bindings.text("false"),
      WHATSAPP_TEST_SENDING_ENABLED: bindings.text("false"),
    },
  },
});
