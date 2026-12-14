import assert from "node:assert/strict";
import {enqueueScheduled,consumeScheduled} from "./scheduler.ts";
const sent=[];const events=[];const queue={send:async job=>sent.push(job)};const now=Date.now();
const env={BOWCHIKA_JOB_QUEUE:queue,BOWCHIKA_SCHEDULER_MODE:"probe",WHATSAPP_EMERGENCY_STOP:"true"};
await enqueueScheduled(env,now);assert.equal(sent[0].kind,"probe");
let acks=0,retries=0,runs=0;
const message=body=>({body,ack(){acks++},retry(){retries++}});
const run=async()=>{runs++;return{processed:1,dueCount:1}};
await consumeScheduled(env,[message(sent[0]),message({v:1,kind:"campaign",scheduledAt:now,hop:0})],run,e=>events.push(e),now);
assert.equal(acks,2);assert.equal(runs,0);assert.equal(events.length,1);
let probeAcks=0, probeRetries=0, verified=0;
const probeMessage={body:sent[0],ack(){probeAcks++},retry(){probeRetries++}};
await consumeScheduled(env,[probeMessage],run,()=>{},now,async job=>{
  assert.equal(job.kind,"probe");assert.equal(probeAcks,0);verified++;
});
assert.equal(verified,1);assert.equal(probeAcks,1);assert.equal(probeRetries,0);
await consumeScheduled(env,[probeMessage],run,()=>{},now,async()=>{throw Error("probe write failed")});
assert.equal(probeAcks,1);assert.equal(probeRetries,1);assert.equal(runs,0);

const live={...env,BOWCHIKA_SCHEDULER_MODE:"dispatch",BOWCHIKA_SENDER_ENGINE:"cloudflare",WHATSAPP_EMERGENCY_STOP:"false",CAMPAIGN_WORKER_SECRET:"x".repeat(32)};
await enqueueScheduled(live,now);const tick=sent.at(-1);assert.equal(tick.kind,"campaign");
await consumeScheduled(live,[message(tick)],run,()=>{},now);assert.equal(runs,1);assert.equal(sent.at(-1).hop,1);
await consumeScheduled(live,[message({...tick,scheduledAt:now-31*60_000})],run,()=>{},now);assert.equal(runs,1);
await consumeScheduled(live,[message(tick)],async()=>{throw Error("test")},()=>{},now);assert.equal(retries,1);
await consumeScheduled({...live,WHATSAPP_EMERGENCY_STOP:"true"},[message(tick)],run,()=>{},now);assert.equal(runs,1);
console.log("Passed scheduler probe, hard stop, bounded continuation, expiry and failure retry tests.");
