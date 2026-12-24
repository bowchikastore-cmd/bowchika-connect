import { useState, useRef, useEffect } from "react";
import { Link, useFetcher, useLoaderData, useSearchParams } from "react-router";
import type { loader } from "./routes/app.automations";
import { usePreferences } from "./theme-provider";
import { getWhatsAppTemplateRequirements } from "./whatsapp-shared";
import { templateFields,compose } from "./composer";
import { useActionToast } from "./Toast";
import { triggerOptions } from "./automation-draft";
import styles from "./execution-view.css?inline";

const paths:Record<string,string>={
logo:'M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-6 4V5a2 2 0 0 1 1-2M8 8h9M8 12h6',
search:'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0M16 16l6 6',
Read:'m1 12 5 5L17 6M10 15l3 3L23 7',Delivered:'m1 12 5 5L17 6M10 15l3 3L23 7',Sent:'m4 12 5 5L20 6',Scheduled:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 6v6l4 2',Failed:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 7v6m0 4v.1',Waiting:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',none:'M7 12h10',Cancelled:'M5 5l14 14M19 5 5 19',Skipped:'M5 5l10 7-10 7zM19 5v14',
orders:'M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7 5l10 5',
date:'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18M8 14h2m4 0h2m-8 3h2',reset:'M3 10a9 9 0 1 1 1 7M3 4v6h6',moon:'M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11Z',sun:'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2',plus:'M12 5v14M5 12h14',send:'M3 3l19 9-19 9 3-9zM6 12h16',lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',done:'M21 10a9 9 0 1 1-6-7M8 11l4 4 9-11'};
function Icon({name}:{name:string}){
 return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" strokeDasharray={name==="Waiting"?"2.5 4":undefined}><path d={paths[name]||paths.none}/></svg>
}
type Data=Awaited<ReturnType<typeof loader>>;
type Row=NonNullable<Data["execution"]>["rows"][number];
type Item=Row["items"][number];
const columns=["Confirmation","Tracking","Delivery","Review"];
const stages=[["ORDER_CREATED"],["TRACKING_ASSIGNED","SHIPMENT_CREATED","IN_TRANSIT","OUT_FOR_DELIVERY"],["DELIVERED"],["PRODUCT_REVIEW_REQUEST"]];
const states:Record<string,string>={READ:"Read",DELIVERED:"Delivered",SENT:"Sent",ACCEPTED:"Sent",QUEUED:"Scheduled",PROCESSING:"Processing",PENDING:"Processing",FAILED:"Failed",CANCELLED:"Cancelled",SKIPPED:"Skipped",NEEDS_REVIEW:"Check status",SIMULATED:"Simulated"};
function status(s:string){return states[s]||s}
function glyph(s:string){return s==="Processing"?"Scheduled":s==="Check status"?"Failed":s==="Simulated"?"done":s}
const at=(v:string)=>v?new Date(v).toLocaleString("en-GB",{timeZone:"Asia/Kolkata",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).replace(","," · "):"";
const ist=(v:number)=>new Date(v+19800000).toISOString().slice(0,16);
function display(e:Item){return e.source==="Automation"||e.source==="Added manually"?triggerOptions.find(t=>t.value===e.trigger)?.label||e.name:e.name}
function avatar(row:Row,i:number){
 return <span className={"avatar "+["mint","sky","gold","rose"][i%4]}>{row.customer.split(/\s+/).slice(0,2).map(n=>n[0]).join("").toUpperCase()}</span>
}
function attention(e:Item){return !e.retried&&["FAILED","NEEDS_REVIEW"].includes(e.status)}
function pending(e:Item){return ["QUEUED","PROCESSING","PENDING"].includes(e.status)}
type DialogState={operation:"send"|"schedule"|"attach"|"cancel"|"move";item?:Item;nonce:string};
function ComposeDialog({row,dialog,close,data}:{row:Row;dialog:DialogState;close:()=>void;data:Data}){
 const {operation:op,item,nonce}=dialog;
 const action=useFetcher<{success?:string;error?:string}>();
 const [templateId,choose]=useState(item?.templateId||"");
 const template=data.templates.find(t=>t.id===templateId);
 const [values,setValues]=useState<Record<string,string>>({});
 const [flowId,chooseFlow]=useState("");
 const [time,setTime]=useState(()=>ist(op==="move"&&item?Date.parse(item.due):Date.now()+3600000));
 const [start]=useState(()=>Date.now());
 const [confirmed,setConfirmed]=useState(false);
 const modalRef=useRef<HTMLDivElement>(null);
 useEffect(()=>{modalRef.current?.focus()},[]);
 const flow=data.drafts.find(d=>d.id===flowId);
 const flows=data.drafts.filter(d=>d.liveEnabledAt&&!d.livePausedAt&&row.evidence.includes(d.trigger));
 const duplicate=(d:Data["drafts"][number])=>row.items.some(e=>e.workflowId===d.id||e.trigger===d.trigger||(["TRACKING_ASSIGNED","SHIPMENT_CREATED"].includes(d.trigger)&&["TRACKING_ASSIGNED","SHIPMENT_CREATED"].includes(e.trigger)));
 const message=op==="send"||op==="schedule",timed=op==="schedule"||op==="move";
 let preview="",problem="",fields:ReturnType<typeof templateFields>=[];
 if(template&&message){
   try{
     const req=getWhatsAppTemplateRequirements(template.components);
     preview=req.bodyText;
     fields=templateFields(req);
     preview=compose(template.components,key=>values[key]||"").preview;
   }catch(e){problem=e instanceof Error?e.message:"Template fields missing";}
 }
 const label=op==="move"?"Reschedule":op==="cancel"?"Cancel message":op==="attach"?"Add automation":op==="schedule"?"Schedule message":item?item.status==="FAILED"?"Retry":"Resend":"Send message";
 useEffect(()=>{if(action.data?.success)close()},[action.data,close]);
 useActionToast(action.data);
 const busy=action.state!=="idle";
 return <div className="overlay modal"><div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className="box dialog">
 <action.Form method="post" onSubmit={e=>{if(!confirmed||busy)e.preventDefault()}}>
 <input type="hidden" name="intent" value="execution-action"/><input type="hidden" name="operation" value={op}/>
 <input type="hidden" name="nonce" value={nonce}/><input type="hidden" name="orderId" value={row.orderId}/><input type="hidden" name="phone" value={row.phone}/>
 <input type="hidden" name="target" value={op==="attach"?flowId:item?.id||""}/><input type="hidden" name="due" value={item?.due||""}/>
 <h2>{label}</h2><p className="muted">{row.number} · {row.customer} · {row.phone}</p>
 {item&&<div className="note">{display(item)} · {at(item.time)} IST{item.text&&<small>{item.text}</small>}</div>}
 {message&&<>
 <label>Approved template<select required name="template" value={templateId} onChange={e=>{choose(e.target.value);setValues({});setConfirmed(false)}}>
 <option value="">Choose template</option>{data.templates.map(t=><option key={t.id} value={t.id}>{t.name} · {t.language} · {t.category}</option>)}</select></label>
 <input type="hidden" name="components" value={template?.components||""}/>
 {fields.map(f=><label key={f.key}>{f.label}<input type={f.key==="image"?"url":"text"} name={"value."+f.key} required maxLength={1024} value={values[f.key]||""} onChange={e=>{setValues({...values,[f.key]:e.target.value});setConfirmed(false)}}/></label>)}
 {preview&&<div className="bubble">{preview}</div>}{problem&&<small className="danger">{problem}</small>}
 {op==="schedule"&&<small>Scheduled through Campaigns for one recipient. Delivery starts on the next worker run after the selected time.</small>}
 </>}
 {op==="attach"&&<>
 <label>Active workflows with a matching Shopify event<select required value={flowId} onChange={e=>{chooseFlow(e.target.value);setConfirmed(false)}}>
 <option value="">Choose workflow</option>{flows.map(f=><option key={f.id} value={f.id} disabled={duplicate(f)}>{f.name}{duplicate(f)?" · Already recorded":""}</option>)}</select></label>
 <input type="hidden" name="revision" value={flow?.revision||""}/>
 {flow?<div className="note">{flow.stepCount} step(s) · Timings use the original event. Due steps may send immediately.</div>:<small>Only matching live workflows can be added once per order. No workflow settings will change.</small>}
 </>}
 {timed&&<label>Send date and time (IST)<input type="datetime-local" min={ist(start+90000)} required value={time} onChange={e=>{setTime(e.target.value);setConfirmed(false)}}/><input type="hidden" name="when" value={time?time+":00+05:30":""}/></label>}
 {op==="move"&&<small>Existing eligibility and review delay rules still apply.</small>}
 {op==="cancel"&&<p className="note">Cancelling this step can also prevent dependent steps from sending.</p>}
 <label className="confirm"><input type="checkbox" required checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>Confirm {label.toLowerCase()} for this live order</label>
 {action.data?.error&&<p role="alert" className="danger">{action.data.error}</p>}
 <div className="actions"><button type="button" disabled={busy} onClick={close}>Back</button><button className="primary" disabled={busy||!confirmed||!!problem||(message&&!template)||(op==="attach"&&!flow)}>{busy?"Working…":label}</button></div>
 </action.Form></div></div>
}
function Drawer({row,data,focus,exit,index}:{row:Row;data:Data;focus:string;exit:()=>void;index:number}){
 const [tab,setTab]=useState(0),[dialog,setDialog]=useState<DialogState|null>(null);
 const ref=useRef<HTMLDialogElement>(null);
 useEffect(()=>{
   const el=ref.current;
   el?.showModal();
   if(focus)document.getElementById("execution-"+focus)?.scrollIntoView({block:"nearest"});
   return ()=>el?.close();
 },[focus]);
 const open=(operation:DialogState["operation"],item?:Item)=>setDialog({operation,item,nonce:crypto.randomUUID()});
 const live=row.mode==="LIVE",canSend=live&&!!row.phone&&!data.automationOwnerOnly&&data.executionInbox;
 const upcoming=row.items.filter(pending),past=row.items.filter(e=>!pending(e)),sent=row.items.filter(e=>e.sent&&e.text);
 const chat=sent.filter(e=>e.conversation).at(-1)?.conversation;
 function entry(e:Item){
   const s=status(e.status);
   const canEdit=live&&e.status==="QUEUED"&&e.attempts===0&&Date.parse(e.due)>Date.now()+30000;
   return <div className="event" key={e.id} id={"execution-"+e.id}>
     <div className={"icon "+s}><Icon name={glyph(s)}/></div><article>
     <div className="bar"><h3>{display(e)}</h3><span className={"tag "+s}>{s}</span></div>
     <small>{e.source}{e.retried?" · Retried":""} · {at(e.time)} IST</small>
     {(attention(e)||s==="Skipped"||s==="Cancelled")&&<small className={attention(e)?"danger":""}>{e.providerError||e.reason}</small>}
     <details open={focus===e.id}><summary>Message details</summary>
     {e.text?<div className="bubble">{e.text}</div>:<small>Message content has not been recorded.</small>}
     <small>{e.name} · Step {e.step} · {e.template}</small>
     <small>{e.phone||"Recipient verified at send time"} · Attempts {e.attempts}</small>
     {e.due&&<small>Scheduled · {at(e.due)} IST</small>}
     {e.sent&&<small>Message recorded · {at(e.sent)} IST</small>}
     {e.receipts.map(r=><small key={r.status}>{status(r.status)} · {at(r.at)} IST</small>)}
     {e.reason&&<small>{e.reason}</small>}</details>
     <div className="actions">{canEdit&&<><button onClick={()=>open("move",e)}><Icon name="date"/>Reschedule</button><button className="danger" onClick={()=>open("cancel",e)}>Cancel scheduled</button></>}
     {canSend&&!e.retried&&["FAILED","SENT","DELIVERED","READ","CANCELLED"].includes(e.status)&&<button onClick={()=>open("send",e)}><Icon name="reset"/>{s==="Failed"?"Retry":"Resend"}</button>}</div>
     </article></div>
 }
 return <dialog ref={ref} aria-label={"Order "+row.number} className="drawer" onCancel={e=>{e.preventDefault();if(!dialog)exit()}} onPointerDown={e=>{if(e.target===e.currentTarget&&!dialog)exit()}}>
 <aside {...(dialog?{"aria-hidden":true,inert:""}:{})}>
 <div className="inner" style={{paddingBottom:0}}><div className="bar"><div className="flex"><h2>Order {row.number}</h2><span className="tag mint">{row.mode}</span></div><button className="plain" aria-label="Close order" onClick={exit}><Icon name="Cancelled"/></button></div>
 <div className="bar customer"><div className="person">{avatar(row,index)}<div><b>{row.customer}</b><small>{row.phone||"Order phone unavailable"}</small></div></div><div className="right product">{row.products}<small>{row.total}</small></div></div></div>
 <div className="tabs border">{["Timeline","Shopify order","Conversation"].map((x,i)=><button key={x} className={tab===i?"on":""} onClick={()=>setTab(i)}>{x}</button>)}</div>
 <div className={"inner grow "+(tab===2?"chat":"")} key={tab}>
 {tab===0?<><div className="bar subhead"><h3>Automation timeline</h3><span className="meta">All times IST</span></div>
 {row.placed&&<div className="event"><div className="icon mint"><Icon name="orders"/></div><article><h3>Order placed</h3><small>{at(row.placed)} IST</small></article></div>}
 {past.map(entry)}{upcoming.length?<><h3 className="subhead">Upcoming · {upcoming.length}</h3>{upcoming.map(entry)}</>:<div className="note">No queued messages</div>}</>:tab===1?<><h3>Shopify order</h3>
 {[["Order",row.number],["Placed",at(row.placed)],["Products",row.products],["Order total",row.total],["Payment",row.payment],["Fulfilment",row.fulfilment],["Tracking",row.tracking?"Tracking recorded":"No tracking event"],["Customer",row.customer],["Phone",row.phone]].map(([k,v])=><div key={k} className="bar border detailrow"><span className="muted">{k}</span><b className="right">{v||"—"}</b></div>)}
 <a href={"shopify:admin/orders/"+row.orderId.split("/").pop()} target="_top">Open Shopify order</a></>:<>
 <h3>Order messages</h3>{sent.map(e=><div className="bubble" key={e.id}>{e.text}<small className="right">{at(e.sent)} · {status(e.status)}</small></div>)}
 {chat?<Link to={"/app/inbox?conversation="+encodeURIComponent(chat)}>Open full conversation</Link>:<p>No linked conversation yet.</p>}</>}
 </div>
 <div className="bottom actions">{live?<><button className="primary" disabled={!canSend} onClick={()=>open("send")}><Icon name="send"/>Send message</button>
 <button disabled={!canSend||!data.executionSchedule} onClick={()=>open("schedule")}><Icon name="date"/>Schedule</button>
 <button disabled={!row.phone||data.automationOwnerOnly||!data.automationEffective} onClick={()=>open("attach")}><Icon name="plus"/>Add automation</button>
 {!canSend&&<small>Manual sends require an order phone, live audience and enabled Inbox.</small>}</>:<small>Test history · Read only</small>}</div>
 </aside>{dialog&&<ComposeDialog row={row} data={data} dialog={dialog} close={()=>setDialog(null)}/>}</dialog>
}

export function ExecutionView(){
 const data=useLoaderData<typeof loader>();
 const {theme}=usePreferences();
 const [params,set]=useSearchParams();
 const [scope,select]=useState(0);
 const [query,search]=useState(data.filters.q);
 const [filter,filterBy]=useState("");
 const [view,open]=useState<{id:string;focus:string}|null>(null);
 const page=data.execution;
 if(!page)return null;
 const key=(r:Row)=>r.mode+":"+r.orderId;
 const selected=page.rows.find(r=>key(r)===view?.id);
 const change=(field:string,value:string)=>{
   const p=new URLSearchParams(params);
   for(const k of ["before","beforeId","ordersPage","status"])p.delete(k);
   if(field==="reset"){
     for(const k of ["mode","workflowId","q"])p.delete(k);
     search("");filterBy("");
   }else if(value)p.set(field,value);else p.delete(field);
   p.set("tab","logs");set(p);select(0);
 };
 const waiting=(r:Row,k:number)=>{
   if(r.mode!=="LIVE"||!data.automationEffective||k===0||r.evidence.includes("ORDER_CANCELLED")||r.items.some(e=>e.trigger==="ORDER_CANCELLED"))return false;
   if(stages[k].some(t=>r.evidence.includes(t))||stages.slice(k+1).flat().some(t=>r.items.some(e=>e.trigger===t)))return false;
   return data.drafts.some(f=>f.liveEnabledAt&&!f.livePausedAt&&stages[k].includes(f.trigger)&&r.placed&&+new Date(f.liveEnabledAt)<=Date.parse(r.placed));
 };
 function stagesFor(r:Row){return stages.map((group,i)=>{
   const items=r.items.filter(e=>group.includes(e.trigger));
   const last=items.filter(attention).at(-1)||items.find(pending)||items.at(-1);
   return {items,last,state:last?status(last.status):waiting(r,i)?"Waiting":"none"};
 })}
 const buckets=[()=>true,(r:Row)=>r.items.some(pending),(r:Row)=>r.items.some(attention),(r:Row)=>!r.items.some(e=>pending(e)||attention(e))&&!stagesFor(r).some(g=>g.state==="Waiting")];
 const rows=page.rows.filter(r=>buckets[scope](r)&&(!filter||r.items.some(e=>status(e.status)===filter&&(!data.filters.workflowId||data.filters.workflowId===e.workflowId))||(filter==="Waiting"&&stagesFor(r).some(g=>g.state==="Waiting"))));
 const name=page.page>1||page.hasMore?"Page orders":"All orders";
 return <div className={"bc-ex "+theme}>
 <style>{styles}</style>
 <div className="title bar"><div><h1>Automation executions</h1><p>Track WhatsApp messages and upcoming steps by order.</p></div>
 <div className="flex muted"><Icon name="date"/>{new Date().toLocaleDateString("en-GB",{timeZone:"Asia/Kolkata",day:"numeric",month:"short",year:"numeric"})} · IST</div></div>
 <div className="cards">{[name,"Scheduled","Needs attention","Completed"].map((s,i)=>
 <button key={i} aria-pressed={i===scope} className={i===scope?"active":""} onClick={()=>select(i)}>
 <span><span className="muted">{s}</span><strong>{page.rows.filter(buckets[i]).length}</strong></span>
 <span className={"icon "+["mint","sky","rose","mint"][i]}><Icon name={["orders","Scheduled","Failed","done"][i]}/></span></button>)}</div>
 <section className="box">
 <div className="bar tools">
 <form className="search" onSubmit={e=>{e.preventDefault();change("q",query.trim())}}>
 <button className="plain" aria-label="Search orders"><Icon name="search"/></button>
 <input type="search" placeholder="Search order, name or phone" aria-label="Search order, name or phone" value={query} onChange={e=>{search(e.target.value);if(!e.target.value)change("q","")}}/></form>
 <div className="actions"><select aria-label="Mode" value={data.filters.mode||"LIVE"} onChange={e=>change("mode",e.target.value)}>
 <option value="LIVE">Live</option><option value="TEST">Test</option><option value="ALL">All modes</option></select>
 <select aria-label="Workflow" value={data.filters.workflowId} onChange={e=>change("workflowId",e.target.value)}>
 <option value="">All workflows</option>{data.drafts.map(f=><option key={f.id} value={f.id}>{f.name}</option>)}</select>
 <select aria-label="Status on this page" value={filter} onChange={e=>filterBy(e.target.value)}><option value="">All statuses</option>
 {[...new Set([...Object.values(states),"Waiting"])].map(s=><option key={s}>{s}</option>)}</select>
 <button className="plain" onClick={()=>change("reset","")}>Clear</button></div>
 </div>
 <div className="scroll"><table><thead><tr><th>Order</th><th>Customer</th>{columns.map(c=><th className="stage" key={c}>{c}</th>)}<th>Next action</th><th>Details</th></tr></thead>
 <tbody>{rows.map((r,i)=>{
   const groups=stagesFor(r),failed=r.items.find(attention),next=r.items.find(pending),k=groups.findIndex(g=>g.state==="Waiting");
   const show=(focus="")=>open({id:key(r),focus});
   return <tr key={key(r)}><td><button className="order" onClick={()=>show()}>{r.number}</button><small>{r.mode==="LIVE"?"Live":"Test"}</small></td>
   <td><div className="person">{avatar(r,i)}<div><b>{r.customer}</b><small>{r.phone||r.items.find(e=>e.phone)?.phone||"Phone unavailable"}</small></div></div></td>
   {groups.map(({items,last,state},j)=>{
     const hint=columns[j]+" · "+(last?state+" · "+at(last.time)+" IST":state==="Waiting"?"Waiting for trigger":"No execution recorded");
     return <td key={j} className="stage" data-name={columns[j]}><button title={hint} aria-label={hint} className={"icon "+state} onClick={()=>show(last?.id)}><Icon name={glyph(state)}/>{items.length>1&&<span className="count">{items.length}</span>}</button></td>
   })}
   <td><div className={failed?"next danger":"next"}>{failed?"Check "+display(failed):next?display(next):k>0?"Awaiting "+columns[k].toLowerCase():"No pending steps"}</div>
   <small>{failed?"Action needed":next?at(next.time):k>0?"Trigger pending":""}</small></td>
   <td><button className="view" onClick={()=>show()}>View</button></td></tr>
 })}</tbody></table>{!rows.length&&<div className="empty">No matching orders. Check the detailed log below for non-order activity.</div>}</div>
 <div className="bar foot"><span className="muted">{rows.length} of {page.rows.length} orders{page.page>1||page.hasMore?" on this page":""}</span>
 <div className="flex legend">{["Read","Delivered","Sent","Scheduled","Failed","Waiting"].map(s=><span key={s} className="flex meta"><span className={"icon "+s}><Icon name={s}/></span>{s}</span>)}</div></div>
 </section>
 {(page.page>1||page.hasMore)&&<div className="bar foot"><button disabled={page.page===1} onClick={()=>change("ordersPage",String(page.page-1))}>Previous</button>Page {page.page}<button disabled={!page.hasMore} onClick={()=>change("ordersPage",String(page.page+1))}>Next</button></div>}
 {selected&&<Drawer key={key(selected)} row={selected} index={rows.indexOf(selected)} focus={view?.focus||""} exit={()=>open(null)} data={data}/>}
 </div>
}
