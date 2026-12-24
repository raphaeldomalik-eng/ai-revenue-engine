import { isStreetAddress } from "../src/discovery/contracts.ts";
import { isSameVenue, normaliseFirstPartyEvents } from "../src/discovery/first-party.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { adminId, asMember, createPreviewDatabase, operatorId, viewerId } from "../scripts/lead-preview/database.ts";
import {
  bristolScope, fixtureTicketmasterFetch, harbourRoomsEventCandidates, johannesburgScope, providerPage, bristolProviderEvents,
} from "../scripts/lead-preview/discovery-fixtures.ts";
import { consumerReadiness } from "../src/discovery/consumers.ts";
import { occurrenceKeys, validateScope, type NormalisedEvent } from "../src/discovery/contracts.ts";
import { buildHandoffSummary } from "../src/discovery/handoff.ts";
import { planScope } from "../src/discovery/planner.ts";
import { structuredProvidersFromEnv } from "../src/discovery/runtime.ts";
import { DiscoveryStore } from "../src/discovery/store.ts";
import { fetchTicketmasterScope, mapTicketmasterEvent, ProviderError, ticketmasterQuery } from "../src/discovery/ticketmaster.ts";
import { CONTRACTS, type SourceDiscoveryRequest } from "../src/nexus/contracts.ts";
import { InMemoryNexusResultStore } from "../src/nexus/executor.ts";
import { PipelineStore, sqlRpc, type PipelineRpc } from "../src/pipeline/store.ts";
import { runPipelineWorker } from "../src/pipeline/worker.ts";

const FIXTURE_KEY = "fixture-key-not-a-credential";
const rows = async (db: PGlite, sql: string, params: unknown[] = []) => (await db.query<any>(sql, params)).rows;

function memberRpc(db: PGlite, userId: string): PipelineRpc {
  return (fn, args, options) => asMember(db, userId, (tx) => sqlRpc((sql, params) => tx.query(sql, params) as any)(fn, args, options));
}

async function serviceDb(options: { providersActivated?: boolean } = {}) {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec(`update aire_pipeline_control set paused = false, per_origin_active_leases = 2, max_active_leases = 10, structured_providers_enabled = ${options.providersActivated ? "true" : "false"}`);
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  return { db, store: new PipelineStore(rpc), discovery: new DiscoveryStore(rpc) };
}

function syntheticResult(request: SourceDiscoveryRequest, eventCandidates: Array<Record<string, unknown>>) {
  return {
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_RESULT_V1,
    discoveryRequestId: request.discoveryRequestId,
    idempotencyKey: request.idempotencyKey,
    subjectReference: request.subjectReference,
    source: { verifiedUrl: request.verifiedSourceUrl, finalUrl: request.verifiedSourceUrl, observedAt: "2026-12-04T10:00:00.000Z", sourceHash: createHash("sha256").update(request.verifiedSourceUrl).digest("hex") },
    crawl: { status: "COMPLETED", warnings: [], requestCount: 3, pageCount: 2, bytesRead: 9_000, redirects: 0, blockedCount: 0, retryable: false },
    identityFacts: [], publicContacts: [], venueFacts: [], imageCandidates: [], evidenceRefs: [],
    eventCandidates,
  };
}

test("scopes are admin-managed; planning holds provider work until providers are activated; seeds route through intake", async () => {
  const db = await createPreviewDatabase();
  await db.exec("update aire_pipeline_control set paused = false");
  const operator = new DiscoveryStore(memberRpc(db, operatorId));
  const admin = new DiscoveryStore(memberRpc(db, adminId));
  const viewer = new DiscoveryStore(memberRpc(db, viewerId));

  await assert.rejects(operator.upsertScope(bristolScope, "Operator tries to add a scope"), /AIRE_PIPELINE_ADMIN_REQUIRED/);
  await assert.rejects(admin.upsertScope(bristolScope, "no"), /AIRE_PIPELINE_REASON_REQUIRED/);
  assert.deepEqual(await admin.upsertScope(validateScope(bristolScope), "Bristol acceptance scope"), { scopeKey: "gb-bristol-live", enabled: true });
  await admin.upsertScope(validateScope({ ...johannesburgScope, enabled: false }), "Johannesburg scope, not yet enabled");

  const plan = await planScope({ store: new PipelineStore(memberRpc(db, operatorId)), discovery: operator, scopeKey: "gb-bristol-live", reason: "Plan Bristol discovery", now: new Date("2026-12-04T09:00:00Z") });
  assert.equal(plan.structuredProvidersEnabled, false);
  assert.deepEqual(plan.providerWork.map((work) => [work.provider, work.state, work.holdReason]), [["TICKETMASTER", "HELD", "PROVIDER_NOT_ACTIVATED"]]);
  assert.equal(plan.seeds.length, 1);
  assert.equal(plan.seeds[0]!.nextAction, "EVENT_DISCOVERY");
  assert.equal(plan.seeds[0]!.workState, "QUEUED");

  // Same scope, same day: idempotent, no second provider item and no second seed observation.
  const again = await planScope({ store: new PipelineStore(memberRpc(db, operatorId)), discovery: operator, scopeKey: "gb-bristol-live", reason: "Plan Bristol discovery", now: new Date("2026-12-04T15:00:00Z") });
  assert.equal(again.providerWork[0]!.outcome, "REPLAYED");
  assert.equal(again.seeds[0]!.outcome, "REPLAYED");
  const [provider] = await rows(db, "select count(*)::int as n, min(request_budget) as budget, min(origin_key) as origin from aire_pipeline_work_item where purpose = 'EVENT_PROVIDER_DISCOVERY'");
  assert.deepEqual([provider.n, provider.budget, provider.origin], [1, 2, "app.ticketmaster.com"]);
  const [budget] = await rows(db, "select b.provider_allowances from aire_pipeline_expansion_budget b join aire_pipeline_work_item w on w.expansion_budget_id = b.id where w.purpose = 'EVENT_PROVIDER_DISCOVERY'");
  assert.deepEqual([...budget.provider_allowances].sort(), ["PUBLIC_WEB", "TICKETMASTER"], "provider-root budgets allow the provider and official sites, never paid providers");

  await assert.rejects(planScope({ store: new PipelineStore(memberRpc(db, operatorId)), discovery: operator, scopeKey: "za-johannesburg-live", reason: "Plan disabled scope" }), /AIRE_DISCOVERY_SCOPE_DISABLED/);
  await assert.rejects(viewer.claimScope("gb-bristol-live", "Viewer tries to plan"), /AIRE_PIPELINE_/);
  // Events and relationships are written by the service worker only.
  await assert.rejects(operator.recordEvent({ keys: ["occ:x:2027-01-01:y"] }), /permission denied|AIRE_PIPELINE_SERVICE_ROLE_REQUIRED/);
  await assert.rejects(operator.recordRelationship({ fromKey: "a", relation: "REFERENCES", toKey: "b" }), /permission denied|AIRE_PIPELINE_SERVICE_ROLE_REQUIRED/);
  // There is no RPC that activates providers; an attempted direct write is refused.
  await assert.rejects(asMember(db, adminId, (tx) => tx.query("update aire_pipeline_control set structured_providers_enabled = true")), /permission denied/);

  const overview = await viewer.overview() as any;
  assert.equal(overview.control.structuredProvidersEnabled, false);
  assert.equal(overview.metrics.providerWorkHeld, 1);
  const [audit] = await rows(db, "select count(*)::int as n from aire_pipeline_work_event where event in ('SCOPE_UPSERTED','SCOPE_PLANNED')");
  assert.ok(audit.n >= 4);

  // After the custodian activates structured providers (a direct, separately authorised change),
  // planning again releases the held item instead of being blocked by it.
  await db.exec("update aire_pipeline_control set structured_providers_enabled = true");
  const released = await planScope({ store: new PipelineStore(memberRpc(db, operatorId)), discovery: operator, scopeKey: "gb-bristol-live", reason: "Plan after activation", now: new Date("2026-12-04T18:00:00Z") });
  assert.deepEqual([released.providerWork[0]!.outcome, released.providerWork[0]!.state], ["RELEASED", "QUEUED"]);
  const [releasedEvent] = await rows(db, "select count(*)::int as n from aire_pipeline_work_event where event = 'RELEASED'");
  assert.equal(releasedEvent.n, 1);
  const repeat = await planScope({ store: new PipelineStore(memberRpc(db, operatorId)), discovery: operator, scopeKey: "gb-bristol-live", reason: "Plan after activation", now: new Date("2026-12-04T18:00:00Z") });
  assert.equal(repeat.providerWork[0]!.outcome, "REPLAYED", "release happens once; the queued item is not duplicated");
});

test("provider and first-party evidence for the same gig resolve to one event; repeat evidence is reused; graph stays bounded", async () => {
  const { db, store, discovery } = await serviceDb({ providersActivated: true });
  await discovery.upsertScope(validateScope(bristolScope), "Bristol acceptance scope");
  const plan = await planScope({ store, discovery, scopeKey: "gb-bristol-live", reason: "Plan Bristol discovery", now: new Date("2026-12-04T09:00:00Z") });
  assert.equal(plan.providerWork[0]!.state, "QUEUED", "activated in the database, so the provider item is executable");

  const requested: string[] = [];
  const crawled: string[] = [];
  const structuredProviders = {
    TICKETMASTER: (scope: ReturnType<typeof validateScope>, maxRequests: number) =>
      fetchTicketmasterScope({ apiKey: FIXTURE_KEY, scope, maxRequests, now: new Date("2026-12-04T09:00:00Z"), fetchImpl: fixtureTicketmasterFetch(requested), sleep: async () => {} }),
  };
  const executeSourceDiscovery = async (input: unknown) => {
    const request = input as SourceDiscoveryRequest;
    crawled.push(request.verifiedSourceUrl);
    return syntheticResult(request, request.verifiedSourceUrl.startsWith("https://harbour-rooms.example") ? harbourRoomsEventCandidates() : []);
  };
  const deps = { store, discovery, structuredProviders, resultStore: new InMemoryNexusResultStore(), executeSourceDiscovery: executeSourceDiscovery as any };
  const first = await runPipelineWorker({ ...deps, workerId: "discovery-1", batchSize: 5 });
  assert.equal(first.claimed, 2, "the provider scope item and the first-party seed crawl");
  const providerItem = first.items.find((item) => item.purpose === "EVENT_PROVIDER_DISCOVERY")!;
  assert.equal(providerItem.outcome, "SUCCEEDED", JSON.stringify(providerItem));
  assert.equal(providerItem.events?.received, 3, "the date-TBA provider event is skipped, never guessed");
  assert.equal(requested.length, 1);
  assert.ok(requested[0]!.includes("latlong=51.4545%2C-2.5879") && requested[0]!.includes("radius=15") && requested[0]!.includes("countryCode=GB"));

  const events = await rows(db, "select title, status, providers, source_kinds, evidence_count, review_state, local_date::text as local_date, canonical_event_id, identity_authority from aire_discovery_event order by local_date");
  assert.deepEqual(events.map((event) => [event.local_date, event.status, event.evidence_count]), [
    ["2027-01-15", "SCHEDULED", 2],
    ["2027-01-22", "SCHEDULED", 1],
    ["2027-01-29", "SCHEDULED", 1],
    ["2027-02-03", "CANCELLED", 1],
  ]);
  const cairn = events[0]!;
  assert.deepEqual([...cairn.providers].sort(), ["PUBLIC_WEB", "TICKETMASTER"], "one occurrence, both sources");
  assert.equal(cairn.review_state, "CANDIDATE");
  assert.equal(cairn.canonical_event_id, null, "AIRE proposes; Nexus owns canonical events");
  assert.ok(events.every((event) => event.identity_authority === "AIRE_PROPOSED"));

  const relations = await rows(db, "select relation, from_type, to_type, from_label, to_label from aire_discovery_relationship order by relation, from_label, to_label");
  const has = (relation: string, from: string, to: string) => relations.some((row) => row.relation === relation && String(row.from_label).includes(from) && String(row.to_label).includes(to));
  assert.ok(has("PERFORMS_AT", "Cairn Echo", "Cairn Echo"));
  assert.ok(has("PERFORMS_AT", "Saltmarsh Choir", "Millgate Tones"), "support acts are related to the headline event");
  assert.ok(has("OCCURS_AT", "Millgate Tones", "Lantern Hall"));
  assert.ok(has("PROMOTES", "Harbour Promotions", "Cairn Echo"));
  assert.ok(has("IS_OFFICIAL_SOURCE_FOR", "https://cairnecho.example/", "Cairn Echo"));
  assert.ok(relations.every((row) => row.relation !== "PERFORMS_AT" || row.from_type === "CREATIVE_ENTITY"));
  const [authority] = await rows(db, "select array_agg(distinct authority) as a from aire_discovery_relationship");
  assert.deepEqual(authority.a, ["AIRE_PROPOSED"]);

  // The artist's official site was reached from two directions (provider homepage link and the
  // venue page link) but is one subject with one crawl, charged to a bounded budget.
  const artistWork = await rows(db, "select subject_key, state, depth, parent_work_id from aire_pipeline_work_item where subject_key = 'domain:cairnecho.example'");
  assert.equal(artistWork.length, 1);
  assert.equal(artistWork[0].depth, 1);
  // Provider venues without an official site would need a paid lookup to resolve; they stop at the budget.
  const venueWork = await rows(db, "select state, stop_reason, hold_reason from aire_pipeline_work_item w join aire_pipeline_observation o on o.id = w.observation_id where o.subject_label = 'Lantern Hall'");
  assert.ok(venueWork.every((row) => row.state === "STOPPED" || row.state === "HELD"), JSON.stringify(venueWork));
  const [paid] = await rows(db, "select count(*)::int as n from aire_pipeline_work_item where state in ('QUEUED','LEASED','SUCCEEDED') and provider_allowances && array['GOOGLE_PLACES','APOLLO','OPENAI']");
  assert.equal(paid.n, 0, "no paid provider work is executable");

  // Usage: one provider request charged to the provider budget.
  const [providerWork] = await rows(db, "select usage, b.requests_used from aire_pipeline_work_item w join aire_pipeline_expansion_budget b on b.id = w.expansion_budget_id where w.purpose = 'EVENT_PROVIDER_DISCOVERY'");
  assert.equal(providerWork.usage.requests, 1);
  assert.ok(providerWork.requests_used >= 1);

  // Requeue the provider item: identical provider records are evidence reuse, not new events.
  await db.exec("update aire_pipeline_work_item set state = 'QUEUED', completed_at = null, available_at = now() where purpose = 'EVENT_PROVIDER_DISCOVERY'");
  const second = await runPipelineWorker({ ...deps, workerId: "discovery-2", batchSize: 1 });
  assert.equal(second.items[0]!.events?.evidenceReused, 3);
  assert.equal(second.items[0]!.events?.created, 0);
  const [count] = await rows(db, "select count(*)::int as events, sum(evidence_count)::int as evidence from aire_discovery_event");
  assert.deepEqual([count.events, count.evidence], [4, 5]);

  const overview = await discovery.overview() as any;
  assert.equal(overview.metrics.events, 4);
  assert.equal(overview.metrics.crossSourceEvents, 1);
  assert.ok(overview.metrics.duplicatesPrevented >= 1);
  assert.ok(overview.artists.some((artist: any) => artist.subjectLabel === "Cairn Echo"));
  assert.ok(!JSON.stringify(overview).includes(FIXTURE_KEY), "the provider key never reaches stored state");
  const [leak] = await rows(db, "select count(*)::int as n from aire_pipeline_work_item where result_summary::text like $1 or checkpoint::text like $1 or payload::text like $1", [`%${FIXTURE_KEY}%`]);
  assert.equal(leak.n, 0);

  const handoff = buildHandoffSummary(overview.events);
  assert.equal(handoff.sent, false);
  assert.equal(handoff.publicationAuthorised, false);
  assert.deepEqual(handoff.counts, { CARRIED_BY_SOURCE_DISCOVERY_RESULT: 2, CARRIED_BY_EVENT_CATALOGUE_READ: 2, HELD_CONFLICT: 0, NEXUS_CANONICAL: 0 });

  const readiness = consumerReadiness(overview.scopes, overview.events);
  assert.equal(readiness.find((r) => r.product === "last_train_home")?.state, "SHADOW_ONLY");
  assert.equal(readiness.find((r) => r.product === "prestige_global")?.state, "NEEDS_LOCATION", "the first-party-only event has no coordinates");
  assert.ok(readiness.every((r) => r.publicationAuthorised === false && r.writesToProduct === false));
});

test("a known listing read again with better act extraction refreshes its line-up", async () => {
  const { db, discovery } = await serviceDb();
  const base = { keys: ["occ:lantern-hall:2027-02-01:jam"], title: "Jam Session with The Example Trio", localDate: "2027-02-01", venueSubjectKey: "domain:lantern.example", venueLabel: "Lantern Hall", market: "GB", performers: ["Jam Session", "The Example Trio"], sourceKind: "FIRST_PARTY", provider: "PUBLIC_WEB", evidenceRef: "site#jam", fingerprint: "fixture-lineup-0001", observedAt: "2026-12-15T10:00:00Z" };
  const lineUp = async (): Promise<string[]> => (await rows(db, "select performers from aire_discovery_event"))[0]!.performers;
  assert.equal((await discovery.recordEvent(base)).outcome, "CREATED");
  assert.equal((await discovery.recordEvent(base)).outcome, "EVIDENCE_REUSED");
  assert.equal((await discovery.recordEvent({ ...base, performers: ["The Example Trio"] })).outcome, "LINEUP_REFRESHED");
  assert.deepEqual(await lineUp(), ["The Example Trio"], "the night's name is no longer recorded as an act");
  assert.equal((await discovery.recordEvent({ ...base, performers: [] })).outcome, "EVIDENCE_REUSED");
  assert.deepEqual(await lineUp(), ["The Example Trio"], "an empty read never removes acts");

  // With a second piece of evidence, a repeat read may no longer replace what both support.
  assert.equal((await discovery.recordEvent({ ...base, fingerprint: "fixture-lineup-0002", performers: ["Second Act"] })).outcome, "MATCHED");
  assert.equal((await discovery.recordEvent({ ...base, performers: ["Other Name"] })).outcome, "EVIDENCE_REUSED");
  assert.deepEqual([...(await lineUp())].sort(), ["Second Act", "The Example Trio"]);
  assert.equal((await rows(db, "select evidence_count from aire_discovery_event"))[0]!.evidence_count, 2);
});

test("event contract v2: billing position, promoters, coordinate basis and cancellation travel with the occurrence; unknown stays unknown", async () => {
  const { db, discovery } = await serviceDb();
  const catalogue = async () => ((await sqlRpc((sql, params) => db.query(sql, params) as any)("aire_industry_nexus_catalogue", { p: { section: "EVENTS" } })) as { items: any[] }).items;
  const provider = { keys: ["occ:lantern-hall:2027-03-01:millgate"], title: "Millgate Tones", localDate: "2027-03-01", status: "SCHEDULED", venueSubjectKey: "ext:ticketmaster:zfix-v-lantern", venueLabel: "Lantern Hall", market: "GB", latitude: 51.45, longitude: -2.59, coordinatesBasis: "PROVIDER_VENUE", performers: ["Millgate Tones", "Support Act"], performerDetails: [{ name: "Millgate Tones", position: 0, billingRole: "UNKNOWN", participation: "ADVERTISED" }, { name: "Support Act", position: 1, billingRole: "UNKNOWN", participation: "ADVERTISED" }], promoters: [{ name: "Example Presents", provider: "TICKETMASTER", providerId: "p1" }], sourceKind: "PROVIDER", provider: "TICKETMASTER", evidenceRef: "provider:ticketmaster:event:v2", fingerprint: "fixture-v2-0000001", observedAt: "2026-12-04T10:00:00Z" };
  assert.equal((await discovery.recordEvent(provider)).outcome, "CREATED");
  const [first] = await catalogue();
  assert.deepEqual(first.performerDetails.map((p: any) => [p.name, p.position, p.billingRole]), [["Millgate Tones", 0, "UNKNOWN"], ["Support Act", 1, "UNKNOWN"]]);
  assert.deepEqual(first.promoters, [{ name: "Example Presents", provider: "TICKETMASTER", providerId: "p1" }]);
  assert.deepEqual(first.coordinates, { latitude: 51.45, longitude: -2.59, basis: "PROVIDER_VENUE" });
  assert.equal(first.cancellation.state, "SCHEDULED");

  // A later source says the night is cancelled: the state is reported with the evidence, and the disagreement is flagged.
  await discovery.recordEvent({ ...provider, status: "CANCELLED", sourceKind: "FIRST_PARTY", provider: "PUBLIC_WEB", evidenceRef: "site#v2", fingerprint: "fixture-v2-0000002", observedAt: "2026-12-10T10:00:00Z" });
  const [later] = await catalogue();
  assert.deepEqual([...later.cancellation.evidenceStatuses].sort(), ["CANCELLED", "SCHEDULED"]);
  assert.equal(later.reviewState, "CONFLICT");
  assert.equal(later.promoters.length, 1, "a repeated promoter is not duplicated");

  // No coordinates and no promoter: reported as unknown, not guessed.
  await discovery.recordEvent({ keys: ["occ:other:2027-03-02:solo"], title: "Solo Night", localDate: "2027-03-02", venueLabel: "Other Room", market: "GB", performers: [], sourceKind: "FIRST_PARTY", provider: "PUBLIC_WEB", evidenceRef: "site#solo", fingerprint: "fixture-v2-0000003", observedAt: "2026-12-11T10:00:00Z" });
  const solo = (await catalogue()).find((item) => item.title === "Solo Night");
  assert.equal(solo.coordinates, null);
  assert.deepEqual([solo.promoters, solo.performerDetails], [[], []]);
});

test("conflicting sources are flagged for review instead of overwritten", async () => {
  const { discovery } = await serviceDb();
  const base = { keys: ["occ:lantern-hall:2027-01-22:millgate-tones"], title: "Millgate Tones", localDate: "2027-01-22", startAt: "2027-01-22T19:30:00Z", status: "SCHEDULED", venueSubjectKey: "ext:ticketmaster:zfix-v-lantern", venueLabel: "Lantern Hall", market: "GB", performers: ["Millgate Tones"], sourceKind: "PROVIDER", provider: "TICKETMASTER", evidenceRef: "provider:ticketmaster:event:x", fingerprint: "fixture-fingerprint-0001", observedAt: "2026-12-04T10:00:00Z" };
  assert.equal((await discovery.recordEvent(base)).outcome, "CREATED");
  assert.equal((await discovery.recordEvent(base)).outcome, "EVIDENCE_REUSED");
  const moved = await discovery.recordEvent({ ...base, startAt: "2027-01-22T22:30:00Z", status: "CANCELLED", sourceKind: "FIRST_PARTY", provider: "PUBLIC_WEB", evidenceRef: "site#e", fingerprint: "fixture-fingerprint-0002", scopeKey: "gb-bristol-live" });
  assert.equal(moved.outcome, "MATCHED");
  assert.equal(moved.reviewState, "CONFLICT");
  assert.deepEqual(moved.conflicts!.map((c: any) => c.code).sort(), ["START_TIME_MISMATCH", "STATUS_MISMATCH"]);
  const handoff = buildHandoffSummary([{ id: moved.eventId, title: "Millgate Tones", reviewState: "CONFLICT", providers: ["TICKETMASTER", "PUBLIC_WEB"] }]);
  assert.equal(handoff.counts.HELD_CONFLICT, 1);
  const [stored] = ((await discovery.overview()) as any).events;
  assert.equal(stored.scopeKey, "gb-bristol-live", "a matched listing adds the scope the first listing lacked");
  assert.equal(stored.startAt.slice(0, 16), "2027-01-22T19:30", "conflicting facts are recorded as conflicts, not overwritten");
});

test("structured provider work is held when the deployment has no configured provider, even if the database allows it", async () => {
  const { db, store, discovery } = await serviceDb({ providersActivated: true });
  await discovery.upsertScope(validateScope({ ...bristolScope, seeds: [] }), "Bristol scope without seeds");
  await planScope({ store, discovery, scopeKey: "gb-bristol-live", reason: "Plan Bristol discovery" });
  const report = await runPipelineWorker({ store, discovery, resultStore: new InMemoryNexusResultStore(), workerId: "unconfigured", structuredProviders: structuredProvidersFromEnv({ AIRE_TICKETMASTER_DISCOVERY_ENABLED: "true" }) });
  assert.equal(report.items[0]!.outcome, "HELD");
  const [work] = await rows(db, "select state, hold_reason, usage from aire_pipeline_work_item where purpose = 'EVENT_PROVIDER_DISCOVERY'");
  assert.deepEqual([work.state, work.hold_reason, work.usage.requests], ["HELD", "PROVIDER_NOT_ACTIVATED", 0]);
});

test("deployment provider gate needs an explicit flag and a credential", () => {
  assert.equal(structuredProvidersFromEnv({}), undefined);
  assert.equal(structuredProvidersFromEnv({ AIRE_TICKETMASTER_API_KEY: "x" }), undefined);
  assert.equal(structuredProvidersFromEnv({ AIRE_TICKETMASTER_DISCOVERY_ENABLED: "true" }), undefined);
  assert.equal(typeof structuredProvidersFromEnv({ AIRE_TICKETMASTER_DISCOVERY_ENABLED: "true", AIRE_TICKETMASTER_API_KEY: "x" })?.TICKETMASTER, "function");
});

test("Ticketmaster mapping (LTH donor rules): confirmed dates only, explicit instants, official homepages, no ticketing hosts", () => {
  const observedAt = "2026-12-04T10:00:00.000Z";
  const [cairn, millgate, salt, tba] = bristolProviderEvents.map((event) => mapTicketmasterEvent(event, { market: "GB" }, observedAt));
  assert.equal(tba, null);
  assert.equal(cairn!.startAt, "2027-01-15T20:00:00.000Z");
  assert.equal(cairn!.performers[0]!.officialUrl, "https://cairnecho.example/");
  assert.equal(cairn!.venue!.latitude, 51.4501);
  assert.equal(cairn!.organisers[0]!.name, "Harbour Promotions");
  assert.equal(salt!.status, "CANCELLED");
  assert.deepEqual(millgate!.performers.map((p) => p.name), ["Millgate Tones", "Saltmarsh Choir"]);
  const homepageOnTicketmaster = mapTicketmasterEvent({ ...bristolProviderEvents[0]!, _embedded: { ...bristolProviderEvents[0]!._embedded, attractions: [{ id: "a", name: "A", externalLinks: { homepage: [{ url: "https://www.ticketmaster.co.uk/a" }] } }] } }, { market: "GB" }, observedAt);
  assert.equal(homepageOnTicketmaster!.performers[0]!.officialUrl, null);
  const noOffset = mapTicketmasterEvent({ ...bristolProviderEvents[0]!, dates: { start: { localDate: "2027-01-15", dateTime: "2027-01-15T20:00:00" } } }, { market: "GB" }, observedAt);
  assert.equal(noOffset!.startAt, null, "a local time without a zone is not an instant");

  const scope = validateScope(bristolScope);
  const query = ticketmasterQuery(scope, new Date("2026-12-04T09:00:00Z"), 0);
  assert.equal(query.get("classificationName"), "music");
  assert.equal(query.get("endDateTime"), "2027-03-04T09:00:00Z");
  assert.equal(query.has("apikey"), false, "the key is added only on the outbound request");
  const cityOnly = ticketmasterQuery(validateScope({ ...bristolScope, latitude: null, longitude: null, radiusKm: null }), new Date(), 0);
  assert.equal(cityOnly.get("city"), "Bristol");
});

test("Ticketmaster fetch is bounded by scope pages and request budget; failures are classified", async () => {
  const scope = validateScope({ ...bristolScope, maxProviderPages: 2 });
  const seen: string[] = [];
  const manyPages = async (input: string) => {
    seen.push(input);
    return new Response(JSON.stringify({ ...providerPage(bristolProviderEvents), page: { totalPages: 9 } }), { status: 200 });
  };
  const result = await fetchTicketmasterScope({ apiKey: FIXTURE_KEY, scope, maxRequests: 10, fetchImpl: manyPages, sleep: async () => {} });
  assert.equal(seen.length, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.events.length, 3, "repeated provider records across pages are kept once");
  assert.equal(result.usage.costMicroUsd, 0);
  assert.ok(!JSON.stringify(result).includes(FIXTURE_KEY));
  const oneRequest = await fetchTicketmasterScope({ apiKey: FIXTURE_KEY, scope, maxRequests: 1, fetchImpl: manyPages, sleep: async () => {} });
  assert.equal(oneRequest.usage.requests, 1);

  const status = (code: number) => async () => new Response("{}", { status: code });
  await assert.rejects(fetchTicketmasterScope({ apiKey: "", scope, maxRequests: 1 }), (e: ProviderError) => e.code === "PROVIDER_CREDENTIAL_MISSING" && !e.retryable);
  await assert.rejects(fetchTicketmasterScope({ apiKey: FIXTURE_KEY, scope, maxRequests: 1, fetchImpl: status(401) }), (e: ProviderError) => e.code === "PROVIDER_AUTH_FAILED" && !e.retryable && !e.message.includes(FIXTURE_KEY));
  await assert.rejects(fetchTicketmasterScope({ apiKey: FIXTURE_KEY, scope, maxRequests: 1, fetchImpl: status(429) }), (e: ProviderError) => e.code === "PROVIDER_RATE_LIMITED" && e.retryable);
  await assert.rejects(fetchTicketmasterScope({ apiKey: FIXTURE_KEY, scope, maxRequests: 1, fetchImpl: status(503) }), (e: ProviderError) => e.retryable);
});

test("occurrence keys let an artist's own listing meet the venue and provider listings", () => {
  const event = (overrides: Partial<NormalisedEvent>) => ({ provider: "PUBLIC_WEB" as const, externalId: null, localDate: "2027-01-15", title: "Cairn Echo", performers: [{ name: "Cairn Echo", provider: null, providerId: null, officialUrl: null, genres: [] }], venue: { label: "Harbour Rooms", subjectKey: null, locality: "Bristol", countryCode: "GB", postalCode: null, latitude: null, longitude: null, provider: null, providerId: null, officialUrl: null }, ...overrides });
  const venueSite = occurrenceKeys(event({ title: "Cairn Echo live" }));
  const artistSite = occurrenceKeys(event({ venue: { ...event({}).venue!, label: "The Harbour Rooms, Bristol", locality: null } as NonNullable<NormalisedEvent["venue"]> }));
  const provider = occurrenceKeys(event({ provider: "TICKETMASTER", externalId: "ZFIX-E-1" }));
  assert.equal(provider[0], "ext:ticketmaster:event:zfix-e-1");
  const shared = "occ:harbour-rooms:2027-01-15:cairn-echo";
  assert.ok(venueSite.includes(shared) && artistSite.includes(shared) && provider.includes(shared));
  assert.deepEqual(occurrenceKeys(event({ venue: null })), [], "no venue, no occurrence");
});

test("scope validation bounds geography, products, providers and expansion", () => {
  assert.throws(() => validateScope({ ...bristolScope, providers: ["GOOGLE_PLACES"] }), /DISCOVERY_SCOPE_PROVIDERS_INVALID/);
  assert.throws(() => validateScope({ ...bristolScope, products: ["ticket_report", "unknown"] }), /DISCOVERY_SCOPE_PRODUCTS_INVALID/);
  assert.throws(() => validateScope({ ...bristolScope, latitude: 95 }), /DISCOVERY_SCOPE_GEO_INVALID/);
  assert.throws(() => validateScope({ ...bristolScope, longitude: null }), /DISCOVERY_SCOPE_GEO_INVALID/);
  assert.throws(() => validateScope({ ...bristolScope, seeds: [{ label: "Plain", url: "http://insecure.example/", entityType: "VENUE" }] }), /DISCOVERY_SCOPE_SEEDS_INVALID/);
  const capped = validateScope({ ...bristolScope, maxProviderPages: 5, expansion: { maxDepth: 9, maxSpawned: 1000 } });
  assert.deepEqual([capped.expansion.maxDepth, capped.expansion.maxSpawned], [2, 100]);
  assert.throws(() => validateScope({ ...bristolScope, maxProviderPages: 6 }), /DISCOVERY_SCOPE_GEO_INVALID|DISCOVERY_SCOPE/);
});

// Invented venues. A venue's site is the official address of that venue only.
const onVenueSite = (venueText: string | null, venueLocality: string | null = null) => normaliseFirstPartyEvents({ eventCandidates: [{ title: "An Invented Night", startAt: "2027-03-04T20:00:00Z", timePrecision: "DATE_TIME", timezone: null, performers: [], organiser: null, ticketUrl: null, venueText, venueLocality, venueCountryCode: null, sourceEventUrl: "https://harbour-rooms.example/events/one", sourceExternalId: null, sourceFingerprint: "f", observedAt: "2026-12-23T00:00:00Z", eventStatus: null }] } as any,
  { originatingProduct: "prestige_nexus", scopeKey: null, market: "GB", workItemId: "w", resultRef: "result-ref", sourceSubject: { subjectKey: "ext:source", entityType: "VENUE", label: "The Harbour Rooms", locality: "Exampleton", sourceUrl: "https://harbour-rooms.example/" } } as any, "Europe/London").events[0]!.venue!;

test("another venue named on a venue's site takes no official address from that site", () => {
  for (const other of ["Quayside Hall", "Harbour Theatre", "The Harbour Inn", "Old Harbour Rooms"]) assert.equal(onVenueSite(other).officialUrl, null, other);
  assert.equal(onVenueSite("Quayside Hall").label, "Quayside Hall");
});

test("a different spelling or a room of the same venue keeps the site's address", () => {
  for (const same of [null, "Harbour Rooms", "the harbour-rooms", "The HarbourRooms", "Harbour Rooms, 12 Quay Street", "Upstairs at The Harbour Rooms", "The Harbour Rooms - Main Room", "Main Room, Harbour Rooms", "The Harbour Rooms Bar", "Harbour Rooms (Cellar)"]) {
    assert.equal(onVenueSite(same).officialUrl, "https://harbour-rooms.example/", String(same));
  }
});

test("when it is unclear whether it is the same venue there is no address", () => {
  for (const unclear of ["Harbour", "Harbour Room Two", "12 Quay Street", "Rooms"]) assert.equal(onVenueSite(unclear).officialUrl, null, unclear);
  assert.equal(onVenueSite("Harbour Rooms", "Otherville").officialUrl, null, "same name in another town");
  assert.equal(onVenueSite("Harbour Rooms", "Exampleton").officialUrl, "https://harbour-rooms.example/");
});

test("events past the first batch follow the same address rule", () => {
  const night = (index: number, venueText: string) => ({ title: `Invented Night ${index}`, startAt: "2027-03-04T20:00:00Z", timePrecision: "DATE_TIME", timezone: null, performers: [], organiser: null, ticketUrl: null, venueText, venueLocality: null, venueCountryCode: null, sourceEventUrl: `https://harbour-rooms.example/events/${index}`, sourceExternalId: null, sourceFingerprint: `f${index}`, observedAt: "2026-12-23T00:00:00Z", eventStatus: null });
  const { events } = normaliseFirstPartyEvents({ eventCandidates: Array.from({ length: 150 }, (_, i) => night(i, i === 149 ? "Quayside Hall" : "The Harbour Rooms")) } as any,
    { originatingProduct: "prestige_nexus", scopeKey: null, market: "GB", workItemId: "w", resultRef: "result-ref", sourceSubject: { subjectKey: "ext:source", entityType: "VENUE", label: "The Harbour Rooms", locality: "Exampleton", sourceUrl: "https://harbour-rooms.example/" } } as any, "Europe/London");
  assert.equal(events.length, 150);
  assert.equal(events[148]!.venue!.officialUrl, "https://harbour-rooms.example/");
  assert.equal(events[149]!.venue!.officialUrl, null);
});

test("another venue named on a site gets no town from the site, only what the listing states", () => {
  assert.equal(onVenueSite("Quayside Hall").locality, null);
  assert.equal(onVenueSite("Quayside Hall", "Otherville").locality, "Otherville");
  assert.equal(onVenueSite("The Harbour Rooms").locality, "Exampleton");
  assert.equal(onVenueSite(null).locality, "Exampleton");
});

test("a town inside the name is another place; a street, postcode or the venue's own town is not", () => {
  for (const other of ["Harbour Rooms, Otherville", "The Harbour Rooms - Otherville", "Harbour Rooms, Otherville OT1 2AB", "Harbour Rooms, 12 Quay Street, Otherville"]) {
    assert.equal(onVenueSite(other).officialUrl, null, other);
  }
  for (const same of ["Harbour Rooms, Exampleton", "Harbour Rooms, 12 Quay Street, Exampleton EX1 2AB", "Harbour Rooms, EX1 2AB"]) {
    assert.equal(onVenueSite(same).officialUrl, "https://harbour-rooms.example/", same);
  }
});

test("a venue whose own name sounds like a room is itself on its own site", () => {
  for (const name of ["The Cellar", "The Loft", "The Garden Room", "The Stage"]) {
    assert.equal(isSameVenue(name, name), true, name);
    assert.equal(isSameVenue(`${name}, 3 Quay Street`, name), true, name);
    assert.equal(isSameVenue(`${name}, Otherville`, name), false, name);
  }
  assert.equal(isSameVenue("Crown Stage", "The Crown"), false);
  assert.equal(isSameVenue("Cellar Bar", "The Cellar"), false);
});

test("a listing that gives only a street address names no venue", () => {
  for (const address of ["23 Quay Street", "23 Penlline Road, Whitchurch, CF14 2AA Cardiff, United Kingdom", "12-14 High St, Exampleton", "7, Harbour Lane", "EX1 2AB"]) assert.equal(isStreetAddress(address), true, address);
  for (const name of ["100 Club", "The 100 Club", "O2 Academy", "Abbey Road Studios", "229 The Venue", "Quayside Hall, 2 Quay Street", "Harbour Rooms"]) assert.equal(isStreetAddress(name), false, name);
});
