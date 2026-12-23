import test from "node:test";
import assert from "node:assert/strict";
import { extractIndustryMentions } from "../src/industry/extract.ts";
import { normaliseFirstPartyEvents } from "../src/discovery/first-party.ts";
import { researchJobIntake } from "../src/nexus/research-job.ts";
import { validateObservation } from "../src/pipeline/contracts.ts";
import { resolveIdentity } from "../src/pipeline/identity.ts";
import { routeObservation } from "../src/pipeline/routing.ts";

const JOB_KEY = "b".repeat(32);
const job = (category: unknown, sourceType?: string) => ({
  programme: "MUSIC_INTELLIGENCE", jobKey: JOB_KEY, idempotencyKey: `nexus-research:${JOB_KEY}:1`,
  subject: { name: "Invented Subject", siteIdentityStatus: "VERIFIED", ...(category === undefined ? {} : { category }) },
  source: { url: "https://subject.example/", type: sourceType, objective: "LIVE_LISTINGS" },
  discovery: { depth: 0 },
  expansion: { maxDepth: 1, maxSpawned: 1, maxRequests: 40, maxPages: 25, providers: ["PUBLIC_WEB"], paidProviders: false, scheduledCrawl: false },
});

// category, source type, entity type, roles, declared type
const TYPES: Array<[string, string | undefined, string, string[], string | null]> = [
  ["venue", "VENUE_CALENDAR", "VENUE", ["LIVE_MUSIC"], null],
  ["artist", "ARTIST_SITE", "CREATIVE_ENTITY", ["ARTIST"], null],
  ["festival", "FESTIVAL_SITE", "ORGANISATION", ["FESTIVAL"], "FESTIVAL"],
  ["promoter", undefined, "ORGANISATION", ["PROMOTER"], "PROMOTER"],
  ["company", "PROMOTER_CALENDAR", "ORGANISATION", ["PROMOTER"], "PROMOTER"],
  ["company", "ROSTER_SITE", "ORGANISATION", [], "ROSTER_ORGANISATION"],
  ["company", undefined, "ORGANISATION", [], "ORGANISATION"],
  ["label", undefined, "ORGANISATION", ["RECORD_LABEL"], "RECORD_LABEL"],
  ["record_label", undefined, "ORGANISATION", ["RECORD_LABEL"], "RECORD_LABEL"],
  ["agency", undefined, "ORGANISATION", ["BOOKING_AGENCY"], "BOOKING_AGENCY"],
  ["booking_agency", undefined, "ORGANISATION", ["BOOKING_AGENCY"], "BOOKING_AGENCY"],
  ["management", undefined, "ORGANISATION", ["MANAGEMENT_COMPANY"], "MANAGEMENT_COMPANY"],
  ["management_company", undefined, "ORGANISATION", ["MANAGEMENT_COMPANY"], "MANAGEMENT_COMPANY"],
  ["pr", undefined, "ORGANISATION", ["PR_AGENCY"], "PR_AGENCY"],
  ["pr_agency", undefined, "ORGANISATION", ["PR_AGENCY"], "PR_AGENCY"],
  ["publication", undefined, "ORGANISATION", ["PUBLICATION"], "PUBLICATION"],
  ["radio", undefined, "ORGANISATION", ["RADIO"], "RADIO"],
  ["brand", undefined, "ORGANISATION", ["BRAND"], "BRAND"],
  ["organisation", undefined, "ORGANISATION", [], "ORGANISATION"],
  ["other_organisation", undefined, "ORGANISATION", [], "ORGANISATION"],
];

test("every named subject type is classified explicitly", () => {
  for (const [category, sourceType, entityType, roles, declared] of TYPES) {
    const intake = researchJobIntake(job(category, sourceType));
    const label = `${category}/${sourceType ?? "-"}`;
    assert.equal(intake.observation.subjectEntityType, entityType, label);
    assert.deepEqual(intake.observation.roles, roles, label);
    assert.equal(intake.declaredType, declared, label);
    assert.equal(intake.observation.businessType, entityType === "VENUE" ? "MUSIC_VENUE" : null, label);
  }
});

test("a missing or unknown subject type is refused by name, never guessed", () => {
  for (const [category, code] of [
    [undefined, "RESEARCH_JOB_SUBJECT_TYPE_MISSING"], ["", "RESEARCH_JOB_SUBJECT_TYPE_MISSING"], [null, "RESEARCH_JOB_SUBJECT_TYPE_MISSING"],
    ["studio", "RESEARCH_JOB_SUBJECT_TYPE_UNKNOWN"], ["constructor", "RESEARCH_JOB_SUBJECT_TYPE_UNKNOWN"],
  ] as const) {
    assert.throws(() => researchJobIntake(job(category)), (error: any) => error.code === code, String(category));
  }
});

const BASE = "https://subject.example";
const page = (path: string, body: string) => ({ url: `${BASE}${path}`, kind: "HTML", contentType: "text/html", body });
const show = (title: string, performers: string[], venueText: string | null) => ({
  title, performers, venueText, sourceEventUrl: `${BASE}/shows/${title.toLowerCase().replace(/\W+/g, "-")}`,
  startAt: "2027-03-05T20:00:00.000Z", organiser: null, outboundArtistUrls: [],
});

function read(entityType: string, declaredType: string | null, documents: ReturnType<typeof page>[], eventCandidates: ReturnType<typeof show>[] = []) {
  return extractIndustryMentions({
    documents: documents as any, result: { eventCandidates: eventCandidates as any, publicContacts: [] },
    source: { subjectKey: "domain:subject.example", entityType, label: "Invented Subject", sourceUrl: `${BASE}/`, locality: null, declaredType },
    resultRef: "nexus_executor_results:test", observedAt: "2027-01-01T00:00:00.000Z",
  });
}
const edges = (result: ReturnType<typeof read>) => result.mentions
  .map((m) => `${m.from.ref ?? (m.from as any).name} ${m.relation} ${m.to.ref ?? (m.to as any).name}`).sort();

const roster = (heading: string) => page("/roster", `<h1>${heading}</h1><ul><li><a href="/roster/cairn-echo">Cairn Echo</a></li></ul>`);
const listing = [show("Cairn Echo live", ["Cairn Echo"], "Harbour Rooms, Leeds")];

test("a declared festival's line-up plays the festival, and it is not read as a promoter", () => {
  const result = read("ORGANISATION", "FESTIVAL", [page("/line-up", `<ul><li><a href="/line-up/cairn-echo">Cairn Echo</a></li></ul>`)], listing);
  assert.ok(result.source.roles.includes("FESTIVAL"));
  assert.ok(!result.source.roles.includes("PROMOTER"));
  assert.deepEqual(edges(result), ["Cairn Echo PERFORMS_AT SOURCE"]);
});

test("a promoter's listings show what it promotes and where the act plays", () => {
  const result = read("ORGANISATION", "PROMOTER", [], listing);
  assert.deepEqual(result.source.roles, ["PROMOTER"]);
  assert.deepEqual(edges(result), ["Cairn Echo PERFORMS_AT Harbour Rooms", "SOURCE PROMOTES_AT Harbour Rooms"]);
});

test("labels, agencies and managers get roster relationships from their own pages", () => {
  assert.deepEqual(edges(read("ORGANISATION", "RECORD_LABEL", [roster("An independent record label")])), ["Cairn Echo SIGNED_TO SOURCE"]);
  assert.deepEqual(edges(read("ORGANISATION", "BOOKING_AGENCY", [roster("A booking agency")])), ["SOURCE BOOKS Cairn Echo"]);
  assert.deepEqual(edges(read("ORGANISATION", "MANAGEMENT_COMPANY", [roster("An artist management company")])), ["SOURCE MANAGES Cairn Echo"]);
  assert.deepEqual(edges(read("ORGANISATION", "ROSTER_ORGANISATION", [roster("A booking agency")])), ["SOURCE BOOKS Cairn Echo"]);
});

test("an organisation that only lists shows is not turned into their promoter", () => {
  for (const declared of ["RECORD_LABEL", "BOOKING_AGENCY", "MANAGEMENT_COMPANY", "PR_AGENCY", "PUBLICATION", "RADIO", "BRAND", "ROSTER_ORGANISATION"]) {
    const result = read("ORGANISATION", declared, [], listing);
    assert.deepEqual(edges(result), [], declared);
    assert.deepEqual(result.source.roles, [], declared);
  }
});

test("venue and artist pages read exactly as before the declared type existed", () => {
  assert.deepEqual(edges(read("VENUE", null, [], listing)), ["Cairn Echo PERFORMS_AT SOURCE"]);
  assert.deepEqual(read("VENUE", null, [], listing).source.roles, ["VENUE"]);
  const artist = read("CREATIVE_ENTITY", null, [page("/", "<p>Management: North Star Management</p>")], listing);
  assert.deepEqual(artist.source.roles, ["ARTIST"]);
  assert.deepEqual(edges(artist), ["North Star Management MANAGES SOURCE", "SOURCE PERFORMS_AT Harbour Rooms, Leeds"]);
});

test("an organisation is never filled in as a performer, and a venue never as an act", () => {
  const events = (entityType: "VENUE" | "CREATIVE_ENTITY" | "ORGANISATION", performers: string[], title = "An evening") => normaliseFirstPartyEvents(
    { eventCandidates: [{ title, performers, venueText: null, sourceEventUrl: `${BASE}/shows/1`, startAt: "2027-03-05T20:00:00.000Z" }] } as any,
    { sourceSubject: { subjectKey: "domain:subject.example", entityType, label: "Invented Subject", locality: null, sourceUrl: `${BASE}/` } } as any,
    "Europe/London",
  ).events[0]!;
  assert.deepEqual(events("ORGANISATION", []).performers, []);
  // A venue's own site may take the act from the title, but never its own name.
  assert.deepEqual(events("VENUE", [], "Invented Subject").performers, []);
  assert.deepEqual(events("CREATIVE_ENTITY", []).performers.map((p) => p.name), ["Invented Subject"]);
});

test("no subject type in a music research job is marked for sales", () => {
  for (const [category, sourceType] of TYPES) {
    const intake = researchJobIntake(job(category, sourceType));
    const observation = validateObservation(intake.observation);
    const route = routeObservation(observation, resolveIdentity(observation, { matches: [], latestResult: null }));
    const { fit, productLenses, readiness } = route.commercialDisposition;
    assert.deepEqual({ fit, productLenses, readiness }, { fit: "NOT_RELEVANT", productLenses: [], readiness: "NONE" }, `${category}/${sourceType ?? "-"}`);
    assert.equal(route.work?.purpose, "SOURCE_DISCOVERY", category);
  }
});

test("a festival records an organiser only when its pages name one", () => {
  const unnamed = read("ORGANISATION", "FESTIVAL", [], listing);
  assert.ok(!unnamed.mentions.some((m) => m.relation === "ORGANISES"));
  assert.ok(!unnamed.source.roles.includes("EVENT_ORGANISER"));
  const named = read("ORGANISATION", "FESTIVAL", [], [{ ...listing[0]!, organiser: "Lantern Events" as never }]);
  const organises = named.mentions.filter((m) => m.relation === "ORGANISES");
  assert.deepEqual(organises.map((m) => [(m.from as any).name, (m.from as any).roles]), [["Lantern Events", ["EVENT_ORGANISER"]]]);
});
