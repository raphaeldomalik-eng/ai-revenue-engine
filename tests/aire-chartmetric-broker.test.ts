import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildNexusEnvelope, nexusSignatureFor } from "../src/nexus/transport.ts";
import {
  CHARTMETRIC_BROKER_CONTRACTS,
  ChartmetricBrokerContractError,
  validateChartmetricBrokerRequest,
} from "../src/nexus/chartmetric/contracts.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import {
  executeChartmetricBrokerRequest,
  handleChartmetricBrokerHttpRequest,
  handleChartmetricStatusHttpRequest,
} from "../src/nexus/chartmetric/broker.ts";
import { createAireChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";
import { executeDueChartmetricRefreshes } from "../src/nexus/chartmetric/scheduler.ts";

const NOW_ISO = "2026-12-02T18:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const SECRET = "test-shared-hmac-secret-do-not-use-in-prod";

function makeRequest(overrides: Record<string, unknown> = {}) {
  return {
    contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
    requestId: randomUUID(),
    idempotencyKey: randomUUID(),
    correlationId: randomUUID(),
    originatingProduct: "prestige_nexus",
    intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
    licenceConfirmed: true,
    tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null },
    operation: "ARTIST_CM_STATS",
    params: { chartmetricArtistId: "5712820" },
    cachePolicy: { maxAgeHours: 168, allowCachedReadWhenLiveDisabled: true },
    gates: { discoveryTariffApproved: false, statPathConfirmed: false },
    requestedBy: { actorType: "SYSTEM", actorId: "nexus-test-runner" },
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function createStubChartmetricFetcher(options: { status?: number; failDataEndpoint?: boolean; failToken?: boolean } = {}) {
  let tokenCalls = 0;
  let dataCalls = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/token")) {
      tokenCalls += 1;
      if (options.failToken) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 401 });
      }
      return new Response(JSON.stringify({ token: "ephemeral-access-token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    dataCalls += 1;
    if (options.failDataEndpoint) {
      return new Response(JSON.stringify({ error: "upstream_error" }), {
        status: options.status ?? 500,
        headers: { "x-ratelimit-limit": "100", "x-ratelimit-remaining": "95" },
      });
    }
    return new Response(
      JSON.stringify({
        obj: {
          cm_artist: 5712820,
          sp_monthly_listeners: 12345,
          timestamp: NOW_ISO,
        },
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-limit": "100",
          "x-ratelimit-remaining": "99",
          "x-ratelimit-reset": String(Math.floor((NOW_MS + 60_000) / 1000)),
        },
      },
    );
  };
  return { fetcher, counts: () => ({ tokenCalls, dataCalls }) };
}

test("fails closed by default when AIRE_CHARTMETRIC_LIVE_ENABLED is not true (0 HTTP calls, 0 credits)", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 100 });
  const stub = createStubChartmetricFetcher();

  const result = await executeChartmetricBrokerRequest(makeRequest(), {
    store,
    env: { CHARTMETRIC_REFRESH_TOKEN: "present-but-live-closed" },
    fetcher: stub.fetcher,
    now: () => NOW_MS,
  });

  assert.equal(result.status, "DENIED");
  assert.equal(result.reasonCode, "CHARTMETRIC_LIVE_DISABLED");
  assert.equal(result.usage.creditsCharged, 0);
  assert.equal(result.usage.liveHttpCalls, 0);
  assert.deepEqual(stub.counts(), { tokenCalls: 0, dataCalls: 0 });
});

test("enforces 5 Nov 2026 Chartmetric licence prohibitions and fails closed before any cache/network touch", () => {
  assert.throws(
    () => validateChartmetricBrokerRequest(makeRequest({ licenceConfirmed: false })),
    (err: unknown) => err instanceof ChartmetricBrokerContractError && err.code === "CHARTMETRIC_LICENCE_CONFIRMATION_REQUIRED" && err.httpStatus === 403,
  );

  for (const [flag, expectedCode] of [
    ["publicStandaloneDisplay", "CHARTMETRIC_LICENCE_PUBLIC_RAW_DISPLAY_PROHIBITED"],
    ["redistributeToThirdParty", "CHARTMETRIC_LICENCE_REDISTRIBUTION_PROHIBITED"],
    ["exposeViaApiOrMcp", "CHARTMETRIC_LICENCE_API_OR_MCP_EXPOSURE_PROHIBITED"],
    ["trainThirdPartyAiModel", "CHARTMETRIC_LICENCE_AI_TRAINING_PROHIBITED"],
    ["bulkDatabaseClone", "CHARTMETRIC_LICENCE_BULK_CLONE_PROHIBITED"],
    ["resellOrChargeForAccess", "CHARTMETRIC_LICENCE_RESALE_PROHIBITED"],
  ] as const) {
    assert.throws(
      () => validateChartmetricBrokerRequest(makeRequest({ prohibitedUseFlags: { [flag]: true } })),
      (err: unknown) => err instanceof ChartmetricBrokerContractError && err.code === expectedCode && err.httpStatus === 403,
    );
  }
});

test("enforces strict Artist OS (ACP) private tenant isolation and never shares ACP cache across tenants or internal consumers", async () => {
  // ACP cannot request SHARED_INTERNAL
  assert.throws(
    () =>
      validateChartmetricBrokerRequest(
        makeRequest({
          originatingProduct: "artist_career_platform",
          intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
          tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null },
        }),
      ),
    (err: unknown) => err instanceof ChartmetricBrokerContractError && err.httpStatus === 403,
  );

  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 10 });
  const stub = createStubChartmetricFetcher();
  const env = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-refresh-token" };

  // 1. Andy Cortes private ACP fetch consumes 1 credit under PRIVATE_TENANT:artist_career_platform:andy-cortes
  const andyRes = await executeChartmetricBrokerRequest(
    makeRequest({
      originatingProduct: "artist_career_platform",
      intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
      tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId: "andy-cortes" },
    }),
    { store, env, fetcher: stub.fetcher, now: () => NOW_MS },
  );
  assert.equal(andyRes.status, "COMPLETED");
  assert.equal(andyRes.isolationScope, "PRIVATE_TENANT:artist_career_platform:andy-cortes");
  assert.equal(andyRes.usage.creditsCharged, 1);

  // 2. Different ACP tenant ("nova-vale") CANNOT read Andy's cached observation even when live is disabled
  const novaRes = await executeChartmetricBrokerRequest(
    makeRequest({
      originatingProduct: "artist_career_platform",
      intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
      tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId: "nova-vale" },
    }),
    { store, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "false" }, fetcher: stub.fetcher, now: () => NOW_MS },
  );
  assert.equal(novaRes.status, "DENIED");
  assert.equal(novaRes.payload, null);
  assert.equal(novaRes.cacheHit, false);

  // 3. Prestige Intelligence (SHARED_INTERNAL) CANNOT read Andy's private ACP cached observation
  const piRes = await executeChartmetricBrokerRequest(
    makeRequest({
      originatingProduct: "prestige_intelligence",
      intendedUse: "DERIVED_OUTPUT_INPUT",
      tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null },
    }),
    { store, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "false" }, fetcher: stub.fetcher, now: () => NOW_MS },
  );
  assert.equal(piRes.status, "DENIED");
  assert.equal(piRes.payload, null);
  assert.equal(piRes.cacheHit, false);
});

test("deduplicates shared internal observations across Nexus and Prestige Intelligence at 0 duplicate credits", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 5 });
  const stub = createStubChartmetricFetcher();
  const env = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-refresh-token" };

  const nexusResult = await executeChartmetricBrokerRequest(
    makeRequest({ originatingProduct: "prestige_nexus", intendedUse: "INTERNAL_RESEARCH_ANALYSIS" }),
    { store, env, fetcher: stub.fetcher, now: () => NOW_MS },
  );
  assert.equal(nexusResult.status, "COMPLETED");
  assert.equal(nexusResult.usage.creditsCharged, 1);
  assert.equal(nexusResult.usage.liveHttpCalls, 1);

  // Prestige Intelligence asks for the same artist with a brand new requestId/idempotencyKey -> 0 credits!
  // Works even if live execution is subsequently turned OFF (cache-first reuse).
  const piResult = await executeChartmetricBrokerRequest(
    makeRequest({ originatingProduct: "prestige_intelligence", intendedUse: "DERIVED_OUTPUT_INPUT" }),
    { store, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "false" }, fetcher: stub.fetcher, now: () => NOW_MS + 60_000 },
  );
  assert.equal(piResult.status, "CACHED");
  assert.equal(piResult.cacheHit, true);
  assert.equal(piResult.usage.creditsCharged, 0);
  assert.equal(piResult.usage.liveHttpCalls, 0);
  assert.deepEqual(stub.counts(), { tokenCalls: 1, dataCalls: 1 });
});

test("enforces tariff/stat-path gates and conservative vs pre-dispatch failure accounting", async () => {
  assert.throws(
    () =>
      validateChartmetricBrokerRequest(
        makeRequest({
          operation: "DISCOVERY_ARTIST_FILTER",
          params: { countryCode: "GB", limit: 25, offset: 0 },
          gates: { discoveryTariffApproved: false, statPathConfirmed: false },
        }),
      ),
    (err: unknown) => err instanceof ChartmetricBrokerContractError && err.code === "CHARTMETRIC_DISCOVERY_TARIFF_UNVERIFIED",
  );

  assert.throws(
    () =>
      validateChartmetricBrokerRequest(
        makeRequest({
          operation: "ARTIST_FAN_STAT",
          params: { chartmetricArtistId: "5712820", source: "spotify", field: "listeners" },
          gates: { discoveryTariffApproved: false, statPathConfirmed: false },
        }),
      ),
    (err: unknown) => err instanceof ChartmetricBrokerContractError && err.code === "CHARTMETRIC_STAT_PATH_UNCONFIRMED",
  );

  // Pre-dispatch token refusal releases reservation (0 credits charged)
  const storeA = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 2 });
  const failTokenStub = createStubChartmetricFetcher({ failToken: true });
  const resTokenFail = await executeChartmetricBrokerRequest(makeRequest(), {
    store: storeA,
    env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "bad-token" },
    fetcher: failTokenStub.fetcher,
    now: () => NOW_MS,
  });

  test("resolves documented catalogue, playlist, audience, chart, similar and track endpoints exactly", () => {
    const cases = [
      ["ARTIST_CATALOGUE_TRACKS", { chartmetricArtistId: "5712820", limit: 200, offset: 0 }, "/api/artist/5712820/tracks", 1],
      ["ARTIST_CATALOGUE_ALBUMS", { chartmetricArtistId: "5712820", limit: 100, offset: 0, sortColumn: "release_date" }, "/api/artist/5712820/albums", 1],
      ["ARTIST_TOP_TRACKS", { chartmetricArtistId: "5712820", source: "cm", limit: 5 }, "/api/artist/5712820/top-tracks/cm", 1],
      ["ARTIST_PLAYLISTS", { chartmetricArtistId: "5712820", platform: "spotify", status: "current", limit: 100, offset: 0, sortColumn: "followers", playlistKind: "editorial" }, "/api/artist/5712820/spotify/current/playlists", 2],
      ["ARTIST_AUDIENCE", { chartmetricArtistId: "5712820", source: "instagram", geoOnly: false }, "/api/artist/5712820/instagram-audience-stats", 2],
      ["ARTIST_AUDIENCE", { chartmetricArtistId: "5712820", source: "youtube_market_coverage", since: "2025-12-14", until: "2026-12-14", duration: "monthly" }, "/api/artist/5712820/market-coverage-views/youtube", 2],
      ["ARTIST_CHARTS", { chartmetricArtistId: "5712820", chartType: "applemusic_top", since: "2025-12-03", until: "2026-12-02" }, "/api/artist/5712820/applemusic_top/charts", 1],
      ["ARTIST_SIMILAR", { chartmetricArtistId: "5712820", audience: "high", genre: "medium", musicality: "medium", limit: 20, offset: 0 }, "/api/artist/5712820/similar-artists/by-configurations", 1],
      ["TRACK_DETAIL", { chartmetricTrackId: "12345", platform: "spotify", mode: "most-history", field: "streams", since: "2025-12-03", until: "2026-12-02" }, "/api/track/12345/spotify/stats/most-history", 1],
    ] as const;
    for (const [operation, params, path, credits] of cases) {
      const request = makeRequest({
        operation,
        params,
        gates: {
          discoveryTariffApproved: false,
          statPathConfirmed: false,
          premiumEntitlementConfirmed: operation === "ARTIST_PLAYLISTS" || operation === "ARTIST_AUDIENCE",
        },
      });
      const result = validateChartmetricBrokerRequest(request);
      assert.equal(result.endpoint.path, path);
      assert.equal(result.endpoint.estimatedCredits, credits);
    }
  });
  assert.equal(resTokenFail.status, "FAILED");
  assert.equal(resTokenFail.reasonCode, "CHARTMETRIC_AUTH_REVOKED");
  assert.equal(resTokenFail.usage.creditsCharged, 0);
  assert.equal((await storeA.readStatus(NOW_ISO)).allowance.creditsRemaining, 2);

  // Dispatched upstream 500 conservatively counts 1 credit so spend is never understated
  const storeB = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 2 });
  const failDataStub = createStubChartmetricFetcher({ failDataEndpoint: true, status: 500 });
  const resDataFail = await executeChartmetricBrokerRequest(makeRequest(), {
    store: storeB,
    env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "good-token" },
    fetcher: failDataStub.fetcher,
    now: () => NOW_MS,
  });
  assert.equal(resDataFail.status, "FAILED");
  assert.equal(resDataFail.usage.creditsCharged, 1);
  assert.equal((await storeB.readStatus(NOW_ISO)).allowance.creditsRemaining, 1);
});

test("central refresh scheduler coalesces duplicate shared schedules while preserving ACP private isolation", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 10 });
  const stub = createStubChartmetricFetcher();
  const env = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-refresh-token" };

  store.seedSchedule({
    scheduleId: "sched-nexus-5712820",
    originatingProduct: "prestige_nexus",
    tenantScopeId: null,
    isolationScope: "SHARED_INTERNAL",
    intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
    operation: "ARTIST_CM_STATS",
    params: { chartmetricArtistId: "5712820" },
    cadenceHours: 168,
    enabled: true,
    lastRefreshedAt: null,
    nextDueAt: "2026-12-02T17:00:00.000Z",
    lastStatus: null,
  });
  store.seedSchedule({
    scheduleId: "sched-pi-5712820",
    originatingProduct: "prestige_intelligence",
    tenantScopeId: null,
    isolationScope: "SHARED_INTERNAL",
    intendedUse: "DERIVED_OUTPUT_INPUT",
    operation: "ARTIST_CM_STATS",
    params: { chartmetricArtistId: "5712820" },
    cadenceHours: 168,
    enabled: true,
    lastRefreshedAt: null,
    nextDueAt: "2026-12-02T17:05:00.000Z",
    lastStatus: null,
  });
  store.seedSchedule({
    scheduleId: "sched-acp-andy-5712820",
    originatingProduct: "artist_career_platform",
    tenantScopeId: "andy-cortes",
    isolationScope: "PRIVATE_TENANT:artist_career_platform:andy-cortes",
    intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
    operation: "ARTIST_CM_STATS",
    params: { chartmetricArtistId: "5712820" },
    cadenceHours: 168,
    enabled: true,
    lastRefreshedAt: null,
    nextDueAt: "2026-12-02T17:10:00.000Z",
    lastStatus: null,
  });

  const summary = await executeDueChartmetricRefreshes({
    store,
    env,
    fetcher: stub.fetcher,
    now: () => NOW_MS,
  });

  assert.equal(summary.dueSchedules, 3);
  assert.equal(summary.plannedRequests, 2); // PI+Nexus coalesced to 1; ACP private kept separate
  assert.equal(summary.coalescedDuplicates, 1);
  assert.equal(summary.completed, 2);
  assert.equal(summary.creditsCharged, 2);
  assert.deepEqual(stub.counts(), { tokenCalls: 2, dataCalls: 2 }); // distinct broker executions
});

test("HMAC-signed broker and status HTTP handlers reject unsigned callers and never expose secrets", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: false, maxCredits: 488 });
  const ts = String(Math.floor(NOW_MS / 1000));

  // Unsigned status request rejected with 401
  const unsigned = await handleChartmetricStatusHttpRequest(
    new Request("https://aire.example/api/integrations/nexus/chartmetric/status", { method: "GET" }),
    { secret: SECRET, store, env: { CHARTMETRIC_REFRESH_TOKEN: "super-secret-value" }, now: () => NOW_MS },
  );
  assert.equal(unsigned.status, 401);

  // Signed status request succeeds and never leaks the token string
  const statusSig = nexusSignatureFor(ts, "", SECRET);
  const signedStatus = await handleChartmetricStatusHttpRequest(
    new Request("https://aire.example/api/integrations/nexus/chartmetric/status", {
      method: "GET",
      headers: { "x-nexus-timestamp": ts, "x-nexus-signature": statusSig },
    }),
    { secret: SECRET, store, env: { CHARTMETRIC_REFRESH_TOKEN: "super-secret-value" }, now: () => NOW_MS },
  );
  assert.equal(signedStatus.status, 200);
  const statusText = await signedStatus.text();
  assert.equal(statusText.includes("super-secret-value"), false);
  const statusJson = JSON.parse(statusText);
  assert.equal(statusJson.contractVersion, CHARTMETRIC_BROKER_CONTRACTS.STATUS);
  assert.equal(statusJson.credentialCustody.configured, true);
  assert.equal(statusJson.credentialCustody.liveEnabled, false);
  assert.equal(statusJson.allowance.creditsRemaining, 488);

  // The legacy shared secret authenticates but identifies no product: broker POST refuses it (403).
  const envPayload = makeRequest();
  const legacyEnvelope = buildNexusEnvelope(envPayload, SECRET, ts);
  const nexusSecret = "nexus-consumer-secret-0123456789abcdef";
  const brokerEnv = { CHARTMETRIC_REFRESH_TOKEN: "super-secret-value", NEXUS_HMAC_SECRET: SECRET, AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET: nexusSecret };
  const post = (body: string, signature: string) =>
    handleChartmetricBrokerHttpRequest(
      new Request("https://aire.example/api/integrations/nexus/chartmetric", {
        method: "POST",
        headers: { "content-type": "application/json", "x-nexus-timestamp": ts, "x-nexus-signature": signature },
        body,
      }),
      { secret: SECRET, store, env: brokerEnv, now: () => NOW_MS },
    );
  const legacyBroker = await post(legacyEnvelope.body, legacyEnvelope.signature);
  assert.equal(legacyBroker.status, 403);
  assert.equal((await legacyBroker.json()).code, "CHARTMETRIC_CONSUMER_PRINCIPAL_REQUIRED");

  // Signed by the Nexus principal, broker POST fails closed (HTTP 409) when AIRE_CHARTMETRIC_LIVE_ENABLED is false
  const envelope = buildNexusEnvelope(envPayload, nexusSecret, ts);
  const signedBroker = await post(envelope.body, envelope.signature);
  assert.equal(signedBroker.status, 409);
  const brokerBody = await signedBroker.json();
  assert.equal(brokerBody.reasonCode, "CHARTMETRIC_LIVE_DISABLED");
});

test("youtube_market_coverage validates params, enforces premium gate, and passes transport allow-list", async () => {
  assert.throws(
    () =>
      validateChartmetricBrokerRequest(
        makeRequest({
          operation: "ARTIST_AUDIENCE",
          params: { chartmetricArtistId: "12653520", source: "youtube_market_coverage" },
          gates: { discoveryTariffApproved: false, statPathConfirmed: false, premiumEntitlementConfirmed: false },
        }),
      ),
    (err: unknown) => err instanceof ChartmetricBrokerContractError && err.code === "CHARTMETRIC_PREMIUM_ENTITLEMENT_UNVERIFIED",
  );

  assert.throws(
    () =>
      validateChartmetricBrokerRequest(
        makeRequest({
          operation: "ARTIST_AUDIENCE",
          params: { chartmetricArtistId: "12653520", source: "youtube_market_coverage", duration: "hourly" },
          gates: { discoveryTariffApproved: false, statPathConfirmed: false, premiumEntitlementConfirmed: true },
        }),
      ),
    (err: unknown) => err instanceof ChartmetricBrokerContractError && err.code === "CHARTMETRIC_MARKET_COVERAGE_DURATION_INVALID",
  );

  const stub = createStubChartmetricFetcher();
  const transport = createAireChartmetricTransport({
    refreshToken: "test-refresh-token",
    fetcher: stub.fetcher,
    now: () => NOW_MS,
  });
  const okRes = await transport.getJson("/api/artist/12653520/market-coverage-views/youtube", {
    since: "2025-12-14",
    until: "2026-12-14",
  });
  assert.equal(okRes.ok, true);
});
