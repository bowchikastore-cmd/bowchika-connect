import { createRequestHandler, type ServerBuild } from "react-router";
import type { withRequestPrisma } from "../app/db.server";
import type { verifyProductionDatabase, recordDevSchedulerProbe } from "../app/entry.server";
import * as build from "../build/server/index.js";
import { CHECKOUT_QUEUE_NAME, checkoutErrorCode, type CheckoutQueueWriter } from "../app/checkout-webhook-queue.server";
import type { withCheckoutQueue } from "../app/checkout-webhook-queue.server";
import { enqueueScheduled, consumeScheduled, type SchedulerEnv } from "./scheduler";

const serverBuild = build as unknown as ServerBuild;
const handleRequest = createRequestHandler(serverBuild);
const runtime = serverBuild.entry.module as ServerBuild["entry"]["module"] & {
  withCheckoutQueue: typeof withCheckoutQueue;
  processQueuedCheckout: (body: unknown) => Promise<void>;
  syncInBackground: (destination:string, source:string)=>Promise<void>;
  withRequestPrisma: typeof withRequestPrisma;
  recordDevSchedulerProbe: typeof recordDevSchedulerProbe;
  verifyProductionDatabase: typeof verifyProductionDatabase;
  runScheduledShopifySync: (shop:string)=>Promise<{processed:number;dueCount:number;disabled?:boolean}>;
  runScheduledLiveAutomation: (shop:string,options?:{evaluateRetention?:boolean})=>Promise<{processed:number;dueCount:number;disabled?:boolean}>;
};

type Bindings = SchedulerEnv & { BOWCHIKA_CHECKOUT_QUEUE?: CheckoutQueueWriter; OWNER_FEED?: { connectionString: string }; WHATSAPP_TEST_SENDING_ENABLED?:string; WHATSAPP_CAMPAIGN_SENDING_ENABLED?:string; WHATSAPP_INBOX_SENDING_ENABLED?:string; HYPERDRIVE?: { connectionString: string }; SHOPIFY_APP_URL?:string; BOWCHIKA_DEV_SHOP?:string; BOWCHIKA_DEV_PROBE_UNTIL?:string; BOWCHIKA_DEV_RELEASE?:string; BOWCHIKA_PROD_SHOP?:string; BOWCHIKA_PROD_RELEASE?:string; BOWCHIKA_PROD_PREFLIGHT_UNTIL?:string; SHOPIFY_API_SECRET?:string; META_APP_SECRET?:string; WHATSAPP_ACCESS_TOKEN?:string; WHATSAPP_WEBHOOK_VERIFY_TOKEN?:string };

// Finite acceptance window supplied by the hosted Dev build. Invalid/missing values fail closed.
const isProbeOpen = (env: Bindings, at: number) => {
  const until = Number(env.BOWCHIKA_DEV_PROBE_UNTIL ?? "0");
  return Number.isSafeInteger(until) && at < until;
};
const isIsolatedDev = (env: Bindings) =>
  env.BOWCHIKA_DEV_SHOP === "bowchika-connect-dev.myshopify.com"
  && env.SHOPIFY_APP_URL === "https://bowchika-connect-dev.bowchika-global.workers.dev"
  && (env.WHATSAPP_EMERGENCY_STOP === "true" ||
      (env.WHATSAPP_EMERGENCY_STOP === "false" && env.WHATSAPP_TEST_SENDING_ENABLED === "true" &&
       env.WHATSAPP_CAMPAIGN_SENDING_ENABLED === "false" && env.WHATSAPP_INBOX_SENDING_ENABLED === "false" &&
       env.BOWCHIKA_SCHEDULER_MODE === "probe"));

const isProduction = (env:Bindings) => env.BOWCHIKA_PROD_SHOP==="2dcdue-dq.myshopify.com" && env.SHOPIFY_APP_URL==="https://bowchika-connect-live.bowchika-global.workers.dev" && !env.BOWCHIKA_DEV_SHOP;
const credentialsReady = (env:Bindings) => Boolean(env.SHOPIFY_API_SECRET && env.META_APP_SECRET && env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_WEBHOOK_VERIFY_TOKEN && (env.CAMPAIGN_WORKER_SECRET?.length??0)>=32);
function launchPage(request:Request,env:Bindings):Response|null {
  const url=new URL(request.url);
  if(url.pathname!=="/" || !["GET","HEAD"].includes(request.method))return null;
  // Keep the local preview\u0027s SSR smoke path; hosted Workers use the cheap launch page.
  if(env.BOWCHIKA_DEV_RELEASE==="local")return null;
  const expected=env.BOWCHIKA_DEV_SHOP??"2dcdue-dq.myshopify.com";
  if(url.searchParams.get("shop")===expected)return Response.redirect(new URL("/app"+url.search,url),302);
  // The root is not a public app or login form. The actual app is authenticated in Shopify.
  const store=env.BOWCHIKA_DEV_SHOP?"bowchika-connect-dev":"2dcdue-dq";
  const body='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Bowchika Connect</title><style>body{margin:0;display:grid;min-height:100vh;place-items:center;background:#151619;color:#f2f3f4;font:16px system-ui}main{max-width:400px;padding:32px}a{display:inline-block;padding:11px 18px;background:#345d49;color:white;border-radius:8px;text-decoration:none}p{color:#b9c0c5;line-height:1.5}</style><main><h1>Bowchika Connect</h1><p>Open your Shopify admin to manage customers, campaigns, and conversations securely.</p><a href="https://admin.shopify.com/store/'+store+'/apps/bowchika-connect/app">Open Shopify app</a></main></html>';
  return new Response(request.method==="HEAD"?null:body,{headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'","X-Content-Type-Options":"nosniff"}});
}

export default {
  fetch(request: Request, env: Bindings) {
    const launch=launchPage(request,env);
    if(launch)return launch;
    if(new URL(request.url).pathname==="/_connect/live-health"){
      if(!isProduction(env))return new Response("Not found",{status:404});
      if(request.method!=="GET")return new Response("Method not allowed",{status:405});
      return Response.json({release:env.BOWCHIKA_PROD_RELEASE??"unknown",databaseBound:Boolean(env.HYPERDRIVE),queueBound:Boolean(env.BOWCHIKA_JOB_QUEUE),credentialsReady:credentialsReady(env),sendingDisabled:env.WHATSAPP_EMERGENCY_STOP==="true"},{headers:{"Cache-Control":"no-store"}});
    }
    // Non-sensitive, bounded readiness evidence; no database or provider access.
    if (new URL(request.url).pathname === "/_connect/dev-health") {
      if (!isIsolatedDev(env)) return new Response("Not found",{status:404});
      if (request.method !== "GET") return new Response("Method not allowed",{status:405});
      return Response.json({
        release: env.BOWCHIKA_DEV_RELEASE ?? "unknown",
        databaseBound: Boolean(env.HYPERDRIVE),
        queueBound: Boolean(env.BOWCHIKA_JOB_QUEUE),
        schedulerProbe: env.BOWCHIKA_SCHEDULER_MODE === "probe",
        probeWindowOpen: isProbeOpen(env, Date.now()),
        sendingDisabled: env.WHATSAPP_EMERGENCY_STOP === "true",
      }, {headers:{"Cache-Control":"no-store"}});
    }
    if(env.BOWCHIKA_PROD_SHOP && (!isProduction(env) || !credentialsReady(env) || !env.HYPERDRIVE))return new Response("Production configuration incomplete",{status:503});
    const checkoutIngress = new URL(request.url).pathname === "/webhooks/shopify/lifecycle" &&
      ["checkouts/create","checkouts/update"].includes((request.headers.get("X-Shopify-Topic") ?? "").toLowerCase());
    return runtime.withRequestPrisma(env.HYPERDRIVE?.connectionString, () =>
      checkoutIngress && isProduction(env)
        ? runtime.withCheckoutQueue(env.BOWCHIKA_CHECKOUT_QUEUE, () => handleRequest(request))
        : handleRequest(request), isIsolatedDev(env) ? env.OWNER_FEED?.connectionString : undefined);
  },
  async scheduled(controller: {scheduledTime:number}, env:Bindings){
    if(isProduction(env) && env.WHATSAPP_EMERGENCY_STOP==="true" && env.HYPERDRIVE &&
       Date.now()<Number(env.BOWCHIKA_PROD_PREFLIGHT_UNTIL??"0") && new Date(controller.scheduledTime).getUTCMinutes()%5===0){
      try {
        await runtime.verifyProductionDatabase(env.HYPERDRIVE.connectionString);
        console.log("connect.production.db.ready");
      } catch {
        console.error("connect.production.db.failed");
      }
    }
    if(env.BOWCHIKA_PROD_SHOP && (!isProduction(env) || !credentialsReady(env) || !env.HYPERDRIVE))return;
    // This job has no send path. Keep it independent of the bounded campaign simulation.
    if(isIsolatedDev(env) && env.OWNER_FEED && env.HYPERDRIVE &&
      (isProbeOpen(env,controller.scheduledTime) || new Date(controller.scheduledTime).getUTCMinutes()%10===0)) {
      try {
        await runtime.syncInBackground(env.HYPERDRIVE.connectionString,env.OWNER_FEED.connectionString);
        console.log("connect.owner.sync.ok");
      } catch(error) {
        const code = error && typeof error==="object" && "code" in error ? String(error.code) : "";
        console.error("connect.owner.sync.failed", /^[A-Z0-9]{1,12}$/.test(code)?code:"unknown");
      }
    }
    if (env.BOWCHIKA_SCHEDULER_MODE === "probe" && !isIsolatedDev(env)) return;
    await enqueueScheduled(env,controller.scheduledTime,isProbeOpen(env,controller.scheduledTime)&&isProbeOpen(env,Date.now()));
  },
  async queue(batch:{queue?:string;messages:{body:unknown;ack():void;retry(options?:{delaySeconds:number}):void}[]},env:Bindings){
    if (batch.queue === CHECKOUT_QUEUE_NAME) {
      for (const message of batch.messages) {
        try {
          if (!isProduction(env) || !credentialsReady(env) || !env.HYPERDRIVE) throw new Error("Unsafe checkout queue environment");
          await runtime.withRequestPrisma(env.HYPERDRIVE.connectionString, () => runtime.processQueuedCheckout(message.body));
          message.ack();
        } catch (error) {
          console.error(JSON.stringify({event:"connect.checkout.consumer.failed",code:checkoutErrorCode(error)}));
          message.retry({delaySeconds: 30});
        }
      }
      return;
    }
    await consumeScheduled(env,batch.messages,async()=>{
      if(!env.HYPERDRIVE||!env.SHOPIFY_APP_URL||!env.CAMPAIGN_WORKER_SECRET)throw new Error("Missing dispatch configuration");
      const url=new URL("/api/campaign-worker",env.SHOPIFY_APP_URL);
      if(url.protocol!=="https:")throw new Error("Invalid app origin");
      const request=new Request(url,{method:"POST",headers:{Authorization:"Bearer "+env.CAMPAIGN_WORKER_SECRET,"Content-Type":"application/json"},body:JSON.stringify({batchLimit:1})});
      const response=await runtime.withRequestPrisma(env.HYPERDRIVE.connectionString,()=>handleRequest(request));
      if(!response.ok)throw new Error("Campaign worker did not complete");
      const result=await response.json() as {ok?:boolean;processed?:number;dueCount?:number;disabled?:boolean};
      if(result.ok!==true)throw new Error("Invalid campaign worker result");
      return {processed:Number(result.processed??0),dueCount:Number(result.dueCount??0),disabled:result.disabled};
    },event=>console.log(JSON.stringify(event)),Date.now(),async job=>{
      if (!isProbeOpen(env,job.scheduledAt) || !isProbeOpen(env,Date.now())) throw new Error("Dev probe window closed");
      if (!isIsolatedDev(env) || !env.HYPERDRIVE) throw new Error("Unsafe Dev probe environment");
      await runtime.recordDevSchedulerProbe(env.HYPERDRIVE.connectionString,job.scheduledAt);
    },async()=>{
      if(!isProduction(env)||!credentialsReady(env)||!env.HYPERDRIVE||!env.BOWCHIKA_PROD_SHOP)throw new Error("Unsafe scheduled sync environment");
      return runtime.withRequestPrisma(env.HYPERDRIVE.connectionString,()=>runtime.runScheduledShopifySync(env.BOWCHIKA_PROD_SHOP!));
    },async(job)=>{
      if(!isProduction(env)||!credentialsReady(env)||!env.HYPERDRIVE||!env.BOWCHIKA_PROD_SHOP||env.BOWCHIKA_AUTOMATIONS_ENABLED!=="true")throw new Error("Unsafe live automation environment");
      return runtime.withRequestPrisma(env.HYPERDRIVE.connectionString,()=>runtime.runScheduledLiveAutomation(env.BOWCHIKA_PROD_SHOP!,{evaluateRetention:job.hop===0}));
    });
  },
};
