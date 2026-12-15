"use client";
import { useState } from "react";
import { commercialReview, routeWork, type Signals, results, reviewNote, type Change } from "../../../src/incoming-leads/commercial-review";
import type { AttentionLead } from "../../../src/incoming-leads/attention";

export function CommercialReview({signals,prepare,prepareHandoff,lead,changes,userId,members,disabled,save}:{
  signals:Signals;prepareHandoff:(draft:string)=>void;prepare:(value:string)=>void;lead:AttentionLead;changes:Change[];userId?:string;members:{user_id:string;display_name?:string}[];
  disabled:boolean;save:(action:string,value:Record<string,unknown>)=>Promise<void>;
}) {
  const work=commercialReview(lead,changes);
  const route=routeWork(lead,work,signals);
  const [evidence,setEvidence]=useState("");
  const [decision,setDecision]=useState("");
  const label=(id?:string|null)=>!id?"Unassigned":id===userId?"You":members.find(m=>m.user_id===id)?.display_name||"Teammate "+id.slice(0,8);
  const accept=work.status==="Awaiting acceptance";
  const own=!!userId && lead.owner_id===userId;
  return <section className="attention-next-step" aria-label="Commercial responsibility">
    <strong>{route.role} · {work.status}</strong>
    <p>{route.guard?route.action:work.goal+" "+work.why}</p>
    <p style={{overflowWrap:"anywhere"}}>Supporting evidence · {route.proof}</p>
    {route.reference && <p>Research · {route.reference} <small>{route.researchId}</small></p>}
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
          evidence.trim()+" · "+route.role+" · "+route.proof.slice(0,180))})}>
        {accept?"Accept responsibility":"Record outcome"}</button>
      <p>Review notes preserve the current stage and due date. Update the plan separately. No message is sent.</p>
    </fieldset>}
    {!!work.completed.length && <details><summary>Recorded outcomes ({work.completed.length})</summary>
      {[...work.completed].reverse().map((r,i)=><p key={i}><b>{r.decision}</b> · {r.action} · {r.evidence} · {label(r.owner)} · {new Date(r.at).toLocaleString()}</p>)}
    </details>}
  </section>;
}

export function DirectProgress() {
  const [report,setReport]=useState<ReturnType<typeof import("../../../src/incoming-leads/commercial-review").directProgress>>();
  const [status,setStatus]=useState("");
  async function read(){
    setStatus("Loading");
    setReport(undefined);
    try {
      const res=await fetch("/api/incoming-leads?view=direct-progress",{cache:"no-store"});
      if(!res.ok) throw new Error();
      const data=await res.json();
      if(!Array.isArray(data.decisions)) throw new Error();
      setReport(data);
      setStatus("");
    } catch { setStatus("Complete direct enquiry figures unavailable."); }
  }
  return <section className="incoming-detail-card" aria-label="Direct sales enquiries">
    <button type="button" className="operator-button secondary" disabled={status==="Loading"} onClick={()=>void read()}>
      {report?"Refresh direct enquiry review":"Review demo and sales enquiries"}</button>
    <span role="status">{status}</span>
    {report && <>
      <p>All dates · {report.total} non-test leads with a demo or sales request as their highest intent, across all queue filters.</p>
      <p>{report.open} open prospects including {report.held} held · {report.unassigned} unassigned · {report.planned} of {report.active} active with a dated plan · {report.overdue} overdue plans</p>
      <p>{report.opportunities} distinct linked opportunities · {report.converted} recorded conversions, {report.referenced} with a reference. Revenue and conversations require separate evidence.</p>
      {report.decisions.length>0 && <><strong>Next decisions · up to five</strong>
        <ol>{report.decisions.map(d=><li key={d.leadId}><a className="table-action" href={"/operator/incoming-leads/"+encodeURIComponent(d.leadId)}>{d.organisation} · {d.name}</a>
          <p>{d.why} {d.nextStep}</p></li>)}</ol></>}
    </>}
  </section>;
}
