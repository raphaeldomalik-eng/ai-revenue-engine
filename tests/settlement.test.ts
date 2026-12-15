import {test} from "node:test";
import assert from "node:assert/strict";
import {commercialReturn,reconcileConsentedSettlement,reconcilePaidSales} from "../src/incoming-leads/settlement.ts";

const scope={tenantId:"T",beneficiaryId:"B",currencyCode:"GBP",statementId:"S",sourceRevision:"r1",version:1};
const line={...scope,sourceId:"s",eventId:"E",orderId:"O",orderItemId:"1",grossPaidAmount:100,
  processedRefundAmount:25,chargebackAmount:5,netEligibleSales:70,sourceAuthorities:{commercial:"authoritative"}};
const totals={currencyCode:"GBP",grossPaidSales:100,processedRefunds:25,chargebacks:5,netEligibleSales:70,
  outstandingAmount:0,previousSettlements:0,approvedAdjustments:0};
const paid={identity:{...scope,eventIds:["E"]},metadata:{status:"paid",sourceRevision:"r1",warnings:[]},
  lines:[line,line],totalsByCurrency:{GBP:totals},adjustments:[],reconciliation:{warnings:[]}};
const link={tenantId:"T",orderId:"O",opportunityId:"P",consentReference:"consent",route:"assisted" as const};
test("paid statement reconciles processed refunds and chargebacks once per item",()=>{
  const r=reconcilePaidSales(paid,scope,[link,link])!;
  assert.equal(r.matched.length,1);
  assert.equal(r.matched[0].eligibleMinor,7000);
  assert.equal(r.refundMinor,2500);
  assert.equal(r.chargebackMinor,500);
  assert.equal(reconcilePaidSales(paid,scope,[{...link,route:"self-service"}])?.matched[0].route,"self-service");
  assert.equal(reconcilePaidSales(paid,scope,[link,{...link,opportunityId:"other"}])?.unmatchedMinor,7000);
  assert.equal(reconcilePaidSales(paid,scope,[{...link,consentReference:""}])?.unmatchedOrders,1);
  assert.equal(reconcilePaidSales(paid,scope,[{...link,tenantId:"other"}])?.matched.length,0);
});
test("unpaid, cross-scope, revised, conflicting and incomplete statements fail closed",()=>{
  for(const change of [{currencyCode:"ZAR"},{version:2},{tenantId:"other"},{beneficiaryId:"other"}])
    assert.equal(reconcilePaidSales(paid,{...scope,...change},[link]),null);
  for(const change of [{metadata:{...paid.metadata,status:"draft"}},{lines:[line,{...line,grossPaidAmount:200}]},
    {lines:[]},{adjustments:[{}]},{lines:[{...line,sourceAuthorities:{commercial:"estimated"}}]}])
    assert.equal(reconcilePaidSales({...paid,...change},scope,[link]),null);
});
test("recognised net and billed costs require separate same-period evidence",()=>{
  const key={tenantId:"T",opportunityId:"P",currencyCode:"GBP",period:"2026-12"};
  const sale={...key,reference:"invoice",minor:10000},refund={...key,reference:"credit",minor:-3000};
  const cost={...key,reference:"usage",minor:2000};
  assert.deepEqual(commercialReturn(key,[sale,refund,refund],[cost,cost]),{netMinor:7000,costMinor:2000,roi:2.5});
  assert.deepEqual(commercialReturn(key,null,[]),{netMinor:null,costMinor:null,roi:null});
  assert.deepEqual(commercialReturn(key,[{...sale,minor:0}],[{...cost,minor:0}]),{netMinor:0,costMinor:0,roi:null});
  assert.equal(commercialReturn(key,[sale],[{...cost,currencyCode:"ZAR"}]).roi,null);
  assert.equal(commercialReturn(key,[sale,{...sale,minor:1}],[cost]).netMinor,null);
});

test("scoped Root consent and processed reversals qualify Finance recognition only for the matching opportunity", () => {
  const order = { ...link, version: 1 as const, bindingReference: "bound-order", state: "GRANTED" as const };
  const refund = { ...scope, orderId: "O", orderItemId: "1", reference: "root-refund", kind: "REFUND" as const, state: "PROCESSED" as const, amountMinor: 2500 };
  const chargeback = { ...refund, reference: "root-chargeback", kind: "CHARGEBACK" as const, amountMinor: 500 };
  const financeScope = { tenantId: "T", opportunityId: "P", currencyCode: "GBP", period: "2026-12" };
  const evidence = {
    orders: [order],
    reversals: [refund, refund, chargeback],
    recognised: [{ ...financeScope, reference: "finance-net", minor: 6000 }],
    billedCosts: [{ ...financeScope, reference: "finance-cost", minor: 2000 }],
  };
  const opportunity = { id: "P", period: "2026-12" };
  const result = reconcileConsentedSettlement(paid, scope, opportunity, evidence);
  assert.equal(result?.sales.matched[0]?.eligibleMinor, 7000);
  assert.deepEqual(result?.finance, { netMinor: 6000, costMinor: 2000, roi: 2 });

  for (const rejected of [
    { orders: null },
    { orders: [{ ...order, tenantId: "foreign" }] },
    { orders: [order, { ...order, state: "WITHDRAWN" as const }] },
    { reversals: [refund, { ...chargeback, state: "PENDING" as const }] },
    { reversals: [refund, { ...refund, amountMinor: 2501 }, chargeback] },
    { reversals: [refund, { ...chargeback, currencyCode: "ZAR" }] },
    { reversals: [refund, { ...chargeback, orderItemId: "foreign-item" }] },
  ]) {
    const held = reconcileConsentedSettlement(paid, scope, opportunity, { ...evidence, ...rejected });
    assert.equal(held?.sales.unmatchedMinor, 7000);
    assert.deepEqual(held?.finance, { netMinor: null, costMinor: null, roi: null });
  }
  const missingFinance = reconcileConsentedSettlement(paid, scope, opportunity, { ...evidence, recognised: null, billedCosts: null });
  assert.equal(missingFinance?.sales.matched.length, 1);
  assert.deepEqual(missingFinance?.finance, { netMinor: null, costMinor: null, roi: null });
});
