import type { ActionFunctionArgs } from "react-router";

/**
 * Legacy Shopify App Proxy endpoint kept as a harmless no-op after removing
 * storefront WhatsApp consent gating.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: { "cache-control": "no-store" } },
    );
  }
  return Response.json(
    { ok: true, consentRemoved: true },
    { status: 200, headers: { "cache-control": "no-store" } },
  );
};
