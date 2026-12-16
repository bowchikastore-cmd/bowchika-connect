import assert from "node:assert/strict";
import scheduler,{wake} from "./live-scheduler.mjs";
const env={CAMPAIGN_WAKE_SECRET:"fake-test-secret-over-32-characters"};
assert.equal(scheduler.fetch().status,404);
await assert.rejects(wake({},()=>{throw Error("must not fetch")}));
let calls=0;
const stopped=await wake(env,async(url,init)=>{
  calls++;assert.equal(url,"https://bowchika-connect.onrender.com/api/campaign-worker");
  assert.equal(init.redirect,"error");assert.equal(init.headers["X-Bowchika-Wake"],"cloudflare");
  assert.equal(init.headers.Authorization,"Bearer "+env.CAMPAIGN_WAKE_SECRET);
  return Response.json({ok:true,disabled:true,processed:0,dueCount:0});
});
assert.equal(stopped.disabled,true);assert.equal(calls,1);
calls=0;
await wake(env,async()=>{calls++;return Response.json({ok:true,processed:100,dueCount:100});});
assert.equal(calls,2);
await assert.rejects(wake(env,async()=>new Response("no",{status:404})));
console.log("Live wake tests passed. No network requests or messages sent.");
