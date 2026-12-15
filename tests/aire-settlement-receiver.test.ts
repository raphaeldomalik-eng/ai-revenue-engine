import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildNexusEnvelope } from "../src/nexus/transport.ts";
import { FINANCE_SETTLEMENT_EVIDENCE, ROOT_SETTLEMENT_REQUEST, handleRootSettlementRequest } from "../src/incoming-leads/settlement-receiver.ts";

const { input, receipt } = JSON.parse(readFileSync(new URL("./fixtures/aire-root-settlement-v1.json", import.meta.url), "utf8"));
const now = Date.parse("2026-12-15T21:00:00Z");
const timestamp = String(now / 1000);
const root = "root-fixture".repeat(3);
const financeKey = "finance-fixture".repeat(3);
const env = {
  AIRE_ROOT_SETTLEMENT_READ_ENABLED: "true",
  AIRE_ROOT_SETTLEMENT_HMAC_SECRET: root,
  AIRE_FINANCE_SETTLEMENT_HMAC_SECRET: financeKey,
  AIRE_ROOT_SETTLEMENT_TENANT_ID: input.scope.tenantId,
  AIRE_ROOT_SETTLEMENT_BENEFICIARY_ID: input.scope.beneficiaryId,
};
const scope = { ...input.scope, ...input.statement };
const opportunity = { id: input.attachments[0].opportunityId, period: "2026-12" };
const statement = {
  identity: { ...scope, eventIds: [scope.eventId] },
  metadata: { sourceRevision: scope.sourceRevision, status: "paid", warnings: [] },
  lines: [{ ...input.items[0], netEligibleSales: 70, sourceAuthorities: { commercial: "authoritative" } }],
  totalsByCurrency: { GBP: { currencyCode: "GBP", grossPaidSales: 100, processedRefunds: 25, chargebacks: 5,
    netEligibleSales: 70, outstandingAmount: 0, previousSettlements: 0, approvedAdjustments: 0 } },
  adjustments: [],
  reconciliation: { warnings: [] },
};
const financeScope = { ...scope, opportunityId: opportunity.id, period: opportunity.period };
const financePayload = { ...financeScope, contractVersion: FINANCE_SETTLEMENT_EVIDENCE, originatingProduct: "prestige_finance",
  recognised: [{ ...financeScope, reference: "test-finance-net", minor: 6000 }],
  billedCosts: [{ ...financeScope, reference: "test-finance-cost", minor: 2000 }],
};
const signedFinance = buildNexusEnvelope(financePayload, financeKey, timestamp);
const payload = { originatingProduct: "event_suite", contractVersion: ROOT_SETTLEMENT_REQUEST, scope, statement, opportunity,
  receipts: [receipt], finance: { raw: signedFinance.body, timestamp, signature: signedFinance.signature },
};

function evaluate(body: Record<string, unknown>, options: { key?: string; time?: string; binding?: Record<string,string> } = {}) {
  const request = buildNexusEnvelope(body, options.key ?? root, options.time ?? timestamp);
  return handleRootSettlementRequest(new Request("https://fixture.invalid/api/integrations/event-suite/settlement", {
    method: "POST", body: request.body,
    headers: { "x-nexus-timestamp": request.timestamp, "x-nexus-signature": request.signature },
  }), options.binding ?? env, now);
}

test("signed Root receipt reaches the existing evaluator with independent Finance evidence", async () => {
  const response = await evaluate(payload);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual([result.matched, result.unmatchedOrders, result.netMinor, result.costMinor, result.roi], [1,0,6000,2000,2]);
  assert.equal((await (await evaluate(payload)).json()).evidenceDigest, result.evidenceDigest);
  const absentFinance = await (await evaluate({ ...payload, finance: null })).json();
  assert.equal(absentFinance.matched, 1);
  assert.deepEqual([absentFinance.netMinor,absentFinance.costMinor,absentFinance.roi], [null,null,null]);

  const missingReversal = { ...receipt, reversals: receipt.reversals.slice(1) };
  const foreignItem = { ...receipt, items: [{ ...receipt.items[0], sourceId: "wrong-source" }] };
  const wrongStatement = { ...receipt, statement: { ...receipt.statement, version: 2 } };
  const conflictingBinding = { ...receipt, orders: [{ ...receipt.orders[0], bindingReference: "wrong-binding" }] };
  for (const candidates of [[missingReversal], [foreignItem], [wrongStatement], [receipt, conflictingBinding]]) {
    const held = await (await evaluate({ ...payload, receipts: candidates })).json();
    assert.deepEqual([held.matched,held.unmatchedOrders,held.netMinor,held.roi], [0,1,null,null]);
  }
});

test("the settlement receiver preserves signed tenant scope and separates Root and Finance", async () => {
  assert.equal((await evaluate(payload, { binding: { ...env, AIRE_ROOT_SETTLEMENT_READ_ENABLED: "false" } })).status, 404);
  assert.equal((await evaluate(payload, { key: financeKey })).status, 401);
  assert.equal((await evaluate(payload, { time: String(now / 1000 - 301) })).status, 401);
  assert.equal((await evaluate({ ...payload, scope: { ...scope, tenantId: "foreign" } })).status, 403);
  assert.equal((await evaluate({ ...payload, scope: { ...scope, beneficiaryId: "foreign" } })).status, 403);
  assert.equal((await evaluate({ ...payload, originatingProduct: "other" })).status, 403);
  const falseFinance = buildNexusEnvelope(financePayload, root, timestamp);
  assert.equal((await evaluate({ ...payload, finance: { raw:falseFinance.body,timestamp,signature:falseFinance.signature } })).status,403);
  const foreignFinance = buildNexusEnvelope({ ...financePayload, opportunityId:"foreign" }, financeKey, timestamp);
  assert.equal((await evaluate({ ...payload, finance: { raw:foreignFinance.body,timestamp,signature:foreignFinance.signature } })).status,403);
  assert.equal((await evaluate(payload,{ binding:{ ...env,NEXUS_HMAC_SECRET:root } })).status,503);
});
