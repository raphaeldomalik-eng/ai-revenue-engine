import assert from "node:assert/strict";
import test from "node:test";
import { CONTRACTS } from "../src/nexus/contracts.ts";
import { executeSourceDiscoveryRequest } from "../src/nexus/executor.ts";

// The embedded tour widget render is a music-research opt-in. Resources/UK-100 venue crawls also request EVENTS,
// so without the opt-in a storefront-sized page carrying a widget must keep its static result and render nothing.
const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];
const budget = { maxPages: 2, maxRequests: 6, maxBytesPerResponse: 200000, maxRedirects: 2, maxRetries: 0, timeoutMs: 1000, minRequestDelayMs: 0 };
const filler = "Official merch store item ".repeat(40);
const widgetPage = `<html><head><title>Example Band</title></head><body><main>${filler}<a class="bit-widget-initializer" data-artist-name="Example Band"></a><script src="https://widget.bandsintown.com/main.min.js"></script></main></body></html>`;

function site() {
  const fetchImpl = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /");
    if (url.pathname === "/") return new Response(widgetPage, { headers: { "content-type": "text/html" } });
    return new Response("missing", { status: 404 });
  };
  const rendered: string[] = [];
  const renderAdapter = {
    name: "test-render-adapter",
    render: async ({ url }: { url: string }) => {
      rendered.push(url);
      return { html: `<html><head><script type="application/ld+json">{"@type":"MusicEvent","name":"Example Band","startDate":"2027-03-01T19:00:00Z","location":{"@type":"Place","name":"Example Hall"}}</script></head><body><main>${filler}</main></body></html>`, finalUrl: url };
    },
  };
  return { fetchImpl, renderAdapter, rendered };
}

function request(n: number, overrides: Record<string, unknown>) {
  return {
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_REQUEST,
    discoveryRequestId: `44444444-4444-4444-8444-44444444460${n}`,
    idempotencyKey: `22222222-2222-4222-8222-22222222260${n}`,
    correlationId: `33333333-3333-4333-8333-33333333360${n}`,
    verifiedSourceUrl: "https://www.example-band.com/",
    freshnessRequirements: { maxAgeHours: 24 },
    crawlBudget: budget,
    existingEvidenceRefs: [],
    requestedBy: { actorType: "SYSTEM", actorId: "test" },
    createdAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

test("a Resources venue crawl requesting EVENTS does not render an embedded tour widget", async () => {
  const s = site();
  await executeSourceDiscoveryRequest(request(1, {
    originatingProduct: "event_suite_resources",
    subjectReference: { canonicalEntityId: null, candidateReference: { sourceSystem: "event_suite_resources", sourceRecordId: "Example Hall" }, entityType: "VENUE" },
    requestedExtractors: ["IDENTITY", "PUBLIC_CONTACT", "VENUE_FACTS", "IMAGE_CANDIDATES", "EVENTS"],
    acquisitionGoal: "VENUE_EMAIL",
    venueName: "Example Hall",
  }), { resolveHost: publicResolver, fetchImpl: s.fetchImpl, renderAdapter: s.renderAdapter });
  assert.deepEqual(s.rendered, []);
});

test("the music research lane opts in and renders the widget page for its events", async () => {
  const s = site();
  const result = await executeSourceDiscoveryRequest(request(2, {
    originatingProduct: "prestige_nexus",
    subjectReference: { canonicalEntityId: null, candidateReference: { sourceSystem: "ai_revenue_engine_pipeline", sourceRecordId: "artist:example-band" }, entityType: "CREATIVE_ENTITY" },
    requestedExtractors: ["EVENTS", "IDENTITY"],
  }), { resolveHost: publicResolver, fetchImpl: s.fetchImpl, renderAdapter: s.renderAdapter, renderTourWidgets: true }) as { eventCandidates: unknown[] };
  assert.deepEqual(s.rendered, ["https://www.example-band.com/"]);
  assert.ok(result.eventCandidates.length >= 1);
});
