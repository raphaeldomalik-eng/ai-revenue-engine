import {commercialResults,workforce,guidance,roleNames,splitAction} from "../src/incoming-leads/workforce.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { reviewedReferrals, routeWork, directProgress, commercialReview, reviewNote, type Change } from "../src/incoming-leads/commercial-review.ts";

const lead={id:"a",owner_id:"owner",stage:"NEW",next_action:"Verify need",follow_up_at:"2030-01-01T12:00:00Z",lead_classification:"GENUINE_PROSPECT"};
const plan:Change={id:"plan",actor_id:"director",action:"SET_WORK_PLAN",created_at:"2026-01-01",new_values:lead};
const note=(decision:string,date:string,actor="owner"):Change=>({id:date,actor_id:actor,action:"ADD_NOTE",created_at:date,
  previous_values:lead,new_values:{id:lead.id,note:reviewNote("plan",decision,"Source 5")}});
const accept=note("Accepted","2026-01-02"), result=note("Next step agreed","2026-01-03");
test("only the assigned actor can accept a current plan with evidence",()=>{
  for(const invalid of [note("Accepted","2026-01-02","director"),{...accept,previous_values:{...lead,owner_id:"other"}},
    {...accept,new_values:{id:"a",note:reviewNote("plan","Accepted"," ")}}]) {
    assert.equal(commercialReview(lead,[plan,invalid]).status,"Awaiting acceptance");
  }
  assert.equal(commercialReview(lead,[accept,plan]).status,"Accepted");
  assert.equal(commercialReview({...lead,owner_id:null},[accept,plan]).status,"Unassigned");
});
test("one outcome per accepted plan survives reload and replacement without inheriting acceptance",()=>{
  assert.equal(commercialReview(lead,[plan,result]).completed.length,0);
  const log=[result,result,accept,plan];
  const work=commercialReview(lead,JSON.parse(JSON.stringify(log)));
  assert.equal(work.status,"Outcome recorded");
  assert.equal(work.completed.length,1);
  assert.equal(work.completed[0].evidence,"Source 5");
  const next=commercialReview(lead,[...log,{...plan,id:"next",created_at:"2026-01-04"}]);
  assert.equal(next.status,"Awaiting acceptance");
  assert.equal(next.completed.length,1);
  assert.equal(lead.stage,"NEW");
});
test("holds, exclusions, service and opportunities route separately",()=>{
  for(const patch of [{stage:"LOST"},{hold_reason:"review"},{is_test:true},{lead_classification:"COMPETITOR"}]){
    assert.equal(commercialReview({...lead,...patch},[plan,accept]).status,"Restricted");
  }
  assert.equal(commercialReview({...lead,stage:"TRIAL_ACTIVE"},[]).role,"Inbound & Response Agent");
  assert.equal(commercialReview({...lead,product_opportunity_id:"o"},[]).role,"Opportunity Manager");
});

test("direct progression separates service, holds, unassigned work and referenced conversions",()=>{
  const direct={...lead,highest_intent_source_category:"DEMO_REQUEST",product_opportunity_id:"opp"};
  const r=directProgress([direct,{...direct,id:"b",owner_id:null},{...direct,id:"c",stage:"TRIAL_ACTIVE"},
    {...direct,id:"d",hold_reason:"Review"},{...direct,id:"e",stage:"CONVERTED",conversion_reference:"receipt"},
    {...direct,id:"f",stage:"CONVERTED"},{...direct,id:"g",is_test:true},lead],new Date("2031-01-01"));
  assert.deepEqual([r.total,r.open,r.held,r.active,r.planned,r.overdue,r.unassigned,r.opportunities,r.converted,r.referenced],
    [6,3,1,2,1,1,1,1,2,1]);
  assert.deepEqual(r.decisions.map(d=>d.leadId),["a","b"]);
});

test("same UTC deadline survives database and browser formats but time changes invalidate",()=>{
  assert.equal(commercialReview({...lead,follow_up_at:"2030-01-01T12:00:00.000+00:00"},[plan,accept]).status,"Accepted");
  assert.equal(commercialReview({...lead,follow_up_at:"2030-01-01T12:01:00Z"},[plan,accept]).status,"Confirm work plan");
});

test("retained research routes internal work without converting it to contact permission",()=>{
  const l={...lead,account_id:"account"};
  const w=commercialReview(l,[]);
  const evidence=[{id:"source",claim:"Ticket desk needs review"}];
  assert.equal(routeWork(l,w,{}).role,"Commercial Researcher");
  assert.equal(routeWork(l,w,{evidence}).role,"Buyer & Contact Researcher");
  assert.equal(routeWork(l,w,{evidence,contact:{verification_status:"VERIFIED"}}).role,"Sales Engagement");
  assert.equal(routeWork({...l,stage:"TRIAL_ACTIVE"},w,{evidence}).guard,true);
});
test("only reviewed referrals on the same opportunity inform progression",()=>{
  const l={...lead,product_opportunity_id:"opp"};
  const w=commercialReview(l,[]);
  const opportunity={id:"opp",stage:"proposal"};
  const r={kind:"interested",decision:"REFERRED",opportunity_id:"opp",id:"r",observed_at:"2026-01-01"};
  for(const wrong of [{...r,opportunity_id:"other"},{...r,decision:"DISMISSED"}]){
    assert.equal(routeWork(l,w,{opportunity,responses:[wrong]}).referral,undefined);
  }
  assert.equal(routeWork(l,w,{opportunity,responses:[r]}).referral,"r");
  assert.equal(routeWork(l,w,{responseState:"unavailable"}).guard,true);
  assert.equal(routeWork(l,w,{opportunity:{...opportunity,stage:"lost"}}).guard,true);
});
test("recorded exceptions are routed to a human for decision",()=>{
  const review=commercialReview(lead,[plan,accept,note("Decision needed","2026-01-04")]);
  assert.equal(routeWork(lead,review,{}).role,"Human Commercial Owner");
});

test("only accountable same-account review activities can supply referral evidence",()=>{
  const row={account_id:"a",opportunity_id:"o",occurred_at:"2026-01-01",summary:"REFERRED",
    activity_type:"OUTREACH_RESPONSE_REVIEW",metadata:{responseId:"receipt",reviewer:"operator"}};
  const actual=reviewedReferrals([row,{...row,account_id:"b"},{...row,opportunity_id:"other"},
    {...row,metadata:{}},{...row,activity_type:"NOTE"},{...row,summary:"DISMISSED"}],"a","o");
  assert.deepEqual(actual,[{id:"receipt",opportunity_id:"o",observed_at:"2026-01-01",decision:"REFERRED"}]);
});

test("handoff links a completed plan to a fresh responsibility without inheriting acceptance",()=>{
  const next={...lead,owner_id:"second",next_action:"Review evidence",follow_up_at:"2030-01-04"};
  const transfer={...plan,id:"next",actor_id:"owner",created_at:"2026-01-04",previous_values:lead,new_values:next};
  const log=[plan,accept,result,transfer];
  const work=commercialReview(next,log);
  assert.equal(work.status,"Awaiting acceptance");
  assert.equal(work.handoff?.owner,"owner");
  assert.equal(work.handoff?.evidence,"Source 5");
  assert.equal(commercialReview(next,[plan,accept,transfer]).handoff,undefined);
  assert.equal(commercialReview(next,[...log,{...transfer,id:"replacement",created_at:"2026-01-05"}]).handoff,undefined);
  assert.equal(commercialReview(next,[plan,accept,result,{...transfer,previous_values:next}]).handoff,undefined);
  assert.equal(commercialReview(next,[plan,accept,result,{...transfer,actor_id:"other"}]).handoff,undefined);
  const received={...accept,actor_id:"second",created_at:"2026-01-05",previous_values:next,
    new_values:{id:lead.id,note:reviewNote("next","Accepted","Follow-up reviewed")}};
  assert.equal(commercialReview(next,[...log,received]).status,"Accepted");
});

test("V3 work queues preserve accepted ownership and completed history without inventing decisions",()=>{
  assert.equal(roleNames.length,10);
  for(const role of roleNames)assert.deepEqual(splitAction(role+" — Check fit"),{role,action:"Check fit"});
  const rows=[lead,{...lead,id:"held",hold_reason:"Await proof"},{...lead,id:"trial",stage:"TRIAL_ACTIVE"},
    {...lead,id:"test",is_test:true},{...lead,id:"closed",stage:"LOST"}];
  const history=[plan,accept].map(c=>({...c,incoming_lead_id:lead.id}));
  const report=workforce(rows,history,new Date("2031-01-01"));
  assert.equal(report.cases.length,4);
  assert.equal(report.cases[0].state,"Overdue");
  assert.equal(report.cases.find(c=>c.id==="held")?.state,"Blocked");
  assert.equal(report.cases.find(c=>c.id==="trial")?.role,"Inbound & Response Agent");
  assert.equal(report.cases.find(c=>c.id==="closed")?.state,"Closed");
  assert.equal(report.accepted,1);
  for(const [decision,role] of [["Segment unclear","Market Intelligence"],["Decision needed","Revenue Director"],["Offer review requested","Marketing Planner"],["False positive","RevOps & Learning"]]){
    const change=note(decision,"2026-01-03");
    const row=workforce([lead],[...history,{...change,incoming_lead_id:lead.id}]).cases[0];
    assert.equal(row.role,role);
    assert.equal(row.state,"Outcome recorded");
    assert.equal(row.due,null);
    const advice=guidance(lead,commercialReview(lead,[plan,accept,change]),{});
    assert.equal(advice.proof,"Source 5");
    assert.ok(advice.unknowns.length && advice.expected);
  }
});

test("commercial learning excludes self reports, unrelated wins and duplicated receipts",()=>{
  const event=(id:string,action:string,milestone:object,opp="o"):Change=>({
    id,action,actor_id:"owner",created_at:"2026-01-05",
    new_values:{id:"a",stage:"CONVERTED",product_opportunity_id:opp,milestone,conversion_reference:"C"} as Change["new_values"]
  });
  const exchange=event("conversation","RECORD_CONVERSATION",{twoWay:true,source:"s",receipt:"call"});
  const referral=event("referral","LINK_OPPORTUNITY",{conversationId:"conversation"});
  const win=event("win","RECORD_WIN",{receipt:"order"});
  const conversion=event("customer","PROGRESS_OPPORTUNITY",{receipt:"C",winId:"win"});
  const history=[exchange,referral,win,conversion,conversion];
  assert.deepEqual(commercialResults(history,"o"),{conversation:true,referred:true,won:true,confirmed:true,lost:false,channel:"Unknown"});
  const self={...conversion,new_values:{...conversion.new_values!,opportunity:{conversion_route:"SELF_SERVICE"}}};
  assert.equal(commercialResults([win,self],"o").channel,"Self-service");
  assert.equal(commercialResults([self],"o").channel,null);
  assert.equal(commercialResults(history,"other").confirmed,false);
  assert.equal(commercialResults([referral,win,conversion],"o").referred,false);
  assert.equal(commercialResults([exchange,referral,conversion],"o").confirmed,false);
  const feedback=note("Improvement proposed","2026-01-04");
  const report=workforce([lead],[plan,accept,feedback,feedback].map(c=>({...c,incoming_lead_id:"a"})));
  assert.equal(report.cases[0].feedback.length,1);
  assert.equal(report.cases[0].feedback[0].commitment,"Source 5");
  assert.equal(report.cases[0].minutes,2880);
  assert.equal(report.cases[0].onTime,1);
  assert.equal(report.cases[0].feedback[0].action,lead.next_action);
  assert.equal(report.cases[0].result.conversation,false);
});
