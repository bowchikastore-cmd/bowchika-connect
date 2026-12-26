import { bindings, defineConfig, triggers } from "cf/config";

// The existing isolated Hyperdrive config points to the migrated, empty Neon smoke database.
// Workers Builds supplies these variables; local and GitHub CI smoke checks remain unbound.
const hostedDevBuild = process.env.WORKERS_CI === "1" && process.env.WORKERS_CI_BRANCH === "feat/connect-v2-dev";
const isolatedHyperdriveId = "add99092e2474121ba8b48329a62d86d";
const devHyperdriveId = process.env.BOWCHIKA_DEV_HYPERDRIVE_ID?.trim() || (hostedDevBuild ? isolatedHyperdriveId : undefined);
if (devHyperdriveId && devHyperdriveId !== isolatedHyperdriveId) throw new Error("Dev must use the verified isolated Hyperdrive configuration.");
const devClientId = process.env.BOWCHIKA_DEV_SHOPIFY_CLIENT_ID?.trim();
// Shared identity must be explicitly enabled only for a store-specific Dev preview.
const existingAppId = "697f856bc22d1ade36e6686bdd1ef199";
const storePreview = process.env.BOWCHIKA_DEV_AUTH_MODE === "store-preview";
if (devClientId === existingAppId && (!hostedDevBuild || !storePreview || !devHyperdriveId)) throw new Error("Shared identity requires authorized hosted Dev preview.");
if (storePreview && devClientId !== existingAppId) throw new Error("Use the existing app identity.");
if (devClientId && !devHyperdriveId) throw new Error("Dev authentication requires a verified isolated Hyperdrive binding.");
if (devClientId && devClientId.length < 16) throw new Error("Invalid Dev Shopify client ID.");
// Only this dedicated Dev queue may receive synthetic scheduler probes.
const isolatedProbeQueue = "bowchika-connect-dev-probe";
const probeQueue = process.env.BOWCHIKA_DEV_QUEUE_NAME?.trim() || (hostedDevBuild ? isolatedProbeQueue : undefined);
if (probeQueue && probeQueue !== isolatedProbeQueue) throw new Error("Dev scheduler must use its isolated probe queue.");

// Isolated deployment for testing the existing app on Workers.
const devConfig = defineConfig({
  worker: {
    name: "bowchika-connect-dev",
    entrypoint: "./workers/app.ts",
    compatibilityDate: "2026-12-11",
    compatibilityFlags: ["nodejs_compat"],
    ...(hostedDevBuild ? { observability: { enabled: true } } : {}),
    ...(probeQueue ? {triggers:[triggers.scheduled({schedule:"*/2 * * * *"}),triggers.queue({name:probeQueue,maxBatchSize:1,maxBatchTimeout:1,maxConcurrency:1,maxRetries:2,retryDelay:60})]} : {}),
    env: {
      ...(probeQueue?{BOWCHIKA_JOB_QUEUE:bindings.queue({name:probeQueue})}:{}),
      BOWCHIKA_SCHEDULER_MODE:bindings.text(probeQueue?"probe":"off"),
      // A bounded acceptance window per hosted build, never an indefinitely running DB probe.
      BOWCHIKA_DEV_PROBE_UNTIL:bindings.text(hostedDevBuild ? String(Date.now()+60*60*1000) : "0"),
      BOWCHIKA_DEV_RELEASE:bindings.text(hostedDevBuild ? (process.env.WORKERS_CI_COMMIT_SHA || "unknown") : "local"),
      BOWCHIKA_SENDER_ENGINE:bindings.text("cloudflare"),
      ...(devHyperdriveId ? { HYPERDRIVE: bindings.hyperdrive({ id: devHyperdriveId }) } : {}),
      SHOPIFY_APP_URL: bindings.text("https://bowchika-connect-dev.bowchika-global.workers.dev"),
      SHOPIFY_API_KEY: bindings.text(devClientId || "cf-test-placeholder"),
      SHOPIFY_API_SECRET: devClientId ? bindings.secret() : bindings.text("cf-test-placeholder-secret"),
      SCOPES: bindings.text(devClientId ? "read_customers,read_orders,read_products,read_fulfillments" : "read_customers,read_orders"),
      BOWCHIKA_DEV_SHOP: bindings.text("bowchika-connect-dev.myshopify.com"),
      BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED: bindings.text(hostedDevBuild && storePreview ? "true" : "false"),
      ...(hostedDevBuild && storePreview ? {
        OWNER_FEED: bindings.hyperdrive({id:"deeafb3d67584dab81745e0eeffcdd4e"}),
        WHATSAPP_ACCESS_TOKEN: bindings.secret(),
        WHATSAPP_TEST_RECIPIENT_PHONE: bindings.secret(),
        META_APP_SECRET: bindings.secret(),
        WHATSAPP_WEBHOOK_VERIFY_TOKEN: bindings.secret(),
        WHATSAPP_SHOP_DOMAIN: bindings.text("bowchika-connect-dev.myshopify.com"),
        WHATSAPP_PHONE_NUMBER_ID: bindings.text(process.env.WHATSAPP_PHONE_NUMBER_ID || ""),
        WHATSAPP_BUSINESS_ACCOUNT_ID: bindings.text(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || ""),
        META_GRAPH_API_VERSION: bindings.text(process.env.META_GRAPH_API_VERSION || ""),
      } : {}),
      WHATSAPP_EMERGENCY_STOP: bindings.text("true"),
      WHATSAPP_CAMPAIGN_SENDING_ENABLED: bindings.text("false"),
      WHATSAPP_INBOX_SENDING_ENABLED: bindings.text("false"),
      WHATSAPP_TEST_SENDING_ENABLED: bindings.text("false"),
    },
  },
});

/** Production is opt-in, and the only hosted branch permitted to target the live Worker.
 * Its default is a hard stop; never activate sending merely by deploying code.
 */
const hostedProductionBuild= process.env.WORKERS_CI==="1" && process.env.WORKERS_CI_BRANCH==="feat/connect-cloudflare-production";
const productionActivated=process.env.BOWCHIKA_PRODUCTION_ACTIVATED==="true";
const productionConfig=defineConfig({
  worker:{
    name:"bowchika-connect-live",
    workersDev:true,
    previewUrls:false,
    entrypoint:"./workers/app.ts",
    compatibilityDate:"2026-12-11",
    compatibilityFlags:["nodejs_compat"],
    observability:{enabled:true},
    triggers:[triggers.scheduled({schedule:"* * * * *"}),triggers.queue({name:"bowchika-connect-live-dispatch",maxBatchSize:1,maxBatchTimeout:1,maxConcurrency:1,maxRetries:2,retryDelay:60}),triggers.queue({name:"bowchika-connect-live-checkouts",maxBatchSize:1,maxBatchTimeout:1,maxConcurrency:1,maxRetries:8,retryDelay:30,deadLetterQueue:"bowchika-connect-live-checkouts-dlq"})],
    env:{
      HYPERDRIVE:bindings.hyperdrive({id:"2d5456efec5e43078bbc60bdf1deb680"}),
      BOWCHIKA_JOB_QUEUE:bindings.queue({name:"bowchika-connect-live-dispatch"}),
      BOWCHIKA_CHECKOUT_QUEUE:bindings.queue({name:"bowchika-connect-live-checkouts"}),
      BOWCHIKA_PROD_SHOP:bindings.text("2dcdue-dq.myshopify.com"),
      BOWCHIKA_PROD_RELEASE:bindings.text(process.env.WORKERS_CI_COMMIT_SHA || "unknown"),
      BOWCHIKA_SENDER_ENGINE:bindings.text("cloudflare"),
      BOWCHIKA_SCHEDULER_MODE:bindings.text("dispatch"),
      BOWCHIKA_SYNC_ENABLED:bindings.text("true"),
      BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED:bindings.text("true"),
      BOWCHIKA_AUTOMATIONS_ENABLED:bindings.text("true"), // capability only; shop-level switch defaults OFF
      BOWCHIKA_PRESET_SETUP_ENABLED:bindings.text("true"),
      BOWCHIKA_PROD_PREFLIGHT_UNTIL:bindings.text(String(Date.now()+60*60*1000)),
      SHOPIFY_APP_URL:bindings.text("https://bowchika-connect-live.bowchika-global.workers.dev"),
      SHOPIFY_API_KEY:bindings.text(existingAppId),
      SHOPIFY_API_SECRET:bindings.secret(),
      SCOPES:bindings.text("read_all_orders,read_customers,read_files,read_orders,read_products,read_fulfillments"),
      WHATSAPP_SHOP_DOMAIN:bindings.text("2dcdue-dq.myshopify.com"),
      META_GRAPH_API_VERSION:bindings.text("v23.0"),
      WHATSAPP_BUSINESS_ACCOUNT_ID:bindings.text("30932442863036040"),
      WHATSAPP_PHONE_NUMBER_ID:bindings.text("728221907044272"),
      WHATSAPP_ACCESS_TOKEN:bindings.secret(),
      META_APP_SECRET:bindings.secret(),
      WHATSAPP_WEBHOOK_VERIFY_TOKEN:bindings.secret(),
      CAMPAIGN_WORKER_SECRET:bindings.secret(),
      WHATSAPP_EMERGENCY_STOP:bindings.text(productionActivated?"false":"true"),
      WHATSAPP_CAMPAIGN_SENDING_ENABLED:bindings.text("false"),
      WHATSAPP_INBOX_SENDING_ENABLED:bindings.text("false"),
      WHATSAPP_TEST_SENDING_ENABLED:bindings.text("false"),
    }
  }
});
export default hostedProductionBuild ? productionConfig : devConfig;
