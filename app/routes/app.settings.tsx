import {releaseWindow,checkRelease} from "../release-check.server";
import {indiaTime} from "../india-time";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useState } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import {productionLifecycleAllowed, liveAutomationAllowed} from "../automation-test-engine.server";
import { normalizeOrderPhoneCandidate } from "../automation-context";
import { recordTransactionalPermission, revokeTransactionalPermission } from "../automation-permission.server";
import { changeAutomationControl } from "../automation-control.server";
import prisma from "../db.server";
import { getWhatsAppDeliverySettings } from "../whatsapp.server";
import { usePreferences } from "../theme-provider";
import { useActionToast } from "../Toast";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const {session}=await authenticate.admin(request);
  const delivery=await getWhatsAppDeliverySettings(prisma,session.shop);
  const probe = process.env.BOWCHIKA_SCHEDULER_MODE === "probe" &&
    session.shop === "bowchika-connect-dev.myshopify.com" && delivery.emergencyStopped;
  const heartbeat = probe ? await prisma.$queryRaw<Array<{received_at: Date}>>`SELECT received_at FROM connect_dev_probe.heartbeat WHERE id='scheduler'` : [];
  return {delivery, ownerCheck:releaseWindow(session.shop), probe,liveCapture:productionLifecycleAllowed(session.shop),automationAvailable:liveAutomationAllowed(session.shop), lastProbe: heartbeat[0]?.received_at ?? null,
    until: probe ? Number(process.env.BOWCHIKA_DEV_PROBE_UNTIL || 0) : 0};
};

export const action = async ({request}: ActionFunctionArgs) => {
  const {session,admin}=await authenticate.admin(request);
  const form=await request.formData();
  if (form.get("intent") === "owner-check") {
    try { return Response.json(await checkRelease(session.shop)); }
    catch { return Response.json({error:"Check the owner message log. No automatic retry."},{status:409}); }
  }
  if (form.get("intent") === "record-transactional-permission" || form.get("intent") === "revoke-transactional-permission") {
    const rawPhone = String(form.get("phoneNumber") ?? "");
    const phoneNumber = normalizeOrderPhoneCandidate(rawPhone, "IN", "INR");
    if (!phoneNumber) return Response.json({error:"Enter a valid WhatsApp phone number (e.g. +919876543210)."},{status:400});
    if (form.get("intent") === "record-transactional-permission") {
      if (form.get("confirmed") !== "yes") return Response.json({error:"Confirm that the recipient explicitly opted in to order updates on WhatsApp."},{status:400});
      await recordTransactionalPermission(prisma, {
        shop: session.shop,
        phoneNumber,
        source: "MERCHANT_VERIFIED_CONSENT",
        evidence: "settings:explicit_order_permission",
      });
      return Response.json({success:`Order-update permission saved for ••••${phoneNumber.slice(-4)}. Marketing consent remains separate.`});
    }
    await revokeTransactionalPermission(prisma, {
      shop: session.shop,
      phoneNumber,
      source: "MERCHANT_REVOKED_CONSENT",
      evidence: "settings:revoked",
    });
    return Response.json({success:`Order-update permission revoked for ••••${phoneNumber.slice(-4)}.`});
  }
  if (form.get("intent") === "register-dev-events"||form.get("intent")==="register-live-events") {
    const live=form.get("intent")==="register-live-events";
    const origin = live?"https://bowchika-connect-live.bowchika-global.workers.dev":"https://bowchika-connect-dev.bowchika-global.workers.dev";
    if (live?!productionLifecycleAllowed(session.shop):(session.shop !== "bowchika-connect-dev.myshopify.com" || session.shop !== process.env.BOWCHIKA_DEV_SHOP ||
      process.env.SHOPIFY_APP_URL !== origin || process.env.BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED !== "true" ||
      process.env.WHATSAPP_EMERGENCY_STOP !== "true" || process.env.BOWCHIKA_SCHEDULER_MODE !== "probe"))
      return Response.json({error:"Wrong store or capture disabled."},{status:403});
    const uri = origin + "/webhooks/shopify/lifecycle";
    const topics = live
      ? ["ORDERS_CREATE","ORDERS_PAID","ORDERS_CANCELLED","FULFILLMENTS_CREATE","FULFILLMENTS_UPDATE","FULFILLMENT_EVENTS_CREATE"]
      : ["ORDERS_CREATE","ORDERS_PAID","ORDERS_CANCELLED","FULFILLMENTS_CREATE","FULFILLMENTS_UPDATE","FULFILLMENT_EVENTS_CREATE","CHECKOUTS_CREATE","CHECKOUTS_UPDATE"];
    const existing = await admin.graphql(`#graphql
      query DevSubscriptions($uri:String!) { webhookSubscriptions(first: 50, uri:$uri) { nodes { topic uri } } }`,
      {variables:{uri}});
    const {data} = await existing.json();
    if (!data?.webhookSubscriptions) return Response.json({error:"Unable to check Dev subscriptions."},{status:502});
    const missing = topics.filter(topic=>!data.webhookSubscriptions.nodes.some((n:{topic:string;uri:string})=>n.topic===topic && n.uri===uri));
    const failed:string[]=[];
    for (const topic of missing) {
      try {
        const response = await admin.graphql(`#graphql
          mutation DevSubscription($topic:WebhookSubscriptionTopic!, $input:WebhookSubscriptionInput!) {
            webhookSubscriptionCreate(topic:$topic,webhookSubscription:$input) {
              webhookSubscription { id } userErrors { field message }
            }
          }`,{variables:{topic,input:{uri,format:"JSON"}}});
        const result = await response.json();
        if (!result.data?.webhookSubscriptionCreate?.webhookSubscription?.id) failed.push(topic);
      } catch { failed.push(topic); }
    }
    return Response.json(failed.length ? {error:"Check subscriptions for " + failed.join(", ") + (failed.some(t => t.startsWith("FULFILLMENT")) ? " (ensure fulfillment access is granted above)." : "")} :
      {success:"Order and fulfillment event subscriptions registered. Registration does not enable any workflow."});
  }
  const current=await getWhatsAppDeliverySettings(prisma,session.shop);
  if(!current.configured) return Response.json({error:"WhatsApp is not configured for this shop."},{status:403});
  const key=String(form.get("key")??"");
  const value=String(form.get("enabled")??"");
  if (!["masterEnabled","campaignEnabled","inboxEnabled","automationEnabled"].includes(key) || !["true","false"].includes(value)) return Response.json({error:"Invalid switch."},{status:400});
  if (key==="automationEnabled") {
    if (value==="true" && !liveAutomationAllowed(session.shop)) return Response.json({error:"Automation sending is unavailable for this store."},{status:403});
    try {
      const success=await changeAutomationControl(prisma,session.shop,"master",value==="true");
      return Response.json({success});
    } catch(error) {
      return Response.json({error:error instanceof Error?error.message:"Unable to save automation preference."},{status:409});
    }
  }
  const data = key==="masterEnabled" ? {masterEnabled:value==="true"} : key==="campaignEnabled" ? {campaignEnabled:value==="true"} : {inboxEnabled:value==="true"};
  await prisma.whatsAppDeliverySettings.upsert({where:{shop:session.shop},create:{shop:session.shop,...data},update:data});
  return Response.json({success:"Sending preference saved."});
};

export default function SettingsPage() {
  const { theme, density, setTheme, setDensity } = usePreferences();
  const {delivery,ownerCheck,probe,liveCapture,automationAvailable,lastProbe,until}=useLoaderData<typeof loader>();
  const fetcher=useFetcher<{success?:string;error?:string}>();
  const bridge=useAppBridge();
  const [scopeStatus,setScopeStatus]=useState("");
  const [scopeBusy,setScopeBusy]=useState(false);
  useActionToast(fetcher.data);
  useActionToast(scopeStatus ? { success: scopeStatus } : null);
  const fetcherBusy = fetcher.state !== "idle";
  const pendingKey = String(fetcher.formData?.get("key") ?? "");
  const pendingIntent = String(fetcher.formData?.get("intent") ?? "");
  async function requestFulfillmentScope(){
    setScopeBusy(true);
    try {
      const scopes=(bridge as unknown as {scopes:{query:()=>Promise<{granted:string[]}>;request:(scopes:string[])=>Promise<{result:string;detail:{granted:string[]}}>}}).scopes;
      const current=await scopes.query();
      if(current.granted.includes("read_fulfillments")) {setScopeStatus("Fulfillment access granted. Register Shopify order webhooks below.");return;}
      const response=await scopes.request(["read_fulfillments"]);
      setScopeStatus(response.detail.granted.includes("read_fulfillments")?"Fulfillment access granted. Register Shopify order webhooks below.":"Fulfillment access was not granted. No workflow was enabled.");
    } catch { setScopeStatus("Unable to request fulfillment access. Reopen Bowchika Connect and try again."); }
    finally {setScopeBusy(false);}
  }
  const switches=[
    {key:"masterEnabled",label:"All WhatsApp sending",enabled:delivery.masterPreference,description:"Emergency pause for campaigns, inbox, automations and test sends. Inbound webhooks remain active."},
    {key:"campaignEnabled",label:"Campaign sending",enabled:delivery.campaignPreference,description:"Allow due campaigns and queued recipients to be processed in the background."},
    {key:"inboxEnabled",label:"Inbox live sending",enabled:delivery.inboxPreference,description:"Allow live customer replies and new chats. Allow-listed test mode remains separate."},
    {key:"automationEnabled",label:"Automation sending",enabled:delivery.automationPreference,description:"Pause all started workflows without changing individual workflow settings. Held jobs may resume when switched on."},
  ];

  return (
    <s-page inlineSize="large" heading="Settings">
      <section className="bc-settings" aria-labelledby="settings-heading">
        <div>
          <h1 id="settings-heading" style={{ fontSize: 24, margin: "0 0 6px" }}>Settings</h1>
          <p style={{ color: "var(--bc-muted)", margin: 0 }}>Manage WhatsApp delivery and personalize your workspace.</p>
        </div>

        <section className="bc-settings-group" aria-labelledby="delivery-heading">
          <div><h2 id="delivery-heading" style={{fontSize:16,margin:0}}>WhatsApp delivery</h2><p style={{color:"var(--bc-muted)",fontSize:13}}>Saved for this store. No server redeploy required. Turning sending back on can resume previously queued campaigns or automation jobs. In-flight requests may finish after turning off.</p></div>
          {delivery.emergencyStopped && <p style={{color:"var(--bc-text)"}} role="alert">The server emergency stop is active; outbound sending is blocked.</p>}
          {!delivery.configured && <p style={{color:"var(--bc-text)"}} role="alert">WhatsApp is not configured for this store.</p>}
          {switches.map(item => {
            const switching = fetcherBusy && pendingKey === item.key;
            return (
              <div key={item.key} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, padding: "12px 0", borderBottom: "1px solid var(--bc-border)" }}>
                <div><strong>{item.label}</strong><p style={{ fontSize: 12, color: "var(--bc-muted)", margin: "4px 0" }}>{item.description}</p></div>
                <fetcher.Form method="post">
                  <input type="hidden" name="key" value={item.key} />
                  <input type="hidden" name="enabled" value={String(!item.enabled)} />
                  <button
                    type="submit"
                    role="switch"
                    aria-label={item.label}
                    aria-checked={item.enabled}
                    aria-busy={switching}
                    data-loading={switching ? "true" : undefined}
                    className="bc-button bc-squash-switch bc-progress-button"
                    disabled={!delivery.configured || fetcherBusy || (item.key === "automationEnabled" && !item.enabled && (!automationAvailable || (delivery.automationOwnerOnly && !delivery.automationOwnerLast4)))}
                  >
                    <span className="bc-switch-track" aria-hidden="true"><span /></span>
                    <span>{switching ? "Saving…" : item.enabled ? "ON" : "OFF"}</span>
                  </button>
                </fetcher.Form>
              </div>
            );
          })}
          <p role="status" style={{ fontSize: 13, color: "var(--bc-text)" }}>Effective state: Campaigns {delivery.campaign ? "ON" : "OFF"} · Inbox {delivery.inbox ? "ON" : "OFF"} · Automations {automationAvailable && delivery.automation ? "ON" : "OFF"}</p>
          {fetcher.data?.success && <p role="status" style={{ color: "var(--bc-success)" }}>{fetcher.data.success}</p>}
          {fetcher.data?.error && <p style={{ color: "var(--bc-danger)" }} role="alert">{fetcher.data.error}</p>}
          {ownerCheck && delivery.master && !delivery.campaignPreference && !delivery.inboxPreference &&
            <fetcher.Form method="post"><button className="bc-button bc-progress-button" name="intent" value="owner-check" aria-busy={fetcherBusy && pendingIntent === "owner-check"} disabled={fetcherBusy}>{fetcherBusy && pendingIntent === "owner-check" ? "Sending utility test…" : "Send one utility test to verified owner"}</button></fetcher.Form>}
          {liveCapture && <div style={{ display: "grid", gap: 10 }}>
            <p style={{ fontSize: 13, color: "var(--bc-muted)", margin: 0 }}>Shopify lifecycle capture is separate from automatic sending. Grant read-only fulfillment access, then register webhooks to verify shipping and delivery events.</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <button type="button" className="bc-button bc-progress-button" aria-busy={scopeBusy} onClick={requestFulfillmentScope} disabled={scopeBusy}>{scopeBusy ? "Checking fulfillment access…" : "Grant fulfillment access"}</button>
              <fetcher.Form method="post"><button className="bc-button bc-button-primary bc-progress-button" name="intent" value="register-live-events" aria-busy={fetcherBusy && pendingIntent === "register-live-events"} disabled={fetcherBusy}>{fetcherBusy && pendingIntent === "register-live-events" ? "Registering webhooks…" : "Register Shopify order webhooks"}</button></fetcher.Form>
            </div>
            {scopeStatus && <p role="status" style={{ margin: 0 }}>{scopeStatus}</p>}
            <fetcher.Form method="post" style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <input name="phoneNumber" type="tel" placeholder="+919876543210" aria-label="Phone for order update permission" className="bc-input" style={{ maxWidth: 190 }} />
              <label style={{ fontSize: 12, color: "var(--bc-muted)", display: "flex", alignItems: "center", gap: 6 }}>
                <input type="checkbox" name="confirmed" value="yes" />
                Recipient opted into order updates on WhatsApp
              </label>
              <button className="bc-button bc-progress-button" name="intent" value="record-transactional-permission" aria-busy={fetcherBusy && pendingIntent === "record-transactional-permission"} disabled={fetcherBusy}>
                {fetcherBusy && pendingIntent === "record-transactional-permission" ? "Saving permission…" : "Save order permission"}
              </button>
            </fetcher.Form>
          </div>}
          {probe && <fetcher.Form method="post"><button className="bc-button bc-progress-button" name="intent" value="register-dev-events" aria-busy={fetcherBusy && pendingIntent === "register-dev-events"} disabled={fetcherBusy}>{fetcherBusy && pendingIntent === "register-dev-events" ? "Registering Dev events…" : "Register Dev order and fulfilment webhooks"}</button></fetcher.Form>}
          <p style={{fontSize:12,color:"var(--bc-muted)"}}>{probe ? <span>Cloudflare Dev scheduler · Simulation only · Last check-in {lastProbe ? indiaTime(lastProbe) : "pending"} · Test window ends {indiaTime(new Date(until))}. No messages are sent.</span> : <span>Last worker contact: {delivery.lastWorkerAt ? indiaTime(delivery.lastWorkerAt) : "Not recorded yet"}. The scheduler must be running to process campaigns when the browser is closed.</span>}</p>
        </section>
        <section className="bc-settings-group" aria-labelledby="appearance-heading">
          <div>
            <h2 id="appearance-heading" style={{ fontSize: 16, margin: 0 }}>Appearance</h2>
            <p style={{ color: "var(--bc-muted)", fontSize: 13, margin: "5px 0 0" }}>Applies across the app and is saved in this browser.</p>
          </div>
          <div className="bc-settings-choice-row" role="group" aria-label="Theme">
            <button type="button" className="bc-setting-choice" aria-pressed={theme === "light"} onClick={() => setTheme("light")}>Light</button>
            <button type="button" className="bc-setting-choice" aria-pressed={theme === "dark"} onClick={() => setTheme("dark")}>Dark</button>
          </div>
        </section>

        <section className="bc-settings-group" aria-labelledby="density-heading">
          <div>
            <h2 id="density-heading" style={{ fontSize: 16, margin: 0 }}>Interface spacing</h2>
            <p style={{ color: "var(--bc-muted)", fontSize: 13, margin: "5px 0 0" }}>Choose comfortable or compact spacing for cards and controls.</p>
          </div>
          <div className="bc-settings-choice-row" role="group" aria-label="Interface spacing">
            <button type="button" className="bc-setting-choice" aria-pressed={density === "comfortable"} onClick={() => setDensity("comfortable")}>Comfortable</button>
            <button type="button" className="bc-setting-choice" aria-pressed={density === "compact"} onClick={() => setDensity("compact")}>Compact</button>
          </div>
        </section>
      </section>
    </s-page>
  );
}
