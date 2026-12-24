import { DiscoveryStore } from "../src/discovery/store.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { createPreviewDatabase } from "../scripts/lead-preview/database.ts";
import { CONTRACTS, type SourceDiscoveryRequest } from "../src/nexus/contracts.ts";
import { InMemoryNexusResultStore } from "../src/nexus/executor.ts";
import { handleResearchJobRequest, RESEARCH_JOB_CONTRACT, researchJobResult, type JobTree } from "../src/nexus/research-job.ts";
import { researchJobReader, type ReadClient } from "../src/nexus/research-job-store.ts";
import { buildNexusEnvelope } from "../src/nexus/transport.ts";
import { intakeObservation } from "../src/pipeline/intake.ts";
import { PipelineStore, sqlRpc } from "../src/pipeline/store.ts";
import { runPipelineWorker } from "../src/pipeline/worker.ts";

const secret = "research-job-test-secret";
const now = Date.parse("2026-12-14T12:00:00.000Z");
const JOB_KEY = "a".repeat(32);

// The supabase-js select subset the reader uses, over PGlite.
function pgliteClient(db: PGlite): ReadClient {
  return {
    from(table: string) {
      return {
        select(columns: string, options?: { count?: "exact"; head?: boolean }) {
          const where: string[] = []; const params: unknown[] = [];
          const add = (sql: (i: number) => string, value: unknown) => { params.push(value); where.push(sql(params.length)); return query; };
          const run = async () => {
            const sql = `select ${options?.head ? "count(*)::int as n" : columns} from ${table}${where.length ? ` where ${where.join(" and ")}` : ""}`;
            const r = await db.query<any>(sql, params);
            return options?.head ? { data: null, error: null, count: r.rows[0].n } : { data: r.rows, error: null };
          };
          const query: any = {
            eq: (c: string, v: unknown) => add((i) => `${c} = $${i}`, v),
            neq: (c: string, v: unknown) => add((i) => `${c} <> $${i}`, v),
            lte: (c: string, v: unknown) => add((i) => `${c} <= $${i}`, v),
            in: (c: string, v: unknown[]) => add((i) => `${c}::text = any($${i}::text[])`, v.map(String)),
            then: (resolve: any, reject: any) => run().then(resolve, reject),
          };
          return query;
        },
      };
    },
  };
}

function job(overrides: Record<string, unknown> = {}, expansion: Record<string, unknown> = {}) {
  return {
    contractVersion: RESEARCH_JOB_CONTRACT, idempotencyKey: `nexus-research:${JOB_KEY}:1`, programme: "MUSIC_INTELLIGENCE", jobKey: JOB_KEY, attempt: 1,
    plannerVersion: "music-research-planner/v2", acceptanceRun: "music-acceptance-1",
    subject: { refs: ["98e0844c-5908-4ac7-af6b-c63005269b9a"], name: "Harbour Rooms", category: "VENUE", siteIdentityStatus: "VERIFIED", promotionEligible: true },
    source: { url: "https://harbour-rooms.example/", identity: "harbour-rooms.example", type: "VENUE_WEBSITE", objective: "VENUE_PROGRAMME" },
    discovery: { origin: "SEED", parentJobKey: null, depth: 0 }, reuseEvidenceFrom: null,
    expansion: { maxDepth: 1, maxSpawned: 1, maxRequests: 40, maxPages: 25, providers: ["PUBLIC_WEB"], paidProviders: false, scheduledCrawl: false, ...expansion },
    priority: 22.8, ...overrides,
  };
}
const signed = (payload: Record<string, unknown>, options: { key?: string; at?: number } = {}) => {
  const { body, timestamp, signature } = buildNexusEnvelope(payload, options.key ?? secret, String(Math.floor((options.at ?? now) / 1000)));
  return new Request("https://aire.test/api/nexus/research-job", { method: "POST", body, headers: { "content-type": "application/json", "x-nexus-timestamp": timestamp, "x-nexus-signature": signature } });
};

function syntheticResult(request: SourceDiscoveryRequest, links: Array<[string, string[]]>) {
  return {
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_RESULT_V1, discoveryRequestId: request.discoveryRequestId, idempotencyKey: request.idempotencyKey,
    correlationId: request.correlationId, subjectReference: request.subjectReference,
    source: { verifiedUrl: request.verifiedSourceUrl, finalUrl: request.verifiedSourceUrl, observedAt: "2026-12-14T11:00:00.000Z", sourceHash: createHash("sha256").update(request.verifiedSourceUrl).digest("hex") },
    crawl: { status: "COMPLETED", warnings: [], requestCount: 5, pageCount: 3, bytesRead: 9_000, redirects: 0, blockedCount: 0, retryable: false },
    identityFacts: [], publicContacts: [], venueFacts: [], imageCandidates: [], evidenceRefs: [],
    eventCandidates: links.map(([performer, urls]) => ({
      title: `${performer} live`, sourceEventUrl: `https://harbour-rooms.example/events/${performer.toLowerCase().replace(/\W+/g, "-")}`,
      sourcePageUrl: "https://harbour-rooms.example/events", performers: [performer], outboundArtistUrls: urls, ticketUrl: null,
      sourceFingerprint: createHash("sha256").update(performer).digest("hex"), observedAt: "2026-12-14T11:00:00.000Z",
    })),
  };
}

async function setup() {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, per_origin_active_leases = 2, max_active_leases = 10");
  const store = new PipelineStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  const client = pgliteClient(db);
  const executed: string[] = [];
  const resultStore = new InMemoryNexusResultStore();
  const executeSourceDiscovery = async (input: unknown) => {
    const request = input as SourceDiscoveryRequest;
    executed.push(request.verifiedSourceUrl);
    return request.verifiedSourceUrl.startsWith("https://harbour-rooms.example")
      ? syntheticResult(request, [["Cairn Echo", ["https://cairnecho.example/"]], ["Millgate Tones", ["https://millgatetones.example/"]]])
      : syntheticResult(request, [["Cairn Echo", ["https://cairn-echo-fanclub.example/"]]]);
  };
  const deps = {
    enabled: true, secret, store, now: () => now,
    readTree: researchJobReader(client),
    run: (workerId: string, batchSize: number, acceptanceRun: string) =>
      runPipelineWorker({ store, resultStore, executeSourceDiscovery: executeSourceDiscovery as any, workerId, batchSize, maxBatches: 1, acceptanceRun }),
  };
  const call = async (request: Request, opts: Partial<typeof deps> = {}) => {
    const response = await handleResearchJobRequest(request, { ...deps, ...opts });
    return { status: response.status, body: await response.json() as any };
  };
  return { db, store, call, executed };
}
const rows = async (db: PGlite, sql: string, params: unknown[] = []) => (await db.query<any>(sql, params)).rows;

test("research job lane fails closed: off by default, signed only, contract and bounds checked", async () => {
  const { call, db } = await setup();
  assert.equal((await call(signed(job()), { enabled: false })).status, 404);
  assert.equal((await call(new Request("https://aire.test/x", { method: "POST", body: JSON.stringify({ payload: job() }) }))).body.code, "NEXUS_SIGNATURE_REQUIRED");
  assert.equal((await call(signed(job(), { key: "wrong" }))).body.code, "NEXUS_SIGNATURE_INVALID");
  assert.equal((await call(signed(job(), { at: now - 10 * 60_000 }))).body.code, "NEXUS_TIMESTAMP_EXPIRED");
  assert.equal((await call(signed({ ...job(), contractVersion: "nexus.research-request.v1" }))).status, 422);
  for (const [bad, reason] of [
    [job({}, { maxRequests: 41 }), "RESEARCH_JOB_EXPANSION_OUT_OF_BOUNDS"],
    [job({}, { maxDepth: 2 }), "RESEARCH_JOB_EXPANSION_OUT_OF_BOUNDS"],
    [job({}, { providers: ["PUBLIC_WEB", "BRAVE_SEARCH"] }), "RESEARCH_JOB_EXPANSION_OUT_OF_BOUNDS"],
    [job({}, { paidProviders: true }), "RESEARCH_JOB_EXPANSION_OUT_OF_BOUNDS"],
    [job({}, { scheduledCrawl: true }), "RESEARCH_JOB_EXPANSION_OUT_OF_BOUNDS"],
    [job({ programme: "RESOURCES" }), "RESEARCH_JOB_PROGRAMME_NOT_ACCEPTED"],
    [job({ acceptanceRun: "BAD RUN!" }), "RESEARCH_JOB_RUN_INVALID"],
    [job({ subject: { ...job().subject, siteIdentityStatus: "UNSUPPORTED" } }), "RESEARCH_JOB_SITE_NOT_RESEARCHABLE"],
    [job({ source: { ...job().source, url: "http://harbour-rooms.example/" } }), "PIPELINE_SOURCE_URL_INVALID"],
  ] as const) {
    const { status, body } = await call(signed(bad));
    assert.equal(status, 422, JSON.stringify(body));
    assert.deepEqual([body.state, body.reason], ["REFUSED", reason]);
  }
  assert.equal((await rows(db, "select count(*)::int n from aire_pipeline_work_item"))[0].n, 0, "nothing refused was queued");
});

test("submit → named batch → result: bounded crawl, one follow-up researched, evidence reused, no paid call", async () => {
  const { call, db, executed } = await setup();
  const accepted = await call(signed(job()));
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.equal(accepted.body.state, "ACCEPTED");
  assert.equal(accepted.body.nextAction, "EVENT_DISCOVERY");
  const replay = await call(signed(job()));
  assert.equal(replay.body.state, "DUPLICATE", "a repeated key queues nothing new");
  const [budget] = await rows(db, "select max_depth, max_spawned, max_requests, max_pages, provider_allowances from aire_pipeline_expansion_budget");
  assert.deepEqual([budget.max_depth, budget.max_spawned, budget.max_requests, budget.max_pages, budget.provider_allowances], [1, 1, 40, 25, ["PUBLIC_WEB"]]);

  const pending = await call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RESULT", idempotencyKey: `nexus-research:${JOB_KEY}:1`, jobKey: JOB_KEY }));
  assert.equal(pending.body.state, "ACCEPTED");

  const run = (batchSize = 5) => call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RUN", acceptanceRun: "music-acceptance-1", batchSize }));
  const first = await run();
  assert.equal(first.body.claimed, 1);
  const second = await run();
  assert.equal(second.body.claimed, 1, "exactly one follow-up fits the budget");
  assert.equal((await run()).body.claimed, 0);
  assert.deepEqual(executed, ["https://harbour-rooms.example/", "https://cairnecho.example/"]);

  const result = (await call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RESULT", idempotencyKey: `nexus-research:${JOB_KEY}:1`, jobKey: JOB_KEY }))).body;
  assert.equal(result.contractVersion, "nexus.research-job-result.v1");
  assert.equal(result.state, "COMPLETED");
  assert.equal(result.visits.length, 2);
  assert.deepEqual(result.visits.map((v: any) => [v.depth, v.outcome, v.sourceUrl]), [[0, "OK", "https://harbour-rooms.example/"], [1, "OK", "https://cairnecho.example/"]]);
  assert.deepEqual(result.followUps.map((f: any) => [f.url, f.state, f.depth]), [
    ["https://cairnecho.example/", "SUCCEEDED", 1],
    ["https://millgatetones.example/", "STOPPED", 1],
  ]);
  assert.equal(result.usage.paidProviderCalls, 0);
  assert.ok(result.usage.requests <= 40 && result.usage.pages <= 25, JSON.stringify(result.usage));
  for (const d of result.discovered) assert.equal(d.canonicalEntityId, undefined, "AIRE asserts no canonical identity");
  assert.equal(result.authority, "AIRE_PROPOSALS_NEXUS_DECIDES_IDENTITY");

  // A second attempt of the same subject without a revisit intent is deduplicated onto the earlier observation:
  // nothing is researched, and the outcome says so (NO_ACTION, not COMPLETED).
  const attempt2 = await call(signed(job({ idempotencyKey: `nexus-research:${JOB_KEY}:2`, attempt: 2 })));
  assert.equal(attempt2.body.state, "NO_ACTION", JSON.stringify(attempt2.body));
  assert.match(attempt2.body.reason, /earlier observation carries the work|reused instead of re-crawling/);
  assert.equal(executed.length, 2, "no new request");
  const attempt2Result = (await call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RESULT", idempotencyKey: `nexus-research:${JOB_KEY}:2`, jobKey: JOB_KEY }))).body;
  assert.equal(attempt2Result.state, "NO_ACTION");
  assert.equal(attempt2Result.usage.requests, 0);
});

test("governed revisit: signed intent on a repeat attempt re-crawls the same identity after the minimum interval", async () => {
  const { call, db, executed } = await setup();
  const run = () => call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RUN", acceptanceRun: "music-acceptance-1", batchSize: 5 }));
  assert.equal((await call(signed(job({}, { maxSpawned: 0 })))).body.state, "ACCEPTED");
  assert.equal((await run()).body.claimed, 1);
  const [first] = await rows(db, "select subject_key from aire_pipeline_work_item where depth = 0");
  assert.equal(executed.length, 1);

  // The intent is only accepted on a repeat attempt, with a known reason and a bounded reference.
  for (const bad of [
    job({ revisit: { reason: "DUE_FOR_REVISIT", ref: "planner" } }),
    job({ idempotencyKey: `nexus-research:${JOB_KEY}:2`, attempt: 2, revisit: { reason: "BECAUSE", ref: "x" } }),
    job({ idempotencyKey: `nexus-research:${JOB_KEY}:2`, attempt: 2, revisit: { reason: "DUE_FOR_REVISIT", ref: "has spaces" } }),
  ]) {
    const refusedBody = (await call(signed(bad))).body;
    assert.deepEqual([refusedBody.state, refusedBody.reason], ["REFUSED", "RESEARCH_JOB_REVISIT_INVALID"]);
  }

  // Inside AIRE's minimum interval the revisit is refused and nothing is queued.
  const early = await call(signed(job({ idempotencyKey: `nexus-research:${JOB_KEY}:2`, attempt: 2, revisit: { reason: "EXTRACTION_REVISION", ref: "aire-188" } }, { maxSpawned: 0 })));
  assert.equal(early.body.state, "NO_ACTION", JSON.stringify(early.body));
  assert.match(early.body.reason, /Revisit refused/);

  // After the interval the same signed intent queues a new crawl of the same identity: the observation keeps its
  // duplicate linkage, the work reuses the matched subject key, and the worker crawls instead of replaying.
  await db.exec("update aire_pipeline_work_item set completed_at = completed_at - interval '13 hours' where depth = 0");
  const revisit = await call(signed(job({ idempotencyKey: `nexus-research:${JOB_KEY}:3`, attempt: 3, revisit: { reason: "EXTRACTION_REVISION", ref: "aire-188" } }, { maxSpawned: 0 })));
  assert.equal(revisit.body.state, "ACCEPTED", JSON.stringify(revisit.body));
  const [obs] = await rows(db, "select identity_state, duplicate_of from aire_pipeline_observation where idempotency_key = $1", [`nexus-research:${JOB_KEY}:3`]);
  assert.equal(obs.identity_state, "DUPLICATE_OBSERVATION");
  assert.ok(obs.duplicate_of, "the earlier observation stays linked");
  const [item] = await rows(db, "select subject_key, freshness_hours, payload from aire_pipeline_work_item where idempotency_key = $1", [`work:SOURCE_DISCOVERY:nexus-research:${JOB_KEY}:3`]);
  assert.equal(item.subject_key, first.subject_key, "identity is reused, not re-created");
  assert.equal(item.freshness_hours, 12);
  assert.equal(item.payload.revisit.reason, "EXTRACTION_REVISION");
  assert.equal((await run()).body.claimed, 1);
  assert.equal(executed.length, 2, "the revisit crawled again");
  const result = (await call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RESULT", idempotencyKey: `nexus-research:${JOB_KEY}:3`, jobKey: JOB_KEY }))).body;
  assert.equal(result.state, "COMPLETED");
  assert.equal(result.visits[0].fromCache, false);
});

test("root reservation follows the job budget, so a narrow job runs instead of stopping unfetched", async () => {
  const { call, db, executed } = await setup();
  assert.equal((await call(signed(job({}, { maxRequests: 8, maxPages: 6, maxSpawned: 0, maxDepth: 0 })))).body.state, "ACCEPTED");
  const [item] = await rows(db, "select request_budget from aire_pipeline_work_item where depth = 0");
  assert.equal(item.request_budget, 8);
  const ran = await call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RUN", acceptanceRun: "music-acceptance-1", batchSize: 5 }));
  assert.equal(ran.body.claimed, 1, JSON.stringify(ran.body));
  assert.equal(executed.length, 1);
});

test("result producer reports a root that never executed as STOPPED with its reason", () => {
  const base = { idempotency_key: "work:x", parent_work_id: null, subject_label: "Barrowland Ballroom", subject_entity_type: "VENUE", payload: {}, result_ref: null,
    result_summary: null, usage: { requests: 0, pages: 0 }, last_error_code: null, completed_at: "2026-12-15T16:54:41Z", updated_at: "2026-12-15T16:54:41Z", expansion_budget_id: "b" };
  const tree: JobTree = { observation: null, budget: null, relationships: [], items: [{ ...base, id: "w1", depth: 0, state: "STOPPED", stop_reason: "EXPANSION_REQUEST_BUDGET_EXHAUSTED" }] };
  const r = researchJobResult(JOB_KEY, tree);
  assert.deepEqual([r.state, r.reason, r.visits.length], ["STOPPED", "EXPANSION_REQUEST_BUDGET_EXHAUSTED", 0]);
  const none = researchJobResult(JOB_KEY, { observation: { next_action: "NO_ACTION", next_action_reason: "Already observed", identity_state: "DUPLICATE_OBSERVATION", work_item_id: null, created_at: "x" }, items: [], budget: null, relationships: [] });
  assert.deepEqual([none.state, none.reason], ["NO_ACTION", "Already observed"]);
});

test("atomic run-scoped claim isolates unrelated queued and concurrently arriving work, including follow-ups", async () => {
  const { call, db, store, executed } = await setup();
  const OTHER_JOB_KEY = "b".repeat(32);

  // Queue high-priority unrelated work across other products, another Nexus run, and a non-run Nexus job.
  await intakeObservation({
    idempotencyKey: "obs-aire-unrelated-1", originatingProduct: "ai_revenue_engine", observationKind: "SOURCE_URL",
    subjectEntityType: "VENUE", subjectLabel: "Other Hall", sourceUrl: "https://other-hall.example/",
    sourceClass: "OPERATOR_SUPPLIED", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"],
  }, store);
  await intakeObservation({
    idempotencyKey: "obs-resources-unrelated-1", originatingProduct: "event_suite_resources", observationKind: "SOURCE_URL",
    subjectEntityType: "VENUE", subjectLabel: "Resources Venue", sourceUrl: "https://resources-venue.example/",
    sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"],
  }, store);
  await intakeObservation({
    idempotencyKey: "obs-nexus-norun-1", originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL",
    subjectEntityType: "VENUE", subjectLabel: "Nexus No Run", sourceUrl: "https://nexus-norun.example/",
    sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"],
  }, store);
  const otherRunAccepted = await call(signed(job({
    idempotencyKey: `nexus-research:${OTHER_JOB_KEY}:1`, jobKey: OTHER_JOB_KEY, acceptanceRun: "music-acceptance-2",
    subject: { refs: ["98e0844c-5908-4ac7-af6b-c63005269b9b"], name: "Other Run Club", category: "VENUE", siteIdentityStatus: "VERIFIED", promotionEligible: true },
    source: { url: "https://other-run-club.example/", identity: "other-run-club.example", type: "VENUE_WEBSITE", objective: "VENUE_PROGRAMME" },
  })));
  assert.equal(otherRunAccepted.status, 202);

  // Give all unrelated items higher priority than our acceptance run so any unscoped claim would grab them first.
  await db.exec("update aire_pipeline_work_item set priority = 100");

  // Submit the target acceptance run job.
  const targetAccepted = await call(signed(job()));
  assert.equal(targetAccepted.status, 202);

  const runTarget = (batchSize = 5) => call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RUN", acceptanceRun: "music-acceptance-1", batchSize }));

  // Concurrently enqueue brand-new high-priority unrelated work right as RUN executes batch 1 (seed).
  const [first, concurrentIntake] = await Promise.all([
    runTarget(5),
    intakeObservation({
      idempotencyKey: "obs-aire-concurrent-1", originatingProduct: "ai_revenue_engine", observationKind: "SOURCE_URL",
      subjectEntityType: "VENUE", subjectLabel: "Concurrent Hall", sourceUrl: "https://concurrent-hall.example/",
      sourceClass: "OPERATOR_SUPPLIED", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"],
    }, store),
  ]);
  assert.equal(concurrentIntake.work?.state, "QUEUED");
  assert.equal(first.status, 200);
  assert.equal(first.body.claimed, 1, "only music-acceptance-1 seed claimed");

  // Concurrently enqueue another high-priority unrelated job as RUN executes batch 2 (depth-1 follow-up).
  const [second, concurrentIntake2] = await Promise.all([
    runTarget(5),
    intakeObservation({
      idempotencyKey: "obs-aire-concurrent-2", originatingProduct: "ai_revenue_engine", observationKind: "SOURCE_URL",
      subjectEntityType: "VENUE", subjectLabel: "Concurrent Hall 2", sourceUrl: "https://concurrent-hall-2.example/",
      sourceClass: "OPERATOR_SUPPLIED", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"],
    }, store),
  ]);
  assert.equal(concurrentIntake2.work?.state, "QUEUED");
  assert.equal(second.status, 200);
  assert.equal(second.body.claimed, 1, "only music-acceptance-1 follow-up claimed");

  // A third RUN claims nothing even though 6 unrelated items sit QUEUED.
  const third = await runTarget(5);
  assert.equal(third.body.claimed, 0);
  assert.deepEqual(executed, ["https://harbour-rooms.example/", "https://cairnecho.example/"]);

  // Verify every unrelated item remained QUEUED with 0 attempts and was never leased.
  const unrelatedStates = await rows(db, `
    select originating_product, payload->>'acceptanceRun' as run, state, attempt_count
      from aire_pipeline_work_item
     where coalesce(payload->>'acceptanceRun', '') <> 'music-acceptance-1'
     order by created_at
  `);
  assert.equal(unrelatedStates.length, 6, JSON.stringify(unrelatedStates));
  for (const row of unrelatedStates) {
    assert.equal(row.state, "QUEUED", JSON.stringify(row));
    assert.equal(row.attempt_count, 0, JSON.stringify(row));
  }

  // Existing unscoped 3-arg callers (p_acceptance_run omitted/null) still claim queued work normally.
  const unscoped = await store.claim("default-worker-1", 5, 120);
  assert.equal(unscoped.length, 5);
});

test("result mapping: relationships become discovered references without identity; restricted and failed visits classified", () => {
  const entity = (id: string, label: string, kind: string) => ({ id, label, kind, official_url: null });
  const work = (id: string, depth: number, state: string, extra: Record<string, unknown> = {}) => ({
    id, idempotency_key: id, depth, parent_work_id: depth ? "w0" : null, state, subject_label: id, subject_entity_type: "VENUE",
    payload: { verifiedSourceUrl: `https://${id}.example/` }, result_ref: null, result_summary: { replayed: id === "w0" }, usage: { requests: 7, pages: 3 },
    last_error_code: null, completed_at: "2026-12-14T11:00:00.000Z", updated_at: "2026-12-14T11:00:00.000Z", expansion_budget_id: "b", ...extra,
  });
  const tree: JobTree = {
    observation: null, budget: null,
    items: [work("w0", 0, "SUCCEEDED"), work("w1", 1, "DEAD", { last_error_code: "SOURCE_ROBOTS_DISALLOWED" }), work("w2", 1, "DEAD", { last_error_code: "SOURCE_FAILED" })],
    relationships: [{ work_item_id: "w0", relation: "PERFORMED_AT", source_url: "https://w0.example/events", from: entity("e1", "Cairn Echo", "artist"), to: entity("e2", "Harbour Rooms", "venue") }],
  };
  const r = researchJobResult(JOB_KEY, tree);
  assert.equal(r.state, "COMPLETED");
  assert.deepEqual(r.visits.map((v) => [v.outcome, v.fromCache]), [["OK", true], ["RESTRICTED", false], ["PERMANENT_FAILURE", false]]);
  assert.deepEqual(r.discovered.map((d: any) => [d.name, d.category, d.relation]), [["Cairn Echo", "ARTIST", "PERFORMED_AT:Harbour Rooms"], ["Harbour Rooms", "VENUE", "PERFORMED_AT:Cairn Echo"]]);
  assert.deepEqual(r.usage, { requests: 21, pages: 9, paidProviderCalls: 0 });
});

test("the job's subject type reaches the queued work; unknown types queue nothing", async () => {
  const { call, db } = await setup();
  for (const [index, category] of ["venue", "artist", "festival", "promoter", "label", "radio"].entries()) {
    const jobKey = String(index + 1).repeat(32);
    const reply = await call(signed(job({
      jobKey, idempotencyKey: `nexus-research:${jobKey}:1`,
      subject: { refs: [], name: `Invented ${category}`, category, siteIdentityStatus: "VERIFIED" },
      source: { url: `https://invented-${category}.example/`, type: "VENUE_CALENDAR", objective: "LIVE_LISTINGS" },
    })));
    assert.equal(reply.body.state, "ACCEPTED", category);
  }
  const queued = await rows(db, "select subject_label, subject_entity_type, payload from aire_pipeline_work_item order by subject_label");
  assert.deepEqual(queued.map((w) => [w.subject_label, w.subject_entity_type, w.payload.declaredSubjectType ?? null, w.payload.requestedExtractors.includes("EVENTS")]), [
    ["Invented artist", "CREATIVE_ENTITY", null, true],
    ["Invented festival", "ORGANISATION", "FESTIVAL", true],
    ["Invented label", "ORGANISATION", "RECORD_LABEL", false],
    ["Invented promoter", "ORGANISATION", "PROMOTER", true],
    ["Invented radio", "ORGANISATION", "RADIO", false],
    ["Invented venue", "VENUE", null, true],
  ]);
  const refusal = await call(signed(job({ subject: { refs: [], name: "Invented", category: "studio", siteIdentityStatus: "VERIFIED" } })));
  assert.deepEqual([refusal.status, refusal.body.state, refusal.body.reason], [422, "REFUSED", "RESEARCH_JOB_SUBJECT_TYPE_UNKNOWN"]);
  assert.equal((await rows(db, "select count(*)::int as n from aire_pipeline_work_item"))[0].n, 6);
});

test("a site first read as an artist and now sent as a company is read again under the same identity", async () => {
  const { call, db, executed } = await setup();
  const site = { url: "https://invented-collective.example/", type: "ROSTER_SITE", objective: "ROSTER" };
  const send = async (jobKey: string, category: string) => (await call(signed(job({
    jobKey, idempotencyKey: `nexus-research:${jobKey}:1`, source: site,
    subject: { refs: [], name: "Invented Collective", category, siteIdentityStatus: "VERIFIED" },
  }, { maxSpawned: 0 })))).body;
  const run = () => call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RUN", acceptanceRun: "music-acceptance-1", batchSize: 5 }));

  assert.equal((await send("1".repeat(32), "artist")).state, "ACCEPTED");
  assert.equal((await run()).body.claimed, 1);
  await db.exec("update aire_pipeline_work_item set completed_at = completed_at - interval '13 hours'");
  assert.equal((await send("2".repeat(32), "company")).state, "ACCEPTED");
  assert.equal((await run()).body.claimed, 1);
  assert.equal(executed.length, 2, "read again, not replayed");
  const work = await rows(db, "select subject_key, subject_entity_type, result_summary from aire_pipeline_work_item where depth = 0 order by created_at");
  assert.deepEqual(work.map((w) => w.subject_entity_type), ["CREATIVE_ENTITY", "ORGANISATION"]);
  assert.equal(work[1].subject_key, work[0].subject_key, "one identity");
  assert.equal(work[1].result_summary.replayed, false);
  // The same job again, twice, after the revisit interval: it is now an ordinary repeat and nothing is read again.
  for (const jobKey of ["3".repeat(32), "4".repeat(32)]) {
    await db.exec("update aire_pipeline_work_item set completed_at = completed_at - interval '13 hours'");
    const repeat = await send(jobKey, "company");
    assert.equal(repeat.state, "NO_ACTION", JSON.stringify(repeat));
    assert.equal((await run()).body.claimed, 0);
  }
  assert.equal(executed.length, 2, "read once as a company, not for ever");
  const sales = await rows(db, "select commercial_disposition->>'fit' as fit, commercial_disposition->>'readiness' as readiness from aire_pipeline_observation");
  assert.ok(sales.every((s) => s.fit === "NOT_RELEVANT" && s.readiness === "NONE"), JSON.stringify(sales));
});

// Invented sites. Nexus candidate refs change; the website does not.
test("a site is found again when its refs change, and it is compared with the kind last read", async () => {
  const { call, db, executed } = await setup();
  const send = async (digit: string, category: string, refs: string[], site: string, identity = site) => (await call(signed(job({
    jobKey: digit.repeat(32), idempotencyKey: `nexus-research:${digit.repeat(32)}:1`,
    source: { url: `https://${site}/`, identity, type: "ROSTER_SITE", objective: "ROSTER" },
    subject: { refs, name: "Invented Collective", category, siteIdentityStatus: "VERIFIED" },
  }, { maxSpawned: 0 })))).body;
  const run = () => call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RUN", acceptanceRun: "music-acceptance-1", batchSize: 5 }));
  const age = () => db.exec("update aire_pipeline_work_item set completed_at = completed_at - interval '13 hours'");
  const one = "11111111-1111-4111-8111-111111111111", two = "22222222-2222-4222-8222-222222222222";

  // An earlier record keyed on a candidate ref, as the sites already on record are.
  await send("1", "artist", [one], "invented-collective.example", "");
  await run(); await age();
  assert.equal((await send("2", "company", [two], "invented-collective.example")).state, "ACCEPTED");
  await run(); await age();
  assert.equal((await send("3", "company", [], "invented-collective.example")).state, "NO_ACTION");
  assert.equal((await send("4", "artist", [two], "invented-collective.example")).state, "ACCEPTED", "last read as a company, so an artist job reads again");
  await run();
  assert.equal(executed.length, 3);
  const keys = await rows(db, "select distinct subject_key from aire_pipeline_work_item where depth = 0");
  assert.equal(keys.length, 1, JSON.stringify(keys));

  // A new record is keyed on the source identity, not on a ref.
  await send("5", "company", [one], "fresh-collective.example");
  const [fresh] = await rows(db, "select subject_key from aire_pipeline_observation where idempotency_key = $1", [`nexus-research:${"5".repeat(32)}:1`]);
  assert.equal(fresh.subject_key, "ext:prestige_nexus_source:fresh-collective.example");
});

test("a second kind sent while the first is queued is not accepted, and can be sent again later", async () => {
  const { call, db, executed } = await setup();
  const send = async (digit: string, category: string) => (await call(signed(job({
    jobKey: digit.repeat(32), idempotencyKey: `nexus-research:${digit.repeat(32)}:1`,
    source: { url: "https://queued-collective.example/", identity: "queued-collective.example", type: "ROSTER_SITE", objective: "ROSTER" },
    subject: { refs: [], name: "Queued Collective", category, siteIdentityStatus: "VERIFIED" },
  }, { maxSpawned: 0 })))).body;
  const run = () => call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RUN", acceptanceRun: "music-acceptance-1", batchSize: 5 }));
  assert.equal((await send("1", "artist")).state, "ACCEPTED");
  const second = await send("2", "company");
  // What Nexus reads: the contract, its own job key, REFUSED, the reason, and no visit.
  assert.equal(second.contractVersion, "nexus.research-job-result.v1", JSON.stringify(second));
  assert.equal(second.jobKey, "2".repeat(32));
  assert.equal(second.state, "REFUSED");
  assert.equal(second.reason, "AIRE_HELD_BEHIND_EARLIER_RESEARCH: this site is queued or was just read as CREATIVE_ENTITY. Send again after that research is 12 hours old.");
  assert.deepEqual([second.visits, second.discovered], [[], []]);
  await run();
  await db.exec("update aire_pipeline_work_item set completed_at = completed_at - interval '13 hours'");
  assert.equal((await send("3", "company")).state, "ACCEPTED");
  await run();
  assert.equal(executed.length, 2);
});

// The same job sent again: before it runs, while it is reading the site, and after it finished.
test("a repeated SUBMIT or RUN never starts a second visit while the first is running or after it finished", async (context) => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, per_origin_active_leases = 2, max_active_leases = 10");
  const store = new PipelineStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  const resultStore = new InMemoryNexusResultStore();
  let visits = 0, release = () => {}, reading = () => {};
  const started = new Promise<void>((resolve) => { reading = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  context.after(() => release()); // a failure must not leave the first reader waiting
  const executeSourceDiscovery = async (input: unknown) => { visits += 1; reading(); if (visits === 1) await gate; return syntheticResult(input as SourceDiscoveryRequest, []); };
  const runner = (worker: string) => runPipelineWorker({ store, resultStore, executeSourceDiscovery, workerId: worker, batchSize: 5, maxBatches: 1, acceptanceRun: "music-acceptance-1", heartbeatMs: 20 });
  const run = async (worker: string) => ({ claimed: (await runner(worker)).claimed, items: [] });
  const submit = async () => (await (await handleResearchJobRequest(signed(job()), { enabled: true, secret, store, readTree: researchJobReader(pgliteClient(db)), run: null, now: () => now })).json()).state;

  assert.equal(await submit(), "ACCEPTED");
  assert.equal(await submit(), "DUPLICATE", "before it runs");
  const first = run("worker-one");
  await started;
  // Bring the lease close to expiry, as a read longer than the lease would; the renewal must push it out again.
  await db.exec("update aire_pipeline_work_item set lease_expires_at = now() + interval '1 second' where state = 'LEASED'");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(await submit(), "DUPLICATE", "while the first is still running");
  assert.equal((await run("worker-two")).claimed, 0);
  release();
  assert.equal((await first).claimed, 1);
  assert.equal(await submit(), "DUPLICATE", "after it finished");
  assert.equal((await run("worker-three")).claimed, 0);
  assert.equal(visits, 1);
});

// A process that dies after the read but before the result is stored leaves no record that the site was read.
test("after a crash mid-read the lease expires and the site is read again", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const store = new PipelineStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  await handleResearchJobRequest(signed(job({}, { maxSpawned: 0 })), { enabled: true, secret, store, readTree: researchJobReader(pgliteClient(db)), run: null, now: () => now });
  const [dead] = await store.claim("worker-that-dies", 5, 30, "music-acceptance-1");
  assert.ok(dead);
  await db.exec("update aire_pipeline_work_item set lease_expires_at = now() - interval '1 second' where state = 'LEASED'");
  const [again] = await store.claim("worker-after", 5, 30, "music-acceptance-1");
  assert.equal(again?.id, dead.id);
  assert.equal(again?.attempt_count, 2);
});

// The real crawl with an invented site: once the claim is lost nothing more is requested and nothing is stored.
test("a claim taken over stores nothing; a read over the longest hold stops asking and keeps what it read", async () => {
  for (const how of ["taken over", "too long"] as const) {
    const db = await createPreviewDatabase();
    await db.query("select set_config('app.preview_role','service_role',false)");
    await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
    const store = new PipelineStore(sqlRpc((sql, params) => db.query(sql, params) as any));
    const resultStore = new InMemoryNexusResultStore();
    const stored: string[] = [];
    const set = resultStore.set.bind(resultStore);
    resultStore.set = async (key, value) => { stored.push(key); await set(key, value); };
    const asked: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      asked.push(url.pathname);
      if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
      // While the first page is being read another worker takes the item, or time passes.
      if (how === "taken over") await db.exec("update aire_pipeline_work_item set lease_owner = 'another-worker' where state = 'LEASED'");
      await new Promise((resolve) => setTimeout(resolve, how === "too long" ? 2500 : 400));
      return new Response('<html><body><h1>Harbour Rooms</h1><a href="/events">Events</a><a href="/contact">Contact</a></body></html>', { headers: { "content-type": "text/html" } });
    };
    await handleResearchJobRequest(signed(job({}, { maxSpawned: 0 })), { enabled: true, secret, store, readTree: researchJobReader(pgliteClient(db)), run: null, now: () => now });
    const report = await runPipelineWorker({
      store, resultStore, workerId: "slow-worker", batchSize: 1, maxBatches: 1, acceptanceRun: "music-acceptance-1",
      executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} },
      heartbeatMs: 20, ...(how === "too long" ? { longestReadMs: 1500 } : {}),
    });
    assert.deepEqual(asked.filter((path) => path !== "/robots.txt"), ["/"], how);
    const results = stored.filter((key) => !key.startsWith("terminal-url:"));
    if (how === "taken over") {
      assert.equal(report.items[0]!.leaseLost, true, JSON.stringify(report.items));
      assert.deepEqual(results, []);
    } else {
      assert.equal(report.items[0]!.leaseLost ?? false, false, JSON.stringify(report.items));
      assert.equal(results.length, 1);
      // Kept, but not finished: the two pages not asked for are read by the next attempt.
      assert.equal(report.items[0]!.state, "QUEUED", JSON.stringify(report.items));
      assert.equal(report.items[0]!.errorCode, "SOURCE_PARTIAL_UNREAD_PAGES");
    }
  }
});

// A read that died told AIRE nothing about the site, so it is not the kind last read.
test("a kind whose job died is read again when Nexus sends it again", async () => {
  const { call, db, executed } = await setup();
  const send = async (digit: string, category: string) => (await call(signed(job({
    jobKey: digit.repeat(32), idempotencyKey: `nexus-research:${digit.repeat(32)}:1`,
    source: { url: "https://lost-collective.example/", identity: "lost-collective.example", type: "ROSTER_SITE", objective: "ROSTER" },
    subject: { refs: [], name: "Lost Collective", category, siteIdentityStatus: "VERIFIED" },
  }, { maxSpawned: 0 })))).body;
  const run = () => call(signed({ contractVersion: RESEARCH_JOB_CONTRACT, action: "RUN", acceptanceRun: "music-acceptance-1", batchSize: 5 }));
  const age = () => db.exec("update aire_pipeline_work_item set completed_at = completed_at - interval '13 hours'");
  assert.equal((await send("1", "company")).state, "ACCEPTED");
  await run(); await age();
  assert.equal((await send("2", "artist")).state, "ACCEPTED");
  await db.exec("update aire_pipeline_work_item set state = 'DEAD', completed_at = now() where state = 'QUEUED'");
  const again = await send("3", "artist");
  assert.equal(again.state, "ACCEPTED", JSON.stringify(again));
  await run();
  assert.equal(executed.length, 2);
});

// Invented venue with three listed events, read by the real crawl. Saving them is made to run past the lease.
test("the claim is renewed while events are registered, and registration stops once it is lost", async () => {
  for (const how of ["renewed", "taken over"] as const) {
    const db = await createPreviewDatabase();
    await db.query("select set_config('app.preview_role','service_role',false)");
    await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
    const store = new PipelineStore(sqlRpc((sql, params) => db.query(sql, params) as any));
    const discovery = new DiscoveryStore(sqlRpc((sql, params) => db.query(sql, params) as any));
    const record = discovery.recordEvent.bind(discovery);
    const seen: string[] = [];
    discovery.recordEvent = async (input) => {
      if (!seen.length && how === "renewed") {
        await db.exec("update aire_pipeline_work_item set lease_expires_at = now() + interval '5 seconds' where state = 'LEASED'");
        await new Promise((resolve) => setTimeout(resolve, 300));
        const [row] = await rows(db, "select lease_expires_at > now() + interval '100 seconds' as held from aire_pipeline_work_item where state = 'LEASED'");
        seen.push(row.held ? "held" : "expired");
      } else if (!seen.length) {
        await db.exec("update aire_pipeline_work_item set lease_owner = 'another-worker' where state = 'LEASED'");
        await new Promise((resolve) => setTimeout(resolve, 300));
        seen.push("taken");
      } else seen.push("next");
      return record(input);
    };
    const events = ["2027-03-04", "2027-03-05", "2027-03-06"].map((date, index) =>
      ({ "@context": "https://schema.org", "@type": "MusicEvent", name: `Invented Night ${index}`, startDate: `${date}T20:00:00Z`, location: { "@type": "Place", name: "Harbour Rooms" }, url: `/events/night-${index}` }));
    const page = `<html><body><h1>Harbour Rooms</h1><script type="application/ld+json">${JSON.stringify(events)}</script></body></html>`;
    const fetchImpl = async (input: RequestInfo | URL) => new URL(String(input)).pathname === "/robots.txt"
      ? new Response("", { status: 404 }) : new Response(page, { headers: { "content-type": "text/html" } });
    await handleResearchJobRequest(signed(job({}, { maxSpawned: 0 })), { enabled: true, secret, store, readTree: researchJobReader(pgliteClient(db)), run: null, now: () => now });
    const report = await runPipelineWorker({
      store, discovery, resultStore: new InMemoryNexusResultStore(), workerId: "slow-worker", batchSize: 1, maxBatches: 1, acceptanceRun: "music-acceptance-1",
      executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} }, heartbeatMs: 20,
    });
    if (how === "renewed") {
      assert.deepEqual(seen, ["held", "next", "next"], JSON.stringify(report.items));
      assert.equal(report.items[0]!.leaseLost, undefined, JSON.stringify(report.items));
    } else {
      assert.deepEqual(seen, ["taken"], JSON.stringify(report.items));
      assert.equal(report.items[0]!.leaseLost, true, JSON.stringify(report.items));
    }
  }
});

// Invented venue listing 520 gigs: registered in batches to the limit of 500. A crash after the first batch is finished
// from the stored result, with nothing requested from the site again and nothing registered twice.
test("events above 100 are registered in batches, and a crash between batches leaves no doubles", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const store = new PipelineStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  const discovery = new DiscoveryStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  const record = discovery.recordEvent.bind(discovery);
  let calls = 0;
  discovery.recordEvent = async (input) => {
    if (++calls === 101) throw new Error("invented crash");
    return record(input);
  };
  const events = Array.from({ length: 520 }, (_, index) => ({ "@context": "https://schema.org", "@type": "MusicEvent", name: `Invented Night ${index}`,
    startDate: new Date(Date.UTC(2027, 0, 1 + index, 20)).toISOString(), location: { "@type": "Place", name: "Harbour Rooms" }, url: `/events/night-${index}` }));
  const page = `<html><body><h1>Harbour Rooms</h1><script type="application/ld+json">${JSON.stringify(events)}</script></body></html>`;
  let requests = 0;
  const fetchImpl = async (input: RequestInfo | URL) => {
    requests += 1;
    return new URL(String(input)).pathname === "/robots.txt" ? new Response("", { status: 404 }) : new Response(page, { headers: { "content-type": "text/html" } });
  };
  await handleResearchJobRequest(signed(job({}, { maxSpawned: 0 })), { enabled: true, secret, store, readTree: researchJobReader(pgliteClient(db)), run: null, now: () => now });
  const resultStore = new InMemoryNexusResultStore();
  const run = () => runPipelineWorker({
    store, discovery, resultStore, workerId: "batch-worker", batchSize: 1, maxBatches: 1, acceptanceRun: "music-acceptance-1",
    executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} },
  });
  const count = async (sql: string) => Number((await rows(db, sql))[0].n);

  const first = await run();
  assert.equal(first.items[0]!.outcome, "RETRY", JSON.stringify(first.items));
  assert.equal(await count("select count(*) as n from aire_discovery_event"), 100);
  const asked = requests;

  await db.exec("update aire_pipeline_work_item set available_at = now() where state = 'QUEUED'");
  const second = await run();
  assert.equal(second.items[0]!.state, "SUCCEEDED", JSON.stringify(second.items));
  assert.equal(requests, asked, "the stored result is used");
  assert.equal(await count("select count(*) as n from aire_discovery_event"), 500);
  assert.equal(await count("select count(distinct title) as n from aire_discovery_event"), 500);
  assert.equal(await count("select count(*) as n from aire_discovery_relationship where relation = 'OCCURS_AT'"), 500);
  const [item] = await rows(db, "select result_summary from aire_pipeline_work_item where state = 'SUCCEEDED'");
  assert.equal(item.result_summary.events.truncatedEvents, 20);
});
