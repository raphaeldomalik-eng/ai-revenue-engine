import assert from "node:assert/strict";
import test from "node:test";
import { buildNexusEnvelope, nexusSignatureFor } from "../src/nexus/transport.ts";
import { handleChartmetricPilotPlanHttpRequest } from "../src/nexus/chartmetric/broker.ts";
import {
  CHARTMETRIC_PILOT_CONTRACTS,
  planChartmetricCostPilot,
} from "../src/nexus/chartmetric/pilot.ts";
import { ChartmetricBrokerContractError } from "../src/nexus/chartmetric/contracts.ts";

const NOW_ISO = "2026-12-02T19:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const SECRET = "test-shared-hmac-secret-do-not-use-in-prod";
const UUID_A = "11111111-1111-4111-8111-111111111111";

function pilotRequest() {
  return {
    contractVersion: CHARTMETRIC_PILOT_CONTRACTS.REQUEST,
    pilotId: UUID_A,
    correlationId: "22222222-2222-4222-8222-222222222222",
    profile: {
      profileId: "acp-artist-management-two-artist-v1",
      profileVersion: "1.0.0",
      artistManagementPolicyId: "artist-management-cost-pilot",
    },
    subjects: [
      {
        subjectId: "andy-cortes",
        role: "PRIVATE_ARTIST",
        originatingProduct: "artist_career_platform",
        canonicalArtistId: "nexus-artist-andy-cortes",
        chartmetricArtistId: "5712820",
        identityVerificationStatus: "VERIFIED",
        verifiedArtistEvidenceRef: "evidence:artist:andy-cortes:chartmetric:5712820",
        recipient: {
          tenantId: "acp-andy-cortes-private",
          recipientId: "recipient:andy-management",
          entitlementStatus: "CONFIRMED",
          confirmationBasis: "AUTHORISED_RECIPIENT",
          entitlementEvidenceRef: "entitlement:acp:andy-management:artistos-private",
        },
        persistenceTarget: "ACP_PRIVATE_ARTIST",
      },
      {
        subjectId: "the-reytons-benchmark",
        role: "DETACHED_BENCHMARK",
        originatingProduct: "artist_career_platform",
        canonicalArtistId: "nexus-artist-the-reytons",
        chartmetricArtistId: "689251",
        identityVerificationStatus: "VERIFIED",
        verifiedArtistEvidenceRef: "evidence:artist:the-reytons:chartmetric:689251",
        recipient: {
          tenantId: "acp-benchmark-the-reytons",
          recipientId: "recipient:artist-management-benchmark",
          entitlementStatus: "CONFIRMED",
          confirmationBasis: "AUTHORISED_RECIPIENT",
          entitlementEvidenceRef: "entitlement:acp:benchmark:artist-management",
        },
        persistenceTarget: "DETACHED_BENCHMARK_ONLY",
      },
    ],
    endpoints: [
      {
        endpointId: "spotify-listeners-history",
        family: "ARTIST_FAN_HISTORY",
        operation: "ARTIST_FAN_STAT",
        params: { source: "spotify", field: "listeners" },
        windows: [
          { windowId: "2025-h1", startInclusive: "2025-01-01T00:00:00.000Z", endExclusive: "2025-07-01T00:00:00.000Z" },
          { windowId: "2025-h2", startInclusive: "2025-07-01T00:00:00.000Z", endExclusive: "2026-01-01T00:00:00.000Z" },
        ],
        pagination: { mode: "OFFSET", limit: 100, maxPages: 2 },
        tariff: {
          tariffId: "artist-fan-stat-standard-2026-12-02",
          tier: "STANDARD",
          creditsPerRequest: 1,
          costPerCreditMicroUsd: 10_000,
          entitlementEvidenceRef: "entitlement:provider:standard-fan-stat",
          tariffEvidenceRef: "tariff:chartmetric:api-usage:2026-12-02",
          rateBasis: "PROVIDER_CONFIRMED",
          premiumEntitlementConfirmed: false,
          confirmedAt: "2026-12-02T18:00:00.000Z",
        },
      },
      {
        endpointId: "audience-summary",
        family: "ARTIST_CM_STATS",
        operation: "ARTIST_CM_STATS",
        params: {},
        windows: [
          { windowId: "summary-2025", startInclusive: "2025-01-01T00:00:00.000Z", endExclusive: "2026-01-01T00:00:00.000Z" },
        ],
        pagination: { mode: "OFFSET", limit: 1, maxPages: 1 },
        tariff: {
          tariffId: "cm-stats-standard-2026-12-02",
          tier: "STANDARD",
          creditsPerRequest: 1,
          costPerCreditMicroUsd: 10_000,
          entitlementEvidenceRef: "entitlement:provider:standard-cm-stats",
          tariffEvidenceRef: "tariff:chartmetric:api-usage:2026-12-02",
          rateBasis: "PUBLISHED_GUIDE",
          premiumEntitlementConfirmed: false,
          confirmedAt: "2026-12-02T18:00:00.000Z",
        },
      },
    ],
    accounting: {
      billingMode: "PREPAID_CREDITS",
      providerPlanEvidenceRef: "provider-plan:chartmetric:2026-12-02:redacted",
      observedAt: "2026-12-02T18:00:00.000Z",
      tokenExchange: {
        tariffEvidenceRef: "tariff:chartmetric:token:2026-12-02",
        creditsPerExchange: 1,
        costPerCreditMicroUsd: 10_000,
        maxExchanges: 2,
      },
      maxCredits: 20,
      maxCostMicroUsd: 200_000,
    },
    requestedBy: { actorType: "OPERATOR", actorId: "atlas:acp-224" },
    createdAt: NOW_ISO,
  };
}

test("plans two isolated artist contexts with windows, page bounds, tariff attribution and zero network use", () => {
  const result = planChartmetricCostPilot(pilotRequest(), { now: () => NOW_MS });
  assert.equal(result.status, "PLANNED_DORMANT_NO_NETWORK");
  assert.equal(result.networkCalls, 0);
  assert.equal(result.schedulesEnabled, 0);
  assert.equal(result.providerWrites, 0);
  assert.equal(result.totals.subjects, 2);
  assert.equal(result.totals.windows, 3);
  assert.equal(result.totals.plannedPages, 10);
  assert.equal(result.totals.uniqueRequests, 10);
  assert.equal(result.totals.endpointCredits, 10);
  assert.equal(result.totals.tokenExchangeCredits, 2);
  assert.equal(result.totals.maxCredits, 12);
  assert.equal(result.bySubject.length, 2);
  assert.deepEqual(result.bySubject.map((row) => row.role), ["PRIVATE_ARTIST", "DETACHED_BENCHMARK"]);
  assert.equal(result.byProduct[0]?.originatingProduct, "artist_career_platform");
  const scopes = new Set(result.pages.map((page) => page.reuse.scope));
  assert.deepEqual([...scopes], [
    "PRIVATE_TENANT:artist_career_platform:acp-andy-cortes-private",
    "PRIVATE_TENANT:artist_career_platform:acp-benchmark-the-reytons",
  ]);
  assert.equal(result.pages.every((page) => page.execution === "PLANNED_DORMANT_NO_NETWORK"), true);
  assert.equal(result.pages.every((page) => page.reuse.crossSubjectReuseAllowed === false), true);
  assert.equal(result.pages.every((page) => page.verifiedArtistEvidenceRef && page.recipientEntitlementEvidenceRef && page.profile.artistManagementPolicyId), true);
  assert.equal(result.pages.some((page) => page.windowId === "2025-h1" && page.pageIndex === 1 && page.continuation && "offset" in page.continuation && page.continuation.offset === 100), true);
});

test("rejects overlapping windows, premium without entitlement, cross-role context reuse and over-cap plans", () => {
  const overlapping = pilotRequest();
  overlapping.endpoints[0]!.windows = [
    { windowId: "w1", startInclusive: "2025-01-01T00:00:00.000Z", endExclusive: "2025-07-01T00:00:00.000Z" },
    { windowId: "w2", startInclusive: "2025-06-01T00:00:00.000Z", endExclusive: "2025-08-01T00:00:00.000Z" },
  ];
  assert.throws(
    () => planChartmetricCostPilot(overlapping),
    (error: unknown) => error instanceof ChartmetricBrokerContractError && error.code === "CHARTMETRIC_PILOT_WINDOWS_OVERLAP",
  );

  const premium = pilotRequest();
  premium.endpoints[0]!.tariff.tier = "PREMIUM";
  premium.endpoints[0]!.tariff.rateBasis = "PROVIDER_CONFIRMED";
  assert.throws(
    () => planChartmetricCostPilot(premium),
    (error: unknown) => error instanceof ChartmetricBrokerContractError && error.code === "CHARTMETRIC_PILOT_PREMIUM_ENTITLEMENT_REQUIRED",
  );

  const sameTenant = pilotRequest();
  sameTenant.subjects[1]!.recipient.tenantId = sameTenant.subjects[0]!.recipient.tenantId;
  assert.throws(
    () => planChartmetricCostPilot(sameTenant),
    (error: unknown) => error instanceof ChartmetricBrokerContractError && error.code === "CHARTMETRIC_PILOT_CONTEXT_DUPLICATE",
  );

  const overCap = pilotRequest();
  overCap.accounting.maxCredits = 11;
  assert.throws(
    () => planChartmetricCostPilot(overCap),
    (error: unknown) => error instanceof ChartmetricBrokerContractError && error.code === "CHARTMETRIC_PILOT_COST_CAP_EXCEEDED",
  );
});

test("qualifies unsupported live endpoint families as explicit offline-only plan items", () => {
  const request = pilotRequest();
  request.endpoints.push({
    endpointId: "catalogue-tracks",
    family: "ARTIST_CATALOGUE_TRACKS",
    offlineEndpoint: {
      path: "/api/artist/{artistId}/tracks",
      endpointEvidenceRef: "ACP-224:published-catalogue-endpoint-guide",
    },
    params: {},
    windows: [
      { windowId: "catalogue-current", startInclusive: "2025-12-03T00:00:00.000Z", endExclusive: "2026-12-03T00:00:00.000Z" },
    ],
    pagination: { mode: "CURSOR", limit: 200, maxPages: 2, initialCursor: null, cursorFieldPath: "nextCursor" },
    tariff: {
      tariffId: "catalogue-standard-published",
      tier: "STANDARD",
      creditsPerRequest: 1,
      costPerCreditMicroUsd: 10_000,
      entitlementEvidenceRef: "UNVERIFIED:provider-entitlement",
      tariffEvidenceRef: "PUBLISHED_GUIDE:standard-rate",
      rateBasis: "PUBLISHED_GUIDE",
      premiumEntitlementConfirmed: false,
      confirmedAt: "2026-12-02T18:00:00.000Z",
    },
  } as never);
  const result = planChartmetricCostPilot(request, { now: () => NOW_MS });
  const offline = result.pages.filter((page) => page.endpointFamily === "ARTIST_CATALOGUE_TRACKS");
  assert.equal(offline.length, 4);
  assert.equal(offline.every((page) => page.endpointExecution === "OFFLINE_CONTRACT_ONLY"), true);
  assert.equal(offline.every((page) => page.operation === null), true);
  assert.equal(offline.every((page) => page.endpointPath.endsWith("/tracks")), true);
  assert.equal(offline.every((page) => page.tariff.conditional), true);
});

test("caps selected-track detail at 12 items for each of two base metrics", () => {
  const request = pilotRequest();
  request.accounting.maxCredits = 100;
  request.accounting.maxCostMicroUsd = 1_000_000;
  for (const metric of ["spotify_streams", "shazam_discovery"]) {
    request.endpoints.push({
      endpointId: `track-detail-${metric}`,
      family: "TRACK_DETAIL",
      offlineEndpoint: {
        path: `/api/track/{trackId}/${metric}`,
        endpointEvidenceRef: `ACP-224:published-track-detail:${metric}`,
      },
      params: { metric },
      selection: { kind: "SELECTED_TRACKS", maxItems: 12 },
      windows: [
        { windowId: "track-detail-365d", startInclusive: "2025-12-03T00:00:00.000Z", endExclusive: "2026-12-03T00:00:00.000Z" },
      ],
      pagination: { mode: "OFFSET", limit: 1, maxPages: 1 },
      tariff: {
        tariffId: `track-detail-${metric}-standard-published`,
        tier: "STANDARD",
        creditsPerRequest: 1,
        costPerCreditMicroUsd: 10_000,
        entitlementEvidenceRef: "UNVERIFIED:provider-entitlement",
        tariffEvidenceRef: "PUBLISHED_GUIDE:standard-rate",
        rateBasis: "PUBLISHED_GUIDE",
        premiumEntitlementConfirmed: false,
        confirmedAt: "2026-12-02T18:00:00.000Z",
      },
    } as never);
  }
  const result = planChartmetricCostPilot(request, { now: () => NOW_MS });
  const detail = result.pages.filter((page) => page.endpointFamily === "TRACK_DETAIL");
  assert.equal(detail.length, 48);
  assert.equal(new Set(detail.map((page) => `${page.subjectId}:${page.selectedItemRef}`)).size, 24);
  assert.equal(detail.every((page) => page.operation === null && page.endpointExecution === "OFFLINE_CONTRACT_ONLY"), true);
});

test("coalesces identical scoped requests without claiming cross-subject reuse", () => {
  const duplicate = pilotRequest();
  duplicate.endpoints.push({
    ...structuredClone(duplicate.endpoints[0]!),
    endpointId: "spotify-listeners-history-confirmed-duplicate",
  });
  const result = planChartmetricCostPilot(duplicate, { now: () => NOW_MS });
  assert.equal(result.totals.plannedPages, 18);
  assert.equal(result.totals.uniqueRequests, 10);
  assert.equal(result.totals.coalescedRequests, 8);
  assert.equal(result.totals.creditsAvoidedByReuse, 8);
  assert.equal(result.totals.endpointCredits, 10);
  assert.equal(result.pages.every((page) => page.reuse.crossSubjectReuseAllowed === false), true);
});

test("signed pilot planning endpoint returns a dry receipt and rejects unsigned access", async () => {
  const unsigned = await handleChartmetricPilotPlanHttpRequest(
    new Request("https://aire.example/api/integrations/nexus/chartmetric/pilot", {
      method: "POST",
      body: JSON.stringify(pilotRequest()),
    }),
    { secret: SECRET, now: () => NOW_MS },
  );
  assert.equal(unsigned.status, 401);

  const envelope = buildNexusEnvelope(
    pilotRequest(),
    SECRET,
    String(Math.floor(NOW_MS / 1000)),
  );
  const signed = await handleChartmetricPilotPlanHttpRequest(
    new Request("https://aire.example/api/integrations/nexus/chartmetric/pilot", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nexus-timestamp": envelope.timestamp,
        "x-nexus-signature": envelope.signature,
      },
      body: envelope.body,
    }),
    { secret: SECRET, now: () => NOW_MS },
  );
  assert.equal(signed.status, 200);
  const result = await signed.json();
  assert.equal(result.contractVersion, CHARTMETRIC_PILOT_CONTRACTS.RESULT);
  assert.equal(result.networkCalls, 0);
  assert.equal(result.totals.maxCredits, 12);

  const timestamp = String(Math.floor(NOW_MS / 1000));
  assert.equal(nexusSignatureFor(timestamp, envelope.body, SECRET), envelope.signature);
});
