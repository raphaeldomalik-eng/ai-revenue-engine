import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createPreviewDatabase } from "../scripts/lead-preview/database.ts";
import { DiscoveryStore } from "../src/discovery/store.ts";
import { extractDateFromEventUrl, inferPerformersFromEventTitle, normaliseFirstPartyEvents } from "../src/discovery/first-party.ts";
import { registerEvents } from "../src/discovery/register.ts";
import { extractIndustryMentions } from "../src/industry/extract.ts";
import { CATALOGUE_READ_REQUEST, handleCatalogueReadRequest } from "../src/industry/nexus-read.ts";
import { CONTRACTS } from "../src/nexus/contracts.ts";
import { handleResearchJobRequest, RESEARCH_JOB_CONTRACT } from "../src/nexus/research-job.ts";
import { researchJobReader } from "../src/nexus/research-job-store.ts";
import { eventsProfile } from "../src/nexus/source-discovery/extractors/profiles.ts";
import { executeSourceDiscoveryRequest, InMemoryNexusResultStore } from "../src/nexus/executor.ts";
import { articleLikePath } from "../src/nexus/source-discovery/planner.ts";
import { buildNexusEnvelope } from "../src/nexus/transport.ts";
import { PipelineStore, sqlRpc } from "../src/pipeline/store.ts";

const secret = "p6-quality-test-secret";
// Nothing recorded yet: every read answers with no rows.
const emptyQuery: any = { eq: () => emptyQuery, neq: () => emptyQuery, in: () => emptyQuery, lte: () => emptyQuery, then: (resolve: any) => resolve({ data: [], error: null }) };
const emptyStore = { from: () => ({ select: () => emptyQuery }) };
const now = Date.parse("2026-12-15T03:30:00.000Z");

const signed = (path: string, payload: Record<string, unknown>) => {
  const { body, timestamp, signature } = buildNexusEnvelope(payload, secret, String(Math.floor(now / 1000)));
  return new Request(`https://aire.test${path}`, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", "x-nexus-timestamp": timestamp, "x-nexus-signature": signature },
  });
};

test("P6 music quality: LIVE_LISTINGS omits VENUE_FACTS, prioritises event paths, and avoids explicitVenueName on artists", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const jobKey = "c".repeat(32);

  const res = await handleResearchJobRequest(signed("/api/nexus/research-job", {
    contractVersion: RESEARCH_JOB_CONTRACT,
    idempotencyKey: `nexus-research:${jobKey}:1`,
    programme: "MUSIC_INTELLIGENCE",
    jobKey,
    attempt: 1,
    acceptanceRun: "music-acceptance-2",
    subject: { refs: ["846bcc47-6608-4db9-902c-2281465b331d"], name: "Hot Box", category: "VENUE", siteIdentityStatus: "VERIFIED", promotionEligible: true },
    source: { url: "https://hotboxlive.co.uk/", identity: "hotboxlive.co.uk", type: "VENUE_CALENDAR", objective: "LIVE_LISTINGS" },
    discovery: { origin: "SEED", parentJobKey: null, depth: 0 },
    expansion: { maxDepth: 1, maxSpawned: 1, maxRequests: 40, maxPages: 25, providers: ["PUBLIC_WEB"], paidProviders: false, scheduledCrawl: false },
  }), { enabled: true, secret, store, readTree: researchJobReader(emptyStore as any), run: null, now: () => now });

  assert.equal(res.status, 202);
  const { rows } = await db.query<{ payload: { requestedExtractors: string[] }; requested_outputs: string[] }>(
    "select payload, requested_outputs from aire_pipeline_work_item where idempotency_key = $1",
    [`work:SOURCE_DISCOVERY:nexus-research:${jobKey}:1`],
  );
  assert.deepEqual(rows[0]!.payload.requestedExtractors, ["IDENTITY", "PUBLIC_CONTACT", "EVENTS"]);
  assert.ok(!rows[0]!.requested_outputs.includes("VENUE_FACTS"));

  const profile = eventsProfile();
  assert.equal(profile.linkStrength?.("https://www.ourblackheart.com/events", "Events"), 3);
  assert.equal(profile.linkStrength?.("https://www.ourblackheart.com/bh-merch/shirt", "Merch"), 0.25);
  assert.equal(articleLikePath("https://www.ourblackheart.com/bh-merch/reaper-shirts"), true);

  // Artist homepage <h1> ("Blood Of Your Empire") must not be emitted as explicitVenueName for CREATIVE_ENTITY subjects.
  const artistResult = await executeSourceDiscoveryRequest({
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_REQUEST,
    discoveryRequestId: "00000000-0000-4000-8000-000000000011",
    idempotencyKey: "00000000-0000-4000-8000-000000000012",
    correlationId: "00000000-0000-4000-8000-000000000013",
    originatingProduct: "prestige_nexus",
    subjectReference: { canonicalEntityId: null, candidateReference: { sourceSystem: "ai_revenue_engine_pipeline", sourceRecordId: "domain:presidentband.com" }, entityType: "CREATIVE_ENTITY" },
    verifiedSourceUrl: "https://www.presidentband.com/",
    requestedExtractors: ["IDENTITY", "EVENTS"],
    freshnessRequirements: { maxAgeHours: 168 },
    crawlBudget: { maxPages: 2, maxRequests: 4, maxBytesPerResponse: 500_000, maxRedirects: 2, maxRetries: 0, timeoutMs: 5_000, minRequestDelayMs: 0, maxSitemapFetches: 0 },
    existingEvidenceRefs: [],
    requestedBy: { actorType: "SYSTEM", actorId: "test" },
    createdAt: "2026-12-15T03:04:51.000Z",
  }, {
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async (input) => {
      const url = String(input);
      return new Response(
        url.endsWith("robots.txt") ? "User-agent: *\nAllow: /" : "<html><head><title>PRESIDENT - Band Official Website</title></head><body><h1>Blood Of Your Empire</h1></body></html>",
        { status: 200, headers: { "content-type": url.endsWith("robots.txt") ? "text/plain" : "text/html" } },
      );
    },
    sleep: async () => {},
  }, new InMemoryNexusResultStore());
  assert.equal((artistResult.identityFacts as Array<{ fieldName: string }>).some((f) => f.fieldName === "explicitVenueName"), false);
});

test("P6 retained evidence: title performer safeguards, URL-path dates, Bandcamp ref preservation, Concorde 2 self-loop fix, and governed EVENTS read", async () => {
  // 1. Safeguarded title performer extraction on retained Hot Box P6 titles.
  assert.deepEqual(inferPerformersFromEventTitle("Del Bromham", "Hot Box"), ["Del Bromham"]);
  assert.deepEqual(inferPerformersFromEventTitle("Retro Gaming from Melee", "Hot Box"), []);
  assert.deepEqual(inferPerformersFromEventTitle("Open Mic Night", "Hot Box"), []);
  assert.deepEqual(inferPerformersFromEventTitle("Hot Box Guitar Club", "Hot Box"), []);
  assert.deepEqual(inferPerformersFromEventTitle("Waxes Lyrical - Poetry & Spoken Word", "Hot Box"), []);
  assert.deepEqual(inferPerformersFromEventTitle("Entity", "Hot Box"), []);
  assert.deepEqual(inferPerformersFromEventTitle("Independance", "Hot Box"), []);
  assert.deepEqual(inferPerformersFromEventTitle("AIDAN BAKER + A-SUN AMISSA + SULK ROOMS", "The Black Heart"), ["AIDAN BAKER", "A-SUN AMISSA", "SULK ROOMS"]);

  // 2. URL-path date extraction on retained The Black Heart P6 URL.
  assert.equal(extractDateFromEventUrl("https://www.ourblackheart.com/events/2025/4/10/aidan-baker-a-sun-amissa-sulk-rooms"), "2025-04-10");

  // 3. Outbound Bandcamp artist ref preservation + title performer extraction in industry mentions.
  const syntheticDiscovery = {
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_RESULT_V1,
    discoveryRequestId: "00000000-0000-4000-8000-000000000001",
    idempotencyKey: "00000000-0000-4000-8000-000000000002",
    correlationId: "00000000-0000-4000-8000-000000000003",
    subjectReference: { canonicalEntityId: null, candidateReference: { sourceSystem: "ai_revenue_engine_pipeline", sourceRecordId: "domain:ourblackheart.com" }, entityType: "VENUE" as const },
    source: { verifiedUrl: "https://www.ourblackheart.com/", finalUrl: "https://www.ourblackheart.com/", observedAt: "2026-12-15T03:04:40.000Z", sourceHash: "abc" },
    crawl: { status: "COMPLETED" as const, warnings: [], requestCount: 3, pageCount: 2, bytesRead: 1000, redirects: 0, blockedCount: 0, retryable: false },
    identityFacts: [], publicContacts: [], venueFacts: [], imageCandidates: [], evidenceRefs: [],
    eventCandidates: [
      {
        title: "AIDAN BAKER + A-SUN AMISSA + SULK ROOMS",
        sourceEventUrl: "https://www.ourblackheart.com/events/2025/4/10/aidan-baker-a-sun-amissa-sulk-rooms",
        sourcePageUrl: "https://www.ourblackheart.com/events",
        startAt: null,
        performers: ["AIDAN BAKER", "A-SUN AMISSA", "SULK ROOMS"],
        organiser: "The Black Heart",
        outboundArtistUrls: ["https://aidanbaker.bandcamp.com/", "https://slowsecret.bandcamp.com/"],
        ticketUrl: "https://link.dice.fm/Vb9865a2ea99",
        sourceFingerprint: createHash("sha256").update("tb-1").digest("hex"),
        observedAt: "2026-12-15T03:04:40.000Z",
      },
      {
        title: "Del Bromham",
        sourceEventUrl: "https://hotboxlive.co.uk/events/del-bromham",
        sourcePageUrl: "https://hotboxlive.co.uk/",
        startAt: "2026-12-17T19:00:00.000Z",
        performers: [],
        organiser: null,
        outboundArtistUrls: [],
        ticketUrl: "https://dice.fm/event/bvbmmg",
        sourceFingerprint: createHash("sha256").update("hb-1").digest("hex"),
        observedAt: "2026-12-15T03:04:35.000Z",
      },
      {
        // Retained earlhaigclub.com shape: the calendar plugin publishes "performer": "Organization".
        title: "The Specials Ltd",
        sourceEventUrl: "https://earlhaigclub.com/event/the-specials-ltd/",
        sourcePageUrl: "https://earlhaigclub.com/events/",
        startAt: "2027-01-16T19:00:00.000Z",
        performers: ["Organization"],
        organiser: null,
        outboundArtistUrls: [],
        ticketUrl: null,
        sourceFingerprint: createHash("sha256").update("eh-1").digest("hex"),
        observedAt: "2026-10-29T05:00:00.000Z",
      },
    ],
  };

  const industry = extractIndustryMentions({
    documents: [],
    result: syntheticDiscovery as any,
    source: { subjectKey: "domain:ourblackheart.com", entityType: "VENUE", label: "The Black Heart", sourceUrl: "https://www.ourblackheart.com/", locality: "London" },
    resultRef: "nexus_executor_results:p6-replay",
    observedAt: "2026-12-15T03:04:40.000Z",
  });
  const aidan = industry.mentions.find((m) => "name" in m.from && m.from.name === "AIDAN BAKER");
  assert.ok(aidan, "AIDAN BAKER mention extracted");
  assert.match(aidan!.excerpt ?? "", /https:\/\/aidanbaker\.bandcamp\.com\//, "Bandcamp artist ref preserved in evidence excerpt");
  const del = industry.mentions.find((m) => "name" in m.from && m.from.name === "Del Bromham");
  assert.ok(del, "Del Bromham extracted from title with safeguards");
  const specials = industry.mentions.find((m) => "name" in m.from && m.from.name === "The Specials Ltd");
  assert.ok(specials, "a schema-type placeholder performer does not suppress the title fallback");
  assert.equal(industry.mentions.some((m) => "name" in m.from && /^organi[sz]ation$/i.test(m.from.name)), false, "no artist named after a schema type");

  // 4. Concorde 2 self-referencing organiser must not spawn a STOPPED WEBSITE_RESOLUTION job, and governed EVENTS read returns occurrences.
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const discovery = new DiscoveryStore(rpc);

  const context = {
    originatingProduct: "prestige_nexus" as const,
    scopeKey: null,
    market: "GB",
    workItemId: null,
    resultRef: "nexus_executor_results:p6-concorde2",
    sourceSubject: { subjectKey: "domain:concorde2.co.uk", entityType: "VENUE" as const, label: "Concorde 2", locality: "Brighton", sourceUrl: "https://www.concorde2.co.uk/" },
  };
  const { events } = normaliseFirstPartyEvents({
    ...syntheticDiscovery,
    eventCandidates: [
      {
        title: "Absolute Bowie Christmas Special",
        sourceEventUrl: "https://www.concorde2.co.uk/event/absolute-bowie-christmas-special",
        sourcePageUrl: "https://www.concorde2.co.uk/",
        startAt: "2026-12-20T03:00:00.000Z",
        performers: ["Absolute Bowie Christmas Special"],
        organiser: "Concorde 2",
        outboundArtistUrls: [],
        ticketUrl: "https://www.concorde2.co.uk/event/absolute-bowie-christmas-special",
        sourceFingerprint: createHash("sha256").update("c2-1").digest("hex"),
        observedAt: "2026-12-15T03:04:39.000Z",
      },
      { ...syntheticDiscovery.eventCandidates[0]!, organiser: null },
    ],
  } as any, context, "Europe/London");

  assert.equal(events.length, 2, "both Concorde 2 event and URL-dated Black Heart event normalised");
  assert.equal(events[1]!.localDate, "2025-04-10");

  const reg = await registerEvents({ store, discovery, events, context, expansion: null });
  assert.equal(reg.created, 2);
  assert.equal(reg.subjects.stopped, 0, "no self-referencing STOPPED organiser job");
  const { rows: workRows } = await db.query<{ purpose: string; state: string }>("select purpose, state from aire_pipeline_work_item where purpose = 'WEBSITE_RESOLUTION'");
  assert.equal(workRows.length, 0, "zero WEBSITE_RESOLUTION jobs spawned for venue self-organiser");

  // 5. Signed EVENTS catalogue read returns the 2 occurrences with ADVERTISED status and evidence.
  const catRes = await handleCatalogueReadRequest(signed("/api/integrations/nexus/industry-catalogue", {
    contractVersion: CATALOGUE_READ_REQUEST,
    originatingProduct: "prestige_nexus",
    dataScope: "SHARED_RESEARCH",
    section: "EVENTS",
    limit: 50,
  }), { enabled: true, secret, rpc, now: () => now });
  assert.equal(catRes.status, 200);
  const catBody = await catRes.json() as any;
  assert.equal(catBody.section, "EVENTS");
  assert.equal(catBody.total, 2);
  assert.equal(catBody.items.length, 2);
  assert.equal(catBody.items[0].occurrenceStatus, "ADVERTISED");
  assert.equal(catBody.items[0].identity.state, "UNVERIFIED_CANDIDATE");
  assert.ok(catBody.items[0].evidence.length >= 1);
});
