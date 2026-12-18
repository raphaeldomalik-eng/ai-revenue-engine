// One-off Undiscovered feasibility test (Prestige-Nexus#137): five calls, identical filters, six credits at most.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DISCOVERY_FEASIBILITY_GENRES,
  DISCOVERY_FEASIBILITY_MAX_CREDITS,
  planDiscoveryFeasibility,
  runDiscoveryFeasibility,
} from "../src/nexus/chartmetric/discovery-feasibility.ts";
import { DISCOVERY_PROGRAMME_GENRES } from "../src/nexus/chartmetric/discovery-programme.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";

const allowance = (over: Record<string, unknown> = {}) => ({
  allowanceId: "feasibility-allowance",
  enabled: true,
  maxCredits: 6,
  creditsConsumed: 0,
  creditsReserved: 0,
  validFrom: "2026-12-18T00:00:00.000Z",
  validUntil: "2026-12-19T00:00:00.000Z",
  ...over,
});
const live = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-token" };
const at = () => Date.parse("2026-12-18T12:00:00.000Z");

const transport = (sent: Array<Record<string, unknown>>, total = 321): ChartmetricTransport => ({
  getJson: async (_path, params) => (sent.push({ ...params }), {
    ok: true,
    value: { obj: { total, obj: Array.from({ length: 200 }, (_, i) => ({ cm_artist: 1000 + i })) } },
    rateLimit: { limit: null, remaining: null, resetAt: null },
    httpCalls: 1,
    authHttpCalls: sent.length === 1 ? 1 : 0,
  }),
  rateLimit: () => ({ limit: null, remaining: null, resetAt: null }),
});

test("five genres, identical filters apart from the genre, Alternative as the parent tagId", () => {
  assert.deepEqual([...DISCOVERY_FEASIBILITY_GENRES], ["indie-rock", "alternative-rock", "punk", "pop-punk", "alternative"]);
  const plan = planDiscoveryFeasibility();
  assert.equal(plan.length, 5);
  const common = (q: (typeof plan)[number]) => { const { subTagId: _s, tagId: _t, ...rest } = q.params; return JSON.stringify(rest); };
  assert.equal(new Set(plan.map(common)).size, 1, "every filter except the genre is identical");
  assert.deepEqual(plan[0]!.params, {
    countryCode: "GB", careerStage: "undiscovered", careerTrend: "steady", spMonthlyListenersRange: [500, 150000],
    firstReleaseDaysAgo: 1825, sortColumn: "sp_monthly_listeners", sortOrderDesc: true, subTagId: "501169",
  });
  const alt = plan.find((q) => q.genre === "alternative")!;
  assert.equal(alt.params.tagId, "501132");
  assert.equal(alt.params.subTagId, undefined, "501132 is a parent genre and is never sent as subTagId");
  for (const q of plan.filter((p) => p.genre !== "alternative")) assert.equal(q.params.tagId, undefined);
  assert.equal(DISCOVERY_PROGRAMME_GENRES.find(([name]) => name === "alternative")![2], "tagId");
});

test("a run sends five requests with the documented provider parameters and records totals, pages and credits", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const receipt = await runDiscoveryFeasibility({
    store: new InMemoryChartmetricBrokerStore(allowance()),
    env: live, transport: transport(sent), now: at, allowanceId: "feasibility-allowance",
    readAllowance: async () => allowance(),
  });
  assert.equal(receipt.stoppedBecause, "COMPLETE");
  assert.equal(sent.length, 5);
  assert.equal(receipt.creditsCharged, 5);
  assert.equal(receipt.query.latestReleaseFilter, "NOT_SUPPORTED_BY_ENDPOINT");
  assert.deepEqual(receipt.executions.map((e) => e.pagesForFullCoverage), [2, 2, 2, 2, 2]);
  const first = sent[0]!;
  assert.deepEqual(first, {
    limit: "200", offset: "0", subTagId: "501169", career_stage: "undiscovered", career_trend: "steady",
    firstReleaseDaysAgo: "1825", sortColumn: "sp_monthly_listeners", sortOrderDesc: "true", code2: "GB", "sp_ml[]": ["500", "150000"],
  });
  assert.equal(sent[4]!.tagId, "501132");
  assert.equal(sent[4]!.subTagId, undefined);
  assert.ok(sent.every((p) => !("latestRelease" in p)), "no unsupported latest-release parameter is sent");
});

test("replaying the run buys nothing; the allowance and the named id gate it", async () => {
  const store = new InMemoryChartmetricBrokerStore(allowance());
  const sent: Array<Record<string, unknown>> = [];
  const run = () => runDiscoveryFeasibility({ store, env: live, transport: transport(sent), now: at, allowanceId: "feasibility-allowance", readAllowance: async () => allowance() });
  await run();
  const again = await run();
  assert.equal(sent.length, 5, "the second run is served from stored results");
  assert.equal(again.creditsCharged, 0);

  for (const bad of [null, allowance({ enabled: false }), allowance({ allowanceId: "music-discovery-2026-12" }), allowance({ maxCredits: 40 })]) {
    const calls: Array<Record<string, unknown>> = [];
    const r = await runDiscoveryFeasibility({
      store: new InMemoryChartmetricBrokerStore(allowance()), env: live, transport: transport(calls), now: at,
      allowanceId: "feasibility-allowance", readAllowance: async () => bad,
    });
    assert.equal(r.stoppedBecause, "NO_ALLOWANCE");
    assert.equal(calls.length, 0);
  }
});

test("the six-credit allowance can never be exceeded and a failed request stops the run", async () => {
  assert.equal(DISCOVERY_FEASIBILITY_MAX_CREDITS, 6);
  const calls: Array<Record<string, unknown>> = [];
  const r = await runDiscoveryFeasibility({
    store: new InMemoryChartmetricBrokerStore(allowance({ maxCredits: 2 })), env: live, transport: transport(calls), now: at,
    allowanceId: "feasibility-allowance", readAllowance: async () => allowance({ maxCredits: 2 }),
  });
  assert.equal(r.stoppedBecause, "REQUEST_NOT_COMPLETED");
  assert.ok(calls.length <= 2);
  assert.ok(r.creditsCharged <= 2);
  const off = await runDiscoveryFeasibility({
    store: new InMemoryChartmetricBrokerStore(allowance()), env: { ...live, AIRE_CHARTMETRIC_LIVE_ENABLED: "false" }, transport: transport([]), now: at,
    allowanceId: "feasibility-allowance", readAllowance: async () => allowance(),
  });
  assert.equal(off.creditsCharged, 0);
  assert.equal(off.stoppedBecause, "REQUEST_NOT_COMPLETED");
});
