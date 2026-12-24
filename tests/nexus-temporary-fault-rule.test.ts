import test from "node:test";
import assert from "node:assert/strict";
import { TEMPORARY_FAULT_RULE, validateResearchResult } from "../src/nexus/contracts.ts";
import { executeResearchRequest, executeSourceDiscoveryRequest, InMemoryNexusResultStore } from "../src/nexus/executor.ts";

const id = "11111111-1111-4111-8111-111111111111";
const research = { contractVersion: "nexus.research-request.v1", requestId: id, idempotencyKey: id, correlationId: id, originatingProduct: "event_suite_resources",
  subject: { canonicalEntityId: null, entityType: "UNKNOWN", candidateReference: { sourceSystem: "openstreetmap", sourceRecordId: "node/1" } },
  researchPurpose: "SOURCE_ENTITY_CLASSIFICATION", requestedFactTypes: ["officialWebsite"], existingEvidenceRefs: [], providerAllowances: ["PUBLIC_WEB"], costCeiling: { currency: "USD", amount: 0 }, freshnessRequirements: { maxAgeHours: 24 }, requestedBy: { actorType: "PRODUCT", actorId: "resources" }, createdAt: "2026-12-24T00:00:00Z" };

test("a result carries the temporary-fault rule it was produced under, and a stored one is never given it later", async () => {
  assert.equal(TEMPORARY_FAULT_RULE, 1);
  const store = new InMemoryNexusResultStore();
  const produced = await executeResearchRequest(research, {}, {}, store);
  assert.equal(produced.temporaryFaultRule, 1);
  assert.equal((await executeResearchRequest(research, {}, {}, store)).temporaryFaultRule, 1, "stored with the result");
  const { temporaryFaultRule: _, ...older } = produced;
  assert.equal("temporaryFaultRule" in validateResearchResult(older), false);
  const oldStore = new InMemoryNexusResultStore();
  const set = oldStore.set.bind(oldStore);
  oldStore.set = async (key, value) => { const { temporaryFaultRule: __, ...rest } = value as Record<string, unknown>; await set(key, rest); };
  await executeResearchRequest(research, {}, {}, oldStore);
  assert.equal("temporaryFaultRule" in await executeResearchRequest(research, {}, {}, oldStore), false, "served from before: still absent");
});

test("a source result is stamped when produced", async () => {
  const result = await executeSourceDiscoveryRequest({ contractVersion: "nexus.source-discovery-request.v1", discoveryRequestId: id, idempotencyKey: id, correlationId: id, originatingProduct: "event_suite_resources",
    subjectReference: { canonicalEntityId: id, entityType: "VENUE", candidateReference: null }, verifiedSourceUrl: "https://quaylantern.example/", venueName: "Quay Lantern", requestedExtractors: ["IDENTITY"],
    freshnessRequirements: { maxAgeHours: 720 }, crawlBudget: { maxRequests: 4, maxPages: 1, maxBytesPerResponse: 100000, maxRedirects: 1, maxRetries: 0, timeoutMs: 3000, minRequestDelayMs: 0 }, existingEvidenceRefs: [], requestedBy: { actorType: "PRODUCT", actorId: "resources" }, createdAt: "2026-12-24T00:00:00Z" },
    { fetchImpl: async () => new Response("", { status: 503 }), resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} });
  assert.equal(result.temporaryFaultRule, 1);
});
