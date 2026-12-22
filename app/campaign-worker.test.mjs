// These tests must run against an isolated CI database and never contact Meta.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const shop = "worker-test-" + randomUUID().replaceAll("-", "") + ".myshopify.com";
Object.assign(process.env, {
  WHATSAPP_SHOP_DOMAIN: shop,
  WHATSAPP_PHONE_NUMBER_ID: "123456789012345",
  WHATSAPP_ACCESS_TOKEN: "fake-ci-token-not-a-real-credential",
  WHATSAPP_CAMPAIGN_SENDING_ENABLED: "true",
  WHATSAPP_INBOX_SENDING_ENABLED: "false",
  WHATSAPP_EMERGENCY_STOP: "false",
  WHATSAPP_TEST_SENDING_ENABLED: "false",
  WHATSAPP_LIVE_SENDING_ENABLED: "false",
  CAMPAIGN_WORKER_SECRET: "fake-ci-worker-secret-longer-than-32-characters",
});

const originalFetch = globalThis.fetch;
let mock = async () => { throw new Error("Unexpected provider call"); };
let calls = [];
globalThis.fetch = async (url, init) => {
  assert.equal(new URL(String(url)).hostname, "graph.facebook.com");
  const payload = JSON.parse(String(init.body));
  calls.push(payload.to);
  return mock(payload);
};
const [{ action }, { default: prisma }] = await Promise.all([
  import("./routes/api.campaign-worker.tsx"),
  import("./db.server.ts"),
]);
const accepted = () => Response.json({ messages: [{ id: "wamid.mock." + randomUUID() }] });
const run = async (campaignId, batchLimit) => {
  const response = await action({ request: new Request("https://test.invalid/api/campaign-worker", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.CAMPAIGN_WORKER_SECRET, "Content-Type": "application/json" },
    body: JSON.stringify({ campaignId, batchLimit }),
  }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
};
const createCampaign = async (name, recipients = 1, consent = true) => {
  const people = [];
  for (let i = 0; i < recipients; i++) {
    const phone = "+1555" + String(Math.floor(Math.random() * 10000000)).padStart(7, "0");
    const customer = await prisma.shopifyCustomerMirror.create({ data: {
      id: "local-customer-" + randomUUID(), shop, phone,
      whatsappOptIn: consent, whatsappConsentState: consent ? "SUBSCRIBED" : "NOT_SUBSCRIBED",
    } });
    people.push({ shop, customerId: customer.id, phoneNumber: phone });
  }
  return prisma.whatsAppCampaign.create({ data: {
    shop, name, templateId: "local-template", templateName: "local_test",
    templateLanguage: "en_US", templateComponents: JSON.stringify([{ type: "BODY", text: "CI only." }]),
    status: "QUEUED", audienceCount: recipients, recipients: { create: people },
  }, include: { recipients: true } });
};
const read = (id) => prisma.whatsAppCampaign.findUniqueOrThrow({ where: { id }, include: { recipients: true } });
try {
  await prisma.whatsAppDeliverySettings.create({ data: { shop, masterEnabled: true, campaignEnabled: true, inboxEnabled: false } });

  // Cloudflare wake credentials are production-host-only and cannot override
  // the master/channel controls. The old source becomes a harmless no-op.
  const previousRender=process.env.RENDER;
  try {
    process.env.RENDER="true";
    process.env.CAMPAIGN_WAKE_SECRET="fake-cloudflare-wake-credential-32-characters";
    const invoke=(secret,cloudflare)=>action({request:new Request("https://test.invalid/api/campaign-worker",{
      method:"POST",headers:{Authorization:"Bearer "+secret,...(cloudflare?{"X-Bowchika-Wake":"cloudflare"}:{})}
    })});
    await prisma.whatsAppDeliverySettings.update({where:{shop},data:{campaignEnabled:false}});
    assert.equal((await invoke("wrong",true)).status,404);
    assert.equal((await (await invoke(process.env.CAMPAIGN_WORKER_SECRET,false)).json()).owner,"cloudflare");
    assert.equal((await (await invoke(process.env.CAMPAIGN_WAKE_SECRET,true)).json()).disabled,true);
    assert.equal((await prisma.whatsAppDeliverySettings.findUniqueOrThrow({where:{shop}})).lastWorkerResult,"DISABLED");
    assert.equal(calls.length,0);
    process.env.BOWCHIKA_DEV_SHOP=shop;
    assert.equal((await invoke(process.env.CAMPAIGN_WAKE_SECRET,true)).status,404);
    delete process.env.BOWCHIKA_DEV_SHOP;
  }finally{
    delete process.env.CAMPAIGN_WAKE_SECRET;
    if(previousRender===undefined)delete process.env.RENDER;else process.env.RENDER=previousRender;
    await prisma.whatsAppDeliverySettings.update({where:{shop},data:{campaignEnabled:true}});
  }

  const {campaignReports}=await import("./campaign-report.server.ts");
  const incomplete=await createCampaign("Missing variable");
  await prisma.whatsAppCampaign.update({where:{id:incomplete.id},data:{templateComponents:JSON.stringify([{type:"BODY",text:"Hello {{1}}"}])}});
  await run(incomplete.id);
  assert.equal((await read(incomplete.id)).recipients[0].status,"SKIPPED");
  assert.equal((await campaignReports(shop,[incomplete.id])).get(incomplete.id).counts.SKIPPED,1);
  const bulk=await prisma.whatsAppCampaign.create({data:{
    shop,name:"100 attempted sends",templateId:"mock",templateName:"mock",templateLanguage:"en",templateComponents:"[]",status:"COMPLETED",audienceCount:100
  }});
  const rows=Array.from({length:100},(_,i)=>({campaignId:bulk.id,shop,phoneNumber:"+9190000000"+String(i).padStart(2,"0"),
    whatsappMessageId:"test-"+bulk.id+"-"+i,status:i<10?"READ":i<50?"DELIVERED":i<95?"FAILED":"SENT",sentAt:new Date()}));
  await prisma.whatsAppCampaignRecipient.createMany({data:rows});
  await prisma.whatsAppDeliveryPrice.createMany({data:rows.slice(0,50).map(r=>({shop,whatsappMessageId:r.whatsappMessageId,category:"marketing",units:8631,deliveredAt:new Date()}))});
  const report=(await campaignReports(shop,[bulk.id])).get(bulk.id);
  assert.deepEqual([report.sent,report.delivered,report.counts.READ,report.counts.FAILED,report.paid],[100,50,10,45,50]);
  assert.match(report.spend,/43.16/);
  assert.equal((await campaignReports("another.myshopify.com",[bulk.id])).get(bulk.id).paid,0);
  // Keep the first provider request in flight while a second worker attempts the same campaign.
  const concurrent = await createCampaign("Concurrent worker");
  let entered, release;
  const inFlight = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  mock = async () => { entered(); await hold; return accepted(); };
  const first = run(concurrent.id);
  try {
    await Promise.race([inFlight, first.then(() => { throw new Error("Worker finished without dispatching"); })]);
    await run(concurrent.id);
    assert.equal(calls.length, 1);
  } finally {
    release();
    await first;
  }
  assert.equal((await read(concurrent.id)).status, "COMPLETED");
  assert.equal((await read(concurrent.id)).recipients[0].attempts, 1);

  calls = [];
  const paused = await createCampaign("Pause during in-flight send", 2);
  mock = async () => {
    await prisma.whatsAppCampaign.update({ where: { id: paused.id }, data: { status: "PAUSED" } });
    return accepted();
  };
  await run(paused.id);
  let result = await read(paused.id);
  assert.equal(result.status, "PAUSED");
  assert.equal(calls.length, 1);
  assert.deepEqual(result.recipients.map(r => r.status).sort(), ["QUEUED", "SENT"]);
  await run(paused.id);
  assert.equal(calls.length, 1);
  await prisma.whatsAppCampaign.update({ where: { id: paused.id }, data: { status: "QUEUED" } });
  mock = async () => accepted();
  await run(paused.id);
  assert.equal(calls.length, 2);
  assert.equal(new Set(calls).size, 2);
  assert.equal((await read(paused.id)).status, "COMPLETED");

  calls = [];
  const retry = await createCampaign("Explicit throttle");
  mock = async () => Response.json({ error: { code: 130429, message: "Mock rate limit" } }, { status: 429 });
  await run(retry.id);
  result = await read(retry.id);
  assert.equal(result.recipients[0].status, "QUEUED");
  assert.ok(result.recipients[0].nextAttemptAt > new Date());
  assert.equal(result.recipients[0].attempts, 1);
  await run(retry.id);
  assert.equal(calls.length, 1);
  await prisma.whatsAppCampaignRecipient.update({ where: { id: retry.recipients[0].id }, data: { nextAttemptAt: new Date(0) } });
  mock = async () => accepted();
  await run(retry.id);
  result = await read(retry.id);
  assert.equal(calls.length, 2);
  assert.equal(result.recipients[0].attempts, 2);
  assert.equal(result.status, "COMPLETED");

  calls = [];
  const uncertain = await createCampaign("Uncertain response");
  mock = async () => Response.json({ error: { code: 2, message: "Mock uncertain outcome" } }, { status: 500 });
  await run(uncertain.id);
  result = await read(uncertain.id);
  assert.equal(result.status, "NEEDS_REVIEW");
  assert.equal(result.recipients[0].status, "NEEDS_REVIEW");
  await run(uncertain.id);
  assert.equal(calls.length, 1);

  calls = [];
  const missingPhone=await createCampaign("Removed customer phone");
  await prisma.shopifyCustomerMirror.update({where:{id:missingPhone.recipients[0].customerId},data:{phone:null}});
  await run(missingPhone.id);
  assert.equal((await read(missingPhone.id)).recipients[0].status,"SKIPPED");
  assert.equal(calls.length,0);

  calls = [];
  mock = async () => accepted();
  const unsubscribed = await createCampaign("No consent required", 1, false);
  await run(unsubscribed.id);
  assert.equal((await read(unsubscribed.id)).recipients[0].status, "SENT");
  assert.equal(calls.length, 1);

  calls = [];
  const stopped = await createCampaign("STOP suppressed", 1, true);
  await prisma.whatsAppContactSuppression.create({ data: { shop, phoneNumber: stopped.recipients[0].phoneNumber, reason: "OPT_OUT_KEYWORD" } });
  await run(stopped.id);
  assert.equal((await read(stopped.id)).recipients[0].status, "SKIPPED");
  assert.equal(calls.length, 0);
  await prisma.whatsAppContactSuppression.deleteMany({ where: { shop } });
  const ownership=await createCampaign("Sender ownership",2);
  calls=[];
  process.env.BOWCHIKA_SENDER_ENGINE="cloudflare";
  try{
    await run(ownership.id,1);
    assert.equal(calls.length,0);
    await prisma.whatsAppDeliverySettings.update({where:{shop},data:{senderEngine:"cloudflare"}});
    mock=async()=>accepted();
    await run(ownership.id,1);
    assert.equal(calls.length,1);
    assert.deepEqual((await read(ownership.id)).recipients.map(r=>r.status).sort(),["QUEUED","SENT"]);
  }finally{
    delete process.env.BOWCHIKA_SENDER_ENGINE;
    await prisma.whatsAppDeliverySettings.update({where:{shop},data:{senderEngine:"render"}});
  }
  console.log("Passed isolated concurrent dispatch, pause/resume, backoff, uncertainty, consent, engine ownership and batch limit tests. No external messages sent.");
} finally {
  globalThis.fetch = originalFetch;
  await prisma.whatsAppDeliveryPrice.deleteMany({where:{shop}});
  await prisma.whatsAppCampaign.deleteMany({ where: { shop } });
  await prisma.whatsAppMessageStatusEvent.deleteMany({ where: { shop } });
  await prisma.whatsAppConversation.deleteMany({ where: { shop } });
  await prisma.shopifyCustomerMirror.deleteMany({ where: { shop } });
  await prisma.whatsAppDeliverySettings.deleteMany({ where: { shop } });
  await prisma.$disconnect();
}
