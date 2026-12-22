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

  const [existing, suppression, customerRevoked] = await Promise.all([
    db.whatsAppTransactionalPermission.findUnique({
      where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
    }),
    db.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
      select: { lastOptOutAt: true },
    }),
    input.customerId
      ? db.whatsAppTransactionalPermission.findFirst({
          where: { shop: input.shop, customerId: input.customerId, revokedAt: { not: null } },
          orderBy: { revokedAt: "desc" },
          select: { revokedAt: true },
        })
      : Promise.resolve(null),
  ]);

  // Never override a more recent opt-out or revocation with an older grant event.
  if (suppression && suppression.lastOptOutAt.getTime() >= grantedAt.getTime()) {
    return existing;
  }
  if (existing?.revokedAt && existing.revokedAt.getTime() >= grantedAt.getTime()) {
    return existing;
  }
  if (customerRevoked?.revokedAt && customerRevoked.revokedAt.getTime() >= grantedAt.getTime()) {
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
  if (input.signal.status === "DENIED") {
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
  if (input.signal.status === "UNSUBSCRIBED") {
    // Shopify marketing UNSUBSCRIBED is separate from transactional order-update permission.
    // Inbound STOP and explicit order denials revoke both; marketing opt-out must not erase
    // a separately verified transactional grant.
    return null;
  }
  // Never invent a current timestamp when syncing a grant that lacked a concrete event/order timestamp;
  // an epoch timestamp (1970-01-01) lets first-time grants save while never overriding newer revocations.
  const grantedAt = input.signal.at ?? new Date(0);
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
  customerId?: string | null,
): Promise<{
  transactionalPermission: StoredTransactionalPermission | null;
  suppression: { lastOptOutAt: Date } | null;
}> {
  const normalized = normalizeOrderPhoneCandidate(phoneNumber, "India", "INR");
  if (!normalized && !customerId) return { transactionalPermission: null, suppression: null };
  const [perm, suppression, customerRevoked] = await Promise.all([
    normalized
      ? db.whatsAppTransactionalPermission.findUnique({
          where: { shop_phoneNumber: { shop, phoneNumber: normalized } },
          select: { grantedAt: true, revokedAt: true, source: true, evidence: true },
        })
      : Promise.resolve(null),
    normalized
      ? db.whatsAppContactSuppression.findUnique({
          where: { shop_phoneNumber: { shop, phoneNumber: normalized } },
          select: { lastOptOutAt: true },
        })
      : Promise.resolve(null),
    customerId
      ? db.whatsAppTransactionalPermission.findFirst({
          where: { shop, customerId, revokedAt: { not: null } },
          orderBy: { revokedAt: "desc" },
          select: { grantedAt: true, revokedAt: true, source: true, evidence: true },
        })
      : Promise.resolve(null),
  ]);

  let transactionalPermission: StoredTransactionalPermission | null = perm;
  if (customerRevoked?.revokedAt) {
    if (!transactionalPermission) {
      transactionalPermission = customerRevoked;
    } else if (
      !transactionalPermission.revokedAt ||
      customerRevoked.revokedAt > transactionalPermission.revokedAt
    ) {
      transactionalPermission = {
        ...transactionalPermission,
        revokedAt: customerRevoked.revokedAt,
        source: customerRevoked.source ?? transactionalPermission.source,
        evidence: customerRevoked.evidence ?? transactionalPermission.evidence,
      };
    }
  }

  return {
    transactionalPermission,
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
    ? input.body.phoneNumber.trim()
    : typeof input.body.phone === "string"
      ? input.body.phone.trim()
      : "";
  const country = typeof input.body.country === "string" ? input.body.country : "IN";
  const consent = input.body.consent;
  if (typeof consent !== "boolean") {
    return { status: 400, payload: { error: "Explicit consent boolean is required" } };
  }

  const customerGid = `gid://shopify/Customer/${loggedInId}`;
  if (typeof input.body.customerId === "string" && input.body.customerId !== customerGid) {
    return { status: 403, payload: { error: "Customer identifier does not match signed-in Shopify session" } };
  }

  const now = new Date();
  let effectiveAt = now;
  if (typeof input.body.revokedAt === "string" && !consent) {
    const parsedRevoked = new Date(input.body.revokedAt);
    if (Number.isFinite(parsedRevoked.getTime()) && parsedRevoked.getTime() <= now.getTime() + 60_000) {
      effectiveAt = parsedRevoked;
    }
  }

  const cartToken =
    typeof input.body.cartToken === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(input.body.cartToken.trim())
      ? input.body.cartToken.trim()
      : null;

  const verifiedPhones = await deps.lookupCustomerPhones(shop, customerGid);

  // When a signed-in buyer revokes consent without submitting an inline cart phone (e.g. cart drawer
  // direct checkout link fallback during a /cart/update.js outage), fail closed across all verified
  // phones for that customer AND record a customer-scoped sentinel in case a new phone is entered at checkout.
  if (!consent && !rawPhone) {
    const targets = [...verifiedPhones];
    const source = "STOREFRONT_CHECKOUT_REVOCATION";
    const evidence = cartToken
      ? `proxy:revoked:verified_customer:${cartToken}`
      : "proxy:revoked:verified_customer";
    for (const phone of targets) {
      await revokeTransactionalPermission(deps.db, {
        shop,
        phoneNumber: phone,
        customerId: customerGid,
        source,
        evidence,
        revokedAt: effectiveAt,
      });
    }
    const sentinelPhone = `customer:${customerGid}`;
    await deps.db.whatsAppTransactionalPermission.upsert({
      where: { shop_phoneNumber: { shop, phoneNumber: sentinelPhone } },
      create: {
        shop,
        phoneNumber: sentinelPhone,
        customerId: customerGid,
        source,
        evidence,
        grantedAt: effectiveAt,
        revokedAt: effectiveAt,
      },
      update: {
        customerId: customerGid,
        source,
        evidence,
        revokedAt: effectiveAt,
      },
    });
    return {
      status: 200,
      payload: { ok: true, revokedPhones: targets, customerId: customerGid, granted: false },
    };
  }

  const phoneNumber = normalizeOrderPhoneCandidate(rawPhone, country, "INR");
  if (!phoneNumber) {
    return { status: 400, payload: { error: "Invalid customer phone number" } };
  }

  if (!verifiedPhones.has(phoneNumber)) {
    return {
      status: 403,
      payload: { error: "Submitted phone number does not belong to the signed-in Shopify customer account" },
    };
  }

  const source = "STOREFRONT_CHECKOUT_OPT_IN";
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
      grantedAt: now,
    });
  } else {
    await revokeTransactionalPermission(deps.db, {
      shop,
      phoneNumber,
      customerId: customerGid,
      orderId,
      source,
      evidence: "proxy:revoked:verified_customer",
      revokedAt: effectiveAt,
    });
  }

  return {
    status: 200,
    payload: { ok: true, phoneNumber, granted: consent },
  };
}
