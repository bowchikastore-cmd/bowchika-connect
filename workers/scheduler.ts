// Durable schedules remain in PostgreSQL; the queue carries bounded wake-ups,
// never customer data or long-term schedules. This module can be tested without
// contacting Shopify, Neon or Meta.
export type SchedulerJob = {v:1;kind:"probe"|"campaign"|"sync"|"automation"|"automation-test";scheduledAt:number;hop:number};
export type SchedulerEnv = {
  BOWCHIKA_SCHEDULER_MODE?:string;
  BOWCHIKA_SYNC_ENABLED?:string;
  BOWCHIKA_AUTOMATIONS_ENABLED?:string;
  BOWCHIKA_AUTOMATION_TEST_ENABLED?:string;
  BOWCHIKA_SENDER_ENGINE?:string;
  WHATSAPP_EMERGENCY_STOP?:string;
  CAMPAIGN_WORKER_SECRET?:string;
  BOWCHIKA_JOB_QUEUE?:{send(body:SchedulerJob):Promise<void>};
};
type JobMessage={body:unknown;ack():void;retry(options?:{delaySeconds:number}):void};
type RunResult={processed:number;dueCount:number;disabled?:boolean};
const valid=(v:unknown):v is SchedulerJob=>{
  if(typeof v!=="object"||v===null)return false;
  const j=v as Partial<SchedulerJob>;
  return j.v===1&&(j.kind==="probe"||j.kind==="campaign"||j.kind==="sync"||j.kind==="automation"||j.kind==="automation-test")&&typeof j.scheduledAt==="number"&&Number.isSafeInteger(j.scheduledAt)&&typeof j.hop==="number"&&Number.isSafeInteger(j.hop)&&j.hop>=0&&j.hop<=10;
};
const dispatchAllowed=(env:SchedulerEnv)=>env.BOWCHIKA_SCHEDULER_MODE==="dispatch"&&env.BOWCHIKA_SENDER_ENGINE==="cloudflare"&&env.WHATSAPP_EMERGENCY_STOP==="false"&&(env.CAMPAIGN_WORKER_SECRET?.length??0)>=32;
export async function enqueueScheduled(env:SchedulerEnv,scheduledAt:number,probeAllowed=true){
  if(!env.BOWCHIKA_JOB_QUEUE)return;
  if(env.BOWCHIKA_SCHEDULER_MODE==="probe"&&probeAllowed)await env.BOWCHIKA_JOB_QUEUE.send({v:1,kind:"probe",scheduledAt,hop:0});
  else if(dispatchAllowed(env))await env.BOWCHIKA_JOB_QUEUE.send({v:1,kind:"campaign",scheduledAt,hop:0});
  if(env.BOWCHIKA_AUTOMATION_TEST_ENABLED==="true"&&env.BOWCHIKA_SCHEDULER_MODE==="probe"&&env.WHATSAPP_EMERGENCY_STOP==="true")await env.BOWCHIKA_JOB_QUEUE.send({v:1,kind:"automation-test",scheduledAt,hop:0});
  if(env.BOWCHIKA_AUTOMATIONS_ENABLED==="true"&&dispatchAllowed(env))await env.BOWCHIKA_JOB_QUEUE.send({v:1,kind:"automation",scheduledAt,hop:0});
  if(env.BOWCHIKA_SYNC_ENABLED==="true"&&["probe","dispatch"].includes(env.BOWCHIKA_SCHEDULER_MODE??"")&&new Date(scheduledAt).getUTCMinutes()%5===0)await env.BOWCHIKA_JOB_QUEUE.send({v:1,kind:"sync",scheduledAt,hop:0});
}
export async function consumeScheduled(env:SchedulerEnv,messages:JobMessage[],run:()=>Promise<RunResult>,log:(event:object)=>void,now=Date.now(),verifyProbe?:(job:SchedulerJob)=>Promise<void>,runSync?:()=>Promise<RunResult>,runAutomation?:(job:SchedulerJob)=>Promise<RunResult>,runAutomationTest?:()=>Promise<RunResult>){
  for(const message of messages){
    const j=message.body;
    if(!valid(j)||j.scheduledAt>now+60_000||now-j.scheduledAt>30*60_000){message.ack();continue;}
    if(j.kind==="probe"&&env.BOWCHIKA_SCHEDULER_MODE==="probe"){
      try {
        await verifyProbe?.(j);
        log({event:"connect.scheduler.probe",scheduledAt:j.scheduledAt,receivedAt:now});
        message.ack();
      } catch {
        log({event:"connect.scheduler.probe.error"});
        message.retry({delaySeconds:60});
      }
      continue;
    }
    if(j.kind==="automation-test"){
      if(env.BOWCHIKA_AUTOMATION_TEST_ENABLED!=="true"||env.BOWCHIKA_SCHEDULER_MODE!=="probe"||env.WHATSAPP_EMERGENCY_STOP!=="true"||!runAutomationTest){message.ack();continue;}
      try{const result=await runAutomationTest();log({event:"connect.scheduler.automation-test",processed:result.processed});message.ack();}catch{log({event:"connect.scheduler.automation-test.error"});message.retry({delaySeconds:60});}continue;
    }
    if(j.kind==="automation"){
      if(env.BOWCHIKA_AUTOMATIONS_ENABLED!=="true"||!dispatchAllowed(env)||!runAutomation){message.ack();continue;}
      try{const result=await runAutomation(j);log({event:"connect.scheduler.automation",processed:result.processed,dueCount:result.dueCount});
        if(!result.disabled&&result.processed>0&&result.dueCount>0&&j.hop<6&&env.BOWCHIKA_JOB_QUEUE)await env.BOWCHIKA_JOB_QUEUE.send({...j,hop:j.hop+1});message.ack();
      }catch{log({event:"connect.scheduler.automation.error"});message.retry({delaySeconds:60});}continue;
    }
    if(j.kind==="sync"){
      if(env.BOWCHIKA_SYNC_ENABLED!=="true"||!runSync||!["probe","dispatch"].includes(env.BOWCHIKA_SCHEDULER_MODE??"")){message.ack();continue;}
      try{const result=await runSync();log({event:"connect.scheduler.sync",processed:result.processed,dueCount:result.dueCount});
        if(result.processed>0&&result.dueCount>0&&j.hop<6&&env.BOWCHIKA_JOB_QUEUE)await env.BOWCHIKA_JOB_QUEUE.send({...j,hop:j.hop+1});message.ack();
      }catch{log({event:"connect.scheduler.sync.error"});message.retry({delaySeconds:60});}continue;
    }
    if(j.kind!=="campaign"||!dispatchAllowed(env)){message.ack();continue;}
    try{
      const result=await run();
      log({event:"connect.scheduler.campaign",processed:result.processed,dueCount:result.dueCount,disabled:result.disabled??false});
      // Bound continuation work. No retry of an individual send here; the DB
      // worker handles confirmed rejections and ambiguous sends independently.
      if(!result.disabled&&result.processed>0&&result.dueCount>0&&j.hop<10&&env.BOWCHIKA_JOB_QUEUE){
        await env.BOWCHIKA_JOB_QUEUE.send({...j,hop:j.hop+1});
      }
      message.ack();
    }catch{
      log({event:"connect.scheduler.error"});
      message.retry({delaySeconds:60});
    }
  }
}
