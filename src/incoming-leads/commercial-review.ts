import { assessLeadAttention, leadSegment, type AttentionLead } from "./attention.ts";
import { isExcludedClassification } from "./workspace.ts";

export type Change = {
  id:string; actor_id:string; action:string; created_at:string;
  previous_values?:AttentionLead; new_values?:AttentionLead & {note?:string};
};
export const results = ["Next step agreed","Awaiting evidence","Decision needed","No further action","Qualified conversation reported","Referral requested","Objection recorded","Proposal reviewed","Loss reason recorded","Segment unclear","Offer review requested","False positive","Improvement proposed","No change observed"] as const;
const prefix = "Work review · ";
export function reviewNote(plan:string, decision:string, evidence:string) {
  return prefix+plan+" · "+decision+" · "+evidence.trim();
}
function samePlan(a:AttentionLead|undefined,b:AttentionLead) {
  return a?.id===b.id && a.owner_id===b.owner_id && Date.parse(a.follow_up_at??'')===Date.parse(b.follow_up_at??'') &&
    a.next_action===b.next_action && a.product_opportunity_id===b.product_opportunity_id &&
    a.stage===b.stage && a.lead_classification===b.lead_classification && !a.hold_reason;
}

// Only the RPC's stored actor and locked before-image can substantiate a handoff.
// An operator statement never counts as a contact, conversion or attributed revenue.
export function commercialReview(lead:AttentionLead, changes:Change[], now=new Date()) {
  const attention=assessLeadAttention(lead,now);
  const service=leadSegment(lead)!=="NEW_PROSPECT";
  const blocked=!!lead.is_test || !!lead.hold_reason ||
    isExcludedClassification(lead.lead_classification??"NEEDS_REVIEW") ||
    ["CONVERTED","LOST","DISQUALIFIED"].includes(lead.stage??"");
  const role=blocked?"Human Commercial Owner":service?"Inbound & Response Agent":
    lead.product_opportunity_id?"Opportunity Manager":
    lead.lead_classification==="GENUINE_PROSPECT"?"Commercial Researcher":"Inbound & Response Agent";
  const goal=blocked?"Review the restriction. No commercial action.":
    service?"Resolve the service or trial request.":lead.product_opportunity_id?
    "Agree the next opportunity milestone.":"Confirm fit and decide whether to qualify.";
  const history=[...changes].sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
  let plan:Change|undefined;
  let accepted:Change|undefined;
  let outcome:Change|undefined;
  const completed:{decision:string;evidence:string;at:string;owner:string;action:string;planId:string;acceptedAt:string;commitment:string;elapsedMinutes:number;onTime:boolean}[]=[];
  let handoff:typeof completed[number]|undefined;
  for(const row of history) {
    if(row.action!=="ADD_NOTE") {
      if(row.action==="SET_WORK_PLAN" || (plan && (!row.new_values || !plan.new_values ||
        !samePlan(row.new_values,plan.new_values)))) {
        // Only connect consecutive plans through a real, completed responsibility.
        // An editable action label alone cannot establish a prior decision.
        const last=completed.at(-1);
        handoff=row.action==="SET_WORK_PLAN" && outcome && plan && last?.planId===plan.id &&
          plan.new_values && samePlan(row.previous_values,plan.new_values) &&
          row.actor_id===last.owner && row.new_values?.owner_id && row.new_values.owner_id!==last.owner
          ?last:undefined;
        plan=row.action==="SET_WORK_PLAN"?row:undefined;
        accepted=outcome=undefined;
      }
      continue;
    }
    const snapshot=plan?.new_values;
    const note=row.new_values?.note;
    if(!plan || outcome || !snapshot?.owner_id || snapshot.id!==lead.id || row.actor_id!==snapshot.owner_id ||
      !samePlan(row.previous_values,snapshot) || typeof note!=="string" || !snapshot.next_action?.trim() ||
      !snapshot.follow_up_at || !note.startsWith(prefix+plan.id+" · ")) continue;
    const [decision,...parts]=note.slice((prefix+plan.id+" · ").length).split(" · ");
    const evidence=parts.join(" · ").trim();
    if(!evidence) continue;
    if(decision==="Accepted" && !accepted) accepted=row;
    else if(accepted && Date.parse(accepted.created_at)<Date.parse(row.created_at) && results.some(v=>v===decision)) {
      outcome=row;
      completed.push({decision,evidence,at:row.created_at,owner:row.actor_id,action:snapshot.next_action,planId:plan.id,
        acceptedAt:accepted.created_at,
        commitment:accepted.new_values!.note!.slice((prefix+plan.id+" · Accepted · ").length).trim(),
        elapsedMinutes:Math.floor((Date.parse(row.created_at)-Date.parse(accepted.created_at))/60000),
        onTime:Date.parse(row.created_at)<=Date.parse(snapshot.follow_up_at)});
    }
  }
  const current=!blocked && lead.owner_id && lead.next_action?.trim() && lead.follow_up_at &&
    plan && samePlan(plan.new_values,lead) ? plan:undefined;
  const status=blocked?"Restricted":!lead.owner_id?"Unassigned":!current?"Confirm work plan":
    outcome?"Outcome recorded":accepted?"Accepted":"Awaiting acceptance";
  return {handoff:current?handoff:undefined,acceptance:current && accepted ? accepted.new_values?.note?.split(' · ').slice(3).join(' · ') : undefined,role,goal,status,planId:current?.id,assignedBy:current?.actor_id,completed,
    why:attention?.why || (lead.product_opportunity_id?"Linked opportunity on record.":"Review the recorded lead history."),
    next:blocked?goal:outcome && current?"Review the result and update the plan or stage.":attention?.nextStep || lead.next_action || "Set a dated work plan."};
}

// S1 / S8: measure unique lead records, keeping customer declarations separate
// from financial attribution. Never infer conversations from a contact mark.
export function directProgress(rows:(AttentionLead & {conversion_reference?:string|null})[],now=new Date()) {
  const leads=rows.filter(l=>!l.is_test && ["DEMO_REQUEST","TALK_TO_SALES"].includes(l.highest_intent_source_category??""));
  const open=leads.filter(l=>!isExcludedClassification(l.lead_classification??"NEEDS_REVIEW") &&
    !["LOST","DISQUALIFIED","CONVERTED"].includes(l.stage??"") && leadSegment(l)==="NEW_PROSPECT");
  const held=open.filter(l=>l.hold_reason);
  const active=open.filter(l=>!l.hold_reason);
  const plan=active.filter(l=>l.owner_id && l.next_action?.trim() && Number.isFinite(Date.parse(l.follow_up_at??"")));
  const conversions=leads.filter(l=>l.stage==="CONVERTED");
  return {total:leads.length,open:open.length,held:held.length,active:active.length,
    unassigned:active.filter(l=>!l.owner_id).length,planned:plan.length,
    overdue:plan.filter(l=>Date.parse(l.follow_up_at!)<now.getTime()).length,
    opportunities:new Set(leads.map(l=>l.product_opportunity_id).filter(Boolean)).size,
    converted:conversions.length,referenced:conversions.filter(l=>l.conversion_reference?.trim()).length,
    decisions:active.map(l=>assessLeadAttention(l,now)).filter(item=>item!==null)
      .sort((a,b)=>a.rank-b.rank || (a.dueAt??"~").localeCompare(b.dueAt??"~") || a.leadId.localeCompare(b.leadId))
      .slice(0,5).map(({leadId,name,organisation,why,nextStep})=>({leadId,name,organisation,why,nextStep}))};
}

// Shared commercial history only. A review records a referral, never a delivered
// message, verified conversation, consent, or opportunity stage transition.
export type ReviewActivity = {activity_type:string;summary:string;opportunity_id:string;
  account_id:string;occurred_at:string;metadata?:{responseId?:string;reviewer?:string}};
export function reviewedReferrals(rows:ReviewActivity[],account:string,opportunity:string){
  return rows.filter(row=>account && opportunity && row.account_id===account && row.opportunity_id===opportunity &&
    row.activity_type==="OUTREACH_RESPONSE_REVIEW" && row.summary==="REFERRED" &&
    typeof row.metadata?.responseId==="string" && row.metadata.responseId &&
    typeof row.metadata.reviewer==="string" && row.metadata.reviewer)
    .map(row=>({id:row.metadata!.responseId!,decision:row.summary,opportunity_id:row.opportunity_id,observed_at:row.occurred_at}));
}

export type Signals = {
  submissions?:{id:string;source_category:string;occurred_at:string}[];
  evidence?:{id:string;claim?:string;observed_at?:string;source_title?:string}[];
  contact?:{verification_status?:string}|null;
  opportunity?:{id:string;stage:string;next_action?:string}|null;
  responses?:{id:string;decision:string;opportunity_id:string;observed_at:string}[]|null;
  responseState?:"unavailable"|"disabled"|"checked";
};

export function routeWork(lead:AttentionLead & {account_id?:string|null}, work:ReturnType<typeof commercialReview>, signals:Signals){
  const intake=signals.submissions?.find(s=>s.id && s.source_category);
  const research=signals.evidence?.find(e=>e.id && e.claim?.trim());
  const opportunity=lead.product_opportunity_id && signals.opportunity?.id===lead.product_opportunity_id ? signals.opportunity:null;
  const referral=opportunity && signals.responses?.find(r=>r.id && r.opportunity_id===opportunity.id &&
    r.decision==="REFERRED");
  const source=intake ? intake.source_category.toLowerCase().replaceAll("_"," ")+" · "+intake.id : "Lead record · "+lead.id;
  const last=work.completed.at(-1);
  const decision=(role:string,action:string,proof=source,guard=false)=>({role,action,proof,guard,
    reference:research?.claim?.slice(0,280),researchId:research?.id,referral:referral?.id});
  if(work.status==="Restricted") return decision("Human Commercial Owner",work.goal,source,true);
  if(leadSegment(lead)!=="NEW_PROSPECT") return decision("Inbound & Response Agent","Review the service request separately from sales.",source,true);
  if(signals.responseState==="unavailable") return decision("RevOps & Learning","Resolve missing response evidence before further engagement.",source,true);
  if(work.status==="Outcome recorded" && last){
    if(last.decision==="Decision needed" || last.decision==="Referral requested")
      return decision("Human Commercial Owner","Refer the documented decision to Don and record his disposition.",last.evidence,true);
    if(last.decision==="Awaiting evidence") return decision("Commercial Researcher","Reconcile missing evidence before qualification.",last.evidence,true);
    if(["False positive","Improvement proposed","No change observed"].includes(last.decision)) return decision("RevOps & Learning","Compare the prediction with the result. Retain the evidence for human review.",last.evidence,true);
    if(last.decision==="No further action" || last.decision==="Loss reason recorded")
      return decision("RevOps & Learning","Review closure and retain the learning. Do not restart engagement.",last.evidence,true);
    if(last.decision==="Objection recorded") return decision("Marketing Planner","Prepare an internal response brief for review.",last.evidence,true);
    return decision("Opportunity Manager","Review the reported result and verify stage evidence before progression.",last.evidence);
  }
  if(lead.product_opportunity_id && !opportunity) return decision("RevOps & Learning","Reconcile the missing opportunity record.",source,true);
  if(opportunity){
    if(["lost","disqualified","converted"].includes(opportunity.stage))
      return decision("RevOps & Learning","Check the terminal stage and disposition against its evidence.",opportunity.id,true);
    return decision("Opportunity Manager",referral?"Review the recorded referral with Don and confirm a dated milestone.":
      "Review the "+opportunity.stage.replaceAll("_"," ")+" opportunity and confirm a dated milestone.",
      referral?"Reviewed referral · "+referral.id:"Opportunity · "+opportunity.id);
  }
  if(!lead.account_id) return decision("Discovery & Identity Team","Confirm the organisation from retained records before qualification.");
  if(lead.lead_classification!=="GENUINE_PROSPECT") return decision("Inbound & Response Agent","Verify fit, prior contact and permitted treatment.");
  if(!research) return decision("Commercial Researcher","Review retained sources for buyer needs and counter-evidence.");
  if(signals.contact?.verification_status?.toUpperCase()!=="VERIFIED")
    return decision("Buyer & Contact Researcher","Verify the buyer and contact route without sending.",research.id);
  return decision("Sales Engagement","Prepare an internal engagement brief and verify consent and suppression before requesting approval.",research.id);
}


type DirectSource={incoming_lead_id:string;source_category:string;occurred_at:string;
  product_code:string;processing_state:string;environment:string;is_test:boolean};

// S9 OW-02/08. A retained enquiry is evidence of a request only.
export function directReview(rows:(AttentionLead & {identity_review_state?:string|null;conversion_reference?:string|null})[],
  sources:DirectSource[]|null,now=new Date()){
  const report=directProgress(rows,now);
  const decisions=report.decisions.map(decision=>{
    const lead=rows.find(row=>row.id===decision.leadId)!;
    const evidence=sources?.filter(s=>s.incoming_lead_id===lead.id && s.is_test===false &&
      s.environment==="PRODUCTION" && s.processing_state==="PROCESSED" &&
      ["TALK_TO_SALES","DEMO_REQUEST"].includes(s.source_category) && Number.isFinite(Date.parse(s.occurred_at)))
      .sort((a,b)=>Date.parse(b.occurred_at)-Date.parse(a.occurred_at))
      .map(s=>({date:s.occurred_at,product:s.product_code,request:s.source_category==="TALK_TO_SALES"?"Sales enquiry":"Demo request"}))??null;
    const resolved=lead.identity_review_state==="RESOLVED";
    const matched=evidence?.some(e=>e.request===(lead.highest_intent_source_category==="TALK_TO_SALES"?"Sales enquiry":"Demo request"));
    const review=!resolved?"Resolve the organisation and buyer identity before qualification.":
      !matched?"Reconcile the missing source with the retained timeline before qualification.":
      evidence!.length>1?"Compare the requests and prior activity. Check whether they reflect one buying need.":
      "Check the demo request against prior activity and confirm whether the need is still current.";
    const missing=[!lead.owner_id&&"owner",!lead.next_action?.trim()&&"next action",
      !Number.isFinite(Date.parse(lead.follow_up_at??""))&&"follow-up date"].filter(Boolean);
    return {...decision,evidence,review,role:!resolved?"Discovery & Identity Team":!matched?"RevOps & Learning":"Inbound & Response Agent",
      missing,assigned:!!lead.owner_id};
  });
  return {...report,decisions};
}
