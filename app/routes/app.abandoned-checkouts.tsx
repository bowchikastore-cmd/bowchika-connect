import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import type { CSSProperties } from "react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { loadFastrrRecoveryContract } from "../fastrr-recovery-contract.server";
import {
  excludeFastrrCart, parseRecoveryPreviewTiming, recoveryPreviewDefaults, reviewOneFastrrCart,
} from "../fastrr-recovery-preview.server";

const pageSize = 25;
const checkoutKey = /^[a-f0-9]{64}$/;

export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const params = new URL(request.url).searchParams;
  const rawDate = params.get("before");
  const id = params.get("id");
  const before = rawDate ? new Date(rawDate) : null;
  const hasCursor = !!(before && Number.isFinite(before.getTime()) && id && checkoutKey.test(id));
  const cursor = hasCursor && before && id ? {
    OR: [{ abandonedAt: { lt: before } }, { abandonedAt: before, id: { lt: id } }],
  } : {};
  const source = "ABANDON_CART";
  const [receiptStats, latestReceipts, carts, capturedCount, excludedCount, settings] = await Promise.all([
    prisma.fastrrWebhookReceipt.aggregate({ where: { shop, source }, _count: { _all: true }, _sum: { deliveries: true } }),
    prisma.fastrrWebhookReceipt.findMany({
      where: { shop, source }, orderBy: [{ lastReceivedAt: "desc" }, { id: "desc" }], take: 5,
      select: { id: true, firstReceivedAt: true, lastReceivedAt: true, deliveries: true, payloadBytes: true, normalizationStatus: true, recoveryLinkStatus: true },
    }),
    prisma.fastrrAbandonedCheckout.findMany({
      where: { shop, ...cursor }, orderBy: [{ abandonedAt: "desc" }, { id: "desc" }], take: pageSize + 1,
      select: {
        id: true, phoneNumber: true, recoveryUrl: true, itemTitle: true, cartAmountMinor: true, currencyCode: true,
        abandonedAt: true, excludedAt: true,
        steps: { where: { shop }, orderBy: { step: "asc" }, select: { step: true, dueAt: true, decision: true, reason: true } },
      },
    }),
    prisma.fastrrAbandonedCheckout.count({ where: { shop } }),
    prisma.fastrrAbandonedCheckout.count({ where: { shop, excludedAt: { not: null } } }),
    prisma.fastrrRecoveryPreviewSettings.findUnique({ where: { shop }, select: { firstMinutes: true, secondMinutes: true, thirdMinutes: true } }),
  ]);
  const rows = carts.slice(0, pageSize).map(({ phoneNumber, recoveryUrl, ...cart }) => ({
    ...cart,
    contact: phoneNumber ? `•••• ${phoneNumber.slice(-4)}` : null,
    hasRecoveryLink: Boolean(recoveryUrl),
  }));
  const last = rows.at(-1);
  const next = carts.length > pageSize && last
    ? `/app/abandoned-checkouts?${new URLSearchParams({ before: last.abandonedAt.toISOString(), id: last.id })}` : null;
  return {
    rows, next, hasCursor, latestReceipts, capturedCount, excludedCount,
    webhookCount: receiptStats._count._all,
    deliveries: receiptStats._sum.deliveries ?? 0,
    timing: settings ?? recoveryPreviewDefaults,
    mapping: process.env.FASTRR_WEBHOOK_SHOP?.trim() === shop ? loadFastrrRecoveryContract().status : "disabled",
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "timing") {
    const timing = parseRecoveryPreviewTiming(form);
    if (!timing) return Response.json({ error: "Enter three increasing delays from 1 minute to 7 days." }, { status: 400 });
    await prisma.fastrrRecoveryPreviewSettings.upsert({
      where: { shop: session.shop }, create: { shop: session.shop, ...timing }, update: timing,
    });
    return { message: "Preview delays saved for new abandoned carts." };
  }
  const id = form.get("id");
  if (typeof id !== "string" || !checkoutKey.test(id)) return Response.json({ error: "Invalid checkout." }, { status: 400 });
  if (intent === "exclude") {
    if (!(await excludeFastrrCart(session.shop, id))) {
      return Response.json({ error: "This checkout is unavailable or already excluded." }, { status: 404 });
    }
    return { message: "Checkout excluded from recovery review." };
  }
  if (intent === "review") {
    const result = await reviewOneFastrrCart(session.shop, id);
    if (result === "not-found") return Response.json({ error: "Checkout unavailable." }, { status: 404 });
    if (result === "not-due") return { message: "The first preview step has yet to become due." };
    return { message: "Due steps checked against the Shopify mirror and WhatsApp suppressions." };
  }
  return Response.json({ error: "Invalid recovery action." }, { status: 400 });
}

const labels: Record<string, string> = {
  EXCLUDED: "Excluded",
  PHONE_UNAVAILABLE: "Phone unavailable",
  SUPPRESSED: "WhatsApp opt-out",
  LATER_ORDER: "Later Shopify order found",
  CONSENT_UNVERIFIED: "WhatsApp consent unverified",
  RECOVERY_LINK_UNAVAILABLE: "Recovery link unavailable",
  CHECKED_MIRROR: "Eligible for review",
};
const receiptLabels: Record<string, string> = {
  CAPTURED_CHECKOUT: "Mapped to a checkout",
  CHECKOUT_ID_OR_TIME_UNAVAILABLE: "Checkout ID or event time unavailable",
  INVALID_CONTRACT: "Mapping needs correction",
};
const recoveryLinkLabels: Record<string, string> = {
  MISSING: "Recovery link missing",
  INVALID_FORMAT: "Recovery link format rejected",
  ORIGIN_MISMATCH: "Recovery link origin differs",
  PATH_MISMATCH: "Recovery link path differs",
  UNEXPECTED_PARAMETERS: "Recovery link has unexpected parameters",
  INVALID_RESUME_ID: "Recovery code missing or invalid",
};
const timestamps = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const muted = { color: "var(--bc-muted)", fontSize: 13 } as const;
const cell = { textAlign: "left", verticalAlign: "top", padding: "12px 10px", borderBottom: "1px solid var(--bc-border)" } as const;
const panel: CSSProperties = { background: "var(--bc-surface)", border: "1px solid var(--bc-border)", borderRadius: 12, padding: 16 };
const metrics: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 };
const delayFields = [["firstMinutes", "First reminder"], ["secondMinutes", "Purchase assistance"], ["thirdMinutes", "Final review"]] as const;

export default function AbandonedCheckoutsPage() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<{ message?: string; error?: string }>();
  const busy = fetcher.state !== "idle";
  const mappingMessage = data.mapping === "ready" ? "FASTRR field mapping active" : data.mapping === "invalid" ? "FASTRR field mapping needs correction" : "Awaiting verified FASTRR field mapping";
  return (
    <s-page heading="Abandoned Checkouts">
      <section style={{ display: "grid", gap: 16, maxWidth: 1320, margin: "0 auto" }}>
        <header>
          <h1 style={{ margin: "0 0 6px" }}>Abandoned Checkouts</h1>
          <p style={muted}>Recovery preview · Sending disabled · {mappingMessage}</p>
        </header>
        <div style={metrics}>
          {[
            ["Webhook receipts", data.webhookCount], ["Webhook deliveries", data.deliveries],
            ["Captured checkouts", data.capturedCount], ["Excluded checkouts", data.excludedCount],
          ].map(([label, count]) => <div key={label} style={panel}><div style={muted}>{label}</div><strong style={{ fontSize: 24 }}>{count}</strong></div>)}
        </div>
        <div style={panel}>
          <h2 style={{ fontSize: 16, margin: 0 }}>Reminder timing</h2>
          <p style={muted}>Delays are in minutes from abandonment and apply to newly captured checkouts.</p>
          <fetcher.Form method="post" style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "end" }}>
            <input type="hidden" name="intent" value="timing" />
            {delayFields.map(([key, label]) => (
              <label key={key} style={{ display: "grid", gap: 5, fontSize: 13 }}>
                {label}
                <input style={{ width: "8rem", padding: 8, border: "1px solid var(--bc-border)", borderRadius: 8 }} name={key} type="number" min="1" max="10080" required defaultValue={data.timing[key]} />
              </label>
            ))}
            <button className="bc-button" type="submit" disabled={busy}>Save timing</button>
          </fetcher.Form>
        </div>
        {fetcher.data?.message && <p role="status" style={{ margin: 0 }}>{fetcher.data.message}</p>}
        {fetcher.data?.error && <p role="alert" style={{ margin: 0 }}>{fetcher.data.error}</p>}
        <section style={panel} aria-labelledby="recovery-review-heading">
          <h2 id="recovery-review-heading" style={{ fontSize: 16, margin: 0 }}>Recovery review</h2>
          <p style={muted}>Preview checks use mirrored order and consent data. Live delivery requires a fresh purchase and consent check.</p>
          {data.rows.length ? <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>{["Checkout", "Customer", "Cart", "Abandoned (IST)", "Recovery steps (IST)", "Actions"].map(label => <th key={label} scope="col" style={cell}>{label}</th>)}</tr></thead>
              <tbody>{data.rows.map(cart => (
                <tr key={cart.id}>
                  <td style={cell}><strong>{cart.itemTitle ?? "Checkout"}</strong><div style={muted}>{cart.id.slice(0, 10)}</div></td>
                  <td style={cell}>{cart.contact ?? "Unavailable"}{cart.excludedAt && <div style={muted}>Excluded</div>}</td>
                  <td style={cell}>{cart.currencyCode === "INR" && cart.cartAmountMinor !== null ? money.format(cart.cartAmountMinor / 100) : "Unavailable"}
                    <div style={muted}>{cart.hasRecoveryLink ? "Recovery link validated" : "Recovery link unavailable"}</div>
                  </td>
                  <td style={cell}>{timestamps.format(new Date(cart.abandonedAt))}</td>
                  <td style={cell}>{cart.steps.map(step => (
                    <div key={step.step} style={{ margin: "0 0 5px" }}>{timestamps.format(new Date(step.dueAt))} · {step.reason ? labels[step.reason] ?? step.decision : "Pending"}</div>
                  ))}</td>
                  <td style={cell}>
                    <fetcher.Form method="post" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <input type="hidden" name="id" value={cart.id} />
                      <button name="intent" value="review" type="submit" className="bc-button" disabled={busy || !!cart.excludedAt}>Check due steps</button>
                      <button name="intent" value="exclude" type="submit" className="bc-button" disabled={busy || !!cart.excludedAt}>Exclude</button>
                    </fetcher.Form>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div> : <p>No mapped checkouts on this page. Webhook receipts are listed below.</p>}
          {(data.hasCursor || data.next) && <nav aria-label="Checkout pages" style={{ display: "flex", gap: 12, marginTop: 12 }}>
            {data.hasCursor && <Link to="/app/abandoned-checkouts">Latest</Link>}
            {data.next && <Link to={data.next}>Older</Link>}
          </nav>}
        </section>
        <section style={panel} aria-labelledby="recent-abandon-receipts">
          <h2 id="recent-abandon-receipts" style={{ fontSize: 16, margin: 0 }}>Recent webhook receipts</h2>
          {data.latestReceipts.length ? <ul style={{ marginBottom: 0 }}>{data.latestReceipts.map(receipt => (
            <li key={receipt.id}>
              {timestamps.format(new Date(receipt.firstReceivedAt))} IST · {receipt.payloadBytes.toLocaleString("en-IN")} bytes · {receipt.deliveries} {receipt.deliveries === 1 ? "delivery" : "deliveries"} · {receiptLabels[receipt.normalizationStatus ?? ""] ?? "Receipt only"}
              {receipt.recoveryLinkStatus && recoveryLinkLabels[receipt.recoveryLinkStatus] && ` · ${recoveryLinkLabels[receipt.recoveryLinkStatus]}`}
            </li>
          ))}</ul> : <p>Waiting for the first Abandon Cart webhook.</p>}
        </section>
      </section>
    </s-page>
  );
}

export const headers: HeadersFunction = args => boundary.headers(args);
