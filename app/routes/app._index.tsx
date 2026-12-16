import { spendText } from "../meta-cost";
import {refreshOwnerFeed} from "../owner-feed.server";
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
  await refreshOwnerFeed(shop).catch(()=>console.warn("connect.owner.sync.delayed"));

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

  const today=formatDateInput(now);
  const startMonth=today.slice(0,7)+"-01";
  const costs=await prisma.$queryRaw<Array<{period:string;units:bigint;priced:bigint;total:bigint}>>`
    WITH deliveries AS (
      SELECT COALESCE(p."deliveredAt", e."eventAt", m."createdAt") AS at_time, p.units
      FROM "WhatsAppMessage" m
      JOIN "WhatsAppConversation" c ON c.id=m."conversationId" AND c.shop=m.shop
      LEFT JOIN "WhatsAppDeliveryPrice" p ON p.shop=m.shop AND p."whatsappMessageId"=m."whatsappMessageId"
      LEFT JOIN "WhatsAppMessageStatusEvent" e ON e.shop=m.shop AND e."whatsappMessageId"=m."whatsappMessageId" AND e.status='DELIVERED'
      WHERE m.shop=${shop} AND m.direction='OUTBOUND' AND c."isDemo"=false AND m.status IN ('DELIVERED','READ')
    ), ranges(period,lo,hi) AS (VALUES
      ('Today',${parseLocalDate(today)},${now}),
      ('This month',${parseLocalDate(startMonth)},${now}),
      ('Selected dates',${from},${to})
    )
    SELECT period,COALESCE(SUM(units),0) AS units,COUNT(units) AS priced,COUNT(at_time) AS total
    FROM ranges LEFT JOIN deliveries ON at_time BETWEEN lo AND hi GROUP BY period
  `;
  return {
    spend:["Today","This month","Selected dates"].map(period=>{
      const row=costs.find(c=>c.period===period)!;
      return {period,amount:spendText(Number(row.units),Number(row.priced),Number(row.total))};
    }),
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
  const sentBase = data.sentMessageCount;
  const deliveryRate = sentBase > 0 ? Math.round((data.deliveredMessageCount / sentBase) * 100) : null;
  const readRate = sentBase > 0 ? Math.round((data.readMessageCount / sentBase) * 100) : null;
  const failureRate = data.outboundMessageCount > 0
    ? Math.round((data.failedMessageCount / data.outboundMessageCount) * 100)
    : null;
  const metrics = [
    { label: "Shopify customers", value: data.customerCount, note: "Synced customer records", tone: "green" },
    { label: "Shopify orders", value: data.orderCount, note: "Synced order records", tone: "neutral" },
    { label: "WhatsApp opt-ins", value: data.optedInCustomerCount, note: "Current subscribed customers", tone: "green" },
    { label: "Campaigns", value: data.campaignCount, note: "Created in selected period", tone: "neutral" },
    { label: "Messages sent", value: data.sentMessageCount, note: "Accepted by Meta in selected period", tone: "blue" },
    { label: "Delivered", value: data.deliveredMessageCount, note: "Delivered or read", tone: "green" },
    { label: "Read", value: data.readMessageCount, note: "Confirmed read status", tone: "blue" },
    { label: "Failed", value: data.failedMessageCount, note: "Failed outbound messages", tone: "red" },
    { label: "Unread conversations", value: data.unreadConversationCount, note: data.unreadTotal.toLocaleString("en-IN") + " unread messages", tone: "amber" },
  ];
  const syncReady = data.syncJob?.status === "COMPLETED" && Boolean(data.syncJob.completedAt);
  const healthItems = [
    { label: "Shopify customer and order sync", detail: data.syncJob?.completedAt ? "Last complete " + new Date(data.syncJob.completedAt).toLocaleString("en-IN") : "Initial sync not completed", state: syncReady ? "ready" : data.syncJob?.status === "RUNNING" ? "working" : "attention" },
    { label: "Meta webhook", detail: data.webhookVerified ? "Verified for the configured WhatsApp number" : "Not verified or configured number does not match", state: data.webhookVerified ? "ready" : "attention" },
    { label: "Campaign sending", detail: data.campaignSendingEnabled ? "Enabled" : "Safely disabled", state: data.campaignSendingEnabled ? "ready" : "off" },
    { label: "Inbox sending", detail: data.inboxSendingEnabled ? "Enabled" : "Safely disabled", state: data.inboxSendingEnabled ? "ready" : "off" },
  ];

  return (
    <s-page inlineSize="large" heading="Bowchika Connect Dashboard">
      <div className="bc-dashboard">
        <header className="bc-dashboard-hero">
          <div>
            <div className="bc-dashboard-eyebrow">BOWCHIKA CONNECT / OVERVIEW</div>
            <h1 className="bc-dashboard-title">Your workspace, at a glance.</h1>
            <p className="bc-dashboard-subtitle">Live customer, campaign and WhatsApp activity from your store.</p>
          </div>
          <div className="bc-dashboard-hero-actions">
            <span className="bc-dashboard-live"><span /> Live database</span>
            <Link className="bc-button bc-button-primary" to="/app/campaigns">Open campaign center</Link>
          </div>
        </header>

        <section className="bc-spend" aria-label="Estimated Meta spend">
          <div><strong>Estimated Meta spend</strong><small>India · base rates before taxes · IST</small></div>
          {data.spend.map(item=><div key={item.period}><small>{item.period}</small><strong>{item.amount}</strong></div>)}
          <Link to="/app/logs?source=messages">Message costs →</Link>
        </section>
        <Form key={data.from+data.to} method="get" className="bc-dashboard-toolbar">
          <div className="bc-dashboard-toolbar-label">
            <strong>Reporting period</strong>
            <span>Campaign and message activity · India Standard Time</span>
          </div>
          <div className="bc-dashboard-date-fields">
            <label>From<input type="date" name="from" defaultValue={data.from} /></label>
            <span className="bc-dashboard-date-separator">to</span>
            <label>To<input type="date" name="to" defaultValue={data.to} /></label>
            <button className="bc-button bc-button-primary" type="submit">Apply range</button>
          </div>
          <div className="bc-dashboard-toolbar-note">Customer and order totals are all-time.</div>
        </Form>

        <section className="bc-dashboard-kpis" aria-label="Store and messaging metrics">
          {metrics.map((metric, index) => (
            <article
              key={metric.label}
              className="bc-dashboard-metric"
              data-tone={metric.tone}
              style={{ animationDelay: (index * 45) + "ms" }}
            >
              <span className="bc-dashboard-metric-label">{metric.label}</span>
              <strong className="bc-dashboard-metric-value">{metric.value.toLocaleString("en-IN")}</strong>
              <span className="bc-dashboard-metric-note">{metric.note}</span>
            </article>
          ))}
        </section>

        <section className="bc-dashboard-grid" aria-label="Performance and integration status">
          <article className="bc-dashboard-panel">
            <div className="bc-dashboard-panel-heading">
              <div>
                <div className="bc-dashboard-eyebrow">MESSAGING PERFORMANCE</div>
                <h2>Delivery overview</h2>
              </div>
              <span className="bc-dashboard-period">{data.from} — {data.to}</span>
            </div>
            <div className="bc-dashboard-performance-top">
              <div>
                <span className="bc-dashboard-metric-label">Messages accepted by Meta</span>
                <strong>{data.sentMessageCount.toLocaleString("en-IN")}</strong>
              </div>
              <div>
                <span className="bc-dashboard-metric-label">Delivery rate</span>
                <strong>{deliveryRate === null ? "—" : deliveryRate + "%"}</strong>
              </div>
            </div>
            <div className="bc-dashboard-progress-list">
              <div className="bc-dashboard-progress-item">
                <div><span>Delivered or read</span><strong>{data.deliveredMessageCount.toLocaleString("en-IN")}</strong></div>
                <div className="bc-dashboard-progress-track"><span className="is-green" style={{ width: (deliveryRate ?? 0) + "%" }} /></div>
              </div>
              <div className="bc-dashboard-progress-item">
                <div><span>Read</span><strong>{data.readMessageCount.toLocaleString("en-IN")} <small>{readRate === null ? "—" : readRate + "%"}</small></strong></div>
                <div className="bc-dashboard-progress-track"><span className="is-blue" style={{ width: (readRate ?? 0) + "%" }} /></div>
              </div>
              <div className="bc-dashboard-progress-item">
                <div><span>Failed outbound messages</span><strong>{data.failedMessageCount.toLocaleString("en-IN")} <small>{failureRate === null ? "—" : failureRate + "%"}</small></strong></div>
                <div className="bc-dashboard-progress-track"><span className="is-red" style={{ width: (failureRate ?? 0) + "%" }} /></div>
              </div>
            </div>
            <p className="bc-dashboard-footnote">Rates are calculated from stored message statuses in the selected period. No activity is represented as a dash.</p>
          </article>

          <article className="bc-dashboard-panel">
            <div className="bc-dashboard-panel-heading">
              <div>
                <div className="bc-dashboard-eyebrow">SYSTEM STATUS</div>
                <h2>Integration health</h2>
              </div>
              <span className="bc-dashboard-health-count">{data.approvedTemplateCount.toLocaleString("en-IN")} templates</span>
            </div>
            <div className="bc-dashboard-health-list">
              {healthItems.map((item) => (
                <div className="bc-dashboard-health-item" key={item.label}>
                  <span className="bc-dashboard-health-dot" data-state={item.state} />
                  <div><strong>{item.label}</strong><span>{item.detail}</span></div>
                  <span className="bc-dashboard-health-state" data-state={item.state}>
                    {item.state === "ready" ? "Ready" : item.state === "working" ? "Syncing" : item.state === "off" ? "Off" : "Check"}
                  </span>
                </div>
              ))}
            </div>
            {data.syncJob?.lastError && <p className="bc-dashboard-alert" role="alert">{data.syncJob.lastError}</p>}
            <div className="bc-dashboard-health-footer">
              <span>{data.conversationCount.toLocaleString("en-IN")} conversations</span>
              <span>{data.unreadTotal.toLocaleString("en-IN")} unread messages</span>
              <Link to="/app/settings">View settings</Link>
            </div>
          </article>
        </section>

        <section className="bc-dashboard-grid" aria-label="Recent workspace activity">
          <article className="bc-dashboard-panel">
            <div className="bc-dashboard-panel-heading">
              <div><div className="bc-dashboard-eyebrow">CAMPAIGN ACTIVITY</div><h2>Recent campaigns</h2></div>
              <Link to="/app/campaigns">View all <span aria-hidden="true">→</span></Link>
            </div>
            <div className="bc-dashboard-mini-stats">
              <div><strong>{data.activeCampaignCount.toLocaleString("en-IN")}</strong><span>Active in period</span></div>
              <div><strong>{data.scheduledCampaignCount.toLocaleString("en-IN")}</strong><span>Scheduled in period</span></div>
              <div><strong>{data.campaignCount.toLocaleString("en-IN")}</strong><span>In period</span></div>
            </div>
            {data.recentCampaigns.length === 0 ? (
              <div className="bc-dashboard-empty">No campaigns have been created yet.</div>
            ) : (
              <div className="bc-dashboard-activity-list">
                {data.recentCampaigns.map((campaign) => (
                  <div className="bc-dashboard-activity-item" key={campaign.id}>
                    <div className="bc-dashboard-activity-copy">
                      <strong>{campaign.name}</strong>
                      <span>{campaign.audienceCount.toLocaleString("en-IN")} recipients · {campaign.scheduledAt ? new Date(campaign.scheduledAt).toLocaleString("en-IN") : "Immediate"}</span>
                      <small>{Object.entries(campaign.counts).map(([status, count]) => status + ": " + count).join(" · ") || "No recipient records"}</small>
                    </div>
                    <span className="bc-dashboard-status" data-status={campaign.status}>{campaign.status}</span>
                  </div>
                ))}
              </div>
            )}
          </article>

          <article className="bc-dashboard-panel">
            <div className="bc-dashboard-panel-heading">
              <div><div className="bc-dashboard-eyebrow">WHATSAPP ACTIVITY</div><h2>Recent outbound messages</h2></div>
              <Link to="/app/logs">View logs <span aria-hidden="true">→</span></Link>
            </div>
            {data.recentMessages.length === 0 ? (
              <div className="bc-dashboard-empty">No outbound WhatsApp messages are recorded for this period.</div>
            ) : (
              <div className="bc-dashboard-activity-list">
                {data.recentMessages.map((message) => (
                  <div className="bc-dashboard-activity-item" key={message.id}>
                    <div className="bc-dashboard-activity-copy">
                      <strong>{message.customerName || message.phoneNumber}</strong>
                      <span>{message.phoneNumber} · {message.type} · {new Date(message.createdAt).toLocaleString("en-IN")}</span>
                      <small>{message.text.slice(0, 140)}{message.text.length > 140 ? "…" : ""}</small>
                    </div>
                    <span className="bc-dashboard-status" data-status={message.status}>{message.status}</span>
                  </div>
                ))}
              </div>
            )}
          </article>
        </section>
      </div>
    </s-page>
  );
}
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
