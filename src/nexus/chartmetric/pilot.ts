import { createHash } from "node:crypto";
import {
  CHARTMETRIC_BROKER_CONTRACTS,
  ChartmetricBrokerContractError,
  computeChartmetricCacheKey,
  resolveIsolationScope,
  stableJson,
  validateChartmetricBrokerRequest,
  type ChartmetricConsumerProduct,
  type ChartmetricOperation,
} from "./contracts.ts";

export const CHARTMETRIC_PILOT_CONTRACTS = Object.freeze({
  REQUEST: "aire.chartmetric-cost-pilot-request.v1",
  RESULT: "aire.chartmetric-cost-pilot-result.v1",
} as const);

export const CHARTMETRIC_PILOT_ENDPOINT_FAMILIES = [
  "ARTIST_CM_STATS",
  "ARTIST_FAN_HISTORY",
  "ARTIST_CATALOGUE_TRACKS",
  "ARTIST_CATALOGUE_ALBUMS",
  "ARTIST_TOP_TRACKS",
  "ARTIST_PLAYLISTS",
  "ARTIST_AUDIENCE",
  "ARTIST_RADIO",
  "ARTIST_CHARTS",
  "ARTIST_SIMILAR",
  "TRACK_DETAIL",
] as const;
export type ChartmetricPilotEndpointFamily = (typeof CHARTMETRIC_PILOT_ENDPOINT_FAMILIES)[number];
export type ChartmetricPilotTariffBasis = "PUBLISHED_GUIDE" | "PROVIDER_CONFIRMED" | "OWNER_COMBINED_CAP";
export type ChartmetricPilotEntitlementStatus = "CONFIRMED" | "UNVERIFIED";
const BROKER_BACKED_PILOT_FAMILIES = new Set<ChartmetricPilotEndpointFamily>([
  "ARTIST_CM_STATS",
  "ARTIST_FAN_HISTORY",
  "ARTIST_CATALOGUE_TRACKS",
  "ARTIST_CATALOGUE_ALBUMS",
  "ARTIST_TOP_TRACKS",
  "ARTIST_PLAYLISTS",
  "ARTIST_AUDIENCE",
  "ARTIST_CHARTS",
  "ARTIST_SIMILAR",
]);
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const TENANT_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PILOT_SUBJECTS = 2;
const MAX_ENDPOINTS = 64;
const MAX_PAGES_PER_ENDPOINT = 25;
export const CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS = 220;

export type ChartmetricPilotSubjectRole = "PRIVATE_ARTIST" | "DETACHED_BENCHMARK";
export type ChartmetricPilotTariffTier = "STANDARD" | "PREMIUM";
export type ChartmetricPilotPagination =
  | { mode: "OFFSET"; limit: number; maxPages: number }
  | { mode: "CURSOR"; limit: number; maxPages: number; initialCursor: string | null; cursorFieldPath: string };

export interface ChartmetricPilotWindow {
  windowId: string;
  startInclusive: string;
  endExclusive: string;
}

export interface ChartmetricPilotEndpointProfile {
  endpointId: string;
  family: ChartmetricPilotEndpointFamily;
  operation?: "ARTIST_CM_STATS" | "ARTIST_FAN_STAT";
  offlineEndpoint?: {
    path: string;
    endpointEvidenceRef: string;
  };
  params: {
    source?: string;
    field?: string;
    platform?: string;
    status?: string;
    metric?: string;
    mode?: string;
    playlistKind?: string;
    trackId?: string;
    sortColumn?: string;
    chartType?: string;
    audience?: "low" | "medium" | "high";
    mood?: "low" | "medium" | "high";
    genre?: "low" | "medium" | "high";
    musicality?: "low" | "medium" | "high";
    geoOnly?: boolean;
  };
  windows: ChartmetricPilotWindow[];
  pagination: ChartmetricPilotPagination;
  selection?: {
    kind: "SELECTED_TRACKS";
    maxItems: number;
    itemIds?: string[];
  };
  tariff: {
    tariffId: string;
    tier: ChartmetricPilotTariffTier;
    creditsPerRequest: number;
    costPerCreditMicroUsd: number;
    entitlementEvidenceRef: string;
    tariffEvidenceRef: string;
    rateBasis: ChartmetricPilotTariffBasis;
    premiumEntitlementConfirmed: boolean;
    confirmedAt: string;
  };
}

export interface ChartmetricPilotSubject {
  subjectId: string;
  role: ChartmetricPilotSubjectRole;
  originatingProduct: ChartmetricConsumerProduct;
  canonicalArtistId: string;
  chartmetricArtistId: string;
  identityVerificationStatus: "VERIFIED";
  verifiedArtistEvidenceRef: string;
  recipient: {
    tenantId: string;
    recipientId: string;
    entitlementStatus: ChartmetricPilotEntitlementStatus;
    confirmationBasis: "AUTHORISED_RECIPIENT" | "PUBLIC_DOCUMENTATION" | "NONE";
    entitlementEvidenceRef: string;
  };
  reuseExisting?: Array<{
    endpointId: string;
    evidenceRef: string;
  }>;
  persistenceTarget: "ACP_PRIVATE_ARTIST" | "DETACHED_BENCHMARK_ONLY";
}

export interface ChartmetricPilotRequest {
  contractVersion: typeof CHARTMETRIC_PILOT_CONTRACTS.REQUEST;
  pilotId: string;
  correlationId: string;
  profile: {
    profileId: string;
    profileVersion: string;
    artistManagementPolicyId: string;
  };
  subjects: ChartmetricPilotSubject[];
  endpoints: ChartmetricPilotEndpointProfile[];
  accounting: {
    billingMode: "PREPAID_CREDITS";
    providerPlanEvidenceRef: string;
    observedAt: string;
    tokenExchange: {
      tariffEvidenceRef: string;
      creditsPerExchange: number;
      costPerCreditMicroUsd: number;
      rateBasis?: ChartmetricPilotTariffBasis;
      maxExchanges: number;
    };
    maxCredits: number;
    maxCostMicroUsd: number;
  };
  requestedBy: {
    actorType: "SYSTEM" | "PRODUCT" | "OPERATOR";
    actorId: string;
  };
  createdAt: string;
}

export interface ChartmetricPilotPlannedPage {
  receiptId: string;
  requestId: string;
  idempotencyKey: string;
  correlationId: string;
  originatingProduct: ChartmetricConsumerProduct;
  subjectId: string;
  subjectRole: ChartmetricPilotSubjectRole;
  canonicalArtistId: string;
  chartmetricArtistId: string;
  verifiedArtistEvidenceRef: string;
  recipientId: string;
  recipientEntitlementEvidenceRef: string;
  tenantId: string;
  persistenceTarget: ChartmetricPilotSubject["persistenceTarget"];
  endpointId: string;
  windowId: string;
  window: ChartmetricPilotWindow;
  operation: ChartmetricOperation | null;
  endpointFamily: ChartmetricPilotEndpointFamily;
  endpointExecution: "BROKER_SHAPE_QUALIFIED" | "OFFLINE_CONTRACT_ONLY";
  endpointEvidenceRef: string;
  selectedItemRef: string | null;
  endpointPath: string;
  queryParams: Record<string, string | readonly string[]>;
  brokerParams: Record<string, unknown> | null;
  pageIndex: number;
  continuation: { offset: number } | { cursor: string | null; cursorFieldPath: string; runtimeContinuation: boolean };
  tariff: {
    tariffId: string;
    tier: ChartmetricPilotTariffTier;
    credits: number;
    costMicroUsd: number;
    entitlementEvidenceRef: string;
    tariffEvidenceRef: string;
    rateBasis: ChartmetricPilotTariffBasis;
    entitlementStatus: ChartmetricPilotEntitlementStatus;
    conditional: boolean;
  };
  profile: {
  profileId: string;
  profileVersion: string;
  artistManagementPolicyId: string;
  providerPlanEvidenceRef: string;
  };
  reuse: {
    scope: string;
    cacheKeySha256: string;
    coalescedWith: string[];
    creditsAvoided: number;
    crossSubjectReuseAllowed: false;
  };
  execution: "PLANNED_DORMANT_NO_NETWORK";
}

export interface ChartmetricPilotResult {
  contractVersion: typeof CHARTMETRIC_PILOT_CONTRACTS.RESULT;
  pilotId: string;
  correlationId: string;
  profile: ChartmetricPilotRequest["profile"];
  status: "PLANNED_DORMANT_NO_NETWORK";
  networkCalls: 0;
  schedulesEnabled: 0;
  providerWrites: 0;
  createdAt: string;
  totals: {
    subjects: 2;
    windows: number;
    plannedPages: number;
    uniqueRequests: number;
    coalescedRequests: number;
    endpointCredits: number;
    tokenExchangeCredits: number;
    maxCredits: number;
    maxCostMicroUsd: number;
    creditsAvoidedByReuse: number;
  };
  bySubject: Array<{
    subjectId: string;
    role: ChartmetricPilotSubjectRole;
    originatingProduct: ChartmetricConsumerProduct;
    pages: number;
    uniqueRequests: number;
    credits: number;
    costMicroUsd: number;
    recipientEntitlementStatus: ChartmetricPilotEntitlementStatus;
    liveQualified: false;
    holdReasons: string[];
  }>;
  byProduct: Array<{
    originatingProduct: ChartmetricConsumerProduct;
    pages: number;
    uniqueRequests: number;
    credits: number;
    costMicroUsd: number;
  }>;
  accounting: {
    billingMode: "PREPAID_CREDITS";
    providerPlanEvidenceRef: string;
    observedAt: string;
    tokenExchange: ChartmetricPilotRequest["accounting"]["tokenExchange"];
    maxCredits: number;
    maxCostMicroUsd: number;
  };
  requestedBy: ChartmetricPilotRequest["requestedBy"];
  pages: ChartmetricPilotPlannedPage[];
  constraints: {
    windowsNonOverlapping: true;
    privateTenantIsolation: true;
    benchmarkWorkspacePersistence: false;
    publicOrRedistributableWrite: false;
    liveExecution: false;
  };
}

function fail(code: string, message: string, httpStatus = 422): never {
  throw new ChartmetricBrokerContractError(code, message, httpStatus);
}

function object(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(code, "Expected an object.");
  return value as Record<string, unknown>;
}

function text(value: unknown, code: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) fail(code, "Invalid string.");
  return value.trim();
}

function uuid(value: unknown, code: string): string {
  const normalized = text(value, code, 64);
  if (!UUID_RE.test(normalized)) fail(code, "Expected UUID.");
  return normalized;
}

function iso(value: unknown, code: string): string {
  const normalized = text(value, code, 64);
  if (!DATE_TIME_RE.test(normalized) || !Number.isFinite(Date.parse(normalized))) fail(code, "Expected canonical UTC ISO timestamp.");
  return new Date(normalized).toISOString();
}

function integer(value: unknown, code: string, min: number, max: number): number {
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized < min || normalized > max) fail(code, `Expected integer ${min}..${max}.`);
  return normalized;
}

function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16]!, 16) % 4]!;
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

function validateWindows(raw: unknown, endpointId: string): ChartmetricPilotWindow[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_PAGES_PER_ENDPOINT) fail("CHARTMETRIC_PILOT_WINDOWS_INVALID", `${endpointId}: expected bounded windows.`);
  const windows = raw.map((item, index) => {
    const value = object(item, "CHARTMETRIC_PILOT_WINDOW_INVALID");
    const startInclusive = iso(value.startInclusive, "CHARTMETRIC_PILOT_WINDOW_START_INVALID");
    const endExclusive = iso(value.endExclusive, "CHARTMETRIC_PILOT_WINDOW_END_INVALID");
    if (Date.parse(endExclusive) <= Date.parse(startInclusive)) fail("CHARTMETRIC_PILOT_WINDOW_RANGE_INVALID", `${endpointId}: endExclusive must follow startInclusive.`);
    return {
      windowId: text(value.windowId, "CHARTMETRIC_PILOT_WINDOW_ID_INVALID", 128),
      startInclusive,
      endExclusive,
    };
  });
  const sorted = [...windows].sort((left, right) => left.startInclusive.localeCompare(right.startInclusive));
  for (let index = 1; index < sorted.length; index += 1) {
    if (Date.parse(sorted[index]!.startInclusive) < Date.parse(sorted[index - 1]!.endExclusive)) {
      fail("CHARTMETRIC_PILOT_WINDOWS_OVERLAP", `${endpointId}: canonical windows must be non-overlapping.`);
    }
  }
  if (new Set(windows.map((window) => window.windowId)).size !== windows.length) fail("CHARTMETRIC_PILOT_WINDOW_ID_DUPLICATE", `${endpointId}: duplicate windowId.`);
  return sorted;
}

function validatePagination(raw: unknown, endpointId: string): ChartmetricPilotPagination {
  const value = object(raw, "CHARTMETRIC_PILOT_PAGINATION_INVALID");
  const limit = integer(value.limit, "CHARTMETRIC_PILOT_PAGE_LIMIT_INVALID", 1, 200);
  const maxPages = integer(value.maxPages, "CHARTMETRIC_PILOT_PAGE_BOUND_INVALID", 1, MAX_PAGES_PER_ENDPOINT);
  if (value.mode === "OFFSET") return { mode: "OFFSET", limit, maxPages };
  if (value.mode === "CURSOR") {
    const initialCursor = value.initialCursor == null ? null : text(value.initialCursor, "CHARTMETRIC_PILOT_CURSOR_INVALID", 1024);
    return {
      mode: "CURSOR",
      limit,
      maxPages,
      initialCursor,
      cursorFieldPath: text(value.cursorFieldPath, "CHARTMETRIC_PILOT_CURSOR_PATH_INVALID", 256),
    };
  }
  fail("CHARTMETRIC_PILOT_PAGINATION_MODE_INVALID", `${endpointId}: mode must be OFFSET or CURSOR.`);
}

function validateSubjects(raw: unknown): ChartmetricPilotSubject[] {
  if (!Array.isArray(raw) || raw.length !== MAX_PILOT_SUBJECTS) fail("CHARTMETRIC_PILOT_SUBJECT_COUNT_INVALID", "Exactly two subjects are required.", 403);
  const subjects = raw.map((item) => {
    const value = object(item, "CHARTMETRIC_PILOT_SUBJECT_INVALID");
    const role = text(value.role, "CHARTMETRIC_PILOT_SUBJECT_ROLE_INVALID", 64);
    if (role !== "PRIVATE_ARTIST" && role !== "DETACHED_BENCHMARK") fail("CHARTMETRIC_PILOT_SUBJECT_ROLE_INVALID", "Unsupported subject role.");
    const tenantValue = object(value.recipient, "CHARTMETRIC_PILOT_RECIPIENT_INVALID");
    const tenantId = text(tenantValue.tenantId, "CHARTMETRIC_PILOT_TENANT_INVALID", 128);
    if (!TENANT_RE.test(tenantId)) fail("CHARTMETRIC_PILOT_TENANT_INVALID", "Invalid tenantId.");
    const persistenceTarget = role === "PRIVATE_ARTIST" ? "ACP_PRIVATE_ARTIST" : "DETACHED_BENCHMARK_ONLY";
    if (value.persistenceTarget !== persistenceTarget) fail("CHARTMETRIC_PILOT_PERSISTENCE_TARGET_INVALID", "Subject role and persistence target do not match.");
    const expectedOrigin = role === "PRIVATE_ARTIST" ? "artist_career_platform" : "ai_revenue_engine";
    if (value.originatingProduct !== expectedOrigin) fail("CHARTMETRIC_PILOT_ORIGIN_PRODUCT_INVALID", `${role} must use ${expectedOrigin} scope.`, 403);
    if (value.identityVerificationStatus !== "VERIFIED") fail("CHARTMETRIC_PILOT_ARTIST_NOT_VERIFIED", "Canonical artist identity must be VERIFIED.", 403);
    const recipientEntitlementStatus = text(tenantValue.entitlementStatus, "CHARTMETRIC_PILOT_RECIPIENT_STATUS_INVALID", 32);
    if (recipientEntitlementStatus !== "CONFIRMED" && recipientEntitlementStatus !== "UNVERIFIED") {
      fail("CHARTMETRIC_PILOT_RECIPIENT_STATUS_INVALID", "Recipient entitlement must be CONFIRMED or UNVERIFIED.");
    }
    const confirmationBasis = text(tenantValue.confirmationBasis, "CHARTMETRIC_PILOT_RECIPIENT_BASIS_REQUIRED", 32);
    if (!["AUTHORISED_RECIPIENT", "PUBLIC_DOCUMENTATION", "NONE"].includes(confirmationBasis)) {
      fail("CHARTMETRIC_PILOT_RECIPIENT_BASIS_INVALID", "Unsupported recipient confirmation basis.");
    }
    if (recipientEntitlementStatus === "CONFIRMED" && confirmationBasis !== "AUTHORISED_RECIPIENT") {
      fail("CHARTMETRIC_PILOT_RECIPIENT_CONFIRMATION_INVALID", "Recipient entitlement cannot be CONFIRMED from public documentation.", 403);
    }
    const reuseExisting = value.reuseExisting == null ? [] : (() => {
      if (!Array.isArray(value.reuseExisting)) fail("CHARTMETRIC_PILOT_REUSE_INVALID", "reuseExisting must be an array.");
      return value.reuseExisting.map((item) => {
        const reuse = object(item, "CHARTMETRIC_PILOT_REUSE_ITEM_INVALID");
        return {
          endpointId: text(reuse.endpointId, "CHARTMETRIC_PILOT_REUSE_ENDPOINT_INVALID", 128),
          evidenceRef: text(reuse.evidenceRef, "CHARTMETRIC_PILOT_REUSE_EVIDENCE_REQUIRED", 1024),
        };
      });
    })();
    return {
      subjectId: text(value.subjectId, "CHARTMETRIC_PILOT_SUBJECT_ID_INVALID", 128),
      role: role as ChartmetricPilotSubjectRole,
      originatingProduct: expectedOrigin as ChartmetricConsumerProduct,
      canonicalArtistId: text(value.canonicalArtistId, "CHARTMETRIC_PILOT_CANONICAL_ARTIST_INVALID", 128),
      chartmetricArtistId: text(value.chartmetricArtistId, "CHARTMETRIC_PILOT_PROVIDER_ARTIST_INVALID", 16),
      identityVerificationStatus: "VERIFIED" as const,
      verifiedArtistEvidenceRef: text(value.verifiedArtistEvidenceRef, "CHARTMETRIC_PILOT_ARTIST_EVIDENCE_REQUIRED", 1024),
      recipient: {
        tenantId,
        recipientId: text(tenantValue.recipientId, "CHARTMETRIC_PILOT_RECIPIENT_ID_INVALID", 128),
        entitlementStatus: recipientEntitlementStatus as ChartmetricPilotEntitlementStatus,
        confirmationBasis: confirmationBasis as ChartmetricPilotSubject["recipient"]["confirmationBasis"],
        entitlementEvidenceRef: text(tenantValue.entitlementEvidenceRef, "CHARTMETRIC_PILOT_RECIPIENT_ENTITLEMENT_REQUIRED", 1024),
      },
      persistenceTarget: persistenceTarget as ChartmetricPilotSubject["persistenceTarget"],
      ...(reuseExisting.length ? { reuseExisting } : {}),
    };
  });
  if (subjects.filter((subject) => subject.role === "PRIVATE_ARTIST").length !== 1
    || subjects.filter((subject) => subject.role === "DETACHED_BENCHMARK").length !== 1) {
    fail("CHARTMETRIC_PILOT_SUBJECT_ROLES_INVALID", "Exactly one PRIVATE_ARTIST and one DETACHED_BENCHMARK are required.", 403);
  }
  for (const key of ["subjectId", "canonicalArtistId", "chartmetricArtistId"] as const) {
    if (new Set(subjects.map((subject) => subject[key])).size !== MAX_PILOT_SUBJECTS) fail("CHARTMETRIC_PILOT_SUBJECT_DUPLICATE", `${key} must differ between subjects.`);
  }
  if (new Set(subjects.map((subject) => subject.recipient.tenantId)).size !== MAX_PILOT_SUBJECTS
    || new Set(subjects.map((subject) => subject.recipient.recipientId)).size !== MAX_PILOT_SUBJECTS) {
    fail("CHARTMETRIC_PILOT_CONTEXT_DUPLICATE", "Private and benchmark recipient/tenant contexts must be distinct.", 403);
  }
  return subjects;
}

function validateEndpoints(raw: unknown): ChartmetricPilotEndpointProfile[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_ENDPOINTS) fail("CHARTMETRIC_PILOT_ENDPOINTS_INVALID", `Expected 1..${MAX_ENDPOINTS} endpoint profiles.`);
  const endpoints = raw.map((item) => {
    const value = object(item, "CHARTMETRIC_PILOT_ENDPOINT_INVALID");
    const family = text(value.family, "CHARTMETRIC_PILOT_ENDPOINT_FAMILY_INVALID", 64);
    if (!CHARTMETRIC_PILOT_ENDPOINT_FAMILIES.includes(family as ChartmetricPilotEndpointFamily)) {
      fail("CHARTMETRIC_PILOT_ENDPOINT_FAMILY_UNSUPPORTED", `${family} is not part of the offline pilot allowlist.`, 403);
    }
    const operation = value.operation == null ? undefined : text(value.operation, "CHARTMETRIC_PILOT_OPERATION_INVALID", 64);
    if (operation != null && ![
      "ARTIST_CM_STATS", "ARTIST_FAN_STAT", "ARTIST_CATALOGUE_TRACKS", "ARTIST_CATALOGUE_ALBUMS",
      "ARTIST_TOP_TRACKS", "ARTIST_PLAYLISTS", "ARTIST_AUDIENCE", "ARTIST_CHARTS",
      "ARTIST_SIMILAR", "TRACK_DETAIL",
    ].includes(operation)) {
      fail("CHARTMETRIC_PILOT_OPERATION_UNSUPPORTED", `${operation} is not executable in the dormant broker shape.`, 403);
    }
    const requiresBrokerOperation = BROKER_BACKED_PILOT_FAMILIES.has(family as ChartmetricPilotEndpointFamily);
    if (requiresBrokerOperation && !operation) fail("CHARTMETRIC_PILOT_OPERATION_REQUIRED", `${family} requires the corresponding broker operation.`, 422);
    if (family === "ARTIST_CM_STATS" && operation !== "ARTIST_CM_STATS") fail("CHARTMETRIC_PILOT_OPERATION_FAMILY_MISMATCH", "ARTIST_CM_STATS family requires ARTIST_CM_STATS operation.");
    if (family === "ARTIST_FAN_HISTORY" && operation !== "ARTIST_FAN_STAT") fail("CHARTMETRIC_PILOT_OPERATION_FAMILY_MISMATCH", "ARTIST_FAN_HISTORY family requires ARTIST_FAN_STAT operation.");
    const tariffValue = object(value.tariff, "CHARTMETRIC_PILOT_TARIFF_REQUIRED");
    const tier = text(tariffValue.tier, "CHARTMETRIC_PILOT_TARIFF_TIER_INVALID", 32);
    if (tier !== "STANDARD" && tier !== "PREMIUM") fail("CHARTMETRIC_PILOT_TARIFF_TIER_INVALID", "Tariff tier must be STANDARD or PREMIUM.");
    const premiumEntitlementConfirmed = tariffValue.premiumEntitlementConfirmed === true;
    const rateBasis = text(tariffValue.rateBasis, "CHARTMETRIC_PILOT_TARIFF_BASIS_REQUIRED", 32);
    if (rateBasis !== "PUBLISHED_GUIDE" && rateBasis !== "PROVIDER_CONFIRMED" && rateBasis !== "OWNER_COMBINED_CAP") {
      fail("CHARTMETRIC_PILOT_TARIFF_BASIS_INVALID", "Tariff basis must be PUBLISHED_GUIDE or PROVIDER_CONFIRMED.");
    }
    if (rateBasis === "PROVIDER_CONFIRMED" && tier === "PREMIUM" && !premiumEntitlementConfirmed) {
      fail("CHARTMETRIC_PILOT_PREMIUM_ENTITLEMENT_REQUIRED", "Provider-confirmed premium tariff requires entitlement confirmation.", 403);
    }
    const paramsValue = object(value.params ?? {}, "CHARTMETRIC_PILOT_PARAMS_INVALID");
    const params: ChartmetricPilotEndpointProfile["params"] = {};
    if (paramsValue.source != null) params.source = text(paramsValue.source, "CHARTMETRIC_PILOT_SOURCE_INVALID", 64);
    if (paramsValue.field != null) params.field = text(paramsValue.field, "CHARTMETRIC_PILOT_FIELD_INVALID", 64);
    if (paramsValue.platform != null) params.platform = text(paramsValue.platform, "CHARTMETRIC_PILOT_PLATFORM_INVALID", 64);
    if (paramsValue.status != null) params.status = text(paramsValue.status, "CHARTMETRIC_PILOT_STATUS_PARAM_INVALID", 64);
    if (paramsValue.metric != null) params.metric = text(paramsValue.metric, "CHARTMETRIC_PILOT_METRIC_INVALID", 64);
    if (paramsValue.mode != null) params.mode = text(paramsValue.mode, "CHARTMETRIC_PILOT_MODE_INVALID", 64);
    if (paramsValue.playlistKind != null) params.playlistKind = text(paramsValue.playlistKind, "CHARTMETRIC_PILOT_PLAYLIST_KIND_INVALID", 64);
    if (paramsValue.trackId != null) params.trackId = text(paramsValue.trackId, "CHARTMETRIC_PILOT_TRACK_ID_INVALID", 64);
    if (paramsValue.sortColumn != null) params.sortColumn = text(paramsValue.sortColumn, "CHARTMETRIC_PILOT_SORT_COLUMN_INVALID", 64);
    if (paramsValue.chartType != null) params.chartType = text(paramsValue.chartType, "CHARTMETRIC_PILOT_CHART_TYPE_INVALID", 64);
    for (const key of ["audience", "mood", "genre", "musicality"] as const) {
      if (paramsValue[key] == null) continue;
      const value = text(paramsValue[key], "CHARTMETRIC_PILOT_SIMILARITY_WEIGHT_INVALID", 16);
      if (!["low", "medium", "high"].includes(value)) fail("CHARTMETRIC_PILOT_SIMILARITY_WEIGHT_INVALID", `${key} must be low, medium or high.`);
      params[key] = value as "low" | "medium" | "high";
    }
    if (paramsValue.geoOnly != null) {
      if (typeof paramsValue.geoOnly !== "boolean") fail("CHARTMETRIC_PILOT_GEO_ONLY_INVALID", "geoOnly must be boolean.");
      params.geoOnly = paramsValue.geoOnly;
    }
    let offlineEndpoint: ChartmetricPilotEndpointProfile["offlineEndpoint"];
    if (!requiresBrokerOperation) {
        const offlineValue = object(value.offlineEndpoint, "CHARTMETRIC_PILOT_OFFLINE_ENDPOINT_REQUIRED");
        const path = text(offlineValue.path, "CHARTMETRIC_PILOT_OFFLINE_ENDPOINT_PATH_REQUIRED", 2048);
      if (!/^\/api\/[A-Za-z0-9_./{}?-]+$/.test(path)) fail("CHARTMETRIC_PILOT_OFFLINE_ENDPOINT_PATH_INVALID", "Offline path must be a bounded /api path.");
      offlineEndpoint = {
        path,
          endpointEvidenceRef: text(offlineValue.endpointEvidenceRef, "CHARTMETRIC_PILOT_ENDPOINT_EVIDENCE_REQUIRED", 1024),
      };
    }
    const selectionValue = value.selection == null ? undefined : object(value.selection, "CHARTMETRIC_PILOT_SELECTION_INVALID");
    let selection: ChartmetricPilotEndpointProfile["selection"];
    if (selectionValue) {
      if (family !== "TRACK_DETAIL") fail("CHARTMETRIC_PILOT_SELECTION_FAMILY_INVALID", "Only TRACK_DETAIL endpoints may declare selected-track bounds.", 403);
      const maxItems = integer(selectionValue.maxItems, "CHARTMETRIC_PILOT_SELECTED_TRACK_BOUND_INVALID", 1, 12);
      const itemIds = selectionValue.itemIds == null ? undefined : Array.isArray(selectionValue.itemIds)
        ? selectionValue.itemIds.map((item) => text(item, "CHARTMETRIC_PILOT_SELECTED_TRACK_ID_INVALID", 64))
        : fail("CHARTMETRIC_PILOT_SELECTED_TRACK_IDS_INVALID", "itemIds must be an array.");
      if (itemIds && new Set(itemIds).size !== itemIds.length) fail("CHARTMETRIC_PILOT_SELECTED_TRACK_IDS_DUPLICATE", "Selected track IDs must be unique.");
      if (itemIds && itemIds.length > maxItems) fail("CHARTMETRIC_PILOT_SELECTED_TRACK_IDS_EXCEED_BOUND", "Selected track IDs exceed maxItems.", 403);
      selection = { kind: "SELECTED_TRACKS", maxItems, ...(itemIds ? { itemIds } : {}) };
    }
    if (family === "TRACK_DETAIL" && !selection) fail("CHARTMETRIC_PILOT_SELECTED_TRACK_BOUND_REQUIRED", "TRACK_DETAIL requires maxItems <= 12.", 422);
    return {
      endpointId: text(value.endpointId, "CHARTMETRIC_PILOT_ENDPOINT_ID_INVALID", 128),
      family: family as ChartmetricPilotEndpointFamily,
      operation: operation as ChartmetricPilotEndpointProfile["operation"],
      offlineEndpoint,
      params,
      windows: validateWindows(value.windows, String(value.endpointId ?? "endpoint")),
      pagination: validatePagination(value.pagination, String(value.endpointId ?? "endpoint")),
      selection,
      tariff: {
        tariffId: text(tariffValue.tariffId, "CHARTMETRIC_PILOT_TARIFF_ID_INVALID", 128),
        tier: tier as ChartmetricPilotTariffTier,
        creditsPerRequest: integer(tariffValue.creditsPerRequest, "CHARTMETRIC_PILOT_CREDITS_INVALID", 1, 10),
        costPerCreditMicroUsd: integer(tariffValue.costPerCreditMicroUsd, "CHARTMETRIC_PILOT_COST_INVALID", 0, 1_000_000),
        entitlementEvidenceRef: text(tariffValue.entitlementEvidenceRef, "CHARTMETRIC_PILOT_ENTITLEMENT_EVIDENCE_REQUIRED", 1024),
        tariffEvidenceRef: text(tariffValue.tariffEvidenceRef, "CHARTMETRIC_PILOT_TARIFF_EVIDENCE_REQUIRED", 1024),
        rateBasis: rateBasis as ChartmetricPilotTariffBasis,
        premiumEntitlementConfirmed,
        confirmedAt: iso(tariffValue.confirmedAt, "CHARTMETRIC_PILOT_TARIFF_DATE_INVALID"),
      },
    };
  });
  if (new Set(endpoints.map((endpoint) => endpoint.endpointId)).size !== endpoints.length) fail("CHARTMETRIC_PILOT_ENDPOINT_ID_DUPLICATE", "endpointId must be unique.");
  return endpoints;
}

function assertEndpointShape(endpoint: ChartmetricPilotEndpointProfile, subject: ChartmetricPilotSubject, createdAt: string) {
  if (!endpoint.operation) {
    const resolvedPath = endpoint.offlineEndpoint!.path
      .replace("{artistId}", subject.chartmetricArtistId)
      .replace("{trackId}", endpoint.params.trackId ?? "")
      .replace("{platform}", endpoint.params.platform ?? "")
      .replace("{status}", endpoint.params.status ?? "")
      .replace("{mode}", endpoint.params.mode ?? "");
    if (/[{}]/.test(resolvedPath)) fail("CHARTMETRIC_PILOT_OFFLINE_ENDPOINT_PLACEHOLDER_UNRESOLVED", `${endpoint.endpointId}: unresolved path placeholder.`);
    return {
      endpoint: {
        path: resolvedPath,
        queryParams: {
          ...(endpoint.params.playlistKind === "editorial" ? { editorial: "true" } : {}),
          ...(endpoint.params.playlistKind === "independent" ? { editorial: "false" } : {}),
          ...(endpoint.family === "TRACK_DETAIL" && endpoint.params.platform ? { type: endpoint.params.metric ?? "" } : {}),
          ...(endpoint.params.sortColumn ? { sortColumn: endpoint.params.sortColumn } : {}),
        },
      },
      execution: "OFFLINE_CONTRACT_ONLY" as const,
      evidenceRef: endpoint.offlineEndpoint!.endpointEvidenceRef,
    };
  }
  const validated = validateChartmetricBrokerRequest({
    contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
    requestId: deterministicUuid(`shape:${subject.subjectId}:${endpoint.endpointId}:request`),
    idempotencyKey: deterministicUuid(`shape:${subject.subjectId}:${endpoint.endpointId}:idempotency`),
    correlationId: deterministicUuid(`shape:${subject.subjectId}:${endpoint.endpointId}:correlation`),
    originatingProduct: subject.originatingProduct,
    intendedUse: subject.role === "PRIVATE_ARTIST" ? "NON_PUBLIC_CLIENT_WORKSPACE" : "INTERNAL_RESEARCH_ANALYSIS",
    licenceConfirmed: true,
    tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId: subject.recipient.tenantId },
    operation: endpoint.operation,
    params: { chartmetricArtistId: subject.chartmetricArtistId, ...endpoint.params },
    cachePolicy: { maxAgeHours: 168, allowCachedReadWhenLiveDisabled: true },
    gates: {
      discoveryTariffApproved: false,
      statPathConfirmed: endpoint.operation === "ARTIST_FAN_STAT",
      premiumEntitlementConfirmed: true,
    },
    requestedBy: { actorType: "PRODUCT", actorId: subject.subjectId },
    createdAt,
  });
  return {
    ...validated,
    execution: "BROKER_SHAPE_QUALIFIED" as const,
    evidenceRef: endpoint.tariff.tariffEvidenceRef,
  };
}

export function planChartmetricCostPilot(input: unknown, options: { now?: () => number } = {}): ChartmetricPilotResult {
  const value = object(input, "CHARTMETRIC_PILOT_REQUEST_INVALID");
  if (value.contractVersion !== CHARTMETRIC_PILOT_CONTRACTS.REQUEST) fail("CHARTMETRIC_PILOT_CONTRACT_VERSION_INVALID", "Unsupported pilot contract.");
  const pilotId = uuid(value.pilotId, "CHARTMETRIC_PILOT_ID_INVALID");
  const correlationId = uuid(value.correlationId, "CHARTMETRIC_PILOT_CORRELATION_INVALID");
  const createdAt = iso(value.createdAt, "CHARTMETRIC_PILOT_CREATED_AT_INVALID");
  const profileValue = object(value.profile, "CHARTMETRIC_PILOT_PROFILE_REQUIRED");
  const profile = {
    profileId: text(profileValue.profileId, "CHARTMETRIC_PILOT_PROFILE_ID_INVALID", 128),
    profileVersion: text(profileValue.profileVersion, "CHARTMETRIC_PILOT_PROFILE_VERSION_INVALID", 64),
    artistManagementPolicyId: text(profileValue.artistManagementPolicyId, "CHARTMETRIC_PILOT_POLICY_ID_REQUIRED", 128),
  };
  const subjects = validateSubjects(value.subjects);
  const endpoints = validateEndpoints(value.endpoints);
  const accountingValue = object(value.accounting, "CHARTMETRIC_PILOT_ACCOUNTING_REQUIRED");
  if (accountingValue.billingMode !== "PREPAID_CREDITS") fail("CHARTMETRIC_PILOT_BILLING_MODE_UNSUPPORTED", "The dormant pilot supports confirmed prepaid-credit accounting only.");
  const tokenValue = object(accountingValue.tokenExchange, "CHARTMETRIC_PILOT_TOKEN_TARIFF_REQUIRED");
  const accounting = {
    billingMode: "PREPAID_CREDITS" as const,
    providerPlanEvidenceRef: text(accountingValue.providerPlanEvidenceRef, "CHARTMETRIC_PILOT_PLAN_EVIDENCE_REQUIRED", 1024),
    observedAt: iso(accountingValue.observedAt, "CHARTMETRIC_PILOT_PLAN_EVIDENCE_DATE_INVALID"),
    tokenExchange: {
      tariffEvidenceRef: text(tokenValue.tariffEvidenceRef, "CHARTMETRIC_PILOT_TOKEN_TARIFF_EVIDENCE_REQUIRED", 1024),
      creditsPerExchange: integer(tokenValue.creditsPerExchange, "CHARTMETRIC_PILOT_TOKEN_TARIFF_INVALID", 0, 10),
      costPerCreditMicroUsd: integer(tokenValue.costPerCreditMicroUsd, "CHARTMETRIC_PILOT_TOKEN_COST_INVALID", 0, 1_000_000),
      rateBasis: tokenValue.rateBasis == null
        ? undefined
        : (() => {
          const basis = text(tokenValue.rateBasis, "CHARTMETRIC_PILOT_TOKEN_TARIFF_BASIS_INVALID", 32);
          if (basis !== "PUBLISHED_GUIDE" && basis !== "PROVIDER_CONFIRMED" && basis !== "OWNER_COMBINED_CAP") fail("CHARTMETRIC_PILOT_TOKEN_TARIFF_BASIS_INVALID", "Token tariff basis must be PUBLISHED_GUIDE, PROVIDER_CONFIRMED or OWNER_COMBINED_CAP.");
          return basis as ChartmetricPilotTariffBasis;
        })(),
      maxExchanges: integer(tokenValue.maxExchanges, "CHARTMETRIC_PILOT_TOKEN_BOUND_INVALID", 0, MAX_PILOT_SUBJECTS),
    },
    maxCredits: integer(accountingValue.maxCredits, "CHARTMETRIC_PILOT_CREDIT_CAP_INVALID", 1, 100_000),
    maxCostMicroUsd: integer(accountingValue.maxCostMicroUsd, "CHARTMETRIC_PILOT_COST_CAP_INVALID", 0, 10_000_000_000),
  };
  const requestedByValue = object(value.requestedBy, "CHARTMETRIC_PILOT_REQUESTED_BY_REQUIRED");
  const requestedBy = {
    actorType: text(requestedByValue.actorType, "CHARTMETRIC_PILOT_ACTOR_TYPE_INVALID", 32),
    actorId: text(requestedByValue.actorId, "CHARTMETRIC_PILOT_ACTOR_ID_INVALID", 256),
  };
  if (!["SYSTEM", "PRODUCT", "OPERATOR"].includes(requestedBy.actorType)) fail("CHARTMETRIC_PILOT_ACTOR_TYPE_INVALID", "Unsupported actor type.");
  const normalizedRequestedBy = requestedBy as ChartmetricPilotRequest["requestedBy"];
  for (const endpoint of endpoints) {
    if (Date.parse(endpoint.tariff.confirmedAt) > Date.parse(createdAt)) {
      fail("CHARTMETRIC_PILOT_TARIFF_FUTURE_DATED", `${endpoint.endpointId}: tariff evidence cannot post-date the pilot request.`, 403);
    }
  }
  if (Date.parse(accounting.observedAt) > Date.parse(createdAt)) {
    fail("CHARTMETRIC_PILOT_PLAN_EVIDENCE_FUTURE_DATED", "Provider plan evidence cannot post-date the pilot request.", 403);
  }

  const plannedAt = new Date(options.now?.() ?? Date.parse(createdAt)).toISOString();
  const pages: ChartmetricPilotPlannedPage[] = [];
  const reused = new Map<string, ChartmetricPilotPlannedPage>();
  const plannedBySubject = new Map(subjects.map((subject) => [subject.subjectId, 0]));
  let plannedPages = 0;
  let coalescedRequests = 0;
  let creditsAvoidedByReuse = 0;
  for (const subject of subjects) {
    const scope = resolveIsolationScope(subject.originatingProduct, {
      isolationMode: "PRIVATE_TENANT_ONLY",
      tenantId: subject.recipient.tenantId,
    });
    for (const endpoint of endpoints) {
      if (subject.reuseExisting?.some((reuse) => reuse.endpointId === endpoint.endpointId)) {
        creditsAvoidedByReuse += endpoint.tariff.creditsPerRequest * endpoint.windows.length * endpoint.pagination.maxPages;
        continue;
      }
      const validated = assertEndpointShape(endpoint, subject, createdAt);
      const selectedItems = endpoint.selection
        ? Array.from({ length: endpoint.selection.maxItems }, (_, index) =>
          endpoint.selection!.itemIds?.[index] ?? `deferred-selected-track-slot:${String(index + 1).padStart(2, "0")}`)
        : [null];
      for (const selectedItem of selectedItems) {
      for (const window of endpoint.windows) {
        for (let page = 0; page < endpoint.pagination.maxPages; page += 1) {
          plannedPages += 1;
          plannedBySubject.set(subject.subjectId, (plannedBySubject.get(subject.subjectId) ?? 0) + 1);
          const queryParams: Record<string, string | readonly string[]> = {
            ...validated.endpoint.queryParams,
            ...(selectedItem ? { selectedTrackRef: selectedItem } : {}),
            limit: String(endpoint.pagination.limit),
          };
          if (endpoint.operation === "ARTIST_FAN_STAT"
            || ["ARTIST_PLAYLISTS", "ARTIST_RADIO", "TRACK_DETAIL"].includes(endpoint.family)) {
            queryParams.since = window.startInclusive.slice(0, 10);
            queryParams.until = new Date(Date.parse(window.endExclusive) - 86_400_000).toISOString().slice(0, 10);
          }
          const endpointPath = selectedItem
            ? validated.endpoint.path.replace("{trackId}", selectedItem)
            : validated.endpoint.path;
          const continuation = endpoint.pagination.mode === "OFFSET"
            ? { offset: page * endpoint.pagination.limit }
            : { cursor: page === 0 ? endpoint.pagination.initialCursor : null, cursorFieldPath: endpoint.pagination.cursorFieldPath, runtimeContinuation: page > 0 };
          if (endpoint.pagination.mode === "OFFSET") queryParams.offset = String(page * endpoint.pagination.limit);
          else queryParams.cursorSlot = String(page);
          const cacheKeySha256 = endpoint.operation
            ? computeChartmetricCacheKey(scope, endpoint.operation, endpointPath, queryParams)
            : createHash("sha256").update(stableJson({
              version: 1,
              isolationScope: scope,
              endpointFamily: endpoint.family,
              path: endpointPath,
              queryParams,
              offlineOnly: true,
            })).digest("hex");
          const seed = `${pilotId}:${subject.subjectId}:${endpoint.endpointId}:${window.windowId}:${page}:${cacheKeySha256}`;
          const costMicroUsd = endpoint.tariff.creditsPerRequest * endpoint.tariff.costPerCreditMicroUsd;
          const existing = reused.get(cacheKeySha256);
          if (existing) {
            if (existing.tariff.tariffId !== endpoint.tariff.tariffId
              || existing.tariff.credits !== endpoint.tariff.creditsPerRequest
              || existing.tariff.costMicroUsd !== costMicroUsd
              || existing.tariff.entitlementEvidenceRef !== endpoint.tariff.entitlementEvidenceRef) {
              fail("CHARTMETRIC_PILOT_DUPLICATE_TARIFF_CONFLICT", "Identical planned scopes require identical confirmed tariff and entitlement evidence.");
            }
            existing.reuse.coalescedWith.push(endpoint.endpointId);
            existing.reuse.creditsAvoided += endpoint.tariff.creditsPerRequest;
            coalescedRequests += 1;
            creditsAvoidedByReuse += endpoint.tariff.creditsPerRequest;
            continue;
          }
          const item: ChartmetricPilotPlannedPage = {
            receiptId: deterministicUuid(`${seed}:receipt`),
            requestId: deterministicUuid(`${seed}:request`),
            idempotencyKey: deterministicUuid(`${seed}:idempotency`),
            correlationId,
            originatingProduct: subject.originatingProduct,
            subjectId: subject.subjectId,
            subjectRole: subject.role,
            canonicalArtistId: subject.canonicalArtistId,
            chartmetricArtistId: subject.chartmetricArtistId,
            verifiedArtistEvidenceRef: subject.verifiedArtistEvidenceRef,
            recipientId: subject.recipient.recipientId,
            recipientEntitlementEvidenceRef: subject.recipient.entitlementEvidenceRef,
            tenantId: subject.recipient.tenantId,
            persistenceTarget: subject.persistenceTarget,
            endpointId: endpoint.endpointId,
            windowId: window.windowId,
            window: { ...window },
            operation: endpoint.operation ?? null,
            endpointFamily: endpoint.family,
            endpointExecution: validated.execution,
            endpointEvidenceRef: validated.evidenceRef,
            selectedItemRef: selectedItem,
            endpointPath,
            queryParams,
            brokerParams: endpoint.operation ? {
              chartmetricArtistId: subject.chartmetricArtistId,
              ...endpoint.params,
              limit: endpoint.pagination.limit,
              offset: endpoint.pagination.mode === "OFFSET" ? page * endpoint.pagination.limit : undefined,
              ...(endpoint.operation === "ARTIST_FAN_STAT"
                || ["ARTIST_PLAYLISTS", "ARTIST_CHARTS"].includes(endpoint.operation)
                ? {
                  since: window.startInclusive.slice(0, 10),
                  until: new Date(Date.parse(window.endExclusive) - 86_400_000).toISOString().slice(0, 10),
                }
                : {}),
            } : null,
            pageIndex: page,
            continuation,
            tariff: {
              tariffId: endpoint.tariff.tariffId,
              tier: endpoint.tariff.tier,
              credits: endpoint.tariff.creditsPerRequest,
              costMicroUsd,
              entitlementEvidenceRef: endpoint.tariff.entitlementEvidenceRef,
              tariffEvidenceRef: endpoint.tariff.tariffEvidenceRef,
              rateBasis: endpoint.tariff.rateBasis,
              entitlementStatus: endpoint.tariff.tier === "PREMIUM"
                ? endpoint.tariff.premiumEntitlementConfirmed ? "CONFIRMED" : "UNVERIFIED"
                : endpoint.tariff.rateBasis === "PROVIDER_CONFIRMED"
                ? "CONFIRMED"
                : "UNVERIFIED",
              conditional: endpoint.tariff.rateBasis === "PUBLISHED_GUIDE"
                || endpoint.tariff.tier === "PREMIUM" && !endpoint.tariff.premiumEntitlementConfirmed,
            },
            profile: {
              profileId: profile.profileId,
              profileVersion: profile.profileVersion,
              artistManagementPolicyId: profile.artistManagementPolicyId,
              providerPlanEvidenceRef: accounting.providerPlanEvidenceRef,
            },
            reuse: {
              scope,
              cacheKeySha256,
              coalescedWith: [],
              creditsAvoided: 0,
              crossSubjectReuseAllowed: false,
            },
            execution: "PLANNED_DORMANT_NO_NETWORK",
          };
          reused.set(cacheKeySha256, item);
          pages.push(item);
        }
      }
      }
    }
  }

  const endpointCredits = pages.reduce((sum, page) => sum + page.tariff.credits, 0);
  const endpointCostMicroUsd = pages.reduce((sum, page) => sum + page.tariff.costMicroUsd, 0);
  const tokenExchangeCredits = accounting.tokenExchange.creditsPerExchange * accounting.tokenExchange.maxExchanges;
  const tokenCostMicroUsd = tokenExchangeCredits
    * accounting.tokenExchange.costPerCreditMicroUsd;
  const maxCredits = endpointCredits + tokenExchangeCredits;
  const maxCostMicroUsd = endpointCostMicroUsd + tokenCostMicroUsd;
  if (maxCredits > accounting.maxCredits || maxCostMicroUsd > accounting.maxCostMicroUsd) {
    fail("CHARTMETRIC_PILOT_COST_CAP_EXCEEDED", `Planned maximum ${maxCredits} credits exceeds the approved pilot cap.`, 403);
  }
  if (maxCredits > CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS) {
    fail("CHARTMETRIC_PILOT_COMBINED_CAP_EXCEEDED", `Planned maximum ${maxCredits} credits exceeds the one-off 220-credit approval.`, 403);
  }

  const bySubject = subjects.map((subject) => {
    const items = pages.filter((page) => page.subjectId === subject.subjectId);
    return {
      subjectId: subject.subjectId,
      role: subject.role,
      originatingProduct: subject.originatingProduct,
      pages: plannedBySubject.get(subject.subjectId) ?? 0,
      uniqueRequests: items.length,
      credits: items.reduce((sum, item) => sum + item.tariff.credits, 0),
      costMicroUsd: items.reduce((sum, item) => sum + item.tariff.costMicroUsd, 0),
      recipientEntitlementStatus: subject.recipient.entitlementStatus,
      liveQualified: false as const,
      holdReasons: [
        ...(subject.recipient.entitlementStatus === "CONFIRMED" ? [] : ["RECIPIENT_ENTITLEMENT_UNVERIFIED"]),
        "DORMANT_LOCAL_EVIDENCE_ONLY",
        "LIVE_PROVIDER_EXECUTION_NOT_ADOPTED",
      ],
    };
  });
  const byProduct = [...new Set(pages.map((page) => page.originatingProduct))].map((originatingProduct) => {
    const items = pages.filter((page) => page.originatingProduct === originatingProduct);
    return {
      originatingProduct,
      pages: items.reduce((sum, item) => sum + 1 + item.reuse.coalescedWith.length, 0),
      uniqueRequests: items.length,
      credits: items.reduce((sum, item) => sum + item.tariff.credits, 0),
      costMicroUsd: items.reduce((sum, item) => sum + item.tariff.costMicroUsd, 0),
    };
  });
  return {
    contractVersion: CHARTMETRIC_PILOT_CONTRACTS.RESULT,
    pilotId,
    correlationId,
    profile,
    status: "PLANNED_DORMANT_NO_NETWORK",
    networkCalls: 0,
    schedulesEnabled: 0,
    providerWrites: 0,
    createdAt: plannedAt,
    totals: {
      subjects: 2,
      windows: endpoints.reduce((sum, endpoint) => sum + endpoint.windows.length, 0),
      plannedPages,
      uniqueRequests: pages.length,
      coalescedRequests,
      endpointCredits,
      tokenExchangeCredits,
      maxCredits,
      maxCostMicroUsd,
      creditsAvoidedByReuse,
    },
    bySubject,
    byProduct,
    accounting,
    requestedBy: normalizedRequestedBy,
    pages,
    constraints: {
      windowsNonOverlapping: true,
      privateTenantIsolation: true,
      benchmarkWorkspacePersistence: false,
      publicOrRedistributableWrite: false,
      liveExecution: false,
    },
  };
}

