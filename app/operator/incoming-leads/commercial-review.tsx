"use client";
import { useState } from "react";
import { commercialReview, results, reviewNote, type Change } from "../../../src/incoming-leads/commercial-review";
import type { AttentionLead } from "../../../src/incoming-leads/attention";

export function CommercialReview({lead,changes,userId,members,disabled,save}:{
  lead:AttentionLead;changes:Change[];userId?:string;members:{user_id:string;display_name?:string}[];
  disabled:boolean;save:(action:string,value:Record<string,unknown>)=>Promise<void>;
}) {
  const work=commercialReview(lead,changes);
  const [evidence,setEvidence]=useState("");
  const [decision,setDecision]=useState("");
  const label=(id?:string|null)=>!id?"Unassigned":id===userId?"You":members.find(m=>m.user_id===id)?.display_name||"Teammate "+id.slice(0,8);
  const accept=work.status==="Awaiting acceptance";
  const own=!!userId && lead.owner_id===userId;
  return <section className="attention-next-step" aria-label="Commercial responsibility">
    <strong>{work.role} · {work.status}</strong>
    <p>{work.goal} {work.why}</p>
    <p>Recommended next step — {work.next}</p>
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
        onClick={()=>void save("ADD_NOTE",{note:reviewNote(work.planId!,accept?"Accepted":decision,evidence)})}>
        {accept?"Accept responsibility":"Record outcome"}</button>
      <p>Review notes preserve the current stage and due date. Update the plan separately. No message is sent.</p>
    </fieldset>}
    {!!work.completed.length && <details><summary>Recorded outcomes ({work.completed.length})</summary>
      {[...work.completed].reverse().map((r,i)=><p key={i}><b>{r.decision}</b> · {r.action} · {r.evidence} · {label(r.owner)} · {new Date(r.at).toLocaleString()}</p>)}
    </details>}
  </section>;
}
