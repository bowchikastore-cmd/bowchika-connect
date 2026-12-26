import { useEffect, useState } from "react";
import { Form, Link, useFetcher, useLoaderData, useRevalidator, useSearchParams } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  CHECKOUT_COLUMNS,
  type CheckoutColumnId,
  type CheckoutManagerFilters,
} from "../abandoned-checkouts.shared";
import {
  auditAbandonedCheckouts,
  deleteCheckoutCustomerData,
  exportAbandonedCheckoutsCsv,
  getAbandonedCheckoutDetail,
  listAbandonedCheckouts,
  readAbandonedCheckoutWorkflowSummary,
  recordVerifiedCheckoutConsent,
  revokeCheckoutConsent,
  runCheckoutRetentionSweep,
  saveCheckoutRetentionSettings,
} from "../abandoned-checkouts-manager.server";
import {
  applyCheckoutDeduplicationBatch,
  enrichCheckoutContactsBatch,
  previewCheckoutDeduplicationBatch,
  reconcileHistoricalAbandonedCheckoutsBatch,
  syncAbandonedCheckoutsBatch,
  type DedupeDryRunReport,
} from "../abandoned-checkout.server";
import { AutomationTabs } from "../AutomationTabs";
import { useActionToast } from "../Toast";
import { magneticMove, resetMotion } from "../ui-motion";
import prisma from "../db.server";
import { indiaTime } from "../india-time";
import { authenticate } from "../shopify.server";
import { permitsDevShop } from "../dev-shop-guard";
import { useVisibleRefresh } from "../use-visible-refresh";

const VALID_COLUMNS = new Set<string>(CHECKOUT_COLUMNS.map((c) => c.id));
const COL_STORAGE_KEY = "bowchika.abandonedColumns.v1";

function authenticatedStaffActor(
  session: { shop: string; id: string; onlineAccessInfo?: { associated_user?: { id?: number; email?: string; first_name?: string; last_name?: string } } },
  operatorNote?: string | null,
): string {
  const user = session.onlineAccessInfo?.associated_user;
  const base = user?.email
    ? `shopify-staff:${user.email}`
    : user?.id
      ? `shopify-user:${user.id}@${session.shop}`
      : `shopify-admin:${session.shop}#${session.id.slice(-8)}`;
  const note = operatorNote?.trim().slice(0, 60);
  return note ? `${base} (${note})`.slice(0, 120) : base.slice(0, 120);
}

function parseNumberParam(raw: string | null): number | null {
  if (!raw || !raw.trim()) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

function parseFiltersFromUrl(url: URL): CheckoutManagerFilters {
  const statusRaw = (url.searchParams.get("status") ?? "ALL").toUpperCase();
  const identRaw = (url.searchParams.get("identifiable") ?? "IDENTIFIABLE").toUpperCase();
  const consentRaw = (url.searchParams.get("consent") ?? "ALL").toUpperCase();
  const sortRaw = url.searchParams.get("sortBy") ?? "abandonedAt";
  const sortDirRaw = url.searchParams.get("sortDir") === "asc" ? "asc" : "desc";
  return {
    q: (url.searchParams.get("q") ?? "").trim().slice(0, 120),
    dateFrom: url.searchParams.get("dateFrom") ?? "",
    dateTo: url.searchParams.get("dateTo") ?? "",
    status: (["ALL", "OPEN", "RECOVERED", "EXPIRED"].includes(statusRaw) ? statusRaw : "ALL") as CheckoutManagerFilters["status"],
    source: (url.searchParams.get("source") ?? "ALL").toUpperCase(),
    stage: (url.searchParams.get("stage") ?? "ALL").toUpperCase(),
    minAmount: parseNumberParam(url.searchParams.get("minAmount")),
    maxAmount: parseNumberParam(url.searchParams.get("maxAmount")),
    identifiable: (["ALL", "IDENTIFIABLE", "PHONE", "ANONYMOUS"].includes(identRaw) ? identRaw : "IDENTIFIABLE") as CheckoutManagerFilters["identifiable"],
    consent: (["ALL", "ELIGIBLE_MARKETING", "MARKETING_SUBSCRIBED", "TRANSACTIONAL_ONLY", "MISSING", "REVOKED_OR_OPTED_OUT"].includes(consentRaw)
      ? consentRaw
      : "ALL") as CheckoutManagerFilters["consent"],
    sortBy: (["abandonedAt", "totalPrice", "updatedAtShopify", "completedAt", "customerName"].includes(sortRaw)
      ? sortRaw
      : "abandonedAt") as CheckoutManagerFilters["sortBy"],
    sortDir: sortDirRaw,
    page: Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1),
    pageSize: Math.min(50, Math.max(5, Number(url.searchParams.get("pageSize") ?? "25") || 25)),
  };
}

function parseColumnsParam(raw: string | null): CheckoutColumnId[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is CheckoutColumnId => VALID_COLUMNS.has(s));
  return list.length ? list : undefined;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const filters = parseFiltersFromUrl(url);

  if (url.searchParams.get("format") === "csv") {
    const csv = await exportAbandonedCheckoutsCsv(
      prisma,
      session.shop,
      filters,
      parseColumnsParam(url.searchParams.get("cols")),
    );
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="abandoned-checkouts-${session.shop.split(".")[0]}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const selectedId = (url.searchParams.get("selected") ?? "").trim().slice(0, 160);
  const devStoreBlocked = !permitsDevShop(session.shop, process.env.BOWCHIKA_PROD_SHOP);

  const [audit, listing, detail, settings, syncState, workflows, workflowCount] = await Promise.all([
    auditAbandonedCheckouts(prisma, session.shop),
    listAbandonedCheckouts(prisma, session.shop, filters),
    selectedId ? getAbandonedCheckoutDetail(prisma, session.shop, selectedId) : Promise.resolve(null),
    prisma.whatsAppDeliverySettings.findUnique({
      where: { shop: session.shop },
      select: {
        automationEnabled: true,
        automationOwnerOnly: true,
        abandonedCheckoutRetentionDays: true,
        anonymousSessionRetentionDays: true,
      },
    }),
    prisma.shopifyAbandonedCheckoutSyncState.findUnique({
      where: { shop: session.shop },
      select: {
        lastRunAt: true,
        lastCompletedAt: true,
        lastError: true,
        cursor: true,
        backfillCursor: true,
        backfillCompletedAt: true,
        backfillSyncedCount: true,
        dedupeCursorId: true,
        dedupeCompletedAt: true,
        dedupeMergedCount: true,
        dedupeEnrichedCount: true,
        dedupeDryRunAt: true,
        dedupeDryRunReviewedAt: true,
        dedupeDryRunReviewedBy: true,
        dedupeDryRunReportJson: true,
      },
    }),
    readAbandonedCheckoutWorkflowSummary(prisma, session.shop),
    prisma.automationWorkflowDraft.count({ where: { shop: session.shop } }),
  ]);

  return {
    shop: session.shop,
    devStoreBlocked,
    filters,
    audit,
    listing: {
      ...listing,
      items: listing.items.map((row) => ({
        ...row,
        createdAtShopify: row.createdAtShopify?.toISOString() ?? null,
        abandonedAt: row.abandonedAt.toISOString(),
        completedAt: row.completedAt?.toISOString() ?? null,
        updatedAtShopify: row.updatedAtShopify?.toISOString() ?? null,
        expiredAt: row.expiredAt?.toISOString() ?? null,
        syncedAt: row.syncedAt.toISOString(),
      })),
    },
    detail: detail
      ? {
          ...detail,
          checkout: {
            ...detail.checkout,
            abandonedAt: detail.checkout.abandonedAt.toISOString(),
            completedAt: detail.checkout.completedAt?.toISOString() ?? null,
            createdAtShopify: detail.checkout.createdAtShopify?.toISOString() ?? null,
            updatedAtShopify: detail.checkout.updatedAtShopify?.toISOString() ?? null,
            expiredAt: detail.checkout.expiredAt?.toISOString() ?? null,
            lastEventAt: detail.checkout.lastEventAt?.toISOString() ?? null,
            recoveryAttributedAt: detail.checkout.recoveryAttributedAt?.toISOString() ?? null,
          },
          timeline: detail.timeline.map((t) => ({
            ...t,
            occurredAt: t.occurredAt.toISOString(),
          })),
          consentAudit: detail.consentAudit.map((a) => ({
            ...a,
            occurredAt: a.occurredAt.toISOString(),
          })),
        }
      : null,
    retention: {
      abandonedCheckoutRetentionDays: settings?.abandonedCheckoutRetentionDays ?? 90,
      anonymousSessionRetentionDays: settings?.anonymousSessionRetentionDays ?? 30,
      automationEnabled: settings?.automationEnabled ?? false,
      automationOwnerOnly: settings?.automationOwnerOnly ?? true,
    },
    syncState: syncState
      ? {
          lastRunAt: syncState.lastRunAt?.toISOString() ?? null,
          lastCompletedAt: syncState.lastCompletedAt?.toISOString() ?? null,
          lastError: syncState.lastError,
          hasCursor: Boolean(syncState.cursor),
          backfillCompletedAt: syncState.backfillCompletedAt?.toISOString() ?? null,
          backfillSyncedCount: syncState.backfillSyncedCount,
          hasBackfillCursor: Boolean(syncState.backfillCursor),
          dedupeCompletedAt: syncState.dedupeCompletedAt?.toISOString() ?? null,
          dedupeMergedCount: syncState.dedupeMergedCount,
          dedupeEnrichedCount: syncState.dedupeEnrichedCount,
          hasDedupeCursor: Boolean(syncState.dedupeCursorId),
          dedupeDryRunAt: syncState.dedupeDryRunAt?.toISOString() ?? null,
          dedupeDryRunReviewedAt: syncState.dedupeDryRunReviewedAt?.toISOString() ?? null,
          dedupeDryRunReviewedBy: syncState.dedupeDryRunReviewedBy ?? null,
          dedupeDryRunReport: (() => {
            if (!syncState.dedupeDryRunReportJson) return null;
            try {
              return JSON.parse(syncState.dedupeDryRunReportJson) as DedupeDryRunReport;
            } catch {
              return null;
            }
          })(),
        }
      : null,
    authenticatedActor: authenticatedStaffActor(session),
    workflows,
    workflowCount,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  if (intent === "sync-checkouts") {
    // Reconcile recent Shopify checkout data (mode: null keeps automated sending OFF).
    const res = await syncAbandonedCheckoutsBatch(prisma, session.shop, admin, {
      mode: null,
      force: true,
      maxPages: 2,
    });
    if (res.error) return Response.json({ ok: false, error: res.error }, { status: 502 });
    return {
      ok: true,
      notice: `Reconciled ${res.synced} Shopify checkout records.${res.hasMore ? " Additional pages remain queued." : ""}${res.restrictedRecoveryUrl ? " Recovery links unavailable without Protected Customer Data permission." : ""}`,
    };
  }

  if (intent === "backfill-checkouts") {
    const reset = formData.get("reset") === "true";
    const res = await reconcileHistoricalAbandonedCheckoutsBatch(prisma, session.shop, admin, {
      maxPages: 2,
      reset,
    });
    if (res.error) return Response.json({ ok: false, error: res.error }, { status: 502 });
    return {
      ok: true,
      notice: res.alreadyCompleted
        ? "Historical Shopify backfill is already complete. Run 'Reset & Restart Backfill' to scan history again."
        : `Historical backfill synced ${res.synced} record(s) with sending OFF.${res.hasMore ? " More historical pages remain queued — click Continue Historical Backfill or let background sync finish." : " Historical backfill complete."}`,
    };
  }

  if (intent === "dedupe-dry-run") {
    const reset = formData.get("reset") === "true";
    const res = await previewCheckoutDeduplicationBatch(prisma, session.shop, {
      batchSize: 25,
      reset,
    });
    return {
      ok: true,
      notice: res.alreadyCompleted
        ? `Dry-run report ready: ${res.report.duplicateGroupCount} duplicate group(s) (${res.report.duplicateRowCount} duplicate rows), ${res.report.enrichableCount} enrichable contact record(s). No records modified.`
        : `Dry-run scanned ${res.scanned} record(s) non-destructively: ${res.report.duplicateGroupCount} duplicate group(s), ${res.report.duplicateRowCount} duplicate row(s).${res.hasMore ? " More records remain — run another batch or let background sync finish." : " Dry-run report complete; review below before applying."}`,
    };
  }

  if (intent === "enrich-contacts") {
    const res = await enrichCheckoutContactsBatch(prisma, session.shop, { batchSize: 25 });
    return {
      ok: true,
      notice: `Non-destructive contact enrichment scanned ${res.scanned} record(s) and updated ${res.enriched} record(s) from verified customer profiles.${res.hasMore ? " Run again to continue." : ""}`,
    };
  }

  if (intent === "dedupe-apply") {
    try {
      const reviewConfirmed = formData.get("reviewConfirmed") === "on" || formData.get("reviewConfirmed") === "true";
      const staffIdentity = authenticatedStaffActor(session, String(formData.get("staffIdentity") ?? ""));
      const res = await applyCheckoutDeduplicationBatch(prisma, session.shop, {
        staffIdentity,
        confirmApply: true,
        reviewConfirmed,
        batchSize: 25,
      });
      return {
        ok: true,
        notice: `Reviewed deduplication applied safely: merged ${res.mergedGroups} group(s) (${res.mergedRows} duplicate rows), preserved all checkout history events.${res.hasMore ? " Additional duplicate groups remain — click Apply Reviewed Deduplication to continue." : ""}`,
      };
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : "Could not apply deduplication." },
        { status: 400 },
      );
    }
  }

  if (intent === "export-csv") {
    const url = new URL(request.url);
    const filters = parseFiltersFromUrl(url);
    const cols = parseColumnsParam(String(formData.get("cols") ?? ""));
    const csv = await exportAbandonedCheckoutsCsv(prisma, session.shop, filters, cols);
    return {
      ok: true,
      csv,
      filename: `abandoned-checkouts-${session.shop.split(".")[0]}.csv`,
    };
  }

  if (intent === "record-consent") {
    try {
      const occurredRaw = String(formData.get("occurredAt") ?? "").trim();
      const occurredAt = occurredRaw ? new Date(occurredRaw) : new Date();
      if (!Number.isFinite(occurredAt.getTime())) {
        return Response.json({ ok: false, error: "Invalid consent timestamp." }, { status: 400 });
      }
      const staffIdentity = authenticatedStaffActor(session, String(formData.get("staffIdentity") ?? ""));
      const scopeRaw = String(formData.get("scope") ?? "MARKETING_RECOVERY");
      const scope = scopeRaw === "ORDER_UPDATES" ? "ORDER_UPDATES" : "MARKETING_RECOVERY";
      const res = await recordVerifiedCheckoutConsent(prisma, {
        shop: session.shop,
        phoneNumber: String(formData.get("phoneNumber") ?? ""),
        customerId: String(formData.get("customerId") ?? "").trim() || null,
        checkoutId: String(formData.get("checkoutId") ?? "").trim() || null,
        scope,
        source: String(formData.get("source") ?? ""),
        staffIdentity,
        evidence: String(formData.get("evidence") ?? ""),
        recipientConfirmed: formData.get("recipientConfirmed") === "on" || formData.get("recipientConfirmed") === "true",
        occurredAt,
        admin,
      });
      if (!res.granted) {
        return Response.json(
          {
            ok: false,
            error: `Marketing consent was NOT granted (failed closed): ${res.shopifySyncError || res.shopifySyncStatus}. Audit event recorded.`,
          },
          { status: 422 },
        );
      }
      return {
        ok: true,
        notice:
          scope === "ORDER_UPDATES"
            ? "Verified transactional WhatsApp permission recorded locally (marketing status & suppressions unchanged)."
            : "Verified marketing consent confirmed by Shopify customerPhoneNumber and recorded.",
      };
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : "Could not record verified consent." },
        { status: 400 },
      );
    }
  }

  if (intent === "revoke-consent") {
    try {
      const occurredRaw = String(formData.get("occurredAt") ?? "").trim();
      const occurredAt = occurredRaw ? new Date(occurredRaw) : new Date();
      if (!Number.isFinite(occurredAt.getTime())) {
        return Response.json({ ok: false, error: "Invalid revocation timestamp." }, { status: 400 });
      }
      const staffIdentity = authenticatedStaffActor(session, String(formData.get("staffIdentity") ?? ""));
      const res = await revokeCheckoutConsent(prisma, {
        shop: session.shop,
        phoneNumber: String(formData.get("phoneNumber") ?? ""),
        customerId: String(formData.get("customerId") ?? "").trim() || null,
        checkoutId: String(formData.get("checkoutId") ?? "").trim() || null,
        scope: (String(formData.get("scope") ?? "ALL") as "MARKETING_RECOVERY" | "ORDER_UPDATES" | "ALL"),
        source: String(formData.get("source") ?? "MERCHANT_REVOCATION"),
        staffIdentity,
        evidence: String(formData.get("evidence") ?? ""),
        occurredAt,
        admin,
      });
      return {
        ok: true,
        notice: `Consent revoked and recorded. Cancelled ${res.cancelledJobs} pending recovery reminder job(s).${res.shopifySyncStatus === "SYNCED" ? " Shopify updated to UNSUBSCRIBED." : res.shopifySyncError ? ` (${res.shopifySyncError})` : ""}`,
      };
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : "Could not revoke consent." },
        { status: 400 },
      );
    }
  }

  if (intent === "save-retention") {
    try {
      const checkoutDays = Number(formData.get("abandonedCheckoutRetentionDays"));
      const anonDays = Number(formData.get("anonymousSessionRetentionDays"));
      await saveCheckoutRetentionSettings(prisma, session.shop, {
        abandonedCheckoutRetentionDays: checkoutDays,
        anonymousSessionRetentionDays: anonDays,
      });
      return { ok: true, notice: "Retention policy saved." };
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : "Invalid retention policy values." },
        { status: 400 },
      );
    }
  }

  if (intent === "run-retention-sweep") {
    const swept = await runCheckoutRetentionSweep(prisma, session.shop);
    return {
      ok: true,
      notice: `Retention sweep complete: ${swept.expiredCount} expired checkout(s) archived, ${swept.purgedAnonymousCount} expired anonymous session(s) purged.${swept.hasMore ? " More old records remain; run again to continue." : ""}`,
    };
  }

  if (intent === "delete-customer-data") {
    try {
      const confirmDelete = formData.get("confirmDelete") === "on" || formData.get("confirmDelete") === "true";
      const staffIdentity = authenticatedStaffActor(session, String(formData.get("staffIdentity") ?? ""));
      const res = await deleteCheckoutCustomerData(prisma, session.shop, {
        checkoutId: String(formData.get("checkoutId") ?? "").trim() || null,
        customerId: String(formData.get("customerId") ?? "").trim() || null,
        phoneNumber: String(formData.get("phoneNumber") ?? "").trim() || null,
        email: String(formData.get("email") ?? "").trim() || null,
        confirmDelete,
        staffIdentity,
        reason: String(formData.get("reason") ?? "").trim() || null,
      });
      return {
        ok: true,
        notice: `Deleted PII from ${res.scrubbedCheckouts} checkout record(s), scrubbed ${res.scrubbedJobs} job(s), removed ${res.deletedAuditEvents} non-opt-out audit event(s) (opt-out suppressions preserved).`,
      };
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : "Could not delete customer checkout data." },
        { status: 400 },
      );
    }
  }

  return Response.json({ ok: false, error: "Unsupported action." }, { status: 400 });
};

const CONSENT_BADGE_LABELS: Record<string, string> = {
  MARKETING_SUBSCRIBED: "Marketing opted-in",
  TRANSACTIONAL_ONLY: "Order updates only",
  REVOKED_OR_OPTED_OUT: "Opted out (STOP)",
  MISSING: "No consent",
};

const MARKETING_STATE_LABELS: Record<string, string> = {
  SUBSCRIBED: "Subscribed",
  NEVER_SUBSCRIBED: "Not subscribed",
  UNSUBSCRIBED: "Unsubscribed",
  REDACT: "Redacted",
  UNKNOWN: "Unknown",
};

const TRANSACTIONAL_STATE_LABELS: Record<string, string> = {
  GRANTED: "Verified permission",
  REVOKED: "Revoked / STOP",
  NONE: "Not granted",
};

const STAGE_LABELS: Record<string, string> = {
  ANONYMOUS: "Anonymous",
  CONTACT_INFO: "Contact info",
  SHIPPING: "Shipping",
  PAYMENT: "Payment",
  COMPLETED: "Completed",
  UNKNOWN: "Unknown",
};

const SOURCE_LABELS: Record<string, string> = {
  SHOPIFY_NATIVE: "Shopify native",
  SHOPIFY_WEBHOOK: "Shopify webhook",
  RAZORPAY: "Razorpay",
  UNKNOWN: "Unknown",
};

const STATUS_LABELS: Record<string, string> = {
  OPEN: "Open",
  RECOVERED: "Recovered",
  EXPIRED: "Expired",
  QUEUED: "Queued",
  SENDING: "Sending",
  SENT: "Sent",
  DELIVERED: "Delivered",
  READ: "Read",
  FAILED: "Failed",
  SKIPPED: "Skipped",
  CANCELLED: "Cancelled",
};

function labelFrom(map: Record<string, string>, value: string | null | undefined, fallback = "Unknown") {
  if (!value) return fallback;
  return map[value] ?? value;
}

function badgeClass(badge: string) {
  if (badge === "MARKETING_SUBSCRIBED" || badge === "RECOVERED" || badge === "DELIVERED" || badge === "READ") {
    return "wa-pill wa-badge-live";
  }
  if (badge === "REVOKED_OR_OPTED_OUT" || badge === "FAILED" || badge === "CANCELLED") {
    return "wa-pill wa-badge-danger";
  }
  if (badge === "TRANSACTIONAL_ONLY" || badge === "SKIPPED" || badge === "QUEUED") {
    return "wa-pill wa-badge-warn";
  }
  return "wa-pill";
}

function money(currency: string, amount: number | null | undefined) {
  const val = Number(amount ?? 0);
  if (currency === "INR") return `₹${val.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${currency} ${val.toFixed(2)}`;
}

function formatDelay(seconds: number) {
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

export default function AbandonedCheckoutsManagerPage() {
  const data = useLoaderData<typeof loader>();
  const [searchParams, setSearchParams] = useSearchParams();
  const revalidator = useRevalidator();
  useVisibleRefresh(true);

  const actionFetcher = useFetcher<{ ok?: boolean; error?: string; notice?: string }>();
  const csvFetcher = useFetcher<{ ok?: boolean; error?: string; csv?: string; filename?: string }>();
  useActionToast(actionFetcher.data);
  useActionToast(csvFetcher.data);

  const [visibleCols, setVisibleCols] = useState<CheckoutColumnId[]>(
    () => CHECKOUT_COLUMNS.map((c) => c.id),
  );
  const [showAuditPanel, setShowAuditPanel] = useState(false);
  const [showRetentionPanel, setShowRetentionPanel] = useState(false);
  const [showColumnsPanel, setShowColumnsPanel] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [consentTab, setConsentTab] = useState<"grant" | "revoke">("grant");

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(COL_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const clean = parsed.filter((c): c is CheckoutColumnId => typeof c === "string" && VALID_COLUMNS.has(c));
        if (clean.length) setVisibleCols(clean);
      }
    } catch {
      /* ignore localStorage failures */
    }
  }, []);

  useEffect(() => {
    if (csvFetcher.data?.ok && csvFetcher.data.csv) {
      const blob = new Blob([csvFetcher.data.csv], { type: "text/csv;charset=utf-8;" });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = csvFetcher.data.filename || "abandoned-checkouts.csv";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(blobUrl);
    }
  }, [csvFetcher.data]);

  const toggleCol = (id: CheckoutColumnId) => {
    setVisibleCols((prev) => {
      const next = prev.includes(id)
        ? prev.length > 1
          ? prev.filter((c) => c !== id)
          : prev
        : [...prev, id];
      try {
        window.localStorage.setItem(COL_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const isCol = (id: CheckoutColumnId) => visibleCols.includes(id);

  const selectCheckout = (checkoutId: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (checkoutId) next.set("selected", checkoutId);
    else next.delete("selected");
    setSearchParams(next);
  };

  const goPage = (targetPage: number) => {
    const next = new URLSearchParams(searchParams);
    next.set("page", String(Math.max(1, targetPage)));
    setSearchParams(next);
  };

  const toggleSort = (field: NonNullable<CheckoutManagerFilters["sortBy"]>) => {
    const next = new URLSearchParams(searchParams);
    const same = data.filters.sortBy === field;
    next.set("sortBy", field);
    next.set("sortDir", same && data.filters.sortDir === "desc" ? "asc" : "desc");
    next.set("page", "1");
    setSearchParams(next);
  };

  const copyRecoveryLink = async (id: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
    } catch {
      /* clipboard permission denied */
    }
  };

  const sortArrow = (field: string) =>
    data.filters.sortBy === field ? (data.filters.sortDir === "asc" ? " ▲" : " ▼") : "";

  const nowLocalInput = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

  return (
    <s-page inlineSize="large" heading="Abandoned Checkouts Manager">
      <section className="bc-log-workspace wa-workspace">
        <header style={{ display: "grid", gap: 4 }}>
          <h1>Abandoned Checkouts</h1>
          <p style={{ margin: 0, color: "var(--bc-muted)" }}>
            Shopify-native checkout recovery workspace with strict transactional vs. marketing consent separation, audit logs, and retention controls.
          </p>
        </header>

        <div className="wa-bar">
          <AutomationTabs activeTab="abandoned-checkouts" workflowCount={data.workflowCount} />
          <div className="wa-buttons">
              <button type="button" className="bc-button" onClick={() => setShowAuditPanel((v) => !v)}>
                Data audit ({data.audit.total})
              </button>
              <button type="button" className="bc-button" onClick={() => setShowColumnsPanel((v) => !v)}>
                Columns ({visibleCols.length})
              </button>
              <button type="button" className="bc-button" onClick={() => setShowRetentionPanel((v) => !v)}>
                Retention
              </button>
              <csvFetcher.Form method="post">
                <input type="hidden" name="intent" value="export-csv" />
                <input type="hidden" name="cols" value={visibleCols.join(",")} />
                <button type="submit" className="bc-button bc-progress-button" aria-busy={csvFetcher.state !== "idle"} disabled={csvFetcher.state !== "idle"}>
                  {csvFetcher.state === "idle" ? "Export CSV" : "Exporting…"}
                </button>
              </csvFetcher.Form>
              <actionFetcher.Form method="post">
                <input type="hidden" name="intent" value="sync-checkouts" />
                <button type="submit" className="bc-button bc-button-primary bc-progress-button bc-magnetic" onPointerMove={magneticMove} onPointerLeave={resetMotion} aria-busy={actionFetcher.state !== "idle"} disabled={actionFetcher.state !== "idle"}>
                  <span>{actionFetcher.state === "idle" ? "Reconcile Shopify" : "Syncing…"}</span>
                </button>
              </actionFetcher.Form>
              <button
                type="button"
                className="bc-button"
                aria-label="Refresh abandoned checkouts"
                disabled={revalidator.state !== "idle"}
                onClick={() => revalidator.revalidate()}
              >
                ↻
              </button>
            </div>
          </div>

          {actionFetcher.data?.notice && (
            <p role="status" style={{ margin: 0, color: "var(--bc-success)" }}>{actionFetcher.data.notice}</p>
          )}
          {actionFetcher.data?.error && (
            <p role="alert" style={{ margin: 0, color: "var(--bc-danger)" }}>{actionFetcher.data.error}</p>
          )}
          {data.devStoreBlocked && (
            <p role="alert" style={{ margin: 0, color: "var(--bc-warning)" }}>
              Non-production dev store detected; automated sending remains blocked.
            </p>
          )}

          {/* 6 Summary Cards */}
          <div className="wa-stats-grid">
            <div className="wa-stat-card">
              <strong>{data.audit.total}</strong>
              <small>All sessions ({data.audit.anonymous} anonymous)</small>
            </div>
            <div className="wa-stat-card">
              <strong>{data.audit.identifiable}</strong>
              <small>Sessions with contact details</small>
            </div>
            <div className="wa-stat-card">
              <strong>{data.audit.openCount}</strong>
              <small>Open sessions incl. anonymous</small>
            </div>
            <div className="wa-stat-card">
              <strong style={{ color: "var(--bc-success)" }}>{data.audit.recoveredCount}</strong>
              <small>Recovered checkouts</small>
            </div>
            <div className="wa-stat-card">
              <strong>{data.audit.eligibleForWhatsAppRecovery}</strong>
              <small>Eligible for WhatsApp recovery</small>
            </div>
            <div className="wa-stat-card">
              <strong style={{ color: "var(--bc-success)" }}>{money("INR", data.audit.recoveredRevenue)}</strong>
              <small>Recovered revenue</small>
            </div>
          </div>

          {/* Workflow safety banner */}
          <section className="bc-log-card" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
            <div style={{ display: "grid", gap: 4 }}>
              <strong>Three-Step Abandoned Checkout Recovery Workflow</strong>
              <small>
                Global Automation Switch: <strong>{data.retention.automationEnabled ? "ON" : "OFF (Paused until owner approval)"}</strong>
                {data.workflows.length ? (
                  <>
                    {" · "}
                    {data.workflows.map((w) => (
                      <span key={w.id}>
                        {w.name} ({w.liveEnabled ? "LIVE" : w.livePaused ? "PAUSED" : "STOPPED / DRAFT"}):{" "}
                        {w.steps.map((s) => `#${s.stepIndex + 1} ${s.templateName} @ ${formatDelay(s.delaySeconds)}`).join(" → ")}
                      </span>
                    ))}
                  </>
                ) : (
                  " · Configure preset 3-step workflow in Automations."
                )}
              </small>
            </div>
            <Link className="bc-button" to="/app/automations">Manage Workflows</Link>
          </section>

          {/* Optional Data Completeness & Sync Audit */}
          {showAuditPanel && (
            <section className="bc-log-card" style={{ display: "grid", gap: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <strong>Mirror Completeness &amp; Integrity Audit</strong>
                <small>
                  Last sync: {data.syncState?.lastCompletedAt ? indiaTime(data.syncState.lastCompletedAt) : "Not yet run"}
                  {data.syncState?.hasCursor ? " · Resume cursor active" : ""}
                  {data.syncState?.lastError ? ` · Error: ${data.syncState.lastError}` : ""}
                </small>
              </div>
              <div className="wa-inline-stats">
                <span>Missing phone: <strong>{data.audit.missingPhone}</strong></span>
                <span>Missing email: <strong>{data.audit.missingEmail}</strong></span>
                <span>Anonymous (no phone &amp; email): <strong>{data.audit.missingBoth}</strong></span>
                <span>Missing recovery URL: <strong>{data.audit.missingRecoveryUrl}</strong></span>
                <span>Suppressed / Opted out: <strong>{data.audit.suppressedCount}</strong></span>
                <span>Transactional-only (no marketing): <strong>{data.audit.transactionalOnlyCount}</strong></span>
                <span>Duplicate tokens: <strong>{data.audit.duplicateCandidateTokens}</strong></span>
                <span>Expired: <strong>{data.audit.expiredCount}</strong></span>
                <span>Deleted (GDPR): <strong>{data.audit.deletedCount}</strong></span>
              </div>
              <div className="wa-inline-stats">
                <span>Sources: {Object.entries(data.audit.bySource).map(([k, v]) => `${k}: ${v}`).join(" · ") || "None"}</span>
                <span>Stages: {Object.entries(data.audit.byStage).map(([k, v]) => `${k}: ${v}`).join(" · ") || "None"}</span>
              </div>
              <div className="wa-inline-stats">
                <span>
                  Historical Backfill:{" "}
                  <strong>
                    {data.syncState?.backfillCompletedAt
                      ? `Completed (${indiaTime(data.syncState.backfillCompletedAt)}, ${data.syncState.backfillSyncedCount} synced)`
                      : data.syncState?.hasBackfillCursor
                        ? `In progress (${data.syncState.backfillSyncedCount} synced)`
                        : "Not started"}
                  </strong>
                </span>
                <span>
                  Dedupe Status:{" "}
                  <strong>
                    {data.syncState?.dedupeCompletedAt
                      ? `Applied (${data.syncState.dedupeMergedCount} merged, ${data.syncState.dedupeEnrichedCount} enriched)`
                      : data.syncState?.dedupeDryRunAt
                        ? `Dry-run ready (${indiaTime(data.syncState.dedupeDryRunAt)})`
                        : data.syncState?.hasDedupeCursor
                          ? "Dry-run in progress"
                          : "Not scanned"}
                  </strong>
                </span>
              </div>
              {data.syncState?.dedupeDryRunReport && (
                <div className="bc-ac-subcard">
                  <h3>Non-Destructive Deduplication Dry-Run Report</h3>
                  <div className="wa-inline-stats">
                    <span>Scanned: <strong>{data.syncState.dedupeDryRunReport.scanned}</strong></span>
                    <span>Duplicate groups: <strong>{data.syncState.dedupeDryRunReport.duplicateGroupCount}</strong></span>
                    <span>Duplicate rows: <strong>{data.syncState.dedupeDryRunReport.duplicateRowCount}</strong></span>
                    <span>Enrichable contacts: <strong>{data.syncState.dedupeDryRunReport.enrichableCount}</strong></span>
                  </div>
                  {data.syncState.dedupeDryRunReport.groups.slice(0, 10).map((g) => (
                    <small key={g.token} style={{ color: "var(--bc-muted)" }}>
                      Token <code>{g.token}</code> → Keep <code>{g.keeperId}</code> ({g.keeperTotal.toFixed(2)}), merge {g.duplicateIds.length} duplicate(s) ({g.historyEventsCount} history events preserved)
                    </small>
                  ))}
                  {data.syncState.dedupeDryRunAt && data.syncState.dedupeDryRunReport.duplicateGroupCount > 0 && (
                    <actionFetcher.Form method="post" style={{ display: "grid", gap: 8, marginTop: 6 }}>
                      <input type="hidden" name="intent" value="dedupe-apply" />
                      <label className="wa-checkbox-row">
                        <input type="checkbox" name="reviewConfirmed" required />
                        I have reviewed the dry-run report above and confirm preserving checkout history on canonical records ({data.authenticatedActor}).
                      </label>
                      <div>
                        <button type="submit" className="bc-button bc-button-primary" disabled={actionFetcher.state !== "idle"}>
                          Approve &amp; Apply Reviewed Deduplication
                        </button>
                      </div>
                    </actionFetcher.Form>
                  )}
                </div>
              )}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <actionFetcher.Form method="post">
                  <input type="hidden" name="intent" value="backfill-checkouts" />
                  <button type="submit" className="bc-button" disabled={actionFetcher.state !== "idle"}>
                    {data.syncState?.backfillCompletedAt
                      ? "Backfill Complete"
                      : data.syncState?.hasBackfillCursor
                        ? "Continue Historical Backfill"
                        : "Run Historical Backfill"}
                  </button>
                </actionFetcher.Form>
                {data.syncState?.backfillCompletedAt && (
                  <actionFetcher.Form method="post">
                    <input type="hidden" name="intent" value="backfill-checkouts" />
                    <input type="hidden" name="reset" value="true" />
                    <button type="submit" className="bc-button" disabled={actionFetcher.state !== "idle"}>
                      Reset &amp; Re-sync History
                    </button>
                  </actionFetcher.Form>
                )}
                <actionFetcher.Form method="post">
                  <input type="hidden" name="intent" value="dedupe-dry-run" />
                  {data.syncState?.dedupeDryRunAt && <input type="hidden" name="reset" value="true" />}
                  <button type="submit" className="bc-button" disabled={actionFetcher.state !== "idle"}>
                    {data.syncState?.dedupeDryRunAt ? "Re-run Dedupe Dry-Run" : "Run Dedupe Dry-Run (Non-destructive)"}
                  </button>
                </actionFetcher.Form>
                <actionFetcher.Form method="post">
                  <input type="hidden" name="intent" value="enrich-contacts" />
                  <button type="submit" className="bc-button" disabled={actionFetcher.state !== "idle"}>
                    Enrich Missing Contacts (Non-destructive)
                  </button>
                </actionFetcher.Form>
              </div>
              <small>
                Background backfill &amp; deduplication never schedule WhatsApp messages. Missing contact fields and sources are reported honestly and never fabricated. Fastrr-specific fields are not implemented.
              </small>
            </section>
          )}

          {/* Optional Column Visibility Picker */}
          {showColumnsPanel && (
            <section className="bc-log-card" style={{ display: "grid", gap: 8 }}>
              <strong>Visible Table &amp; CSV Export Columns</strong>
              <div className="bc-ac-col-chips">
                {CHECKOUT_COLUMNS.map((col) => (
                  <label key={col.id} className="bc-ac-col-chip">
                    <input
                      type="checkbox"
                      checked={isCol(col.id)}
                      onChange={() => toggleCol(col.id)}
                    />
                    {col.label}
                  </label>
                ))}
              </div>
            </section>
          )}

          {/* Optional Retention Settings */}
          {showRetentionPanel && (
            <section className="bc-log-card" style={{ display: "grid", gap: 10 }}>
              <strong>Checkout Retention &amp; Purge Settings</strong>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
                <actionFetcher.Form method="post" style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
                  <input type="hidden" name="intent" value="save-retention" />
                  <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                    Identifiable checkout retention (days)
                    <input
                      className="bc-input"
                      type="number"
                      name="abandonedCheckoutRetentionDays"
                      min={7}
                      max={730}
                      defaultValue={data.retention.abandonedCheckoutRetentionDays}
                    />
                  </label>
                  <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                    Anonymous session purge (days)
                    <input
                      className="bc-input"
                      type="number"
                      name="anonymousSessionRetentionDays"
                      min={1}
                      max={365}
                      defaultValue={data.retention.anonymousSessionRetentionDays}
                    />
                  </label>
                  <button type="submit" className="bc-button bc-button-primary" disabled={actionFetcher.state !== "idle"}>
                    Save Retention Policy
                  </button>
                </actionFetcher.Form>
                <actionFetcher.Form method="post">
                  <input type="hidden" name="intent" value="run-retention-sweep" />
                  <button type="submit" className="bc-button" disabled={actionFetcher.state !== "idle"}>
                    Run Retention Sweep Now
                  </button>
                </actionFetcher.Form>
              </div>
            </section>
          )}

          {/* Search & Multi-Faceted Filter Form */}
          <nav aria-label="Checkout activity" style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {([
              ["IDENTIFIABLE", "Abandoned checkouts", data.audit.identifiable],
              ["PHONE", "Phone available", data.audit.total - data.audit.missingPhone],
              ["ANONYMOUS", "Checkout sessions", data.audit.anonymous],
              ["ALL", "All activity", data.audit.total],
            ] as const).map(([id, label, count]) => {
              const current = data.filters.identifiable === id;
              const next = new URLSearchParams(searchParams);
              next.set("identifiable", id);
              for (const key of ["page", "selected", "stage", "consent"]) next.delete(key);
              return (
                <Link key={id} aria-current={current ? "page" : undefined}
                  className={current ? "bc-button bc-button-primary" : "bc-button"}
                  to={{ search: next.toString() }}>{label} · {count}</Link>
              );
            })}
          </nav>
          <small style={{ color: "var(--bc-muted)" }}>
            Counts cover all sessions before filters. Shopify sends checkout activity even before a shopper enters contact details.
            Last activity shows the latest checkout update. The exact time a shopper left is unknown.
          </small>
          <Form key={searchParams.toString()} method="get" className="bc-log-card" style={{ display: "grid", gap: 10 }}>
            <input type="hidden" name="page" value="1" />
            <input type="hidden" name="sortBy" value={data.filters.sortBy} />
            <input type="hidden" name="sortDir" value={data.filters.sortDir} />
            <div className="bc-ac-filter-grid">
              <label>
                Search name, phone, email, ID
                <input
                  className="bc-input bc-search-expand"
                  type="search"
                  name="q"
                  placeholder="Name, +91..., email, token"
                  defaultValue={data.filters.q}
                />
              </label>
              <label>
                Checkout status
                <select className="bc-input" name="status" defaultValue={data.filters.status}>
                  <option value="ALL">All statuses</option>
                  <option value="OPEN">Open / Abandoned</option>
                  <option value="RECOVERED">Recovered</option>
                  <option value="EXPIRED">Expired</option>
                </select>
              </label>
              <input type="hidden" name="identifiable" value={data.filters.identifiable} />
              <label>
                WhatsApp consent
                <select className="bc-input" name="consent" defaultValue={data.filters.consent}>
                  <option value="ALL">All consent states</option>
                  <option value="ELIGIBLE_MARKETING">Eligible for recovery (Open + Opted-in)</option>
                  <option value="MARKETING_SUBSCRIBED">Marketing subscribed</option>
                  <option value="TRANSACTIONAL_ONLY">Transactional only</option>
                  <option value="MISSING">Missing consent</option>
                  <option value="REVOKED_OR_OPTED_OUT">Revoked / STOP suppressed</option>
                </select>
              </label>
              <label>
                Source
                <select className="bc-input" name="source" defaultValue={data.filters.source}>
                  <option value="ALL">All sources</option>
                  <option value="SHOPIFY_NATIVE">Shopify native</option>
                  <option value="SHOPIFY_WEBHOOK">Shopify webhook</option>
                  <option value="RAZORPAY">Razorpay</option>
                  <option value="UNKNOWN">Unknown</option>
                </select>
              </label>
              <label>
                Drop-off stage
                <select className="bc-input" name="stage" defaultValue={data.filters.stage}>
                  <option value="ALL">All stages</option>
                  <option value="ANONYMOUS">Anonymous</option>
                  <option value="CONTACT_INFO">Contact info</option>
                  <option value="SHIPPING">Shipping</option>
                  <option value="PAYMENT">Payment</option>
                  <option value="COMPLETED">Completed</option>
                  <option value="UNKNOWN">Unknown</option>
                </select>
              </label>
              <label>
                From (IST)
                <input className="bc-input" type="date" name="dateFrom" defaultValue={data.filters.dateFrom} />
              </label>
              <label>
                To (IST)
                <input className="bc-input" type="date" name="dateTo" defaultValue={data.filters.dateTo} />
              </label>
              <label>
                Min cart value
                <input
                  className="bc-input"
                  type="number"
                  step="0.01"
                  name="minAmount"
                  defaultValue={data.filters.minAmount ?? ""}
                  placeholder="0"
                />
              </label>
              <label>
                Max cart value
                <input
                  className="bc-input"
                  type="number"
                  step="0.01"
                  name="maxAmount"
                  defaultValue={data.filters.maxAmount ?? ""}
                  placeholder="Any"
                />
              </label>
              <label>
                Rows per page
                <select className="bc-input" name="pageSize" defaultValue={String(data.filters.pageSize)}>
                  <option value="15">15</option>
                  <option value="25">25</option>
                  <option value="50">50</option>
                </select>
              </label>
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" }}>
              <small>
                Showing {data.listing.items.length} of {data.listing.totalFiltered} matching sessions (Page {data.listing.page} / {data.listing.totalPages})
              </small>
              <div style={{ display: "flex", gap: 8 }}>
                <Link className="bc-button" to="/app/abandoned-checkouts">Reset filters</Link>
                <button type="submit" className="bc-button bc-button-primary">Apply filters</button>
              </div>
            </div>
          </Form>

          {/* Table + Selected Detail Split */}
          <div className={`bc-ac-shell ${data.detail ? "has-detail" : ""}`}>
            <div style={{ display: "grid", gap: 10 }}>
              <div className="wa-table">
                <table>
                  <thead>
                    <tr>
                      {isCol("abandonedAt") && (
                        <th>
                          <button type="button" className="bc-sort-btn" onClick={() => toggleSort("abandonedAt")} style={{ background: "none", border: 0, color: "inherit", font: "inherit", cursor: "pointer", padding: 0 }}>
                            Last activity (IST){sortArrow("abandonedAt")}
                          </button>
                        </th>
                      )}
                      {isCol("customer") && (
                        <th>
                          <button type="button" className="bc-sort-btn" onClick={() => toggleSort("customerName")} style={{ background: "none", border: 0, color: "inherit", font: "inherit", cursor: "pointer", padding: 0 }}>
                            Customer{sortArrow("customerName")}
                          </button>
                        </th>
                      )}
                      {isCol("items") && <th>Cart items</th>}
                      {isCol("totalPrice") && (
                        <th>
                          <button type="button" className="bc-sort-btn" onClick={() => toggleSort("totalPrice")} style={{ background: "none", border: 0, color: "inherit", font: "inherit", cursor: "pointer", padding: 0 }}>
                            Value{sortArrow("totalPrice")}
                          </button>
                        </th>
                      )}
                      {isCol("dropOffStage") && <th>Stage</th>}
                      {isCol("source") && <th>Source</th>}
                      {isCol("status") && <th>Status</th>}
                      {isCol("consent") && <th>WhatsApp consent</th>}
                      {isCol("automation") && <th>Recovery steps</th>}
                      {isCol("recoveryUrl") && <th>Recovery link</th>}
                      <th style={{ textAlign: "right" }}>Inspect</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.listing.items.map((row) => (
                      <tr
                        key={row.id}
                        style={
                          data.detail?.checkout.id === row.id
                            ? { background: "var(--bc-surface-muted)" }
                            : undefined
                        }
                      >
                        {isCol("abandonedAt") && (
                          <td>
                            <div>{indiaTime(row.abandonedAt)}</div>
                        <small>Started {row.createdAtShopify ? indiaTime(row.createdAtShopify) : "—"}</small>
                            <small style={{ color: "var(--bc-muted)" }}>{row.checkoutToken || row.id.split("/").pop()}</small>
                          </td>
                        )}
                        {isCol("customer") && (
                          <td>
                            <strong>{row.customerName || (row.anonymousSession ? "Anonymous session" : "Customer")}</strong>
                            <div><small>{row.customerPhone || row.shippingPhone || row.billingPhone || "Missing phone"}</small></div>
                            <div><small style={{ color: "var(--bc-muted)" }}>{row.customerEmail || "Missing email"}</small></div>
                          </td>
                        )}
                        {isCol("items") && (
                          <td>
                            {row.items.length ? (
                              <>
                                <span>{row.items[0].title} ×{row.items[0].quantity}</span>
                                {row.items.length > 1 && <div><small>+{row.items.length - 1} more</small></div>}
                              </>
                            ) : (
                              <small>No line items</small>
                            )}
                          </td>
                        )}
                        {isCol("totalPrice") && <td>{money(row.currencyCode, row.totalPrice)}</td>}
                        {isCol("dropOffStage") && <td><span className="wa-pill">{labelFrom(STAGE_LABELS, row.dropOffStage)}</span></td>}
                        {isCol("source") && <td><small>{labelFrom(SOURCE_LABELS, row.source)}</small>{row.webhookReceived && <div><small>Checkout webhook received</small></div>}</td>}
                        {isCol("status") && (
                          <td>
                            <span className={badgeClass(row.statusLabel)}>{labelFrom(STATUS_LABELS, row.statusLabel, row.statusLabel)}</span>
                            {row.recoveryOrderId && (
                              <div><small>{money(row.currencyCode, row.recoveredRevenue ?? row.totalPrice)}</small></div>
                            )}
                          </td>
                        )}
                        {isCol("consent") && (
                          <td>
                            {!row.customerPhone ? <small>No messaging phone</small> : <><span className={badgeClass(row.consent.badge)}>{labelFrom(CONSENT_BADGE_LABELS, row.consent.badge, row.consent.badge)}</span>
                            {row.consent.eligibleForWhatsAppRecovery ? (
                              <div><small style={{ color: "var(--bc-success)" }}>Recovery eligible</small></div>
                            ) : row.consent.ineligibleReason ? (
                              row.consent.ineligibleReason.length > 44 ? (
                                <details className="bc-err-details">
                                  <summary>Not eligible · details</summary>
                                  <p>{row.consent.ineligibleReason}</p>
                                </details>
                              ) : (
                                <div><small style={{ color: "var(--bc-muted)" }}>{row.consent.ineligibleReason}</small></div>
                              )
                            ) : (
                              <div><small style={{ color: "var(--bc-muted)" }}>Not eligible</small></div>
                            )}</>}
                          </td>
                        )}
                        {isCol("automation") && (
                          <td>
                            {row.automationSummary.totalSteps ? (
                              <small>
                                {row.automationSummary.sent} sent · {row.automationSummary.queued} queued ·{" "}
                                {row.automationSummary.cancelled} cancelled · {row.automationSummary.skipped} skipped
                              </small>
                            ) : (
                              <small style={{ color: "var(--bc-muted)" }}>No steps queued</small>
                            )}
                          </td>
                        )}
                        {isCol("recoveryUrl") && (
                          <td>
                            {row.abandonedCheckoutUrl ? (
                              <button
                                type="button"
                                className="bc-button"
                                onClick={() => copyRecoveryLink(row.id, row.abandonedCheckoutUrl!)}
                              >
                                {copiedId === row.id ? "Copied" : "Copy link"}
                              </button>
                            ) : (
                              <small style={{ color: "var(--bc-muted)" }}>Unavailable</small>
                            )}
                          </td>
                        )}
                        <td style={{ textAlign: "right" }}>
                          <button
                            type="button"
                            className="bc-button"
                            onClick={() => selectCheckout(data.detail?.checkout.id === row.id ? null : row.id)}
                          >
                            {data.detail?.checkout.id === row.id ? "Close" : "Details"}
                          </button>
                        </td>
                      </tr>
                    ))}
                    {!data.listing.items.length && (
                      <tr>
                        <td colSpan={visibleCols.length + 1} className="wa-empty">
                          <strong>No sessions match the active filters</strong>
                          <p>Try resetting filters or clicking Reconcile Shopify to pull native checkout records.</p>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {data.listing.totalPages > 1 && (
                <div style={{ display: "flex", gap: 8, justifyContent: "space-between", alignItems: "center" }}>
                  <small>Page {data.listing.page} of {data.listing.totalPages}</small>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      className="bc-button"
                      disabled={data.listing.page <= 1}
                      onClick={() => goPage(data.listing.page - 1)}
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      className="bc-button"
                      disabled={data.listing.page >= data.listing.totalPages}
                      onClick={() => goPage(data.listing.page + 1)}
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Customer & Checkout Detail Panel */}
            {data.detail && (
              <aside className="bc-ac-detail" aria-label="Checkout customer details">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                  <div>
                    <h2 style={{ margin: 0, fontSize: 16 }}>
                      {data.detail.checkout.customerName || (data.detail.checkout.anonymousSession ? "Anonymous session" : "Checkout customer")}
                    </h2>
                    <small style={{ color: "var(--bc-muted)" }}>
                      {data.detail.checkout.id} · Source: {labelFrom(SOURCE_LABELS, data.detail.checkout.source)} · Stage: {labelFrom(STAGE_LABELS, data.detail.checkout.dropOffStage)}
                    </small>
                  </div>
                  <button type="button" className="bc-button" onClick={() => selectCheckout(null)}>✕</button>
                </div>

                {/* Contact & Recovery Summary */}
                <div className="bc-ac-subcard">
                  <h3>Customer Identity &amp; Cart Summary</h3>
                  <div className="wa-inline-stats">
                    <span>Phone: <strong>{data.detail.checkout.customerPhone || "Missing"}</strong></span>
                    <span>Email: <strong>{data.detail.checkout.customerEmail || "Missing"}</strong></span>
                    <span>Value: <strong>{money(data.detail.checkout.currencyCode, data.detail.checkout.totalPrice)}</strong></span>
                    <span>Status: <strong>{labelFrom(STATUS_LABELS, data.detail.checkout.statusLabel, data.detail.checkout.statusLabel)}</strong></span>
                  </div>
                  {data.detail.recoveryOrder && (
                    <small style={{ color: "var(--bc-success)" }}>
                      Recovered by Shopify Order {data.detail.recoveryOrder.orderName} ({money(data.detail.recoveryOrder.currencyCode, data.detail.recoveryOrder.totalPrice)})
                    </small>
                  )}
                  <div style={{ display: "grid", gap: 4 }}>
                    {data.detail.checkout.items.map((item, i) => (
                      <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                        <span>{item.title}</span>
                        <strong>×{item.quantity}</strong>
                      </div>
                    ))}
                  </div>
                  {data.detail.checkout.abandonedCheckoutUrl && (
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="bc-button"
                        onClick={() => copyRecoveryLink(data.detail!.checkout.id, data.detail!.checkout.abandonedCheckoutUrl!)}
                      >
                        {copiedId === data.detail.checkout.id ? "Copied recovery URL" : "Copy recovery URL"}
                      </button>
                      <small style={{ wordBreak: "break-all", color: "var(--bc-muted)" }}>
                        {data.detail.checkout.abandonedCheckoutUrl}
                      </small>
                    </div>
                  )}
                </div>

                {/* Consent Separation & Audit Actions */}
                <div className="bc-ac-subcard">
                  <h3>WhatsApp Consent Separation &amp; Evidence</h3>
                  <div className="wa-inline-stats">
                    <span>Marketing (Recovery): <strong>{labelFrom(MARKETING_STATE_LABELS, data.detail.consent.marketingState, data.detail.consent.marketingState)}</strong></span>
                    <span>Transactional (Orders): <strong>{labelFrom(TRANSACTIONAL_STATE_LABELS, data.detail.consent.transactionalStatus, data.detail.consent.transactionalStatus)}</strong></span>
                    <span>Recovery Eligible: <strong>{data.detail.consent.eligibleForWhatsAppRecovery ? "Yes" : "No"}</strong></span>
                  </div>
                  {data.detail.consent.ineligibleReason && (
                    <details className="bc-err-details">
                      <summary style={{ color: "var(--bc-warning)" }}>Ineligible / skip reason</summary>
                      <p>{data.detail.consent.ineligibleReason}</p>
                    </details>
                  )}
                  {data.detail.consent.transactionalEvidence && (
                    <small style={{ color: "var(--bc-muted)" }}>
                      Transactional evidence ({data.detail.consent.transactionalSource}): {data.detail.consent.transactionalEvidence}
                    </small>
                  )}

                  {data.detail.checkout.customerPhone ? (
                    <>
                      <div className="wa-tabs" style={{ marginTop: 4 }}>
                        <button type="button" aria-pressed={consentTab === "grant"} onClick={() => setConsentTab("grant")}>
                          Record Verified Consent
                        </button>
                        <button type="button" aria-pressed={consentTab === "revoke"} onClick={() => setConsentTab("revoke")}>
                          Revoke Consent
                        </button>
                      </div>

                      {consentTab === "grant" ? (
                        <actionFetcher.Form method="post" style={{ display: "grid", gap: 8 }}>
                          <input type="hidden" name="intent" value="record-consent" />
                          <input type="hidden" name="checkoutId" value={data.detail.checkout.id} />
                          <input type="hidden" name="customerId" value={data.detail.checkout.customerId ?? ""} />
                          <input type="hidden" name="phoneNumber" value={data.detail.checkout.customerPhone} />
                          <label className="wa-checkbox-row">
                            <input type="checkbox" name="recipientConfirmed" required />
                            Recipient explicitly confirmed opt-in for this phone ({data.detail.checkout.customerPhone})
                          </label>
                          <div className="bc-ac-filter-grid">
                            <label>
                              Consent scope
                              <select className="bc-input" name="scope" defaultValue="MARKETING_RECOVERY">
                                <option value="MARKETING_RECOVERY">Marketing &amp; Abandoned Recovery (requires Shopify confirm)</option>
                                <option value="ORDER_UPDATES">Transactional Order Updates only</option>
                              </select>
                            </label>
                            <label>
                              Verification source
                              <select className="bc-input" name="source" defaultValue="MERCHANT_VERIFIED_WHATSAPP">
                                <option value="MERCHANT_VERIFIED_WHATSAPP">Verified WhatsApp Reply</option>
                                <option value="CHECKOUT_OPT_IN_FORM">Checkout Opt-in Form</option>
                                <option value="CUSTOMER_SUPPORT_TICKET">Customer Support Ticket</option>
                              </select>
                            </label>
                            <label>
                              Verified timestamp
                              <input className="bc-input" type="datetime-local" name="occurredAt" defaultValue={nowLocalInput} required />
                            </label>
                            <label>
                              Operator note ({data.authenticatedActor})
                              <input className="bc-input" type="text" name="staffIdentity" placeholder="Optional staff note" />
                            </label>
                          </div>
                          <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                            Evidence reference (required)
                            <input className="bc-input" type="text" name="evidence" placeholder="e.g. WhatsApp msg ID, ticket #481, or checkout screenshot ref" required />
                          </label>
                          <button type="submit" className="bc-button bc-button-primary" disabled={actionFetcher.state !== "idle"}>
                            Record Verified Consent
                          </button>
                        </actionFetcher.Form>
                      ) : (
                        <actionFetcher.Form method="post" style={{ display: "grid", gap: 8 }}>
                          <input type="hidden" name="intent" value="revoke-consent" />
                          <input type="hidden" name="checkoutId" value={data.detail.checkout.id} />
                          <input type="hidden" name="customerId" value={data.detail.checkout.customerId ?? ""} />
                          <input type="hidden" name="phoneNumber" value={data.detail.checkout.customerPhone} />
                          <div className="bc-ac-filter-grid">
                            <label>
                              Revoke scope
                              <select className="bc-input" name="scope" defaultValue="ALL">
                                <option value="ALL">All WhatsApp Messaging (STOP / Full Opt-out)</option>
                                <option value="MARKETING_RECOVERY">Marketing &amp; Abandoned Recovery only</option>
                                <option value="ORDER_UPDATES">Transactional Order Updates only</option>
                              </select>
                            </label>
                            <label>
                              Revocation source
                              <select className="bc-input" name="source" defaultValue="MERCHANT_REVOCATION">
                                <option value="MERCHANT_REVOCATION">Staff Revocation</option>
                                <option value="CUSTOMER_SUPPORT_REQUEST">Customer Opt-out Request</option>
                              </select>
                            </label>
                            <label>
                              Timestamp
                              <input className="bc-input" type="datetime-local" name="occurredAt" defaultValue={nowLocalInput} required />
                            </label>
                            <label>
                              Operator note ({data.authenticatedActor})
                              <input className="bc-input" type="text" name="staffIdentity" placeholder="Optional staff note" />
                            </label>
                          </div>
                          <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                            Revocation reason / evidence
                            <input className="bc-input" type="text" name="evidence" placeholder="e.g. Customer asked to stop reminders" required />
                          </label>
                          <button type="submit" className="bc-button" style={{ borderColor: "var(--bc-danger)" }} disabled={actionFetcher.state !== "idle"}>
                            Revoke Consent &amp; Cancel Pending Reminders
                          </button>
                        </actionFetcher.Form>
                      )}
                    </>
                  ) : (
                    <small style={{ color: "var(--bc-muted)" }}>Consent actions unavailable: no verified customer phone number.</small>
                  )}

                  {data.detail.consentAudit.length > 0 && (
                    <div style={{ marginTop: 6 }}>
                      {data.detail.consentAudit.map((ev) => (
                        <div key={ev.id} className="bc-ac-timeline-item">
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                            <strong>{ev.action} · {ev.scope}</strong>
                            <small>{indiaTime(ev.occurredAt)}</small>
                          </div>
                          <small style={{ color: "var(--bc-muted)" }}>
                            Source: {ev.source} {ev.staffIdentity ? `· Staff: ${ev.staffIdentity}` : ""} · Sync: {ev.shopifySyncStatus || "LOCAL"}
                          </small>
                          <small>Evidence: {ev.evidence}</small>
                          {ev.shopifySyncError && <small style={{ color: "var(--bc-warning)" }}>{ev.shopifySyncError}</small>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 3-Step Automation Execution & Message Delivery */}
                <div className="bc-ac-subcard">
                  <h3>3-Step Recovery Message History</h3>
                  {data.detail.jobs.length ? (
                    data.detail.jobs.map((job) => (
                      <div key={job.id} className="bc-ac-timeline-item">
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <span>
                            <strong>Step #{job.stepIndex + 1}</strong> · {job.templateName} ({job.mode})
                          </span>
                          <span className={badgeClass(job.effectiveStatus)}>{labelFrom(STATUS_LABELS, job.effectiveStatus, job.effectiveStatus)}</span>
                        </div>
                        <small style={{ color: "var(--bc-muted)" }}>
                          Due: {indiaTime(job.dueAt)}
                          {job.sentAt ? ` · Sent: ${indiaTime(job.sentAt)}` : ""}
                          {job.deliveredAt ? ` · Delivered: ${indiaTime(job.deliveredAt)}` : ""}
                          {job.readAt ? ` · Read: ${indiaTime(job.readAt)}` : ""}
                          {job.failedAt ? ` · Failed: ${indiaTime(job.failedAt)}` : ""}
                        </small>
                        {(job.reason || job.providerError) && (
                          <details className="bc-err-details">
                            <summary style={{ color: job.effectiveStatus === "FAILED" ? "var(--bc-danger)" : "var(--bc-warning)" }}>
                              {job.effectiveStatus === "FAILED" ? "Delivery failure detail" : "Skip / cancel reason"}
                            </summary>
                            <p>{job.providerError || job.reason}</p>
                          </details>
                        )}
                      </div>
                    ))
                  ) : (
                    <small style={{ color: "var(--bc-muted)" }}>
                      No recovery messages scheduled yet (abandoned checkout workflows remain OFF until owner-only testing is approved).
                    </small>
                  )}
                </div>

                {/* Checkout Lifecycle Timeline */}
                <div className="bc-ac-subcard">
                  <h3>Checkout Timeline</h3>
                  {data.detail.timeline.length ? (
                    data.detail.timeline.map((ev) => (
                      <div key={ev.id} className="bc-ac-timeline-item">
                        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                          <strong>{ev.eventType}</strong>
                          <small>{indiaTime(ev.occurredAt)}</small>
                        </div>
                        <small style={{ color: "var(--bc-muted)" }}>
                          Source: {ev.source || "UNKNOWN"} {ev.stage ? `· Stage: ${ev.stage}` : ""}
                        </small>
                      </div>
                    ))
                  ) : (
                    <small style={{ color: "var(--bc-muted)" }}>
                      Legacy checkout mirror captured before timeline tracking; next webhook or Shopify reconciliation appends timeline events.
                    </small>
                  )}
                </div>

                {/* GDPR / Merchant Customer Data Deletion */}
                <div className="bc-ac-subcard">
                  <h3>Customer Data Deletion (GDPR)</h3>
                  <actionFetcher.Form method="post" style={{ display: "grid", gap: 8 }}>
                    <input type="hidden" name="intent" value="delete-customer-data" />
                    <input type="hidden" name="checkoutId" value={data.detail.checkout.id} />
                    <input type="hidden" name="customerId" value={data.detail.checkout.customerId ?? ""} />
                    <input type="hidden" name="phoneNumber" value={data.detail.checkout.customerPhone ?? ""} />
                    <input type="hidden" name="email" value={data.detail.checkout.customerEmail ?? ""} />
                    <label className="wa-checkbox-row">
                      <input type="checkbox" name="confirmDelete" required />
                      Permanently scrub customer PII, timeline, and consent logs for this checkout
                    </label>
                    <div className="bc-ac-filter-grid">
                      <label>
                        Operator note ({data.authenticatedActor})
                        <input className="bc-input" type="text" name="staffIdentity" placeholder="Optional staff note" />
                      </label>
                      <label>
                        Deletion reason
                        <input className="bc-input" type="text" name="reason" placeholder="Customer GDPR erasure request" />
                      </label>
                    </div>
                    <button type="submit" className="bc-button" style={{ borderColor: "var(--bc-danger)" }} disabled={actionFetcher.state !== "idle"}>
                      Erase Customer Checkout Data
                    </button>
                  </actionFetcher.Form>
                </div>
              </aside>
            )}
          </div>
      </section>
    </s-page>
  );
}
