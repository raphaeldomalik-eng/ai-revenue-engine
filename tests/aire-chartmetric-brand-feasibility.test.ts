// MI-21 Brands & Sponsorship feasibility (Prestige-Nexus#137): seven Brand V2 calls, nine expected credits, ten at most.
import test from "node:test";
import assert from "node:assert/strict";
import {
  BRAND_FEASIBILITY_MAX_CREDITS,
  describeBrandPayload,
  planBrandFeasibility,
  runBrandFeasibility,
} from "../src/nexus/chartmetric/brand-feasibility.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";
import { validateChartmetricBrokerRequest } from "../src/nexus/chartmetric/contracts.ts";

const allowance = (over: Record<string, unknown> = {}) => ({
  allowanceId: "brand-allowance",
  enabled: true,
  maxCredits: 10,
  creditsConsumed: 0,
  creditsReserved: 0,
  validFrom: "2026-12-18T00:00:00.000Z",
  validUntil: "2026-12-19T00:00:00.000Z",
  ...over,
});
const live = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-token" };
const at = () => Date.parse("2026-12-18T12:00:00.000Z");

const transport = (sent: Array<{ path: string; params: Record<string, unknown> }>): ChartmetricTransport => ({
  getJson: async (path, params) => (sent.push({ path, params: { ...params } }), {
    ok: true,
    value: { obj: { data: [{ id: 1, name: "x" }], total: 1, facets: { categories: [{ name: "Music", count: 1 }] } } },
    rateLimit: { limit: null, remaining: null, resetAt: null },
    httpCalls: 1,
    authHttpCalls: sent.length === 1 ? 1 : 0,
  }),
  rateLimit: () => ({ limit: null, remaining: null, resetAt: null }),
});

const run = (inputs: { step: string; subcategory?: string; brandIds?: string }, sent: Array<{ path: string; params: Record<string, unknown> }>, store = new InMemoryChartmetricBrokerStore(allowance())) =>
  runBrandFeasibility({ store, env: live, transport: transport(sent), now: at, allowanceId: "brand-allowance", inputs, readAllowance: async () => allowance() });

test("the plan is six calls at eight expected credits, leaving two for token exchanges, Brand V2 only", () => {
  const a = planBrandFeasibility({ step: "A" });
  const bc = planBrandFeasibility({ step: "BC", subcategory: "Streetwear", brandIds: "10, 20" });
  const all = [...a, ...bc];
  assert.equal(all.length, 6);
  assert.equal(all.reduce((n, c) => n + c.expectedCredits, 0), 8);
  assert.equal(planBrandFeasibility({ step: "L" }).length, 1);
  assert.ok(BRAND_FEASIBILITY_MAX_CREDITS >= 10);
  assert.throws(() => planBrandFeasibility({ step: "BC", brandIds: "10,20" }));
  assert.throws(() => planBrandFeasibility({ step: "BC", subcategory: "x", brandIds: "10" }));
  assert.throws(() => planBrandFeasibility({ step: "BC", subcategory: "x", brandIds: "10,10" }));
  assert.throws(() => planBrandFeasibility({ step: "Z" }));
});

test("requests resolve to documented V2 paths and parameters with the right credit price", () => {
  const sent: Array<{ path: string; params: Record<string, unknown> }> = [];
  const gates = { discoveryTariffApproved: true, premiumEntitlementConfirmed: true };
  const base = {
    contractVersion: "aire.chartmetric-broker-request.v1", requestId: "11111111-1111-4111-8111-111111111111",
    idempotencyKey: "22222222-2222-4222-8222-222222222222", correlationId: "33333333-3333-4333-8333-333333333333",
    originatingProduct: "ai_revenue_engine", intendedUse: "INTERNAL_RESEARCH_ANALYSIS", licenceConfirmed: true,
    tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null }, gates,
    requestedBy: { actorType: "SYSTEM", actorId: "t" }, createdAt: "2026-12-18T12:00:00.000Z",
  };
  const resolve = (operation: string, params: Record<string, unknown>) => validateChartmetricBrokerRequest({ ...base, operation, params }).endpoint;
  assert.equal(resolve("BRAND_LIST", {}).path, "/api/brand/v2/list");
  const cat = resolve("BRAND_LIST_BY_CATEGORY", { countryCode: "gb", limit: 100, offset: 0 });
  assert.equal(cat.path, "/api/brand/v2/list/by/category");
  assert.deepEqual(cat.queryParams["countries[]"], ["GB"]);
  assert.equal(cat.queryParams.limit, "100");
  assert.equal(cat.estimatedCredits, 1);
  assert.equal(resolve("BRAND_LIST_BY_SUBCATEGORY", { countryCode: "GB", subcategory: "Streetwear" }).queryParams.subcategory, "Streetwear");
  assert.equal(resolve("BRAND_DETAIL", { brandId: "42" }).path, "/api/brand/v2/42");
  const audience = resolve("BRAND_AUDIENCE", { brandId: "42" });
  assert.equal(audience.path, "/api/brand/v2/42/audience");
  assert.equal(audience.estimatedCredits, 2);
  assert.throws(() => validateChartmetricBrokerRequest({ ...base, gates: { discoveryTariffApproved: true }, operation: "BRAND_AUDIENCE", params: { brandId: "42" } }));
  assert.throws(() => validateChartmetricBrokerRequest({ ...base, gates: {}, operation: "BRAND_LIST", params: {} }));
  assert.throws(() => validateChartmetricBrokerRequest({ ...base, operation: "BRAND_DETAIL", params: { brandId: "../x" } }));
  assert.throws(() => validateChartmetricBrokerRequest({ ...base, originatingProduct: "artist_career_platform", tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId: "t" }, intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE", operation: "BRAND_LIST", params: {} }));
  assert.equal(sent.length, 0);
});

test("a full run charges eight credits, within the ten-credit allowance, and replays buy nothing", async () => {
  const store = new InMemoryChartmetricBrokerStore(allowance());
  const sent: Array<{ path: string; params: Record<string, unknown> }> = [];
  const a = await run({ step: "A" }, sent, store);
  const bc = await run({ step: "BC", subcategory: "Streetwear", brandIds: "10,20" }, sent, store);
  assert.equal(a.stoppedBecause, "COMPLETE");
  assert.equal(bc.stoppedBecause, "COMPLETE");
  assert.equal(a.creditsCharged + bc.creditsCharged, 8);
  assert.deepEqual(sent.map((s) => s.path), [
    "/api/brand/v2/list/by/category", "/api/brand/v2/list/by/subcategory",
    "/api/brand/v2/10", "/api/brand/v2/10/audience", "/api/brand/v2/20", "/api/brand/v2/20/audience",
  ]);
  const again = await run({ step: "A" }, sent, store);
  assert.equal(again.creditsCharged, 0);
  assert.equal(again.stoppedBecause, "REQUEST_NOT_COMPLETED");
  assert.equal(sent.length, 6);
});

test("the allowance caps spend and a bad allowance, plan or live switch buys nothing", async () => {
  const sent: Array<{ path: string; params: Record<string, unknown> }> = [];
  const capped = await runBrandFeasibility({
    store: new InMemoryChartmetricBrokerStore(allowance({ maxCredits: 2 })), env: live, transport: transport(sent), now: at,
    allowanceId: "brand-allowance", inputs: { step: "BC", subcategory: "S", brandIds: "1,2" }, readAllowance: async () => allowance({ maxCredits: 2 }),
  });
  assert.ok(capped.creditsCharged <= 2);
  for (const bad of [null, allowance({ enabled: false }), allowance({ allowanceId: "other" }), allowance({ maxCredits: 50 })]) {
    const calls: Array<{ path: string; params: Record<string, unknown> }> = [];
    const r = await runBrandFeasibility({
      store: new InMemoryChartmetricBrokerStore(allowance()), env: live, transport: transport(calls), now: at,
      allowanceId: "brand-allowance", inputs: { step: "A" }, readAllowance: async () => bad,
    });
    assert.equal(r.stoppedBecause, "NO_ALLOWANCE");
    assert.equal(calls.length, 0);
  }
  const invalid = await run({ step: "BC" }, []);
  assert.equal(invalid.stoppedBecause, "PLAN_INVALID");
  const off = await runBrandFeasibility({
    store: new InMemoryChartmetricBrokerStore(allowance()), env: { ...live, AIRE_CHARTMETRIC_LIVE_ENABLED: "false" }, transport: transport([]), now: at,
    allowanceId: "brand-allowance", inputs: { step: "A" }, readAllowance: async () => allowance(),
  });
  assert.equal(off.creditsCharged, 0);
});

test("the receipt shape never copies records", () => {
  const shape = describeBrandPayload({ obj: { data: [{ id: 1, name: "Secret Brand" }], total: 7, facets: { categories: [{ name: "Music" }] } } });
  assert.deepEqual(shape.rowKeys, ["id", "name"]);
  assert.equal(shape.total, 7);
  assert.ok(!JSON.stringify(shape).includes("Secret Brand"));
});

test("step D plans only the two brand details and audiences (six credits) and step L only the list", () => {
  const d = planBrandFeasibility({ step: "D", brandIds: "10,20" });
  assert.deepEqual(d.map((c) => c.operation), ["BRAND_DETAIL", "BRAND_AUDIENCE", "BRAND_DETAIL", "BRAND_AUDIENCE"]);
  assert.equal(d.reduce((n, c) => n + c.expectedCredits, 0), 6);
  assert.throws(() => planBrandFeasibility({ step: "D", brandIds: "10" }));
  assert.deepEqual(planBrandFeasibility({ step: "L" }).map((c) => c.operation), ["BRAND_LIST"]);
});

test("step E runs the two audiences first, then the two details at the default page of ten (six credits)", () => {
  const e = planBrandFeasibility({ step: "E", brandIds: "10,20" });
  assert.deepEqual(e.map((c) => c.operation), ["BRAND_AUDIENCE", "BRAND_AUDIENCE", "BRAND_DETAIL", "BRAND_DETAIL"]);
  assert.equal(e.reduce((n, c) => n + c.expectedCredits, 0), 6);
  assert.equal(e[2]!.params.limit, 10);
  assert.throws(() => planBrandFeasibility({ step: "E", brandIds: "10,10" }));
});

test("steps F and G are single one-credit category and subcategory calls with their own keys", () => {
  assert.deepEqual(planBrandFeasibility({ step: "F" }).map((c) => [c.operation, c.expectedCredits]), [["BRAND_LIST_BY_CATEGORY", 1]]);
  assert.notEqual(planBrandFeasibility({ step: "F" })[0]!.id, planBrandFeasibility({ step: "A" })[0]!.id);
  assert.deepEqual(planBrandFeasibility({ step: "G", subcategory: "Boots" }).map((c) => [c.operation, c.expectedCredits]), [["BRAND_LIST_BY_SUBCATEGORY", 1]]);
  assert.throws(() => planBrandFeasibility({ step: "G" }));
});

test("page-run step plans one-credit GB category pages with distinct keys and rejects out-of-range runs", () => {
  const run = planBrandFeasibility({ step: "P:1600:5" });
  assert.deepEqual(run.map((c) => c.params.offset), [1600, 1700, 1800, 1900, 2000]);
  assert.ok(run.every((c) => c.operation === "BRAND_LIST_BY_CATEGORY" && c.expectedCredits === 1 && c.params.countryCode === "GB" && c.params.limit === 100));
  assert.equal(new Set(planBrandFeasibility({ step: "P:100:8" }).map((c) => c.id)).size, 8);
  for (const bad of ["P:0:5", "P:150:2", "P:1900:5", "P:100:9", "P:2100:1"]) assert.throws(() => planBrandFeasibility({ step: bad }), bad);
});

test("the 21-credit directory cap applies to page-run steps only", async () => {
  const { BRAND_DIRECTORY_MAX_CREDITS, BRAND_FEASIBILITY_MAX_CREDITS } = await import("../src/nexus/chartmetric/brand-feasibility.ts");
  assert.equal(BRAND_DIRECTORY_MAX_CREDITS, 21);
  assert.equal(BRAND_FEASIBILITY_MAX_CREDITS, 10);
});
