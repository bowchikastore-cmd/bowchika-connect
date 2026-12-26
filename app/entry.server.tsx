import {runOwnerUtilityCheck} from "./whatsapp.server";
import { simulateScheduledCampaign } from "./dev-campaign-probe.server";
// Use the Web Streams renderer on both Node and Workers.
import * as serverRenderer from "react-dom/server.browser";
import { ServerRouter, type EntryContext } from "react-router";
import { isbot } from "isbot";
import { addDocumentResponseHeaders } from "./shopify.server";
import { getRequestPrisma, withRequestPrisma } from "./db.server";
import { processDueTestJobs } from "./automation-test-engine.server";
import { planRetentionJobsForShop } from "./retention-automation.server";

export const streamTimeout = 5000;

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  reactRouterContext: EntryContext
) {
  addDocumentResponseHeaders(request, responseHeaders);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), streamTimeout + 1000);
  try {
    const render = (serverRenderer as typeof serverRenderer & {
      renderToReadableStream: (
        element: React.ReactNode, options: { signal: AbortSignal; onError(error: unknown): void }
      ) => Promise<ReadableStream & { allReady: Promise<void> }>;
    }).renderToReadableStream;
    const stream = await render(
      <ServerRouter context={reactRouterContext} url={request.url} />,
      {
        signal: controller.signal,
        onError(error) {
          responseStatusCode = 500;
          console.error(error);
        },
      }
    );
    void stream.allReady.then(() => clearTimeout(timeout), () => clearTimeout(timeout));
    if (isbot(request.headers.get("user-agent") ?? "")) await stream.allReady;
    responseHeaders.set("Content-Type", "text/html");
    return new Response(stream, { status: responseStatusCode, headers: responseHeaders });
  } catch (error) {
    clearTimeout(timeout);
    throw error;
  }
}

export { withRequestPrisma };

// Hosted Dev only. This verifies the actual request-scoped Prisma/Hyperdrive
// path and records one monotonic, synthetic heartbeat in an isolated schema.
export async function recordDevSchedulerProbe(connectionString: string, scheduledAt: number) {
  let stage = "client";
  try {
    await withRequestPrisma(connectionString, async () => {
      const client = getRequestPrisma();
      stage = "transaction";
      await client.$transaction(async (tx) => {
        stage = "identity";
      const rows = await tx.$queryRaw<Array<{ database_name: string; role_name: string }>>`SELECT current_database()::text AS database_name, current_user::text AS role_name`;
      if (rows[0]?.database_name !== "bowchika_cloudflare_smoke" || rows[0]?.role_name !== "bowchika_cloudflare_dashboard") {
        throw new Error("Unexpected Dev database identity");
      }
      stage = "write";
      await tx.$executeRaw`
        INSERT INTO connect_dev_probe.heartbeat (id, scheduled_at, received_at)
        VALUES ('scheduler', ${new Date(scheduledAt)}, now())
        ON CONFLICT (id) DO UPDATE SET scheduled_at = EXCLUDED.scheduled_at, received_at = EXCLUDED.received_at
        WHERE connect_dev_probe.heartbeat.scheduled_at < EXCLUDED.scheduled_at
      `;
      stage = "automation";
      await processDueTestJobs(tx,"bowchika-connect-dev.myshopify.com",new Date(),10);
      stage = "campaign";
      await simulateScheduledCampaign(tx, new Date());
      });
      stage = "owner-utility";
      await runOwnerUtilityCheck(client);
      if (process.env.BOWCHIKA_AUTOMATION_TEST_ENABLED === "true") {
        stage = "retention-test";
        await planRetentionJobsForShop(client, "bowchika-connect-dev.myshopify.com", "TEST", new Date());
      }
    });
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && /^[A-Z0-9_]{1,24}$/.test(error.code) ? error.code : "unknown";
    console.log(JSON.stringify({event:"connect.scheduler.probe.diagnostic",stage,code}));
    throw error;
  }
}

export {syncInBackground} from "./owner-feed.server";

// Read-only production preflight: validate actual Hyperdrive identity and the
// existing offline session without printing or refreshing any credential.
export async function verifyProductionDatabase(connectionString:string){
  await withRequestPrisma(connectionString,async()=>{
    const client=getRequestPrisma();
    const rows=await client.$queryRaw<Array<{database_name:string;role_name:string}>>`SELECT current_database()::text AS database_name,current_user::text AS role_name`;
    if(rows[0]?.database_name!=="neondb" || rows[0]?.role_name!=="connect_cloudflare_runtime")throw new Error("Unexpected production database identity");
    const session=await client.session.findFirst({where:{shop:"2dcdue-dq.myshopify.com",isOnline:false},select:{id:true}});
    if(!session)throw new Error("Production offline session missing");
    await client.whatsAppDeliverySettings.findUnique({where:{shop:"2dcdue-dq.myshopify.com"},select:{senderEngine:true}});
  });
}

import { runScheduledShopifySync as syncShopify } from "./shopify-sync.server";
import { checkPresetApprovals } from "./automation-setup.server";
import { ownerTestsAllowed, runNextOwnerUtilityTest } from "./automation-owner-test.server";
export async function runScheduledShopifySync(shop:string,now=new Date()){
  const result=await syncShopify(shop,now);
  // The setup check never sends WhatsApp messages. It is gated separately.
  await checkPresetApprovals(getRequestPrisma(),shop,now).catch(()=>console.warn("connect.preset.approvals.pending"));
  if (ownerTestsAllowed(shop,now)) await runNextOwnerUtilityTest(getRequestPrisma(),shop,now).catch(()=>console.warn("connect.owner.test.check_failed"));
  return result;
}

import {runScheduledLiveAutomation as runScheduledLive} from "./automation-delivery.server";
export async function runScheduledLiveAutomation(shop:string,options?:{evaluateRetention?:boolean}){return runScheduledLive(getRequestPrisma(),shop,options);}

// Dedicated checkout consumer; no direct provider send path.
export { withCheckoutQueue } from "./checkout-webhook-queue.server";
import { decodeCheckoutEnvelope } from "./checkout-webhook-queue.server";
import { captureAndPlanLiveEvent, liveAutomationAllowed, productionLifecycleAllowed } from "./automation-test-engine.server";
import { captureLifecycleReceipt } from "./shopify-lifecycle.server";
import { upsertAbandonedCheckoutAndPlan } from "./abandoned-checkout.server";
export async function processQueuedCheckout(body: unknown) {
  const event = decodeCheckoutEnvelope(body);
  if (!productionLifecycleAllowed(event.shop)) throw new Error("Unsafe checkout queue environment");
  const db = getRequestPrisma();
  // The receipt and its planning changes commit atomically. A queue redelivery
  // must not reschedule jobs if its original delivery already committed.
  if (await db.shopifyLifecycleReceipt.findUnique({
    where: { shop_deliveryId: { shop: event.shop, deliveryId: event.receipt.deliveryId } },
    select: { id: true },
  })) return;
  if (event.mode === "LIVE" && liveAutomationAllowed(event.shop)) {
    await captureAndPlanLiveEvent(db, event.shop, event.receipt, { checkoutSnapshot: event.snapshot });
  } else {
    await db.$transaction(async tx => {
      await captureLifecycleReceipt(tx, event.shop, event.receipt);
      await upsertAbandonedCheckoutAndPlan(tx, event.shop, event.snapshot, null, event.receipt.triggeredAt ?? new Date());
    });
  }
}
