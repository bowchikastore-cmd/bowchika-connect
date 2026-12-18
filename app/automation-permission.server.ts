import type { Prisma, PrismaClient } from "@prisma/client";
import {
  normalizeOrderPhoneCandidate,
  type OrderPermissionSignal,
  type StoredTransactionalPermission,
} from "./automation-context";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

type Db = PrismaClient | Prisma.TransactionClient;

export type RecordPermissionInput = {
  shop: string;
  phoneNumber: string;
  customerId?: string | null;
  orderId?: string | null;
  source: string;
  evidence?: string | null;
  grantedAt?: Date | null;
};

export async function recordTransactionalPermission(db: Db, input: RecordPermissionInput) {
  const phoneNumber = normalizeOrderPhoneCandidate(input.phoneNumber, "India", "INR");
  if (!phoneNumber) return null;
  const grantedAt = input.grantedAt ?? new Date();

  const [existing, suppression] = await Promise.all([
    db.whatsAppTransactionalPermission.findUnique({
      where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
    }),
    db.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
      select: { lastOptOutAt: true },
    }),
  ]);

  // Never override a more recent opt-out or revocation with an older grant event.
  if (suppression && suppression.lastOptOutAt.getTime() >= grantedAt.getTime()) {
    return existing;
  }
  if (existing?.revokedAt && existing.revokedAt.getTime() >= grantedAt.getTime()) {
    return existing;
  }
  if (existing && !existing.revokedAt && existing.grantedAt.getTime() >= grantedAt.getTime()) {
    if ((input.orderId && !existing.orderId) || (input.customerId && !existing.customerId)) {
      return db.whatsAppTransactionalPermission.update({
        where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
        data: {
          orderId: existing.orderId ?? input.orderId ?? null,
          customerId: existing.customerId ?? input.customerId ?? null,
        },
      });
    }
    return existing;
  }

  return db.whatsAppTransactionalPermission.upsert({
    where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
    create: {
      shop: input.shop,
      phoneNumber,
      customerId: input.customerId ?? null,
      orderId: input.orderId ?? null,
      source: input.source,
      evidence: input.evidence?.slice(0, 120) ?? null,
      grantedAt,
      revokedAt: null,
    },
    update: {
      customerId: input.customerId ?? existing?.customerId ?? null,
      orderId: input.orderId ?? existing?.orderId ?? null,
      source: input.source,
      evidence: input.evidence?.slice(0, 120) ?? existing?.evidence ?? null,
      grantedAt,
      revokedAt: null,
    },
  });
}

export async function revokeTransactionalPermission(
  db: Db,
  input: {
    shop: string;
    phoneNumber: string;
    customerId?: string | null;
    orderId?: string | null;
    source: string;
    evidence?: string | null;
    revokedAt?: Date | null;
  },
) {
  const phoneNumber = normalizeOrderPhoneCandidate(input.phoneNumber, "India", "INR");
  if (!phoneNumber) return null;
  const revokedAt = input.revokedAt ?? new Date();
  const existing = await db.whatsAppTransactionalPermission.findUnique({
    where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
  });

  if (existing && existing.grantedAt.getTime() > revokedAt.getTime()) {
    return existing;
  }
  if (existing?.revokedAt && existing.revokedAt.getTime() >= revokedAt.getTime()) {
    return existing;
  }

  return db.whatsAppTransactionalPermission.upsert({
    where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
    create: {
      shop: input.shop,
      phoneNumber,
      customerId: input.customerId ?? null,
      orderId: input.orderId ?? null,
      source: input.source,
      evidence: input.evidence?.slice(0, 120) ?? null,
      grantedAt: revokedAt,
      revokedAt,
    },
    update: {
      revokedAt,
      source: input.source,
      evidence: input.evidence?.slice(0, 120) ?? existing?.evidence ?? null,
    },
  });
}

export async function syncOrderPermissionFromSignals(
  db: Db,
  input: {
    shop: string;
    phoneNumber: string | null | undefined;
    customerId?: string | null;
    orderId?: string | null;
    signal: OrderPermissionSignal | null | undefined;
    eventAt?: Date | null;
  },
) {
  if (!input.phoneNumber || !input.signal || input.signal.status === "NONE") return null;
  const effectiveAt = input.signal.at ?? input.eventAt ?? null;
  if (input.signal.status === "DENIED" || input.signal.status === "UNSUBSCRIBED") {
    return revokeTransactionalPermission(db, {
      shop: input.shop,
      phoneNumber: input.phoneNumber,
      customerId: input.customerId,
      orderId: input.orderId,
      source: input.signal.source ?? "ORDER_DENIED",
      evidence: input.signal.evidence,
      revokedAt: effectiveAt ?? new Date(),
    });
  }
  // Never invent a current timestamp when syncing a grant that lacked a concrete event/order timestamp;
  // an epoch timestamp (1970-01-01) lets first-time grants save while never overriding newer revocations.
  const grantedAt = effectiveAt ?? new Date(0);
  return recordTransactionalPermission(db, {
    shop: input.shop,
    phoneNumber: input.phoneNumber,
    customerId: input.customerId,
    orderId: input.orderId,
    source: input.signal.source ?? "ORDER_PERMISSION",
    evidence: input.signal.evidence,
    grantedAt,
  });
}

export async function readTransactionalPermissionState(
  db: Db,
  shop: string,
  phoneNumber: string | null | undefined,
): Promise<{
  transactionalPermission: StoredTransactionalPermission | null;
  suppression: { lastOptOutAt: Date } | null;
}> {
  const normalized = normalizeOrderPhoneCandidate(phoneNumber, "India", "INR");
  if (!normalized) return { transactionalPermission: null, suppression: null };
  const [perm, suppression] = await Promise.all([
    db.whatsAppTransactionalPermission.findUnique({
      where: { shop_phoneNumber: { shop, phoneNumber: normalized } },
      select: { grantedAt: true, revokedAt: true, source: true, evidence: true },
    }),
    db.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop, phoneNumber: normalized } },
      select: { lastOptOutAt: true },
    }),
  ]);
  return {
    transactionalPermission: perm,
    suppression,
  };
}

export type ProxyConsentDeps = {
  db: Db;
  lookupCustomerPhones: (shop: string, customerGid: string) => Promise<Set<string>>;
};

export async function processVerifiedAppProxyConsent(
  input: {
    shop: string;
    loggedInCustomerId: string | null | undefined;
    body: unknown;
  },
  deps: ProxyConsentDeps,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const shop = input.shop.trim();
  const loggedInId = input.loggedInCustomerId?.trim() ?? "";
  if (!shop) {
    return { status: 401, payload: { error: "Unauthorized shop proxy session" } };
  }
  if (!/^[1-9]\d{0,30}$/.test(loggedInId)) {
    return {
      status: 401,
      payload: {
        error: "Signed-in Shopify customer is required to update phone permission directly. Guest buyers record opt-in via cart/checkout attributes.",
      },
    };
  }
  if (!isRecord(input.body)) {
    return { status: 400, payload: { error: "Invalid payload" } };
  }

  const rawPhone = typeof input.body.phoneNumber === "string"
    ? input.body.phoneNumber
    : typeof input.body.phone === "string"
      ? input.body.phone
      : "";
  const country = typeof input.body.country === "string" ? input.body.country : "IN";
  const phoneNumber = normalizeOrderPhoneCandidate(rawPhone, country, "INR");
  if (!phoneNumber) {
    return { status: 400, payload: { error: "Invalid customer phone number" } };
  }

  const consent = input.body.consent;
  if (typeof consent !== "boolean") {
    return { status: 400, payload: { error: "Explicit consent boolean is required" } };
  }

  const customerGid = `gid://shopify/Customer/${loggedInId}`;
  if (typeof input.body.customerId === "string" && input.body.customerId !== customerGid) {
    return { status: 403, payload: { error: "Customer identifier does not match signed-in Shopify session" } };
  }

  const verifiedPhones = await deps.lookupCustomerPhones(shop, customerGid);
  if (!verifiedPhones.has(phoneNumber)) {
    return {
      status: 403,
      payload: { error: "Submitted phone number does not belong to the signed-in Shopify customer account" },
    };
  }

  const source = input.body.channel === "fastrr" ? "FASTRR_CHECKOUT_CONSENT" : "STOREFRONT_CHECKOUT_OPT_IN";
  const orderId = typeof input.body.orderId === "string" && /^gid:\/\/shopify\/Order\/[1-9]\d{0,30}$/.test(input.body.orderId)
    ? input.body.orderId
    : null;

  if (consent) {
    await recordTransactionalPermission(deps.db, {
      shop,
      phoneNumber,
      customerId: customerGid,
      orderId,
      source,
      evidence: `proxy:${source.toLowerCase()}:verified_customer`,
      grantedAt: new Date(),
    });
  } else {
    await revokeTransactionalPermission(deps.db, {
      shop,
      phoneNumber,
      customerId: customerGid,
      orderId,
      source,
      evidence: "proxy:revoked:verified_customer",
      revokedAt: new Date(),
    });
  }

  return {
    status: 200,
    payload: { ok: true, phoneNumber, granted: consent },
  };
}
