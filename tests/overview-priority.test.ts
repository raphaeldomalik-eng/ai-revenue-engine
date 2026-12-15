import test from "node:test";
import assert from "node:assert/strict";
import { prioritiseOverview,queueTotal } from "../src/operator-ui/overview-priority.ts";
import type { OperatorOverview } from "../src/operator-ui/logic.ts";
const base={
  refreshedAt:"2026-12-15",inbound:{followUpDue:900},prospects:{identityDecisions:0},
  research:{failedToday:0,activeOrPartialRuns:0},attention:[{kind:"INBOUND_FOLLOW_UP",id:"obsolete"}],recentChanges:[]
} as unknown as OperatorOverview;
const item={id:"one",total_count:"45"};
test("full queue counts survive limiting, hold reviews take precedence and shared IDs appear once",()=>{
  const report=prioritiseOverview(base,[item],[item],[item],[item]);
  assert.equal(report.inbound.followUpDue,45);
  assert.equal(report.highestValueAction.href,"/operator/incoming-leads?view=follow-up-due");
  assert.deepEqual(report.attention.map(i=>i.id),["one"]);
  assert.equal(prioritiseOverview(base,[],[item],[item],[item]).highestValueAction.href,"/operator/incoming-leads/one");
});
test("no fabricated decision on empty queues or inconsistent counts",()=>{
  assert.equal(prioritiseOverview(base,[],[],[item],[]).highestValueAction.kind,"CLEAR");
  assert.throws(()=>queueTotal([{...item,total_count:0}]));
  assert.throws(()=>prioritiseOverview(base,[],[],[],[item]));
  assert.throws(()=>queueTotal([{...item,total_count:"unknown"}]));
  const identity=prioritiseOverview({...base,prospects:{...base.prospects,identityDecisions:2}},[],[],[],[]);
  assert.equal(identity.highestValueAction.href,"/operator/prospects?saved=NEEDS_REVIEW");
});
