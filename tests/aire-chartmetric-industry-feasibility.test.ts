// MI-23 industry-database feasibility (Prestige-Nexus#137): six bounded list requests, seven credits at most, nothing cached.
import test from "node:test";
import assert from "node:assert/strict";
import {
  INDUSTRY_FEASIBILITY_MAX_CREDITS, INDUSTRY_TRACK_RELEASE_FROM, describeIndustryPayload, planIndustryFeasibility, runIndustryFeasibility, runIndustryPlaylistProbe, selectTrackArtists,
  type TrackArtistCandidate,
} from "../src/nexus/chartmetric/industry-feasibility.ts";
import { validateChartmetricBrokerRequest, CHARTMETRIC_BROKER_CONTRACTS } from "../src/nexus/chartmetric/contracts.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";

const allowance = (over: Record<string, unknown> = {}) => ({
  allowanceId: "industry-allowance", enabled: true, maxCredits: 7, creditsConsumed: 0, creditsReserved: 0,
  validFrom: "2026-12-18T00:00:00.000Z", validUntil: "2026-12-19T00:00:00.000Z", ...over,
});
const live = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-token" };
const at = () => Date.parse("2026-12-18T12:00:00.000Z");

const candidates = (): TrackArtistCandidate[] =>
  ["UNDISCOVERED", "DEVELOPING", "MID_LEVEL"].flatMap((profile, p) =>
    Array.from({ length: 12 }, (_, i) => ({ cmArtist: String(1000 * (p + 1) + i), profile, trendScore: 50 + i })));

const transport = (sent: Array<{ path: string; params: Record<string, unknown> }>): ChartmetricTransport => ({
  getJson: async (path, rawParams) => {
    sent.push({ path, params: { ...(rawParams ?? {}) } });
    const venue = path === "/api/venue";
    const rows = [{ id: 1, name: "x", city: null, links: { a: 1 } }, { id: 2, name: "y", city: "Leeds", links: null }];
    return {
      ok: true, value: venue ? { obj: { data: rows, total: 41 } } : { obj: rows, offset: 0, total: 7 },
      rateLimit: { limit: null, remaining: null, resetAt: null }, httpCalls: 1, authHttpCalls: sent.length === 1 ? 1 : 0,
    };
  },
  rateLimit: () => ({ limit: null, remaining: null, resetAt: null }),
});

const baseRequest = (operation: string, params: Record<string, unknown>, gates = { discoveryTariffApproved: true }) => ({
  contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
  requestId: "11111111-1111-4111-8111-111111111111", idempotencyKey: "22222222-2222-4222-8222-222222222222", correlationId: "33333333-3333-4333-8333-333333333333",
  originatingProduct: "ai_revenue_engine", intendedUse: "INTERNAL_RESEARCH_ANALYSIS", licenceConfirmed: true,
  tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null }, operation, params,
  cachePolicy: { maxAgeHours: 1, allowCachedReadWhenLiveDisabled: false }, gates,
  requestedBy: { actorType: "SYSTEM", actorId: "test" }, createdAt: "2026-12-18T12:00:00.000Z",
});

test("the plan is six requests with only documented parameters, editorial excluded explicitly", () => {
  const ids = selectTrackArtists(candidates());
  assert.equal(ids.length, 20);
  const plan = planIndustryFeasibility(ids);
  assert.equal(plan.length, 6);
  const queries = plan.map((c) => validateChartmetricBrokerRequest(baseRequest(c.operation, c.params as Record<string, unknown>)).endpoint);
  assert.deepEqual(queries.map((q) => q.path), ["/api/playlist/spotify/lists", "/api/curator/spotify/lists", "/api/radio/station-list", "/api/festival/list", "/api/venue", "/api/track/list/filter"]);
  assert.equal(queries.reduce((n, q) => n + q.estimatedCredits, 0), 6);
  assert.deepEqual(queries[0].queryParams, { code2: "GB", "tagIds[]": ["501169"], editorial: "false", sortColumn: "followers", sortOrderDesc: "true", limit: "200", offset: "0", indie: "true" });
  assert.equal(queries[1].queryParams.playlistKeywordSearch, "indie rock");
  assert.ok(!("code2" in queries[1].queryParams), "the curator list documents no country filter");
  assert.deepEqual(queries[2].queryParams, { code2: "GB" });
  assert.deepEqual(queries[3].queryParams["code2s[]"], ["GB"]);
  assert.ok(!("eventSizes[]" in queries[3].queryParams), "all event sizes");
  assert.equal(queries[4].queryParams.limit, "100");
  assert.equal((queries[5].queryParams["artists[]"] as string[]).length, 20);
  assert.equal(queries[5].queryParams.min_release_date, INDUSTRY_TRACK_RELEASE_FROM);
});

test("industry routes refuse pagination, a curator country filter, undocumented radio paging, and Artist OS", () => {
  const ok = { countryCode: "GB", limit: 100, offset: 0 };
  assert.throws(() => validateChartmetricBrokerRequest(baseRequest("INDUSTRY_VENUE_LIST", { ...ok, offset: 100 })), /PAGINATION_NOT_APPROVED|offset/i);
  assert.throws(() => validateChartmetricBrokerRequest(baseRequest("INDUSTRY_CURATOR_LIST", { playlistKeyword: "indie rock", countryCode: "GB" })), /country filter/i);
  assert.throws(() => validateChartmetricBrokerRequest(baseRequest("INDUSTRY_RADIO_STATIONS", { countryCode: "GB", limit: 10 })), /no paging/i);
  assert.throws(() => validateChartmetricBrokerRequest(baseRequest("INDUSTRY_VENUE_LIST", ok, { discoveryTariffApproved: false })), /tariff/i);
  assert.throws(() => validateChartmetricBrokerRequest({ ...baseRequest("INDUSTRY_VENUE_LIST", ok), originatingProduct: "artist_career_platform", tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId: "t" } }), /Artist OS/i);
  assert.throws(() => validateChartmetricBrokerRequest(baseRequest("INDUSTRY_TRACK_FILTER", { artistIds: [1], minReleaseDate: "2026-09-19" })), /ARTISTIDS/i);
});

test("track artists: 7/7/6 across the stages, strongest trend first, deterministic, distinct", () => {
  const a = selectTrackArtists(candidates());
  assert.deepEqual(a, selectTrackArtists([...candidates()].reverse()));
  assert.equal(new Set(a).size, 20);
  assert.equal(a.filter((id) => id < 2000).length, 7);
  assert.equal(a.filter((id) => id >= 3000).length, 6);
  assert.ok(a.includes(1011) && !a.includes(1000), "highest trend score within the stage");
  assert.equal(selectTrackArtists(candidates().slice(0, 10)).length, 7);
});

test("a run sends six fresh requests, charges six credits, stays inside seven, and a replay buys nothing", async () => {
  const sent: Array<{ path: string; params: Record<string, unknown> }> = [];
  const store = new InMemoryChartmetricBrokerStore(allowance());
  const options = { store, env: live, transport: transport(sent), now: at, allowanceId: "industry-allowance", readAllowance: async () => allowance(), readTrackArtists: async () => candidates() };
  const r = await runIndustryFeasibility(options);
  assert.equal(r.stoppedBecause, "COMPLETE");
  assert.equal(sent.length, 6);
  assert.equal(r.creditsCharged, 6);
  assert.ok(r.creditsCharged + r.authHttpCalls <= INDUSTRY_FEASIBILITY_MAX_CREDITS || r.authHttpCalls === 1);
  assert.ok(r.executions.every((e) => e.freshLiveObservation && !e.servedFromRetained));
  assert.deepEqual(r.executions[4].shape, { rows: 2, providerTotal: 41, rowKeys: ["city", "id", "links", "name"], fieldCompleteness: { city: 1, id: 2, links: 1, name: 2 } });
  const replay = await runIndustryFeasibility(options);
  assert.equal(sent.length, 6, "no second paid request");
  assert.equal(replay.creditsCharged, 0);
});

test("the wrong or oversized allowance never runs, and too few retained artists stops before any request", async () => {
  const sent: Array<{ path: string; params: Record<string, unknown> }> = [];
  const base = { env: live, transport: transport(sent), now: at, allowanceId: "industry-allowance", readTrackArtists: async () => candidates() };
  const big = await runIndustryFeasibility({ ...base, store: new InMemoryChartmetricBrokerStore(allowance({ maxCredits: 8 })), readAllowance: async () => allowance({ maxCredits: 8 }) });
  assert.equal(big.stoppedBecause, "NO_ALLOWANCE");
  const other = await runIndustryFeasibility({ ...base, store: new InMemoryChartmetricBrokerStore(allowance()), readAllowance: async () => allowance({ allowanceId: "other" }) });
  assert.equal(other.stoppedBecause, "NO_ALLOWANCE");
  const few = await runIndustryFeasibility({ ...base, store: new InMemoryChartmetricBrokerStore(allowance()), readAllowance: async () => allowance(), readTrackArtists: async () => candidates().slice(0, 5) });
  assert.equal(few.stoppedBecause, "TRACK_ARTISTS_INCOMPLETE");
  assert.equal(sent.length, 0);
});

test("the playlist probe is one request with the indie flag dropped, one credit, a one-credit allowance only, and a replay buys nothing", async () => {
  const sent: Array<{ path: string; params: Record<string, unknown> }> = [];
  const one = allowance({ maxCredits: 1 });
  const options = { store: new InMemoryChartmetricBrokerStore(one), env: live, transport: transport(sent), now: at, allowanceId: "industry-allowance", readAllowance: async () => one };
  const p = await runIndustryPlaylistProbe(options);
  assert.equal(p.stoppedBecause, "COMPLETE");
  assert.equal(sent.length, 1);
  assert.equal(p.creditsCharged, 1);
  assert.equal(sent[0].path, "/api/playlist/spotify/lists");
  assert.ok(!("indie" in sent[0].params), "indie flag dropped");
  assert.equal(sent[0].params.editorial, "false");
  await runIndustryPlaylistProbe(options);
  assert.equal(sent.length, 1, "replay buys nothing");
  const bigger = await runIndustryPlaylistProbe({ ...options, store: new InMemoryChartmetricBrokerStore(allowance()), readAllowance: async () => allowance() });
  assert.equal(bigger.stoppedBecause, "NO_ALLOWANCE");
  assert.equal(sent.length, 1);
});

test("a payload is described by counts and completeness, never copied", () => {
  assert.deepEqual(describeIndustryPayload({ obj: [{ a: 1, b: [] }, { a: null, b: [1] }], total: 9 }), { rows: 2, providerTotal: 9, rowKeys: ["a", "b"], fieldCompleteness: { a: 1, b: 1 } });
  assert.deepEqual(describeIndustryPayload({ obj: null }), { rows: 0, rowKeys: [], fieldCompleteness: {} });
});
