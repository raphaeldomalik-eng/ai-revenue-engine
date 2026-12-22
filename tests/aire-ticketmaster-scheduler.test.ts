import test from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { createPreviewDatabase } from "../scripts/lead-preview/database.ts";
import { fixtureTicketmasterFetch } from "../scripts/lead-preview/discovery-fixtures.ts";
import { validateScope } from "../src/discovery/contracts.ts";
import { DiscoveryStore } from "../src/discovery/store.ts";
import { dailyCallCap, runTicketmasterSchedule, selectScopes, type OverviewScope } from "../src/discovery/scheduler.ts";
import { allowanceFromHeaders, fetchTicketmasterScope } from "../src/discovery/ticketmaster.ts";
import { ukProgrammeScopes } from "../src/discovery/uk-programme.ts";
import { InMemoryNexusResultStore } from "../src/nexus/executor.ts";
import { intakeObservation } from "../src/pipeline/intake.ts";
import { PipelineStore, sqlRpc } from "../src/pipeline/store.ts";
import { runPipelineWorker } from "../src/pipeline/worker.ts";

const rows = async (db: PGlite, sql: string, params: unknown[] = []) => (await db.query<any>(sql, params)).rows;
const ENV = { AIRE_TICKETMASTER_SCHEDULE_ENABLED: "true", AIRE_TICKETMASTER_DISCOVERY_ENABLED: "true", AIRE_TICKETMASTER_API_KEY: "fixture-key-not-a-credential" };

function scope(key: string, overrides: Partial<OverviewScope> = {}): OverviewScope {
  return { scopeKey: key, market: "GB", locality: null, latitude: 53.8, longitude: -1.55, radiusKm: 30, providers: ["TICKETMASTER"], maxProviderPages: 4, enabled: true, lastPlannedAt: null, ...overrides };
}

test("the schedule plans only enabled GB Ticketmaster scopes, oldest first, inside the daily call cap, and never London", () => {
  const now = new Date("2026-12-23T05:20:00Z");
  const picked = selectScopes([
    scope("uk-music-leeds-bradford", { lastPlannedAt: "2026-12-20T05:20:00Z" }),
    scope("uk-music-manchester", { maxProviderPages: 5, lastPlannedAt: "2026-12-19T05:20:00Z" }),
    scope("uk-music-glasgow", { maxProviderPages: 4, latitude: 55.86, longitude: -4.25, lastPlannedAt: "2026-12-23T01:00:00Z" }),
    scope("uk-music-disabled", { enabled: false }),
    scope("za-music", { market: "ZA" }),
    scope("uk-music-other-provider", { providers: ["WEGOTTICKETS"] }),
    scope("uk-music-london-bridge", { latitude: 51.5, longitude: -0.1, radiusKm: 20 }),
  ], now, 10);
  assert.deepEqual(picked.alreadyPlanned, ["uk-music-glasgow"], "planned today: drained, not planned again, and counted against the cap");
  assert.deepEqual(picked.plan, ["uk-music-manchester"], "oldest plan first; 4 (Glasgow) + 5 fits under 10, the next 4 does not");
  assert.deepEqual(picked.deferred, ["uk-music-leeds-bradford"], "never dropped: reported and left for the next day");
  assert.deepEqual(picked.londonRefused, ["uk-music-london-bridge"]);
  assert.equal(picked.callsPlanned, 9);
  assert.equal(picked.callCap, 10);
});

test("the daily cap is read from the environment with a safe default and ceiling", () => {
  assert.equal(dailyCallCap({}), 60);
  assert.equal(dailyCallCap({ AIRE_TICKETMASTER_DAILY_CALL_CAP: "55" }), 55);
  assert.equal(dailyCallCap({ AIRE_TICKETMASTER_DAILY_CALL_CAP: "0" }), 60);
  assert.equal(dailyCallCap({ AIRE_TICKETMASTER_DAILY_CALL_CAP: "abc" }), 60);
  assert.equal(dailyCallCap({ AIRE_TICKETMASTER_DAILY_CALL_CAP: "99999" }), 200);
});

test("the schedule makes no database read or provider call unless every gate is open", async () => {
  const unusable = new Proxy({}, { get() { throw new Error("must not be touched"); } }) as any;
  const base = { discovery: unusable, store: unusable, runBatch: async () => { throw new Error("must not run"); } };
  assert.equal((await runTicketmasterSchedule({ ...base, env: {} })).code, "SCHEDULE_DISABLED");
  assert.equal((await runTicketmasterSchedule({ ...base, env: { AIRE_TICKETMASTER_SCHEDULE_ENABLED: "true" } })).code, "PROVIDER_NOT_CONFIGURED");
  const overview = (control: Record<string, unknown>) => ({ ...base, env: ENV, discovery: { overview: async () => ({ control, scopes: [scope("uk-music-leeds-bradford")] }) } as any });
  assert.equal((await runTicketmasterSchedule(overview({ paused: true, structuredProvidersEnabled: true }))).code, "PIPELINE_PAUSED");
  assert.equal((await runTicketmasterSchedule(overview({ killSwitch: true, structuredProvidersEnabled: true }))).code, "PIPELINE_PAUSED");
  assert.equal((await runTicketmasterSchedule(overview({ structuredProvidersEnabled: false }))).code, "STRUCTURED_PROVIDERS_NOT_ENABLED");
});

test("end to end: two UK scopes are planned once, only provider work is claimed, the crawl queue is untouched, and a repeat run asks the provider for nothing", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, per_origin_active_leases = 2, max_active_leases = 10, structured_providers_enabled = true");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const discovery = new DiscoveryStore(rpc);
  for (const key of ["leeds-bradford", "manchester", "glasgow"]) {
    const base = ukProgrammeScopes().find((candidate) => candidate.scopeKey === `uk-music-${key}`)!;
    // Glasgow stays disabled: the schedule must not touch a scope nobody enabled.
    await discovery.upsertScope(validateScope({ ...base, enabled: key !== "glasgow", maxProviderPages: 1 }), `Test scope ${key}`);
  }
  // Unrelated queued crawl work, as the broad queue would hold. It must never be claimed by the schedule.
  const crawlIntake = await intakeObservation({
    idempotencyKey: "obs-venue-queued-0001", originatingProduct: "ai_revenue_engine", observationKind: "SOURCE_URL", subjectEntityType: "VENUE",
    subjectLabel: "Harbour Rooms", sourceUrl: "https://harbour-rooms.example/", sourceClass: "OPERATOR_SUPPLIED", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"], locality: "Bristol",
  }, store);
  assert.equal(crawlIntake.work?.state, "QUEUED");

  const requested: string[] = [];
  const structuredProviders = { TICKETMASTER: (s: ReturnType<typeof validateScope>, maxRequests: number) => fetchTicketmasterScope({ apiKey: "fixture-key-not-a-credential", scope: s, maxRequests, fetchImpl: fixtureTicketmasterFetch(requested), sleep: async () => {} }) };
  const claimedPurposes: string[] = [];
  const runBatch = async (batchSize: number) => {
    const report = await runPipelineWorker({ store, discovery, structuredProviders, resultStore: new InMemoryNexusResultStore(), workerId: "ticketmaster-schedule-test", batchSize, maxBatches: 1, purpose: "EVENT_PROVIDER_DISCOVERY" });
    for (const item of report.items) claimedPurposes.push(item.purpose);
    return report;
  };

  const first = await runTicketmasterSchedule({ env: ENV, discovery, store, runBatch });
  assert.equal(first.code, "TICKETMASTER_SCHEDULE_RAN");
  assert.deepEqual(first.selection!.plan.sort(), ["uk-music-leeds-bradford", "uk-music-manchester"]);
  assert.equal(first.claimed, 2);
  assert.deepEqual(claimedPurposes, ["EVENT_PROVIDER_DISCOVERY", "EVENT_PROVIDER_DISCOVERY"]);
  assert.equal(requested.length, 2, "one page per enabled scope and nothing for the disabled one");
  assert.ok(requested.every((url) => url.includes("countryCode=GB")));

  const [crawl] = await rows(db, "select state, attempt_count from aire_pipeline_work_item where id = $1", [crawlIntake.work!.workId]);
  assert.deepEqual([crawl.state, crawl.attempt_count], ["QUEUED", 0], "the broad crawl queue is untouched");
  const provider = await rows(db, "select state, payload->>'scopeKey' as scope_key from aire_pipeline_work_item where purpose = 'EVENT_PROVIDER_DISCOVERY' order by 2");
  assert.deepEqual(provider.map((row) => [row.scope_key, row.state]), [["uk-music-leeds-bradford", "SUCCEEDED"], ["uk-music-manchester", "SUCCEEDED"]]);

  // Both scopes saw the same provider events: one event register row each, the second scope only adds evidence.
  const [counts] = await rows(db, "select count(*)::int as events, coalesce(sum(evidence_count),0)::int as evidence from aire_discovery_event");
  assert.equal(counts.events, 3, "cancelled and scheduled gigs kept, the date-TBA one skipped");
  assert.ok(counts.evidence >= counts.events);

  const second = await runTicketmasterSchedule({ env: ENV, discovery, store, runBatch });
  assert.deepEqual(second.selection!.alreadyPlanned.sort(), ["uk-music-leeds-bradford", "uk-music-manchester"]);
  assert.deepEqual(second.selection!.plan, []);
  assert.equal(second.claimed, 0);
  assert.equal(requested.length, 2, "a repeat run on the same day makes no provider request");
});

test("a purpose-scoped claim can never take work of another purpose, and an unscoped claim is unchanged", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, per_origin_active_leases = 2, max_active_leases = 10");
  const store = new PipelineStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  await intakeObservation({
    idempotencyKey: "obs-venue-purpose-0001", originatingProduct: "ai_revenue_engine", observationKind: "SOURCE_URL", subjectEntityType: "VENUE",
    subjectLabel: "Harbour Rooms", sourceUrl: "https://harbour-rooms.example/", sourceClass: "OPERATOR_SUPPLIED", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"], locality: "Bristol",
  }, store);
  assert.deepEqual(await store.claim("worker-purpose-1", 5, 120, null, "EVENT_PROVIDER_DISCOVERY"), []);
  await assert.rejects(store.claim("worker-purpose-1", 5, 120, null, "not a purpose"), /AIRE_PIPELINE_CLAIM_INVALID/);
  const unscoped = await store.claim("worker-purpose-2", 5, 120);
  assert.equal(unscoped.length, 1, "existing callers, which send no purpose, behave exactly as before");
  assert.equal(unscoped[0]!.purpose, "SOURCE_DISCOVERY");
});

test("the provider's own quota headers are recorded, and nothing else from the response", async () => {
  assert.deepEqual(allowanceFromHeaders(new Headers({ "Rate-Limit": "5000", "Rate-Limit-Available": "4990", "Rate-Limit-Over": "0", "Rate-Limit-Reset": "1766470800000", "Set-Cookie": "a=b", "X-Request-Id": "abc" })), {
    "rate-limit": "5000", "rate-limit-available": "4990", "rate-limit-over": "0", "rate-limit-reset": "1766470800000",
  });
  assert.equal(allowanceFromHeaders(new Headers({ "content-type": "application/json" })), undefined);
  const scopeValue = validateScope({ ...ukProgrammeScopes()[2]!, enabled: true, maxProviderPages: 1 });
  const result = await fetchTicketmasterScope({
    apiKey: "fixture-key-not-a-credential", scope: scopeValue, maxRequests: 1, sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ _embedded: { events: [] }, page: { totalPages: 1, number: 0 } }), { status: 200, headers: { "content-type": "application/json", "rate-limit-available": "4990" } }),
  });
  assert.deepEqual(result.allowance, { "rate-limit-available": "4990" });
  assert.equal(result.usage.requests, 1);
});
