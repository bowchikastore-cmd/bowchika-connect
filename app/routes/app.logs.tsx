import {indiaTime} from "../india-time";
import {useVisibleRefresh} from "../use-visible-refresh";
import { campaignReports } from "../campaign-report.server";
import { messageCost } from "../meta-cost";
import {refreshOwnerFeed} from "../owner-feed.server";
import { Form, Link, useLoaderData, useNavigation } from "react-router";

import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

const parseLocalDay = (raw: string, endOfDay = false) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const date = new Date(Date.UTC(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    endOfDay ? 23 : 0,
    endOfDay ? 59 : 0,
    endOfDay ? 59 : 0,
    endOfDay ? 999 : 0,
  ) - 330 * 60_000);
  return Number.isFinite(date.getTime()) ? date : null;
};

type LogRow = {
  id:string; providerMessageId:string; recipientPhone:string; customerName:string|null;
  campaignName:string|null; templateName:string|null; type:string; text:string; status:string;
  error:string|null; createdAt:Date; sentAt:Date|null; deliveredAt:Date|null; readAt:Date|null; failedAt:Date|null;
};

export const loader = async ({request}:LoaderFunctionArgs) => {
  const {session}=await authenticate.admin(request);
  await refreshOwnerFeed(session.shop).catch(()=>console.warn("connect.owner.sync.delayed"));
  const url=new URL(request.url);
  const view=url.searchParams.get("source");
  const source=view==="messages"?"messages":view==="campaign"?"campaign":"summary";
  const campaignId=(url.searchParams.get("campaignId")??"").slice(0,128);
  const search=(url.searchParams.get("q")??"").trim().slice(0,120);
  const statusFilter=(url.searchParams.get("status")??"").toUpperCase().slice(0,40);
  const fromRaw=url.searchParams.get("from")??"";
  const toRaw=url.searchParams.get("to")??"";
  const from=parseLocalDay(fromRaw),to=parseLocalDay(toRaw,true);
  const beforeRaw=url.searchParams.get("before")??"";
  const beforeId=(url.searchParams.get("beforeId")??"").slice(0,128);
  const before=beforeRaw?new Date(beforeRaw):null;
  const cursor=before && Number.isFinite(before.getTime()) && beforeId?before:null;
  const dates={...(from?{gte:from}:{}),...(to?{lte:to}:{})};
  const match={contains:search,...(process.env.DATABASE_URL?.startsWith("postgres")?{mode:"insensitive" as const}:{})};
  let rows:LogRow[]=[];
  let summaries: Array<{id:string;name:string;templateName:string;status:string;createdAt:string;scheduledAt:string|null;audience:number;delivered:number;read:number;failed:number;pending:number;sent:number;spend:string;other:number}> = [];
  let summaryNextUrl: string|null = null;
  if(source==="summary"){
    const campaigns=await prisma.whatsAppCampaign.findMany({where:{shop:session.shop,createdAt:dates,...(search?{OR:[{name:match},{templateName:match}]}:{}),...(cursor?{AND:[{OR:[{createdAt:{lt:cursor}},{createdAt:cursor,id:{lt:beforeId}}]}]}:{})},orderBy:[{createdAt:"desc"},{id:"desc"}],take:26,select:{id:true,name:true,templateName:true,status:true,createdAt:true,scheduledAt:true}});
    const page=campaigns.slice(0,25);
    const reports=await campaignReports(session.shop,page.map(c=>c.id));
    summaries=page.map(c=>{
      const {counts:m,sent,spend,delivered}=reports.get(c.id)!;
      const audience=Object.values(m).reduce((a,b)=>a+b,0);
      const failed=m.FAILED??0;
      const pending=(m.QUEUED??0)+(m.PROCESSING??0)+(m.PENDING??0)+(m.SENT??0);
      return {...c,createdAt:c.createdAt.toISOString(),scheduledAt:c.scheduledAt?.toISOString()??null,
        audience,sent,spend,delivered,read:m.READ??0,failed,pending,other:audience-delivered-failed-pending};
    });
    const last=page[page.length-1];
    if(campaigns.length>25&&last){const q=new URLSearchParams({q:search,from:fromRaw,to:toRaw,before:last.createdAt.toISOString(),beforeId:last.id});summaryNextUrl="/app/logs?"+q.toString();}
  }
  if(source==="campaign"){
    const recipients=await prisma.whatsAppCampaignRecipient.findMany({
      where:{shop:session.shop,...(campaignId?{campaignId}:{}),...(statusFilter?{status:statusFilter}:{}),queuedAt:dates,
        AND:[
          ...(cursor?[{OR:[{queuedAt:{lt:cursor}},{queuedAt:cursor,id:{lt:beforeId}}]}]:[]),
          ...(search?[{OR:[{phoneNumber:match},{customerName:match},{whatsappMessageId:match},{error:match},{campaign:{name:match}},{campaign:{templateName:match}}]}]:[]),
        ]},
      orderBy:[{queuedAt:"desc"},{id:"desc"}],take:51,
      select:{id:true,phoneNumber:true,customerName:true,status:true,whatsappMessageId:true,error:true,queuedAt:true,sentAt:true,deliveredAt:true,readAt:true,failedAt:true,campaign:{select:{name:true,templateName:true}}},
    });
    rows=recipients.map(r=>({id:r.id,providerMessageId:r.whatsappMessageId??"",recipientPhone:r.phoneNumber,customerName:r.customerName,campaignName:r.campaign.name,templateName:r.campaign.templateName,type:"TEMPLATE",text:"",status:r.status,error:r.error??(r.status==="FAILED"?"Historical failure: provider reason was not recorded.":null),createdAt:r.queuedAt,sentAt:r.sentAt,deliveredAt:r.deliveredAt,readAt:r.readAt,failedAt:r.failedAt}));
  }else if(source==="messages"){
    const messages=await prisma.whatsAppMessage.findMany({
      where:{shop:session.shop,direction:"OUTBOUND",conversation:{isDemo:false},...(statusFilter?{status:statusFilter}:{}),createdAt:dates,
        AND:[
          ...(cursor?[{OR:[{createdAt:{lt:cursor}},{createdAt:cursor,id:{lt:beforeId}}]}]:[]),
          ...(search?[{OR:[{text:match},{whatsappMessageId:match},{providerError:match},{conversation:{phoneNumber:match}},{conversation:{customerName:match}}]}]:[]),
        ]},
      orderBy:[{createdAt:"desc"},{id:"desc"}],take:51,
      select:{id:true,type:true,text:true,status:true,whatsappMessageId:true,clientRequestId:true,providerError:true,createdAt:true,conversation:{select:{phoneNumber:true,customerName:true}}},
    });
    const ids=messages.map(m=>m.whatsappMessageId).filter((v):v is string=>Boolean(v));
    const recipientIds=messages.map(m=>/^campaign-recipient:([^:]+)(?::attempt-\d+)?$/.exec(m.clientRequestId??"")?.[1]).filter((v):v is string=>Boolean(v));
    const automationJobIds=messages.map(m=>/^automation:([^:]+)(?::attempt-\d+)?$/.exec(m.clientRequestId??"")?.[1]).filter((v):v is string=>Boolean(v));
    const [events,recipients,automationJobs]=await Promise.all([
      ids.length?prisma.whatsAppMessageStatusEvent.findMany({where:{shop:session.shop,whatsappMessageId:{in:ids}},select:{whatsappMessageId:true,status:true,eventAt:true,providerError:true}}):[],
      recipientIds.length?prisma.whatsAppCampaignRecipient.findMany({where:{shop:session.shop,id:{in:recipientIds}},select:{id:true,campaign:{select:{name:true,templateName:true}}}}):[],
      automationJobIds.length?prisma.automationTestJob.findMany({where:{shop:session.shop,id:{in:automationJobIds}},select:{id:true,workflowName:true,templateName:true}}):[],
    ]);
    const byRecipient=new Map(recipients.map(r=>[r.id,r]));
    const byAutomationJob=new Map(automationJobs.map(j=>[j.id,j]));
    const byMessage=new Map<string,typeof events>();
    for(const event of events){const existing=byMessage.get(event.whatsappMessageId)??[];existing.push(event);byMessage.set(event.whatsappMessageId,existing);}
    rows=messages.map(m=>{
      const r=byRecipient.get(/^campaign-recipient:([^:]+)(?::attempt-\d+)?$/.exec(m.clientRequestId??"")?.[1]??"");
      const aj=byAutomationJob.get(/^automation:([^:]+)(?::attempt-\d+)?$/.exec(m.clientRequestId??"")?.[1]??"");
      const history=byMessage.get(m.whatsappMessageId??"")??[];
      const at=(status:string)=>history.find(e=>e.status===status)?.eventAt??null;
      const reason=m.providerError??history.find(e=>e.status==="FAILED")?.providerError??(m.status==="FAILED"?"Historical failure: provider reason was not recorded.":null);
      return {id:m.id,providerMessageId:m.whatsappMessageId??"",recipientPhone:m.conversation.phoneNumber,customerName:m.conversation.customerName,campaignName:r?.campaign.name??(aj?`Automation · ${aj.workflowName}`:null),templateName:r?.campaign.templateName??aj?.templateName??null,type:m.type,text:m.text,status:m.status,error:reason,createdAt:m.createdAt,sentAt:at("SENT"),deliveredAt:at("DELIVERED"),readAt:at("READ"),failedAt:at("FAILED")};
    });
  }
  const hasMore=rows.length>50;
  rows=rows.slice(0,50);
  const last=rows[rows.length-1];
  const params=new URLSearchParams({source,q:search,status:statusFilter,from:fromRaw,to:toRaw,...(campaignId?{campaignId}:{})});
  const latestUrl="/app/logs?"+params.toString();
  if(last){params.set("before",last.createdAt.toISOString());params.set("beforeId",last.id);}
  const ids=rows.map(r=>r.providerMessageId).filter(Boolean);
  const prices=ids.length?await prisma.whatsAppDeliveryPrice.findMany({
    where:{shop:session.shop,whatsappMessageId:{in:ids}},select:{whatsappMessageId:true,category:true,units:true}
  }):[];
  const byId=new Map(prices.map(p=>[p.whatsappMessageId,p]));
  const detail=source==="campaign"&&campaignId?(await campaignReports(session.shop,[campaignId])).get(campaignId):null;
  return {detail,filters:{source,q:search,status:statusFilter,from:fromRaw,to:toRaw,campaignId},summaries,summaryNextUrl,rows:rows.map(r=>({...r,cost:messageCost(r.status,byId.get(r.providerMessageId)),createdAt:r.createdAt.toISOString(),sentAt:r.sentAt?.toISOString()??null,deliveredAt:r.deliveredAt?.toISOString()??null,readAt:r.readAt?.toISOString()??null,failedAt:r.failedAt?.toISOString()??null})),totalRows:rows.length,latestUrl,nextUrl:hasMore?"/app/logs?"+params.toString():null,olderPage:Boolean(cursor)};
};

const localDateTime = (value: string | null) =>
  indiaTime(value);

export default function MessageLogsPage() {
  const data = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  useVisibleRefresh(!data.olderPage);
  if(data.filters.source==="summary") return (
    <s-page inlineSize="large" heading="Message Logs">
      <section className="bc-log-workspace">
        <header><h1 style={{margin:"0 0 6px"}}>Message Logs</h1><p style={{color:"var(--bc-muted)"}}>Campaign performance and delivery history. Open a campaign to inspect every recipient.</p></header>
        <nav style={{display:"flex",gap:12,flexWrap:"wrap"}} aria-label="Message log views"><strong>Campaigns</strong><Link to="/app/logs?source=messages">All outbound attempts</Link></nav>
        <Form key={data.latestUrl} method="get" className="bc-log-controls"><label>Campaign or template<input name="q" type="search" defaultValue={data.filters.q} placeholder="Search campaigns"/></label><label>From<input name="from" type="date" defaultValue={data.filters.from}/></label><label>To<input name="to" type="date" defaultValue={data.filters.to}/></label><button className="bc-button bc-button-primary" type="submit">Apply filters</button><Link to="/app/logs" className="bc-button">Clear</Link></Form>
        {data.summaries.map(c=><article className="bc-log-card" key={c.id}>
          <div className="bc-log-card-title"><h2 style={{fontSize:16,margin:"0 0 6px"}}><Link to={"/app/logs?source=campaign&campaignId="+encodeURIComponent(c.id)}>{c.name}</Link></h2><small style={{color:"var(--bc-muted)"}}>{c.templateName} · {localDateTime(c.createdAt)} · {c.status}</small>{c.scheduledAt&&<div><small>Scheduled {localDateTime(c.scheduledAt)}</small></div>}</div>
          <div className="bc-log-card-metrics">{[{label:"Audience",value:c.audience},{label:"Sent",value:c.sent},{label:"Est. spend",value:c.spend},{label:"Delivered",value:c.delivered,color:"var(--bc-success)"},{label:"Read",value:c.read},{label:"Failed",value:c.failed,color:"var(--bc-danger)"},{label:"Pending / sent",value:c.pending}].map(m=><div key={m.label} className="bc-log-metric"><strong style={{color:m.color}}>{typeof m.value==="number"?m.value.toLocaleString("en-IN"):m.value}</strong><small>{m.label}</small></div>)}</div>
          <div style={{flexBasis:"100%",display:"flex",justifyContent:"space-between",gap:8,flexWrap:"wrap",fontSize:12,color:"var(--bc-muted)"}}><span>Delivered includes read. Other outcomes: {c.other}.</span><Link to={"/app/logs?source=campaign&campaignId="+encodeURIComponent(c.id)}>View recipients →</Link></div>
        </article>)}
        {!data.summaries.length&&<p>No campaigns match these filters.</p>}
        <div style={{display:"flex",justifyContent:"flex-end",gap:10}}>{data.olderPage&&<Link to={"/app/logs?"+new URLSearchParams({q:data.filters.q,from:data.filters.from,to:data.filters.to}).toString()}>Newest campaigns</Link>}{data.summaryNextUrl&&<Link to={data.summaryNextUrl}>Older campaigns</Link>}</div>
      </section>
    </s-page>
  );
  const cell = { padding: 10, borderTop: "1px solid var(--bc-border)", verticalAlign: "top" } as const;
  const muted = { color: "var(--bc-muted)", fontSize: 12 } as const;
  return (
    <s-page inlineSize="large" heading="WhatsApp Message Logs">
      <section className="bc-log-workspace">
        <header>
          <h1 style={{ margin: "0 0 6px" }}>WhatsApp Message Logs</h1>
          <p style={muted}>Provider message IDs and delivery/read updates received through the connected Meta WhatsApp Cloud API.</p>
        </header>
        <nav><Link to="/app/logs">← Campaigns</Link></nav>
        {data.detail&&<section className="bc-spend" aria-label="Full campaign totals">
          <strong>Full campaign</strong><span>Sent {data.detail.sent}</span>
          <span>Delivered {data.detail.delivered}</span><span>Read {data.detail.counts.READ??0}</span>
          <span>Failed {data.detail.counts.FAILED??0}</span><span>Billable {data.detail.paid}</span>
          <strong>Est. spend {data.detail.spend}</strong>
        </section>}
        <small>Estimated Meta costs use India base rates before taxes. Unpriced messages are excluded from spend.</small>
        <Form key={data.latestUrl} method="get" className="bc-log-controls">
          {data.filters.campaignId&&<input type="hidden" name="campaignId" value={data.filters.campaignId}/> }
          <label style={{display:"grid",gap:5,fontSize:13}}>View<select name="source" defaultValue={data.filters.source}><option value="campaign">Campaign recipients</option>{!data.filters.campaignId&&<option value="messages">All outbound messages / attempts</option>}</select></label>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>Search
            <input type="search" name="q" defaultValue={data.filters.q} placeholder="Phone, campaign, text or message ID" />
          </label>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>Status
            <select name="status" defaultValue={data.filters.status}>
              <option value="">All statuses</option>
              {["QUEUED","PROCESSING","PENDING","SENT","DELIVERED","READ","FAILED","SKIPPED","CANCELLED","NEEDS_REVIEW"].map(status => <option key={status} value={status}>{status}</option>)}
            </select>
          </label>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>From<input type="date" name="from" defaultValue={data.filters.from} /></label>
          <label style={{ display: "grid", gap: 5, fontSize: 13 }}>To<input type="date" name="to" defaultValue={data.filters.to} /></label>
          <button className="bc-button bc-button-primary" type="submit" disabled={navigation.state !== "idle"}>{navigation.state === "idle" ? "Apply filters" : "Applying…"}</button>
          <Link to={"/app/logs?"+new URLSearchParams({source:data.filters.source,...(data.filters.campaignId?{campaignId:data.filters.campaignId}:{})}).toString()} className="bc-button" style={{ textDecoration: "none" }}>Clear</Link>
        </Form>
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <strong>{data.totalRows.toLocaleString("en-IN")} records on this page</strong>
          <span style={muted}>Filtered in the database. 50 records per page; the latest page refreshes automatically. Campaign recipients show queue status; outbound messages show individual attempts and message bodies.</span>
        </div>
        <div style={{ overflowX: "auto", border: "1px solid var(--bc-border)", borderRadius: 10, background: "var(--bc-surface)" }}>
          <table style={{ width: "100%", minWidth: 840, borderCollapse: "collapse" }}>
            <thead><tr>{["Time / recipient","Message / campaign","Status","Sent","Delivered","Read","Est. cost","Failure"].map(label => <th key={label} style={{ padding: 10, textAlign: "left", background: "var(--bc-surface-muted)" }}>{label}</th>)}</tr></thead>
            <tbody>
              {data.rows.map(row => (
                <tr key={row.id}>
                  <td style={cell}><strong>{row.customerName || row.recipientPhone}</strong><div style={muted}>{row.recipientPhone}</div><div style={muted}>{localDateTime(row.createdAt)}</div></td>
                  <td style={{ ...cell, maxWidth: 340 }}><strong>{row.campaignName || "Inbox message"}</strong><div style={muted}>{row.templateName || row.type}</div><div style={{ fontSize: 12, overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{row.text || "Campaign send attempt; message body is available in the conversation history."}</div></td>
                  <td style={cell}><strong>{row.status}</strong><details style={{...muted,maxWidth:220,overflowWrap:"anywhere"}}><summary>Provider details</summary>{row.providerMessageId||"No provider ID returned"}</details></td>
                  <td style={cell}>{localDateTime(row.sentAt)}</td>
                  <td style={cell}>{localDateTime(row.deliveredAt)}</td>
                  <td style={cell}>{localDateTime(row.readAt)}</td><td style={cell}>{row.cost}</td>
                  <td style={{ ...cell, maxWidth: 260, color: row.error ? "var(--bc-danger)" : "var(--bc-muted)" }}>{row.error || (row.failedAt ? localDateTime(row.failedAt) : "—")}</td>
                </tr>
              ))}
              {data.rows.length === 0 && <tr><td colSpan={8} style={{ padding: 24, color: "var(--bc-muted)", textAlign: "center" }}>No message records match these filters. Real sends and provider status callbacks will appear here.</td></tr>}
            </tbody>
          </table>
        </div>
        <div style={{display:"flex",gap:10,justifyContent:"flex-end"}}>{data.olderPage && <Link className="bc-button" to={data.latestUrl}>Newest records</Link>}{data.nextUrl && <Link className="bc-button" to={data.nextUrl}>Older records</Link>}</div>
      </section>
    </s-page>
  );
}
