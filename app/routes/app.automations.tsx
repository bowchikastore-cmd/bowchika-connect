import { ExecutionView } from "../ExecutionView";
import { readExecutions, executionAction } from "../execution-view.server";
import { useActionToast } from "../Toast";
import { magneticMove, resetMotion, velocityTilt } from "../ui-motion";
import { AutomationTabs } from "../AutomationTabs";
import { MessagePreview } from "../MessagePreview";
import { customerFields } from "../composer";
import { indiaTime } from "../india-time";
import { folderState, updateFolders } from "../workflow-folders.server";
import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, redirect, useFetcher, useLoaderData, useSearchParams, useRevalidator } from "react-router";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import {
  devAutomationTestAllowed,
  setWorkflowTestMode,
  pauseWorkflowMode,
  reviseWorkflow,
  deleteWorkflow,
  liveAutomationAllowed,
  setWorkflowLiveMode,
} from "../automation-test-engine.server";
import {
  allowedSources,
  automationPresets,
  parseConditions,
  triggerOptions,
  validateWorkflow,
  variablesFor,
  workflowCategoryForTrigger,
  type DraftStep,
  type TemplateDefinition,
  type VariableSource,
  type WorkflowConditions,
} from "../automation-draft";
import { presetSetupAllowed, setupApprovedPresets } from "../automation-setup.server";
import { ownerTestsAllowed, runNextOwnerUtilityTest } from "../automation-owner-test.server";
import { resolvePresetMappings } from "../automation-preset-map";
import { syncAbandonedCheckoutsBatch } from "../abandoned-checkout.server";
import { getWhatsAppTemplateRequirements } from "../whatsapp-shared";
import { getWhatsAppDeliverySettings } from "../whatsapp.server";
import { changeAutomationControl } from "../automation-control.server";
import { AutomationMasterControl } from "../AutomationMasterControl";

const select = { id: true, name: true, language: true, category: true, components: true } as const;

type WorkflowStat = {
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  skipped: number;
  cancelled: number;
  simulated: number;
};

const AUTOMATION_STATUS_LABELS: Record<string, string> = {
  QUEUED: "Queued",
  SENDING: "Sending",
  SENT: "Sent",
  DELIVERED: "Delivered",
  READ: "Read",
  FAILED: "Failed",
  SKIPPED: "Skipped",
  CANCELLED: "Cancelled",
  SIMULATED: "Simulated",
};

function formatAutomationStatus(status: string) {
  return AUTOMATION_STATUS_LABELS[status] ?? status;
}

const emptyStat = (): WorkflowStat => ({
  queued: 0,
  sent: 0,
  delivered: 0,
  read: 0,
  failed: 0,
  skipped: 0,
  cancelled: 0,
  simulated: 0,
});

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const presetKey = url.searchParams.get("preset");
  const tabParam = url.searchParams.get("tab");
  const filterWorkflowId = (url.searchParams.get("workflowId") ?? "").trim();
  const filterStatus = (url.searchParams.get("status") ?? "").trim().toUpperCase();
  const filterMode = (url.searchParams.get("mode") ?? "").trim().toUpperCase();
  const search = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const categoryFilter = (url.searchParams.get("category") ?? "").trim().toUpperCase();
  const beforeRaw = url.searchParams.get("before") ?? "";
  const beforeId = (url.searchParams.get("beforeId") ?? "").slice(0, 128);
  const before = beforeRaw ? new Date(beforeRaw) : null;
  const cursor = before && Number.isFinite(before.getTime()) && beforeId ? before : null;
  const pageSize = 25;
  const textMatch = {
    contains: search,
    ...(process.env.DATABASE_URL?.startsWith("postgres") ? { mode: "insensitive" as const } : {}),
  };

  const testAllowed = devAutomationTestAllowed(session.shop);
  const liveAllowed = liveAutomationAllowed(session.shop);
  const delivery=await getWhatsAppDeliverySettings(prisma,session.shop);

  const [organization, templates, drafts, selected, receipts, abandonedCheckouts, jobStatusGroups, sentDeliveryGroups, rawFilteredJobs] = await Promise.all([
    folderState(session.shop),
    prisma.approvedWhatsAppTemplate.findMany({ where: { shop: session.shop }, orderBy: { name: "asc" }, select }),
    prisma.automationWorkflowDraft.findMany({
      where: { shop: session.shop },
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        name: true,
        category: true,
        trigger: true,
        conditionsJson: true,
        stepsJson: true,
        revision: true,
        updatedAt: true,
        testEnabledAt: true,
        testPausedAt: true,
        liveEnabledAt: true,
        livePausedAt: true,
      },
    }),
    id ? prisma.automationWorkflowDraft.findFirst({ where: { id, shop: session.shop } }) : null,
    prisma.shopifyLifecycleReceipt.findMany({
      where: { shop: session.shop },
      orderBy: { receivedAt: "desc" },
      take: 25,
      select: {
        id: true,
        topic: true,
        trigger: true,
        reportedStatus: true,
        shipmentStatus: true,
        hasTracking: true,
        receivedAt: true,
      },
    }),
    prisma.shopifyAbandonedCheckoutMirror.findMany({
      where: { shop: session.shop },
      orderBy: { abandonedAt: "desc" },
      take: 20,
      select: {
        id: true,
        customerName: true,
        customerPhone: true,
        totalPrice: true,
        currencyCode: true,
        abandonedCheckoutUrl: true,
        completedAt: true,
        abandonedAt: true,
      },
    }),
    prisma.automationTestJob.groupBy({
      by: ["workflowId", "status"],
      where: { shop: session.shop },
      _count: { _all: true },
    }),
    prisma.$queryRaw<Array<{ workflowId: string; msgStatus: string; n: number | bigint }>>`
      SELECT j."workflowId" AS "workflowId", m."status" AS "msgStatus", COUNT(*) AS n
      FROM "AutomationTestJob" j
      JOIN "WhatsAppMessage" m ON m."id" = j."messageId" AND m."shop" = j."shop"
      WHERE j."shop" = ${session.shop} AND j."status" = 'SENT' AND j."messageId" IS NOT NULL
      GROUP BY j."workflowId", m."status"
    `,
    prisma.automationTestJob.findMany({
      where: {
        shop: session.shop,
        ...(filterWorkflowId ? { workflowId: filterWorkflowId } : {}),
        ...(filterStatus ? { status: filterStatus } : {}),
        ...(filterMode === "LIVE" || filterMode === "TEST" ? { mode: filterMode } : {}),
        AND: [
          ...(cursor ? [{ OR: [{ createdAt: { lt: cursor } }, { createdAt: cursor, id: { lt: beforeId } }] }] : []),
          ...(search
            ? [{
                OR: [
                  { workflowName: textMatch },
                  { recipientPhone: textMatch },
                  { recipientName: textMatch },
                  { orderId: textMatch },
                  { templateName: textMatch },
                ],
              }]
            : []),
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: pageSize + 1,
      select: {
        id: true,
        mode: true,
        workflowId: true,
        workflowName: true,
        trigger: true,
        templateName: true,
        stepIndex: true,
        orderId: true,
        checkoutId: true,
        customerId: true,
        recipientPhone: true,
        recipientName: true,
        dueAt: true,
        status: true,
        reason: true,
        attempts: true,
        messageId: true,
        finishedAt: true,
        createdAt: true,
      },
    }),
  ]);

  const hasMoreJobs = rawFilteredJobs.length > pageSize;
  const filteredJobs = rawFilteredJobs.slice(0, pageSize);
  const lastJob = filteredJobs[filteredJobs.length - 1];
  const baseLogParams = new URLSearchParams({
    tab: "logs",
    ...(filterWorkflowId ? { workflowId: filterWorkflowId } : {}),
    ...(filterStatus ? { status: filterStatus } : {}),
    ...(filterMode ? { mode: filterMode } : {}),
    ...(search ? { q: search } : {}),
  });
  const latestLogsUrl = "/app/automations?" + baseLogParams.toString();
  let nextLogsUrl: string | null = null;
  if (hasMoreJobs && lastJob) {
    const nextParams = new URLSearchParams(baseLogParams);
    nextParams.set("before", lastJob.createdAt.toISOString());
    nextParams.set("beforeId", lastJob.id);
    nextLogsUrl = "/app/automations?" + nextParams.toString();
  }

  const msgIds = [...new Set(filteredJobs.map((j) => j.messageId).filter((v): v is string => Boolean(v)))];
  const messages = msgIds.length
    ? await prisma.whatsAppMessage.findMany({
        where: { shop: session.shop, id: { in: msgIds } },
        select: { id: true, status: true, providerError: true },
      })
    : [];
  const msgMap = new Map(messages.map((m) => [m.id, m]));

  const statsByWorkflow: Record<string, WorkflowStat> = {};
  const globalStats = emptyStat();

  for (const row of jobStatusGroups) {
    const n = row._count._all;
    const stat = (statsByWorkflow[row.workflowId] ??= emptyStat());
    if (row.status === "QUEUED" || row.status === "PROCESSING") {
      stat.queued += n;
      globalStats.queued += n;
    } else if (row.status === "SIMULATED") {
      stat.simulated += n;
      globalStats.simulated += n;
    } else if (row.status === "SKIPPED") {
      stat.skipped += n;
      globalStats.skipped += n;
    } else if (row.status === "CANCELLED") {
      stat.cancelled += n;
      globalStats.cancelled += n;
    } else if (row.status === "FAILED" || row.status === "NEEDS_REVIEW") {
      stat.failed += n;
      globalStats.failed += n;
    } else if (row.status === "SENT") {
      stat.sent += n;
      globalStats.sent += n;
    }
  }

  for (const row of sentDeliveryGroups) {
    const n = Number(row.n);
    const stat = (statsByWorkflow[row.workflowId] ??= emptyStat());
    if (row.msgStatus === "FAILED") {
      stat.sent = Math.max(0, stat.sent - n);
      globalStats.sent = Math.max(0, globalStats.sent - n);
      stat.failed += n;
      globalStats.failed += n;
    } else if (row.msgStatus === "DELIVERED" || row.msgStatus === "READ") {
      stat.delivered += n;
      globalStats.delivered += n;
      if (row.msgStatus === "READ") {
        stat.read += n;
        globalStats.read += n;
      }
    }
  }

  const preset = presetKey ? automationPresets.find((p) => p.key === presetKey) ?? null : null;
  const testWindowOpen = process.env.BOWCHIKA_AUTOMATION_TEST_ENABLED === "true";

  return {
    execution: tabParam === "logs" || (!tabParam && filterWorkflowId) ? await readExecutions(session.shop,url) : null,
    executionInbox: delivery.inbox,
    executionSchedule: delivery.campaign,
    organization,
    templates,
    presetSetupAvailable: presetSetupAllowed(session.shop),
    ownerTestAvailable: ownerTestsAllowed(session.shop),
    presetMappingStatus: resolvePresetMappings(templates).map(p=>({name:p.preset.name,ready:Boolean(p.valid),missing:p.missing})),
    drafts: drafts.map((d) => ({
      ...d,
      stepCount: (() => {
        try { return (JSON.parse(d.stepsJson) as unknown[]).length; } catch { return 0; }
      })(),
      stats: statsByWorkflow[d.id] ?? emptyStat(),
    })),
    globalStats,
    receipts,
    abandonedCheckouts: abandonedCheckouts.map((c) => ({
      ...c,
      maskedPhone: c.customerPhone ? `•••• ${c.customerPhone.slice(-4)}` : null,
      hasRecoveryUrl: Boolean(c.abandonedCheckoutUrl),
    })),
    jobs: filteredJobs.map((j) => {
      const m = j.messageId ? msgMap.get(j.messageId) : undefined;
      return {
        ...j,
        deliveryStatus: m?.status ?? null,
        providerError: m?.providerError ?? null,
      };
    }),
    filters: {
      tab: tabParam === "logs" || tabParam === "events" ? tabParam : filterWorkflowId ? "logs" : "workflows",
      workflowId: filterWorkflowId,
      status: filterStatus,
      mode: filterMode,
      q: search,
      category: categoryFilter,
    },
    olderJobsPage: Boolean(cursor),
    latestLogsUrl,
    nextLogsUrl,
    testAllowed,
    liveAllowed,
    automationEnabled:delivery.automationPreference,
    automationEffective:liveAllowed&&delivery.automation,
    automationOwnerOnly:delivery.automationOwnerOnly,
    automationOwnerLast4:delivery.automationOwnerLast4,
    testWindowOpen,
    preset,
    selected: selected
      ? {
          ...selected,
          conditions: parseConditions(selected.conditionsJson),
          steps: JSON.parse(selected.stepsJson) as DraftStep[],
        }
      : null,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "save");
  if(intent==="execution-action") return executionAction(session.shop,form);
  if(intent==="folders") return updateFolders(session.shop,form);
  if(intent==="automation-master"||intent==="automation-audience"){
    const delivery=await getWhatsAppDeliverySettings(prisma,session.shop);
    if(!liveAutomationAllowed(session.shop)||!delivery.configured)return Response.json({error:"Automation controls unavailable for this store."},{status:403});
    const value=form.get("enabled");if(value!=="true"&&value!=="false")return Response.json({error:"Invalid automation setting."},{status:400});
    try {const success=await changeAutomationControl(prisma,session.shop,intent==="automation-master"?"master":"audience",value==="true");return Response.json({success});}
    catch(error){return Response.json({error:error instanceof Error?error.message:"Unable to save automation setting."},{status:409});}
  }

  if(intent==="owner-utility-test"){
    if(!ownerTestsAllowed(session.shop)) return Response.json({error:"Owner-only test window closed."},{status:403});
    try{const result=await runNextOwnerUtilityTest(prisma,session.shop);return Response.json({success:`Owner-only utility test: ${result.status}${result.template?" — "+result.template:""}. Check message logs for delivery.`});}
    catch{return Response.json({error:"Check Message Logs before retrying; no automatic resend."},{status:502});}
  }
  if (intent === "setup-presets") {
    if (!presetSetupAllowed(session.shop)) return Response.json({error:"Preset setup is unavailable."},{status:403});
    try {const result=await setupApprovedPresets(prisma, session.shop); return Response.json({success:`${result.ready}/13 approved mappings ready; ${result.created} new drafts created. Pending templates: ${result.pending.join(", ") || "none"}. Automatic sending remains unchanged.`});}
    catch { return Response.json({error:"Could not refresh Meta approvals. No unapproved template was mapped."},{status:502}); }
  }
  if (intent === "sync-abandoned-checkouts") {
    const delivery=await getWhatsAppDeliverySettings(prisma,session.shop);
    const mode = liveAutomationAllowed(session.shop) && delivery.automation && !delivery.automationOwnerOnly
      ? "LIVE"
      : devAutomationTestAllowed(session.shop)
        ? "TEST"
        : null;
    try {
      const res = await syncAbandonedCheckoutsBatch(prisma, session.shop, admin, { mode, force: true, maxPages: 4 });
      if (res.error) return Response.json({ error: res.error }, { status: res.accessDenied ? 403 : 502 });
      const restrictionNote = res.restrictedRecoveryUrl
        ? " Note: Shopify omitted abandonedCheckoutUrl because Level 2 Protected Customer Data access for all 4 customer fields is not enabled."
        : "";
      const moreNote = res.hasMore ? " Additional pages remain and will continue in the background." : "";
      return Response.json({
        success: `Synced ${res.synced} Shopify abandoned checkout(s); ${res.planned} step(s) scheduled.${moreNote}${restrictionNote}`,
      });
    } catch {
      return Response.json({ error: "Unable to query Shopify abandonedCheckouts." }, { status: 502 });
    }
  }

  if (intent === "delete") {
    const id = String(form.get("id") ?? "");
    if (!id) return Response.json({ error: "Missing workflow ID." }, { status: 400 });
    const deleted = await deleteWorkflow(prisma, session.shop, id);
    if (!deleted) return Response.json({ error: "Workflow not found." }, { status: 404 });
    return redirect("/app/automations");
  }

  if (intent === "enable-live" || intent === "disable-live") {
    if (!liveAutomationAllowed(session.shop)) return Response.json({ error: "Live automation is unavailable until verified." }, { status: 403 });
    const id = String(form.get("id") ?? "");
    const revision = Number(form.get("revision"));
    if (!id || !Number.isSafeInteger(revision) || revision < 1) return Response.json({ error: "Reload the saved workflow." }, { status: 409 });
    try {
      const changed = await setWorkflowLiveMode(prisma, session.shop, id, revision, intent === "enable-live");
      if (!changed) return Response.json({ error: "Reload the changed workflow." }, { status: 409 });
      if(form.get("returnTo")==="list")return Response.json({success:intent==="enable-live"?"Workflow started. Master and audience controls still apply.":"Workflow stopped."});
      return redirect("/app/automations?id=" + encodeURIComponent(id));
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "Unable to change workflow." }, { status: 400 });
    }
  }

  if (intent === "pause-live" || intent === "resume-live" || intent === "pause-test" || intent === "resume-test") {
    const isLive = intent.endsWith("-live");
    if (isLive && !liveAutomationAllowed(session.shop)) return Response.json({ error: "Live automation is unavailable." }, { status: 403 });
    if (!isLive && !devAutomationTestAllowed(session.shop)) return Response.json({ error: "Test mode is restricted to Dev." }, { status: 403 });
    const id = String(form.get("id") ?? "");
    const revision = Number(form.get("revision"));
    if (!id || !Number.isSafeInteger(revision) || revision < 1) return Response.json({ error: "Reload the workflow." }, { status: 409 });
    const paused = intent.startsWith("pause-");
    const changed = await pauseWorkflowMode(prisma, session.shop, id, revision, isLive ? "LIVE" : "TEST", paused);
    if (!changed) return Response.json({ error: "Workflow state changed; reload and try again." }, { status: 409 });
    return Response.json({ success: paused ? "Workflow paused." : "Workflow resumed." });
  }

  if (intent === "enable-test" || intent === "disable-test") {
    if (!devAutomationTestAllowed(session.shop)) return Response.json({ error: "Test mode is restricted to the isolated Dev store." }, { status: 403 });
    const id = String(form.get("id") ?? "");
    const revision = Number(form.get("revision"));
    if (!id || !Number.isSafeInteger(revision) || revision < 1) return Response.json({ error: "Reload the saved workflow." }, { status: 409 });
    try {
      const changed = await setWorkflowTestMode(prisma, session.shop, id, revision, intent === "enable-test");
      if (!changed) return Response.json({ error: "Reload the changed workflow." }, { status: 409 });
      return redirect("/app/automations?id=" + encodeURIComponent(id));
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "Unable to change test mode." }, { status: 400 });
    }
  }

  const raw = String(form.get("steps") ?? "");
  if (raw.length > 30000) return Response.json({ error: "Workflow is too large." }, { status: 400 });
  const rawConditions = String(form.get("conditions") ?? "{}");
  try {
    const templates = await prisma.approvedWhatsAppTemplate.findMany({ where: { shop: session.shop }, select });
    const valid = validateWorkflow(
      form.get("name"),
      form.get("trigger"),
      JSON.parse(raw),
      templates,
      JSON.parse(rawConditions),
    );
    const id = String(form.get("id") ?? "");
    const data = {
      name: valid.name,
      category: valid.category,
      trigger: valid.trigger,
      conditionsJson: JSON.stringify(valid.conditions),
      stepsJson: JSON.stringify(valid.steps),
    };
    if (id) {
      const revision = Number(form.get("revision"));
      if (!Number.isSafeInteger(revision) || revision < 1) return Response.json({ error: "Reload this draft before saving." }, { status: 409 });
      const changed = await reviseWorkflow(prisma, session.shop, id, revision, data);
      if (!changed) return Response.json({ error: "This draft changed or is no longer available. Reload before saving." }, { status: 409 });
      return Response.json({ success: "Draft saved; re-enable Test or Live mode when ready.", id, revision: revision + 1 });
    }
    const created = await prisma.automationWorkflowDraft.create({ data: { shop: session.shop, ...data } });
    return redirect("/app/automations?id=" + encodeURIComponent(created.id));
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Unable to save draft." }, { status: 400 });
  }
};

const labels: Record<string, string> = {
  ...Object.fromEntries(customerFields.map(([, source, label]) => [source, label])),
  "order.number": "Trigger order number",
  "order.products": "Trigger products",
  "order.total": "Trigger order total",
  "order.currency": "Currency",
  "order.shippingAddress": "Shipping address",
  "shipment.trackingNumber": "Tracking number",
  "shipment.carrier": "Carrier",
  "shipment.trackingUrl": "Tracking link",
  "shipment.status": "Shipment status",
  "checkout.items": "Cart items",
  "checkout.total": "Cart total",
  "checkout.currency": "Cart currency",
  "checkout.recoveryUrl": "Shopify checkout URL",
  "checkout.recoveryToken": "Checkout recovery token",
  "product.url": "Product storefront link",
  "product.handle": "Product handle",
  "product.imageUrl": "Product image",
};

const CATEGORY_LABELS: Record<string, string> = {
  TRANSACTIONAL: "Transactional",
  ABANDONED_CHECKOUT: "Abandoned checkout",
  RETENTION: "Retention",
};

const DELAY_PRESETS: Array<[number, string]> = [
  [0, "Immediate"],
  [900, "15 min"],
  [3600, "1 hr"],
  [21600, "6 hr"],
  [86400, "24 hr"],
  [259200, "3 days"],
  [604800, "7 days"],
];

function WorkflowEditor({
  selected,
  preset,
  templates,
}: {
  selected: {
    id: string;
    name: string;
    trigger: string;
    conditions: WorkflowConditions;
    steps: DraftStep[];
    revision: number;
  } | null;
  preset: (typeof automationPresets)[number] | null;
  templates: TemplateDefinition[];
}) {
  const save = useFetcher<{
    error?: string;
    success?: string;
    id?: string;
    revision?: number;
  }>();
  const [name, setName] = useState(selected?.name ?? preset?.name ?? "Order confirmation");
  const [trigger, setTrigger] = useState(selected?.trigger ?? preset?.trigger ?? "ORDER_CREATED");
  const [conditions, setConditions] = useState<WorkflowConditions>(selected?.conditions ?? preset?.conditions ?? {});
  const [steps, setSteps] = useState<DraftStep[]>(
    selected?.steps ??
      (preset?.delays.length
        ? preset.delays.map((delaySeconds) => ({ templateId: "", delaySeconds, mapping: {} }))
        : [{ templateId: "", delaySeconds: 0, mapping: {} }]),
  );
  const update = (index: number, patch: Partial<DraftStep>) =>
    setSteps((old) => old.map((step, i) => (i === index ? { ...step, ...patch } : step)));

  const currentTriggerInfo = triggerOptions.find((t) => t.value === trigger);
  const groupedTriggers = [
    { group: "Transactional", items: triggerOptions.filter((t) => t.category === "TRANSACTIONAL") },
    { group: "Abandoned checkout", items: triggerOptions.filter((t) => t.category === "ABANDONED_CHECKOUT") },
    { group: "Customer retention", items: triggerOptions.filter((t) => t.category === "RETENTION") },
  ];

  return (
    <save.Form method="post" className="bc-workflow-editor">
      <input type="hidden" name="id" value={save.data?.id ?? selected?.id ?? ""} />
      <input type="hidden" name="revision" value={save.data?.revision ?? selected?.revision ?? 0} />
      <input type="hidden" name="steps" value={JSON.stringify(steps)} />
      <input type="hidden" name="conditions" value={JSON.stringify(conditions)} />
      <div className="bc-log-card wa-pair">
        <label>
          Workflow name
          <input name="name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
        </label>
        <label>
          Shopify trigger
          <select name="trigger" value={trigger} onChange={(e) => setTrigger(e.target.value)}>
            {groupedTriggers.map((g) => (
              <optgroup key={g.group} label={g.group}>
                {g.items.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        {currentTriggerInfo && (
          <small style={{ gridColumn: "1 / -1" }}>{currentTriggerInfo.description}</small>
        )}
        {trigger === "FIRST_PURCHASE" && (
          <div className="wa-conditions-grid" style={{ gridColumn: "1 / -1" }}>
            <label className="wa-checkbox-row">
              <input
                type="checkbox"
                checked={Boolean(conditions.requirePaid)}
                onChange={(e) => setConditions((c) => ({ ...c, requirePaid: e.target.checked }))}
              />
              Wait until payment is confirmed (instead of order placed)
            </label>
          </div>
        )}
        {trigger === "ABANDONED_CHECKOUT" && (
          <div className="wa-conditions-grid" style={{ gridColumn: "1 / -1" }}>
            <label>
              Initial abandon wait (minutes before step 1 delay)
              <input
                type="number"
                min={1}
                max={1440}
                value={conditions.abandonDelayMinutes ?? 15}
                onChange={(e) => setConditions((c) => ({ ...c, abandonDelayMinutes: Number(e.target.value) || 15 }))}
              />
            </label>
          </div>
        )}
        {trigger === "REPEAT_PURCHASE" && (
          <div className="wa-conditions-grid" style={{ gridColumn: "1 / -1" }}>
            <label>
              Days after last order
              <input
                type="number"
                min={1}
                max={365}
                value={conditions.repeatDays ?? 30}
                onChange={(e) => setConditions((c) => ({ ...c, repeatDays: Number(e.target.value) || 30 }))}
              />
            </label>
          </div>
        )}
        {trigger === "WIN_BACK" && (
          <div className="wa-conditions-grid" style={{ gridColumn: "1 / -1" }}>
            <label>
              Inactive days since last order
              <input
                type="number"
                min={7}
                max={730}
                value={conditions.winbackDays ?? 60}
                onChange={(e) => setConditions((c) => ({ ...c, winbackDays: Number(e.target.value) || 60 }))}
              />
            </label>
            {conditions.winbackSegment && <small>Shopify segment #{conditions.winbackSegment.split("/").pop()} · Membership checked before sending</small>}
          </div>
        )}
        {trigger === "VIP_APPRECIATION" && (
          <div className="wa-conditions-grid" style={{ gridColumn: "1 / -1" }}>
            <label>
              Minimum total orders
              <input
                type="number"
                min={1}
                max={1000}
                value={conditions.vipMinOrders ?? 3}
                onChange={(e) => setConditions((c) => ({ ...c, vipMinOrders: Number(e.target.value) || 3 }))}
              />
            </label>
            <label>
              Minimum lifetime spend (INR)
              <input
                type="number"
                min={0}
                step="1"
                value={conditions.vipMinSpend ?? 5000}
                onChange={(e) => setConditions((c) => ({ ...c, vipMinSpend: Number(e.target.value) || 0 }))}
              />
            </label>
          </div>
        )}
      </div>

      {steps.map((step, i) => {
        const template = templates.find((t) => t.id === step.templateId);
        let fields: ReturnType<typeof variablesFor> = [];
        let issue = "";
        let content: ReturnType<typeof getWhatsAppTemplateRequirements> | undefined;
        if (template) {
          try {
            content = getWhatsAppTemplateRequirements(template.components);
            fields = variablesFor(template.components);
          } catch (error) {
            issue = error instanceof Error ? error.message : "Check template mapping.";
          }
        }
        return (
          <div className="bc-log-card wa-split" key={i}>
            <div className="wa-fields">
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "center" }}>
                <h2 style={{ fontSize: 16, margin: 0 }}>Message {i + 1}</h2>
                <button
                  className="bc-button"
                  type="button"
                  disabled={steps.length === 1}
                  onClick={() => setSteps((old) => old.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              </div>
              <label>
                Approved template
                <select
                  value={step.templateId}
                  onChange={(e) => update(i, { templateId: e.target.value, mapping: {}, custom: {} })}
                >
                  <option value="">Select a template</option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} · {t.language} · {t.category}
                    </option>
                  ))}
                </select>
              </label>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
                <label style={{ minWidth: 140 }}>
                  {i === 0 ? "Delay after trigger (sec)" : "Delay after previous step (sec)"}
                  <input
                    type="number"
                    min={0}
                    max={2592000}
                    step={1}
                    value={step.delaySeconds}
                    onChange={(e) => update(i, { delaySeconds: Number(e.target.value) })}
                  />
                </label>
                {DELAY_PRESETS.map(([delay, label]) => (
                  <button
                    key={delay}
                    aria-pressed={step.delaySeconds === delay}
                    type="button"
                    className="bc-button"
                    onClick={() => update(i, { delaySeconds: delay })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {fields.map((f) => (
                <label key={f.key}>
                  {f.label}
                  <select
                    value={
                      allowedSources(f.key, trigger).includes(step.mapping[f.key])
                        ? step.mapping[f.key]
                        : ""
                    }
                    onChange={(e) =>
                      update(i, {
                        mapping: {
                          ...step.mapping,
                          [f.key]: e.target.value as VariableSource,
                        },
                      })
                    }
                  >
                    <option value="">Select variable</option>
                    {allowedSources(f.key, trigger).map((s) => (
                      <option key={s} value={s}>
                        {labels[s]}
                      </option>
                    ))}
                  </select>
                  {step.mapping[f.key] === "custom" && (
                    <input
                      required
                      maxLength={1024}
                      placeholder="Custom text"
                      value={step.custom?.[f.key] ?? ""}
                      onChange={(e) => update(i, { custom: { ...step.custom, [f.key]: e.target.value } })}
                    />
                  )}
                </label>
              ))}
              {issue && (
                <small role="status" style={{ color: "var(--bc-warning)" }}>
                  {issue}
                </small>
              )}
            </div>
            <MessagePreview
              content={content}
              resolve={(key) => {
                const source = step.mapping[key];
                if (!allowedSources(key, trigger).includes(source)) return undefined;
                return source === "custom" ? step.custom?.[key] : labels[source];
              }}
            />
          </div>
        );
      })}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
        <button
          className="bc-button"
          type="button"
          disabled={steps.length >= 10}
          onClick={() => setSteps((old) => [...old, { templateId: "", delaySeconds: 3600, mapping: {} }])}
        >
          + Add step
        </button>
        <button
          className="bc-button bc-button-primary bc-progress-button"
          type="submit"
          disabled={save.state !== "idle"}
          aria-busy={save.state !== "idle"}
        >
          {save.state === "idle" ? "Save draft" : "Saving…"}
        </button>
      </div>
      {save.data?.success && <p role="status" style={{ color: "var(--bc-success)" }}>{save.data.success}</p>}
      {save.data?.error && (
        <p role="alert" style={{ color: "var(--bc-danger)" }}>
          {save.data.error}
        </p>
      )}
    </save.Form>
  );
}

function ActivationControls({
  id,
  revision,
  testAllowed,
  testEnabled,
  testPaused,
  windowOpen,
  liveAllowed,
  automationEffective,
  ownerOnly,
  liveEnabled,
  livePaused,
}: {
  id: string;
  revision: number;
  testAllowed: boolean;
  testEnabled: boolean;
  testPaused: boolean;
  windowOpen: boolean;
  liveAllowed: boolean;
  automationEffective: boolean;
  ownerOnly: boolean;
  liveEnabled: boolean;
  livePaused: boolean;
}) {
  const toggle = useFetcher<{ error?: string; success?: string }>();
  const del = useFetcher<{ error?: string }>();

  return (
    <div className="wa-gate-grid">
      {liveAllowed && (
        <section className="wa-gate-card">
          <h2>Production activation</h2>
          <p>
            {!liveEnabled
              ? "Disabled — no live customer messages sent"
              : livePaused
                ? "Paused — queued jobs held until resumed"
                : !automationEffective ? "Started — master automation switch is off" : ownerOnly ? "Started — owner-only utility testing" : "Active — eligible customer sending enabled"}
          </p>
          <small>
            Transactional triggers require UTILITY templates. Messages send to valid phone numbers without requiring prior opt-in; WhatsApp STOP opt-outs are always respected.
          </small>
          <toggle.Form method="post" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input type="hidden" name="id" value={id} />
            <input type="hidden" name="revision" value={revision} />
            <button
              type="submit"
              name="intent"
              className="bc-button bc-button-primary"
              disabled={toggle.state !== "idle"}
              value={liveEnabled ? "disable-live" : "enable-live"}
            >
              {liveEnabled ? "Stop workflow" : "Start workflow"}
            </button>
            {liveEnabled && (
              <button
                type="submit"
                name="intent"
                className="bc-button"
                disabled={toggle.state !== "idle"}
                value={livePaused ? "resume-live" : "pause-live"}
              >
                {livePaused ? "Resume" : "Pause"}
              </button>
            )}
          </toggle.Form>
        </section>
      )}
      {testAllowed && (
        <section className="wa-gate-card">
          <h2>Simulation (Dev test mode)</h2>
          <p>
            {!testEnabled ? "Disabled" : testPaused ? "Paused" : "Active"} ·{" "}
            {windowOpen ? "Test scheduler active" : "Test scheduler paused"}
          </p>
          <small>
            Creates durable simulation jobs only. No provider API calls or customer messages are ever sent.
          </small>
          <toggle.Form method="post" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input type="hidden" name="id" value={id} />
            <input type="hidden" name="revision" value={revision} />
            <button
              type="submit"
              name="intent"
              value={testEnabled ? "disable-test" : "enable-test"}
              className="bc-button"
              disabled={toggle.state !== "idle"}
            >
              {testEnabled ? "Stop test mode" : "Start test mode"}
            </button>
            {testEnabled && (
              <button
                type="submit"
                name="intent"
                className="bc-button"
                disabled={toggle.state !== "idle"}
                value={testPaused ? "resume-test" : "pause-test"}
              >
                {testPaused ? "Resume test" : "Pause test"}
              </button>
            )}
          </toggle.Form>
        </section>
      )}
      <section className="wa-gate-card">
        <h2>Manage workflow</h2>
        <p>Deleting removes the workflow draft and cancels any queued jobs. Historical execution &amp; recipient logs remain preserved.</p>
        <del.Form
          method="post"
          onSubmit={(e) => {
            if (!window.confirm("Delete this workflow and cancel its queued jobs?")) e.preventDefault();
          }}
        >
          <input type="hidden" name="id" value={id} />
          <button
            type="submit"
            name="intent"
            value="delete"
            className="bc-button bc-button-danger"
            disabled={del.state !== "idle"}
          >
            {del.state === "idle" ? "Delete workflow" : "Deleting…"}
          </button>
        </del.Form>
        {(toggle.data?.error || del.data?.error) && (
          <p role="alert" style={{ color: "var(--bc-danger)" }}>{toggle.data?.error ?? del.data?.error}</p>
        )}
        {toggle.data?.success && <p role="status" style={{ color: "var(--bc-success)" }}>{toggle.data.success}</p>}
      </section>
    </div>
  );
}

export default function Automations() {
  const data = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const refresh = useRevalidator();
  const rowAction = useFetcher<{ error?: string; success?: string }>();
  const checkoutSync = useFetcher<{ error?: string; success?: string }>();
  const presetSetup = useFetcher<{error?:string;success?:string}>();
  const ownerTesting = useFetcher<{error?:string;success?:string}>();
  useActionToast(rowAction.data);
  useActionToast(checkoutSync.data);
  useActionToast(presetSetup.data);
  useActionToast(ownerTesting.data);
  const editing = Boolean(data.selected || params.get("new") === "1");
  const activeTab = data.filters.tab;

  const setTab = (tab: "workflows" | "logs" | "events") => {
    const next = new URLSearchParams(params);
    next.set("tab", tab);
    if (tab !== "logs") next.delete("workflowId");
    setParams(next);
  };

  const filing = useFetcher<{success?:string;error?:string}>();
  useActionToast(filing.data);
  const {folders,version} = data.organization;
  const [filter,setFilter] = useState("");
  const [term,setTerm] = useState("");
  const [picked,setPicked] = useState<string[]>([]);
  const [mode,setMode] = useState("");
  const [destination,setDestination] = useState("");
  const activeFolder = folders.find(f=>f.id===filter);
  const current = activeFolder?.id || (filter==="unfiled" ? filter : "");
  const owner = new Map(folders.flatMap(f=>f.ids.map(id=>[id,f] as const)));
  const categoryDrafts = data.filters.category
    ? data.drafts.filter((d) => (d.category || workflowCategoryForTrigger(d.trigger)) === data.filters.category)
    : data.drafts;

  const visibleDrafts = categoryDrafts.filter(d=>
    (!current || (owner.get(d.id)?.id ?? "unfiled") === current) &&
    (d.name+" "+d.trigger.replace(/_/g," ")).toLowerCase().includes(term.trim().toLowerCase())
  );
  const selectedIds = visibleDrafts.filter(d=>picked.includes(d.id)).map(d=>d.id);
  const busy = filing.state !== "idle";
  const chooseFolder = (id:string) => {
    setFilter(id); setPicked([]); setMode(""); setDestination(""); setTerm("");
    if(data.filters.category){const next=new URLSearchParams(params);next.delete("category");setParams(next);}
  };
  const activeLiveCount = data.drafts.filter((d) => d.liveEnabledAt && !d.livePausedAt).length;
  const pausedOrDraftCount = data.drafts.length - activeLiveCount;

  const statusBadge = (d: (typeof data.drafts)[number]) => {
    if (d.liveEnabledAt) {
      return d.livePausedAt
        ? { label: "Live · Paused", cls: "wa-pill wa-badge-warn" }
        : data.automationEffective ? {label:data.automationOwnerOnly?"Owner test":"Live",cls:"wa-pill wa-badge-live"} : {label:"Started · master off",cls:"wa-pill wa-badge-warn"};
    }
    if (d.testEnabledAt) {
      return d.testPausedAt
        ? { label: "Test · Paused", cls: "wa-pill wa-badge-warn" }
        : { label: "Test mode", cls: "wa-pill wa-badge-live" };
    }
    return { label: "Draft", cls: "wa-pill" };
  };

  return (
    <s-page inlineSize="large" heading="Automations">
      <section className="bc-log-workspace wa-workspace">
        <AutomationMasterControl available={data.liveAllowed} enabled={data.automationEnabled} effective={data.automationEffective} ownerOnly={data.automationOwnerOnly} ownerLast4={data.automationOwnerLast4}/>
        {editing ? (
          <>
            <div className="wa-bar">
              <Link to="/app/automations">← All automations</Link>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                {data.selected && (
                  <Link className="bc-button" to={`/app/automations?tab=logs&workflowId=${encodeURIComponent(data.selected.id)}`}>
                    View recipient logs
                  </Link>
                )}
                <span className={`wa-pill ${data.selected?.liveEnabledAt && !data.selected?.livePausedAt ? "wa-badge-live" : ""}`}>
                  {data.selected?.liveEnabledAt
                    ? data.selected.livePausedAt
                      ? "Live paused"
                      : data.automationEffective ? data.automationOwnerOnly ? "Owner test active" : "Live active" : "Started · master off"
                    : data.selected?.testEnabledAt
                      ? data.selected.testPausedAt
                        ? "Test paused"
                        : "Test active"
                      : "Draft"}
                </span>
              </div>
            </div>
            <h1>{data.selected ? "Edit automation" : "New automation"}</h1>
            <WorkflowEditor
              key={data.selected ? `${data.selected.id}:${data.selected.revision}` : `new:${data.preset?.key ?? "custom"}`}
              selected={data.selected}
              preset={data.preset}
              templates={data.templates}
            />
            {data.selected && (
              <ActivationControls
                id={data.selected.id}
                revision={data.selected.revision}
                testAllowed={data.testAllowed}
                testEnabled={Boolean(data.selected.testEnabledAt)}
                testPaused={Boolean(data.selected.testPausedAt)}
                windowOpen={data.testWindowOpen}
                liveAllowed={data.liveAllowed}
                automationEffective={data.automationEffective}
                ownerOnly={data.automationOwnerOnly}
                liveEnabled={Boolean(data.selected.liveEnabledAt)}
                livePaused={Boolean(data.selected.livePausedAt)}
              />
            )}
          </>
        ) : (
          <>
            {activeTab!=="logs" && <>
            <header>
              <h1>Automations</h1>
              <p>
                Shopify-native transactional, abandoned checkout, and retention workflows.{" "}
                {data.automationEffective ? data.automationOwnerOnly?"Owner-only utility testing enabled.":"Eligible customer sending enabled." : "Automatic sending is off."}
              </p>
            </header>

            <div className="wa-stats-grid" aria-label="Automation execution summary">
              <div className="wa-stat-card bc-velocity-tilt" onPointerMove={velocityTilt} onPointerLeave={resetMotion}><strong>{activeLiveCount}</strong><small>Started workflows</small></div>
              <div className="wa-stat-card bc-velocity-tilt" onPointerMove={velocityTilt} onPointerLeave={resetMotion}><strong>{pausedOrDraftCount}</strong><small>Draft / paused</small></div>
              <div className="wa-stat-card bc-velocity-tilt" onPointerMove={velocityTilt} onPointerLeave={resetMotion}><strong>{data.globalStats.queued}</strong><small>Queued</small></div>
              <div className="wa-stat-card bc-velocity-tilt" onPointerMove={velocityTilt} onPointerLeave={resetMotion}><strong>{data.globalStats.sent}</strong><small>Sent</small></div>
              <div className="wa-stat-card bc-velocity-tilt" onPointerMove={velocityTilt} onPointerLeave={resetMotion}><strong style={{ color: "var(--bc-success)" }}>{data.globalStats.delivered}</strong><small>Delivered</small></div>
              <div className="wa-stat-card bc-velocity-tilt" onPointerMove={velocityTilt} onPointerLeave={resetMotion}><strong>{data.globalStats.read}</strong><small>Read</small></div>
              <div className="wa-stat-card bc-velocity-tilt" onPointerMove={velocityTilt} onPointerLeave={resetMotion}><strong style={{ color: data.globalStats.skipped ? "var(--bc-warning)" : undefined }}>{data.globalStats.skipped}</strong><small>Skipped</small></div>
              <div className="wa-stat-card bc-velocity-tilt" onPointerMove={velocityTilt} onPointerLeave={resetMotion}><strong style={{ color: data.globalStats.failed ? "var(--bc-danger)" : undefined }}>{data.globalStats.failed}</strong><small>Failed / review</small></div>
            </div>
            </>}

            <div className="wa-bar">
              <AutomationTabs
                activeTab={activeTab === "logs" ? "logs" : activeTab === "events" ? "events" : "workflows"}
                workflowCount={data.drafts.length}
                onSelectTab={setTab}
              />
              <div className="wa-buttons">
                <Link className="bc-button bc-button-primary bc-magnetic" onPointerMove={magneticMove} onPointerLeave={resetMotion} to="/app/automations?new=1">
                  <span>+ New automation</span>
                </Link>
                <button
                  className="bc-button"
                  type="button"
                  aria-label="Refresh automations"
                  disabled={refresh.state !== "idle"}
                  onClick={() => refresh.revalidate()}
                >
                  ↻
                </button>
              </div>
            </div>

            {(rowAction.data?.error || rowAction.data?.success) && (
              <p role={rowAction.data.error ? "alert" : "status"} style={{ color: rowAction.data.error ? "var(--bc-danger)" : "var(--bc-success)" }}>
                {rowAction.data.error ?? rowAction.data.success}
              </p>
            )}

            {activeTab === "workflows" && (
              <>
                <div className="bc-library">
                <aside aria-label="Workflow folders" className="bc-shelf">
                  <div className="bc-shelf-title"><strong>Folders</strong><button type="button" aria-label="New folder" onClick={()=>setMode("create")}>＋ New</button></div>
                  {[{id:"",name:"All workflows"},{id:"unfiled",name:"Unfiled"},...folders].map(f=>(
                    <button type="button" key={f.id} aria-pressed={current===f.id} onClick={()=>chooseFolder(f.id)}>
                      <span>{f.name}</span><small>{data.drafts.filter(d=>!f.id || (owner.get(d.id)?.id ?? "unfiled")===f.id).length}</small>
                    </button>
                  ))}
                  {activeFolder && <div className="bc-shelf-title">
                    <button type="button" onClick={()=>setMode("rename")}>Rename</button>
                    <button type="button" onClick={()=>setMode("remove")}>Remove</button>
                  </div>}
                </aside>
                <div style={{minWidth:0}}>
                  {mode && <filing.Form key={mode+current} method="post" className="bc-filebar" onSubmit={()=>setMode("")}>
                    <input type="hidden" name="intent" value="folders"/>
                    <input type="hidden" name="version" value={version}/>
                    <input type="hidden" name="operation" value={mode}/>
                    <input type="hidden" name="folder" value={current}/>
                    {mode==="remove" ? <span>Remove “{activeFolder?.name}”? Workflows will return to Unfiled and keep their current status.</span>
                      : <label>{mode==="create" ? "New folder" : "Rename folder"} <input required maxLength={60} name="label" placeholder="Folder name" defaultValue={mode==="rename"?activeFolder?.name:""}/></label>}
                    <button disabled={busy} type="submit">{mode==="remove"?"Remove folder":"Save folder"}</button>
                    <button type="button" onClick={()=>setMode("")}>Cancel</button>
                  </filing.Form>}
                  <filing.Form method="post" className="bc-filebar" onSubmit={()=>{setPicked([]);setDestination("");}}>
                    <input type="hidden" name="intent" value="folders"/>
                    <input type="hidden" name="version" value={version}/>
                    <input type="hidden" name="operation" value="move"/>
                    {selectedIds.map(id=><input key={id} type="hidden" name="ids" value={id}/>)}
                    <input type="search" aria-label="Search workflows" placeholder="Search workflows" value={term} onChange={e=>{setTerm(e.target.value);setPicked([]);}} onKeyDown={e=>{if(e.key==="Enter")e.preventDefault();}}/>
                    <small aria-live="polite">{selectedIds.length} selected</small>
                    <select name="folder" value={destination} aria-label="Move to folder" onChange={e=>setDestination(e.target.value)}>
                      <option value="">Move to…</option>
                      {[...folders,{id:"unfiled",name:"Unfiled"}].filter(f=>f.id!==current).map(f=><option value={f.id} key={f.id}>{f.name}</option>)}
                    </select>
                    <button type="submit" disabled={busy || !destination || !selectedIds.length}>Move</button>
                  </filing.Form>
                <div className="wa-bar">
                  <div className="wa-tabs" role="group" aria-label="Filter by category">
                    {[
                      { value: "", label: "All" },
                      { value: "TRANSACTIONAL", label: "Transactional" },
                      { value: "ABANDONED_CHECKOUT", label: "Abandoned checkout" },
                      { value: "RETENTION", label: "Retention" },
                    ].map((cat) => (
                      <button
                        key={cat.label}
                        type="button"
                        aria-pressed={data.filters.category === cat.value}
                        onClick={() => {
                          const next = new URLSearchParams(params);
                          setPicked([]);
                          if (cat.value) next.set("category", cat.value);
                          else next.delete("category");
                          setParams(next);
                        }}
                      >
                        {cat.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="wa-table">
                  <table>
                    <thead>
                      <tr>
                        <th><input type="checkbox" aria-label="Select all visible workflows" disabled={!visibleDrafts.length || busy}
                          checked={!!visibleDrafts.length && selectedIds.length===visibleDrafts.length}
                          onChange={e=>setPicked(e.target.checked ? visibleDrafts.map(d=>d.id) : [])}/></th>
                        <th>Workflow</th>
                        <th>Trigger &amp; steps</th>
                        <th>Execution stats</th>
                        <th>Status</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleDrafts.map((d) => {
                        const editUrl = "/app/automations?id=" + encodeURIComponent(d.id);
                        const logUrl = "/app/automations?tab=logs&workflowId=" + encodeURIComponent(d.id);
                        const badge = statusBadge(d);
                        const cat = d.category || workflowCategoryForTrigger(d.trigger);
                        return (
                          <tr key={d.id}>
                            <td><input type="checkbox" disabled={busy} aria-label={"Select "+d.name} checked={picked.includes(d.id)}
                              onChange={e=>setPicked(e.target.checked ? [...picked,d.id] : picked.filter(id=>id!==d.id))}/></td>
                            <td>
                              <Link to={editUrl}>{d.name}</Link>
                              <div><small>{owner.get(d.id)?.name ?? "Unfiled"} · {CATEGORY_LABELS[cat] ?? cat} · Updated {indiaTime(d.updatedAt)}</small></div>
                            </td>
                            <td>
                              <strong>{triggerOptions.find((t) => t.value === d.trigger)?.label ?? d.trigger}</strong>
                              <div><small>{d.stepCount} {d.stepCount === 1 ? "message step" : "message steps"}</small></div>
                            </td>
                            <td>
                              <div className="wa-inline-stats">
                                <span>Queued <strong>{d.stats.queued}</strong></span>
                                <span>Sent <strong>{d.stats.sent}</strong></span>
                                <span>Delivered <strong>{d.stats.delivered}</strong></span>
                                <span>Read <strong>{d.stats.read}</strong></span>
                                {d.stats.skipped > 0 && <span style={{ color: "var(--bc-warning)" }}>Skipped <strong>{d.stats.skipped}</strong></span>}
                                {d.stats.cancelled > 0 && <span>Cancelled <strong>{d.stats.cancelled}</strong></span>}
                                {d.stats.failed > 0 && <span style={{ color: "var(--bc-danger)" }}>Failed <strong>{d.stats.failed}</strong></span>}
                                {d.stats.simulated > 0 && <span>Sim <strong>{d.stats.simulated}</strong></span>}
                              </div>
                            </td>
                            <td>
                              <span className={badge.cls}>{badge.label}</span>
                            </td>
                            <td>
                              <div className="wa-actions-cell">
                                <Link className="bc-button" to={editUrl}>Edit</Link>
                                <details className="bc-menu">
                                  <summary className="bc-button" aria-label={`More actions for ${d.name}`}>⋯</summary>
                                  <div className="bc-menu-list bc-origin-menu" role="menu">
                                    <Link className="bc-menu-item" to={logUrl} role="menuitem">Execution logs</Link>
                                    {data.liveAllowed && (
                                      <rowAction.Form method="post">
                                        <input type="hidden" name="id" value={d.id} />
                                        <input type="hidden" name="revision" value={d.revision} />
                                        <input type="hidden" name="returnTo" value="list" />
                                        <button
                                          type="submit"
                                          name="intent"
                                          value={d.liveEnabledAt ? "disable-live" : "enable-live"}
                                          className="bc-menu-item"
                                          role="menuitem"
                                          disabled={rowAction.state !== "idle"}
                                        >
                                          {d.liveEnabledAt ? "Stop live" : "Start live"}
                                        </button>
                                      </rowAction.Form>
                                    )}
                                    {data.liveAllowed && d.liveEnabledAt && (
                                      <rowAction.Form method="post">
                                        <input type="hidden" name="id" value={d.id} />
                                        <input type="hidden" name="revision" value={d.revision} />
                                        <button
                                          type="submit"
                                          name="intent"
                                          value={d.livePausedAt ? "resume-live" : "pause-live"}
                                          className="bc-menu-item"
                                          role="menuitem"
                                          disabled={rowAction.state !== "idle"}
                                        >
                                          {d.livePausedAt ? "Resume live" : "Pause live"}
                                        </button>
                                      </rowAction.Form>
                                    )}
                                    {data.testAllowed && d.testEnabledAt && !d.liveEnabledAt && (
                                      <rowAction.Form method="post">
                                        <input type="hidden" name="id" value={d.id} />
                                        <input type="hidden" name="revision" value={d.revision} />
                                        <button
                                          type="submit"
                                          name="intent"
                                          value={d.testPausedAt ? "resume-test" : "pause-test"}
                                          className="bc-menu-item"
                                          role="menuitem"
                                          disabled={rowAction.state !== "idle"}
                                        >
                                          {d.testPausedAt ? "Resume test" : "Pause test"}
                                        </button>
                                      </rowAction.Form>
                                    )}
                                    <rowAction.Form
                                      method="post"
                                      onSubmit={(e) => {
                                        if (!window.confirm(`Delete "${d.name}"? Queued jobs will be cancelled.`)) e.preventDefault();
                                      }}
                                    >
                                      <input type="hidden" name="id" value={d.id} />
                                      <button
                                        type="submit"
                                        name="intent"
                                        value="delete"
                                        className="bc-menu-item bc-menu-item-danger"
                                        role="menuitem"
                                        disabled={rowAction.state !== "idle"}
                                      >
                                        Delete
                                      </button>
                                    </rowAction.Form>
                                  </div>
                                </details>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                      {!visibleDrafts.length && (
                        <tr>
                          <td colSpan={6} className="wa-empty">
                            <strong>No automations in this view</strong>
                            <p>Check your filters or move workflows here from All workflows.</p>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                </div></div>
                {data.ownerTestAvailable && <section className="bc-log-card" style={{display:"grid",gap:8}}><strong>Owner-only utility test window</strong><small>Uses synthetic values and the server-configured personal number only. Marketing and real customer delivery remain disabled.</small><ownerTesting.Form method="post"><button className="bc-button" name="intent" value="owner-utility-test" disabled={ownerTesting.state!=="idle"}>Send next approved utility test</button></ownerTesting.Form>{ownerTesting.data?.success && <small role="status">{ownerTesting.data.success}</small>}{ownerTesting.data?.error && <small role="alert">{ownerTesting.data.error}</small>}</section>}
                {data.presetSetupAvailable && <section className="bc-log-card" style={{display:"grid",gap:8}}><strong>Standard workflow setup · {data.presetMappingStatus.filter(p=>p.ready).length}/13 templates ready</strong><small>Only current Meta-approved templates are mapped. Unapproved or incompatible templates remain pending. New workflows are created as drafts, never enabled automatically.</small><presetSetup.Form method="post"><button className="bc-button bc-button-primary" name="intent" value="setup-presets" disabled={presetSetup.state!=="idle"}>{presetSetup.state==="idle"?"Sync & map approved presets":"Checking Meta approvals…"}</button></presetSetup.Form>{presetSetup.data?.success && <small role="status">{presetSetup.data.success}</small>}{presetSetup.data?.error && <small role="alert">{presetSetup.data.error}</small>}{data.presetMappingStatus.filter(p=>!p.ready).map(p=><small key={p.name}>{p.name}: awaiting {p.missing.join(", ")}</small>)}</section>}
                <section className="wa-presets" aria-label="Quick-start workflow presets">
                  <strong style={{ fontSize: 13 }}>Quick-start presets:</strong>
                  {automationPresets.map((p) => (
                    <Link key={p.key} className="wa-preset-chip" to={`/app/automations?new=1&preset=${encodeURIComponent(p.key)}`}>
                      + {p.name}
                    </Link>
                  ))}
                </section>
              </>
            )}

            {activeTab === "logs" && (
              <>
                <ExecutionView/>
                <details open={data.olderJobsPage||!!data.filters.status||!!data.filters.workflowId&&!data.execution?.rows.length}>
                  <summary style={{cursor:"pointer",fontWeight:600}}>Detailed log · All recipients, checkouts and non-order events</summary>
                <Form method="get" className="bc-log-controls">
                  <input type="hidden" name="tab" value="logs" />
                  <label>
                    Workflow
                    <select className="bc-input" name="workflowId" defaultValue={data.filters.workflowId}>
                      <option value="">All workflows</option>
                      {data.drafts.map((d) => (
                        <option key={d.id} value={d.id}>{d.name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Status
                    <select className="bc-input" name="status" defaultValue={data.filters.status}>
                      <option value="">All statuses</option>
                      {["QUEUED", "PROCESSING", "SENT", "FAILED", "SKIPPED", "CANCELLED", "NEEDS_REVIEW", "SIMULATED"].map((s) => (
                        <option key={s} value={s}>{formatAutomationStatus(s)}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Mode
                    <select className="bc-input" name="mode" defaultValue={data.filters.mode}>
                      <option value="">All modes</option>
                      <option value="LIVE">Live</option>
                      <option value="TEST">Simulation (Test)</option>
                    </select>
                  </label>
                  <label>
                    Search recipient or order
                    <input className="bc-input bc-search-expand" type="search" name="q" defaultValue={data.filters.q} placeholder="Phone, name, order ID" />
                  </label>
                  <button className="bc-button bc-button-primary" type="submit">Apply</button>
                  <Link className="bc-button" to="/app/automations?tab=logs">Clear</Link>
                </Form>

                <div className="wa-table">
                  <table>
                    <thead>
                      <tr>
                        <th>Scheduled / updated</th>
                        <th>Workflow &amp; step</th>
                        <th>Recipient</th>
                        <th>Subject / trigger</th>
                        <th>Status &amp; delivery</th>
                        <th>Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.jobs.map((job) => (
                        <tr key={job.id}>
                          <td>
                            <div>{indiaTime(job.dueAt)}</div>
                            <small>{job.mode} · {job.attempts} attempt(s)</small>
                          </td>
                          <td>
                            <strong>{job.workflowName}</strong>
                            <div><small>Step {job.stepIndex + 1} · {job.templateName}</small></div>
                          </td>
                          <td>
                            <strong>{job.recipientName || "—"}</strong>
                            <div><small>{job.recipientPhone || "Verified at send time"}</small></div>
                          </td>
                          <td>
                            <div>{triggerOptions.find((t) => t.value === job.trigger)?.label ?? job.trigger}</div>
                            <small>{job.orderId ? job.orderId.split("/").pop() : job.checkoutId ? "Checkout " + job.checkoutId.split("/").pop()?.slice(0, 10) : job.customerId ? "Customer " + job.customerId.split("/").pop() : "—"}</small>
                          </td>
                          <td>
                            <span
                              className={`wa-pill ${
                                job.deliveryStatus === "READ" || job.deliveryStatus === "DELIVERED" || job.status === "SENT"
                                  ? "wa-badge-live"
                                  : job.status === "FAILED" || job.deliveryStatus === "FAILED"
                                    ? "wa-badge-danger"
                                    : job.status === "SKIPPED" || job.status === "QUEUED"
                                      ? "wa-badge-warn"
                                      : ""
                              }`}
                            >
                              {job.deliveryStatus
                                ? `${formatAutomationStatus(job.status)} · ${formatAutomationStatus(job.deliveryStatus)}`
                                : formatAutomationStatus(job.status)}
                            </span>
                          </td>
                          <td>
                            {(() => {
                              const detail = job.providerError || job.reason;
                              if (!detail) return <small style={{ color: "var(--bc-muted)" }}>—</small>;
                              if (detail.length > 44 || job.providerError || job.status === "SKIPPED" || job.status === "FAILED") {
                                return (
                                  <details className="bc-err-details">
                                    <summary style={{ color: job.providerError ? "var(--bc-danger)" : "var(--bc-warning)" }}>
                                      {detail.length > 44 ? `${detail.slice(0, 44)}…` : detail}
                                    </summary>
                                    <p>{detail}</p>
                                  </details>
                                );
                              }
                              return <small style={{ color: "var(--bc-muted)" }}>{detail}</small>;
                            })()}
                          </td>
                        </tr>
                      ))}
                      {!data.jobs.length && (
                        <tr>
                          <td colSpan={6} className="wa-empty">
                            <strong>No recipient execution logs match these filters</strong>
                            <p>Scheduled, simulated, and live automation executions appear here.</p>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                {(data.olderJobsPage || data.nextLogsUrl) && (
                  <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                    {data.olderJobsPage && <Link className="bc-button" to={data.latestLogsUrl}>Latest records</Link>}
                    {data.nextLogsUrl && <Link className="bc-button" to={data.nextLogsUrl}>Older records</Link>}
                  </div>
                )}
                </details>
              </>
            )}

            {activeTab === "events" && (
              <>
                <section className="bc-log-card" style={{ justifyContent: "space-between" }}>
                  <div>
                    <h2 style={{ fontSize: 16, margin: 0 }}>Shopify-native abandoned checkouts</h2>
                    <small>
                      Populated from native Shopify <code>checkouts/create</code>, <code>checkouts/update</code> webhooks and Admin GraphQL <code>abandonedCheckouts</code>.
                      Third-party checkout apps only appear here if they sync uncompleted checkouts back to Shopify.
                    </small>
                  </div>
                  <checkoutSync.Form method="post">
                    <button
                      type="submit"
                      name="intent"
                      value="sync-abandoned-checkouts"
                      aria-busy={checkoutSync.state !== "idle"}
                      className="bc-button bc-button-primary bc-progress-button"
                      disabled={checkoutSync.state !== "idle"}
                    >
                      {checkoutSync.state === "idle" ? "Sync Shopify checkouts" : "Syncing…"}
                    </button>
                  </checkoutSync.Form>
                </section>
                {checkoutSync.data?.success && <p role="status" style={{ color: "var(--bc-success)" }}>{checkoutSync.data.success}</p>}
                {checkoutSync.data?.error && <p role="alert" style={{ color: "var(--bc-danger)" }}>{checkoutSync.data.error}</p>}

                <div className="wa-table">
                  <table>
                    <thead>
                      <tr>
                        <th>Abandoned (IST)</th>
                        <th>Customer</th>
                        <th>Cart total</th>
                        <th>Recovery URL</th>
                        <th>State</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.abandonedCheckouts.map((c) => (
                        <tr key={c.id}>
                          <td>{indiaTime(c.abandonedAt)}</td>
                          <td>
                            <strong>{c.customerName || "Guest checkout"}</strong>
                            <div><small>{c.maskedPhone || "No phone"}</small></div>
                          </td>
                          <td>{c.currencyCode} {c.totalPrice.toFixed(2)}</td>
                          <td><small>{c.hasRecoveryUrl ? "Available" : "Restricted / unavailable"}</small></td>
                          <td>
                            <span className={`wa-pill ${c.completedAt ? "wa-badge-live" : ""}`}>
                              {c.completedAt ? "Purchased" : "Abandoned"}
                            </span>
                          </td>
                        </tr>
                      ))}
                      {!data.abandonedCheckouts.length && (
                        <tr>
                          <td colSpan={5} className="wa-empty">
                            <strong>No Shopify abandoned checkouts captured yet</strong>
                            <p>Run Sync Shopify checkouts or enable native Shopify checkout webhooks in Settings.</p>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                <section className="bc-log-card" style={{ display: "grid", gap: 8 }}>
                  <h2 style={{ fontSize: 16, margin: 0 }}>Recent Shopify lifecycle receipts</h2>
                  <small>Authenticated webhook deliveries (IDs and lifecycle status only; no customer PII stored in receipts).</small>
                  {data.receipts.map((r) => (
                    <div key={r.id} style={{ borderTop: "1px solid var(--bc-border)", paddingTop: 8, display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                      <span>
                        <strong>{r.trigger ?? r.topic}</strong> · {r.shipmentStatus ?? r.reportedStatus ?? "No status"}
                        {r.hasTracking ? " · Tracking present" : ""}
                      </span>
                      <small>{indiaTime(r.receivedAt)}</small>
                    </div>
                  ))}
                  {!data.receipts.length && <p>No Shopify lifecycle events received yet.</p>}
                </section>
              </>
            )}
          </>
        )}
      </section>
    </s-page>
  );
}
