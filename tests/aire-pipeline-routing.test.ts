import test from "node:test";
import assert from "node:assert/strict";
import { validateObservation, validateExpansionPolicy } from "../src/pipeline/contracts.ts";
import { candidateSubjectKeys, resolveIdentity, type IdentityLookup } from "../src/pipeline/identity.ts";
import { routeObservation } from "../src/pipeline/routing.ts";

const EMPTY: IdentityLookup = { matches: [], latestResult: null };
const CANONICAL = "7f3c1e2a-9b4d-4c6e-8f1a-2b3c4d5e6f70";

function observe(overrides: Record<string, unknown> = {}) {
  return validateObservation({
    idempotencyKey: "obs-0000001", originatingProduct: "ai_revenue_engine", observationKind: "SOURCE_URL",
    subjectEntityType: "VENUE", subjectLabel: "The Grand Hotel", sourceUrl: "https://www.grandhotel.example/events",
    sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", businessType: "HOTEL", roles: ["EVENT_VENUE", "CONFERENCE_HOST"], locality: "Brighton",
    ...overrides,
  });
}
const route = (observation: ReturnType<typeof observe>, lookup: IdentityLookup = EMPTY) => routeObservation(observation, resolveIdentity(observation, lookup));

test("hotel venue: four separate dispositions and a deterministic crawl as the next action", () => {
  const decision = route(observe());
  assert.equal(decision.entityDisposition.authority, "AIRE_PROPOSED");
  assert.deepEqual(decision.entityDisposition.roles, ["CONFERENCE_HOST", "EVENT_VENUE"]);
  assert.equal(decision.productDispositions.event_suite_resources?.disposition, "RELEVANT_CANDIDATE");
  assert.equal(decision.productDispositions.ticket_report?.disposition, "NOT_APPLICABLE");
  assert.equal(decision.commercialDisposition.fit, "RELEVANT");
  assert.deepEqual(decision.commercialDisposition.productLenses, ["VENUE_OPERATIONS"]);
  assert.equal(decision.commercialDisposition.communicationAuthorised, false, "commercial fit never authorises communication");
  assert.equal(decision.nextAction, "EVENT_DISCOVERY");
  assert.equal(decision.work?.purpose, "SOURCE_DISCOVERY");
  assert.deepEqual(decision.work?.providerAllowances, ["PUBLIC_WEB"]);
  assert.equal(decision.work?.originKey, "grandhotel.example");
  assert.equal(decision.work?.expansion?.maxDepth, 1);
  assert.equal(decision.work?.costCeilingMicroUsd, 0);
});

test("event agency without a website routes to held website resolution, never to outreach", () => {
  const decision = route(observe({ subjectEntityType: "ORGANISATION", subjectLabel: "Bright Events Ltd", sourceUrl: null, sourceClass: "PROVIDER_API", businessType: "EVENT_AGENCY", roles: ["EVENT_ORGANISER"] }));
  assert.equal(decision.productDispositions.event_suite_resources?.disposition, "NOT_APPLICABLE");
  assert.deepEqual(decision.commercialDisposition.productLenses, ["EVENT_MANAGEMENT"]);
  assert.equal(decision.nextAction, "WEBSITE_RESOLUTION");
  assert.deepEqual(decision.work?.providerAllowances, ["GOOGLE_PLACES"], "the paid provider is named so the database holds it");
});

test("petrol station stops with no work, AI, review or commercial record", () => {
  const decision = route(observe({ subjectEntityType: "PLACE", subjectLabel: "Shell Brighton", businessType: "PETROL_STATION", roles: [] }));
  assert.equal(decision.nextAction, "STOP");
  assert.equal(decision.work, null);
  assert.equal(decision.commercialDisposition.fit, "NOT_RELEVANT");
  assert.ok(Object.values(decision.productDispositions).every((item) => item?.disposition === "NOT_APPLICABLE"));
});

test("a Nexus canonical ID is reused as the subject and its authority", () => {
  const observation = observe({ canonicalEntityId: CANONICAL });
  const identity = resolveIdentity(observation, EMPTY);
  assert.equal(identity.identityState, "CANONICAL_MATCH");
  assert.equal(identity.subjectKey, `canonical:${CANONICAL}`);
  assert.equal(routeObservation(observation, identity).entityDisposition.authority, "NEXUS_CANONICAL");
});

test("duplicates reuse the earlier observation and inherit its canonical identity", () => {
  const observation = observe({ idempotencyKey: "obs-0000002", sourceUrl: "https://grandhotel.example/whats-on" });
  const keys = candidateSubjectKeys(observation);
  assert.ok(keys.includes("domain:grandhotel.example"));
  const lookup: IdentityLookup = { matches: [{ observationId: "11111111-1111-4111-8111-111111111111", subjectKey: "domain:grandhotel.example", canonicalEntityId: CANONICAL, identityState: "CANONICAL_MATCH", subjectEntityType: "VENUE", createdAt: "2026-12-01T00:00:00Z" }], latestResult: null };
  const identity = resolveIdentity(observation, lookup);
  assert.equal(identity.identityState, "DUPLICATE_OBSERVATION");
  assert.equal(identity.canonicalEntityId, CANONICAL);
  assert.equal(identity.matchedBy, "DOMAIN");
  const decision = routeObservation(observation, identity);
  assert.equal(decision.nextAction, "NO_ACTION");
  assert.equal(decision.work, null);
});

test("conflicting Nexus identities go to identity review instead of being merged by AIRE", () => {
  const observation = observe({ canonicalEntityId: CANONICAL });
  const other = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d";
  const lookup: IdentityLookup = { matches: [{ observationId: "22222222-2222-4222-8222-222222222222", subjectKey: "domain:grandhotel.example", canonicalEntityId: other, identityState: "CANONICAL_MATCH", subjectEntityType: "VENUE", createdAt: "2026-12-01T00:00:00Z" }], latestResult: null };
  const decision = route(observation, lookup);
  assert.equal(decision.nextAction, "IDENTITY_REVIEW");
  assert.equal(decision.work?.purpose, "IDENTITY_REVIEW");
});

test("fresh evidence is reused rather than crawled again", () => {
  const observation = observe();
  const freshUntil = new Date(Date.now() + 3_600_000).toISOString();
  const decision = route(observation, { matches: [], latestResult: { workId: "w", state: "SUCCEEDED", completedAt: new Date().toISOString(), subjectKey: "domain:grandhotel.example", freshUntil, resultRef: "nexus_executor_results:k" } });
  assert.equal(decision.nextAction, "NO_ACTION");
  assert.match(decision.nextActionReason, /Fresh evidence/);
});

test("unclassified subjects with a verified source get deterministic source classification", () => {
  const decision = route(observe({ subjectEntityType: "UNKNOWN", businessType: null, roles: [], subjectLabel: null }));
  assert.equal(decision.nextAction, "ENTITY_CLASSIFICATION");
  assert.deepEqual(decision.work?.requestedOutputs, ["IDENTITY", "SOURCE_CLASSIFICATION"]);
  assert.equal(decision.entityDisposition.authority, "UNRESOLVED");
});

test("observations refuse AI permissions and paid expansion cost", () => {
  assert.throws(() => validateObservation({ ...observe(), allowAi: true }), /PIPELINE_OBSERVATION_FIELD_NOT_ALLOWED/);
  assert.throws(() => validateObservation({ ...observe(), sourceUrl: "http://insecure.example/" }), /PIPELINE_SOURCE_URL_INVALID/);
  assert.throws(() => validateExpansionPolicy({ allowedEntityTypes: ["VENUE"], maxDepth: 3, maxSpawned: 1, maxRequests: 1, maxPages: 1, maxBytes: 1 }), /PIPELINE_EXPANSION_DEPTH_INVALID/);
  assert.throws(() => validateExpansionPolicy({ allowedEntityTypes: ["VENUE"], maxDepth: 1, maxSpawned: 1, maxRequests: 1, maxPages: 1, maxBytes: 1, costCeilingMicroUsd: 5 }), /PIPELINE_EXPANSION_COST_NOT_AUTHORISED/);
});

test("UK music signals reach LTH as a candidate only; South Africa reaches Ticket Report", () => {
  const uk = route(observe({ subjectLabel: "Sneaky Pete's", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"] }));
  assert.equal(uk.productDispositions.last_train_home?.disposition, "RELEVANT_CANDIDATE");
  const za = route(observe({ idempotencyKey: "obs-za-00001", marketScope: "ZA", businessType: "MUSIC_VENUE" }));
  assert.equal(za.productDispositions.ticket_report?.disposition, "RELEVANT_CANDIDATE");
  assert.equal(za.productDispositions.last_train_home?.disposition, "NOT_APPLICABLE");
});
