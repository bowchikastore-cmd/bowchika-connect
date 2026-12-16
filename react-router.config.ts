import type { Config } from "@react-router/dev/config";

// Render terminates TLS at its proxy, while the embedded browser submits its
// public HTTPS origin. Allow only the known application hosts and Shopify's
// Admin host. Signed Shopify session authentication remains mandatory.
export default {
  allowedActionOrigins: [
    "bowchika-connect.onrender.com",
    "bowchika-connect-dev.bowchika-global.workers.dev",
    "bowchika-connect-live.bowchika-global.workers.dev",
    "admin.shopify.com",
  ],
} satisfies Config;
