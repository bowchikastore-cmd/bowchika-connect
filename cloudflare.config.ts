import { bindings, defineConfig } from "cf/config";

// An isolated runtime probe. The dummy Shopify credentials and hard stop are deliberate.
export default defineConfig({
  worker: {
    name: "bowchika-connect-compatibility",
    entrypoint: "./workers/app.ts",
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      SHOPIFY_APP_URL: bindings.text("https://staging.example.invalid"),
      SHOPIFY_API_KEY: bindings.text("cf-test-placeholder"),
      SHOPIFY_API_SECRET: bindings.text("cf-test-placeholder-secret"),
      SCOPES: bindings.text("read_customers,read_orders"),
      WHATSAPP_EMERGENCY_STOP: bindings.text("true"),
      WHATSAPP_CAMPAIGN_SENDING_ENABLED: bindings.text("false"),
      WHATSAPP_INBOX_SENDING_ENABLED: bindings.text("false"),
    },
  },
});
