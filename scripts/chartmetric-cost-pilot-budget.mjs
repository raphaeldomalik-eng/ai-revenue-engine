import { CHARTMETRIC_PILOT_CONTRACTS, planChartmetricCostPilot } from "../src/nexus/chartmetric/pilot.ts";

const createdAt = "2026-12-02T20:00:00.000Z";
const confirmedAt = "2026-12-02T18:00:00.000Z";
const window = {
  windowId: "trailing-365d-2026-12-02",
  startInclusive: "2025-12-03T00:00:00.000Z",
  endExclusive: "2026-12-03T00:00:00.000Z",
};
const publishedStandard = (tariffId) => ({
  tariffId,
  tier: "STANDARD",
  creditsPerRequest: 1,
  costPerCreditMicroUsd: 10_000,
  entitlementEvidenceRef: "UNVERIFIED:Chartmetric Settings/API Usage",
  tariffEvidenceRef: "PUBLISHED_GUIDE:standard-rate-1-credit",
  rateBasis: "PUBLISHED_GUIDE",
  premiumEntitlementConfirmed: false,
  confirmedAt,
});
const publishedPremium = (tariffId) => ({
  tariffId,
  tier: "PREMIUM",
  creditsPerRequest: 2,
  costPerCreditMicroUsd: 10_000,
  entitlementEvidenceRef: "UNVERIFIED:Chartmetric Settings/API Usage",
  tariffEvidenceRef: "PUBLISHED_GUIDE:marked-premium-rate-2-credits",
  rateBasis: "PUBLISHED_GUIDE",
  premiumEntitlementConfirmed: false,
  confirmedAt,
});
const common = (endpointId, family, path, tariff, pagination = { mode: "OFFSET", limit: 1, maxPages: 1 }, params = {}) => ({
  endpointId,
  family,
  offlineEndpoint: {
    path,
    endpointEvidenceRef: `OFFLINE_QUALIFICATION:${endpointId}:provider-guide`,
  },
  params,
  windows: [window],
  pagination,
  tariff,
});

const endpointProfiles = [
  {
    endpointId: "artist-cm-stats",
    family: "ARTIST_CM_STATS",
    operation: "ARTIST_CM_STATS",
    params: {},
    windows: [window],
    pagination: { mode: "OFFSET", limit: 1, maxPages: 1 },
    tariff: publishedStandard("cm-stats-standard"),
  },
  common("catalogue-tracks", "ARTIST_CATALOGUE_TRACKS", "/api/artist/{artistId}/tracks", publishedStandard("catalogue-tracks-standard"), { mode: "CURSOR", limit: 200, maxPages: 2, initialCursor: null, cursorFieldPath: "nextCursor" }),
  common("catalogue-albums", "ARTIST_CATALOGUE_ALBUMS", "/api/artist/{artistId}/albums", publishedStandard("catalogue-albums-standard"), { mode: "CURSOR", limit: 100, maxPages: 2, initialCursor: null, cursorFieldPath: "nextCursor" }),
  common("top-tracks", "ARTIST_TOP_TRACKS", "/api/artist/{artistId}/top-tracks/cm", publishedStandard("top-tracks-standard"), { mode: "OFFSET", limit: 5, maxPages: 1 }),
  ...[
    ["spotify", "listeners"],
    ["deezer", "fans"],
    ["soundcloud", "followers"],
    ["instagram", "followers"],
    ["tiktok", "followers"],
    ["youtube_channel", "subscribers"],
    ["youtube_channel", "views"],
  ].map(([source, field], index) => ({
    endpointId: `artist-history-${index + 1}-${source}-${field}`,
    family: "ARTIST_FAN_HISTORY",
    operation: "ARTIST_FAN_STAT",
    params: { source, field },
    windows: [window],
    pagination: { mode: "OFFSET", limit: 1, maxPages: 1 },
    tariff: publishedStandard(`artist-history-${source}-${field}-standard`),
  })),
  common("spotify-where-people-listen", "ARTIST_AUDIENCE", "/api/artist/{artistId}/where-people-listen", publishedPremium("spotify-geography-premium"), { mode: "OFFSET", limit: 50, maxPages: 1 }),
  ...["instagram", "tiktok", "youtube"].map((platform) =>
    common(`audience-${platform}`, "ARTIST_AUDIENCE", `/api/SNS/deepSocial/cm_artist/{artistId}/${platform}`, publishedPremium(`audience-${platform}-premium`), { mode: "OFFSET", limit: 50, maxPages: 1 }, { platform })),
  ...["spotify", "applemusic", "deezer"].flatMap((platform) =>
    ["current", "past"].flatMap((status) =>
      ["editorial", "independent"].map((kind) =>
        common(`playlists-${platform}-${status}-${kind}`, "ARTIST_PLAYLISTS", `/api/artist/{artistId}/${platform}/${status}/playlists`, publishedPremium(`playlists-${platform}-${status}-${kind}-premium`),
          { mode: "CURSOR", limit: 100, maxPages: 2, initialCursor: null, cursorFieldPath: "nextCursor" }, { platform, status, metric: kind })))),
  common("radio-airplays", "ARTIST_RADIO", "/api/artist/{artistId}/airplays", publishedStandard("radio-airplays-standard")),
  ...["station", "city", "country"].map((entity) =>
    common(`radio-totals-${entity}`, "ARTIST_RADIO", `/api/artist/{artistId}/airplay-totals/${entity}`, publishedStandard(`radio-${entity}-standard`), { mode: "OFFSET", limit: 1, maxPages: 1 }, { metric: entity })),
  ...["applemusic_top", "applemusic_albums"].map((chart) =>
    common(`charts-${chart}`, "ARTIST_CHARTS", `/api/artist/{artistId}/charts/${chart}`, publishedStandard(`charts-${chart}-standard`), { mode: "OFFSET", limit: 1, maxPages: 1 }, { metric: chart })),
  common("similar-artists", "ARTIST_SIMILAR", "/api/artist/{artistId}/similar-artists", publishedStandard("similar-artists-standard")),
  ...["spotify_streams", "shazam_discovery"].map((metric) => ({
    ...common(`track-detail-${metric}`, "TRACK_DETAIL", `/api/track/{trackId}/${metric}`, publishedStandard(`track-${metric}-standard`), { mode: "OFFSET", limit: 1, maxPages: 1 }, { metric }),
    selection: { kind: "SELECTED_TRACKS", maxItems: 12 },
  })),
];

const request = {
  contractVersion: CHARTMETRIC_PILOT_CONTRACTS.REQUEST,
  pilotId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  correlationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  profile: {
    profileId: "acp-224-two-artist-policy",
    profileVersion: "2026-12-02-v1",
    artistManagementPolicyId: "same-artist-management-policy",
  },
  subjects: [
    {
      subjectId: "andy-cortes",
      role: "PRIVATE_ARTIST",
      originatingProduct: "artist_career_platform",
      canonicalArtistId: "andy-cortes",
      chartmetricArtistId: "5712820",
      identityVerificationStatus: "VERIFIED",
      verifiedArtistEvidenceRef: "ACP-224:accepted-Andy-Chartmetric-5712820",
      recipient: {
        tenantId: "acp-andy-private",
        recipientId: "andy-authorized-recipient",
        entitlementStatus: "CONFIRMED",
        confirmationBasis: "AUTHORISED_RECIPIENT",
        entitlementEvidenceRef: "ACP-224:accepted-Andy-private-workspace",
      },
      persistenceTarget: "ACP_PRIVATE_ARTIST",
    },
    {
      subjectId: "the-reytons",
      role: "DETACHED_BENCHMARK",
      originatingProduct: "artist_career_platform",
      canonicalArtistId: "the-reytons",
      chartmetricArtistId: "689251",
      identityVerificationStatus: "VERIFIED",
      verifiedArtistEvidenceRef: "PUBLIC_IDENTITY:Chartmetric-689251",
      recipient: {
        tenantId: "acp-reytons-detached",
        recipientId: "benchmark-recipient-not-yet-authorized",
        entitlementStatus: "UNVERIFIED",
        confirmationBasis: "PUBLIC_DOCUMENTATION",
        entitlementEvidenceRef: "NONE:public-docs-do-not-confirm-commercial-recipient",
      },
      persistenceTarget: "DETACHED_BENCHMARK_ONLY",
    },
  ],
  endpoints: endpointProfiles,
  accounting: {
    billingMode: "PREPAID_CREDITS",
    providerPlanEvidenceRef: "UNVERIFIED:Settings-API-Usage-required",
    observedAt: confirmedAt,
    tokenExchange: {
      tariffEvidenceRef: "UNVERIFIED:token-exchange-tariff",
      creditsPerExchange: 0,
      costPerCreditMicroUsd: 0,
      maxExchanges: 2,
    },
    maxCredits: 1_000,
    maxCostMicroUsd: 10_000_000,
  },
  requestedBy: { actorType: "OPERATOR", actorId: "atlas:acp-224" },
  createdAt,
};

const result = planChartmetricCostPilot(request, { now: () => Date.parse(createdAt) });
const savedSummary = result.pages.find((page) => page.subjectId === "andy-cortes" && page.endpointFamily === "ARTIST_CM_STATS");
if (!savedSummary) throw new Error("Expected Andy saved-summary page.");
const pages = result.pages.filter((page) => page.receiptId !== savedSummary.receiptId);
const dataCredits = pages.reduce((sum, page) => sum + page.tariff.credits, 0);
const dataCalls = pages.length;
const categories = [
  ["base-policy", (page) => page.pageIndex === 0 && page.endpointFamily !== "TRACK_DETAIL"],
  ["catalogue-continuation", (page) => ["ARTIST_CATALOGUE_TRACKS", "ARTIST_CATALOGUE_ALBUMS"].includes(page.endpointFamily) && page.pageIndex > 0],
  ["playlist-continuation", (page) => page.endpointFamily === "ARTIST_PLAYLISTS" && page.pageIndex > 0],
  ["selected-track-detail", (page) => page.endpointFamily === "TRACK_DETAIL"],
].map(([name, predicate]) => {
  const selected = pages.filter(predicate);
  return {
    name,
    calls: selected.length,
    credits: selected.reduce((sum, page) => sum + page.tariff.credits, 0),
  };
});

const initialByFamily = new Map();
for (const page of pages) {
  const row = initialByFamily.get(page.endpointFamily) ?? { family: page.endpointFamily, calls: 0, credits: 0, standard: 0, premium: 0, continuation: 0 };
  row.calls += 1;
  row.credits += page.tariff.credits;
  row[page.tariff.tier.toLowerCase()] += page.tariff.credits;
  if (page.pageIndex > 0) row.continuation += 1;
  initialByFamily.set(page.endpointFamily, row);
}

const maintenance = {
  tag: "MAINTENANCE_PROPOSAL_NOT_A_SCHEDULE",
  standardBaseCalls: 64,
  standardBaseCredits: 64,
  description: "Two summary refreshes + 14 fan-history deltas + 48 selected-track base detail metrics",
  optionalMonthlySlowSample: {
    calls: 22,
    credits: 42,
    description: "12 playlist premium calls + 8 audience premium calls + 2 similar-artist standard calls",
  },
  conditionalCatalogueDelta: {
    calls: 4,
    credits: 4,
    description: "One tracks and albums refresh per artist after verified catalogue change",
  },
  maximumWithoutContinuations: 110,
};

console.log(JSON.stringify({
  evidenceState: "DORMANT_LOCAL_DRY_BUDGET_ONLY",
  planner: {
    seedRevision: "2f860d3142ac93843019525d907cdd89d3813e72",
    requestContract: CHARTMETRIC_PILOT_CONTRACTS.REQUEST,
    resultContract: CHARTMETRIC_PILOT_CONTRACTS.RESULT,
  },
  createdAt,
  dateWindow: window,
  subjects: result.bySubject.map((subject) => ({
    subjectId: subject.subjectId,
    role: subject.role,
    recipientEntitlementStatus: subject.recipientEntitlementStatus,
    liveQualified: subject.liveQualified,
    holdReasons: subject.holdReasons,
  })),
  savedCaptureReuse: {
    subjectId: "andy-cortes",
    endpointFamily: "ARTIST_CM_STATS",
    callsAvoided: 1,
    creditsAvoided: 1,
    disposition: "EXISTING_CAPTURE_REUSE_NOT_NEW_PROVIDER_REQUEST",
  },
  initialBackfill: {
    dataCalls,
    dataCredits,
    historicalIllustrativeUsd: dataCredits * 0.01,
    historicalIllustrativeRateStatus: "HISTORICAL_ONLY_NOT_CURRENT_PROVIDER_TARIFF",
    categories,
    byFamily: [...initialByFamily.values()],
  },
  tokenExchangeAllowance: {
    maxExchanges: 2,
    creditsIncluded: 0,
    tariffStatus: "UNVERIFIED",
    stopCondition: "STOP_BEFORE_EXECUTION unless Settings/API Usage or provider confirmation establishes zero/known token cost; never retry blindly.",
  },
  balance: {
    knownHistoricalBalance: 488,
    knownHistoricalUsd: 4.88,
    status: "BALANCE_NOT_CAP_AND_NOT_CURRENT_ENTITLEMENT",
  },
  noRetryPolicy: {
    maxAttemptsPerBoundedPage: 1,
    stopOn: ["UNCONFIRMED_TARIFF", "UNCONFIRMED_PREMIUM_ENTITLEMENT", "UNVERIFIED_RECIPIENT", "CREDITS_CAP", "PAGE_CAP", "RATE_LIMIT", "PROVIDER_DENIAL", "PERSISTENCE_FAILURE"],
  },
  maintenance,
  runtimeNotices: {
    liveBrokerFamilies: ["ARTIST_CM_STATS", "ARTIST_FAN_STAT"],
    offlineQualifiedOnly: [...initialByFamily.keys()].filter((family) => !["ARTIST_CM_STATS", "ARTIST_FAN_HISTORY"].includes(family)),
    networkCalls: 0,
    schedulesEnabled: 0,
    providerWrites: 0,
  },
}, null, 2));
