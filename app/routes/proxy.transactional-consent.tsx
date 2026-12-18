import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { normalizeOrderPhoneCandidate } from "../automation-context";
import {
  recordTransactionalPermission,
  revokeTransactionalPermission,
} from "../automation-permission.server";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Signed Shopify App Proxy endpoint for storefront cart and Fastrr checkout
 * widgets to record or revoke explicit order-communication permission independently
 * of Shopify marketing consent, including for guest and first-time buyers.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { "cache-control": "no-store" } });
  }
  const { session } = await authenticate.public.appProxy(request);
  const shop = session?.shop ?? "";
  if (!shop) {
    return Response.json({ error: "Unauthorized shop proxy session" }, { status: 401, headers: { "cache-control": "no-store" } });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: { "cache-control": "no-store" } });
  }
  if (!isRecord(body)) {
    return Response.json({ error: "Invalid payload" }, { status: 400, headers: { "cache-control": "no-store" } });
  }

  const rawPhone = typeof body.phoneNumber === "string"
    ? body.phoneNumber
    : typeof body.phone === "string"
      ? body.phone
      : "";
  const country = typeof body.country === "string" ? body.country : "IN";
  const phoneNumber = normalizeOrderPhoneCandidate(rawPhone, country, "INR");
  if (!phoneNumber) {
    return Response.json({ error: "Invalid customer phone number" }, { status: 400, headers: { "cache-control": "no-store" } });
  }

  const consent = body.consent;
  if (typeof consent !== "boolean") {
    return Response.json({ error: "Explicit consent boolean is required" }, { status: 400, headers: { "cache-control": "no-store" } });
  }

  const source = body.channel === "fastrr" ? "FASTRR_CHECKOUT_CONSENT" : "STOREFRONT_CHECKOUT_OPT_IN";
  const customerId = typeof body.customerId === "string" && body.customerId.startsWith("gid://shopify/Customer/")
    ? body.customerId
    : null;
  const orderId = typeof body.orderId === "string" && body.orderId.startsWith("gid://shopify/Order/")
    ? body.orderId
    : null;

  if (consent) {
    await recordTransactionalPermission(prisma, {
      shop,
      phoneNumber,
      customerId,
      orderId,
      source,
      evidence: `proxy:${source.toLowerCase()}`,
    });
  } else {
    await revokeTransactionalPermission(prisma, {
      shop,
      phoneNumber,
      customerId,
      orderId,
      source,
      evidence: "proxy:revoked",
    });
  }

  return Response.json(
    { ok: true, phoneNumber, granted: consent },
    { headers: { "cache-control": "no-store" } },
  );
};
