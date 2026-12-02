import assert from "node:assert/strict";
import test from "node:test";
import {
  CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS,
  type ChartmetricPilotResult,
} from "../src/nexus/chartmetric/pilot.ts";
import {
  buildNexusEnvelope,
} from "../src/nexus/transport.ts";
import {
  defaultOneOffAllowance,
  FileChartmetricPilotStore,
} from "../src/nexus/chartmetric/file-store.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executeChartmetricCostPilotProbes,
  handleChartmetricPilotOperatorRequest,
  qualifyChartmetricCostPilotExecution,
} from "../src/nexus/chartmetric/pilot-runner.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";

const NOW_ISO = "2026-12-02T21:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function plan(overrides: Partial<ChartmetricPilotResult> = {}): ChartmetricPilotResult {
  const page = {
    receiptId: "receipt-andy-summary",
    requestId: "11111111-1111-4111-8111-111111111111",
    idempotencyKey: "22222222-2222-4222-8222-222222222222",
    correlationId: "33333333-3333-4333-8333-333333333333",
    originatingProduct: "artist_career_platform" as const,
    subjectId: "andy-cortes",
    subjectRole: "PRIVATE_ARTIST" as const,
    canonicalArtistId: "andy-cortes",
    chartmetricArtistId: "5712820",
    verifiedArtistEvidenceRef: "evidence:andy",
    recipientId: "andy-private-recipient",
    recipientEntitlementEvidenceRef: "custodian:andy-private",
    tenantId: "acp-andy-private",
    persistenceTarget: "ACP_PRIVATE_ARTIST" as const,
    endpointId: "artist-cm-stats",
    windowId: "summary",
    window: { windowId: "summary", startInclusive: NOW_ISO, endExclusive: "2026-12-03T21:00:00.000Z" },
    operation: "ARTIST_CM_STATS" as const,
    endpointFamily: "ARTIST_CM_STATS" as const,
    endpointExecution: "BROKER_SHAPE_QUALIFIED" as const,
    endpointEvidenceRef: "adopted:cm-stats",
    selectedItemRef: null,
    endpointPath: "/api/artist/5712820/cmStats",
    queryParams: {},
    brokerParams: { chartmetricArtistId: "5712820", limit: 1, offset: 0 },
    pageIndex: 0,
    continuation: { offset: 0 },
    tariff: {
      tariffId: "cm-stats-confirmed",
      tier: "STANDARD" as const,
      credits: 1,
      costMicroUsd: 10_000,
      entitlementEvidenceRef: "custodian:cm-stats-entitlement",
      tariffEvidenceRef: "custodian:cm-stats-1-credit",
      rateBasis: "PROVIDER_CONFIRMED" as const,
      entitlementStatus: "CONFIRMED" as const,
      conditional: false,
    },
    profile: {
      profileId: "acp224-canary",
      profileVersion: "1",
      artistManagementPolicyId: "artist-management",
      providerPlanEvidenceRef: "custodian:plan",
    },
    reuse: {
      scope: "PRIVATE_TENANT:artist_career_platform:acp-andy-private",
      cacheKeySha256: "a".repeat(64),
      coalescedWith: [],
      creditsAvoided: 0,
      crossSubjectReuseAllowed: false as const,
    },
    execution: "PLANNED_DORMANT_NO_NETWORK" as const,
  };
  return {
    contractVersion: "aire.chartmetric-cost-pilot-result.v1",
    pilotId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    correlationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    profile: { profileId: "acp224-canary", profileVersion: "1", artistManagementPolicyId: "artist-management" },
    status: "PLANNED_DORMANT_NO_NETWORK",
    networkCalls: 0,
    schedulesEnabled: 0,
    providerWrites: 0,
    createdAt: NOW_ISO,
    totals: {
      subjects: 2,
      windows: 1,
      plannedPages: 1,
      uniqueRequests: 1,
      coalescedRequests: 0,
      endpointCredits: 1,
      tokenExchangeCredits: 0,
      maxCredits: 1,
      maxCostMicroUsd: 10_000,
      creditsAvoidedByReuse: 0,
    },
    bySubject: [{
      subjectId: "andy-cortes",
      role: "PRIVATE_ARTIST",
      originatingProduct: "artist_career_platform",
      pages: 1,
      uniqueRequests: 1,
      credits: 1,
      costMicroUsd: 10_000,
      recipientEntitlementStatus: "CONFIRMED",
      liveQualified: false,
      holdReasons: ["DORMANT_LOCAL_EVIDENCE_ONLY", "LIVE_PROVIDER_EXECUTION_NOT_ADOPTED"],
    }],
    byProduct: [{ originatingProduct: "artist_career_platform", pages: 1, uniqueRequests: 1, credits: 1, costMicroUsd: 10_000 }],
    accounting: {
      billingMode: "PREPAID_CREDITS",
      providerPlanEvidenceRef: "custodian:plan",
      observedAt: NOW_ISO,
      tokenExchange: {
        tariffEvidenceRef: "owner:token-tariff-not-required-zero-exchanges",
        rateBasis: "PROVIDER_CONFIRMED",
        creditsPerExchange: 0,
        costPerCreditMicroUsd: 0,
        maxExchanges: 1,
      },
      maxCredits: 1,
      maxCostMicroUsd: 10_000,
    },
    requestedBy: { actorType: "OPERATOR", actorId: "aire-operator" },
    pages: [page],
    constraints: {
      windowsNonOverlapping: true,
      privateTenantIsolation: true,
      benchmarkWorkspacePersistence: false,
      publicOrRedistributableWrite: false,
      liveExecution: false,
    },
    ...overrides,
  };
}

const attestations = {
  adoptionEvidenceRef: "atlas:checked-admission-and-runtime-path",
  providerStatusEvidenceRef: "owner:direct-account-product-licence-clear-2026-12-02T20:56:00Z",
  tariffAttestationRef: "custodian:cm-stats-1-credit",
  recipientAttestationRefs: { "andy-cortes": "custodian:andy-private-recipient" },
  operatorId: "aire-pilot-operator",
  observedAt: NOW_ISO,
};
const recipientBindings = JSON.stringify({
  "andy-cortes": { tenantId: "acp-andy-private", recipientId: "andy-private-recipient" },
});

test("qualifies the one-page canary without claiming live execution", () => {
  const qualified = qualifyChartmetricCostPilotExecution(plan(), attestations);
  assert.equal(qualified.pages.length, 1);
  assert.equal(qualified.combinedCredits, 2);
  assert.deepEqual(qualified.held, []);
});

test("stays pre-network when pilot execution is false or runtime switch is disabled", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 220 });
  const result = await executeChartmetricCostPilotProbes(plan(), {
    attestations,
    execute: true,
    options: { store, env: { CHARTMETRIC_REFRESH_TOKEN: "unused-test" }, now: () => NOW_MS },
  });
  assert.equal(result.status, "QUALIFIED_DORMANT");
  assert.equal(result.reasonCode, "PILOT_LIVE_SWITCH_DISABLED");
  assert.equal(result.networkCalls, 0);
  assert.equal(result.creditsCharged, 0);
});

test("durably charges an unknown auth failure once and stops before replay", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 220 });
  const fetcher: typeof fetch = async (input) => String(input).endsWith("/api/token")
    ? new Response(JSON.stringify({ error: "temporary" }), { status: 500 })
    : new Response(JSON.stringify({}), { status: 500 });
  const result = await executeChartmetricCostPilotProbes(plan(), {
    attestations,
    execute: true,
    options: {
      store,
      env: {
        AIRE_CHARTMETRIC_LIVE_ENABLED: "true",
        AIRE_CHARTMETRIC_PILOT_LIVE_ENABLED: "true",
        AIRE_CHARTMETRIC_PILOT_RECIPIENTS: recipientBindings,
        CHARTMETRIC_REFRESH_TOKEN: "test",
      },
      fetcher,
      now: () => NOW_MS,
    },
  });
  assert.equal(result.status, "STOPPED");
  assert.equal(result.creditsCharged, 1);
  assert.equal(result.creditsConservativelyAccounted, 1);
  assert.equal(result.remainingApprovedCredits, 219);
  const authRows = store.getLedgerSnapshot().filter((row) => row.idempotencyKey.endsWith(":auth:v1"));
  assert.equal(authRows.length, 1);
  assert.equal(authRows[0]?.state, "FAILED");
  assert.equal(authRows[0]?.creditsCharged, 1);
});

test("denies before network when deployed runtime credential evidence is absent", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 220 });
  const result = await executeChartmetricCostPilotProbes(plan(), {
    attestations,
    execute: true,
    options: {
      store,
      env: {
        AIRE_CHARTMETRIC_LIVE_ENABLED: "false",
        AIRE_CHARTMETRIC_PILOT_LIVE_ENABLED: "true",
        AIRE_CHARTMETRIC_PILOT_RECIPIENTS: recipientBindings,
      },
      now: () => NOW_MS,
    },
  });
  assert.equal(result.status, "DENIED_PRE_NETWORK");
  assert.equal(result.reasonCode, "CHARTMETRIC_RUNTIME_CREDENTIAL_NOT_CONFIGURED");
  assert.equal(result.networkCalls, 0);
});

test("enforces the 220 combined approved cap and rejects replay results without continuing", async () => {
  const over = plan();
  over.totals.maxCredits = CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS + 1;
  assert.throws(() => qualifyChartmetricCostPilotExecution(over, attestations), /COMBINED_220_CAP_EXCEEDED/);

  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 220 });
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    return url.endsWith("/api/token")
      ? new Response(JSON.stringify({ token: "ephemeral-test-token", expires_in: 3600 }), { status: 200 })
      : new Response(JSON.stringify({ obj: { cm_artist: 5712820 } }), {
        status: 200,
        headers: { "x-ratelimit-remaining": "999" },
      });
  };
  const result = await executeChartmetricCostPilotProbes(plan(), {
    attestations,
    execute: true,
    options: {
      store,
      env: {
        AIRE_CHARTMETRIC_LIVE_ENABLED: "true",
        AIRE_CHARTMETRIC_PILOT_LIVE_ENABLED: "true",
        AIRE_CHARTMETRIC_PILOT_RECIPIENTS: recipientBindings,
        CHARTMETRIC_REFRESH_TOKEN: "test",
      },
      fetcher,
      now: () => NOW_MS,
    },
  });
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.networkCalls, 2);
  assert.equal(result.creditsCharged, 1);
  assert.equal(result.remainingApprovedCredits, 219);
  assert.equal(store.getLedgerSnapshot().filter((row) => row.state === "CONSUMED").length, 2);
  assert.equal(store.getLedgerSnapshot().filter((row) => row.creditsCharged > 0).length, 1);
});

test("denies a signed canary when runtime recipient aliases do not bind the planned private context", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 220 });
  const result = await executeChartmetricCostPilotProbes(plan(), {
    attestations,
    execute: true,
    options: {
      store,
      env: {
        AIRE_CHARTMETRIC_LIVE_ENABLED: "true",
        AIRE_CHARTMETRIC_PILOT_LIVE_ENABLED: "true",
        AIRE_CHARTMETRIC_PILOT_RECIPIENTS: JSON.stringify({
          "andy-cortes": { tenantId: "wrong-private-context", recipientId: "wrong-recipient" },
        }),
        CHARTMETRIC_REFRESH_TOKEN: "test",
      },
      now: () => NOW_MS,
    },
  });
  assert.equal(result.status, "DENIED_PRE_NETWORK");
  assert.equal(result.reasonCode, "CHARTMETRIC_PILOT_RECIPIENT_BINDING_MISMATCH");
  assert.equal(result.networkCalls, 0);
});

test("signed operator route remains zero-network when the separate pilot switch is off", async () => {
  const store = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 220 });
  const timestamp = String(Math.floor(NOW_MS / 1000));
  const payload = { plan: plan(), attestations };
  const envelope = buildNexusEnvelope(payload, "operator-test-secret", timestamp);
  const response = await handleChartmetricPilotOperatorRequest(
    new Request("https://aire.example/api/integrations/nexus/chartmetric/pilot/operator", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nexus-timestamp": envelope.timestamp,
        "x-nexus-signature": envelope.signature,
      },
      body: envelope.body,
    }),
    {
      secret: "operator-test-secret",
      plan: (input) => plan(input.plan as ChartmetricPilotResult),
      execute: false,
      options: { store, env: {}, now: () => NOW_MS },
    },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "QUALIFIED_DORMANT");
  assert.equal(body.networkCalls, 0);
  assert.equal(body.creditsCharged, 0);
});

test("local one-off file store atomically reserves, settles and survives reopen within 220", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aire-chartmetric-oneoff-"));
  try {
    const store = new FileChartmetricPilotStore(dir, defaultOneOffAllowance(NOW_ISO));
    const release = store.acquireLease({ operatorId: "local-test", nowIso: NOW_ISO, expiresAt: "2026-12-02T22:00:00.000Z" });
    const reserved = await store.reserve({
      idempotencyKey: "local-auth-v1",
      cacheKeySha256: "b".repeat(64),
      isolationScope: "PRIVATE_TENANT:ai_revenue_engine:pilot",
      originatingProduct: "ai_revenue_engine",
      tenantScopeId: "pilot",
      intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
      operation: "PILOT_AUTH_TOKEN_EXCHANGE",
      creditsRequested: 1,
      maxAgeHours: 1,
      allowReserveLive: true,
      nowIso: NOW_ISO,
    });
    assert.equal(reserved.state, "RESERVED");
    if (reserved.state !== "RESERVED") return;
    await store.settle({
      reservationId: reserved.reservationId,
      outcome: "CONSUMED",
      creditsCharged: 1,
      costMicroUsd: 10_000,
      errorCode: null,
      nowIso: NOW_ISO,
    });
    release();
    const reopened = new FileChartmetricPilotStore(dir, defaultOneOffAllowance(NOW_ISO));
    const release2 = reopened.acquireLease({ operatorId: "local-test", nowIso: NOW_ISO, expiresAt: "2026-12-02T22:00:00.000Z" });
    const status = await reopened.readStatus(NOW_ISO);
    assert.equal(status.allowance.creditsConsumed, 1);
    assert.equal(status.allowance.creditsRemaining, 219);
    const replay = await reopened.reserve({
      idempotencyKey: "local-auth-v1",
      cacheKeySha256: "b".repeat(64),
      isolationScope: "PRIVATE_TENANT:ai_revenue_engine:pilot",
      originatingProduct: "ai_revenue_engine",
      tenantScopeId: "pilot",
      intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
      operation: "PILOT_AUTH_TOKEN_EXCHANGE",
      creditsRequested: 1,
      maxAgeHours: 1,
      allowReserveLive: true,
      nowIso: NOW_ISO,
    });
    assert.equal(replay.state, "REPLAYED");
    release2();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
