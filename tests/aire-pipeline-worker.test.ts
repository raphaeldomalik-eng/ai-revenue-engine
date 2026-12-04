import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { createPreviewDatabase } from "../scripts/lead-preview/database.ts";
import { CONTRACTS } from "../src/nexus/contracts.ts";
import { InMemoryNexusResultStore } from "../src/nexus/executor.ts";
import type { SourceDiscoveryRequest } from "../src/nexus/contracts.ts";
import { intakeObservation } from "../src/pipeline/intake.ts";
import { PipelineStore, sqlRpc } from "../src/pipeline/store.ts";
import { runPipelineWorker } from "../src/pipeline/worker.ts";

const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];

async function serviceStore() {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, per_origin_active_leases = 2, max_active_leases = 10");
  return { db, store: new PipelineStore(sqlRpc((sql, params) => db.query(sql, params) as any)) };
}
const rows = async (db: PGlite, sql: string, params: unknown[] = []) => (await db.query<any>(sql, params)).rows;

function venueObservation(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: "obs-venue-0001", originatingProduct: "ai_revenue_engine", observationKind: "SOURCE_URL",
    subjectEntityType: "VENUE", subjectLabel: "Harbour Rooms", sourceUrl: "https://harbour-rooms.example/",
    sourceClass: "OPERATOR_SUPPLIED", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"], locality: "Bristol",
    ...overrides,
  };
}

test("intake → claim → real deterministic crawl → stored evidence, accounted usage, no double charge on replay", async () => {
  const { db, store } = await serviceStore();
  const intake = await intakeObservation(venueObservation(), store);
  assert.equal(intake.nextAction, "EVENT_DISCOVERY");
  assert.equal(intake.work?.outcome, "CREATED");
  const replay = await intakeObservation(venueObservation(), store);
  assert.equal(replay.observationOutcome, "REPLAYED", "observation intake is idempotent");
  assert.equal(replay.work, null);
  const duplicate = await intakeObservation(venueObservation({ idempotencyKey: "obs-venue-0002", sourceUrl: "https://www.harbour-rooms.example/whats-on" }), store);
  assert.equal(duplicate.identityState, "DUPLICATE_OBSERVATION");
  assert.equal(duplicate.nextAction, "NO_ACTION");

  const requested: string[] = [];
  const resultStore = new InMemoryNexusResultStore();
  const executorOptions = {
    resolveHost: publicResolver,
    sleep: async () => {},
    fetchImpl: async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      requested.push(url);
      if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nAllow: /", { headers: { "content-type": "text/plain" } });
      if (url === "https://harbour-rooms.example/") return new Response(`<!doctype html><html><head><title>Harbour Rooms</title></head><body><h1>Harbour Rooms</h1><p>Live music venue in Bristol.</p><a href="mailto:bookings@harbour-rooms.example">bookings@harbour-rooms.example</a></body></html>`, { headers: { "content-type": "text/html" } });
      return new Response("Not found", { status: 404, headers: { "content-type": "text/html" } });
    },
  };
  const report = await runPipelineWorker({ store, resultStore, executorOptions, workerId: "worker-test-1" });
  assert.equal(report.claimed, 1);
  const item = report.items[0]!;
  assert.ok(["SUCCEEDED", "NO_FURTHER_ACTION"].includes(item.outcome), JSON.stringify(item));
  assert.equal(item.replayed, false);
  assert.ok(requested.every((url) => url.startsWith("https://harbour-rooms.example/")), "the crawl stays on the verified origin");
  const [work] = await rows(db, "select state, usage, result_ref, checkpoint, expansion_budget_id from aire_pipeline_work_item where id = $1", [item.workId]);
  assert.ok(work.usage.requests > 0);
  assert.match(work.result_ref, /^nexus_executor_results:/);
  assert.equal(work.checkpoint.stage, "SOURCE_DISCOVERY_RESULT_STORED");
  const [budget] = await rows(db, "select requests_used, requests_reserved from aire_pipeline_expansion_budget where id = $1", [work.expansion_budget_id]);
  assert.equal(budget.requests_used, work.usage.requests);
  assert.equal(budget.requests_reserved, 0);

  // An operator requeue of the same work replays stored evidence: no requests, no extra charge.
  await db.exec(`update aire_pipeline_work_item set state = 'QUEUED', completed_at = null, available_at = now() where id = '${item.workId}'`);
  const before = requested.length;
  const second = await runPipelineWorker({ store, resultStore, executorOptions, workerId: "worker-test-2" });
  assert.equal(second.items[0]!.replayed, true);
  assert.equal(requested.length, before);
  const [after] = await rows(db, "select requests_used from aire_pipeline_expansion_budget where id = $1", [work.expansion_budget_id]);
  assert.equal(after.requests_used, budget.requests_used);
});

function syntheticResult(request: SourceDiscoveryRequest, eventCandidates: Array<Record<string, unknown>>, status = "COMPLETED", retryable = false) {
  return {
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_RESULT_V1,
    discoveryRequestId: request.discoveryRequestId,
    idempotencyKey: request.idempotencyKey,
    subjectReference: request.subjectReference,
    source: { verifiedUrl: request.verifiedSourceUrl, finalUrl: request.verifiedSourceUrl, observedAt: "2026-12-04T10:00:00.000Z", sourceHash: createHash("sha256").update(request.verifiedSourceUrl).digest("hex") },
    crawl: { status, warnings: status === "COMPLETED" ? [] : ["HTTP 503 from origin"], requestCount: 4, pageCount: status === "COMPLETED" ? 3 : 0, bytesRead: 12_000, redirects: 0, blockedCount: 0, retryable },
    identityFacts: [], publicContacts: [], venueFacts: [], imageCandidates: [], evidenceRefs: [],
    eventCandidates,
  };
}
function event(performer: string, links: string[], ticketUrl: string | null = null) {
  return {
    title: `${performer} live`, sourceEventUrl: `https://harbour-rooms.example/events/${performer.toLowerCase().replace(/\W+/g, "-")}`,
    sourcePageUrl: "https://harbour-rooms.example/events", performers: [performer], outboundArtistUrls: links, ticketUrl,
    sourceFingerprint: createHash("sha256").update(performer).digest("hex"), observedAt: "2026-12-04T10:00:00.000Z",
  };
}

test("bounded graph expansion: artist sites spawn crawls, platforms are rejected, limits stop instead of failing", async () => {
  const { db, store } = await serviceStore();
  const root = await intakeObservation(venueObservation(), store);
  const executed: string[] = [];
  const executeSourceDiscovery = async (input: unknown) => {
    const request = input as SourceDiscoveryRequest;
    executed.push(request.verifiedSourceUrl);
    if (request.verifiedSourceUrl.startsWith("https://harbour-rooms.example")) {
      return syntheticResult(request, [
        event("Cairn Echo", ["https://cairnecho.example/", "https://open.spotify.com/artist/abc?si=tracking"], "https://www.skiddle.com/e/1"),
        event("Millgate Tones", ["https://millgatetones.example/"]),
        event("Various", ["https://promoter-collective.example/showcase"]),
      ]);
    }
    // Hop 1 (artist site) links further; the depth limit holds those edges.
    return syntheticResult(request, [event("Cairn Echo", ["https://cairn-echo-fanclub.example/"])]);
  };
  const first = await runPipelineWorker({ store, resultStore: new InMemoryNexusResultStore(), executeSourceDiscovery: executeSourceDiscovery as any, workerId: "worker-exp-1" });
  const expansion = first.items[0]!.expansion!;
  assert.ok(expansion, JSON.stringify(first.items[0]));
  assert.equal(expansion.byDisposition.REJECTED_TICKETING_PLATFORM, 1);
  assert.equal(expansion.byDisposition.REJECTED_STREAMING_OR_SOCIAL_PLATFORM, 1);
  assert.equal(expansion.routed, 3);
  assert.equal(expansion.spawned, 2, "two artist-controlled sites become crawls");

  assert.equal(expansion.stopped, 1);
  const children = await rows(db, "select subject_key, state, depth, stop_reason from aire_pipeline_work_item where parent_work_id = $1 order by subject_key", [root.work!.workId]);
  assert.deepEqual(children.map((row) => [row.subject_key, row.state, row.depth, row.stop_reason]), [
    ["domain:cairnecho.example", "QUEUED", 1, null],
    ["domain:millgatetones.example", "QUEUED", 1, null],
    // The promoter page is a graph edge, not first-party evidence: resolving its website would need a
    // paid provider, which this expansion budget does not allow, so the edge stops at the budget.
    ["domain:promoter-collective.example", "STOPPED", 1, "EXPANSION_PROVIDER_NOT_ALLOWED"],
  ]);
  const [promoter] = await rows(db, "select next_action, source_class from aire_pipeline_observation where subject_key = 'domain:promoter-collective.example'");
  assert.equal(promoter.source_class, "SECONDARY_PUBLIC_WEB");
  assert.equal(promoter.next_action, "WEBSITE_RESOLUTION");

  const second = await runPipelineWorker({ store, resultStore: new InMemoryNexusResultStore(), executeSourceDiscovery: executeSourceDiscovery as any, workerId: "worker-exp-2", batchSize: 5 });
  assert.equal(second.claimed, 2);
  for (const item of second.items) assert.equal(item.expansion?.stopReason, "MAX_DEPTH_1_REACHED", "hop-1 results do not expand past the root budget depth");
  assert.equal(executed.length, 3);
  const [budget] = await rows(db, "select spawned_count, max_spawned, requests_used, pages_used, state from aire_pipeline_expansion_budget");
  assert.deepEqual([budget.spawned_count, budget.requests_used, budget.pages_used, budget.state], [2, 12, 9, "OPEN"]);
});

test("retryable source failures back off; terminal failures dead-letter; paid work is never executed", async () => {
  const { db, store } = await serviceStore();
  await intakeObservation(venueObservation(), store);
  await intakeObservation(venueObservation({ idempotencyKey: "obs-blocked-01", subjectLabel: "Closed Hall", sourceUrl: "https://closed-hall.example/" }), store);
  await intakeObservation(venueObservation({ idempotencyKey: "obs-agency-01", subjectEntityType: "ORGANISATION", subjectLabel: "Bright Events", sourceUrl: null, sourceClass: "PROVIDER_API", businessType: "EVENT_AGENCY", roles: ["EVENT_ORGANISER"] }), store);
  let calls = 0;
  const execute = async (input: unknown) => {
    calls += 1;
    const request = input as SourceDiscoveryRequest;
    return request.verifiedSourceUrl.includes("closed-hall")
      ? syntheticResult(request, [], "BLOCKED", false)
      : syntheticResult(request, [], "FAILED", true);
  };
  const report = await runPipelineWorker({ store, resultStore: new InMemoryNexusResultStore(), executeSourceDiscovery: execute as any, workerId: "worker-fail", batchSize: 5 });
  assert.equal(report.claimed, 2, "the held paid-provider item is never claimed");
  assert.equal(calls, 2);
  const states = Object.fromEntries((await rows(db, "select subject_key, state, last_error_code, hold_reason from aire_pipeline_work_item")).map((row) => [row.subject_key, row]));
  assert.equal(states["domain:harbour-rooms.example"].state, "QUEUED");
  assert.equal(states["domain:harbour-rooms.example"].last_error_code, "SOURCE_FAILED_RETRYABLE");
  assert.equal(states["domain:closed-hall.example"].state, "DEAD");
  assert.equal(states["domain:closed-hall.example"].last_error_code, "SOURCE_BLOCKED");
  const agency = Object.values(states).find((row: any) => row.subject_key.startsWith("name:organisation:bright-events")) as any;
  assert.equal(agency.hold_reason, "PAID_PROVIDER_DISABLED");
});
