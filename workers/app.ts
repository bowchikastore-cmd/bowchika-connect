import { createRequestHandler, type ServerBuild } from "react-router";
import type { withRequestPrisma } from "../app/db.server";
import type { recordDevSchedulerProbe } from "../app/entry.server";
import * as build from "../build/server/index.js";
import { enqueueScheduled, consumeScheduled, type SchedulerEnv } from "./scheduler";

const serverBuild = build as unknown as ServerBuild;
const handleRequest = createRequestHandler(serverBuild);
const runtime = serverBuild.entry.module as ServerBuild["entry"]["module"] & {
  withRequestPrisma: typeof withRequestPrisma;
  recordDevSchedulerProbe: typeof recordDevSchedulerProbe;
};

type Bindings = SchedulerEnv & { HYPERDRIVE?: { connectionString: string }; SHOPIFY_APP_URL?:string; BOWCHIKA_DEV_SHOP?:string };

// Finite acceptance window: do not keep waking the free-tier Neon compute.
const probeUntil = Date.parse("2026-12-14T15:00:00Z");

export default {
  fetch(request: Request, env: Bindings) {
    return runtime.withRequestPrisma(env.HYPERDRIVE?.connectionString, () => handleRequest(request));
  },
  async scheduled(controller: {scheduledTime:number}, env:Bindings){
    if (env.BOWCHIKA_SCHEDULER_MODE === "probe" && controller.scheduledTime >= probeUntil) return;
    await enqueueScheduled(env,controller.scheduledTime);
  },
  async queue(batch:{messages:{body:unknown;ack():void;retry(options?:{delaySeconds:number}):void}[]},env:Bindings){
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
      if (job.scheduledAt >= probeUntil) return;
      if (env.BOWCHIKA_DEV_SHOP !== "bowchika-connect-dev.myshopify.com"
        || env.SHOPIFY_APP_URL !== "https://bowchika-connect-dev.bowchika-global.workers.dev"
        || env.WHATSAPP_EMERGENCY_STOP !== "true"
        || !env.HYPERDRIVE) throw new Error("Unsafe Dev probe environment");
      await runtime.recordDevSchedulerProbe(env.HYPERDRIVE.connectionString,job.scheduledAt);
    });
  },
};
