import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { normalizeOrderPhoneCandidate } from "../automation-context";
import { processVerifiedAppProxyConsent } from "../automation-permission.server";

const PROXY_CUSTOMER_QUERY = `#graphql
query ProxyVerifyCustomerPhones($id: ID!) {
  customer(id: $id) {
    id
    defaultPhoneNumber {
      phoneNumber
    }
    defaultAddress {
      phone
      country
    }
    addresses(first: 10) {
      phone
      country
    }
    orders(first: 5, sortKey: PROCESSED_AT, reverse: true) {
      nodes {
        phone
        shippingAddress {
          phone
          country
        }
      }
    }
  }
}`;

/**
 * Signed Shopify App Proxy endpoint for authenticated storefront customers.
 * Rejects unauthenticated visitors and prevents submitting arbitrary phone numbers
 * not verified on the signed-in Shopify Customer record.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { "cache-control": "no-store" } });
  }
  const { session, admin } = await authenticate.public.appProxy(request);
  const shop = session?.shop ?? "";
  const url = new URL(request.url);
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: { "cache-control": "no-store" } });
  }

  const result = await processVerifiedAppProxyConsent(
    { shop, loggedInCustomerId, body },
    {
      db: prisma,
      lookupCustomerPhones: async (_shop, customerGid) => {
        if (!admin) return new Set();
        const res = await admin.graphql(PROXY_CUSTOMER_QUERY, { variables: { id: customerGid } });
        const json = (await res.json()) as {
          data?: {
            customer?: {
              defaultPhoneNumber?: { phoneNumber?: string | null } | null;
              defaultAddress?: { phone?: string | null; country?: string | null } | null;
              addresses?: Array<{ phone?: string | null; country?: string | null }> | null;
              orders?: {
                nodes?: Array<{
                  phone?: string | null;
                  shippingAddress?: { phone?: string | null; country?: string | null } | null;
                }> | null;
              } | null;
            } | null;
          };
        };
        const c = json.data?.customer;
        const owned = new Set<string>();
        const add = (raw: string | null | undefined, countryHint?: string | null) => {
          const norm = normalizeOrderPhoneCandidate(raw, countryHint ?? "IN", "INR");
          if (norm) owned.add(norm);
        };
        add(c?.defaultPhoneNumber?.phoneNumber);
        add(c?.defaultAddress?.phone, c?.defaultAddress?.country);
        for (const addr of c?.addresses ?? []) add(addr.phone, addr.country);
        for (const ord of c?.orders?.nodes ?? []) {
          add(ord.phone, ord.shippingAddress?.country);
          add(ord.shippingAddress?.phone, ord.shippingAddress?.country);
        }
        return owned;
      },
    },
  );

  return Response.json(result.payload, {
    status: result.status,
    headers: { "cache-control": "no-store" },
  });
};
