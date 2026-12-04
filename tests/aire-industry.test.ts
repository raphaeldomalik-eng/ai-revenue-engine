import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { asMember, createPreviewDatabase, operatorId, viewerId } from "../scripts/lead-preview/database.ts";
import { deadArtistUrl, INDUSTRY_PAGES, industryFixtureExecutor, industrySeedObservations } from "../scripts/lead-preview/industry-fixtures.ts";
import { pipelineSeedObservations } from "../scripts/lead-preview/pipeline-fixtures.ts";
import { DiscoveryStore } from "../src/discovery/store.ts";
import { industryRead } from "../src/industry/api.ts";
import { partyKeys } from "../src/industry/contracts.ts";
import { extractIndustryMentions } from "../src/industry/extract.ts";
import { processIndustryExtraction } from "../src/industry/process.ts";
import { marketFromEvidence, replayRetainedResult, retainedRefFor, selectRetained, selectRetainedSources, type RetainedResultRow } from "../src/industry/replay.ts";
import { entityHandoff, relationshipHandoff } from "../src/industry/projections.ts";
import { IndustryStore } from "../src/industry/store.ts";
import { CATALOGUE_READ_REQUEST, handleCatalogueReadRequest } from "../src/industry/nexus-read.ts";
import { buildNexusEnvelope } from "../src/nexus/transport.ts";
import { InMemoryNexusResultStore } from "../src/nexus/executor.ts";
import { resultStoreTerminalUrlHistory } from "../src/nexus/source-discovery/terminal-url-history.ts";
import { intakeObservation } from "../src/pipeline/intake.ts";
import { PipelineStore, sqlRpc, type PipelineRpc } from "../src/pipeline/store.ts";
import { runPipelineWorker } from "../src/pipeline/worker.ts";

const rows = async (db: PGlite, sql: string, params: unknown[] = []) => (await db.query<any>(sql, params)).rows;

function memberRpc(db: PGlite, userId: string): PipelineRpc {
  return (fn, args, options) => asMember(db, userId, (tx) => sqlRpc((sql, params) => tx.query(sql, params) as any)(fn, args, options));
}

// The Slice 5 fixture journeys through the real worker: agency, festival, management company,
// supplier and artist roots plus the existing Harbour Rooms venue, crawled offline.
async function journey() {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, per_origin_active_leases = 2, max_active_leases = 10");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const industry = new IndustryStore(rpc);
  for (const seed of [...industrySeedObservations, pipelineSeedObservations[0]!]) await intakeObservation(seed, store);
  const resultStore = new InMemoryNexusResultStore();
  await resultStoreTerminalUrlHistory(resultStore).set({ url: deadArtistUrl, status: 404, observedAt: "2026-11-01T00:00:00.000Z", source: "DIRECT_HTTP_RESPONSE" });
  const reports = [];
  for (let round = 0; round < 6; round += 1) {
    const report = await runPipelineWorker({ store, discovery: new DiscoveryStore(rpc), industry, resultStore, executeSourceDiscovery: industryFixtureExecutor as any, workerId: "industry-test-worker", batchSize: 10, leaseSeconds: 60 });
    if (!report.claimed) break;
    reports.push(...report.items);
  }
  const entity = async (label: string) => (await rows(db, "select * from aire_industry_entity where label = $1", [label]))[0];
  const roles = async (label: string) => (await rows(db, "select r.role from aire_industry_role r join aire_industry_entity e on e.id = r.entity_id where e.label = $1 order by r.role", [label])).map((row) => row.role);
  const relationship = async (from: string, relation: string, to: string) => (await rows(db, `select x.* from aire_industry_relationship x
      join aire_industry_entity f on f.id = x.from_entity_id join aire_industry_entity t on t.id = x.to_entity_id
     where f.label = $1 and x.relation = $2 and t.label = $3`, [from, relation, to]))[0];
  return { db, rpc, store, industry, resultStore, reports, entity, roles, relationship };
}

test("extraction reads artist, agency, venue and festival pages deterministically and never keeps contact values", () => {
  const artist = extractIndustryMentions({
    documents: INDUSTRY_PAGES["cairnecho.example"]!, source: { subjectKey: "domain:cairnecho.example", entityType: "CREATIVE_ENTITY", label: "Cairn Echo", sourceUrl: "https://cairnecho.example/", locality: null },
    result: { eventCandidates: [], publicContacts: [] }, resultRef: "fixture:cairn", observedAt: "2026-12-04T10:00:00.000Z",
  });
  const said = artist.mentions.map((m) => `${m.from.ref ?? (m.from as any).name} ${m.relation} ${m.to.ref ?? (m.to as any).name} ${m.assertion} ${m.strength}`);
  assert.ok(said.includes("North Star Management MANAGES SOURCE CURRENT STRONG"));
  assert.ok(said.includes("Jane Hale MANAGES SOURCE CURRENT STRONG"));
  assert.ok(said.includes("Jane Hale EMPLOYED_BY North Star Management CURRENT MODERATE"));
  assert.ok(said.includes("Lantern Live Agency BOOKS SOURCE CURRENT STRONG"));
  assert.ok(said.includes("SOURCE SIGNED_TO Tidewater Records CURRENT STRONG"));
  assert.ok(said.includes("Driftwood Artists MANAGES SOURCE ENDED MODERATE"), "former management is history, not a current claim");
  assert.deepEqual(artist.source.genres.sort(), ["dream pop", "indie rock"]);
  // The site named on the statement becomes the agency's identity (domain key), so it dedupes.
  const lantern = artist.mentions.find((m) => (m.from as any).name === "Lantern Live Agency")!.from as any;
  assert.equal(lantern.officialUrl, "https://lanternlive.example/");
  assert.equal(partyKeys(lantern)[0], "domain:lanternlive.example");

  const millgate = extractIndustryMentions({
    documents: [], source: { subjectKey: "domain:millgatetones.example", entityType: "CREATIVE_ENTITY", label: "Millgate Tones", sourceUrl: "https://millgatetones.example/", locality: null },
    result: { eventCandidates: [], publicContacts: [{ type: "EMAIL", value: "bookings@routes-agency.example", sourceUrl: "https://millgatetones.example/contact", purpose: "BOOKINGS" } as any] },
    resultRef: "fixture:millgate", observedAt: "2026-12-04T10:00:00.000Z",
  });
  assert.equal(millgate.mentions.length, 1);
  assert.equal(millgate.mentions[0]!.strength, "WEAK");
  assert.doesNotMatch(JSON.stringify([artist, millgate]), /bookings@|[\w.]+@[\w-]+\.example/, "no e-mail address is retained");

  const agency = extractIndustryMentions({
    documents: INDUSTRY_PAGES["lanternlive.example"]!, source: { subjectKey: "domain:lanternlive.example", entityType: "ORGANISATION", label: "Lantern Live Agency", sourceUrl: "https://lanternlive.example/", locality: "Bristol" },
    result: { eventCandidates: [], publicContacts: [] }, resultRef: "fixture:lantern", observedAt: "2026-12-04T10:00:00.000Z",
  });
  assert.deepEqual(agency.source.roles, ["BOOKING_AGENCY"]);
  const roster = agency.mentions.filter((m) => m.relation === "BOOKS").map((m) => (m.to as any).name).sort();
  assert.deepEqual(roster, ["Cairn Echo", "Ferrylight", "Quiet Coast", "Saltmarsh Choir"], "navigation and social links are not roster entries");
  assert.equal(agency.mentions.filter((m) => m.relation === "EMPLOYED_BY").length, 2);
});

test("fixture journeys: one record per party across roles, corroboration, conflicts, history, weak evidence and budgets", async () => {
  const j = await journey();
  assert.equal(j.reports.filter((item) => item.industry && "failed" in item.industry).length, 0);

  // Several roles, one record: the promoter organises the festival; the sound supplier serves both.
  assert.deepEqual(await j.roles("Harbour Promotions"), ["EVENT_ORGANISER", "PROMOTER"]);
  assert.deepEqual(await j.roles("Brightwave Audio"), ["PRODUCTION_SUPPLIER", "SOUND_SUPPLIER"]);
  assert.equal((await rows(j.db, "select count(*)::int n from aire_industry_entity where label in ('Harbour Promotions','Brightwave Audio','Lantern Live Agency','Jane Hale')"))[0].n, 4);
  // The person named on the artist site and on the management team page is one person.
  assert.equal((await j.entity("Jane Hale")).subject_key, "person:jane-hale:north-star-management");
  assert.equal((await j.relationship("Jane Hale", "EMPLOYED_BY", "North Star Management")).verification_state, "CORROBORATED");
  // Industry profiles reuse pipeline identity keys rather than creating a parallel catalogue.
  const lanternKeys = (await rows(j.db, "select k.key from aire_industry_entity_key k join aire_industry_entity e on e.id = k.entity_id where e.label = 'Lantern Live Agency'")).map((r) => r.key);
  assert.ok(lanternKeys.includes("domain:lanternlive.example"));
  assert.equal((await rows(j.db, "select count(*)::int n from aire_pipeline_observation where subject_key = 'domain:lanternlive.example'"))[0].n >= 1, true);

  // Two independent first-party sources: corroborated (never confirmed by AIRE itself).
  assert.equal((await j.relationship("North Star Management", "MANAGES", "Cairn Echo")).verification_state, "CORROBORATED");
  assert.equal((await j.relationship("Lantern Live Agency", "BOOKS", "Cairn Echo")).verification_state, "CORROBORATED");
  assert.equal((await rows(j.db, "select count(*)::int n from aire_industry_relationship where verification_state in ('OPERATOR_CONFIRMED','NEXUS_CONFIRMED')"))[0].n, 0);
  // The artist's own site names two agents by territory: consistent, not a conflict.
  assert.equal((await j.relationship("Atlas Routes Agency", "BOOKS", "Cairn Echo")).review_state, "CANDIDATE");
  // The artist's site and the management roster disagree about Ferrylight: both surfaced, none picked.
  const northStar = await j.relationship("North Star Management", "MANAGES", "Ferrylight");
  const driftwood = await j.relationship("Driftwood Artists", "MANAGES", "Ferrylight");
  assert.equal(northStar.review_state, "CONFLICT");
  assert.equal(driftwood.review_state, "CONFLICT");
  assert.equal(northStar.conflicts[0].code, "COMPETING_CLAIM");
  // History: a former manager is kept as an ended relationship, not a current one.
  const former = await j.relationship("Driftwood Artists", "MANAGES", "Cairn Echo");
  assert.equal(former.verification_state, "ENDED");
  assert.equal(former.is_current, false);
  assert.ok(former.valid_to);
  // Weak evidence (a mailbox domain) stays weak, scores low and starts no crawl.
  const weak = await j.relationship("Routes Agency", "BOOKS", "Millgate Tones");
  assert.equal(weak.strength, "WEAK");
  assert.ok(Number(weak.confidence) <= 0.4);
  assert.equal((await rows(j.db, "select count(*)::int n from aire_pipeline_work_item where subject_key = 'domain:routes-agency.example' and purpose = 'SOURCE_DISCOVERY'"))[0].n, 0);
  // Budgets: the festival line-up exceeds the per-root follow-up allowance; the dead site is never queued.
  const metrics = (await j.industry.overview()).metrics;
  assert.ok(metrics.rootLimitsReached >= 1);
  assert.ok(metrics.followUps <= 12 * 5);
  assert.equal((await rows(j.db, "select count(*)::int n from aire_pipeline_work_item where subject_key = 'domain:quietcoast.example'"))[0].n, 0);
  assert.ok(j.reports.some((item) => item.industry && "followUps" in item.industry && item.industry.followUps.deadSources === 1));
  // Nothing outbound or paid: every executed item is a zero-cost first-party crawl.
  assert.equal((await rows(j.db, "select coalesce(sum((usage->>'costMicroUsd')::int),0)::int c from aire_pipeline_work_item"))[0].c, 0);
  assert.equal((await rows(j.db, "select count(*)::int n from aire_pipeline_work_item where 'APOLLO' = any(provider_allowances) or 'OPENAI' = any(provider_allowances)"))[0].n, 0);

  // Duplicate prevention on repeat: replaying a retained extraction adds evidence reuse only.
  const before = (await rows(j.db, "select (select count(*) from aire_industry_entity)::int e, (select count(*) from aire_industry_relationship)::int r, (select count(*) from aire_industry_relationship_evidence)::int v"))[0];
  const retained = (await rows(j.db, "select result_ref, extraction from aire_industry_retained_extraction where extraction->'source'->'roles' ? 'BOOKING_AGENCY'"))[0];
  const replay = await processIndustryExtraction({ store: j.store, industry: j.industry, extraction: retained.extraction, context: {
    originatingProduct: "ai_revenue_engine", market: "GB", workItemId: null, rootKey: "replay-root", expansion: null,
    source: { subjectKey: "domain:lanternlive.example", entityType: "ORGANISATION", label: "Lantern Live Agency", sourceUrl: "https://lanternlive.example/", locality: "Bristol" },
  } });
  assert.equal(replay.relationships.created, 0);
  assert.equal(replay.relationships.evidenceReused, replay.mentions);
  assert.deepEqual((await rows(j.db, "select (select count(*) from aire_industry_entity)::int e, (select count(*) from aire_industry_relationship)::int r, (select count(*) from aire_industry_relationship_evidence)::int v"))[0], before);
});

test("circular discovery: a root reaches each subject once, so agency -> artist -> agency stops", async () => {
  const j = await journey();
  const root = (await rows(j.db, "select id, expansion_budget_id from aire_pipeline_work_item where subject_key = 'domain:lanternlive.example' and expansion_budget_id is not null limit 1"))[0];
  // A fresh root key: the journey has already walked the budget's own root.
  const rootKey = `cycle-test:${root.expansion_budget_id}`;
  const expansion = { expansionBudgetId: root.expansion_budget_id, parentWorkId: root.id, depth: 1, expansionMaxDepth: 2 };
  const agency = { subjectKey: "domain:lanternlive.example", entityType: "ORGANISATION", label: "Lantern Live Agency", sourceUrl: "https://lanternlive.example/", locality: "Bristol" };
  const artist = { subjectKey: "domain:cairnecho.example", entityType: "CREATIVE_ENTITY", label: "Cairn Echo", sourceUrl: "https://cairnecho.example/", locality: null };
  const extract = (source: typeof agency | typeof artist, host: string) => extractIndustryMentions({ documents: INDUSTRY_PAGES[host]!, source, result: { eventCandidates: [], publicContacts: [] }, resultRef: `cycle:${host}`, observedAt: "2026-12-04T11:00:00.000Z" });
  const context = { originatingProduct: "ai_revenue_engine", market: "GB", workItemId: null, rootKey };
  const first = await processIndustryExtraction({ store: j.store, industry: j.industry, extraction: extract(agency, "lanternlive.example"), context: { ...context, source: agency, expansion } });
  assert.ok(first.followUps.cycles === 0);
  // Depth 2 under the same root: the artist page names the agency (the root) and its own manager.
  const second = await processIndustryExtraction({ store: j.store, industry: j.industry, extraction: extract(artist, "cairnecho.example"), context: { ...context, source: artist, expansion: { ...expansion, depth: 2 } } });
  assert.ok(second.followUps.cycles >= 1, "the root agency is not followed again");
  const third = await processIndustryExtraction({ store: j.store, industry: j.industry, extraction: extract(artist, "cairnecho.example"), context: { ...context, source: artist, expansion: { ...expansion, depth: 2 } } });
  assert.equal(third.followUps.spawned, 0, "a repeat from the same root starts nothing");
  assert.ok((await rows(j.db, "select count(*)::int n from aire_pipeline_work_event where event = 'INDUSTRY_VISIT_CYCLE'"))[0].n >= 1);
});

test("access: members read, only operators review or refer, writes are service-only, anon and outsiders are denied", async () => {
  const j = await journey();
  const viewer = new IndustryStore(memberRpc(j.db, viewerId));
  const operator = new IndustryStore(memberRpc(j.db, operatorId));
  const outsider = new IndustryStore(memberRpc(j.db, "12300000-0000-4000-8000-0000000000ff"));
  const relationshipId = (await j.relationship("North Star Management", "MANAGES", "Cairn Echo")).id;
  const promoter = (await j.entity("Harbour Promotions")).id;

  assert.ok((await viewer.directory({})).total > 20);
  assert.equal((await viewer.dossier(promoter)).entity.label, "Harbour Promotions");
  await assert.rejects(viewer.reviewRelationship(relationshipId, "CONFIRM", "Viewer tries to confirm"), /AIRE_PIPELINE_WRITER_REQUIRED/);
  await assert.rejects(viewer.referForQualification(promoter, "Viewer tries to refer"), /AIRE_PIPELINE_WRITER_REQUIRED/);
  await assert.rejects(outsider.overview(), /AIRE_PIPELINE_MEMBER_REQUIRED/);
  await assert.rejects(outsider.directory({}), /AIRE_PIPELINE_MEMBER_REQUIRED/);
  await assert.rejects(operator.recordEntity({ keys: ["name:organisation:x:any"], kind: "ORGANISATION", label: "X", evidenceRef: "operator" }), /permission denied/);
  await assert.rejects(operator.visit("root", "subject", 1, 5), /permission denied/);
  // No direct table access for signed-in members; RLS stays fail-closed.
  await assert.rejects(asMember(j.db, operatorId, (tx) => tx.query("select * from aire_industry_entity")), /permission denied/);
  await assert.rejects(j.db.transaction(async (tx) => { await tx.exec("set local role anon"); await tx.query("select aire_industry_overview()"); }), /permission denied/);
});

test("operator review never confirms on weak evidence, and records ended and rejected history", async () => {
  const j = await journey();
  const operator = new IndustryStore(memberRpc(j.db, operatorId));
  const weak = (await j.relationship("Routes Agency", "BOOKS", "Millgate Tones")).id;
  await assert.rejects(operator.reviewRelationship(weak, "CONFIRM", "Looks plausible from the mailbox"), /AIRE_INDUSTRY_WEAK_EVIDENCE/);
  await assert.rejects(operator.reviewRelationship(weak, "CONFIRM", "no"), /AIRE_PIPELINE_REASON_REQUIRED/);

  const conflicted = (await j.relationship("North Star Management", "MANAGES", "Ferrylight")).id;
  const confirmed = await operator.reviewRelationship(conflicted, "CONFIRM", "Called the management office; roster is current");
  assert.equal(confirmed.verificationState, "OPERATOR_CONFIRMED");
  assert.equal(confirmed.reviewState, "CANDIDATE");
  const other = (await j.relationship("Driftwood Artists", "MANAGES", "Ferrylight")).id;
  assert.equal((await operator.reviewRelationship(other, "REJECT", "Superseded by the confirmed manager")).verificationState, "REJECTED");

  const jane = (await j.relationship("Jane Hale", "MANAGES", "Cairn Echo")).id;
  const ended = await operator.reviewRelationship(jane, "MARK_ENDED", "Artist announced a management change");
  assert.equal(ended.verificationState, "ENDED");
  assert.equal(ended.isCurrent, false);
  const history = await rows(j.db, "select to_state, actor from aire_industry_relationship_history where relationship_id = $1 order by id", [jane]);
  assert.deepEqual(history.map((h) => h.to_state), ["UNVERIFIED", "ENDED"]);
  assert.match(history[1].actor, /^member:/);
  const dossier = await new IndustryStore(memberRpc(j.db, viewerId)).dossier((await j.entity("Cairn Echo")).id);
  const shown = dossier.relationships.find((r: any) => r.id === jane);
  assert.equal(shown.history.at(-1).actor, "operator", "member IDs are not exposed in dossiers");
});

test("prospect qualification: only eligible organisers are referred, once, into the existing queue; nothing is sent", async () => {
  const j = await journey();
  const operator = new IndustryStore(memberRpc(j.db, operatorId));
  const id = async (label: string) => (await j.entity(label)).id;
  await assert.rejects(operator.referForQualification(await id("Harbour Rooms"), "Venue should be welcomed"), /AIRE_INDUSTRY_NOT_QUALIFICATION_STRATEGY/);
  await assert.rejects(operator.referForQualification(await id("Brightwave Audio"), "Supplier catalogue candidate"), /AIRE_INDUSTRY_NOT_QUALIFICATION_STRATEGY/);
  await assert.rejects(operator.referForQualification(await id("Cairn Echo"), "Artists are intelligence only"), /AIRE_INDUSTRY_NOT_QUALIFICATION_STRATEGY/);
  await assert.rejects(operator.referForQualification(await id("Sam Okafor"), "Talent buyer at the venue"), /AIRE_INDUSTRY_PERSON_NOT_REFERRABLE/);

  const candidatesBefore = (await rows(j.db, "select count(*)::int n from ai_prospect_candidates"))[0].n;
  const referred = await operator.referForQualification(await id("Harbour Promotions"), "Promoter and festival organiser in the Bristol scope");
  assert.equal(referred.outcome, "REFERRED");
  const candidate = (await rows(j.db, "select * from ai_prospect_candidates where id = $1", [referred.candidateId]))[0];
  assert.equal(candidate.status, "REVIEW_REQUIRED");
  assert.equal(candidate.relationship, "UNKNOWN", "qualification decides; the referral is not an opportunity");
  assert.equal(candidate.canonical_key, "aire-industry:domain:harbourpromotions.example");
  assert.equal((await rows(j.db, "select count(*)::int n from ai_prospect_candidates"))[0].n, candidatesBefore + 1);
  assert.equal((await operator.referForQualification(await id("Harbour Promotions"), "Second referral attempt")).outcome, "ALREADY_REFERRED");
  const run = (await rows(j.db, "select summary from ai_prospect_discovery_runs where id = $1", [candidate.discovery_run_id]))[0];
  assert.equal(run.summary.outreach, false);
  // Strategies stay separate: venue welcome, supplier catalogue and intelligence-only are not prospects.
  const directory = await new IndustryStore(memberRpc(j.db, viewerId)).directory({ limit: 100 });
  const strategy = (label: string) => directory.items.find((item: any) => item.label === label).strategies;
  assert.deepEqual(strategy("Harbour Rooms"), ["VENUE_WELCOME"]);
  assert.deepEqual(strategy("Brightwave Audio"), ["INDUSTRY_SUPPLIER_CATALOGUE"]);
  assert.deepEqual(strategy("Cairn Echo"), ["INTELLIGENCE_ONLY"]);
  assert.deepEqual(strategy("Quayside Leisure Ltd"), ["VENUE_WELCOME"]);
  assert.deepEqual(strategy("Sam Okafor"), ["INTELLIGENCE_ONLY"], "a talent buyer is a person: never a commercial strategy");
});

test("governed read projections: filters, privacy and honest Intelligence handoff readiness", async () => {
  const j = await journey();
  const viewer = new IndustryStore(memberRpc(j.db, viewerId));
  const labels = async (filters: Record<string, unknown>) => (await viewer.directory(filters)).items.map((item: any) => item.label).sort();
  assert.deepEqual(await labels({ role: "BOOKING_AGENCY" }), ["Atlas Routes Agency", "Lantern Live Agency", "Routes Agency"]);
  assert.deepEqual(await labels({ genre: "dream pop" }), ["Cairn Echo"]);
  assert.deepEqual(await labels({ relation: "SUPPLIES", role: "SOUND_SUPPLIER" }), ["Brightwave Audio"]);
  assert.deepEqual(await labels({ q: "harbour", kind: "ORGANISATION" }), ["Harbour Promotions"]);
  assert.ok((await labels({ locality: "Bristol" })).includes("Lantern Live Agency"));

  const params = new URLSearchParams({ view: "dossier", id: (await j.entity("Jane Hale")).id });
  const { dossier } = await industryRead(viewer, "dossier", params) as any;
  assert.equal(dossier.entity.contactPolicy, "PERSON_NAME_AND_ROLE_ONLY");
  assert.equal(dossier.entity.officialUrl, undefined);
  assert.equal(dossier.handoff.state, "HELD_PERSON_CONTRACT_GAP");
  assert.doesNotMatch(JSON.stringify(dossier), /@[\w-]+\.example/);

  const venue = await industryRead(viewer, "dossier", new URLSearchParams({ id: (await j.entity("Harbour Rooms")).id })) as any;
  assert.ok(venue.dossier.venueEvents.length >= 1, "Slice 4 events at the venue appear on its profile");
  assert.ok(venue.dossier.relationships.some((r: any) => r.relation === "PERFORMS_AT" && r.handoff.state === "CARRIED_AS_EVENT_EVIDENCE"));

  const { overview } = await industryRead(viewer, "overview", new URLSearchParams()) as any;
  assert.equal(overview.intelligence.receivingAcceptance, "NOT_STARTED");
  assert.equal(overview.intelligence.sent, false);
  assert.equal(overview.intelligence.publicationAuthorised, false);
  assert.ok(overview.intelligence.entityCounts.READY_AS_RESEARCH_FACTS > 0);
  assert.ok(overview.intelligence.entityCounts.HELD_PERSON_CONTRACT_GAP >= 3);
  assert.ok(overview.intelligence.relationshipCounts.HELD_RELATIONSHIP_CONTRACT_GAP >= 1);
  assert.ok(overview.cities.some((city: any) => city.locality === "Bristol" && city.suppliers >= 1));
  assert.equal(entityHandoff({ kind: "ORGANISATION", canonicalEntityId: "x" }).state, "NEXUS_CANONICAL");
  assert.equal(relationshipHandoff({ relation: "MANAGES", verificationState: "UNVERIFIED" }).state, "HELD_UNVERIFIED");
});

test("Slice 5 code adds no unapproved cross-product contract or sibling import", async () => {
  const boundary = JSON.parse(await readFile("architecture/cross-product-boundary.json", "utf8"));
  const allowed = new Set<string>(boundary.allowedContracts);
  const files = [...(await readdir("src/industry")).map((f) => `src/industry/${f}`), "app/api/industry/route.ts", "app/operator/catalogue/industry/industry-view.tsx"];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const id of text.match(/(?:nexus|event-suite|intelligence)\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.v\d+/gi) ?? []) assert.ok(allowed.has(id), `${file}: ${id}`);
    for (const rule of boundary.forbiddenAddedPatterns) assert.doesNotMatch(text, new RegExp(rule.pattern, "i"), file);
  }
});

test("cache-only replay of retained listings: real names only, one record per party, repeat replay reuses evidence", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const industry = new IndustryStore(rpc);
  const fetchBefore = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => { fetches += 1; throw new Error("NETWORK_BLOCKED"); }) as typeof fetch;
  const event = (title: string, performers: string[], organiser: string | null) => ({ title, performers, organiser, venueText: "The Harbour Room", sourceEventUrl: `https://harbourroom.example/events/${title.toLowerCase().replace(/\W+/g, "-")}`, startAt: "2026-12-12T20:00:00.000Z" });
  const row = (key: string, createdAt: string, events: unknown[], url = "https://harbourroom.example/"): RetainedResultRow => ({ key, createdAt, source: { verifiedUrl: url, observedAt: createdAt }, subject: { entityType: "VENUE" }, crawlStatus: "COMPLETED", events, contacts: [], facts: [{ fieldName: "address", value: "1 Harbour Lane, Bristol, BS1 4XX, United Kingdom" }] });
  const rowsIn = [
    row("old", "2026-11-01T00:00:00.000Z", [event("Old listing", ["Gone Act"], null)]),
    row("latest", "2026-11-20T00:00:00.000Z", [
      event("Cairn Echo with Tidewater", ["Cairn Echo", "Tidewater", "Organization"], "Harbour Promotions"),
      event("FREE Tickets night", ["FREE Tickets", "Taylor Swift Open Mic + Swiftie Meet Up"], "The Harbour Room"),
      event("Cairn Echo returns", ["Cairn Echo"], "Harbour Promotions"),
    ]),
    row("empty", "2026-11-20T00:00:00.000Z", [], "https://quietbar.example/"),
    { ...row("failed", "2026-11-21T00:00:00.000Z", [event("x", ["Someone"], null)], "https://brokenvenue.example/"), crawlStatus: "FAILED" },
  ];
  try {
    const selected = selectRetained(rowsIn, null);
    assert.deepEqual(selected.map((s) => [s.host, s.row.key]), [["harbourroom.example", "latest"]], "latest per host, with listings, completed only");
    assert.equal(selectRetained(rowsIn, "bristol").length, 0, "a market term narrows the selection");
    const first = await replayRetainedResult({ store, industry, host: selected[0]!.host, row: selected[0]!.row, originatingProduct: "ai_revenue_engine" });
    assert.equal(first.label, "The Harbour Room");
    assert.equal(first.market, "GB");
    assert.deepEqual((await rows(db, "select distinct market from aire_industry_entity")).map((r) => r.market), ["GB"]);
    const labels = (await rows(db, "select label from aire_industry_entity order by label")).map((r) => r.label);
    assert.deepEqual(labels, ["Cairn Echo", "Harbour Promotions", "The Harbour Room", "Tidewater"], "schema type names, ticket wording, titles and the venue as its own organiser are not parties");
    const relationships = await rows(db, `select f.label f, x.relation, t.label t from aire_industry_relationship x join aire_industry_entity f on f.id = x.from_entity_id join aire_industry_entity t on t.id = x.to_entity_id order by 1, 2`);
    assert.deepEqual(relationships.map((r) => `${r.f} ${r.relation} ${r.t}`), ["Cairn Echo PERFORMS_AT The Harbour Room", "Harbour Promotions PROMOTES_AT The Harbour Room", "Tidewater PERFORMS_AT The Harbour Room"]);
    const counts = async () => (await rows(db, `select (select count(*)::int from aire_industry_entity) e, (select count(*)::int from aire_industry_relationship) r,
      (select count(*)::int from aire_industry_relationship_evidence) ev, (select count(*)::int from aire_pipeline_work_item where state not in ('HELD','STOPPED')) runnable`))[0];
    const before = await counts();
    const again = await replayRetainedResult({ store, industry, host: selected[0]!.host, row: selected[0]!.row, originatingProduct: "ai_revenue_engine" });
    assert.deepEqual(await counts(), before, "a repeat replay adds no record, relationship or evidence");
    assert.equal(again.industry!.relationships.created, 0);
    assert.equal(before.runnable, 0, "replay spawns no crawl: parties without a site wait on the held lookup");
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});
test("continuous acquisition: every reached source is recorded once as its own party, unresolved markets are reviewed once", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const industry = new IndustryStore(rpc);
  const fetchBefore = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => { fetches += 1; throw new Error("NETWORK_BLOCKED"); }) as typeof fetch;
  const row = (key: string, url: string, facts: unknown[], crawlStatus = "COMPLETED", entityType = "VENUE"): RetainedResultRow =>
    ({ key, createdAt: "2026-11-20T00:00:00.000Z", source: { verifiedUrl: url, observedAt: "2026-11-20T00:00:00.000Z" }, subject: { entityType }, crawlStatus, events: [], contacts: [], facts });
  const rowsIn = [
    row("quiet", "https://quietbar.example/", [{ fieldName: "explicitVenueName", value: "The Quiet Bar" }, { fieldName: "address", value: "4 Mill Road, Leeds, LS2 7EQ, United Kingdom" }]),
    row("abroad", "https://elsewhere.example/", [{ fieldName: "siteName", value: "Elsewhere Hall" }]),
    row("org", "https://someorg.example/", [{ fieldName: "siteName", value: "Some Org" }, { fieldName: "address", value: "1 Quay, Bristol, BS1 4DJ, United Kingdom" }], "COMPLETED", "ORGANISATION"),
    row("broken", "https://broken.example/", [], "FAILED"),
  ];
  try {
    const sources = selectRetainedSources(rowsIn);
    assert.deepEqual(sources.map((s) => s.host), ["elsewhere.example", "quietbar.example", "someorg.example"], "every reached source, with or without listings; failed crawls excluded");
    const results = [];
    for (const { host, row: r } of sources) results.push(await replayRetainedResult({ store, industry, host, row: r, originatingProduct: "ai_revenue_engine" }));
    assert.deepEqual(results.map((r) => r.skipped ?? "RECORDED"), ["MARKET_UNRESOLVED", "RECORDED", "NO_INDUSTRY_STATEMENTS"]);
    const venue = await rows(db, "select e.label, e.kind, e.market, e.official_url, r.role, r.strength from aire_industry_entity e join aire_industry_role r on r.entity_id = e.id");
    assert.deepEqual(venue.map((v) => `${v.label}|${v.kind}|${v.market}|${v.role}|${v.strength}`), ["The Quiet Bar|VENUE|GB|VENUE|STRONG"], "named from its own site, role from its own verified site");
    for (const { row: r } of sources) assert.ok(await industry.retained(retainedRefFor(r.key)), `${r.key} is retained under the current version so it is not revisited`);
    const before = (await rows(db, "select count(*)::int n from aire_industry_entity"))[0].n;
    await replayRetainedResult({ store, industry, host: "quietbar.example", row: rowsIn[0]!, originatingProduct: "ai_revenue_engine" });
    assert.equal((await rows(db, "select count(*)::int n from aire_industry_entity"))[0].n, before, "a repeat adds nothing");
    assert.equal((await rows(db, "select count(*)::int n from aire_pipeline_work_item where state not in ('HELD','STOPPED')"))[0].n, 0, "no crawl is spawned");
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});
test("least privilege: service_role cannot delete or truncate pipeline or catalogue tables, and keeps its writes", async () => {
  const db = await createPreviewDatabase();
  const tables = (await rows(db, "select tablename from pg_tables where schemaname = 'public' and (tablename like 'aire_industry_%' or tablename like 'aire_pipeline_%') order by 1")).map((r) => r.tablename);
  assert.equal(tables.length, 14);
  for (const table of tables) {
    const p = (await rows(db, `select has_table_privilege('service_role', $1, 'DELETE') d, has_table_privilege('service_role', $1, 'TRUNCATE') t, has_table_privilege('service_role', $1, 'SELECT') s`, [`public.${table}`]))[0];
    assert.deepEqual([p.d, p.t, p.s], [false, false, true], table);
  }
});
test("replay attributes a market only where the stored evidence supports it", () => {
  const base = { events: [], contacts: [], facts: [] };
  assert.equal(marketFromEvidence("venue.co.uk", base).market, "GB", "UK domain");
  assert.equal(marketFromEvidence("venue.com", { ...base, facts: [{ fieldName: "address", value: "25 Wharf Street, Leeds LS2 7EQ" }] }).market, "GB", "UK postcode");
  assert.equal(marketFromEvidence("venue.com", { ...base, events: [{ timezone: "Europe/London" }] }).market, "GB", "stated timezone");
  assert.equal(marketFromEvidence("venue.co.za", { ...base, contacts: [{ type: "PHONE", value: "+27 21 000 0000" }] }).market, "ZA", "South African venue");
  assert.equal(marketFromEvidence("party.com", { ...base, facts: [{ fieldName: "address", value: "3 Link Road, Bothasig, Cape Town, Western Cape, 7441, ZA" }] }).market, "ZA");
  const conflicting = marketFromEvidence("eventu.al", { ...base, facts: [{ fieldName: "address", value: "40 Stuart Rd, London, SE15 3BE, GB" }, { fieldName: "address", value: "Hämeentie 13 B, Helsinki, 00530, FI" }] });
  assert.equal(conflicting.market, null, "two countries: no market is assumed");
  assert.deepEqual(conflicting.signals, ["GB:address", "OTHER:address:FI"]);
  assert.equal(marketFromEvidence("club.com", { ...base, contacts: [{ type: "PHONE", value: "024 7600 0000" }] }).market, null, "a local-format number is not evidence");
  assert.equal(marketFromEvidence("venue.co.uk", { ...base, contacts: [{ type: "PHONE", value: "+27 21 000 0000" }] }).market, null, "domain and phone disagree");
});
test("promoter listings: promoter, act and venue stay separate, appearances stay advertised, reprocessing keeps decisions", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const industry = new IndustryStore(rpc);
  const operator = new IndustryStore(memberRpc(db, operatorId));
  const fetchBefore = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => { fetches += 1; throw new Error("NETWORK_BLOCKED"); }) as typeof fetch;
  const listing = (title: string, performers: string[], venueText: string, eventStatus: string | null = null) => ({ title, performers, organiser: null, venueText, eventStatus, startAt: "2027-02-11T19:30:00.000Z", sourceEventUrl: `https://northlightpresents.example/shows/${title.toLowerCase().replace(/\W+/g, "-")}` });
  const row: RetainedResultRow = {
    key: "promoter-listings", createdAt: "2026-11-20T00:00:00.000Z",
    source: { verifiedUrl: "https://northlightpresents.example/", observedAt: "2026-11-20T00:00:00.000Z" }, subject: { entityType: "ORGANISATION" }, crawlStatus: "COMPLETED",
    facts: [{ fieldName: "siteName", value: "Northlight Presents" }, { fieldName: "address", value: "1 Mill Lane, London, E1 6AA, United Kingdom" }], contacts: [],
    events: [
      listing("Cairn Echo", ["Cairn Echo"], "The Garage, London"),
      listing("Tidewater", ["Tidewater"], "The Garage, Glasgow"),
      listing("Cairn Echo (Late Show)", ["Cairn Echo"], "Blue Lantern, London (Late Show)"),
      listing("Gone Act", ["Gone Act"], "The Garage, London", "https://schema.org/EventCancelled"),
      listing("Organization", ["Organization"], "Northlight Presents, London"),
    ],
  };
  const replay = () => replayRetainedResult({ store, industry, host: "northlightpresents.example", row, originatingProduct: "ai_revenue_engine" });
  try {
    // A result cached by an earlier extractor (here: nothing found) is re-extracted under the current version.
    await industry.retainExtraction("nexus_executor_results:promoter-listings", { source: { roles: [], genres: [], evidenceRef: null }, mentions: [], truncated: 0 });
    const first = await replay();
    assert.equal(first.label, "Northlight Presents", "a promoter is labelled from its own site, never from a venue");
    assert.equal(first.market, "GB");
    const entities = await rows(db, "select label, kind, locality from aire_industry_entity order by label, locality");
    assert.deepEqual(entities.map((e) => `${e.label}|${e.kind}|${e.locality ?? ""}`), [
      "Blue Lantern|VENUE|London", "Cairn Echo|CREATIVE_ENTITY|", "Northlight Presents|ORGANISATION|", "The Garage|VENUE|Glasgow", "The Garage|VENUE|London", "Tidewater|CREATIVE_ENTITY|",
    ], "same-named venues in two cities are two records; cancelled acts, type names and the promoter's own name are not parties");
    assert.deepEqual((await rows(db, "select r.role from aire_industry_role r join aire_industry_entity e on e.id = r.entity_id where e.label = 'Northlight Presents'")).map((r) => r.role), ["PROMOTER"]);
    const rels = await rows(db, `select f.label f, x.relation, t.label t, t.locality, x.id, (select e.excerpt from aire_industry_relationship_evidence e where e.relationship_id = x.id limit 1) excerpt
      from aire_industry_relationship x join aire_industry_entity f on f.id = x.from_entity_id join aire_industry_entity t on t.id = x.to_entity_id order by 1, 2, 3, 4`);
    assert.deepEqual(rels.map((r) => `${r.f} ${r.relation} ${r.t} ${r.locality}`), [
      "Cairn Echo PERFORMS_AT Blue Lantern London", "Cairn Echo PERFORMS_AT The Garage London",
      "Northlight Presents PROMOTES_AT Blue Lantern London", "Northlight Presents PROMOTES_AT The Garage Glasgow", "Northlight Presents PROMOTES_AT The Garage London",
      "Tidewater PERFORMS_AT The Garage Glasgow",
    ]);
    assert.ok(rels.every((r) => /^Advertised/.test(r.excerpt)), "listing evidence says advertised, not performed");
    const observed = await rows(db, "select distinct observed_at::date::text d from aire_industry_relationship_evidence");
    assert.deepEqual(observed.map((r) => r.d), ["2026-11-20"], "evidence keeps the crawl observation date, not the show date");

    const rejected = rels.find((r) => r.f === "Tidewater")!;
    await operator.reviewRelationship(rejected.id, "REJECT", "Wrong act for this listing in review");
    const counts = async () => (await rows(db, `select (select count(*)::int from aire_industry_entity) e, (select count(*)::int from aire_industry_relationship) r,
      (select count(*)::int from aire_industry_relationship_evidence) ev, (select count(*)::int from aire_pipeline_work_item where state not in ('HELD','STOPPED')) runnable`))[0];
    const before = await counts();
    const again = await replay();
    assert.deepEqual(await counts(), before, "reprocessing the cached extraction adds no record, relationship or evidence");
    assert.equal(again.industry!.relationships.created, 0);
    const state = (await rows(db, "select verification_state, confirmation from aire_industry_relationship where id = $1", [rejected.id]))[0];
    assert.deepEqual([state.verification_state, state.confirmation], ["REJECTED", "OPERATOR_REJECTED"], "an operator rejection survives reprocessing");
    assert.equal(before.runnable, 0, "no crawl is spawned");
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("signed Nexus catalogue read: shared research only, rejected and people excluded, advertised kept apart, repeatable pages", async () => {
  const j = await journey();
  const secret = "test-nexus-catalogue-secret";
  const now = Date.parse("2026-12-07T10:00:00.000Z");
  const operator = new IndustryStore(memberRpc(j.db, operatorId));
  const rejectedId = (await j.relationship("Driftwood Artists", "MANAGES", "Ferrylight")).id;
  await operator.reviewRelationship(rejectedId, "REJECT", "Superseded by the confirmed manager");
  // Seed a promoter listing so an advertised appearance is present alongside first-party roster claims.
  await replayRetainedResult({
    store: j.store, industry: j.industry, host: "harbourpromotions.example", originatingProduct: "ai_revenue_engine",
    row: {
      key: "nexus-read-promoter", createdAt: "2026-12-05T09:00:00.000Z",
      source: { verifiedUrl: "https://harbourpromotions.example/", observedAt: "2026-12-05T09:00:00.000Z" }, subject: { entityType: "ORGANISATION" }, crawlStatus: "COMPLETED",
      facts: [{ fieldName: "siteName", value: "Harbour Promotions" }, { fieldName: "address", value: "2 Quay Street, Bristol, BS1 4DJ, United Kingdom" }], contacts: [],
      events: [{ title: "Quiet Coast", performers: ["Quiet Coast"], organiser: null, venueText: "The Lantern Rooms, Bristol", eventStatus: null, startAt: "2027-01-15T20:00:00.000Z", sourceEventUrl: "https://harbourpromotions.example/shows/quiet-coast" }],
    } as RetainedResultRow,
  });

  const signed = (payload: Record<string, unknown>, options: { key?: string; at?: number } = {}) => {
    const { body, timestamp, signature } = buildNexusEnvelope(payload, options.key ?? secret, String(Math.floor((options.at ?? now) / 1000)));
    return new Request("https://aire.test/api/integrations/nexus/industry-catalogue", { method: "POST", body, headers: { "content-type": "application/json", "x-nexus-timestamp": timestamp, "x-nexus-signature": signature } });
  };
  const ask = (section: string, after: string | null = null, limit = 7) =>
    ({ contractVersion: CATALOGUE_READ_REQUEST, requestId: "nexus-pull-1", originatingProduct: "prestige_nexus", dataScope: "SHARED_RESEARCH", section, after, limit });
  const options = { enabled: true, secret, rpc: j.rpc, now: () => now };
  const call = async (request: Request, opts: Partial<typeof options> = {}) => {
    const response = await handleCatalogueReadRequest(request, { ...options, ...opts });
    return { status: response.status, body: await response.json() as any };
  };

  // Fail closed: off by default, unsigned, wrong key, stale, wrong scope or product, bad cursor.
  assert.equal((await call(signed(ask("ENTITIES")), { enabled: false })).status, 404);
  assert.equal((await call(new Request("https://aire.test/x", { method: "POST", body: JSON.stringify({ payload: ask("ENTITIES") }) }))).body.code, "NEXUS_SIGNATURE_REQUIRED");
  assert.equal((await call(signed(ask("ENTITIES"), { key: "wrong" }))).body.code, "NEXUS_SIGNATURE_INVALID");
  assert.equal((await call(signed(ask("ENTITIES"), { at: now - 10 * 60_000 }))).body.code, "NEXUS_TIMESTAMP_EXPIRED");
  assert.equal((await call(signed({ ...ask("ENTITIES"), dataScope: "TENANT:acme" }))).status, 403);
  assert.equal((await call(signed({ ...ask("ENTITIES"), originatingProduct: "event_suite_resources" }))).status, 403);
  assert.equal((await call(signed({ ...ask("ENTITIES"), contractVersion: "nexus.research-request.v1" }))).status, 422);
  assert.equal((await call(signed(ask("ENTITIES", "'; drop table x; --")))).body.code, "AIRE_CATALOGUE_CURSOR_INVALID");
  // Members and anonymous callers cannot reach the database function directly.
  await assert.rejects(memberRpc(j.db, operatorId)("aire_industry_nexus_catalogue", { p: { section: "ENTITIES" } }), /permission denied/);

  const pull = async (section: string) => {
    const items: any[] = []; const snapshots = new Set<string>(); let after: string | null = null; let total = 0; let pages = 0;
    do {
      const { status, body } = await call(signed(ask(section, after)));
      assert.equal(status, 200);
      assert.ok(body.items.length <= 7, "bounded page");
      items.push(...body.items); snapshots.add(body.snapshot); total = body.total; after = body.nextAfter; pages += 1;
    } while (after && pages < 50);
    assert.equal(snapshots.size, 1, "one snapshot across all pages");
    assert.equal(items.length, total);
    assert.equal(new Set(items.map((i) => i.id)).size, items.length, "no row repeats across pages");
    return { items, snapshot: [...snapshots][0] };
  };
  const entities = await pull("ENTITIES");
  const relationships = await pull("RELATIONSHIPS");

  // Eligibility matches the database: no people, no conflicts; no rejected, ended or disputed links.
  const [{ n: eligibleEntities }] = await rows(j.db, "select count(*)::int n from aire_industry_entity where kind <> 'PERSON' and review_state = 'CANDIDATE'");
  assert.equal(entities.items.length, eligibleEntities);
  assert.ok(entities.items.every((e) => e.kind !== "PERSON"));
  assert.ok(!relationships.items.some((r) => r.id === rejectedId), "operator rejection is never offered");
  assert.ok(relationships.items.every((r) => r.isCurrent && !["REJECTED", "ENDED", "DISPUTED"].includes(r.verificationState)));
  const ids = new Set(entities.items.map((e) => e.id));
  assert.ok(relationships.items.every((r) => ids.has(r.fromEntityId) && ids.has(r.toEntityId)), "every link points at an offered entity");

  // Unverified candidates stay separate from verified identity; advertised stays apart from completed.
  assert.ok(entities.items.every((e) => e.identity.state === (e.identity.canonicalEntityId ? "NEXUS_CANONICAL" : "UNVERIFIED_CANDIDATE")));
  const appearance = relationships.items.find((r) => r.relation === "PERFORMS_AT" && r.evidence.some((ev: any) => /Quiet Coast/.test(ev.excerpt ?? "") || /quiet-coast/.test(ev.sourceUrl ?? "")));
  assert.ok(appearance, "the advertised appearance is offered");
  assert.equal(appearance.occurrence, "ADVERTISED");
  assert.equal(appearance.verified, false);
  assert.ok(relationships.items.filter((r) => ["PERFORMS_AT", "PROMOTES_AT"].includes(r.relation)).every((r) => r.occurrence === "ADVERTISED"));
  assert.ok(relationships.items.filter((r) => !["PERFORMS_AT", "PROMOTES_AT"].includes(r.relation)).every((r) => r.occurrence === "NOT_APPLICABLE"));
  assert.ok(relationships.items.some((r) => r.verified === false) && relationships.items.every((r) => r.verified === ["CORROBORATED", "OPERATOR_CONFIRMED", "NEXUS_CONFIRMED"].includes(r.verificationState)));
  // Source evidence and observation dates travel with every link.
  assert.ok(relationships.items.every((r) => r.evidence.length >= 1 && r.evidence.length <= 20 && r.evidence.every((ev: any) => ev.evidenceRef && ev.observedAt)));

  // Shared research only: no lead, prospect, member, referral or contact data in any page.
  const text = JSON.stringify([entities.items, relationships.items]);
  assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[\w.]+/, "no e-mail address");
  assert.doesNotMatch(text, /incoming_lead|prospect|candidateId|member:|referral/i);

  // Repeatable: the same pull returns the same rows and snapshot; a change moves the snapshot.
  const again = await pull("RELATIONSHIPS");
  assert.equal(again.snapshot, relationships.snapshot);
  assert.deepEqual(again.items, relationships.items);
  const other = relationships.items.find((r) => r.verificationState === "UNVERIFIED" && r.relation !== "PERFORMS_AT")!;
  await operator.reviewRelationship(other.id, "REJECT", "Removed after review for the catalogue read test");
  const after = await pull("RELATIONSHIPS");
  assert.notEqual(after.snapshot, relationships.snapshot);
  assert.equal(after.items.length, relationships.items.length - 1);
});