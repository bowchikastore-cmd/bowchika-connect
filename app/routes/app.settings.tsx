import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getWhatsAppDeliverySettings } from "../whatsapp.server";
import { usePreferences } from "../theme-provider";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const {session}=await authenticate.admin(request);
  const delivery=await getWhatsAppDeliverySettings(prisma,session.shop);
  return {delivery};
};

export const action = async ({request}: ActionFunctionArgs) => {
  const {session}=await authenticate.admin(request);
  const current=await getWhatsAppDeliverySettings(prisma,session.shop);
  if(!current.configured) return Response.json({error:"WhatsApp is not configured for this shop."},{status:403});
  const form=await request.formData();
  const key=String(form.get("key")??"");
  const value=String(form.get("enabled")??"");
  if (!["masterEnabled","campaignEnabled","inboxEnabled"].includes(key) || !["true","false"].includes(value)) return Response.json({error:"Invalid switch."},{status:400});
  const data = key==="masterEnabled" ? {masterEnabled:value==="true"} : key==="campaignEnabled" ? {campaignEnabled:value==="true"} : {inboxEnabled:value==="true"};
  await prisma.whatsAppDeliverySettings.upsert({where:{shop:session.shop},create:{shop:session.shop,...data},update:data});
  return Response.json({success:"Sending preference saved."});
};

export default function SettingsPage() {
  const { theme, density, setTheme, setDensity } = usePreferences();
  const {delivery}=useLoaderData<typeof loader>();
  const fetcher=useFetcher<{success?:string;error?:string}>();
  const switches=[
    {key:"masterEnabled",label:"All WhatsApp sending",enabled:delivery.masterPreference,description:"Emergency pause for campaigns, inbox and test sends. Inbound webhooks remain active."},
    {key:"campaignEnabled",label:"Campaign sending",enabled:delivery.campaignPreference,description:"Allow due campaigns and queued recipients to be processed in the background."},
    {key:"inboxEnabled",label:"Inbox live sending",enabled:delivery.inboxPreference,description:"Allow live customer replies and new chats. Allow-listed test mode remains separate."},
  ];

  return (
    <s-page inlineSize="large" heading="Settings">
      <section className="bc-settings" aria-labelledby="settings-heading">
        <div>
          <h1 id="settings-heading" style={{ fontSize: 24, margin: "0 0 6px" }}>Settings</h1>
          <p style={{ color: "var(--bc-muted)", margin: 0 }}>Manage WhatsApp delivery and personalize your workspace.</p>
        </div>

        <section className="bc-settings-group" aria-labelledby="delivery-heading">
          <div><h2 id="delivery-heading" style={{fontSize:16,margin:0}}>WhatsApp delivery</h2><p style={{color:"var(--bc-muted)",fontSize:13}}>Saved for this store. No server redeploy required. Turning sending back on can resume previously queued or due campaigns. In-flight requests may finish after turning off.</p></div>
          {delivery.emergencyStopped && <p role="alert">The server emergency stop is active; outbound sending is blocked.</p>}
          {!delivery.configured && <p role="alert">WhatsApp is not configured for this store.</p>}
          {switches.map(item=><div key={item.key} style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:16,padding:"12px 0",borderBottom:"1px solid var(--bc-border)"}}>
            <div><strong>{item.label}</strong><p style={{fontSize:12,color:"var(--bc-muted)",margin:"4px 0"}}>{item.description}</p></div>
            <fetcher.Form method="post"><input type="hidden" name="key" value={item.key}/><input type="hidden" name="enabled" value={String(!item.enabled)}/><button type="submit" role="switch" aria-label={item.label} aria-checked={item.enabled} className="bc-button" disabled={!delivery.configured||fetcher.state!=="idle"} style={{minWidth:76,background:item.enabled?"#067647":"var(--bc-surface-muted)",color:item.enabled?"white":"var(--bc-text)"}}>{item.enabled?"ON":"OFF"}</button></fetcher.Form>
          </div>)}
          <p role="status" style={{fontSize:13}}>Effective state: Campaigns {delivery.campaign?"ON":"OFF"} · Inbox {delivery.inbox?"ON":"OFF"}</p>
          {fetcher.data?.success && <p role="status">{fetcher.data.success}</p>}
          {fetcher.data?.error && <p role="alert">{fetcher.data.error}</p>}
          <p style={{fontSize:12,color:"var(--bc-muted)"}}>Last worker contact: {delivery.lastWorkerAt ? new Date(delivery.lastWorkerAt).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"}) : "Not recorded yet"}. The scheduler must be running to process campaigns when the browser is closed.</p>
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