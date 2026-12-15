import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Link, redirect, useFetcher, useLoaderData } from "react-router";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { devAutomationTestAllowed, setWorkflowTestMode, reviseWorkflow } from "../automation-test-engine.server";
import { allowedSources, buildDraftPreview, triggerOptions, validateWorkflow, variablesFor, type DraftStep, type TemplateDefinition, type VariableSource } from "../automation-draft";
const select={id:true,name:true,language:true,category:true,components:true} as const;
export const loader=async({request}:LoaderFunctionArgs)=>{
  const {session}=await authenticate.admin(request);
  const id=new URL(request.url).searchParams.get("id");
  const testAllowed=devAutomationTestAllowed(session.shop);
  const [templates,drafts,selected,receipts,jobs]=await Promise.all([
    prisma.approvedWhatsAppTemplate.findMany({where:{shop:session.shop},orderBy:{name:"asc"},select}),
    prisma.automationWorkflowDraft.findMany({where:{shop:session.shop},orderBy:{updatedAt:"desc"},take:100,select:{id:true,name:true,trigger:true,revision:true,updatedAt:true,testEnabledAt:true}}),
    id?prisma.automationWorkflowDraft.findFirst({where:{id,shop:session.shop}}):null,
    prisma.shopifyLifecycleReceipt.findMany({where:{shop:session.shop},orderBy:{receivedAt:"desc"},take:20,select:{id:true,topic:true,trigger:true,reportedStatus:true,hasTracking:true,receivedAt:true}}),
    testAllowed?prisma.automationTestJob.findMany({where:{shop:session.shop},orderBy:{createdAt:"desc"},take:50,select:{id:true,workflowName:true,templateName:true,stepIndex:true,dueAt:true,status:true,reason:true,finishedAt:true}}):[],
  ]);
  const testWindowOpen=Number(process.env.BOWCHIKA_DEV_PROBE_UNTIL??"0")>Date.now();
  return {templates,drafts,receipts,jobs,testAllowed,testWindowOpen,selected:selected?{...selected,steps:JSON.parse(selected.stepsJson) as DraftStep[]}:null};
};
export const action=async({request}:ActionFunctionArgs)=>{
  const {session}=await authenticate.admin(request);
  const form=await request.formData();
  const intent=String(form.get("intent")??"save");
  if(intent==="enable-test"||intent==="disable-test"){
    if(!devAutomationTestAllowed(session.shop))return Response.json({error:"Test mode is restricted to the isolated Dev store."},{status:403});
    const id=String(form.get("id")??"");
    const revision=Number(form.get("revision"));
    if(!id||!Number.isSafeInteger(revision)||revision<1)return Response.json({error:"Reload the saved workflow."},{status:409});
    try {
      const changed=await setWorkflowTestMode(prisma,session.shop,id,revision,intent==="enable-test");
      if(!changed)return Response.json({error:"Reload the changed workflow."},{status:409});
      return redirect("/app/automations?id="+encodeURIComponent(id));
    } catch(error) { return Response.json({error:error instanceof Error?error.message:"Unable to change test mode."},{status:400}); }
  }
  const raw=String(form.get("steps")??"");
  if(raw.length>30000)return Response.json({error:"Workflow is too large."},{status:400});
  try{
    const templates=await prisma.approvedWhatsAppTemplate.findMany({where:{shop:session.shop},select});
    const valid=validateWorkflow(form.get("name"),form.get("trigger"),JSON.parse(raw),templates);
    const id=String(form.get("id")??"");
    const data={name:valid.name,trigger:valid.trigger,stepsJson:JSON.stringify(valid.steps)};
    if(id){
      const revision=Number(form.get("revision"));
      if(!Number.isSafeInteger(revision)||revision<1)return Response.json({error:"Reload this draft before saving."},{status:409});
      const changed=await reviseWorkflow(prisma,session.shop,id,revision,data);
      if(!changed)return Response.json({error:"This draft changed or is no longer available. Reload before saving."},{status:409});
      return Response.json({success:"Draft saved; any active test mode is paused. No messages will send.",id,revision:revision+1});
    }
    const created=await prisma.automationWorkflowDraft.create({data:{shop:session.shop,...data}});
    return redirect("/app/automations?id="+encodeURIComponent(created.id));
  }catch(error){return Response.json({error:error instanceof Error?error.message:"Unable to save draft."},{status:400});}
};
function WorkflowEditor({selected,templates}:{selected:{id:string;name:string;trigger:string;steps:DraftStep[];revision:number}|null;templates:TemplateDefinition[]}){
  const save=useFetcher<{error?:string;success?:string;id?:string;revision?:number}>();
  const [name,setName]=useState(selected?.name??"Order notifications");
  const [trigger,setTrigger]=useState(selected?.trigger??"ORDER_CREATED");
  const [steps,setSteps]=useState<DraftStep[]>(selected?.steps??[{templateId:"",delaySeconds:0,mapping:{}}]);
  const update=(index:number,patch:Partial<DraftStep>)=>setSteps(old=>old.map((step,i)=>i===index?{...step,...patch}:step));
  return <save.Form method="post" className="bc-workflow-editor">
    <input type="hidden" name="id" value={save.data?.id??selected?.id??""}/>
    <input type="hidden" name="revision" value={save.data?.revision??selected?.revision??0}/>
    <input type="hidden" name="steps" value={JSON.stringify(steps)}/>
    <div className="bc-log-card" style={{display:"grid"}}>
      <label>Workflow name<input name="name" value={name} onChange={e=>setName(e.target.value)} required maxLength={100}/></label>
      <label>Shopify trigger<select name="trigger" value={trigger} onChange={e=>setTrigger(e.target.value)}>{triggerOptions.map(t=><option key={t.value} value={t.value}>{t.label}</option>)}</select></label>
      <small>Save changes before enabling Dev test mode. Real customer sending is not enabled.</small>
    </div>
    {steps.map((step,i)=>{
      const template=templates.find(t=>t.id===step.templateId);
      let fields:ReturnType<typeof variablesFor>=[];let issue="";let preview="";
      if(template){try{fields=variablesFor(template.components);preview=buildDraftPreview(step,template);}catch(error){issue=error instanceof Error?error.message:"Check template mapping.";}}
      return <div className="bc-log-card" style={{display:"grid"}} key={i}>
        <div style={{display:"flex",justifyContent:"space-between",gap:12,alignItems:"center"}}><h2 style={{fontSize:17,margin:0}}>Message {i+1}</h2><button className="bc-button" type="button" disabled={steps.length===1} onClick={()=>setSteps(old=>old.filter((_,j)=>j!==i))}>Remove</button></div>
        <label>Approved template<select value={step.templateId} onChange={e=>update(i,{templateId:e.target.value,mapping:{}})}><option value="">Select a template</option>{templates.map(t=><option key={t.id} value={t.id}>{t.name} · {t.language} · {t.category}</option>)}</select></label>
        <div style={{display:"flex",gap:12,flexWrap:"wrap",alignItems:"end"}}>
          <label>{i===0?"Delay after trigger":"Delay after previous scheduled step"} (seconds)<input type="number" min={0} max={2592000} step={1} value={step.delaySeconds} onChange={e=>update(i,{delaySeconds:Number(e.target.value)})}/></label>
          {[0,60,3600,108000,86400].map(delay=><button key={delay} type="button" className="bc-button" onClick={()=>update(i,{delaySeconds:delay})}>{delay===0?"Immediate":delay===60?"1 min":delay===3600?"1 hr":delay===108000?"30 hr":"24 hr"}</button>)}
        </div>
        {fields.map(f=><label key={f.key}>{f.label}<select value={step.mapping[f.key]??""} onChange={e=>update(i,{mapping:{...step.mapping,[f.key]:e.target.value as VariableSource}})}><option value="">Select variable</option>{allowedSources(f.key,trigger).map(s=><option key={s} value={s}>{s}</option>)}</select></label>)}
        {preview&&<details><summary>Sample message preview</summary><p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{preview}</p><small>Fictional sample values only.</small></details>}
        {issue&&<small role="status" style={{color:"var(--bc-warning)"}}>{issue}</small>}
      </div>;
    })}
    <div style={{display:"flex",gap:12,flexWrap:"wrap"}}><button className="bc-button" type="button" disabled={steps.length>=10} onClick={()=>setSteps(old=>[...old,{templateId:"",delaySeconds:60,mapping:{}}])}>+ Add message</button><button className="bc-button bc-button-primary" type="submit" disabled={save.state!=="idle"}>Save draft</button></div>
    {save.data?.success&&<p role="status">{save.data.success}</p>}{save.data?.error&&<p role="alert" style={{color:"var(--bc-danger)"}}>{save.data.error}</p>}
  </save.Form>;
}
function TestControls({id,revision,enabled,windowOpen}:{id:string;revision:number;enabled:boolean;windowOpen:boolean}){
  const toggle=useFetcher<{error?:string}>();
  return <section className="bc-log-card" style={{display:"grid"}}>
    <h2 style={{fontSize:17,margin:0}}>Dev test mode</h2>
    <p>{enabled?"Enabled for new test events":"Disabled"} · {windowOpen?"Scheduler acceptance window open":"Scheduler acceptance window closed"}</p>
    <small>Test events create durable simulation jobs. Editing or disabling the workflow cancels its pending jobs. No customer messages are sent.</small>
    <toggle.Form method="post">
      <input type="hidden" name="id" value={id}/>
      <input type="hidden" name="revision" value={revision}/>
      <button type="submit" name="intent" value={enabled?"disable-test":"enable-test"} className="bc-button" disabled={toggle.state!=="idle"}>{enabled?"Disable test mode":"Enable test mode"}</button>
    </toggle.Form>
    {toggle.data?.error&&<p role="alert">{toggle.data.error}</p>}
  </section>;
}
export default function Automations(){
  const data=useLoaderData<typeof loader>();
  return <s-page inlineSize="large" heading="Automations"><section className="bc-log-workspace"><header><h1>Automations</h1><p style={{color:"var(--bc-muted)"}}>Compose multi-message customer journeys. Sending is disabled until the event engine passes validation.</p></header><div className="bc-log-controls"><Link className="bc-button" to="/app/automations">+ New workflow</Link>{data.drafts.map(d=><Link key={d.id} className="bc-button" to={"/app/automations?id="+encodeURIComponent(d.id)}>{d.name}</Link>)}</div><WorkflowEditor key={data.selected?data.selected.id+":"+data.selected.revision:"new"} selected={data.selected} templates={data.templates}/>
      {data.testAllowed&&data.selected&&<TestControls id={data.selected.id} revision={data.selected.revision} enabled={Boolean(data.selected.testEnabledAt)} windowOpen={data.testWindowOpen}/>}
      {data.testAllowed&&<section className="bc-log-card" style={{display:"grid"}}>
        <h2 style={{fontSize:17,margin:0}}>Test execution history</h2>
        <small>Simulated jobs only. No provider messages are sent. The Dev acceptance scheduler processes due jobs during its bounded test window.</small>
        {!data.jobs.length&&<p>No workflow test jobs recorded.</p>}
        {data.jobs.map(job=><div key={job.id} style={{borderTop:"1px solid var(--bc-border)",paddingTop:8}}>
          <strong>{job.workflowName} · Step {job.stepIndex+1}</strong> · {job.status}
          <div>{job.templateName} · Due {new Date(job.dueAt).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})}</div>
          {job.reason&&<small>{job.reason}</small>}
        </div>)}
      </section>}<section className="bc-log-card" style={{display:"grid"}}><h2 style={{fontSize:17,margin:0}}>Recent Shopify test events</h2><small>Authenticated Dev event history. Enabled test workflows can schedule simulated jobs; a reported event is not send-time verification.</small>{data.receipts.map(r=><div key={r.id} style={{borderTop:"1px solid var(--bc-border)",paddingTop:8}}><strong>{r.trigger??r.topic}</strong> · {r.reportedStatus??"No shipment status"} · {new Date(r.receivedAt).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})}</div>)}{!data.receipts.length&&<p>No test events received.</p>}</section></section></s-page>;
}
