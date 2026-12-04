import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildNexusEnvelope, nexusSignatureFor } from "../src/nexus/transport.ts";
import { CHARTMETRIC_BROKER_CONTRACTS, validateChartmetricBrokerRequest } from "../src/nexus/chartmetric/contracts.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import {
  executeChartmetricBrokerRequest,
  handleChartmetricBrokerHttpRequest,
  handleChartmetricStatusHttpRequest,
} from "../src/nexus/chartmetric/broker.ts";
import { loadChartmetricConsumerPrincipals } from "../src/nexus/chartmetric/consumers.ts";
import { executeDueChartmetricRefreshes } from "../src/nexus/chartmetric/scheduler.ts";

const NOW_ISO = "2026-12-04T09:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const TS = String(Math.floor(NOW_MS / 1000));
const LEGACY = "legacy-shared-nexus-secret-0123456789";
const PI = "pi-consumer-secret-0123456789abcdefghij";
const NEXUS = "nexus-consumer-secret-0123456789abcdefg";
const ACP = "acp-consumer-secret-0123456789abcdefghi";
const ENV = {
  NEXUS_HMAC_SECRET: LEGACY,
  AIRE_CHARTMETRIC_PI_HMAC_SECRET: PI,
  AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET: NEXUS,
  AIRE_CHARTMETRIC_ACP_HMAC_SECRET: ACP,
  AIRE_CHARTMETRIC_ACP_TENANT_IDS: "tenant-a",
};

function piRequest(overrides: Record<string, unknown> = {}) {
  return {
    contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
    requestId: randomUUID(),
    idempotencyKey: randomUUID(),
    correlationId: randomUUID(),
    originatingProduct: "prestige_intelligence",
    intendedUse: "DERIVED_OUTPUT_INPUT",
    licenceConfirmed: true,
    tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null },
    operation: "ARTIST_CM_STATS",
    params: { chartmetricArtistId: "5712820" },
    cachePolicy: { maxAgeHours: 168, allowCachedReadWhenLiveDisabled: true },
    gates: { discoveryTariffApproved: false, statPathConfirmed: false },
    requestedBy: { actorType: "PRODUCT", actorId: "pi-acceptance" },
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function acpRequest(tenantId: string, overrides: Record<string, unknown> = {}) {
  return piRequest({
    originatingProduct: "artist_career_platform",
    intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
    tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId },
    ...overrides,
  });
}

function seed(store: InMemoryChartmetricBrokerStore, payload: Record<string, unknown>, marker: string) {
  const validated = validateChartmetricBrokerRequest(payload);
  store.seedCacheEntry({
    cacheKeySha256: validated.cacheKeySha256,
    isolationScope: validated.isolationScope,
    operation: "ARTIST_CM_STATS",
    payload: { obj: { marker } },
    rights: validated.rights,
    observedAt: "2026-12-04T08:00:00.000Z",
    expiresAt: "2026-12-10T08:00:00.000Z",
    originatingProduct: validated.request.originatingProduct,
    tenantScopeId: validated.request.tenantScope.tenantId,
    creditsCharged: 1,
  });
}

function countingFetch() {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return new Response("{}", { status: 500 });
  };
  return { fetcher, calls: () => calls };
}

async function post(store: InMemoryChartmetricBrokerStore, payload: Record<string, unknown>, secret: string, env: Record<string, string> = ENV, fetcher?: typeof fetch) {
  const envelope = buildNexusEnvelope(payload, secret, TS);
  const response = await handleChartmetricBrokerHttpRequest(
    new Request("https://aire.example/api/integrations/nexus/chartmetric", {
      method: "POST",
      headers: { "content-type": "application/json", "x-nexus-timestamp": TS, "x-nexus-signature": envelope.signature },
      body: envelope.body,
    }),
    { secret: env.NEXUS_HMAC_SECRET ?? "", store, env, now: () => NOW_MS, fetcher },
  );
  return { status: response.status, body: await response.json() };
}

test("PI principal reads the SHARED_INTERNAL cache at zero credits and is cache-only on a miss", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 10 });
  seed(store, piRequest({ originatingProduct: "prestige_nexus", intendedUse: "INTERNAL_RESEARCH_ANALYSIS" }), "shared-observation");
  const net = countingFetch();

  const hit = await post(store, piRequest(), PI);
  assert.equal(hit.status, 200);
  assert.equal(hit.body.status, "CACHED");
  assert.equal(hit.body.payload.obj.marker, "shared-observation");
  assert.equal(hit.body.usage.creditsCharged, 0);

  // Even with the global live switch and a credential, PI cannot spend credits by default.
  const liveEnv = { ...ENV, AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "refresh-token-never-used" };
  const miss = await post(store, piRequest({ params: { chartmetricArtistId: "1" } }), PI, liveEnv, net.fetcher);
  assert.equal(miss.status, 409);
  assert.equal(miss.body.reasonCode, "CHARTMETRIC_CONSUMER_CACHE_ONLY");
  assert.equal(miss.body.usage.creditsReserved, 0);
  assert.equal(net.calls(), 0);
  assert.equal(store.getLedgerSnapshot().length, 0);
});

test("unauthorised callers are refused: unsigned, wrong secret, legacy shared secret and expired timestamp", async () => {
  const store = new InMemoryChartmetricBrokerStore();
  const unsigned = await handleChartmetricBrokerHttpRequest(
    new Request("https://aire.example/api/integrations/nexus/chartmetric", { method: "POST", body: JSON.stringify({ payload: piRequest() }) }),
    { secret: LEGACY, store, env: ENV, now: () => NOW_MS },
  );
  assert.equal(unsigned.status, 401);

  const wrong = await post(store, piRequest(), "attacker-secret-0123456789abcdefghijklmn");
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, "NEXUS_SIGNATURE_INVALID");

  const legacy = await post(store, piRequest(), LEGACY);
  assert.equal(legacy.status, 403);
  assert.equal(legacy.body.code, "CHARTMETRIC_CONSUMER_PRINCIPAL_REQUIRED");

  const envelope = buildNexusEnvelope(piRequest(), PI, String(Math.floor(NOW_MS / 1000) - 3600));
  const expired = await handleChartmetricBrokerHttpRequest(
    new Request("https://aire.example/api/integrations/nexus/chartmetric", {
      method: "POST",
      headers: { "x-nexus-timestamp": String(Math.floor(NOW_MS / 1000) - 3600), "x-nexus-signature": envelope.signature },
      body: envelope.body,
    }),
    { secret: LEGACY, store, env: ENV, now: () => NOW_MS },
  );
  assert.equal(expired.status, 401);
});

test("a principal cannot claim another product, scope, use or tenant", async () => {
  const store = new InMemoryChartmetricBrokerStore();
  seed(store, acpRequest("tenant-a"), "tenant-a-private");

  const claimNexus = await post(store, piRequest({ originatingProduct: "prestige_nexus" }), PI);
  assert.equal(claimNexus.status, 403);
  assert.equal(claimNexus.body.code, "CHARTMETRIC_CONSUMER_PRODUCT_MISMATCH");

  const claimAcp = await post(store, acpRequest("tenant-a"), PI);
  assert.equal(claimAcp.status, 403);
  assert.equal(claimAcp.body.code, "CHARTMETRIC_CONSUMER_PRODUCT_MISMATCH");

  const privateScope = await post(store, piRequest({ tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId: "tenant-a" } }), PI);
  assert.equal(privateScope.status, 403);
  assert.equal(privateScope.body.code, "CHARTMETRIC_CONSUMER_SCOPE_FORBIDDEN");

  const acpShared = await post(store, piRequest({ originatingProduct: "artist_career_platform" }), ACP);
  assert.equal(acpShared.status, 403); // contract already forbids ACP outside a private tenant

  // Cross-tenant denial: ACP may only use its provisioned tenants.
  const crossTenant = await post(store, acpRequest("tenant-b"), ACP);
  assert.equal(crossTenant.status, 403);
  assert.equal(crossTenant.body.code, "CHARTMETRIC_CONSUMER_TENANT_FORBIDDEN");

  // The provisioned tenant reads only its own private entry.
  const own = await post(store, acpRequest("tenant-a"), ACP);
  assert.equal(own.status, 200);
  assert.equal(own.body.payload.obj.marker, "tenant-a-private");
  assert.equal(own.body.isolationScope, "PRIVATE_TENANT:artist_career_platform:tenant-a");

  // Shared consumers never see private payloads, even for the identical artist request.
  const nexus = await post(store, piRequest({ originatingProduct: "prestige_nexus", intendedUse: "INTERNAL_RESEARCH_ANALYSIS" }), NEXUS);
  assert.equal(nexus.status, 409);
  assert.equal(nexus.body.payload, null);
});

test("replayed idempotency keys stay bound to the original product, tenant and scope", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 5 });
  const transport = {
    async getJson() {
      return { ok: true as const, value: { obj: { marker: "tenant-a-live" } }, httpCalls: 1, authHttpCalls: 0, rateLimit: { remaining: 9, resetAt: null } };
    },
  };
  const key = randomUUID();
  const env = { ...ENV, AIRE_CHARTMETRIC_LIVE_ENABLED: "true", AIRE_CHARTMETRIC_ACP_TENANT_IDS: "tenant-a,tenant-b" };
  const principals = loadChartmetricConsumerPrincipals(env);
  assert.equal(principals.ok, true);
  const acp = principals.ok ? principals.principals.find((p) => p.product === "artist_career_platform")! : null;
  const live = { ...acp!, liveExecutionAllowed: true };

  const first = await executeChartmetricBrokerRequest(acpRequest("tenant-a", { idempotencyKey: key }), {
    store, env, transport: transport as never, now: () => NOW_MS, principal: live,
  });
  assert.equal(first.status, "COMPLETED");

  const sameScope = await executeChartmetricBrokerRequest(acpRequest("tenant-a", { idempotencyKey: key }), {
    store, env, transport: transport as never, now: () => NOW_MS, principal: live,
  });
  assert.equal(sameScope.status, "CACHED");
  assert.equal((sameScope.payload as { obj: { marker: string } }).obj.marker, "tenant-a-live");

  const otherTenant = await executeChartmetricBrokerRequest(acpRequest("tenant-b", { idempotencyKey: key }), {
    store, env, transport: transport as never, now: () => NOW_MS, principal: live,
  });
  assert.equal(otherTenant.status, "DENIED");
  assert.equal(otherTenant.reasonCode, "CHARTMETRIC_IDEMPOTENCY_KEY_REUSED");
  assert.equal(otherTenant.payload, null);

  // Through HTTP the PI principal reusing the key is denied without the private payload.
  const pi = await post(store, piRequest({ idempotencyKey: key }), PI, env);
  assert.equal(pi.status, 409);
  assert.equal(pi.body.reasonCode, "CHARTMETRIC_IDEMPOTENCY_KEY_REUSED");
  assert.equal(pi.body.payload, null);
  assert.equal(store.getLedgerSnapshot().length, 1);
});

test("consumer registry fails closed on short, duplicated or legacy-equal secrets", async () => {
  const store = new InMemoryChartmetricBrokerStore();
  for (const env of [
    { ...ENV, AIRE_CHARTMETRIC_PI_HMAC_SECRET: "short" },
    { ...ENV, AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET: PI },
    { ...ENV, AIRE_CHARTMETRIC_PI_HMAC_SECRET: LEGACY },
    { ...ENV, AIRE_CHARTMETRIC_ACP_TENANT_IDS: "tenant a" },
  ]) {
    const result = await post(store, piRequest(), PI, env);
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "CHARTMETRIC_CONSUMER_CONFIGURATION_INVALID");
  }
  // ACP without provisioned tenants can reach nothing.
  const noTenants = await post(store, acpRequest("tenant-a"), ACP, { ...ENV, AIRE_CHARTMETRIC_ACP_TENANT_IDS: "" });
  assert.equal(noTenants.status, 403);
});

test("aggregate status accepts a product principal or the legacy secret only", async () => {
  const store = new InMemoryChartmetricBrokerStore();
  const status = (secret: string) =>
    handleChartmetricStatusHttpRequest(
      new Request("https://aire.example/api/integrations/nexus/chartmetric/status", {
        headers: { "x-nexus-timestamp": TS, "x-nexus-signature": nexusSignatureFor(TS, "", secret) },
      }),
      { secret: LEGACY, store, env: ENV, now: () => NOW_MS },
    );
  assert.equal((await status(PI)).status, 200);
  assert.equal((await status(LEGACY)).status, 200);
  assert.equal((await status("attacker-secret-0123456789abcdefghijklmn")).status, 401);
});

test("scheduler refuses a schedule row whose stored scope does not match its product and tenant", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 5 });
  store.seedSchedule({
    scheduleId: "mislabelled-acp",
    originatingProduct: "artist_career_platform",
    tenantScopeId: "tenant-a",
    isolationScope: "SHARED_INTERNAL",
    intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
    operation: "ARTIST_CM_STATS",
    params: { chartmetricArtistId: "5712820" },
    cadenceHours: 168,
    enabled: true,
    lastRefreshedAt: null,
    nextDueAt: "2026-12-01T00:00:00.000Z",
    lastStatus: null,
  });
  const net = countingFetch();
  const summary = await executeDueChartmetricRefreshes({
    store,
    env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "x" },
    fetcher: net.fetcher,
    now: () => NOW_MS,
  });
  assert.equal(summary.plannedRequests, 0);
  assert.equal(summary.denied, 1);
  assert.equal(summary.results[0]?.reasonCode, "CHARTMETRIC_SCHEDULE_SCOPE_INVALID");
  assert.equal(net.calls(), 0);
  assert.equal(store.getLedgerSnapshot().length, 0);
});
