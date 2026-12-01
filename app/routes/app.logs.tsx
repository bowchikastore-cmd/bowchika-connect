import { Form, useLoaderData, useNavigation, useRevalidator } from "react-router";
import { useEffect } from "react";
import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

const parseLocalDay = (raw: string, endOfDay = false) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const date = new Date(Date.UTC(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    endOfDay ? 23 : 0,
    endOfDay ? 59 : 0,
    endOfDay ? 59 : 0,
    endOfDay ? 999 : 0,
  ) - 330 * 60_000);
  return Number.isFinite(date.getTime()) ? date : null;
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const search = (url.searchParams.get("q") ?? "").trim().slice(0, 120).toLowerCase();
  const statusFilter = (url.searchParams.get("status") ?? "").toUpperCase();
  const fromRaw = url.searchParams.get("from") ?? "";
  const toRaw = url.searchParams.get("to") ?? "";
  const from = parseLocalDay(fromRaw);
  const to = parseLocalDay(toRaw, true);

  const [messages, campaignRecipients] = await Promise.all([
    prisma.whatsAppMessage.findMany({
      where: { shop: session.shop, direction: "OUTBOUND", conversation: { isDemo: false } },
      orderBy: { createdAt: "desc" },
      take: 250,
      select: {
        id: true,
        type: true,
        text: true,
        status: true,
        whatsappMessageId: true,
        providerError: true,
        createdAt: true,
        updatedAt: true,
        conversation: { select: { phoneNumber: true, customerName: true } },
      },
    }),
    prisma.whatsAppCampaignRecipient.findMany({
      where: { shop: session.shop },
      orderBy: { queuedAt: "desc" },
      take: 250,
      select: {
        id: true,
        phoneNumber: true,
        customerName: true,
        status: true,
        whatsappMessageId: true,
        error: true,
        queuedAt: true,
        sentAt: true,
        deliveredAt: true,
        readAt: true,
        failedAt: true,
        campaign: { select: { name: true, templateName: true } },
      },
    }),
  ]);

  const recipientsByMessageId = new Map<string, (typeof campaignRecipients)[number]>();
  for (const recipient of campaignRecipients) {
    if (recipient.whatsappMessageId) recipientsByMessageId.set(recipient.whatsappMessageId, recipient);
  }
  const providerIds = [...new Set([
    ...messages.map((message) => message.whatsappMessageId),
    ...campaignRecipients.map((recipient) => recipient.whatsappMessageId),
  ].filter((value): value is string => Boolean(value)))];
  const events = providerIds.length
    ? await prisma.whatsAppMessageStatusEvent.findMany({
        where: { shop: session.shop, whatsappMessageId: { in: providerIds } },
        orderBy: [{ eventAt: "desc" }, { receivedAt: "desc" }],
        select: { whatsappMessageId: true, status: true, eventAt: true, providerError: true },
      })
    : [];
  const latestStatusById = new Map<string, (typeof events)[number]>();
  const eventTimesById = new Map<string, { deliveredAt: Date | null; readAt: Date | null; failedAt: Date | null }>();
  for (const event of events) {
    if (!latestStatusById.has(event.whatsappMessageId)) latestStatusById.set(event.whatsappMessageId, event);
    const times = eventTimesById.get(event.whatsappMessageId) ?? { deliveredAt: null, readAt: null, failedAt: null };
    if (event.status === "DELIVERED" && !times.deliveredAt) times.deliveredAt = event.eventAt;
    if (event.status === "READ" && !times.readAt) times.readAt = event.eventAt;
    if (event.status === "FAILED" && !times.failedAt) times.failedAt = event.eventAt;
    eventTimesById.set(event.whatsappMessageId, times);
  }

  const usedRecipientIds = new Set<string>();
  const rows = messages.map((message) => {
    const providerId = message.whatsappMessageId ?? "";
    const recipient = providerId ? recipientsByMessageId.get(providerId) : undefined;
    if (recipient) usedRecipientIds.add(recipient.id);
    const latestEvent = providerId ? latestStatusById.get(providerId) : undefined;
    const eventTimes = providerId ? eventTimesById.get(providerId) : undefined;
    return {
      id: message.id,
      providerMessageId: providerId,
      recipientPhone: message.conversation.phoneNumber,
      customerName: message.conversation.customerName,
      campaignName: recipient?.campaign.name ?? null,
      templateName: recipient?.campaign.templateName ?? null,
      type: message.type,
      text: message.text,
      status: latestEvent?.status ?? recipient?.status ?? message.status,
      error: recipient?.error ?? message.providerError ?? latestEvent?.providerError ?? (message.status === "FAILED" ? "Historical failure: provider reason was not recorded." : null),
      createdAt: message.createdAt,
      sentAt: recipient?.sentAt ?? null,
      deliveredAt: recipient?.deliveredAt ?? eventTimes?.deliveredAt ?? null,
      readAt: recipient?.readAt ?? eventTimes?.readAt ?? null,
      failedAt: recipient?.failedAt ?? eventTimes?.failedAt ?? null,
    };
  });

  for (const recipient of campaignRecipients) {
    if (usedRecipientIds.has(recipient.id)) continue;
    const eventTimes = recipient.whatsappMessageId
      ? eventTimesById.get(recipient.whatsappMessageId)
      : undefined;
    rows.push({
      id: recipient.id,
      providerMessageId: recipient.whatsappMessageId ?? "",
      recipientPhone: recipient.phoneNumber,
      customerName: recipient.customerName,
      campaignName: recipient.campaign.name,
      templateName: recipient.campaign.templateName,
      type: "TEMPLATE",
      text: "",
      status: recipient.whatsappMessageId
        ? latestStatusById.get(recipient.whatsappMessageId)?.status ?? recipient.status
        : recipient.status,
      error: recipient.error ?? (recipient.whatsappMessageId ? latestStatusById.get(recipient.whatsappMessageId)?.providerError : null) ?? (recipient.status === "FAILED" ? "Historical failure: provider reason was not recorded." : null),
      createdAt: recipient.queuedAt,
      sentAt: recipient.sentAt,
      deliveredAt: recipient.deliveredAt ?? eventTimes?.deliveredAt ?? null,
      readAt: recipient.readAt ?? eventTimes?.readAt ?? null,
      failedAt: recipient.failedAt ?? eventTimes?.failedAt ?? null,
    });
  }

  const filtered = rows
    .filter((row) => !statusFilter || row.status.toUpperCase() === statusFilter)
    .filter((row) => !from || row.createdAt >= from)
    .filter((row) => !to || row.createdAt <= to)
    .filter((row) => !search || [
      row.recipientPhone,
      row.customerName ?? "",
      row.providerMessageId,
      row.campaignName ?? "",
      row.templateName ?? "",
      row.text,
      row.error ?? "",
    ].some((part) => part.toLowerCase().includes(search)))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, 250);

  return {
    filters: { q: search, status: statusFilter, from: fromRaw, to: toRaw },
    rows: filtered.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
      sentAt: row.sentAt?.toISOString() ?? null,
      deliveredAt: row.deliveredAt?.toISOString() ?? null,
      readAt: row.readAt?.toISOString() ?? null,
      failedAt: row.failedAt?.toISOString() ?? null,
    })),
    totalRows: filtered.length,
  };
};

const localDateTime = (value: string | null) =>
  value ? new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "—";

export default function MessageLogsPage() {
  const data = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const revalidator = useRevalidator();

  useEffect(() => {
    if (revalidator.state !== "idle") return;
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible" && revalidator.state === "idle") {
        void revalidator.revalidate();
      }
    };
    const interval = window.setInterval(refreshWhenVisible, 20_000);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [revalidator]);

  const cell = { padding: 10, borderTop: "1px solid var(--bc-border)", verticalAlign: "top" } as const;
  const muted = { color: "var(--bc-muted)", fontSize: 12 } as const;
  return (
    <s-page heading="WhatsApp Message Logs">
      <section style={{ display: "grid", gap: 16, maxWidth: 1400, margin: "0 auto" }}>
        <header>
          <h1 style={{ margin: "0 0 6px" }}>WhatsApp Message Logs</h1>
          <p style={muted}>Provider message IDs and delivery/read updates received through the connected Meta WhatsApp Cloud API.</p>
        </header>
        <Form method="get" style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "end", padding: 14, border: "1px solid var(--bc-border)", borderRadius: 10, background: "var(--bc-surface)" }}>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>Search recipient, campaign or provider ID
            <input type="search" name="q" defaultValue={data.filters.q} placeholder="Phone, campaign, text or message ID" />
          </label>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>Status
            <select name="status" defaultValue={data.filters.status}>
              <option value="">All statuses</option>
              {["PENDING","SENT","DELIVERED","READ","FAILED","SKIPPED","CANCELLED","NEEDS_REVIEW"].map(status => <option key={status} value={status}>{status}</option>)}
            </select>
          </label>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>From<input type="date" name="from" defaultValue={data.filters.from} /></label>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>To<input type="date" name="to" defaultValue={data.filters.to} /></label>
          <button className="bc-button bc-button-primary" type="submit" disabled={navigation.state !== "idle"}>{navigation.state === "idle" ? "Apply filters" : "Applying…"}</button>
          <a href="/app/logs" className="bc-button" style={{ textDecoration: "none" }}>Clear</a>
        </Form>
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <strong>{data.totalRows.toLocaleString("en-IN")} matching records</strong>
          <span style={muted}>Showing the latest matching provider sends and campaign recipient attempts (up to 250 rows). Delivery statuses refresh automatically every 20 seconds while this page is open.</span>
        </div>
        <div style={{ overflowX: "auto", border: "1px solid var(--bc-border)", borderRadius: 10, background: "var(--bc-surface)" }}>
          <table style={{ width: "100%", minWidth: 1280, borderCollapse: "collapse" }}>
            <thead><tr>{["Time / recipient","Message / campaign","Provider message ID","Status","Sent","Delivered","Read","Failure"].map(label => <th key={label} style={{ padding: 10, textAlign: "left", background: "var(--bc-surface-muted)" }}>{label}</th>)}</tr></thead>
            <tbody>
              {data.rows.map(row => (
                <tr key={row.id}>
                  <td style={cell}><strong>{row.customerName || row.recipientPhone}</strong><div style={muted}>{row.recipientPhone}</div><div style={muted}>{localDateTime(row.createdAt)}</div></td>
                  <td style={{ ...cell, maxWidth: 340 }}><strong>{row.campaignName || "Inbox message"}</strong><div style={muted}>{row.templateName || row.type}</div><div style={{ fontSize: 12, overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{row.text || "Campaign send attempt; message body is available in the conversation history."}</div></td>
                  <td style={{ ...cell, maxWidth: 220, overflowWrap: "anywhere" }}>{row.providerMessageId || "No provider ID returned"}</td>
                  <td style={cell}><strong>{row.status}</strong></td>
                  <td style={cell}>{localDateTime(row.sentAt)}</td>
                  <td style={cell}>{localDateTime(row.deliveredAt)}</td>
                  <td style={cell}>{localDateTime(row.readAt)}</td>
                  <td style={{ ...cell, maxWidth: 260, color: row.error ? "var(--bc-danger)" : "var(--bc-muted)" }}>{row.error || (row.failedAt ? localDateTime(row.failedAt) : "—")}</td>
                </tr>
              ))}
              {data.rows.length === 0 && <tr><td colSpan={8} style={{ padding: 24, color: "var(--bc-muted)", textAlign: "center" }}>No message records match these filters. Real sends and provider status callbacks will appear here.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </s-page>
  );
}
