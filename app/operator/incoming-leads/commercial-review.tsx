"use client";
import { guidance,roleNames,type workforce } from "../../../src/incoming-leads/workforce";
import { forecastSummary,type Forecast } from "../../../src/incoming-leads/commercial-value";
import { useState,useEffect,useRef } from "react";
import { commercialReview, type Signals, results, reviewNote, type Change } from "../../../src/incoming-leads/commercial-review";
import type { AttentionLead } from "../../../src/incoming-leads/attention";

export function CommercialReview({signals,prepare,prepareHandoff,lead,changes,userId,members,disabled,save}:{
  signals:Signals;prepareHandoff:(draft:string)=>void;prepare:(value:string)=>void;lead:AttentionLead;changes:Change[];userId?:string;members:{user_id:string;display_name?:string}[];
  disabled:boolean;save:(action:string,value:Record<string,unknown>)=>Promise<void>;
}) {
  const work=commercialReview(lead,changes);
  const route=guidance(lead,work,signals);
  const [evidence,setEvidence]=useState("");
  const [decision,setDecision]=useState("");
  const label=(id?:string|null)=>!id?"Unassigned":id===userId?"You":members.find(m=>m.user_id===id)?.display_name||"Teammate "+id.slice(0,8);
  const accept=work.status==="Awaiting acceptance";
  const own=!!userId && lead.owner_id===userId;
  return <section className="attention-next-step" aria-label="Commercial responsibility">
    <strong>{route.role} · {work.status}</strong>
    <p>{route.guard?route.action:work.goal+" "+work.why}</p>
    <p style={{overflowWrap:"anywhere"}}>Supporting evidence · {route.proof}</p>
    <p>{route.basis} · {route.date?new Date(route.date).toLocaleDateString():"Date unknown"} · Evidence confidence {route.confidence}</p>
    <p>Why this matters · {route.dependency}. Expected result · {route.expected}.</p>
    {route.unknowns.length>0 && <p>Unknowns · {route.unknowns.join(" · ")}</p>}
    {route.reference && <p>Retained claim · {route.reference} <small>{route.researchId}</small></p>}
    {signals.responseState==="disabled" && lead.product_opportunity_id && <p>Response history unavailable in this view.</p>}
    {signals.responseState==="checked" && !route.referral && <p>No reviewed referral linked to this opportunity.</p>}
    {!route.guard && <p>Recommended next step — {route.action}</p>}
    {work.planId && <p>Agreed action · {lead.next_action}</p>}
    {work.acceptance && <p>Accepted on the basis of {work.acceptance}</p>}
    {!disabled && work.status!=="Restricted" && !work.planId &&
      <button type="button" className="operator-button secondary" onClick={()=>prepare(route.role+" — "+route.action+" ["+route.proof.slice(0,160)+"]")}>
        Use in work plan</button>}
    {work.handoff && <p style={{overflowWrap:"anywhere"}}>Handoff from {label(work.handoff.owner)} · {work.handoff.decision} · {work.handoff.evidence} · {new Date(work.handoff.at).toLocaleString()}</p>}
    {work.status==="Outcome recorded" && work.planId && <>
      <p>Review the result, choose the next owner and set a new date. The recipient must accept the new plan.</p>
      {!disabled && own && !["No further action","Loss reason recorded"].includes(work.completed.at(-1)?.decision??"") &&
        <button type="button" className="operator-button secondary"
          onClick={()=>prepareHandoff(route.role+" — "+route.action)}>
          Prepare handoff</button>}
    </>}
    <p>{work.assignedBy && <>Assigned by {label(work.assignedBy)} · </>}Responsible owner — {label(lead.owner_id)}
      {lead.follow_up_at && <> · Due {new Date(lead.follow_up_at).toLocaleString()}</>}</p>
    {work.status==="Confirm work plan" && <p>Save the current plan below before accepting responsibility.</p>}
    {own && work.planId && (accept || work.status==="Accepted") && <fieldset disabled={disabled}>
      <legend>{accept?"Accept this plan":"Record the result of this action"}</legend>
      {!accept && <label>Outcome<select value={decision} onChange={e=>setDecision(e.target.value)}>
        <option value="">Choose outcome</option>{results.map(result=><option key={result}>{result}</option>)}
      </select></label>}
      <label>{accept?"Reason and supporting evidence":"Evidence reference and what changed"}
        <textarea value={evidence} maxLength={700} onChange={e=>setEvidence(e.target.value)} /></label>
      <button type="button" className="operator-button" disabled={!evidence.trim()||(!accept&&!decision)}
        onClick={()=>void save("ADD_NOTE",{note:reviewNote(work.planId!,accept?"Accepted":decision,
          evidence.trim()+" · "+route.role+" · Expected "+route.expected+" · "+route.proof.slice(0,180))})}>
        {accept?"Accept responsibility":"Record outcome"}</button>
      <p>Review notes preserve the current stage and due date. Update the plan separately. No message is sent.</p>
    </fieldset>}
    {!!work.completed.length && <details><summary>Recorded outcomes ({work.completed.length})</summary>
      {[...work.completed].reverse().map(r=><article key={r.planId} style={{overflowWrap:"anywhere"}}>
        <p><b>{r.action}</b> · {label(r.owner)}</p>
        <p>Accepted {new Date(r.acceptedAt).toLocaleString()} · {r.commitment}</p>
        <p><b>{r.decision}</b> · {r.evidence}</p>
        <p>Recorded {new Date(r.at).toLocaleString()} · {r.elapsedMinutes} whole minutes after acceptance · {r.onTime?"By due time":"After due time"}</p>
      </article>)}
    </details>}
  </section>;
}

function useReportGeneration(reset:()=>void){
  const generation=useRef(0);
  const clear=useRef(reset);
  useEffect(()=>{clear.current=reset;},[reset]);
  useEffect(()=>{
    const invalidate=()=>{generation.current++;clear.current();};
    window.addEventListener("incoming-lead-updated",invalidate);
    const restore=(e:PageTransitionEvent)=>{if(e.persisted)invalidate();};
    window.addEventListener("pageshow",restore);
    return ()=>{generation.current++;window.removeEventListener("pageshow",restore);window.removeEventListener("incoming-lead-updated",invalidate);};
  },[]);
  return generation;
}

export function DirectProgress() {
  const [report,setReport]=useState<ReturnType<typeof import("../../../src/incoming-leads/commercial-review").directReview>>();
  const [status,setStatus]=useState("");
  const generation=useReportGeneration(()=>{setReport(undefined);setStatus("Work changed. Refresh direct enquiries.");});
  async function read(){
    const request=++generation.current;
    setStatus("Loading");
    setReport(undefined);
    try {
      const res=await fetch("/api/incoming-leads?view=direct-progress",{cache:"no-store"});
      if(request!==generation.current)return;
      if(res.status===403||res.status===401)return setStatus("Access denied.");
      if(!res.ok) throw new Error();
      const data=await res.json();
      if(request!==generation.current)return;
      if(!Array.isArray(data.decisions)) throw new Error();
      setReport(data);
      setStatus("");
    } catch { if(request===generation.current)setStatus("Complete direct enquiry figures unavailable."); }
  }
  return <><WorkQueue/><section className="incoming-detail-card" aria-label="Direct sales enquiries">
    <button type="button" className="operator-button secondary" disabled={status==="Loading"} onClick={()=>void read()}>
      {report?"Refresh direct enquiry review":"Review demo and sales enquiries"}</button>
    <span role="status">{status}</span>
    {report && <>
      <p>All dates · {report.total} non-test leads with a demo or sales request as their highest intent, across all queue filters.</p>
      <p>{report.open} open prospects including {report.held} held · {report.unassigned} unassigned · {report.planned} of {report.active} active with a dated plan · {report.overdue} overdue plans</p>
      <p>{report.opportunities} distinct linked opportunities · {report.converted} recorded conversions, {report.referenced} with a reference. Revenue and conversations require separate evidence.</p>
      {report.decisions.length>0 && <><strong>Next decisions · up to five</strong>
        <ol>{report.decisions.map(d=><li key={d.leadId}><a className="table-action" href={"/operator/incoming-leads/"+encodeURIComponent(d.leadId)}>{d.organisation} · {d.name}</a>
          <p>{d.evidence===null?"Source history unavailable.":d.evidence?.length?d.evidence.map(e=>e.request+" · "+e.product+" · "+new Date(e.date).toLocaleDateString("en-GB",{timeZone:"UTC"})).join(" / "):"No matching processed enquiry found."}</p>
          <p>Suggested review · {d.review}</p>
          <p>Proposed responsibility · {d.role} · {d.assigned?"Owner assigned":"Awaiting allocation"}</p>
          <p>{d.missing?.length?"Plan needs "+d.missing.join(", ")+".":"Check acceptance in the work plan."} Record the decision and evidence in the case. No contact is authorised by this review.</p></li>)}</ol></>}
    </>}
  </section></>;
}

type Queue=ReturnType<typeof workforce>&{forecasts?:Forecast[];userId:string;members:{user_id:string;display_name?:string}[]};
function CommercialResults({cases:rows,forecasts}:Pick<Queue,"cases"|"forecasts">){
  const forecast=forecastSummary(rows,forecasts);
  const conversations=rows.filter(c=>c.result.conversation);
  const referred=conversations.filter(c=>c.result.referred);
  const customers=referred.filter(c=>c.result.confirmed && (c.result.channel==="Live demo"||c.result.channel==="Business enquiry"));
  const rate=conversations.length? (100*customers.length/conversations.length).toFixed(1)+"%":"Unavailable";
  const outcomes=rows.reduce((n,c)=>n+c.outcomes,0);
  const onTime=rows.reduce((n,c)=>n+c.onTime,0);
  const minutes=rows.reduce((n,c)=>n+c.minutes,0);
  const feedback=rows.flatMap(c=>c.feedback.map(f=>({...f,id:c.id,name:c.name})))
    .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
  return <details><summary>Commercial results and learning · {feedback.length} feedback records</summary>
    <p>Matching cases, all dates. Each lead counts once per milestone. A reported result alone does not establish a sale.</p>
    <p>{conversations.length} evidenced conversations · {referred.length} linked to opportunities · {referred.filter(c=>c.result.won).length} with buyer agreement · {customers.length} with a confirmed assisted conversion · {referred.filter(c=>c.result.lost).length} with a loss</p>
    <p>Conversation to confirmed assisted conversion · {rate}. {rows.filter(c=>!c.result.referred&&(c.result.won||c.result.lost||c.result.confirmed)).length} cases with results outside the evidenced referral chain are excluded.</p>
    <p>Confirmed conversions by recorded route · {["Self-service","Live demo","Business enquiry","Unknown"].map(route=>route+" "+rows.filter(c=>c.result.channel===route).length).join(" · ")}. Includes confirmed cases outside the referral chain. Route does not establish revenue attribution.</p>
    <p>Completed work · {outcomes?onTime+" of "+outcomes+" recorded by the due time · "+Math.round(minutes/outcomes)+" minutes on average from acceptance to recorded result":"No recorded results"}</p>
    <h4>Commercial value</h4>
    <p>{forecast.total} distinct linked opportunities · {forecast.closed} won or closed · {forecast.unknown} without a usable forecast</p>
    <p>Open forecast · {forecast.groups.map(g=>g.currency+" "+g.amount.toLocaleString("en-GB",{maximumFractionDigits:6})+" across "+g.count).join(" · ")||"No recorded amount"}</p>
    <p>Agreed value unavailable. A win records buyer agreement without a verified amount.</p>
    <p>Settlements, refunds, reversals and net revenue unavailable. No reconciled order amounts are linked to these cases.</p>
    <p>Attributable research cost unavailable. Programme budgets do not establish case spend.</p>
    <h4>Feedback for human review</h4>
    {!feedback.length && <p>No feedback recorded for this selection.</p>}
    <ol>{feedback.map(f=><li key={f.planId}>
      <a className="table-action" href={"/operator/incoming-leads/"+encodeURIComponent(f.id)}>{f.name}</a>
      <p>{new Date(f.at).toLocaleDateString()} · {f.action} · {f.decision}</p>
      <p>{f.evidence}</p>
    </li>)}</ol>
    <p>Proposals do not change commercial policy.</p>
  </details>;
}
function WorkQueue(){
  const [data,setData]=useState<Queue>();
  const generation=useReportGeneration(()=>{setData(undefined);setStatus("Work changed. Refresh responsibilities.");});
  const [status,setStatus]=useState("");
  const [role,setRole]=useState("");
  const [state,setState]=useState("");
  const [mine,setMine]=useState(false);
  async function read(){
    const request=++generation.current;
    setStatus("Loading");setData(undefined);
    try {
      const response=await fetch("/api/incoming-leads?view=workforce",{cache:"no-store"});
      if(request!==generation.current)return;
      if(response.status===403)return setStatus("Access denied.");
      if(!response.ok)throw Error();
      const report=await response.json();
      if(request!==generation.current)return;
      if(!Array.isArray(report.cases))throw Error();
      setData(report);setStatus("");
    }catch{if(request===generation.current)setStatus("Complete work history unavailable. Refresh before deciding.");}
  }
  const selected=data?.cases.filter(c=>(!mine||c.owner===data.userId)&&(!role||c.role===role)&&
    (!state||c.state===state||(state==="Completed actions"&&c.outcomes>0)||(state==="Overdue"&&c.overdue)));
  return <section className="incoming-detail-card" aria-label="Workforce responsibilities">
    <button className="operator-button secondary" type="button" disabled={status==="Loading"} onClick={()=>void read()}>
      {data?"Refresh responsibilities":"Review workforce responsibilities"}</button>
    <span role="status">{status}</span>
    {data && selected && <>
      <p>All non-test incoming leads through {new Date(data.asOf).toLocaleString()} · {data.cases.length} cases · {data.accepted} of {data.plans} current plans accepted · {data.received} of {data.handoffs} current handoffs accepted · {data.outcomes} recorded outcomes across all plans</p>
      <label>Responsibility<select value={role} onChange={e=>setRole(e.target.value)}><option value="">All responsibilities</option>{roleNames.map(r=><option key={r}>{r}</option>)}</select></label>
      <label>Work status<select value={state} onChange={e=>setState(e.target.value)}><option value="">All work</option>
        {["Blocked","Pending","Overdue","Awaiting acceptance","Accepted","Outcome recorded","Completed actions","Closed"].map(v=><option key={v}>{v}</option>)}</select></label>
      <label><input type="checkbox" checked={mine} onChange={e=>setMine(e.target.checked)}/> My work</label>
      <p role="status">{selected.length} matching cases · overdue work and outstanding decisions first</p>
      <CommercialResults forecasts={data.forecasts} cases={selected}/>
      <ol>{selected.map(c=><li key={c.id}>
        <a className="table-action" href={"/operator/incoming-leads/"+encodeURIComponent(c.id)}>{c.name}</a> · {c.state} {c.handoff?"· Handoff":""}
        <p>{c.assigned?"Planned":"Suggested"} · {c.role} · {c.owner?data.members.find(m=>m.user_id===c.owner)?.display_name||"Assigned reviewer":"Unassigned"} · {c.due?new Date(c.due).toLocaleString():"No open date"}</p>
        <p>{c.hold||c.source?.replaceAll("_"," ")||"Source unknown"} · {c.next}</p>
        {c.last && <p>Last outcome · {c.last}</p>}
      </li>)}</ol>
    </>}
  </section>;
}
