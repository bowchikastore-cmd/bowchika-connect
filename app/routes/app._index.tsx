import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, Link, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";

const formatDateInput = (date: Date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

const parseLocalDate = (raw: string, endOfDay = false) => {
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
  const now = new Date();
  const defaultFrom = new Date(now.getTime() - 29 * 86_400_000);
  const fromRaw = url.searchParams.get("from") || formatDateInput(defaultFrom);
  const toRaw = url.searchParams.get("to") || formatDateInput(now);
  const from = parseLocalDate(fromRaw) ?? defaultFrom;
  const to = parseLocalDate(toRaw, true) ?? now;
  const range = { gte: from, lte: to };
  const shop = session.shop;

  const [
    customerCount,
    optedInCustomerCount,
    orderCount,
    campaignCount,
    scheduledCampaignCount,
    activeCampaignCount,
    outboundMessageCount,
    sentMessageCount,
    deliveredMessageCount,
    readMessageCount,
    failedMessageCount,
    conversationCount,
    unreadConversationCount,
    unreadTotal,
    approvedTemplateCount,
    webhookVerification,
    syncJob,
    recentCampaigns,
    recentMessages,
  ] = await Promise.all([
    prisma.shopifyCustomerMirror.count({ where: { shop } }),
    prisma.shopifyCustomerMirror.count({ where: { shop, whatsappOptIn: true } }),
    prisma.shopifyOrderMirror.count({ where: { shop } }),
    prisma.whatsAppCampaign.count({ where: { shop, createdAt: range } }),
    prisma.whatsAppCampaign.count({ where: { shop, createdAt: range, status: "SCHEDULED" } }),
    prisma.whatsAppCampaign.count({ where: { shop, createdAt: range, status: { in: ["QUEUED", "SENDING", "PAUSED"] } } }),
    prisma.whatsAppMessage.count({ where: { shop, direction: "OUTBOUND", createdAt: range } }),
    prisma.whatsAppMessage.count({ where: { shop, direction: "OUTBOUND", createdAt: range, status: { in: ["SENT", "DELIVERED", "READ"] } } }),
    prisma.whatsAppMessage.count({ where: { shop, direction: "OUTBOUND", createdAt: range, status: { in: ["DELIVERED", "READ"] } } }),
    prisma.whatsAppMessage.count({ where: { shop, direction: "OUTBOUND", createdAt: range, status: "READ" } }),
    prisma.whatsAppMessage.count({ where: { shop, direction: "OUTBOUND", createdAt: range, status: "FAILED" } }),
    prisma.whatsAppConversation.count({ where: { shop, isDemo: false } }),
    prisma.whatsAppConversation.count({ where: { shop, isDemo: false, unreadCount: { gt: 0 } } }),
    prisma.whatsAppConversation.aggregate({ where: { shop, isDemo: false }, _sum: { unreadCount: true } }),
    prisma.approvedWhatsAppTemplate.count({ where: { shop } }),
    prisma.whatsAppWebhookVerification.findUnique({
      where: { shop },
      select: { verifiedAt: true, phoneNumberId: true },
    }),
    prisma.shopifySyncJob.findUnique({ where: { id: shop } }),
    prisma.whatsAppCampaign.findMany({
      where: { shop },
      orderBy: { updatedAt: "desc" },
      take: 6,
      include: { recipients: { select: { status: true } } },
    }),
    prisma.whatsAppMessage.findMany({
      where: { shop, direction: "OUTBOUND", createdAt: range, conversation: { isDemo: false } },
      orderBy: { createdAt: "desc" },
      take: 8,
      select: {
        id: true,
        text: true,
        type: true,
        status: true,
        whatsappMessageId: true,
        createdAt: true,
        conversation: { select: { phoneNumber: true, customerName: true } },
      },
    }),
  ]);

  const configuredPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() ?? "";
  const webhookVerified = Boolean(
    webhookVerification &&
    configuredPhoneNumberId &&
    webhookVerification.phoneNumberId === configuredPhoneNumberId
  );

  return {
    shop,
    from: formatDateInput(from),
    to: formatDateInput(to),
    customerCount,
    optedInCustomerCount,
    orderCount,
    campaignCount,
    scheduledCampaignCount,
    activeCampaignCount,
    outboundMessageCount,
    sentMessageCount,
    deliveredMessageCount,
    readMessageCount,
    failedMessageCount,
    conversationCount,
    unreadConversationCount,
    unreadTotal: unreadTotal._sum.unreadCount ?? 0,
    approvedTemplateCount,
    webhookVerified,
    webhookVerifiedAt: webhookVerified ? webhookVerification?.verifiedAt.toISOString() ?? null : null,
    campaignSendingEnabled: process.env.WHATSAPP_CAMPAIGN_SENDING_ENABLED === "true",
    inboxSendingEnabled: process.env.WHATSAPP_INBOX_SENDING_ENABLED === "true",
    syncJob: syncJob ? {
      status: syncJob.status,
      customersProcessed: syncJob.customersProcessed,
      ordersProcessed: syncJob.ordersProcessed,
      completedAt: syncJob.completedAt?.toISOString() ?? null,
      lastError: syncJob.lastError,
    } : null,
    recentCampaigns: recentCampaigns.map((campaign) => ({
      id: campaign.id,
      name: campaign.name,
      status: campaign.status,
      audienceCount: campaign.audienceCount,
      scheduledAt: campaign.scheduledAt?.toISOString() ?? null,
      counts: campaign.recipients.reduce((result, recipient) => {
        result[recipient.status] = (result[recipient.status] ?? 0) + 1;
        return result;
      }, {} as Record<string, number>),
    })),
    recentMessages: recentMessages.map((message) => ({
      id: message.id,
      text: message.text,
      type: message.type,
      status: message.status,
      whatsappMessageId: message.whatsappMessageId,
      createdAt: message.createdAt.toISOString(),
      phoneNumber: message.conversation.phoneNumber,
      customerName: message.conversation.customerName,
    })),
  };
};

export default function Dashboard() {
  const data = useLoaderData<typeof loader>();
  const cardStyle = {
    border: "1px solid var(--bc-border)",
    borderRadius: 10,
    padding: 16,
    background: "var(--bc-surface)",
    minWidth: 0,
  } as const;
  const muted = { color: "var(--bc-muted)", fontSize: 12 } as const;
  const metrics = [
    { label: "Shopify customers", value: data.customerCount.toLocaleString("en-IN"), note: "Synced customer records" },
    { label: "Shopify orders", value: data.orderCount.toLocaleString("en-IN"), note: "Synced order records" },
    { label: "WhatsApp opt-ins", value: data.optedInCustomerCount.toLocaleString("en-IN"), note: "Current subscribed customers" },
    { label: "Campaigns", value: data.campaignCount.toLocaleString("en-IN"), note: "Created in selected period" },
    { label: "Messages sent", value: data.sentMessageCount.toLocaleString("en-IN"), note: "Accepted by Meta in selected period" },
    { label: "Delivered", value: data.deliveredMessageCount.toLocaleString("en-IN"), note: "Delivered or read" },
    { label: "Read", value: data.readMessageCount.toLocaleString("en-IN"), note: "Confirmed read status" },
    { label: "Failed", value: data.failedMessageCount.toLocaleString("en-IN"), note: "Failed outbound messages" },
    { label: "Unread conversations", value: data.unreadConversationCount.toLocaleString("en-IN"), note: data.unreadTotal.toLocaleString("en-IN") + " unread messages" },
  ];

  return (
    <s-page heading="Bowchika Connect Dashboard">
      <section style={{ display: "grid", gap: 18, maxWidth: 1400, margin: "0 auto" }}>
        <header>
          <h1 style={{ margin: "0 0 6px" }}>Dashboard</h1>
          <p style={muted}>Live Shopify, WhatsApp and campaign activity from Bowchika Connect.</p>
        </header>
        <Form method="get" style={{ display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap", padding: 14, border: "1px solid var(--bc-border)", borderRadius: 10, background: "var(--bc-surface)" }}>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>From<input type="date" name="from" defaultValue={data.from} /></label>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>To<input type="date" name="to" defaultValue={data.to} /></label>
          <button className="bc-button bc-button-primary" type="submit">Apply date range</button>
          <span style={muted}>Message and campaign metrics use this period; customer and order totals are all-time.</span>
        </Form>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(180px,1fr))", gap: 12 }}>
          {metrics.map((metric) => (
            <article key={metric.label} style={cardStyle}>
              <div style={muted}>{metric.label}</div>
              <strong style={{ display: "block", marginTop: 7, fontSize: 25, color: "var(--bc-heading)" }}>{metric.value}</strong>
              <div style={{ ...muted, marginTop: 5 }}>{metric.note}</div>
            </article>
          ))}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(260px,1fr))", gap: 12 }}>
          <article style={cardStyle}>
            <h2 style={{ marginTop: 0, fontSize: 16 }}>Integration health</h2>
            <p style={muted}>Shopify store: <strong>{data.shop}</strong></p>
            <p style={muted}>Approved WhatsApp templates: <strong>{data.approvedTemplateCount}</strong></p>
            <p style={muted}>Conversations: <strong>{data.conversationCount}</strong></p>
            <p style={muted}>Meta webhook: <strong>{data.webhookVerified ? "Verified" : "Not verified / phone mismatch"}</strong></p>
            <p style={muted}>Campaign sending: <strong>{data.campaignSendingEnabled ? "Enabled" : "Disabled"}</strong></p>
            <p style={muted}>Inbox sending: <strong>{data.inboxSendingEnabled ? "Enabled" : "Disabled"}</strong></p>
            {data.webhookVerifiedAt && <p style={muted}>Verified at: {new Date(data.webhookVerifiedAt).toLocaleString("en-IN")}</p>}
          </article>
          <article style={cardStyle}>
            <h2 style={{ marginTop: 0, fontSize: 16 }}>Shopify data sync</h2>
            {data.syncJob ? (
              <>
                <p style={muted}>Status: <strong>{data.syncJob.status}</strong></p>
                <p style={muted}>Customers processed: <strong>{data.syncJob.customersProcessed.toLocaleString("en-IN")}</strong></p>
                <p style={muted}>Orders processed: <strong>{data.syncJob.ordersProcessed.toLocaleString("en-IN")}</strong></p>
                <p style={muted}>Last completed: <strong>{data.syncJob.completedAt ? new Date(data.syncJob.completedAt).toLocaleString("en-IN") : "Not completed"}</strong></p>
                {data.syncJob.lastError && <p role="alert" style={{ color: "var(--bc-danger)", fontSize: 12 }}>{data.syncJob.lastError}</p>}
              </>
            ) : <p style={muted}>No Shopify sync job has been recorded yet.</p>}
          </article>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(320px,1fr))", gap: 12 }}>
          <article style={cardStyle}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center" }}>
              <h2 style={{ margin: 0, fontSize: 16 }}>Recent campaigns</h2>
              <Link to="/app/campaigns">Open campaigns</Link>
            </div>
            {data.recentCampaigns.length === 0 ? <p style={muted}>No campaigns have been created yet.</p> : data.recentCampaigns.map((campaign) => (
              <div key={campaign.id} style={{ borderTop: "1px solid var(--bc-border)", padding: "11px 0" }}>
                <strong>{campaign.name}</strong>
                <div style={muted}>{campaign.status} · {campaign.audienceCount} recipients · {campaign.scheduledAt ? new Date(campaign.scheduledAt).toLocaleString("en-IN") : "Immediate"}</div>
                <div style={muted}>{Object.entries(campaign.counts).map(([status, count]) => status + ": " + count).join(" · ") || "No recipient records"}</div>
              </div>
            ))}
          </article>
          <article style={cardStyle}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center" }}>
              <h2 style={{ margin: 0, fontSize: 16 }}>Recent outbound messages</h2>
              <Link to="/app/logs">Open message logs</Link>
            </div>
            {data.recentMessages.length === 0 ? <p style={muted}>No outbound WhatsApp messages are recorded for this period.</p> : data.recentMessages.map((message) => (
              <div key={message.id} style={{ borderTop: "1px solid var(--bc-border)", padding: "11px 0" }}>
                <strong>{message.customerName || message.phoneNumber}</strong>
                <div style={muted}>{message.phoneNumber} · {message.type} · {message.status} · {new Date(message.createdAt).toLocaleString("en-IN")}</div>
                <div style={{ fontSize: 13, overflowWrap: "anywhere" }}>{message.text.slice(0, 180)}{message.text.length > 180 ? "…" : ""}</div>
                {message.whatsappMessageId && <div style={muted}>Provider message ID: {message.whatsappMessageId}</div>}
              </div>
            ))}
          </article>
        </div>
        <nav style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
          <Link to="/app/campaigns">Manage campaigns</Link>
          <Link to="/app/inbox">Open inbox</Link>
          <Link to="/app/logs">View all message logs</Link>
          <Link to="/app/settings">Integration settings</Link>
        </nav>
      </section>
    </s-page>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
