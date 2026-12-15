import test from "node:test";
import assert from "node:assert/strict";
import { reviewNote } from "../src/incoming-leads/commercial-review.ts";
import { qualificationEvidence } from "../src/incoming-leads/qualification.ts";

const lead={id:"lead",owner_id:"owner",next_action:"Investigate need",follow_up_at:"2026-12-17T09:00:00Z",
  updated_at:"v1",account_id:"account",contact_id:"contact",identity_review_state:"RESOLVED",stage:"NEW",lead_classification:"NEEDS_REVIEW"};
const plan={id:"plan",created_at:"2026-12-14",actor_id:"admin",action:"SET_WORK_PLAN",new_values:lead};
const acceptance={id:"accept",created_at:"2026-12-15",actor_id:"owner",action:"ADD_NOTE",previous_values:lead,
  new_values:{id:lead.id,note:reviewNote("plan","Accepted","Evidence reviewed")}};
const source={id:"demo",incoming_lead_id:"lead"};
const input={version:"v1",plan:"plan",source:"demo",fit:"Confirmed need"};
test("qualification binds the accepted plan and original enquiry",()=>{
  const history=[plan,acceptance];
  assert.match(qualificationEvidence(lead,history,"owner",input,source)!.reason,/Confirmed need · Submission demo · Accepted plan plan/);
  for(const patch of [{identity_review_state:"AMBIGUOUS_ACCOUNT"},{owner_id:"other"},{stage:"LOST"},{is_test:true},
    {originating_source_category:"TRIAL_STARTED"},{hold_reason:"pause"},{contact_id:null},{product_opportunity_id:"o"},
    {updated_at:"v2"},{lead_classification:"EXISTING_CUSTOMER"}]){
    assert.equal(qualificationEvidence({...lead,...patch},history,"owner",input,source),null);
  }
  assert.equal(qualificationEvidence(lead,[plan],"owner",input,source),null);
  assert.equal(qualificationEvidence(lead,history,"other",input,source),null);
  assert.equal(qualificationEvidence(lead,history,"owner",input,{...source,incoming_lead_id:"other"}),null);
  assert.equal(qualificationEvidence(lead,history,"owner",{...input,fit:" "},source),null);
});
