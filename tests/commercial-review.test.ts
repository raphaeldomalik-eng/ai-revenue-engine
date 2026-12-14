import test from "node:test";
import assert from "node:assert/strict";
import { commercialReview, reviewNote, type Change } from "../src/incoming-leads/commercial-review.ts";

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
