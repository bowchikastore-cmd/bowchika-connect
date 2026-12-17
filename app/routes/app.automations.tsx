import { MessagePreview } from "../MessagePreview";
import { customerFields } from "../composer";
import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Link, redirect, useFetcher, useLoaderData, useSearchParams, useRevalidator } from "react-router";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { devAutomationTestAllowed, setWorkflowTestMode, reviseWorkflow, liveAutomationAllowed, setWorkflowLiveMode } from "../automation-test-engine.server";
import { allowedSources, triggerOptions, validateWorkflow, variablesFor, type DraftStep, type TemplateDefinition, type VariableSource } from "../automation-draft";
import { getWhatsAppTemplateRequirements } from "../whatsapp-shared";
const select={id:true,name:true,language:true,category:true,components:true} as const;
export const loader=async({request}:LoaderFunctionArgs)=>{
  const {session}=await authenticate.admin(request);
  const id=new URL(request.url).searchParams.get("id");
  const testAllowed=devAutomationTestAllowed(session.shop);
  const liveAllowed=liveAutomationAllowed(session.shop);
  const [templates,drafts,selected,receipts,jobs]=await Promise.all([
    prisma.approvedWhatsAppTemplate.findMany({where:{shop:session.shop},orderBy:{name:"asc"},select}),
    prisma.automationWorkflowDraft.findMany({where:{shop:session.shop},orderBy:{updatedAt:"desc"},take:100,select:{id:true,name:true,trigger:true,revision:true,updatedAt:true,testEnabledAt:true,liveEnabledAt:true}}),
    id?prisma.automationWorkflowDraft.findFirst({where:{id,shop:session.shop}}):null,
    prisma.shopifyLifecycleReceipt.findMany({where:{shop:session.shop},orderBy:{receivedAt:"desc"},take:20,select:{id:true,topic:true,trigger:true,reportedStatus:true,hasTracking:true,receivedAt:true}}),
    (testAllowed||liveAllowed)?prisma.automationTestJob.findMany({where:{shop:session.shop,mode:liveAllowed?"LIVE":"TEST"},orderBy:{createdAt:"desc"},take:50,select:{id:true,workflowName:true,templateName:true,stepIndex:true,dueAt:true,status:true,reason:true,finishedAt:true}}):[],
  ]);
  const testWindowOpen=Number(process.env.BOWCHIKA_DEV_PROBE_UNTIL??"0")>Date.now();
  return {templates,drafts,receipts,jobs,testAllowed,liveAllowed,testWindowOpen,selected:selected?{...selected,steps:JSON.parse(selected.stepsJson) as DraftStep[]}:null};
};
export const action=async({request}:ActionFunctionArgs)=>{
  const {session}=await authenticate.admin(request);
  const form=await request.formData();
  const intent=String(form.get("intent")??"save");
  if(intent==="enable-live"||intent==="disable-live"){
    if(!liveAutomationAllowed(session.shop))return Response.json({error:"Live automation is unavailable until verified."},{status:403});
    const id=String(form.get("id")??"");const revision=Number(form.get("revision"));
    if(!id||!Number.isSafeInteger(revision)||revision<1)return Response.json({error:"Reload the saved workflow."},{status:409});
    try{const changed=await setWorkflowLiveMode(prisma,session.shop,id,revision,intent==="enable-live");if(!changed)return Response.json({error:"Reload the changed workflow."},{status:409});return redirect("/app/automations?id="+encodeURIComponent(id));}catch(error){return Response.json({error:error instanceof Error?error.message:"Unable to change workflow."},{status:400});}
  }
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
      return Response.json({success:"Draft saved; any active workflow is paused.",id,revision:revision+1});
    }
    const created=await prisma.automationWorkflowDraft.create({data:{shop:session.shop,...data}});
    return redirect("/app/automations?id="+encodeURIComponent(created.id));
  }catch(error){return Response.json({error:error instanceof Error?error.message:"Unable to save draft."},{status:400});}
};

const labels:Record<string,string>={
  ...Object.fromEntries(customerFields.map(([,source,label])=>[source,label])),
  "order.number":"Trigger order number","order.products":"Trigger products","order.total":"Trigger order total",
  "order.currency":"Currency","order.shippingAddress":"Shipping address",
  "shipment.trackingNumber":"Tracking number","shipment.carrier":"Carrier",
  "shipment.trackingUrl":"Tracking link","product.imageUrl":"Product image",
};

function WorkflowEditor({
  selected,
  templates,
}: {
  selected: {
    id: string;
    name: string;
    trigger: string;
    steps: DraftStep[];
    revision: number;
  } | null;
  templates: TemplateDefinition[];
}) {
  const save = useFetcher<{
    error?: string;
    success?: string;
    id?: string;
    revision?: number;
  }>();
  const [name, setName] = useState(selected?.name ?? "Order notifications");
  const [trigger, setTrigger] = useState(selected?.trigger ?? "ORDER_CREATED");
  const [steps, setSteps] = useState<DraftStep[]>(
    selected?.steps ?? [{ templateId: "", delaySeconds: 0, mapping: {} }],
  );
  const update = (index: number, patch: Partial<DraftStep>) =>
    setSteps((old) =>
      old.map((step, i) => (i === index ? { ...step, ...patch } : step)),
    );
  return (
    <save.Form method="post" className="bc-workflow-editor">
      <input
        type="hidden"
        name="id"
        value={save.data?.id ?? selected?.id ?? ""}
      />
      <input
        type="hidden"
        name="revision"
        value={save.data?.revision ?? selected?.revision ?? 0}
      />
      <input type="hidden" name="steps" value={JSON.stringify(steps)} />
      <div className="bc-log-card wa-pair">
        <label>
          Workflow name
          <input
            name="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={100}
          />
        </label>
        <label>
          Shopify trigger
          <select
            name="trigger"
            value={trigger}
            onChange={(e) => setTrigger(e.target.value)}
          >
            {triggerOptions.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {steps.map((step, i) => {
        const template = templates.find((t) => t.id === step.templateId);
        let fields: ReturnType<typeof variablesFor> = [];
        let issue = "";
        let content:
          ReturnType<typeof getWhatsAppTemplateRequirements> | undefined;
        if (template) {
          try {
            content = getWhatsAppTemplateRequirements(template.components);
            fields = variablesFor(template.components);
          } catch (error) {
            issue =
              error instanceof Error
                ? error.message
                : "Check template mapping.";
          }
        }
        return (
          <div className="bc-log-card wa-split" key={i}>
            <div className="wa-fields">
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 12,
                  alignItems: "center",
                }}
              >
                <h2 style={{ fontSize: 17, margin: 0 }}>Message {i + 1}</h2>
                <button
                  className="bc-button"
                  type="button"
                  disabled={steps.length === 1}
                  onClick={() =>
                    setSteps((old) => old.filter((_, j) => j !== i))
                  }
                >
                  Remove
                </button>
              </div>
              <label>
                Approved template
                <select
                  value={step.templateId}
                  onChange={(e) =>
                    update(i, { templateId: e.target.value, mapping: {}, custom:{} })
                  }
                >
                  <option value="">Select a template</option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} · {t.language} · {t.category}
                    </option>
                  ))}
                </select>
              </label>
              <div
                style={{
                  display: "flex",
                  gap: 12,
                  flexWrap: "wrap",
                  alignItems: "end",
                }}
              >
                <label>
                  {i === 0
                    ? "Delay after trigger"
                    : "Delay after previous scheduled step"}{" "}
                  (seconds)
                  <input
                    type="number"
                    min={0}
                    max={2592000}
                    step={1}
                    value={step.delaySeconds}
                    onChange={(e) =>
                      update(i, { delaySeconds: Number(e.target.value) })
                    }
                  />
                </label>
                {[0, 60, 3600, 86400, 108000].map((delay) => (
                  <button
                    key={delay}
                    aria-pressed={step.delaySeconds === delay}
                    type="button"
                    className="bc-button"
                    onClick={() => update(i, { delaySeconds: delay })}
                  >
                    {delay === 0
                      ? "Immediate"
                      : delay === 60
                        ? "1 min"
                        : delay === 3600
                          ? "1 hr"
                          : delay === 108000
                            ? "30 hr"
                            : "24 hr"}
                  </button>
                ))}
              </div>
              {fields.map((f) => (
                <label key={f.key}>
                  {f.label}
                  <select
                    value={
                      allowedSources(f.key, trigger).includes(
                        step.mapping[f.key],
                      )
                        ? step.mapping[f.key]
                        : ""
                    }
                    onChange={(e) =>
                      update(i, {
                        mapping: {
                          ...step.mapping,
                          [f.key]: e.target.value as VariableSource,
                        },
                      })
                    }
                  >
                    <option value="">Select variable</option>
                    {allowedSources(f.key, trigger).map((s) => (
                      <option key={s} value={s}>
                        {labels[s]}
                      </option>
                    ))}
                  </select>
                  {step.mapping[f.key]==="custom"&&<input required maxLength={1024} placeholder="Custom text"
                    value={step.custom?.[f.key]??""}
                    onChange={e=>update(i,{custom:{...step.custom,[f.key]:e.target.value}})}/>}
                </label>
              ))}
              {issue && (
                <small role="status" style={{ color: "var(--bc-warning)" }}>
                  {issue}
                </small>
              )}
            </div>
            <MessagePreview content={content} resolve={key=>{
              const source=step.mapping[key];
              if(!allowedSources(key,trigger).includes(source))return undefined;
              return source==="custom"?step.custom?.[key]:labels[source];
            }}/>
          </div>
        );
      })}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <button
          className="bc-button"
          type="button"
          disabled={steps.length >= 10}
          onClick={() =>
            setSteps((old) => [
              ...old,
              { templateId: "", delaySeconds: 60, mapping: {} },
            ])
          }
        >
          + Add message
        </button>
        <button
          className="bc-button bc-button-primary bc-progress-button"
          type="submit"
          disabled={save.state !== "idle"}
          aria-busy={save.state !== "idle"}
        >
          {save.state === "idle" ? "Save draft" : "Saving draft…"}
        </button>
      </div>
      {save.data?.success && <p role="status">{save.data.success}</p>}
      {save.data?.error && (
        <p role="alert" style={{ color: "var(--bc-danger)" }}>
          {save.data.error}
        </p>
      )}
    </save.Form>
  );
}
function TestControls({
  id,
  revision,
  enabled,
  windowOpen,
}: {
  id: string;
  revision: number;
  enabled: boolean;
  windowOpen: boolean;
}) {
  const toggle = useFetcher<{ error?: string }>();
  return (
    <section className="bc-log-card" style={{ display: "grid" }}>
      <h2 style={{ fontSize: 17, margin: 0 }}>Dev test mode</h2>
      <p>
        {enabled ? "Enabled for new test events" : "Disabled"} ·{" "}
        {windowOpen
          ? "Scheduler acceptance window open"
          : "Scheduler acceptance window closed"}
      </p>
      <small>
        Test events create durable simulation jobs. Editing or disabling the
        workflow cancels its pending jobs. No customer messages are sent.
      </small>
      <toggle.Form method="post">
        <input type="hidden" name="id" value={id} />
        <input type="hidden" name="revision" value={revision} />
        <button
          type="submit"
          name="intent"
          value={enabled ? "disable-test" : "enable-test"}
          className="bc-button"
          disabled={toggle.state !== "idle"}
        >
          {enabled ? "Disable test mode" : "Enable test mode"}
        </button>
      </toggle.Form>
      {toggle.data?.error && <p role="alert">{toggle.data.error}</p>}
    </section>
  );
}
function LiveControls({id,revision,enabled}:{id:string;revision:number;enabled:boolean}){
  const toggle=useFetcher<{error?:string}>();
  return <section className="bc-log-card"><h2>Live order automation</h2>
    <p>{enabled?"Enabled for new events only":"Disabled"}</p>
    <small>Approved utility templates only. Requires current WhatsApp opt-in, fresh order data and the master sending switch.</small>
    <toggle.Form method="post"><input type="hidden" name="id" value={id}/><input type="hidden" name="revision" value={revision}/>
      <button type="submit" name="intent" className="bc-button" disabled={toggle.state!=="idle"} value={enabled?"disable-live":"enable-live"}>{enabled?"Pause automation":"Enable automation"}</button></toggle.Form>
    {toggle.data?.error&&<p role="alert">{toggle.data.error}</p>}
  </section>;
}
export default function Automations() {
  const data = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const refresh = useRevalidator();
  const [activity, setActivity] = useState(false);
  const editing = data.selected || params.get("new") === "1";
  return (
    <s-page inlineSize="large" heading="Automations">
      <section className="bc-log-workspace wa-workspace">
        {editing ? (
          <>
            <div className="wa-bar">
              <Link to="/app/automations">← All automations</Link>
              <span className="wa-pill">{data.selected?.liveEnabledAt?"Live enabled":"Customer sending off"}</span>
            </div>
            <h1>{data.selected ? "Edit automation" : "New automation"}</h1>
            <WorkflowEditor
              key={
                data.selected
                  ? data.selected.id + ":" + data.selected.revision
                  : "new"
              }
              selected={data.selected}
              templates={data.templates}
            />
            {data.liveAllowed && data.selected && <LiveControls id={data.selected.id} revision={data.selected.revision} enabled={Boolean(data.selected.liveEnabledAt)}/>}
            {data.testAllowed && data.selected && (
              <TestControls
                id={data.selected.id}
                revision={data.selected.revision}
                enabled={Boolean(data.selected.testEnabledAt)}
                windowOpen={data.testWindowOpen}
              />
            )}
          </>
        ) : (
          <>
            <header>
              <h1>Automations</h1>
              <p>
                Manage Shopify triggers and WhatsApp messages. {data.liveAllowed?"Enable individual verified order workflows.":"Customer automation sending is off."}
              </p>
            </header>
            <div className="wa-bar">
              <div className="wa-tabs">
                {["Automations", data.liveAllowed?"Activity":"Test activity"].map((title, i) => (
                  <button
                    key={title}
                    type="button"
                    aria-pressed={activity === Boolean(i)}
                    onClick={() => setActivity(Boolean(i))}
                  >
                    {title}
                  </button>
                ))}
              </div>
              <div className="wa-buttons">
                <Link
                  className="bc-button bc-button-primary"
                  to="/app/automations?new=1"
                >
                  + New automation
                </Link>
                <button
                  className="bc-button"
                  type="button"
                  aria-label="Refresh automations"
                  disabled={refresh.state !== "idle"}
                  onClick={() => refresh.revalidate()}
                >
                  ↻
                </button>
              </div>
            </div>
            {activity ? (
              <>
                {" "}
                {(data.testAllowed||data.liveAllowed) && (
                  <section className="bc-log-card" style={{ display: "grid" }}>
                    <h2 style={{ fontSize: 17, margin: 0 }}>
                      {data.liveAllowed?"Execution history":"Test execution history"}
                    </h2>
                    <small>
                      {data.liveAllowed?"Accepted messages and later delivery status appear in Message Logs.":"Simulated jobs only. No provider messages are sent."}
                    </small>
                    {!data.jobs.length && (
                      <p>No workflow jobs recorded.</p>
                    )}
                    {data.jobs.map((job) => (
                      <div
                        key={job.id}
                        style={{
                          borderTop: "1px solid var(--bc-border)",
                          paddingTop: 8,
                        }}
                      >
                        <strong>
                          {job.workflowName} · Step {job.stepIndex + 1}
                        </strong>{" "}
                        · {job.status}
                        <div>
                          {job.templateName} · Due{" "}
                          {new Date(job.dueAt).toLocaleString("en-IN", {
                            timeZone: "Asia/Kolkata",
                          })}
                        </div>
                        {job.reason && <small>{job.reason}</small>}
                      </div>
                    ))}
                  </section>
                )}
                <section className="bc-log-card" style={{ display: "grid" }}>
                  <h2 style={{ fontSize: 17, margin: 0 }}>
                    Recent Shopify events
                  </h2>
                  <small>
                    Authenticated event history. A reported event is not send-time verification.
                  </small>
                  {data.receipts.map((r) => (
                    <div
                      key={r.id}
                      style={{
                        borderTop: "1px solid var(--bc-border)",
                        paddingTop: 8,
                      }}
                    >
                      <strong>{r.trigger ?? r.topic}</strong> ·{" "}
                      {r.reportedStatus ?? "No shipment status"} ·{" "}
                      {new Date(r.receivedAt).toLocaleString("en-IN", {
                        timeZone: "Asia/Kolkata",
                      })}
                    </div>
                  ))}
                  {!data.receipts.length && <p>No events received.</p>}
                </section>
              </>
            ) : (
              <div className="wa-table">
                <table>
                  <thead>
                    <tr>
                      <th>Automation</th>
                      <th>Shopify event</th>
                      <th>Last updated (IST)</th>
                      <th>Status</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.drafts.map((d) => {
                      const url =
                        "/app/automations?id=" + encodeURIComponent(d.id);
                      return (
                        <tr key={d.id}>
                          <td>
                            <Link to={url}>{d.name}</Link>
                          </td>
                          <td>
                            {triggerOptions.find((t) => t.value === d.trigger)
                              ?.label ?? d.trigger}
                          </td>
                          <td>
                            {new Date(d.updatedAt).toLocaleString("en-IN", {
                              timeZone: "Asia/Kolkata",
                              dateStyle: "medium",
                              timeStyle: "short",
                            })}
                          </td>
                          <td>
                            <span className="wa-pill">
                              {d.liveEnabledAt?"Live":d.testEnabledAt ? "Test mode" : "Draft"}
                            </span>
                          </td>
                          <td>
                            <Link to={url} aria-label={"Edit " + d.name}>
                              Edit
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                    {!data.drafts.length && (
                      <tr>
                        <td colSpan={5} className="wa-empty">
                          <strong>No automations yet</strong>
                          <p>
                            Choose New automation to set a Shopify trigger and
                            add your first message.
                          </p>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>
    </s-page>
  );
}
