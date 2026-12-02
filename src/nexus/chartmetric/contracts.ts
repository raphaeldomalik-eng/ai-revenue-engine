import { createHash } from "node:crypto";

/**
 * Shared Chartmetric Broker contracts and licence/isolation policy for AIRE.
 *
 * Architectural authority:
 * - Consolidated Intelligence Architecture (1 Dec 2026): AIRE owns shared metered
 *   external provider execution, permanent Chartmetric credential custody, unified
 *   credit ledger, shared response caching, and scheduled refresh coordination.
 * - Chartmetric Developer API licensing (5 Nov 2026 support correspondence;
 *   governing API terms prevail):
 *     * PERMITTED: internal research/analysis, internal data warehouses/lakes,
 *       non-public client/partner reports (e.g. private Artist OS workspace), and
 *       public-facing Derived Outputs where raw Chartmetric data is combined/enriched
 *       and NOT individually identifiable or separately extractable.
 *     * PROHIBITED: public standalone display of raw Chartmetric data, resale or
 *       charging for access to Chartmetric data, redistribution/syndication/API/feed/
 *       bot/MCP exposure, bulk database cloning, third-party AI model training, and
 *       cross-tenant leakage of private Artist OS workspace records.
 */
export const CHARTMETRIC_BROKER_CONTRACTS = Object.freeze({
  REQUEST: "aire.chartmetric-broker-request.v1",
  RESULT: "aire.chartmetric-broker-result.v1",
  STATUS: "aire.chartmetric-budget-status.v1",
} as const);

export const CHARTMETRIC_PROVIDER_ID = "chartmetric" as const;
export const CHARTMETRIC_CREDIT_COST_MICRO_USD = 10_000; // Reconciled 2026-11-27: $5.00 / 500 credits = $0.01/credit (1 credit per request)
export const CHARTMETRIC_DISCOVERY_MAX_LIMIT = 25;
export const CHARTMETRIC_DISCOVERY_MAX_OFFSET = 100;

export const CHARTMETRIC_CONSUMERS = [
  "artist_career_platform",
  "prestige_intelligence",
  "prestige_nexus",
  "ai_revenue_engine",
] as const;
export type ChartmetricConsumerProduct = (typeof CHARTMETRIC_CONSUMERS)[number];

export const CHARTMETRIC_INTENDED_USES = [
  "INTERNAL_RESEARCH_ANALYSIS",
  "NON_PUBLIC_CLIENT_WORKSPACE",
  "DERIVED_OUTPUT_INPUT",
] as const;
export type ChartmetricIntendedUse = (typeof CHARTMETRIC_INTENDED_USES)[number];

export const CHARTMETRIC_ISOLATION_MODES = [
  "SHARED_INTERNAL",
  "PRIVATE_TENANT_ONLY",
] as const;
export type ChartmetricIsolationMode = (typeof CHARTMETRIC_ISOLATION_MODES)[number];

export const CHARTMETRIC_OPERATIONS = [
  "ARTIST_PROFILE",
  "ARTIST_CM_STATS",
  "ARTIST_GET_IDS",
  "GENRE_TAXONOMY",
  "DISCOVERY_ARTIST_FILTER",
  "ARTIST_FAN_STAT",
] as const;
export type ChartmetricOperation = (typeof CHARTMETRIC_OPERATIONS)[number];

export const CHARTMETRIC_ID_SOURCES = [
  "spotify",
  "apple",
  "youtube",
  "instagram",
  "tiktok",
  "deezer",
  "soundcloud",
] as const;
export type ChartmetricIdSource = (typeof CHARTMETRIC_ID_SOURCES)[number];

export const CHARTMETRIC_FAN_STAT_SOURCES = [
  "spotify",
  "instagram",
  "tiktok",
  "youtube_channel",
  "deezer",
  "soundcloud",
] as const;
export type ChartmetricFanStatSource = (typeof CHARTMETRIC_FAN_STAT_SOURCES)[number];

export interface ChartmetricRightsMetadata {
  licenceClass: "STRICT_INTERNAL_DERIVED_OUTPUTS_ONLY_2026_11_05";
  intendedUse: ChartmetricIntendedUse;
  rawPublicDisplayAllowed: false;
  redistributionAllowed: false;
  thirdPartyApiOrMcpAllowed: false;
  thirdPartyAiTrainingAllowed: false;
  attributionRequired: true;
  retentionDays: number;
  isolationScope: string;
}

export interface ChartmetricProhibitedUseFlags {
  publicStandaloneDisplay?: boolean;
  redistributeToThirdParty?: boolean;
  exposeViaApiOrMcp?: boolean;
  trainThirdPartyAiModel?: boolean;
  bulkDatabaseClone?: boolean;
  resellOrChargeForAccess?: boolean;
}

export interface ChartmetricTenantScope {
  isolationMode: ChartmetricIsolationMode;
  tenantId: string | null;
}

export interface ChartmetricBrokerRequest {
  contractVersion: typeof CHARTMETRIC_BROKER_CONTRACTS.REQUEST;
  requestId: string;
  idempotencyKey: string;
  correlationId: string;
  originatingProduct: ChartmetricConsumerProduct;
  intendedUse: ChartmetricIntendedUse;
  licenceConfirmed: true;
  prohibitedUseFlags?: ChartmetricProhibitedUseFlags;
  tenantScope: ChartmetricTenantScope;
  operation: ChartmetricOperation;
  params: {
    chartmetricArtistId?: string;
    source?: string;
    externalId?: string;
    field?: string;
    tagId?: string;
    countryCode?: string;
    spMonthlyListenersRange?: readonly [number, number];
    limit?: number;
    offset?: number;
  };
  cachePolicy: {
    maxAgeHours: number;
    allowCachedReadWhenLiveDisabled: boolean;
  };
  gates: {
    discoveryTariffApproved: boolean;
    statPathConfirmed: boolean;
  };
  requestedBy: {
    actorType: "SYSTEM" | "PRODUCT" | "OPERATOR";
    actorId: string;
  };
  createdAt: string;
}

export interface ResolvedChartmetricEndpoint {
  path: string;
  queryParams: Record<string, string | readonly string[]>;
  estimatedCredits: number;
  estimatedCostMicroUsd: number;
  defaultTtlHours: number;
}

export interface ChartmetricBrokerResult {
  contractVersion: typeof CHARTMETRIC_BROKER_CONTRACTS.RESULT;
  requestId: string;
  idempotencyKey: string;
  correlationId: string;
  originatingProduct: ChartmetricConsumerProduct;
  operation: ChartmetricOperation;
  status: "COMPLETED" | "CACHED" | "DENIED" | "UNAVAILABLE" | "FAILED";
  reasonCode: string | null;
  cacheHit: boolean;
  cacheKeySha256: string;
  isolationScope: string;
  observedAt: string | null;
  expiresAt: string | null;
  rights: ChartmetricRightsMetadata;
  usage: {
    creditsReserved: number;
    creditsCharged: number;
    costMicroUsd: number;
    liveHttpCalls: number;
    rateLimitRemaining: number | null;
    rateLimitResetAt: string | null;
  };
  payload: unknown;
}

export interface ChartmetricBudgetStatus {
  contractVersion: typeof CHARTMETRIC_BROKER_CONTRACTS.STATUS;
  providerId: typeof CHARTMETRIC_PROVIDER_ID;
  custodianRepo: "raphaeldomalik-eng/ai-revenue-engine";
  credentialCustody: {
    envKeyName: "CHARTMETRIC_REFRESH_TOKEN";
    configured: boolean;
    liveSwitchEnvKeyName: "AIRE_CHARTMETRIC_LIVE_ENABLED";
    liveEnabled: boolean;
  };
  allowance: {
    allowanceId: string | null;
    enabled: boolean;
    maxCredits: number;
    creditsConsumed: number;
    creditsReserved: number;
    creditsRemaining: number;
    costPerCreditMicroUsd: number;
    validFrom: string | null;
    validUntil: string | null;
  };
  cache: {
    activeSharedEntries: number;
    activePrivateTenantEntries: number;
    totalCacheHits: number;
  };
  schedules: {
    totalSchedules: number;
    enabledSchedules: number;
    dueNow: number;
  };
  observedAt: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NUMERIC_ID_RE = /^[0-9]{1,12}$/;
const TAG_ID_RE = /^[0-9]{1,8}$/;
const EXTERNAL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TENANT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const FAN_STAT_FIELD_RE = /^[a-z0-9_]{1,64}$/;

export class ChartmetricBrokerContractError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 422) {
    super(message);
    this.name = "ChartmetricBrokerContractError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function fail(code: string, message: string, httpStatus = 422): never {
  throw new ChartmetricBrokerContractError(code, message, httpStatus);
}

function requireObject(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(code, `${code}: expected object`);
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, code: string, max = 512): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    fail(code, `${code}: invalid string`);
  }
  return value.trim();
}

function requireUuid(value: unknown, code: string): string {
  const s = requireText(value, code, 64);
  if (!UUID_RE.test(s)) fail(code, `${code}: expected UUID`);
  return s;
}

function requireIso(value: unknown, code: string): string {
  const s = requireText(value, code, 64);
  if (!Number.isFinite(Date.parse(s))) fail(code, `${code}: invalid ISO timestamp`);
  return new Date(s).toISOString();
}

function requireEnum<T extends readonly string[]>(value: unknown, allowed: T, code: string): T[number] {
  const s = requireText(value, code, 128);
  if (!allowed.includes(s)) fail(code, `${code}: unsupported value ${s}`);
  return s as T[number];
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Computes the strict isolation scope string used to partition the broker cache.
 * Private Artist OS (ACP) workspace records are NEVER mixed into `SHARED_INTERNAL`.
 */
export function resolveIsolationScope(
  originatingProduct: ChartmetricConsumerProduct,
  tenantScope: ChartmetricTenantScope,
): string {
  if (tenantScope.isolationMode === "PRIVATE_TENANT_ONLY") {
    if (!tenantScope.tenantId || !TENANT_ID_RE.test(tenantScope.tenantId)) {
      fail("CHARTMETRIC_TENANT_SCOPE_REQUIRED", "Private tenant isolation requires a valid tenantId.", 403);
    }
    return `PRIVATE_TENANT:${originatingProduct}:${tenantScope.tenantId}`;
  }
  return "SHARED_INTERNAL";
}

export function buildChartmetricRights(
  intendedUse: ChartmetricIntendedUse,
  isolationScope: string,
): ChartmetricRightsMetadata {
  return {
    licenceClass: "STRICT_INTERNAL_DERIVED_OUTPUTS_ONLY_2026_11_05",
    intendedUse,
    rawPublicDisplayAllowed: false,
    redistributionAllowed: false,
    thirdPartyApiOrMcpAllowed: false,
    thirdPartyAiTrainingAllowed: false,
    attributionRequired: true,
    retentionDays: 365,
    isolationScope,
  };
}

/**
 * Validates and resolves a Chartmetric broker request, enforcing:
 *  1. 5 Nov 2026 licence rules (hard fail on prohibited uses or missing confirmation);
 *  2. Strict Artist OS (ACP) private tenant isolation;
 *  3. Allow-listed OpenAPI 1.0.1746 paths and bounded query parameters;
 *  4. Fail-closed tariff/path gates for discovery filter and unverified fan-stat paths.
 */
export function validateChartmetricBrokerRequest(input: unknown): {
  request: ChartmetricBrokerRequest;
  endpoint: ResolvedChartmetricEndpoint;
  isolationScope: string;
  cacheKeySha256: string;
  rights: ChartmetricRightsMetadata;
} {
  const v = requireObject(input, "CHARTMETRIC_REQUEST_INVALID");
  const contractVersion = requireEnum(
    v.contractVersion,
    [CHARTMETRIC_BROKER_CONTRACTS.REQUEST] as const,
    "CHARTMETRIC_CONTRACT_VERSION_INVALID",
  );
  const requestId = requireUuid(v.requestId, "CHARTMETRIC_REQUEST_ID_INVALID");
  const idempotencyKey = requireUuid(v.idempotencyKey, "CHARTMETRIC_IDEMPOTENCY_KEY_INVALID");
  const correlationId = requireUuid(v.correlationId, "CHARTMETRIC_CORRELATION_ID_INVALID");
  const originatingProduct = requireEnum(v.originatingProduct, CHARTMETRIC_CONSUMERS, "CHARTMETRIC_CONSUMER_INVALID");
  const intendedUse = requireEnum(v.intendedUse, CHARTMETRIC_INTENDED_USES, "CHARTMETRIC_INTENDED_USE_FORBIDDEN");

  if (v.licenceConfirmed !== true) {
    fail(
      "CHARTMETRIC_LICENCE_CONFIRMATION_REQUIRED",
      "Explicit Chartmetric licence confirmation (5 Nov 2026 terms) is required before any execution.",
      403,
    );
  }

  // Hard-block any prohibited use flag per 5 Nov 2026 Chartmetric licensing terms.
  const prohibited = v.prohibitedUseFlags && typeof v.prohibitedUseFlags === "object"
    ? (v.prohibitedUseFlags as Record<string, unknown>)
    : {};
  const forbiddenKeys: Array<[keyof ChartmetricProhibitedUseFlags, string]> = [
    ["publicStandaloneDisplay", "CHARTMETRIC_LICENCE_PUBLIC_RAW_DISPLAY_PROHIBITED"],
    ["redistributeToThirdParty", "CHARTMETRIC_LICENCE_REDISTRIBUTION_PROHIBITED"],
    ["exposeViaApiOrMcp", "CHARTMETRIC_LICENCE_API_OR_MCP_EXPOSURE_PROHIBITED"],
    ["trainThirdPartyAiModel", "CHARTMETRIC_LICENCE_AI_TRAINING_PROHIBITED"],
    ["bulkDatabaseClone", "CHARTMETRIC_LICENCE_BULK_CLONE_PROHIBITED"],
    ["resellOrChargeForAccess", "CHARTMETRIC_LICENCE_RESALE_PROHIBITED"],
  ];
  for (const [flag, code] of forbiddenKeys) {
    if (prohibited[flag] === true) {
      fail(code, `Chartmetric licence prohibits ${flag}.`, 403);
    }
  }

  // Tenant isolation check: Artist OS private workspace requests MUST stay isolated per tenant.
  const rawScope = requireObject(v.tenantScope ?? { isolationMode: "SHARED_INTERNAL", tenantId: null }, "CHARTMETRIC_TENANT_SCOPE_INVALID");
  const isolationMode = requireEnum(rawScope.isolationMode, CHARTMETRIC_ISOLATION_MODES, "CHARTMETRIC_ISOLATION_MODE_INVALID");
  const tenantId = rawScope.tenantId == null ? null : requireText(rawScope.tenantId, "CHARTMETRIC_TENANT_ID_INVALID", 128);
  if (tenantId !== null && !TENANT_ID_RE.test(tenantId)) {
    fail("CHARTMETRIC_TENANT_ID_INVALID", "Tenant ID contains disallowed characters.", 422);
  }

  if (intendedUse === "NON_PUBLIC_CLIENT_WORKSPACE" && (isolationMode !== "PRIVATE_TENANT_ONLY" || !tenantId)) {
    fail(
      "CHARTMETRIC_PRIVATE_WORKSPACE_ISOLATION_REQUIRED",
      "NON_PUBLIC_CLIENT_WORKSPACE requires PRIVATE_TENANT_ONLY isolation with a non-empty tenantId.",
      403,
    );
  }

  if (originatingProduct === "artist_career_platform" && (isolationMode !== "PRIVATE_TENANT_ONLY" || !tenantId)) {
    fail(
      "CHARTMETRIC_ACP_TENANT_ISOLATION_REQUIRED",
      "Artist OS (ACP) requests must preserve private artist tenant isolation (PRIVATE_TENANT_ONLY + tenantId).",
      403,
    );
  }

  const tenantScope: ChartmetricTenantScope = { isolationMode, tenantId };
  const isolationScope = resolveIsolationScope(originatingProduct, tenantScope);

  const operation = requireEnum(v.operation, CHARTMETRIC_OPERATIONS, "CHARTMETRIC_OPERATION_INVALID");
  const rawParams = v.params == null ? {} : requireObject(v.params, "CHARTMETRIC_PARAMS_INVALID");

  const rawCache = v.cachePolicy == null ? {} : requireObject(v.cachePolicy, "CHARTMETRIC_CACHE_POLICY_INVALID");
  const maxAgeHoursRaw = rawCache.maxAgeHours == null ? 168 : Number(rawCache.maxAgeHours);
  if (!Number.isFinite(maxAgeHoursRaw) || maxAgeHoursRaw < 1 || maxAgeHoursRaw > 24 * 90) {
    fail("CHARTMETRIC_CACHE_TTL_INVALID", "maxAgeHours must be between 1 and 2160 hours.");
  }
  const allowCachedReadWhenLiveDisabled = rawCache.allowCachedReadWhenLiveDisabled !== false;

  const rawGates = v.gates == null ? {} : requireObject(v.gates, "CHARTMETRIC_GATES_INVALID");
  const gates = {
    discoveryTariffApproved: rawGates.discoveryTariffApproved === true,
    statPathConfirmed: rawGates.statPathConfirmed === true,
  };

  const rawRequestedBy = requireObject(v.requestedBy, "CHARTMETRIC_REQUESTED_BY_INVALID");
  const requestedBy = {
    actorType: requireEnum(rawRequestedBy.actorType, ["SYSTEM", "PRODUCT", "OPERATOR"] as const, "CHARTMETRIC_ACTOR_TYPE_INVALID"),
    actorId: requireText(rawRequestedBy.actorId, "CHARTMETRIC_ACTOR_ID_INVALID", 256),
  };
  const createdAt = requireIso(v.createdAt, "CHARTMETRIC_CREATED_AT_INVALID");

  const { normalizedParams, endpoint } = resolveOperationEndpoint(operation, rawParams, gates);

  const request: ChartmetricBrokerRequest = {
    contractVersion,
    requestId,
    idempotencyKey,
    correlationId,
    originatingProduct,
    intendedUse,
    licenceConfirmed: true,
    tenantScope,
    operation,
    params: normalizedParams,
    cachePolicy: {
      maxAgeHours: Math.floor(maxAgeHoursRaw),
      allowCachedReadWhenLiveDisabled,
    },
    gates,
    requestedBy,
    createdAt,
  };

  // Cache key intentionally excludes requestId / idempotencyKey / originatingProduct (for SHARED_INTERNAL)
  // so duplicate requests across PI, Nexus, and AIRE deduplicate onto the single cached observation.
  // Private ACP requests include `PRIVATE_TENANT:artist_career_platform:<tenantId>` so tenants never cross-read.
  const cacheKeySha256 = computeChartmetricCacheKey(isolationScope, operation, endpoint.path, endpoint.queryParams);
  const rights = buildChartmetricRights(intendedUse, isolationScope);

  return { request, endpoint, isolationScope, cacheKeySha256, rights };
}

export function computeChartmetricCacheKey(
  isolationScope: string,
  operation: ChartmetricOperation,
  path: string,
  queryParams: Record<string, string | readonly string[]>,
): string {
  return createHash("sha256")
    .update(stableJson({ version: 1, isolationScope, operation, path, queryParams }))
    .digest("hex");
}

function resolveOperationEndpoint(
  operation: ChartmetricOperation,
  rawParams: Record<string, unknown>,
  gates: { discoveryTariffApproved: boolean; statPathConfirmed: boolean },
): {
  normalizedParams: ChartmetricBrokerRequest["params"];
  endpoint: ResolvedChartmetricEndpoint;
} {
  if (operation === "GENRE_TAXONOMY") {
    return {
      normalizedParams: {},
      endpoint: {
        path: "/api/genres",
        queryParams: {},
        estimatedCredits: 1,
        estimatedCostMicroUsd: CHARTMETRIC_CREDIT_COST_MICRO_USD,
        defaultTtlHours: 24 * 30,
      },
    };
  }

  if (operation === "ARTIST_PROFILE" || operation === "ARTIST_CM_STATS") {
    const chartmetricArtistId = requireText(rawParams.chartmetricArtistId, "CHARTMETRIC_ARTIST_ID_INVALID", 16);
    if (!NUMERIC_ID_RE.test(chartmetricArtistId)) {
      fail("CHARTMETRIC_ARTIST_ID_INVALID", "chartmetricArtistId must be 1-12 digits.");
    }
    return {
      normalizedParams: { chartmetricArtistId },
      endpoint: {
        path: operation === "ARTIST_PROFILE"
          ? `/api/artist/${chartmetricArtistId}`
          : `/api/artist/${chartmetricArtistId}/cmStats`,
        queryParams: {},
        estimatedCredits: 1,
        estimatedCostMicroUsd: CHARTMETRIC_CREDIT_COST_MICRO_USD,
        defaultTtlHours: 168,
      },
    };
  }

  if (operation === "ARTIST_GET_IDS") {
    const source = requireEnum(rawParams.source, CHARTMETRIC_ID_SOURCES, "CHARTMETRIC_ID_SOURCE_INVALID");
    const externalId = requireText(rawParams.externalId, "CHARTMETRIC_EXTERNAL_ID_INVALID", 64);
    if (!EXTERNAL_ID_RE.test(externalId)) {
      fail("CHARTMETRIC_EXTERNAL_ID_INVALID", "externalId format is invalid.");
    }
    return {
      normalizedParams: { source, externalId },
      endpoint: {
        path: `/api/artist/${source}/${externalId}/get-ids`,
        queryParams: {},
        estimatedCredits: 1,
        estimatedCostMicroUsd: CHARTMETRIC_CREDIT_COST_MICRO_USD,
        defaultTtlHours: 24 * 30,
      },
    };
  }

  if (operation === "DISCOVERY_ARTIST_FILTER") {
    if (!gates.discoveryTariffApproved) {
      fail(
        "CHARTMETRIC_DISCOVERY_TARIFF_UNVERIFIED",
        "DISCOVERY_ARTIST_FILTER requires explicit discoveryTariffApproved=true.",
        403,
      );
    }
    const limit = Number(rawParams.limit ?? 25);
    const offset = Number(rawParams.offset ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > CHARTMETRIC_DISCOVERY_MAX_LIMIT) {
      fail("CHARTMETRIC_DISCOVERY_LIMIT_INVALID", `limit must be an integer between 1 and ${CHARTMETRIC_DISCOVERY_MAX_LIMIT}.`);
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > CHARTMETRIC_DISCOVERY_MAX_OFFSET) {
      fail("CHARTMETRIC_DISCOVERY_OFFSET_INVALID", `offset must be an integer between 0 and ${CHARTMETRIC_DISCOVERY_MAX_OFFSET}.`);
    }
    const queryParams: Record<string, string | readonly string[]> = {
      limit: String(limit),
      offset: String(offset),
    };
    const normalizedParams: ChartmetricBrokerRequest["params"] = { limit, offset };
    if (rawParams.tagId != null) {
      const tagId = requireText(String(rawParams.tagId), "CHARTMETRIC_TAG_ID_INVALID", 8);
      if (!TAG_ID_RE.test(tagId)) fail("CHARTMETRIC_TAG_ID_INVALID", "tagId must be 1-8 digits.");
      queryParams.tagId = tagId;
      normalizedParams.tagId = tagId;
    }
    if (rawParams.countryCode != null) {
      const countryCode = requireText(rawParams.countryCode, "CHARTMETRIC_COUNTRY_CODE_INVALID", 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(countryCode)) fail("CHARTMETRIC_COUNTRY_CODE_INVALID", "countryCode must be ISO-2.");
      queryParams.code2 = countryCode;
      normalizedParams.countryCode = countryCode;
    }
    if (rawParams.spMonthlyListenersRange != null) {
      if (!Array.isArray(rawParams.spMonthlyListenersRange) || rawParams.spMonthlyListenersRange.length !== 2) {
        fail("CHARTMETRIC_SP_ML_RANGE_INVALID", "spMonthlyListenersRange must be [min, max].");
      }
      const [minRaw, maxRaw] = rawParams.spMonthlyListenersRange;
      const min = Number(minRaw);
      const max = Number(maxRaw);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
        fail("CHARTMETRIC_SP_ML_RANGE_INVALID", "Invalid spMonthlyListenersRange bounds.");
      }
      const bounds: readonly [number, number] = [Math.floor(min), Math.floor(max)];
      queryParams["sp_ml[]"] = [String(bounds[0]), String(bounds[1])];
      normalizedParams.spMonthlyListenersRange = bounds;
    }
    return {
      normalizedParams,
      endpoint: {
        path: "/api/artist/list/filter",
        queryParams,
        estimatedCredits: 1,
        estimatedCostMicroUsd: CHARTMETRIC_CREDIT_COST_MICRO_USD,
        defaultTtlHours: 168,
      },
    };
  }

  // ARTIST_FAN_STAT — unverified path gated fail-closed
  if (!gates.statPathConfirmed) {
    fail(
      "CHARTMETRIC_STAT_PATH_UNCONFIRMED",
      "ARTIST_FAN_STAT requires explicit statPathConfirmed=true after endpoint confirmation.",
      403,
    );
  }
  const chartmetricArtistId = requireText(rawParams.chartmetricArtistId, "CHARTMETRIC_ARTIST_ID_INVALID", 16);
  if (!NUMERIC_ID_RE.test(chartmetricArtistId)) {
    fail("CHARTMETRIC_ARTIST_ID_INVALID", "chartmetricArtistId must be 1-12 digits.");
  }
  const source = requireEnum(rawParams.source, CHARTMETRIC_FAN_STAT_SOURCES, "CHARTMETRIC_FAN_STAT_SOURCE_INVALID");
  const field = requireText(rawParams.field, "CHARTMETRIC_FAN_STAT_FIELD_INVALID", 64);
  if (!FAN_STAT_FIELD_RE.test(field)) {
    fail("CHARTMETRIC_FAN_STAT_FIELD_INVALID", "Invalid fan stat field.");
  }
  return {
    normalizedParams: { chartmetricArtistId, source, field },
    endpoint: {
      path: `/api/artist/${chartmetricArtistId}/stat/${source}`,
      queryParams: { field },
      estimatedCredits: 1,
      estimatedCostMicroUsd: CHARTMETRIC_CREDIT_COST_MICRO_USD,
      defaultTtlHours: 168,
    },
  };
}
