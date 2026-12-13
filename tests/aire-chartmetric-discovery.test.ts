import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  CHARTMETRIC_BROKER_CONTRACTS,
  ChartmetricBrokerContractError,
  validateChartmetricBrokerRequest,
} from "../src/nexus/chartmetric/contracts.ts";
import {
  CHARTMETRIC_DISCOVERY_PILOT_BUDGET,
  CHARTMETRIC_DISCOVERY_PILOT_QUERIES,
  runChartmetricDiscoveryPilot,
} from "../src/nexus/chartmetric/discovery-pilot.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";

const request = (params: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
  requestId: randomUUID(),
  idempotencyKey: randomUUID(),
  correlationId: randomUUID(),
  originatingProduct: "ai_revenue_engine",
  intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
  licenceConfirmed: true,
  tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null },
  operation: "DISCOVERY_ARTIST_FILTER",
  params,
  gates: { discoveryTariffApproved: true },
  requestedBy: { actorType: "SYSTEM", actorId: "test" },
  createdAt: "2026-12-13T12:00:00.000Z",
  ...extra,
});

const code = (expected: string) => (error: unknown) =>
  error instanceof ChartmetricBrokerContractError && error.code === expected;

test("the recovered 25 November query is reproduced exactly, at 200 artists per credit", () => {
  const { endpoint } = validateChartmetricBrokerRequest(request({
    countryCode: "GB", subTagId: "501169", careerStage: "developing", limit: 200, offset: 0,
    sortColumn: "sp_monthly_listeners", sortOrderDesc: false,
  }));
  assert.equal(endpoint.path, "/api/artist/list/filter");
  assert.deepEqual(endpoint.queryParams, {
    code2: "GB", subTagId: "501169", career_stage: "developing", limit: "200", offset: "0",
    sortColumn: "sp_monthly_listeners", sortOrderDesc: "false",
  });
  assert.equal(endpoint.estimatedCredits, 1);
});

test("unsupported discovery filters are refused and Artist OS cannot run discovery", () => {
  assert.throws(() => validateChartmetricBrokerRequest(request({ limit: 201 })), code("CHARTMETRIC_DISCOVERY_LIMIT_INVALID"));
  assert.throws(() => validateChartmetricBrokerRequest(request({ careerStage: "famous" })), code("CHARTMETRIC_CAREER_STAGE_INVALID"));
  assert.throws(() => validateChartmetricBrokerRequest(request({ sortColumn: "name" })), code("CHARTMETRIC_DISCOVERY_SORT_INVALID"));
  assert.throws(
    () => validateChartmetricBrokerRequest(request({ countryCode: "GB" }, {
      originatingProduct: "artist_career_platform",
      intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
      tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId: "artist-1" },
    })),
    code("CHARTMETRIC_DISCOVERY_PROGRAMME_FORBIDDEN"),
  );
});

const fullPage: ChartmetricTransport = {
  getJson: async (_path, params) => {
    const offset = Number(params?.offset);
    return {
      ok: true,
      value: { obj: { total: 5000, offset, obj: Array.from({ length: 200 }, (_, i) => ({ cm_artist: offset + i })) } },
      rateLimit: { limit: null, remaining: null, resetAt: null },
      httpCalls: 1,
      authHttpCalls: 0,
    };
  },
  rateLimit: () => ({ limit: null, remaining: null, resetAt: null }),
};

test("the pilot never exceeds 35 pages, and running it again buys nothing", async () => {
  assert.equal(CHARTMETRIC_DISCOVERY_PILOT_BUDGET, 35);
  assert.equal(new Set(CHARTMETRIC_DISCOVERY_PILOT_QUERIES.map((q) => q.id)).size, CHARTMETRIC_DISCOVERY_PILOT_QUERIES.length);
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 40 });
  const options = { store, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true" }, transport: fullPage, runId: "test" };
  const first = await runChartmetricDiscoveryPilot(options);
  assert.equal(first.executions.length, 35);
  assert.equal(first.creditsCharged, 35);
  assert.equal(first.stoppedBecause, "PILOT_BUDGET_REACHED");
  assert.deepEqual(first.executions.slice(0, 3).map((e) => [e.queryId, e.offset]), [
    ["indie-rock-developing", 0], ["indie-rock-developing", 200], ["indie-rock-undiscovered", 200],
  ]);
  const again = await runChartmetricDiscoveryPilot(options);
  assert.equal(again.creditsCharged, 0);
  assert.equal(again.rows, first.rows);
});

test("the pilot stops at the first request that does not complete", async () => {
  const receipt = await runChartmetricDiscoveryPilot({
    store: new InMemoryChartmetricBrokerStore(null),
    env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true" },
    transport: fullPage,
    runId: "test",
  });
  assert.equal(receipt.stoppedBecause, "REQUEST_NOT_COMPLETED");
  assert.equal(receipt.executions.length, 1);
  assert.equal(receipt.creditsCharged, 0);
  assert.equal(receipt.executions[0]?.reasonCode, "CHARTMETRIC_ALLOWANCE_INACTIVE");
});

test("each programme spends only its own allowance", async () => {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.role() returns text language sql as $$ select current_setting('request.jwt.claim.role', true) $$;
  `);
  for (const name of [
    "20261202180000_aire_shared_chartmetric_broker",
    "20261204090000_aire_chartmetric_replay_scope_binding",
    "20261213180000_aire_chartmetric_programme_allowances",
  ]) await db.exec(`begin; ${readFileSync(`supabase/migrations/${name}.sql`, "utf8")}; commit;`);
  await db.query("select set_config('request.jwt.claim.role', 'service_role', false)");

  const reserve = async (originatingProduct: string, isolationScope: string) => {
    const result = await db.query<{ r: { state: string; reason?: string; allowanceId?: string } }>(
      "select public.reserve_aire_chartmetric_request($1::jsonb) as r",
      [JSON.stringify({
        idempotencyKey: randomUUID(), cacheKeySha256: randomUUID().replaceAll("-", "").repeat(2), isolationScope,
        originatingProduct, tenantScopeId: null, intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
        operation: "ARTIST_CM_STATS", creditsRequested: 1, maxAgeHours: 168, allowReserveLive: true,
      })],
    );
    return result.rows[0]!.r;
  };
  const allowance = (id: string, programme: string) => db.query(
    `insert into public.aire_chartmetric_allowance (allowance_id, enabled, max_credits, programme, updated_by) values ($1, true, 1, $2, 'test')`,
    [id, programme],
  );

  await allowance("discovery", "MUSIC_DISCOVERY");
  assert.equal((await reserve("artist_career_platform", "PRIVATE_TENANT:artist_career_platform:a")).reason, "ALLOWANCE_INACTIVE");
  assert.equal((await reserve("ai_revenue_engine", "SHARED_INTERNAL")).allowanceId, "discovery");
  assert.equal((await reserve("prestige_intelligence", "SHARED_INTERNAL")).reason, "CREDITS_EXHAUSTED");
  await allowance("artist-os", "ARTIST_OS");
  assert.equal((await reserve("artist_career_platform", "PRIVATE_TENANT:artist_career_platform:a")).allowanceId, "artist-os");
  await assert.rejects(allowance("second-discovery", "MUSIC_DISCOVERY"), /one_enabled_allowance_per_programme/);
  const status = await db.query<{ r: { allowance: { allowanceId: string } } }>("select public.read_aire_chartmetric_budget_status() as r");
  assert.equal(status.rows[0]!.r.allowance.allowanceId, "discovery");
  await db.close();
});
