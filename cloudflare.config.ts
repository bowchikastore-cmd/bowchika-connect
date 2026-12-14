import { bindings, defineConfig, triggers } from "cf/config";

const stagingHyperdriveId = process.env.BOWCHIKA_STAGING_HYPERDRIVE_ID?.trim();
const probeQueue = process.env.BOWCHIKA_DEV_QUEUE_NAME?.trim();

// Isolated deployment for testing the existing app on Workers.
export default defineConfig({
  worker: {
    name: "bowchika-connect-staging",
    entrypoint: "./workers/app.ts",
    compatibilityDate: "2026-12-11",
    compatibilityFlags: ["nodejs_compat"],
    ...(probeQueue ? {triggers:[triggers.scheduled({schedule:"*/15 * * * *"}),triggers.queue({name:probeQueue,maxBatchSize:1,maxBatchTimeout:1,maxConcurrency:1,maxRetries:2,retryDelay:60})]} : {}),
    env: {
      ...(probeQueue?{BOWCHIKA_JOB_QUEUE:bindings.queue({name:probeQueue})}:{}),
      BOWCHIKA_SCHEDULER_MODE:bindings.text(probeQueue?"probe":"off"),
      BOWCHIKA_SENDER_ENGINE:bindings.text("cloudflare"),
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
