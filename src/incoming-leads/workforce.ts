import { commercialReview, routeWork, type Change, type Signals } from "./commercial-review.ts";
import { leadSegment, type AttentionLead } from "./attention.ts";

// V3 §§14,16,17,22–23. A responsibility describes the work, never a permission.
export const roles = {
  "Revenue Director":["Commercial exception or priority","Record a decision with Don and its rationale"],
  "Market Intelligence":["Segment or fit is uncertain","Document the segment and contrary evidence"],
  "Discovery & Identity Team":["Organisation unresolved","Confirm the correct organisation or retain the hold"],
  "Commercial Researcher":["Buyer need needs corroboration","Record supported need, counter-evidence or a gap"],
  "Marketing Planner":["Offer or objection needs review","Prepare a relevant offer for human review"],
  "Buyer & Contact Researcher":["Buyer path is unverified","Document a verified route or an explicit gap"],
  "Sales Engagement":["Contact and permission are separate","Prepare an internal brief and check permissions"],
  "Inbound & Response Agent":["Intent or service request needs triage","Record a disposition and next step"],
  "Opportunity Manager":["Progress requires buyer agreement","Confirm the next milestone or record why progress stopped"],
  "RevOps & Learning":["Outcome or evidence needs reconciliation","Record the result and propose a reviewable improvement"]
} as const;
export type Responsibility=keyof typeof roles;
export const roleNames=Object.keys(roles) as Responsibility[];
export function splitAction(action?:string|null){
  const role=roleNames.find(r=>action?.startsWith(r+" — "));
  return {role,action:role?action!.slice(role.length+3):action??""};
}
export type Case=AttentionLead & {account_id?:string|null;identity_review_state?:string|null;created_at?:string};
export function guidance(lead:Case,work:ReturnType<typeof commercialReview>,signals:Signals){
  const route=routeWork(lead,work,signals);
  const last=work.status==="Outcome recorded"?work.completed.at(-1):undefined;
  const intake=signals.submissions?.[0];
  const restricted=work.status==="Restricted" || leadSegment(lead)!=="NEW_PROSPECT" || signals.responseState==="unavailable";
  let role:Responsibility=roleNames.find(r=>r===route.role)??"Revenue Director";
  let action=route.action;
  if(!restricted && last?.decision==="Segment unclear"){
    role="Market Intelligence";action="Compare the segment with retained demand evidence before prioritising.";
  } else if(!restricted && last?.decision==="Offer review requested"){
    role="Marketing Planner";action="Prepare a proposed offer using the documented need. No publication.";
  } else if(!restricted && !last && lead.identity_review_state && lead.identity_review_state!=="RESOLVED"){
    role="Discovery & Identity Team";action="Resolve conflicting identity evidence before commercial progression.";
  }
  const unknowns=[
    !intake && "Original enquiry unavailable",
    (!lead.account_id || lead.identity_review_state!=="RESOLVED") && "Organisation not confirmed",
    !route.reference && "Buyer need not independently corroborated",
    signals.contact?.verification_status?.toUpperCase()!=="VERIFIED" && "Buyer route unverified",
    signals.responseState!=="checked" && "Response history not assessed"
  ].filter((x):x is string=>!!x);
  const assigned=work.planId && !last?splitAction(lead.next_action).role:undefined;
  const responsible=assigned??role;
  const proof=last?.evidence??route.proof;
  return {...route,role:responsible,action:assigned?splitAction(lead.next_action).action:action,proof,
    dependency:roles[responsible][0],expected:roles[responsible][1],
    date:last?.at??intake?.occurred_at??lead.created_at,
    basis:last?"Owner report":intake?"Recorded enquiry":"Lead record",
    confidence:restricted?"Restricted":!intake || !lead.account_id?"Limited":unknowns.length?"Partial":"Corroborated",
    unknowns};
}
// Only structured receipts count. Free-text outcomes remain operator feedback.
export function commercialResults(history:Change[],opportunity?:string|null){
  const events=history.map(c=>({...c,value:c.new_values as (Change["new_values"] & {
    milestone?:{source?:string;twoWay?:boolean;receipt?:string;winId?:string;conversationId?:string};
    conversion_reference?:string;opportunity?:{conversion_route?:string|null};
  })|undefined}));
  const conversations=new Set(events.filter(c=>c.action==="RECORD_CONVERSATION" &&
    c.value?.milestone?.twoWay===true && c.value.milestone.source && c.value.milestone.receipt).map(c=>c.id));
  const linked=events.filter(c=>opportunity && c.value?.product_opportunity_id===opportunity);
  const referred=linked.some(c=>c.action==="LINK_OPPORTUNITY" && conversations.has(c.value?.milestone?.conversationId??""));
  const wins=new Set(linked.filter(c=>c.action==="RECORD_WIN"&&c.value?.milestone?.receipt).map(c=>c.id));
  const confirmation=linked.find(c=>c.action==="PROGRESS_OPPORTUNITY" && c.value?.stage==="CONVERTED" &&
    c.value.conversion_reference && c.value.conversion_reference===c.value.milestone?.receipt &&
    wins.has(c.value?.milestone?.winId??""));
  const confirmed=!!confirmation;
  const route=confirmation?.value?.opportunity?.conversion_route;
  const channel=!confirmed?null:route==="SELF_SERVICE"?"Self-service":
    route==="QUALIFIED_LIVE_DEMO"?"Live demo":route==="BUSINESS_OPPORTUNITY_ENQUIRY"?"Business enquiry":"Unknown";
  const lost=linked.some(c=>c.action==="PROGRESS_OPPORTUNITY" && c.value?.stage==="LOST");
  return {conversation:conversations.size>0,referred,won:wins.size>0,lost,confirmed,channel};
}

export function workforce(rows:Case[],changes:(Change & {incoming_lead_id:string})[],now=new Date()){
  const byLead=new Map<string,Change[]>();
  for(const c of changes){
    const group=byLead.get(c.incoming_lead_id)??[];
    group.push(c);byLead.set(c.incoming_lead_id,group);
  }
  const cases=rows.filter(l=>!l.is_test).map(lead=>{
    const work=commercialReview(lead,byLead.get(lead.id)??[],now);
    const last=work.completed.at(-1);
    const done=work.status==="Outcome recorded";
    const closed=["CONVERTED","LOST","DISQUALIFIED"].includes(lead.stage??"");
    const blocked=work.status==="Restricted"&&!closed;
    const due=blocked?lead.hold_review_at:lead.follow_up_at;
    const overdue=!!due && !closed && !done && Date.parse(due)<now.getTime();
    const high=["DEMO_REQUEST","TALK_TO_SALES"].includes(lead.highest_intent_source_category??"");
    const advice=guidance(lead,work,{opportunity:lead.product_opportunity_id?{id:lead.product_opportunity_id,stage:lead.stage??"unknown"}:null});
    const state=closed?"Closed":blocked?"Blocked":done?"Outcome recorded":overdue?"Overdue":
      work.status==="Accepted"?"Accepted":work.status==="Awaiting acceptance"?"Awaiting acceptance":"Pending";
    const next=closed?"Review closure evidence":blocked?lead.hold_review_condition||"Review restriction only":
      !lead.owner_id?"Assign an eligible reviewer":!work.planId?"Agree a dated work plan":
      done?advice.action:work.status==="Awaiting acceptance"?"Accept responsibility or return for review":lead.next_action;
    const result=commercialResults(byLead.get(lead.id)??[],lead.product_opportunity_id);
    const feedback=work.completed.filter(c=>["False positive","Improvement proposed","Offer review requested","Segment unclear","No change observed"].includes(c.decision));
    return {result,feedback,opportunityId:lead.product_opportunity_id,id:lead.id,name:lead.organisation_name||lead.display_name||"Unnamed enquiry",
      role:closed?"RevOps & Learning":advice.role,assigned:!!work.planId && !!splitAction(lead.next_action).role && !done,
      owner:lead.owner_id,state,due:done||closed?null:due,overdue,high,next,hold:lead.hold_reason,
      handoff:!!work.handoff,accepted:work.status==="Accepted"||done,plan:!!work.planId,
      outcomes:work.completed.length,onTime:work.completed.filter(x=>x.onTime).length,
      minutes:work.completed.reduce((n,c)=>n+c.elapsedMinutes,0),last:last?.decision,source:lead.highest_intent_source_category,
      priority:closed?7:overdue?0:blocked?5:done && last?.decision==="Decision needed"?1:high?2:work.handoff?3:4};
  }).sort((a,b)=>a.priority-b.priority||(a.due??"~").localeCompare(b.due??"~")||a.id.localeCompare(b.id));
  return {asOf:now.toISOString(),cases,plans:cases.filter(c=>c.plan).length,accepted:cases.filter(c=>c.accepted).length,
    outcomes:cases.reduce((n,c)=>n+c.outcomes,0),handoffs:cases.filter(c=>c.handoff).length,
    received:cases.filter(c=>c.handoff&&c.accepted).length};
}
