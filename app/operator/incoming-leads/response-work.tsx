"use client";

import { useEffect, useState } from "react";
import type { TodayData } from "./today-board";

const endpoint = "/api/ai-sales/outreach/review";
type Work = {
  response_id:string; account_name:string|null; purpose:string; kind:string; evidence_ref:string;
  owner_id:string|null; due_at:string; handoff:string; priority:string; overdue:boolean;
  next_action:string; observed_at:string; remaining_count:number; reviewed_at:string|null;
  decision:string|null; feedback:string|null; opportunity_id:string|null; choices:{id:string;stage:string}[]|null;
};
const actions:Record<string,string> = {
  VERIFY_BINDING:"Check the recipient and original message before linking this response.",
  VERIFY_STOP:"Confirm contact has stopped and check pending follow-ups.",
  VERIFY_STOP_BINDING:"A signed stop could not be linked to an AIRE send. This address is held from further contact. Dismiss only if the stop is not genuine.",
  RECONCILE_WITH_PROVIDER:"Check the provider record before any further contact. Do not retry.",
  VERIFY_ADDRESS:"Check the address and confirm the bounce.",
  REFER_TO_DON:"Assess buying interest and refer the right opportunity to Don.",
  REVIEW_INFORMATION_REQUEST:"Identify the information requested and prepare an answer for approval.",
  REVIEW_OBJECTION:"Review the concern with Don and agree a response.",
  REVIEW_NONCOMMERCIAL:"Review in the original service context. No sales referral.",
  VERIFY_NEW_CONTACT:"Verify the referral and contact permission.",
  REVIEW_RETURN_DATE:"Check the return date before planning follow-up.",
  HUMAN_REVIEW:"Check the original evidence and resolve the uncertainty."
};
const words = (v:string) => v.toLowerCase().replaceAll("_"," ");
const date = (v:string) => new Date(v).toLocaleString();
export function ResponseWork({data,mine,label}:{data:TodayData;mine:boolean;label:(id:string|null)=>string}) {
  const [rows,setRows] = useState<Work[]|null>(null);
  const [done,setDone] = useState(false);
  const [offset,page] = useState(0);
  const [version,reload] = useState(0);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [hidden,hide] = useState(false);
  useEffect(()=>{
    const controller = new AbortController();
    setRows(null);
    setError("");
    fetch(endpoint+"?mine="+mine+"&done="+done+"&offset="+offset,{cache:"no-store",signal:controller.signal})
      .then(async response=>{
        if (response.status===404) { hide(true); return; }
        if (!response.ok) throw new Error();
        const list = await response.json();
        if (!Array.isArray(list)) throw new Error();
        if (!controller.signal.aborted) setRows(list);
      }).catch(()=>{ if (!controller.signal.aborted) setError("Communication reviews unavailable."); });
    return ()=>controller.abort();
  },[mine,done,offset,version]);
  async function save(id:string,action:string,form?:HTMLFormElement) {
    setBusy(true);
    const fields = form ? Object.fromEntries(new FormData(form)) : {};
    try {
      const response = await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({...fields,id,action,due:fields.due ? new Date(String(fields.due)).toISOString():undefined})});
      if (response.status!==204) throw new Error();
      page(0);
      reload(v=>v+1);
    } catch { setError("Change unconfirmed. Refresh and check the latest record before trying again."); }
    finally { setBusy(false); }
  }
  if (hidden) return null;
  return <section aria-label="Communication reviews">
    <div className="attention-toolbar">
      <strong>Communication reviews {rows && "("+ (rows[0]?.remaining_count ?? 0) +")"}</strong>
      <div className="attention-toggle">
        {["Decisions needed","Completed"].map((title,i)=><button key={title} type="button" disabled={busy}
          aria-pressed={done===Boolean(i)} className={done===Boolean(i)?"active":undefined}
          onClick={()=>{page(0);setDone(Boolean(i));}}>{title}</button>)}
        <button type="button" disabled={busy} onClick={()=>reload(v=>v+1)}>Refresh</button>
      </div>
    </div>
    {error ? <p role="alert">{error}</p> : !rows ? <p role="status">Checking communications…</p> :
      !rows.length ? <p>No reviews in this selection.</p> :
      <ol className="attention-list">{rows.map((r,i)=>{
        const own = r.owner_id===data.userId;
        const urgent = ["STOP","EXCEPTION"].includes(r.priority);
        return <li key={r.response_id} className={"attention-card "+(!done && (urgent||r.overdue)?"attention-urgent":"attention-review")}>
          <span className="attention-rank">{offset+i+1}</span>
          <div className="attention-body" style={{overflowWrap:"anywhere"}}>
            <div className="attention-title"><strong>{r.account_name||"Unmatched message"}</strong>
              <span>{words(r.purpose)} · {r.kind==="interested"?"Buying interest":words(r.kind)}</span>
              <span className="attention-reason">{done ? words(r.decision||"completed") : urgent ? "Urgent review" : "Decision needed"}</span>
            </div>
            <p>{done ? r.feedback : actions[r.next_action] || actions.HUMAN_REVIEW}</p>
            <p>{r.handoff==="UNASSIGNED"?"Unassigned":label(r.owner_id)} · {done && r.reviewed_at ?
              "Completed "+date(r.reviewed_at) : words(r.handoff)+" · "+(r.overdue?"Overdue":"Due")+" "+date(r.due_at)}</p>
            {r.opportunity_id && <p>Referred to Don · Opportunity {r.opportunity_id}</p>}
            <details><summary>{done?"Evidence":"Review and assign"} · {date(r.observed_at)}</summary>
              <p>Evidence reference {r.evidence_ref}</p>
              {!done && <fieldset disabled={busy} style={{minWidth:0,overflowWrap:"anywhere"}}>
                <legend>Review only. No messages will be sent.</legend>
                <form onSubmit={e=>{e.preventDefault();void save(r.response_id,"assign",e.currentTarget);}}>
                  <label>Reviewer <select required name="owner" defaultValue={r.owner_id||""}>
                    <option value="">Choose reviewer</option>
                    {data.members.filter(m=>["operator","admin"].includes(m.member_role.toLowerCase())).map(m=>
                      <option key={m.user_id} value={m.user_id}>{label(m.user_id)}</option>)}</select></label>
                  <label>Follow-up (local time) <input type="datetime-local" name="due" required /></label>
                  <button type="submit" className="operator-button">Save assignment</button>
                </form>
                {own && r.handoff==="AWAITING_ACCEPTANCE" && <button type="button" className="operator-button"
                  onClick={()=>void save(r.response_id,"accept")}>Accept responsibility</button>}
                {own && r.handoff==="ACCEPTED" && <form onSubmit={e=>{e.preventDefault();void save(r.response_id,"review",e.currentTarget);}}>
                  <label>Decision <select required name="decision" defaultValue="">
                    <option value="">Choose outcome</option><option value="VERIFIED">Verified</option>
                    <option value="DISMISSED">Dismissed</option>
                    {!!r.choices?.length && <option value="REFERRED">Refer to Don</option>}</select></label>
                  {!!r.choices?.length && <label>Opportunity for referral only <select style={{maxWidth:"100%"}} name="opportunity">
                    <option value="">No referral</option>{r.choices.map(o=><option key={o.id} value={o.id}>{words(o.stage)} · {o.id}</option>)}
                  </select></label>}
                  <label>Outcome and evidence <textarea required name="feedback" maxLength={500}/></label>
                  <button type="submit" className="operator-button">Record outcome</button>
                </form>}
              </fieldset>}
            </details>
          </div>
        </li>;
      })}</ol>}
    {offset>0 && <button disabled={busy} type="button" onClick={()=>page(offset-5)}>Previous reviews</button>}
    {rows && offset+rows.length<rows[0]?.remaining_count &&
      <button disabled={busy} type="button" onClick={()=>page(offset+5)}>More reviews</button>}
  </section>;
}
