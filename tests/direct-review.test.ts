import test from "node:test";
import assert from "node:assert/strict";
import {directReview} from "../src/incoming-leads/commercial-review.ts";

test("direct review separates proposed responsibility, retained source and missing plan",()=>{
  const lead={id:"a",stage:"NEW",highest_intent_source_category:"TALK_TO_SALES",identity_review_state:"RESOLVED"};
  const source={incoming_lead_id:"a",source_category:"TALK_TO_SALES",product_code:"event-suite",occurred_at:"2026-06-14",processing_state:"PROCESSED",environment:"PRODUCTION",is_test:false};
  const result=directReview([lead,{...lead,id:"b",lead_classification:"EXISTING_CUSTOMER"},{...lead,id:"c",hold_reason:"Review"}],
    [source,{...source,source_category:"DEMO_REQUEST"},{...source,is_test:true},{...source,incoming_lead_id:"b"},{...source,environment:"TEST"},{...source,processing_state:"FAILED"}]);
  assert.equal(result.decisions.length,1);
  const item=result.decisions[0];
  assert.equal(item.evidence?.length,2);
  assert.equal(item.assigned,false);
  assert.deepEqual(item.missing,["owner","next action","follow-up date"]);
  assert.equal(directReview([lead],null).decisions[0].evidence,null);
  assert.equal(directReview([lead],[]).decisions[0].role,"RevOps & Learning");
  assert.equal(directReview([{...lead,identity_review_state:"UNKNOWN"}],[source]).decisions[0].role,"Discovery & Identity Team");
});
