import test from "node:test";
import assert from "node:assert/strict";
import {forecastSummary,ticketingStatement} from "../src/incoming-leads/commercial-value.ts";

test("one forecast per opportunity, unknown is not zero and won is not forecast",()=>{
  const rows=["a","a","b","c","d","e"].map(opportunityId=>({opportunityId,result:{won:opportunityId==="e"}}));
  const result=forecastSummary(rows,["a","b","c","e"].map(id=>({id,estimated_value:id==="c"?null:id==="a"?10:0,currency:id==="b"?"USD":"GBP",stage:"proposal"})));
  assert.deepEqual(result,{total:5,unknown:2,closed:1,groups:[{currency:"GBP",count:1,amount:10},{currency:"USD",count:1,amount:0}]});
});

test("S8 EventSuite snapshot counts orders once and never allocates aggregate revenue to leads",()=>{
  const startDate="2026-12-01",endDate="2026-12-02";
  const feed={ok:true,tenantId:"t",sourceRevision:"one",contractVersion:"ticketing-intelligence/v1",
    attributionSnapshots:[{order_id:"a"},{order_id:"a"},{}],snapshot:{metadata:{dateRange:{startDate,endDate}},
    commercial:{byCurrency:{GBP:{grossRevenue:100,processedRefundAmount:20,netRevenue:80,voidedOrders:1},USD:{netRevenue:9}}}}};
  const report=ticketingStatement(feed,"t",startDate,endDate)!;
  assert.equal(report.uniqueSnapshotOrders,1);
  assert.equal(report.unidentified,1);
  assert.equal(report.amounts[0]?.net,80);
  assert.equal(report.amounts[1]?.net,null);
  assert.equal(report.reversedAmount,null);
  assert.equal(report.attributedNet,null);
  assert.equal(ticketingStatement(feed,"other",startDate,endDate),null);
  assert.equal(ticketingStatement(feed,"t",startDate,startDate),null);
});
