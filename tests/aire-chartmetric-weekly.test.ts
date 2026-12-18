// Standard weekly Chartmetric acquisition (MI-16, Prestige-Nexus#137): fifteen cells first, fifty credits at most, nothing cached.
import test from "node:test";
import assert from "node:assert/strict";
import { WEEKLY_HARD_CAP, WEEKLY_PAGES, runWeeklyAcquisition, weekStartOf, weeklyCells, type WeeklyReceipt, type WeeklyStore } from "../src/nexus/chartmetric/discovery-weekly.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";

const allowance = (over: Record<string, unknown> = {}) => ({
  allowanceId: "weekly-allowance", enabled: true, maxCredits: 50, creditsConsumed: 0, creditsReserved: 0,
  validFrom: "2026-12-18T00:00:00.000Z", validUntil: "2026-12-19T00:00:00.000Z", ...over,
});
const live = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-token" };
const at = () => Date.parse("2026-12-18T12:00:00.000Z");

const transport = (sent: Array<Record<string, unknown>>, total: (p: Record<string, unknown>) => number = () => 99_999): ChartmetricTransport => ({
  getJson: async (_path, rawParams) => { const params = (rawParams ?? {}) as Record<string, unknown>; return (sent.push({ ...params }), {
    ok: true,
    value: { obj: { total: total(params), obj: Array.from({ length: 200 }, (_, i) => ({ cm_artist: String(Number(params.offset) * 10 + i) })) } },
    rateLimit: { limit: null, remaining: null, resetAt: null }, httpCalls: 1, authHttpCalls: sent.length === 1 ? 1 : 0,
  }); },
  rateLimit: () => ({ limit: null, remaining: null, resetAt: null }),
});

const memoryStore = () => {
  const pages = new Set<string>();
  const observed: Array<{ queryId: string; profile: string; offset: number }> = [];
  let run: WeeklyReceipt | null = null;
  const weekly: WeeklyStore = {
    done: async (k, q) => pages.has(`${k}|${q}`),
    observe: async (p) => (pages.add(`${p.runKey}|${p.queryId}`), observed.push({ queryId: p.queryId, profile: p.profile, offset: p.offset }), { newArtists: p.rows.length, repeatArtists: 0 }),
    recordRun: async (r) => { run = r; },
  };
  return { weekly, observed, run: () => run };
};

test("the plan is 15 cells and 50 pages exactly as approved", () => {
  const cells = weeklyCells();
  assert.equal(cells.length, 15);
  assert.equal(cells.reduce((n, c) => n + c.plannedPages, 0), 50);
  assert.deepEqual(WEEKLY_PAGES.alternative, [11, 15, 1]);
  assert.equal(WEEKLY_HARD_CAP, 50);
  assert.equal(weekStartOf(new Date("2026-12-18T12:00:00Z")), "2026-12-14");
});

test("every cell gets page 0 before any deeper page; only approved filters; 50 fresh calls; all trends retained", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const m = memoryStore();
  const r = await runWeeklyAcquisition({ store: new InMemoryChartmetricBrokerStore(allowance()), weekly: m.weekly, env: live, transport: transport(sent), now: at, allowanceId: "weekly-allowance", readAllowance: async () => allowance() });
  assert.equal(r.stoppedBecause, "COMPLETE");
  assert.equal(sent.length, 50);
  assert.equal(r.creditsCharged, 50);
  assert.equal(r.coveragePhaseComplete, true);
  assert.ok(sent.slice(0, 15).every((p) => p.offset === "0"), "first fifteen requests are page 0 of each cell");
  assert.deepEqual(new Set(sent.slice(0, 15).map((p) => `${p.career_stage}`)), new Set(["undiscovered", "developing", "mid-level"]));
  assert.ok(sent.every((p) => !("career_trend" in p) && !("career_trend_score[]" in p) && !("firstReleaseDaysAgo" in p)));
  assert.equal(sent.filter((p) => p.career_stage === "developing" && p.tagId === "501132").length, 15);
  assert.equal(r.gaps.length, 0);
  assert.equal(m.observed.length, 50);
});

test("pagination is recalculated from the provider total and shortfalls are gaps, never substituted", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const m = memoryStore();
  const r = await runWeeklyAcquisition({ store: new InMemoryChartmetricBrokerStore(allowance()), weekly: m.weekly, env: live, transport: transport(sent, (p) => (p.career_stage === "mid-level" ? 150 : 650)), now: at, allowanceId: "weekly-allowance", readAllowance: async () => allowance() });
  const alt = r.cells.find((c) => c.cell === "alternative:undiscovered")!;
  assert.equal(alt.targetPages, 4, "650 artists is four pages, not eleven");
  assert.equal(r.cells.find((c) => c.cell === "punk:developing")!.pagesObtained, 4);
  assert.ok(sent.length < 50);
  assert.equal(r.creditsCharged, sent.length);
});

test("the ceiling holds, a refused request stops the run, replays buy nothing, and a wrong allowance never runs", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const m = memoryStore();
  const shared = new InMemoryChartmetricBrokerStore(allowance({ maxCredits: 20 }));
  const r = await runWeeklyAcquisition({ store: shared, weekly: m.weekly, env: live, transport: transport(sent), now: at, allowanceId: "weekly-allowance", readAllowance: async () => allowance({ maxCredits: 20 }) });
  assert.equal(sent.length, 20);
  assert.ok(r.creditsCharged <= 20);
  assert.notEqual(r.stoppedBecause, "COMPLETE");
  assert.ok(r.gaps.length > 0);

  const again: Array<Record<string, unknown>> = [];
  await runWeeklyAcquisition({ store: shared, weekly: m.weekly, env: live, transport: transport(again), now: at, allowanceId: "weekly-allowance", readAllowance: async () => allowance({ maxCredits: 20 }) });
  assert.equal(again.length, 0, "pages recorded this week are resumed, not bought again");

  for (const bad of [null, allowance({ enabled: false }), allowance({ allowanceId: "other" }), allowance({ maxCredits: 51 })]) {
    const calls: Array<Record<string, unknown>> = [];
    const x = await runWeeklyAcquisition({ store: new InMemoryChartmetricBrokerStore(allowance()), weekly: memoryStore().weekly, env: live, transport: transport(calls), now: at, allowanceId: "weekly-allowance", readAllowance: async () => bad });
    assert.equal(x.stoppedBecause, "NO_ALLOWANCE");
    assert.equal(calls.length, 0);
  }
});


