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

const syncTime=Math.floor(now/(5*60000))*5*60000;
const syncEnv={...live,BOWCHIKA_SYNC_ENABLED:"true",WHATSAPP_EMERGENCY_STOP:"true"};
await enqueueScheduled(syncEnv,syncTime);
const syncJob=sent.at(-1);assert.equal(syncJob.kind,"sync");
let syncRuns=0;
await consumeScheduled(syncEnv,[message(syncJob)],run,()=>{},syncTime,undefined,async()=>{syncRuns++;return{processed:1,dueCount:1}});
assert.equal(syncRuns,1);assert.equal(runs,1);assert.equal(sent.at(-1).kind,"sync");assert.equal(sent.at(-1).hop,1);
await consumeScheduled({...syncEnv,BOWCHIKA_SYNC_ENABLED:"false"},[message(syncJob)],run,()=>{},syncTime,undefined,async()=>{syncRuns++;return{processed:1,dueCount:1}});
assert.equal(syncRuns,1);
console.log("Scheduler incremental sync is separately gated and never invokes the sending callback.");

const before=sent.length;await enqueueScheduled({...env,BOWCHIKA_SYNC_ENABLED:"true"},syncTime,false);assert.equal(sent.length,before+1);assert.equal(sent.at(-1).kind,"sync");

const automationEnv={...live,BOWCHIKA_AUTOMATIONS_ENABLED:"true"};
await enqueueScheduled(automationEnv,now);const autoJob=sent.at(-1);assert.equal(autoJob.kind,"automation");let autoRuns=0;let hopsSeen=[];
await consumeScheduled(automationEnv,[message(autoJob)],run,()=>{},now,undefined,undefined,async(job)=>{autoRuns++;hopsSeen.push(job.hop);return{processed:1,dueCount:1}});
assert.equal(autoRuns,1);assert.equal(hopsSeen[0],0);assert.equal(sent.at(-1).hop,1);
await consumeScheduled(automationEnv,[message(sent.at(-1))],run,()=>{},now,undefined,undefined,async(job)=>{autoRuns++;hopsSeen.push(job.hop);return{processed:1,dueCount:0}});
assert.equal(autoRuns,2);assert.equal(hopsSeen[1],1);assert.equal(runs,1);
await consumeScheduled({...automationEnv,WHATSAPP_EMERGENCY_STOP:"true"},[message(autoJob)],run,()=>{},now,undefined,undefined,async()=>{autoRuns++;return{processed:1,dueCount:0}});assert.equal(autoRuns,2);

const testEnv={...env,BOWCHIKA_AUTOMATION_TEST_ENABLED:"true"};const n=sent.length;await enqueueScheduled(testEnv,now,false);assert.equal(sent.length,n+1);const testJob=sent.at(-1);assert.equal(testJob.kind,"automation-test");let testRuns=0;
await consumeScheduled(testEnv,[message(testJob)],run,()=>{},now,undefined,undefined,undefined,async()=>{testRuns++;return{processed:1,dueCount:0}});assert.equal(testRuns,1);assert.equal(runs,1);
await consumeScheduled({...testEnv,WHATSAPP_EMERGENCY_STOP:"false"},[message(testJob)],run,()=>{},now,undefined,undefined,undefined,async()=>{testRuns++;return{processed:1,dueCount:0}});assert.equal(testRuns,1);
