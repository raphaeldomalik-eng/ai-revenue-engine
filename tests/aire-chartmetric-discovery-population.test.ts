// One-off career-stage population matrix (Prestige-Nexus#137): fifteen calls, only the approved filters, sixteen credits at most.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DISCOVERY_POPULATION_MAX_CREDITS,
  planDiscoveryPopulation,
  runDiscoveryPopulation,
} from "../src/nexus/chartmetric/discovery-population.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";

const allowance = (over: Record<string, unknown> = {}) => ({
  allowanceId: "population-allowance",
  enabled: true,
  maxCredits: 16,
  creditsConsumed: 0,
  creditsReserved: 0,
  validFrom: "2026-12-18T00:00:00.000Z",
  validUntil: "2026-12-19T00:00:00.000Z",
  ...over,
});
const live = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-token" };
const at = () => Date.parse("2026-12-18T12:00:00.000Z");

const transport = (sent: Array<Record<string, unknown>>, total = 4321): ChartmetricTransport => ({
  getJson: async (_path, params) => (sent.push({ ...params }), {
    ok: true,
    value: { obj: { total, obj: Array.from({ length: 200 }, (_, i) => ({ cm_artist: 1000 + i })) } },
    rateLimit: { limit: null, remaining: null, resetAt: null },
    httpCalls: 1,
    authHttpCalls: sent.length === 1 ? 1 : 0,
  }),
  rateLimit: () => ({ limit: null, remaining: null, resetAt: null }),
});

test("five genres by three stages, only the approved filters, Alternative as the parent tagId", () => {
  const plan = planDiscoveryPopulation();
  assert.equal(plan.length, 15);
  assert.deepEqual([...new Set(plan.map((q) => q.stage))], ["undiscovered", "developing", "mid-level"]);
  assert.deepEqual([...new Set(plan.map((q) => q.genre))], ["indie-rock", "alternative-rock", "punk", "pop-punk", "alternative"]);
  assert.deepEqual(plan[0]!.params, {
    countryCode: "GB", careerStage: "undiscovered", spMonthlyListenersRange: [500, 150000],
    sortColumn: "sp_monthly_listeners", sortOrderDesc: true, subTagId: "501169",
  });
  for (const q of plan) {
    assert.ok(!("careerTrend" in q.params) && !("firstReleaseDaysAgo" in q.params) && !("careerTrendScoreRange" in q.params));
    if (q.genre === "alternative") {
      assert.equal(q.params.tagId, "501132");
      assert.equal(q.params.subTagId, undefined, "501132 is a parent genre and is never sent as subTagId");
    } else {
      assert.equal(q.params.tagId, undefined);
    }
  }
});

test("a run sends fifteen requests with only the documented provider parameters and records totals and pages", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const receipt = await runDiscoveryPopulation({
    store: new InMemoryChartmetricBrokerStore(allowance()),
    env: live, transport: transport(sent), now: at, allowanceId: "population-allowance",
    readAllowance: async () => allowance(),
  });
  assert.equal(receipt.stoppedBecause, "COMPLETE");
  assert.equal(sent.length, 15);
  assert.equal(receipt.creditsCharged, 15);
  assert.ok(receipt.executions.every((e) => e.pagesForFullCoverage === 22 && e.total === 4321 && e.rows === 200 && e.freshLiveObservation && !e.servedFromRetained));
  assert.deepEqual(sent[0], {
    limit: "200", offset: "0", subTagId: "501169", career_stage: "undiscovered",
    sortColumn: "sp_monthly_listeners", sortOrderDesc: "true", code2: "GB", "sp_ml[]": ["500", "150000"],
  });
  assert.equal(sent[12]!.tagId, "501132");
  assert.ok(sent.every((p) => !("career_trend" in p) && !("firstReleaseDaysAgo" in p) && !("latestRelease" in p)));
  assert.deepEqual(receipt.query.notApplied, ["careerTrend", "careerTrendScore", "firstReleaseDaysAgo", "latestRelease"]);
});

test("replaying the run buys nothing; the allowance and the named id gate it", async () => {
  const store = new InMemoryChartmetricBrokerStore(allowance());
  const sent: Array<Record<string, unknown>> = [];
  const run = () => runDiscoveryPopulation({ store, env: live, transport: transport(sent), now: at, allowanceId: "population-allowance", readAllowance: async () => allowance() });
  await run();
  const again = await run();
  assert.equal(sent.length, 15, "the second run buys nothing");
  assert.equal(again.creditsCharged, 0);
  assert.equal(again.stoppedBecause, "REQUEST_NOT_COMPLETED", "a replayed or cached response is never accepted as a fresh measurement");
  assert.ok(again.executions.every((e) => !e.freshLiveObservation));

  for (const bad of [null, allowance({ enabled: false }), allowance({ allowanceId: "music-discovery-2026-12" }), allowance({ maxCredits: 40 })]) {
    const calls: Array<Record<string, unknown>> = [];
    const r = await runDiscoveryPopulation({
      store: new InMemoryChartmetricBrokerStore(allowance()), env: live, transport: transport(calls), now: at,
      allowanceId: "population-allowance", readAllowance: async () => bad,
    });
    assert.equal(r.stoppedBecause, "NO_ALLOWANCE");
    assert.equal(calls.length, 0);
  }
});

test("the sixteen-credit allowance can never be exceeded and a failed request stops the run", async () => {
  assert.equal(DISCOVERY_POPULATION_MAX_CREDITS, 16);
  const calls: Array<Record<string, unknown>> = [];
  const r = await runDiscoveryPopulation({
    store: new InMemoryChartmetricBrokerStore(allowance({ maxCredits: 3 })), env: live, transport: transport(calls), now: at,
    allowanceId: "population-allowance", readAllowance: async () => allowance({ maxCredits: 3 }),
  });
  assert.equal(r.stoppedBecause, "REQUEST_NOT_COMPLETED");
  assert.ok(calls.length <= 3);
  assert.ok(r.creditsCharged <= 3);
  const off = await runDiscoveryPopulation({
    store: new InMemoryChartmetricBrokerStore(allowance()), env: { ...live, AIRE_CHARTMETRIC_LIVE_ENABLED: "false" }, transport: transport([]), now: at,
    allowanceId: "population-allowance", readAllowance: async () => allowance(),
  });
  assert.equal(off.creditsCharged, 0);
  assert.equal(off.stoppedBecause, "REQUEST_NOT_COMPLETED");
});

