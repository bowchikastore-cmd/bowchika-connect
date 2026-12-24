import { Prisma, type PrismaClient } from "@prisma/client";
import { parseConditions, validateWorkflow, type TemplateDefinition } from "./automation-draft";
import { recordTransactionalPermission, revokeTransactionalPermission } from "./automation-permission.server";
import { normalizeE164Phone } from "./whatsapp-shared";
import {
  CHECKOUT_COLUMNS,
  type CheckoutColumnId,
  type CheckoutConsentBadge,
  type CheckoutManagerFilters,
} from "./abandoned-checkouts.shared";
import type { unauthenticated } from "./shopify.server";

export { CHECKOUT_COLUMNS, type CheckoutColumnId, type CheckoutConsentBadge, type CheckoutManagerFilters };

type Db = PrismaClient | Prisma.TransactionClient;
type Admin = Awaited<ReturnType<typeof unauthenticated.admin>>["admin"];

export type CartItemPreview = {
  title: string;
  quantity: number;
};

export function parseCheckoutLineItems(lineItemsJson: string | null | undefined): CartItemPreview[] {
  if (!lineItemsJson) return [];
  try {
    const parsed = JSON.parse(lineItemsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const rec = item as Record<string, unknown>;
        const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : "Item";
        const qtyRaw = Number(rec.quantity ?? 1);
        const quantity = Number.isFinite(qtyRaw) && qtyRaw > 0 ? Math.floor(qtyRaw) : 1;
        return { title, quantity };
      })
      .filter((v): v is CartItemPreview => v !== null);
  } catch {
    return [];
  }
}

export function parseIstDayBoundary(raw: string | undefined | null, endOfDay = false): Date | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const date = new Date(
    Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 999 : 0,
    ) - 330 * 60_000,
  );
  return Number.isFinite(date.getTime()) ? date : null;
}

export function csvEscapeCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

type ConsentContextInputs = {
  checkout: {
    id: string;
    customerId: string | null;
    customerPhone: string | null;
    customerEmail: string | null;
    completedAt: Date | null;
    expiredAt: Date | null;
    deletedAt: Date | null;
  };
  customer?: {
    id: string;
    whatsappOptIn: boolean;
    whatsappConsentState: string;
    whatsappConsentUpdatedAt: Date | null;
    whatsappConsentCollectedFrom: string | null;
    whatsappConsentOptInLevel: string | null;
    whatsappOptOutAt: Date | null;
  } | null;
  transactionalPermission?: {
    scope: string;
    source: string;
    evidence: string | null;
    grantedAt: Date;
    revokedAt: Date | null;
  } | null;
  suppression?: {
    reason: string;
    lastOptOutAt: Date;
  } | null;
};

export type CheckoutConsentSummary = {
  badge: CheckoutConsentBadge;
  marketingState: string;
  marketingOptIn: boolean;
  transactionalStatus: "GRANTED" | "REVOKED" | "SUPPRESSED" | "MISSING";
  suppressed: boolean;
  suppressionReason: string | null;
  suppressedAt: string | null;
  eligibleForWhatsAppRecovery: boolean;
  ineligibleReason: string | null;
  shopifyConsentUpdatedAt: string | null;
  transactionalGrantedAt: string | null;
  transactionalSource: string | null;
  transactionalEvidence: string | null;
};

export function classifyCheckoutConsent(input: ConsentContextInputs): CheckoutConsentSummary {
  const { checkout, customer, transactionalPermission, suppression } = input;
  const shopifyOptInAt =
    customer?.whatsappConsentState === "SUBSCRIBED" ? customer.whatsappConsentUpdatedAt : null;
  const suppressionActive = Boolean(
    suppression &&
      (!shopifyOptInAt || shopifyOptInAt.getTime() <= suppression.lastOptOutAt.getTime()),
  );
  const customerUnsubscribed = customer?.whatsappConsentState === "UNSUBSCRIBED";
  const txGrantedAt = transactionalPermission?.grantedAt ?? null;
  const txRevokedAt = transactionalPermission?.revokedAt ?? null;
  const txSuppressed = Boolean(
    suppression && (!txGrantedAt || suppression.lastOptOutAt.getTime() >= txGrantedAt.getTime()),
  );
  const txRevoked = Boolean(txRevokedAt && (!txGrantedAt || txRevokedAt.getTime() >= txGrantedAt.getTime()));
  const txAllowed = Boolean(txGrantedAt && !txRevoked && !txSuppressed);

  const transactionalStatus: CheckoutConsentSummary["transactionalStatus"] = txAllowed
    ? "GRANTED"
    : txSuppressed
      ? "SUPPRESSED"
      : txRevoked
        ? "REVOKED"
        : "MISSING";

  const marketingState = suppressionActive
    ? "SUPPRESSED"
    : customer?.whatsappConsentState ?? (checkout.customerId ? "NEVER_SUBSCRIBED" : "MISSING_CUSTOMER");
  const marketingOptIn = Boolean(
    !suppressionActive &&
      customer?.whatsappConsentState === "SUBSCRIBED" &&
      customer.whatsappOptIn,
  );

  const isOpen = !checkout.completedAt && !checkout.expiredAt && !checkout.deletedAt;
  let ineligibleReason: string | null = null;
  if (checkout.deletedAt) ineligibleReason = "Checkout data deleted";
  else if (checkout.completedAt) ineligibleReason = "Checkout already recovered/completed";
  else if (checkout.expiredAt) ineligibleReason = "Checkout expired by retention policy";
  else if (!checkout.customerPhone) ineligibleReason = "Missing customer phone";
  else if (suppressionActive) ineligibleReason = `Suppressed (${suppression?.reason ?? "OPT_OUT"})`;

  const eligibleForWhatsAppRecovery = Boolean(isOpen && checkout.customerPhone && !suppressionActive);

  let badge: CheckoutConsentBadge;
  if (suppressionActive || customerUnsubscribed || (transactionalStatus === "REVOKED" && !marketingOptIn)) {
    badge = "REVOKED_OR_OPTED_OUT";
  } else if (marketingOptIn) {
    badge = "MARKETING_SUBSCRIBED";
  } else if (transactionalStatus === "GRANTED") {
    badge = "TRANSACTIONAL_ONLY";
  } else {
    badge = "MISSING";
  }

  return {
    badge,
    marketingState,
    marketingOptIn,
    transactionalStatus,
    suppressed: suppressionActive,
    suppressionReason: suppressionActive ? suppression?.reason ?? null : null,
    suppressedAt: suppressionActive ? suppression?.lastOptOutAt.toISOString() ?? null : null,
    eligibleForWhatsAppRecovery,
    ineligibleReason,
    shopifyConsentUpdatedAt: customer?.whatsappConsentUpdatedAt?.toISOString() ?? null,
    transactionalGrantedAt: transactionalPermission?.grantedAt.toISOString() ?? null,
    transactionalSource: transactionalPermission?.source ?? null,
    transactionalEvidence: transactionalPermission?.evidence ?? null,
  };
}

const noPhone: Prisma.ShopifyAbandonedCheckoutMirrorWhereInput = {
  AND: [
    { OR: [{ customerPhone: null }, { customerPhone: "" }] },
    { OR: [{ shippingPhone: null }, { shippingPhone: "" }] },
    { OR: [{ billingPhone: null }, { billingPhone: "" }] },
  ],
};
const noContact: Prisma.ShopifyAbandonedCheckoutMirrorWhereInput = {
  AND: [noPhone, { OR: [{ customerEmail: null }, { customerEmail: "" }] }],
};
const hasPhone: Prisma.ShopifyAbandonedCheckoutMirrorWhereInput = {
  OR: [{ customerPhone: { gt: "" } }, { shippingPhone: { gt: "" } }, { billingPhone: { gt: "" } }],
};
const hasContact: Prisma.ShopifyAbandonedCheckoutMirrorWhereInput = {
  OR: [hasPhone, { customerEmail: { gt: "" } }],
};

export async function auditAbandonedCheckouts(db: Db, shop: string) {
  const baseActive = { shop, deletedAt: null };
  const [
    total,
    identifiable,
    anonymous,
    missingPhone,
    missingEmail,
    missingBoth,
    missingRecoveryUrl,
    openCount,
    recoveredCount,
    expiredCount,
    deletedCount,
    attributedRevenueAgg,
    unattributedCompletedAgg,
    bySourceRaw,
    byStageRaw,
    tokenGroups,
  ] = await Promise.all([
    db.shopifyAbandonedCheckoutMirror.count({ where: baseActive }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, AND: [hasContact] } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, AND: [noContact] } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, AND: [noPhone] } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, OR: [{ customerEmail: null }, { customerEmail: "" }] } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, AND: [noContact] } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, abandonedCheckoutUrl: null } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, completedAt: null, expiredAt: null } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, completedAt: { not: null } } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { ...baseActive, completedAt: null, expiredAt: { not: null } } }),
    db.shopifyAbandonedCheckoutMirror.count({ where: { shop, deletedAt: { not: null } } }),
    db.shopifyAbandonedCheckoutMirror.aggregate({
      where: { ...baseActive, completedAt: { not: null }, recoveredRevenue: { not: null } },
      _sum: { recoveredRevenue: true },
    }),
    db.shopifyAbandonedCheckoutMirror.aggregate({
      where: { ...baseActive, completedAt: { not: null }, recoveredRevenue: null },
      _sum: { totalPrice: true },
    }),
    db.shopifyAbandonedCheckoutMirror.groupBy({
      by: ["source"],
      where: baseActive,
      _count: { _all: true },
    }),
    db.shopifyAbandonedCheckoutMirror.groupBy({
      by: ["dropOffStage"],
      where: baseActive,
      _count: { _all: true },
    }),
    db.shopifyAbandonedCheckoutMirror.groupBy({
      by: ["checkoutToken"],
      where: { ...baseActive, checkoutToken: { not: null } },
      _count: { _all: true },
    }),
  ]);

  let eligibleForWhatsAppRecovery = 0;
  let suppressedCount = 0;
  let transactionalOnlyCount = 0;
  let missingMarketingConsentCount = 0;

  // Keyset-paginated chunked scan across ALL open identifiable checkouts with phone numbers so counts never omit records.
  type AuditChunkRow = {
    id: string;
    customerId: string | null;
    customerPhone: string | null;
    customerEmail: string | null;
    completedAt: Date | null;
    expiredAt: Date | null;
    deletedAt: Date | null;
  };
  let cursorId: string | null = null;
  const chunkSize = 500;
  for (;;) {
    const chunk: AuditChunkRow[] = await db.shopifyAbandonedCheckoutMirror.findMany({
      where: {
        ...baseActive,
        completedAt: null,
        expiredAt: null,
        customerPhone: { not: null },
        ...(cursorId ? { id: { gt: cursorId } } : {}),
      },
      orderBy: [{ id: "asc" }],
      take: chunkSize,
      select: {
        id: true,
        customerId: true,
        customerPhone: true,
        customerEmail: true,
        completedAt: true,
        expiredAt: true,
        deletedAt: true,
      },
    });
    if (!chunk.length) break;

    const customerIds = [...new Set(chunk.map((c) => c.customerId).filter((v): v is string => Boolean(v)))];
    const phones = [...new Set(chunk.map((c) => c.customerPhone).filter((v): v is string => Boolean(v)))];
    const [customers, suppressions, permissions] = await Promise.all([
      customerIds.length
        ? db.shopifyCustomerMirror.findMany({
            where: { shop, id: { in: customerIds } },
            select: {
              id: true,
              whatsappOptIn: true,
              whatsappConsentState: true,
              whatsappConsentUpdatedAt: true,
              whatsappConsentCollectedFrom: true,
              whatsappConsentOptInLevel: true,
              whatsappOptOutAt: true,
            },
          })
        : [],
      phones.length
        ? db.whatsAppContactSuppression.findMany({
            where: { shop, phoneNumber: { in: phones } },
            select: { phoneNumber: true, reason: true, lastOptOutAt: true },
          })
        : [],
      phones.length
        ? db.whatsAppTransactionalPermission.findMany({
            where: { shop, phoneNumber: { in: phones } },
            select: { phoneNumber: true, scope: true, source: true, evidence: true, grantedAt: true, revokedAt: true },
          })
        : [],
    ]);

    const custById = new Map(customers.map((c) => [c.id, c]));
    const suppByPhone = new Map(suppressions.map((s) => [s.phoneNumber, s]));
    const permByPhone = new Map(permissions.map((p) => [p.phoneNumber, p]));

    for (const row of chunk) {
      const summary = classifyCheckoutConsent({
        checkout: row,
        customer: row.customerId ? custById.get(row.customerId) ?? null : null,
        suppression: row.customerPhone ? suppByPhone.get(row.customerPhone) ?? null : null,
        transactionalPermission: row.customerPhone ? permByPhone.get(row.customerPhone) ?? null : null,
      });
      if (summary.eligibleForWhatsAppRecovery) eligibleForWhatsAppRecovery++;
      else missingMarketingConsentCount++;
      if (summary.badge === "REVOKED_OR_OPTED_OUT") suppressedCount++;
      else if (summary.badge === "TRANSACTIONAL_ONLY") transactionalOnlyCount++;
    }

    if (chunk.length < chunkSize) break;
    cursorId = chunk[chunk.length - 1].id;
  }

  const recoveredRevenue =
    Number(attributedRevenueAgg._sum.recoveredRevenue ?? 0) +
    Number(unattributedCompletedAgg._sum.totalPrice ?? 0);
  const duplicateCandidateTokens = tokenGroups.filter((g) => g._count._all > 1).length;

  return {
    total,
    identifiable,
    anonymous,
    missingPhone,
    missingEmail,
    missingBoth,
    missingRecoveryUrl,
    openCount,
    recoveredCount,
    expiredCount,
    deletedCount,
    recoveredRevenue,
    eligibleForWhatsAppRecovery,
    suppressedCount,
    transactionalOnlyCount,
    missingMarketingConsentCount,
    duplicateCandidateTokens,
    bySource: Object.fromEntries(bySourceRaw.map((g) => [g.source, g._count._all])),
    byStage: Object.fromEntries(byStageRaw.map((g) => [g.dropOffStage, g._count._all])),
  };
}

function buildCheckoutWhere(shop: string, filters: CheckoutManagerFilters): Prisma.ShopifyAbandonedCheckoutMirrorWhereInput {
  const from = parseIstDayBoundary(filters.dateFrom, false);
  const to = parseIstDayBoundary(filters.dateTo, true);
  const q = (filters.q ?? "").trim().slice(0, 120);
  const insensitive = process.env.DATABASE_URL?.startsWith("postgres") ? ({ mode: "insensitive" as const }) : {};
  const status = filters.status ?? "ALL";

  const andClauses: Prisma.ShopifyAbandonedCheckoutMirrorWhereInput[] = [];
  if (from || to) {
    andClauses.push({ abandonedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } });
  }
  if (status === "OPEN") {
    andClauses.push({ completedAt: null, expiredAt: null });
  } else if (status === "RECOVERED") {
    andClauses.push({ completedAt: { not: null } });
  } else if (status === "EXPIRED") {
    andClauses.push({ completedAt: null, expiredAt: { not: null } });
  }
  if (filters.source && filters.source !== "ALL") {
    andClauses.push({ source: filters.source });
  }
  if (filters.stage && filters.stage !== "ALL") {
    andClauses.push({ dropOffStage: filters.stage });
  }
  if (typeof filters.minAmount === "number" && Number.isFinite(filters.minAmount)) {
    andClauses.push({ totalPrice: { gte: filters.minAmount } });
  }
  if (typeof filters.maxAmount === "number" && Number.isFinite(filters.maxAmount)) {
    andClauses.push({ totalPrice: { lte: filters.maxAmount } });
  }
  if (filters.identifiable === "IDENTIFIABLE") {
    andClauses.push(hasContact);
  } else if (filters.identifiable === "PHONE") {
    andClauses.push(hasPhone);
  } else if (filters.identifiable === "ANONYMOUS") {
    andClauses.push({ AND: [noContact] });
  }
  if (q) {
    const match = { contains: q, ...insensitive };
    andClauses.push({
      OR: [
        { id: match },
        { checkoutToken: match },
        { customerName: match },
        { customerPhone: match },
        { customerEmail: match },
        { recoveryOrderId: match },
      ],
    });
  }

  return {
    shop,
    deletedAt: null,
    ...(andClauses.length ? { AND: andClauses } : {}),
  };
}

function buildCheckoutOrderBy(
  sortBy: CheckoutManagerFilters["sortBy"],
  sortDir: CheckoutManagerFilters["sortDir"],
): Prisma.ShopifyAbandonedCheckoutMirrorOrderByWithRelationInput[] {
  const dir = sortDir === "asc" ? "asc" : "desc";
  switch (sortBy) {
    case "totalPrice":
      return [{ totalPrice: dir }, { abandonedAt: "desc" }, { id: "desc" }];
    case "updatedAtShopify":
      return [{ updatedAtShopify: dir }, { abandonedAt: "desc" }, { id: "desc" }];
    case "completedAt":
      return [{ completedAt: dir }, { abandonedAt: "desc" }, { id: "desc" }];
    case "customerName":
      return [{ customerName: dir }, { abandonedAt: "desc" }, { id: "desc" }];
    case "abandonedAt":
    default:
      return [{ abandonedAt: dir }, { id: dir }];
  }
}

async function enrichCheckoutRows(
  db: Db,
  shop: string,
  rows: Array<{
    id: string;
    checkoutToken: string | null;
    customerId: string | null;
    customerEmail: string | null;
    customerPhone: string | null;
    customerName: string | null;
    shippingPhone: string | null;
    billingPhone: string | null;
    abandonedCheckoutUrl: string | null;
    totalPrice: number;
    currencyCode: string;
    lineItemsJson: string;
    completedAt: Date | null;
    createdAtShopify: Date | null;
    updatedAtShopify: Date | null;
    abandonedAt: Date;
    syncedAt: Date;
    source: string;
    dropOffStage: string;
    isIdentifiable: boolean;
    anonymousSession: boolean;
    recoveryOrderId: string | null;
    recoveredRevenue: number | null;
    recoveryAttributedAt: Date | null;
    lastEventAt: Date | null;
    expiredAt: Date | null;
    deletedAt: Date | null;
  }>,
) {
  if (!rows.length) return [];
  const customerIds = [...new Set(rows.map((r) => r.customerId).filter((v): v is string => Boolean(v)))];
  const phones = [...new Set(rows.map((r) => r.customerPhone).filter((v): v is string => Boolean(v)))];
  const checkoutIds = rows.map((r) => r.id);

  const [receipts, customers, suppressions, permissions, jobs] = await Promise.all([
    db.shopifyLifecycleReceipt.findMany({
      where: { shop, checkoutId: { in: checkoutIds }, topic: { in: ["CHECKOUTS_CREATE", "CHECKOUTS_UPDATE"] } },
      select: { checkoutId: true },
      distinct: ["checkoutId"],
    }),
    customerIds.length
      ? db.shopifyCustomerMirror.findMany({
          where: { shop, id: { in: customerIds } },
          select: {
            id: true,
            whatsappOptIn: true,
            whatsappConsentState: true,
            whatsappConsentUpdatedAt: true,
            whatsappConsentCollectedFrom: true,
            whatsappConsentOptInLevel: true,
            whatsappOptOutAt: true,
          },
        })
      : [],
    phones.length
      ? db.whatsAppContactSuppression.findMany({
          where: { shop, phoneNumber: { in: phones } },
          select: { phoneNumber: true, reason: true, lastOptOutAt: true },
        })
      : [],
    phones.length
      ? db.whatsAppTransactionalPermission.findMany({
          where: { shop, phoneNumber: { in: phones } },
          select: { phoneNumber: true, scope: true, source: true, evidence: true, grantedAt: true, revokedAt: true },
        })
      : [],
    db.automationTestJob.findMany({
      where: { shop, trigger: "ABANDONED_CHECKOUT", checkoutId: { in: checkoutIds } },
      select: { checkoutId: true, stepIndex: true, status: true, reason: true, mode: true },
      orderBy: [{ stepIndex: "asc" }, { createdAt: "desc" }],
    }),
  ]);

  const webhookIds = new Set(receipts.map((receipt) => receipt.checkoutId));
  const custById = new Map(customers.map((c) => [c.id, c]));
  const suppByPhone = new Map(suppressions.map((s) => [s.phoneNumber, s]));
  const permByPhone = new Map(permissions.map((p) => [p.phoneNumber, p]));
  const jobsByCheckout = new Map<string, typeof jobs>();
  for (const j of jobs) {
    if (!j.checkoutId) continue;
    const list = jobsByCheckout.get(j.checkoutId) ?? [];
    list.push(j);
    jobsByCheckout.set(j.checkoutId, list);
  }

  return rows.map((row) => {
    const consent = classifyCheckoutConsent({
      checkout: row,
      customer: row.customerId ? custById.get(row.customerId) ?? null : null,
      suppression: row.customerPhone ? suppByPhone.get(row.customerPhone) ?? null : null,
      transactionalPermission: row.customerPhone ? permByPhone.get(row.customerPhone) ?? null : null,
    });
    const rowJobs = jobsByCheckout.get(row.id) ?? [];
    const statusLabel = row.completedAt ? "RECOVERED" : row.expiredAt ? "EXPIRED" : "OPEN";
    return {
      ...row,
      webhookReceived: webhookIds.has(row.id),
      statusLabel,
      items: parseCheckoutLineItems(row.lineItemsJson),
      consent,
      automationSummary: {
        totalSteps: rowJobs.length,
        queued: rowJobs.filter((j) => j.status === "QUEUED").length,
        sent: rowJobs.filter((j) => j.status === "SENT").length,
        cancelled: rowJobs.filter((j) => j.status === "CANCELLED").length,
        skipped: rowJobs.filter((j) => j.status === "SKIPPED").length,
        simulated: rowJobs.filter((j) => j.status === "SIMULATED").length,
        lastReason: rowJobs.find((j) => j.reason)?.reason ?? null,
      },
    };
  });
}

function matchesConsentFilter(
  consent: CheckoutConsentSummary,
  filter: CheckoutManagerFilters["consent"],
): boolean {
  if (!filter || filter === "ALL") return true;
  if (filter === "ELIGIBLE_MARKETING") return consent.eligibleForWhatsAppRecovery;
  if (filter === "MARKETING_SUBSCRIBED") return consent.badge === "MARKETING_SUBSCRIBED";
  if (filter === "TRANSACTIONAL_ONLY") return consent.badge === "TRANSACTIONAL_ONLY";
  if (filter === "MISSING") return consent.badge === "MISSING";
  if (filter === "REVOKED_OR_OPTED_OUT") return consent.badge === "REVOKED_OR_OPTED_OUT";
  return true;
}

async function scanAllConsentFilteredCheckouts(
  db: Db,
  shop: string,
  filters: CheckoutManagerFilters,
  chunkSize = 250,
) {
  const where = buildCheckoutWhere(shop, filters);
  const orderBy = buildCheckoutOrderBy(filters.sortBy, filters.sortDir);
  const consentFilter = filters.consent ?? "ALL";
  const safeChunkSize = Math.max(1, Math.min(500, Math.floor(chunkSize)));
  const matched: Awaited<ReturnType<typeof enrichCheckoutRows>> = [];
  let cursorId: string | null = null;
  let scanned = 0;
  const hardCeiling = 50_000;

  type MirrorRow = Prisma.ShopifyAbandonedCheckoutMirrorGetPayload<object>;
  while (scanned < hardCeiling) {
    const chunk: MirrorRow[] = await db.shopifyAbandonedCheckoutMirror.findMany({
      where,
      orderBy,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      take: safeChunkSize,
    });
    if (!chunk.length) break;
    scanned += chunk.length;
    const enriched = await enrichCheckoutRows(db, shop, chunk);
    for (const item of enriched) {
      if (matchesConsentFilter(item.consent, consentFilter)) {
        matched.push(item);
      }
    }
    if (chunk.length < safeChunkSize) break;
    cursorId = chunk[chunk.length - 1].id;
  }

  return matched;
}

export async function listAbandonedCheckouts(
  db: Db,
  shop: string,
  filters: CheckoutManagerFilters & { _scanChunkSize?: number } = {},
) {
  const page = Math.max(1, Math.floor(filters.page ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.floor(filters.pageSize ?? 25)));
  const where = buildCheckoutWhere(shop, filters);
  const orderBy = buildCheckoutOrderBy(filters.sortBy, filters.sortDir);
  const consentFilter = filters.consent ?? "ALL";

  if (consentFilter === "ALL") {
    const [totalFiltered, rows] = await Promise.all([
      db.shopifyAbandonedCheckoutMirror.count({ where }),
      db.shopifyAbandonedCheckoutMirror.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    const items = await enrichCheckoutRows(db, shop, rows);
    return {
      items,
      totalFiltered,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(totalFiltered / pageSize)),
    };
  }

  const filtered = await scanAllConsentFilteredCheckouts(db, shop, filters, filters._scanChunkSize ?? 250);
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  return {
    items: filtered.slice(start, start + pageSize),
    totalFiltered: filtered.length,
    page: safePage,
    pageSize,
    totalPages,
  };
}

export async function getAbandonedCheckoutDetail(db: Db, shop: string, checkoutId: string) {
  const checkout = await db.shopifyAbandonedCheckoutMirror.findFirst({
    where: { shop, id: checkoutId, deletedAt: null },
  });
  if (!checkout) return null;

  const phone = checkout.customerPhone;
  const [customer, suppression, transactionalPermission, timeline, jobs, consentAudit, recoveryOrder] = await Promise.all([
    checkout.customerId
      ? db.shopifyCustomerMirror.findUnique({ where: { shop_id: { shop, id: checkout.customerId } } })
      : null,
    phone
      ? db.whatsAppContactSuppression.findUnique({ where: { shop_phoneNumber: { shop, phoneNumber: phone } } })
      : null,
    phone
      ? db.whatsAppTransactionalPermission.findUnique({ where: { shop_phoneNumber: { shop, phoneNumber: phone } } })
      : null,
    db.shopifyCheckoutHistoryEvent.findMany({
      where: { shop, checkoutId: checkout.id },
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
      take: 50,
    }),
    db.automationTestJob.findMany({
      where: {
        shop,
        trigger: "ABANDONED_CHECKOUT",
        OR: [{ checkoutId: checkout.id }, { eventKey: `ABANDONED_CHECKOUT:${checkout.id}` }],
      },
      orderBy: [{ stepIndex: "asc" }, { createdAt: "desc" }],
      take: 30,
    }),
    db.whatsAppConsentAuditEvent.findMany({
      where: {
        shop,
        OR: [
          { checkoutId: checkout.id },
          ...(checkout.customerId ? [{ customerId: checkout.customerId }] : []),
          ...(phone ? [{ phoneNumber: phone }] : []),
        ],
      },
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
      take: 50,
    }),
    checkout.recoveryOrderId
      ? db.shopifyOrderMirror.findUnique({
          where: { shop_id: { shop, id: checkout.recoveryOrderId } },
          select: { id: true, orderName: true, totalPrice: true, currencyCode: true, financialStatus: true, processedAt: true },
        })
      : null,
  ]);

  const messageIds = jobs.map((j) => j.messageId).filter((v): v is string => Boolean(v));
  const messages = messageIds.length
    ? await db.whatsAppMessage.findMany({
        where: { shop, id: { in: messageIds } },
        select: { id: true, whatsappMessageId: true, status: true, providerError: true, text: true, createdAt: true },
      })
    : [];
  const providerIds = messages.map((m) => m.whatsappMessageId).filter((v): v is string => Boolean(v));
  const statusEvents = providerIds.length
    ? await db.whatsAppMessageStatusEvent.findMany({
        where: { shop, whatsappMessageId: { in: providerIds } },
        orderBy: [{ eventAt: "asc" }],
      })
    : [];

  const msgById = new Map(messages.map((m) => [m.id, m]));
  const statusByProviderId = new Map<string, typeof statusEvents>();
  for (const ev of statusEvents) {
    const list = statusByProviderId.get(ev.whatsappMessageId) ?? [];
    list.push(ev);
    statusByProviderId.set(ev.whatsappMessageId, list);
  }

  const enrichedJobs = jobs.map((job) => {
    const msg = job.messageId ? msgById.get(job.messageId) ?? null : null;
    const providerEvents = msg?.whatsappMessageId ? statusByProviderId.get(msg.whatsappMessageId) ?? [] : [];
    const ts = (s: string) => providerEvents.find((e) => e.status === s)?.eventAt?.toISOString() ?? null;
    const providerStatus = msg?.status ?? null;
    const effectiveStatus =
      providerStatus && ["DELIVERED", "READ", "FAILED"].includes(providerStatus)
        ? providerStatus
        : job.status;
    return {
      ...job,
      dueAt: job.dueAt.toISOString(),
      finishedAt: job.finishedAt?.toISOString() ?? null,
      createdAt: job.createdAt.toISOString(),
      providerMessageId: msg?.whatsappMessageId ?? null,
      providerStatus,
      providerError: msg?.providerError ?? providerEvents.find((e) => e.status === "FAILED")?.providerError ?? null,
      effectiveStatus,
      sentAt: ts("SENT"),
      deliveredAt: ts("DELIVERED"),
      readAt: ts("READ"),
      failedAt: ts("FAILED"),
    };
  });

  const consent = classifyCheckoutConsent({
    checkout,
    customer,
    suppression,
    transactionalPermission,
  });

  return {
    checkout: {
      ...checkout,
      statusLabel: checkout.completedAt ? "RECOVERED" : checkout.expiredAt ? "EXPIRED" : "OPEN",
      items: parseCheckoutLineItems(checkout.lineItemsJson),
    },
    customer,
    consent,
    timeline,
    jobs: enrichedJobs,
    consentAudit,
    recoveryOrder,
  };
}

export async function exportAbandonedCheckoutsCsv(
  db: Db,
  shop: string,
  filters: CheckoutManagerFilters & { _scanChunkSize?: number },
  visibleColumns?: CheckoutColumnId[],
) {
  const items = await scanAllConsentFilteredCheckouts(db, shop, filters, filters._scanChunkSize ?? 250);
  const chosen = new Set<CheckoutColumnId>(
    visibleColumns?.length ? visibleColumns : CHECKOUT_COLUMNS.map((c) => c.id),
  );
  const headers: string[] = ["Checkout ID", "Token"];
  if (chosen.has("abandonedAt")) headers.push("Started (ISO)", "Last Activity (ISO)");
  if (chosen.has("customer")) headers.push("Customer Name", "Customer Phone", "Customer Email");
  if (chosen.has("items")) headers.push("Cart Items");
  if (chosen.has("totalPrice")) headers.push("Currency", "Cart Value");
  if (chosen.has("dropOffStage")) headers.push("Drop-off Stage");
  if (chosen.has("source")) headers.push("Source", "Shopify checkout webhook recorded");
  if (chosen.has("status")) headers.push("Status", "Recovery Order ID", "Recovered Revenue");
  if (chosen.has("consent")) headers.push("WhatsApp Consent Badge", "Marketing State", "Transactional Status", "Recovery Eligible", "Ineligible Reason");
  if (chosen.has("automation")) headers.push("Automation Steps Planned", "Steps Sent", "Steps Cancelled", "Steps Skipped", "Last Automation Reason");
  if (chosen.has("recoveryUrl")) headers.push("Recovery URL");

  const lines = [headers.map(csvEscapeCell).join(",")];
  for (const row of items) {
    const cells: unknown[] = [row.id, row.checkoutToken ?? ""];
    if (chosen.has("abandonedAt")) cells.push(row.createdAtShopify?.toISOString() ?? "", row.abandonedAt.toISOString());
    if (chosen.has("customer")) cells.push(row.customerName ?? "", row.customerPhone || row.shippingPhone || row.billingPhone || "", row.customerEmail ?? "");
    if (chosen.has("items")) cells.push(row.items.map((i) => `${i.title} x${i.quantity}`).join("; "));
    if (chosen.has("totalPrice")) cells.push(row.currencyCode, row.totalPrice.toFixed(2));
    if (chosen.has("dropOffStage")) cells.push(row.dropOffStage);
    if (chosen.has("source")) cells.push(row.source, row.webhookReceived ? "Yes" : "No");
    if (chosen.has("status")) {
      cells.push(
        row.statusLabel,
        row.recoveryOrderId ?? "",
        row.recoveredRevenue !== null ? row.recoveredRevenue.toFixed(2) : "",
      );
    }
    if (chosen.has("consent")) {
      cells.push(
        row.consent.badge,
        row.consent.marketingState,
        row.consent.transactionalStatus,
        row.consent.eligibleForWhatsAppRecovery ? "YES" : "NO",
        row.consent.ineligibleReason ?? "",
      );
    }
    if (chosen.has("automation")) {
      cells.push(
        row.automationSummary.totalSteps,
        row.automationSummary.sent,
        row.automationSummary.cancelled,
        row.automationSummary.skipped,
        row.automationSummary.lastReason ?? "",
      );
    }
    if (chosen.has("recoveryUrl")) cells.push(row.abandonedCheckoutUrl ?? "");
    lines.push(cells.map(csvEscapeCell).join(","));
  }
  return lines.join("\n");
}

const CUSTOMER_WHATSAPP_CONSENT_MUTATION = `#graphql
mutation BowchikaCustomerWhatsAppConsentUpdate($input: CustomerWhatsAppMarketingConsentUpdateInput!) {
  customerWhatsAppMarketingConsentUpdate(input: $input) {
    customerPhoneNumber {
      phoneNumber
      whatsAppMarketingConsent {
        state
        optInLevel
        updatedAt
      }
    }
    userErrors {
      field
      message
      code
    }
  }
}`;

async function syncShopifyMarketingConsent(
  admin: Admin | null | undefined,
  input: {
    customerId: string | null;
    phoneNumber: string;
    state: "SUBSCRIBED" | "UNSUBSCRIBED";
    occurredAt: Date;
  },
): Promise<{
  status: "SYNCED" | "SKIPPED_NO_CUSTOMER" | "SCOPE_REQUIRED" | "ERROR";
  error: string | null;
  state: string | null;
  confirmedAt: Date | null;
  optInLevel: string | null;
}> {
  if (!admin || !input.customerId) {
    return {
      status: "SKIPPED_NO_CUSTOMER",
      error: "No linked Shopify customer ID or Admin API client; marketing consent remains unconfirmed.",
      state: null,
      confirmedAt: null,
      optInLevel: null,
    };
  }
  try {
    const optInLevel = input.state === "SUBSCRIBED" ? "CONFIRMED_OPT_IN" : "UNKNOWN";
    const response = await admin.graphql(CUSTOMER_WHATSAPP_CONSENT_MUTATION, {
      variables: {
        input: {
          customerId: input.customerId,
          whatsAppMarketingConsent: {
            state: input.state,
            optInLevel,
            updatedAt: input.occurredAt.toISOString(),
          },
        },
      },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await response.json()) as {
      errors?: Array<{ message?: string; extensions?: { code?: string } }>;
      data?: {
        customerWhatsAppMarketingConsentUpdate?: {
          customerPhoneNumber?: {
            phoneNumber?: string | null;
            whatsAppMarketingConsent?: {
              state?: string | null;
              optInLevel?: string | null;
              updatedAt?: string | null;
            } | null;
          } | null;
          userErrors?: Array<{ message?: string; code?: string }>;
        } | null;
      };
    };

    const accessDenied = body.errors?.some(
      (e) => e.extensions?.code === "ACCESS_DENIED" || /access denied/i.test(e.message ?? ""),
    );
    if (accessDenied) {
      return {
        status: "SCOPE_REQUIRED",
        error: "Shopify denied customerWhatsAppMarketingConsentUpdate (write_customers scope required).",
        state: null,
        confirmedAt: null,
        optInLevel: null,
      };
    }
    const payload = body.data?.customerWhatsAppMarketingConsentUpdate;
    if (body.errors?.length || !payload) {
      return {
        status: "ERROR",
        error: body.errors?.[0]?.message ?? "Shopify WhatsApp marketing consent update failed.",
        state: null,
        confirmedAt: null,
        optInLevel: null,
      };
    }
    if (payload.userErrors?.length) {
      return {
        status: "ERROR",
        error: payload.userErrors.map((e) => e.message).filter(Boolean).join("; ") || "Shopify rejected consent update.",
        state: null,
        confirmedAt: null,
        optInLevel: null,
      };
    }
    const returnedPhoneProfile = payload.customerPhoneNumber;
    const returnedPhone = returnedPhoneProfile?.phoneNumber
      ? normalizeE164Phone(returnedPhoneProfile.phoneNumber)
      : null;
    const returnedConsent = returnedPhoneProfile?.whatsAppMarketingConsent;
    const resultingState = returnedConsent?.state ?? null;

    if (!returnedPhoneProfile || !returnedPhone || returnedPhone !== input.phoneNumber) {
      return {
        status: "ERROR",
        error: returnedPhone
          ? "Shopify customerPhoneNumber did not match the checkout phone number; failed closed."
          : "Shopify did not return a confirmed customerPhoneNumber profile; failed closed.",
        state: null,
        confirmedAt: null,
        optInLevel: null,
      };
    }
    if (resultingState !== input.state) {
      return {
        status: "ERROR",
        error: `Shopify returned unexpected WhatsApp consent state (${resultingState ?? "null"}) instead of ${input.state}.`,
        state: resultingState,
        confirmedAt: null,
        optInLevel: returnedConsent?.optInLevel ?? null,
      };
    }
    const parsedUpdatedAt = returnedConsent?.updatedAt ? new Date(returnedConsent.updatedAt) : null;
    const confirmedAt =
      parsedUpdatedAt && Number.isFinite(parsedUpdatedAt.getTime()) ? parsedUpdatedAt : input.occurredAt;
    return {
      status: "SYNCED",
      error: null,
      state: resultingState,
      confirmedAt,
      optInLevel: returnedConsent?.optInLevel ?? optInLevel,
    };
  } catch (err) {
    return {
      status: "ERROR",
      error: err instanceof Error ? err.message.slice(0, 400) : "Shopify consent sync request failed.",
      state: null,
      confirmedAt: null,
      optInLevel: null,
    };
  }
}

async function resolveVerifiedConsentTarget(
  db: Db,
  input: {
    shop: string;
    phoneNumber: string;
    customerId?: string | null;
    checkoutId?: string | null;
  },
): Promise<{ phoneNumber: string; customerId: string | null; checkoutId: string | null }> {
  const normalizedPhone = normalizeE164Phone(input.phoneNumber);
  if (!normalizedPhone) throw new Error("Valid customer phone number is required.");

  let verifiedCustomerId = input.customerId?.trim() || null;
  let verifiedCheckoutId = input.checkoutId?.trim() || null;

  if (verifiedCheckoutId) {
    const checkout = await db.shopifyAbandonedCheckoutMirror.findFirst({
      where: { shop: input.shop, id: verifiedCheckoutId, deletedAt: null },
      select: {
        id: true,
        customerId: true,
        customerPhone: true,
        shippingPhone: true,
        billingPhone: true,
      },
    });
    if (!checkout) {
      throw new Error("Referenced checkout record does not exist or has been deleted.");
    }
    const checkoutPhones = [checkout.customerPhone, checkout.shippingPhone, checkout.billingPhone]
      .filter((v): v is string => Boolean(v));
    if (!checkoutPhones.includes(normalizedPhone)) {
      throw new Error("Phone number does not match the verified checkout record.");
    }
    if (verifiedCustomerId && checkout.customerId && verifiedCustomerId !== checkout.customerId) {
      throw new Error("Customer ID does not match the verified checkout record.");
    }
    verifiedCustomerId = checkout.customerId ?? verifiedCustomerId;
    verifiedCheckoutId = checkout.id;
  }

  if (verifiedCustomerId) {
    const customer = await db.shopifyCustomerMirror.findUnique({
      where: { shop_id: { shop: input.shop, id: verifiedCustomerId } },
      select: { id: true, phone: true },
    });
    if (!customer) {
      throw new Error("Referenced Shopify customer record was not found.");
    }
    const custPhone = customer.phone ? normalizeE164Phone(customer.phone) : null;
    if (custPhone && custPhone !== normalizedPhone) {
      throw new Error("Customer phone number on file does not match the submitted phone number.");
    }
  }

  return {
    phoneNumber: normalizedPhone,
    customerId: verifiedCustomerId,
    checkoutId: verifiedCheckoutId,
  };
}

function assertValidConsentTimestamp(occurredAt: Date, now = new Date()) {
  if (!Number.isFinite(occurredAt.getTime())) {
    throw new Error("Valid consent timestamp is required.");
  }
  if (occurredAt.getTime() > now.getTime() + 5 * 60_000) {
    throw new Error("Consent timestamp cannot be in the future.");
  }
  if (occurredAt.getTime() < now.getTime() - 365 * 86_400_000) {
    throw new Error("Consent timestamp is older than the 365-day verification window.");
  }
}

export type RecordVerifiedConsentInput = {
  shop: string;
  phoneNumber: string;
  customerId?: string | null;
  checkoutId?: string | null;
  orderId?: string | null;
  scope: "MARKETING_RECOVERY" | "ORDER_UPDATES" | "ALL";
  source: string;
  staffIdentity: string;
  evidence: string;
  recipientConfirmed: boolean;
  occurredAt?: Date | null;
  admin?: Admin | null;
};

export async function recordVerifiedCheckoutConsent(db: PrismaClient, input: RecordVerifiedConsentInput) {
  if (!input.recipientConfirmed) {
    throw new Error("Explicit recipient confirmation is required before recording consent.");
  }
  if (input.scope !== "ORDER_UPDATES" && input.scope !== "MARKETING_RECOVERY") {
    throw new Error("Record transactional (ORDER_UPDATES) and marketing (MARKETING_RECOVERY) consents separately.");
  }
  const staffIdentity = input.staffIdentity.trim().slice(0, 120);
  const source = input.source.trim().slice(0, 80);
  const evidence = input.evidence.trim().slice(0, 240);
  if (!staffIdentity) throw new Error("Authenticated staff identity is required to audit verified consent.");
  if (!source) throw new Error("Consent source is required.");
  if (!evidence) throw new Error("Consent evidence reference is required.");
  const now = new Date();
  const occurredAt = input.occurredAt ?? now;
  assertValidConsentTimestamp(occurredAt, now);

  const target = await resolveVerifiedConsentTarget(db, {
    shop: input.shop,
    phoneNumber: input.phoneNumber,
    customerId: input.customerId,
    checkoutId: input.checkoutId,
  });

  const [preSuppression, prePerm, preCustomer, latestAudit] = await Promise.all([
    db.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop: input.shop, phoneNumber: target.phoneNumber } },
    }),
    db.whatsAppTransactionalPermission.findUnique({
      where: { shop_phoneNumber: { shop: input.shop, phoneNumber: target.phoneNumber } },
    }),
    target.customerId
      ? db.shopifyCustomerMirror.findUnique({
          where: { shop_id: { shop: input.shop, id: target.customerId } },
          select: { whatsappOptOutAt: true },
        })
      : null,
    db.whatsAppConsentAuditEvent.findFirst({
      where: { shop: input.shop, phoneNumber: target.phoneNumber, scope: { in: [input.scope, "ALL"] } },
      orderBy: [{ occurredAt: "desc" }],
      select: { occurredAt: true, action: true },
    }),
  ]);

  if (preSuppression && preSuppression.lastOptOutAt.getTime() >= occurredAt.getTime()) {
    throw new Error("Cannot record older consent over a newer customer STOP/opt-out suppression.");
  }
  if (prePerm?.revokedAt && prePerm.revokedAt.getTime() >= occurredAt.getTime()) {
    throw new Error("Cannot record older consent over a newer consent revocation.");
  }
  if (preCustomer?.whatsappOptOutAt && preCustomer.whatsappOptOutAt.getTime() >= occurredAt.getTime()) {
    throw new Error("Cannot record older consent over a newer Shopify WhatsApp opt-out.");
  }
  if (latestAudit && latestAudit.occurredAt.getTime() >= occurredAt.getTime()) {
    throw new Error("Stale consent timestamp: a newer consent or revocation event is already recorded.");
  }

  let shopifySyncStatus: "SYNCED" | "SKIPPED_NO_CUSTOMER" | "SCOPE_REQUIRED" | "ERROR" | "NOT_APPLICABLE" = "NOT_APPLICABLE";
  let shopifySyncError: string | null = null;
  let confirmedAt = occurredAt;
  let optInLevel = "CONFIRMED_OPT_IN";

  if (input.scope === "MARKETING_RECOVERY") {
    const syncRes = await syncShopifyMarketingConsent(input.admin, {
      customerId: target.customerId,
      phoneNumber: target.phoneNumber,
      state: "SUBSCRIBED",
      occurredAt,
    });
    shopifySyncStatus = syncRes.status;
    shopifySyncError = syncRes.error;
    if (syncRes.confirmedAt) confirmedAt = syncRes.confirmedAt;
    if (syncRes.optInLevel) optInLevel = syncRes.optInLevel;
  }

  return db.$transaction(
    async (tx) => {
      // Re-verify inside Serializable transaction to guard against concurrent opt-outs/revocations mid-flight.
      const [suppression, existingPerm, currentCustomer, currentAudit] = await Promise.all([
        tx.whatsAppContactSuppression.findUnique({
          where: { shop_phoneNumber: { shop: input.shop, phoneNumber: target.phoneNumber } },
        }),
        tx.whatsAppTransactionalPermission.findUnique({
          where: { shop_phoneNumber: { shop: input.shop, phoneNumber: target.phoneNumber } },
        }),
        target.customerId
          ? tx.shopifyCustomerMirror.findUnique({
              where: { shop_id: { shop: input.shop, id: target.customerId } },
              select: { whatsappOptOutAt: true },
            })
          : null,
        tx.whatsAppConsentAuditEvent.findFirst({
          where: { shop: input.shop, phoneNumber: target.phoneNumber, scope: { in: [input.scope, "ALL"] } },
          orderBy: [{ occurredAt: "desc" }],
          select: { occurredAt: true },
        }),
      ]);

      if (suppression && suppression.lastOptOutAt.getTime() >= occurredAt.getTime()) {
        throw new Error("Cannot record older consent over a newer customer STOP/opt-out suppression.");
      }
      if (existingPerm?.revokedAt && existingPerm.revokedAt.getTime() >= occurredAt.getTime()) {
        throw new Error("Cannot record older consent over a newer consent revocation.");
      }
      if (currentCustomer?.whatsappOptOutAt && currentCustomer.whatsappOptOutAt.getTime() >= occurredAt.getTime()) {
        throw new Error("Cannot record older consent over a newer Shopify WhatsApp opt-out.");
      }
      if (currentAudit && currentAudit.occurredAt.getTime() >= occurredAt.getTime()) {
        throw new Error("Concurrent consent change detected; refresh and verify the latest state.");
      }

      if (input.scope === "ORDER_UPDATES") {
        // NEVER clear global STOP/opt-out suppression based only on transactional consent!
        await recordTransactionalPermission(tx, {
          shop: input.shop,
          phoneNumber: target.phoneNumber,
          customerId: target.customerId,
          orderId: input.orderId ?? null,
          source,
          evidence: `${staffIdentity}: ${evidence}`.slice(0, 120),
          grantedAt: occurredAt,
        });

        const audit = await tx.whatsAppConsentAuditEvent.create({
          data: {
            shop: input.shop,
            phoneNumber: target.phoneNumber,
            customerId: target.customerId,
            checkoutId: target.checkoutId,
            orderId: input.orderId ?? null,
            scope: "ORDER_UPDATES",
            action: "GRANTED",
            source,
            staffIdentity,
            evidence,
            shopifySyncStatus: "NOT_APPLICABLE",
            shopifySyncError: null,
            occurredAt,
          },
        });
        if (target.checkoutId) {
          await tx.shopifyCheckoutHistoryEvent.create({
            data: {
              shop: input.shop,
              checkoutId: target.checkoutId,
              eventType: "CONSENT_UPDATED",
              source,
              payloadSummary: JSON.stringify({ action: "GRANTED", scope: "ORDER_UPDATES", staffIdentity }),
              occurredAt,
            },
          });
        }
        return { granted: true, audit, shopifySyncStatus: "NOT_APPLICABLE" as const, shopifySyncError: null };
      }

      // Marketing recovery consent fails closed unless Shopify confirmed SUBSCRIBED for matching customerPhoneNumber.
      if (shopifySyncStatus !== "SYNCED" || !target.customerId) {
        const audit = await tx.whatsAppConsentAuditEvent.create({
          data: {
            shop: input.shop,
            phoneNumber: target.phoneNumber,
            customerId: target.customerId,
            checkoutId: target.checkoutId,
            orderId: input.orderId ?? null,
            scope: "MARKETING_RECOVERY",
            action: "SHOPIFY_SYNC_FAILED",
            source,
            staffIdentity,
            evidence,
            shopifySyncStatus,
            shopifySyncError,
            occurredAt,
          },
        });
        if (target.checkoutId) {
          await tx.shopifyCheckoutHistoryEvent.create({
            data: {
              shop: input.shop,
              checkoutId: target.checkoutId,
              eventType: "CONSENT_UPDATED",
              source,
              payloadSummary: JSON.stringify({ action: "SHOPIFY_SYNC_FAILED", scope: "MARKETING_RECOVERY", shopifySyncStatus, staffIdentity }),
              occurredAt,
            },
          });
        }
        return { granted: false, audit, shopifySyncStatus, shopifySyncError };
      }

      // Only clear an older STOP suppression after Shopify confirmed verified MARKETING opt-in with strictly newer timestamp.
      if (suppression && suppression.lastOptOutAt.getTime() < confirmedAt.getTime()) {
        await tx.whatsAppContactSuppression.deleteMany({
          where: { shop: input.shop, phoneNumber: target.phoneNumber, lastOptOutAt: { lt: confirmedAt } },
        });
      }

      await tx.shopifyCustomerMirror.updateMany({
        where: { shop: input.shop, id: target.customerId },
        data: {
          whatsappOptIn: true,
          whatsappConsentState: "SUBSCRIBED",
          whatsappConsentUpdatedAt: confirmedAt,
          whatsappConsentCollectedFrom: source,
          whatsappConsentOptInLevel: optInLevel,
        },
      });

      const audit = await tx.whatsAppConsentAuditEvent.create({
        data: {
          shop: input.shop,
          phoneNumber: target.phoneNumber,
          customerId: target.customerId,
          checkoutId: target.checkoutId,
          orderId: input.orderId ?? null,
          scope: "MARKETING_RECOVERY",
          action: "GRANTED",
          source,
          staffIdentity,
          evidence,
          shopifySyncStatus: "SYNCED",
          shopifySyncError: null,
          occurredAt: confirmedAt,
        },
      });
      if (target.checkoutId) {
        await tx.shopifyCheckoutHistoryEvent.create({
          data: {
            shop: input.shop,
            checkoutId: target.checkoutId,
            eventType: "CONSENT_UPDATED",
            source,
            payloadSummary: JSON.stringify({ action: "GRANTED", scope: "MARKETING_RECOVERY", shopifySyncStatus: "SYNCED", staffIdentity }),
            occurredAt: confirmedAt,
          },
        });
      }
      return { granted: true, audit, shopifySyncStatus: "SYNCED" as const, shopifySyncError: null };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export type RevokeConsentInput = {
  shop: string;
  phoneNumber: string;
  customerId?: string | null;
  checkoutId?: string | null;
  orderId?: string | null;
  scope: "MARKETING_RECOVERY" | "ORDER_UPDATES" | "ALL";
  source: string;
  staffIdentity: string;
  evidence: string;
  occurredAt?: Date | null;
  admin?: Admin | null;
};

export async function revokeCheckoutConsent(db: PrismaClient, input: RevokeConsentInput) {
  const staffIdentity = input.staffIdentity.trim().slice(0, 120);
  const source = input.source.trim().slice(0, 80) || "MERCHANT_REVOCATION";
  const evidence = input.evidence.trim().slice(0, 240);
  if (!staffIdentity) throw new Error("Authenticated staff identity is required to audit consent revocation.");
  if (!evidence) throw new Error("Revocation reason or evidence reference is required.");
  const now = new Date();
  const occurredAt = input.occurredAt ?? now;
  assertValidConsentTimestamp(occurredAt, now);

  const target = await resolveVerifiedConsentTarget(db, {
    shop: input.shop,
    phoneNumber: input.phoneNumber,
    customerId: input.customerId,
    checkoutId: input.checkoutId,
  });

  let shopifySyncStatus: "SYNCED" | "SKIPPED_NO_CUSTOMER" | "SCOPE_REQUIRED" | "ERROR" | "NOT_APPLICABLE" = "NOT_APPLICABLE";
  let shopifySyncError: string | null = null;
  if (input.scope === "MARKETING_RECOVERY" || input.scope === "ALL") {
    const syncRes = await syncShopifyMarketingConsent(input.admin, {
      customerId: target.customerId,
      phoneNumber: target.phoneNumber,
      state: "UNSUBSCRIBED",
      occurredAt,
    });
    shopifySyncStatus = syncRes.status;
    shopifySyncError = syncRes.error;
  }

  return db.$transaction(
    async (tx) => {
      if (input.scope === "ORDER_UPDATES" || input.scope === "ALL") {
        await revokeTransactionalPermission(tx, {
          shop: input.shop,
          phoneNumber: target.phoneNumber,
          customerId: target.customerId,
          orderId: input.orderId ?? null,
          source,
          evidence: `${staffIdentity}: ${evidence}`.slice(0, 120),
          revokedAt: occurredAt,
        });
      }

      let cancelledJobs = 0;
      if (input.scope === "MARKETING_RECOVERY" || input.scope === "ALL") {
        const existingSuppression = await tx.whatsAppContactSuppression.findUnique({
          where: { shop_phoneNumber: { shop: input.shop, phoneNumber: target.phoneNumber } },
          select: { lastOptOutAt: true },
        });
        if (!existingSuppression || existingSuppression.lastOptOutAt.getTime() < occurredAt.getTime()) {
          await tx.whatsAppContactSuppression.upsert({
            where: { shop_phoneNumber: { shop: input.shop, phoneNumber: target.phoneNumber } },
            create: {
              shop: input.shop,
              phoneNumber: target.phoneNumber,
              reason: "MERCHANT_REVOKE",
              lastOptOutAt: occurredAt,
            },
            update: {
              reason: "MERCHANT_REVOKE",
              lastOptOutAt: occurredAt,
            },
          });
        }

        if (target.customerId) {
          await tx.shopifyCustomerMirror.updateMany({
            where: { shop: input.shop, id: target.customerId },
            data: {
              whatsappOptIn: false,
              whatsappConsentState: "UNSUBSCRIBED",
              whatsappOptOutAt: occurredAt,
            },
          });
        }

        await tx.whatsAppCampaignRecipient.updateMany({
          where: { shop: input.shop, phoneNumber: target.phoneNumber, status: "QUEUED" },
          data: { status: "SKIPPED", error: "Consent revoked." },
        });

        const jobCancel = await tx.automationTestJob.updateMany({
          where: {
            shop: input.shop,
            status: "QUEUED",
            OR: [
              { recipientPhone: target.phoneNumber },
              ...(target.customerId ? [{ customerId: target.customerId }] : []),
              ...(target.checkoutId ? [{ checkoutId: target.checkoutId }] : []),
            ],
            ...(input.scope === "MARKETING_RECOVERY"
              ? { trigger: { in: ["ABANDONED_CHECKOUT", "REPEAT_PURCHASE", "WIN_BACK", "VIP_APPRECIATION"] } }
              : {}),
          },
          data: {
            status: "CANCELLED",
            reason: "Consent revoked",
            finishedAt: occurredAt,
          },
        });
        cancelledJobs = jobCancel.count;
      }

      const audit = await tx.whatsAppConsentAuditEvent.create({
        data: {
          shop: input.shop,
          phoneNumber: target.phoneNumber,
          customerId: target.customerId,
          checkoutId: target.checkoutId,
          orderId: input.orderId ?? null,
          scope: input.scope,
          action: "REVOKED",
          source,
          staffIdentity,
          evidence,
          shopifySyncStatus,
          shopifySyncError,
          occurredAt,
        },
      });

      if (target.checkoutId) {
        await tx.shopifyCheckoutHistoryEvent.create({
          data: {
            shop: input.shop,
            checkoutId: target.checkoutId,
            eventType: cancelledJobs > 0 ? "REMINDER_CANCELLED" : "CONSENT_UPDATED",
            source,
            payloadSummary: JSON.stringify({ action: "REVOKED", scope: input.scope, cancelledJobs, shopifySyncStatus }),
            occurredAt,
          },
        });
      }

      return { audit, cancelledJobs, shopifySyncStatus, shopifySyncError };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function saveCheckoutRetentionSettings(
  db: Db,
  shop: string,
  input: { abandonedCheckoutRetentionDays: number; anonymousSessionRetentionDays: number },
) {
  if (!Number.isFinite(input.abandonedCheckoutRetentionDays) || !Number.isFinite(input.anonymousSessionRetentionDays)) {
    throw new Error("Retention days must be valid integers.");
  }
  const checkoutDays = Math.floor(input.abandonedCheckoutRetentionDays);
  const anonDays = Math.floor(input.anonymousSessionRetentionDays);
  if (checkoutDays < 7 || checkoutDays > 730) {
    throw new Error("Identifiable checkout retention must be between 7 and 730 days.");
  }
  if (anonDays < 1 || anonDays > 365) {
    throw new Error("Anonymous session retention must be between 1 and 365 days.");
  }
  if (anonDays > checkoutDays) {
    throw new Error("Anonymous session retention cannot exceed identifiable checkout retention.");
  }
  return db.whatsAppDeliverySettings.upsert({
    where: { shop },
    create: {
      shop,
      abandonedCheckoutRetentionDays: checkoutDays,
      anonymousSessionRetentionDays: anonDays,
    },
    update: {
      abandonedCheckoutRetentionDays: checkoutDays,
      anonymousSessionRetentionDays: anonDays,
    },
  });
}

export async function runCheckoutRetentionSweep(
  db: PrismaClient,
  shop: string,
  now = new Date(),
  options?: { batchSize?: number; maxBatches?: number },
) {
  const settings = await db.whatsAppDeliverySettings.findUnique({
    where: { shop },
    select: { abandonedCheckoutRetentionDays: true, anonymousSessionRetentionDays: true },
  });
  const checkoutDays = settings?.abandonedCheckoutRetentionDays ?? 90;
  const anonDays = settings?.anonymousSessionRetentionDays ?? 30;
  const checkoutCutoff = new Date(now.getTime() - checkoutDays * 86_400_000);
  const anonCutoff = new Date(now.getTime() - anonDays * 86_400_000);
  const batchSize = Math.max(1, Math.min(250, Math.floor(options?.batchSize ?? 250)));
  const maxBatches = Math.max(1, Math.min(10, Math.floor(options?.maxBatches ?? 4)));

  let expiredCount = 0;
  let purgedAnonymousCount = 0;
  let hasMore = false;

  for (let i = 0; i < maxBatches; i++) {
    const res = await db.$transaction(async (tx) => {
      const expiredOpen = await tx.shopifyAbandonedCheckoutMirror.findMany({
        where: {
          shop,
          deletedAt: null,
          completedAt: null,
          expiredAt: null,
          OR: [
            { anonymousSession: true, abandonedAt: { lt: anonCutoff } },
            { abandonedAt: { lt: checkoutCutoff } },
          ],
        },
        select: { id: true },
        orderBy: [{ abandonedAt: "asc" }, { id: "asc" }],
        take: batchSize,
      });
      const expiredIds = expiredOpen.map((c) => c.id);
      if (expiredIds.length) {
        await tx.shopifyAbandonedCheckoutMirror.updateMany({
          where: { shop, id: { in: expiredIds } },
          data: { expiredAt: now },
        });
        await tx.automationTestJob.updateMany({
          where: { shop, checkoutId: { in: expiredIds }, status: "QUEUED" },
          data: { status: "CANCELLED", reason: "Checkout expired by retention policy", finishedAt: now },
        });
        await tx.shopifyCheckoutHistoryEvent.createMany({
          data: expiredIds.map((checkoutId) => ({
            shop,
            checkoutId,
            eventType: "EXPIRED",
            source: "RETENTION_POLICY",
            payloadSummary: JSON.stringify({ checkoutDays, anonDays }),
            occurredAt: now,
          })),
        });
      }
      // Only hard-purge anonymous sessions that are already expired AND past the identifiable sync cutoff so webhooks don't resurrect them.
      const purgedAnon = await tx.shopifyAbandonedCheckoutMirror.deleteMany({
        where: {
          shop,
          anonymousSession: true,
          expiredAt: { not: null },
          abandonedAt: { lt: checkoutCutoff },
        },
      });
      return { expiredInBatch: expiredIds.length, purgedInBatch: purgedAnon.count };
    });

    expiredCount += res.expiredInBatch;
    purgedAnonymousCount += res.purgedInBatch;
    if (res.expiredInBatch < batchSize) {
      hasMore = false;
      break;
    }
    if (i === maxBatches - 1) hasMore = true;
  }

  return { expiredCount, purgedAnonymousCount, hasMore };
}

export async function deleteCheckoutCustomerData(
  db: PrismaClient,
  shop: string,
  input: {
    checkoutId?: string | null;
    customerId?: string | null;
    phoneNumber?: string | null;
    email?: string | null;
    confirmDelete: boolean;
    staffIdentity: string;
    reason?: string | null;
    now?: Date;
  },
) {
  if (!input.confirmDelete) {
    throw new Error("Explicit deletion confirmation is required.");
  }
  const staffIdentity = input.staffIdentity.trim().slice(0, 120);
  if (!staffIdentity) {
    throw new Error("Authenticated staff identity is required to delete customer data.");
  }
  const now = input.now ?? new Date();
  let phone = input.phoneNumber ? normalizeE164Phone(input.phoneNumber) : null;
  let email = input.email?.trim().toLowerCase() || null;
  let customerId = input.customerId?.trim() || null;
  const checkoutId = input.checkoutId?.trim() || null;
  if (!checkoutId && !customerId && !phone && !email) {
    throw new Error("Specify a checkout ID, customer ID, phone, or email for data deletion.");
  }

  return db.$transaction(
    async (tx) => {
      // If checkoutId is supplied, derive verified identities strictly from that checkout record server-side.
      if (checkoutId) {
        const checkout = await tx.shopifyAbandonedCheckoutMirror.findFirst({
          where: { shop, id: checkoutId, deletedAt: null },
          select: { id: true, customerId: true, customerPhone: true, customerEmail: true },
        });
        if (!checkout) {
          throw new Error("Checkout record not found or already deleted.");
        }
        customerId = checkout.customerId;
        phone = checkout.customerPhone;
        email = checkout.customerEmail;
      }

      const targets = await tx.shopifyAbandonedCheckoutMirror.findMany({
        where: {
          shop,
          deletedAt: null,
          ...(checkoutId
            ? { id: checkoutId }
            : {
                OR: [
                  ...(customerId ? [{ customerId }] : []),
                  ...(phone ? [{ customerPhone: phone }] : []),
                  ...(email ? [{ customerEmail: email }] : []),
                ],
              }),
        },
        select: { id: true },
        take: 250,
      });
      const targetIds = targets.map((t) => t.id);

      if (targetIds.length) {
        await tx.shopifyAbandonedCheckoutMirror.updateMany({
          where: { shop, id: { in: targetIds } },
          data: {
            checkoutToken: null,
            customerId: null,
            customerEmail: null,
            customerPhone: null,
            customerName: null,
            shippingPhone: null,
            billingPhone: null,
            abandonedCheckoutUrl: null,
            lineItemsJson: "[]",
            isIdentifiable: false,
            anonymousSession: false,
            deletedAt: now,
          },
        });
        await tx.shopifyCheckoutHistoryEvent.deleteMany({
          where: { shop, checkoutId: { in: targetIds } },
        });
      }

      const cancelledJobs = await tx.automationTestJob.updateMany({
        where: {
          shop,
          trigger: "ABANDONED_CHECKOUT",
          ...(checkoutId
            ? { checkoutId }
            : {
                OR: [
                  ...(targetIds.length ? [{ checkoutId: { in: targetIds } }] : []),
                  ...(customerId ? [{ customerId }] : []),
                  ...(phone ? [{ recipientPhone: phone }] : []),
                ],
              }),
        },
        data: {
          recipientPhone: null,
          recipientName: null,
          customerId: null,
          status: "CANCELLED",
          reason: input.reason?.trim() || `Customer checkout data deleted (${staffIdentity})`,
          finishedAt: now,
        },
      });

      // Preserve STOP / REVOKED compliance records by anonymizing evidence/customer links instead of deleting suppression safety.
      const redactedOptOuts = await tx.whatsAppConsentAuditEvent.updateMany({
        where: {
          shop,
          action: { in: ["STOP_OPTOUT", "REVOKED"] },
          OR: [
            ...(targetIds.length ? [{ checkoutId: { in: targetIds } }] : []),
            ...(!checkoutId && customerId ? [{ customerId }] : []),
            ...(!checkoutId && phone ? [{ phoneNumber: phone }] : []),
          ],
        },
        data: {
          customerId: null,
          checkoutId: null,
          staffIdentity: "REDACTED_GDPR",
          evidence: "REDACTED_GDPR_OPTOUT_PRESERVED",
        },
      });

      const deletedAudit = await tx.whatsAppConsentAuditEvent.deleteMany({
        where: {
          shop,
          action: { notIn: ["STOP_OPTOUT", "REVOKED"] },
          OR: [
            ...(targetIds.length ? [{ checkoutId: { in: targetIds } }] : []),
            ...(!checkoutId && customerId ? [{ customerId }] : []),
            ...(!checkoutId && phone ? [{ phoneNumber: phone }] : []),
          ],
        },
      });

      return {
        scrubbedCheckouts: targetIds.length,
        scrubbedJobs: cancelledJobs.count,
        deletedAuditEvents: deletedAudit.count,
        redactedOptOutEvents: redactedOptOuts.count,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function readAbandonedCheckoutWorkflowSummary(db: Db, shop: string) {
  const [drafts, templates] = await Promise.all([
    db.automationWorkflowDraft.findMany({
      where: { shop, trigger: "ABANDONED_CHECKOUT" },
      orderBy: [{ updatedAt: "desc" }],
      take: 10,
    }),
    db.approvedWhatsAppTemplate.findMany({
      where: { shop },
      select: { id: true, name: true, language: true, category: true, components: true },
    }),
  ]);
  const tplList: TemplateDefinition[] = templates;
  return drafts.map((d) => {
    let steps: Array<{ stepIndex: number; delaySeconds: number; templateName: string; category: string }> = [];
    try {
      const valid = validateWorkflow(d.name, d.trigger, JSON.parse(d.stepsJson), tplList, parseConditions(d.conditionsJson));
      steps = valid.steps.map((s, idx) => {
        const t = tplList.find((tpl) => tpl.id === s.templateId);
        return {
          stepIndex: idx,
          delaySeconds: s.delaySeconds,
          templateName: t?.name ?? "Unknown",
          category: t?.category ?? "MARKETING",
        };
      });
    } catch {
      steps = [];
    }
    return {
      id: d.id,
      name: d.name,
      liveEnabled: Boolean(d.liveEnabledAt && !d.livePausedAt),
      livePaused: Boolean(d.livePausedAt),
      testEnabled: Boolean(d.testEnabledAt && !d.testPausedAt),
      steps,
    };
  });
}
