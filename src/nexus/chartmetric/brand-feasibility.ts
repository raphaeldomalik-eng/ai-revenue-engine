import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, type ChartmetricBrokerRequest, type ChartmetricOperation } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";

/**
 * One-off Brands & Sponsorship Intelligence feasibility test (MI-21, owner approval 18 December 2026; Prestige-Nexus#137).
 *
 * Six Brand V2 calls at an expected eight credits, against a dedicated allowance of at most ten credits. The token exchange is
 * not a ledger line and the two steps run in two invocations, so two exchanges are reserved conservatively at one credit each:
 * 8 + 2 = 10, the owner ceiling inclusive of any chargeable exchange. The generic `/brand/v2/list` call (one credit) is
 * deliberately not planned, because the GB category list already carries the facets; it exists as step L and is not run. It is unrelated to the weekly MI-16 allowance and never touches it. Two steps:
 *   A  (1 credit)   GET /api/brand/v2/list/by/category (GB, limit 100, offset 0)
 *   BC (7 credits)  GET /api/brand/v2/list/by/subcategory (named from the step A facets); then for two named brand ids
 *                   GET /api/brand/v2/{id} and GET /api/brand/v2/{id}/audience (Premium, 2 credits each)
 * The operator selects the subcategory and the two brands from the actual step A response, so no brand is chosen from
 * documentation examples. Cached responses are never used: a run asks for a one-hour cache age with cached reads off and
 * stops at the first request that is not a fresh, charged live call. Fixed idempotency keys make a repeat a replay that
 * buys nothing. The receipt carries counts, parameters and credit accounting; the provider payloads stay in the broker's
 * shared internal cache (rights: internal research and derived outputs only, no public display or redistribution).
 */
export const BRAND_FEASIBILITY_ID = "brand-feasibility-2026-12-18";
export const BRAND_FEASIBILITY_MAX_CREDITS = 10;
/** Owner-approved one-off UK brand directory (18 Dec): page-run steps may run on an allowance of at most 21 credits. */
export const BRAND_DIRECTORY_MAX_CREDITS = 21;
export const BRAND_FEASIBILITY_COUNTRY = "GB";

export type BrandFeasibilityStep = "A" | "BC" | "L" | "D" | "E" | "F" | "G";

export interface BrandFeasibilityCall {
  id: string;
  operation: ChartmetricOperation;
  expectedCredits: number;
  params: ChartmetricBrokerRequest["params"];
}

export interface BrandFeasibilityInputs {
  step: string;
  subcategory?: string;
  brandIds?: string;
}

export class BrandFeasibilityPlanError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function planBrandFeasibility(input: BrandFeasibilityInputs): BrandFeasibilityCall[] {
  if (input.step === "L") return [{ id: "brand:list", operation: "BRAND_LIST", expectedCredits: 1, params: {} }];
  if (input.step === "A") {
    return [
      {
        id: "brand:list-by-category:GB",
        operation: "BRAND_LIST_BY_CATEGORY",
        expectedCredits: 1,
        params: { countryCode: BRAND_FEASIBILITY_COUNTRY, limit: 100, offset: 0 },
      },
    ];
  }
  const pageRun = /^P:([0-9]{1,4}):([0-9]{1,2})$/.exec(input.step);
  if (pageRun) {
    // Owner-approved one-off UK brand directory (18 Dec): GB category list pages after the retained first page (offsets 100..2000).
    const start = Number(pageRun[1]);
    const count = Number(pageRun[2]);
    if (start < 100 || start > 2000 || start % 100 !== 0 || count < 1 || count > 8 || start + (count - 1) * 100 > 2000) {
      throw new BrandFeasibilityPlanError("BRAND_PAGE_RUN_OUT_OF_RANGE");
    }
    return Array.from({ length: count }, (_, i): BrandFeasibilityCall => {
      const offset = start + i * 100;
      return {
        id: `brand:uk-directory:GB:${offset}`,
        operation: "BRAND_LIST_BY_CATEGORY",
        expectedCredits: 1,
        params: { countryCode: BRAND_FEASIBILITY_COUNTRY, limit: 100, offset },
      };
    });
  }  if (input.step === "F") {
    // Owner-approved facets re-attempt (18 Dec): the step A category call timed out at 20s. New idempotency key, longer timeout.
    return [
      {
        id: "brand:list-by-category-retry:GB",
        operation: "BRAND_LIST_BY_CATEGORY",
        expectedCredits: 1,
        params: { countryCode: BRAND_FEASIBILITY_COUNTRY, limit: 100, offset: 0 },
      },
    ];
  }
  if (input.step === "G") {
    const subcategory = input.subcategory?.trim();
    if (!subcategory) throw new BrandFeasibilityPlanError("BRAND_SUBCATEGORY_NOT_NAMED");
    return [
      {
        id: `brand:list-by-subcategory-retry:GB:${subcategory}`,
        operation: "BRAND_LIST_BY_SUBCATEGORY",
        expectedCredits: 1,
        params: { countryCode: BRAND_FEASIBILITY_COUNTRY, subcategory, limit: 100, offset: 0 },
      },
    ];
  }
  if (input.step === "E") {
    // After the step D detail call (limit 100) never settled: audiences first, then details with the provider default page of 10.
    const ids = (input.brandIds ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    if (ids.length !== 2 || new Set(ids).size !== 2 || !ids.every((id) => /^[0-9]{1,10}$/.test(id))) {
      throw new BrandFeasibilityPlanError("BRAND_IDS_MUST_BE_TWO_DISTINCT_V2_IDS");
    }
    return [
      ...ids.map((brandId): BrandFeasibilityCall => ({ id: `brand:audience:${brandId}`, operation: "BRAND_AUDIENCE", expectedCredits: 2, params: { brandId, platform: "instagram" } })),
      ...ids.map((brandId): BrandFeasibilityCall => ({
        id: `brand:detail-p10:${brandId}`,
        operation: "BRAND_DETAIL",
        expectedCredits: 1,
        params: { brandId, platform: "instagram", limit: 10, offset: 0, sortColumn: "audienceSimilarity", sortOrderDesc: true },
      })),
    ];
  }
  if (input.step === "BC" || input.step === "D") {
    const subcategory = input.subcategory?.trim();
    if (input.step === "BC" && !subcategory) throw new BrandFeasibilityPlanError("BRAND_SUBCATEGORY_NOT_NAMED");
    const ids = (input.brandIds ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    if (ids.length !== 2 || new Set(ids).size !== 2 || !ids.every((id) => /^[0-9]{1,10}$/.test(id))) {
      throw new BrandFeasibilityPlanError("BRAND_IDS_MUST_BE_TWO_DISTINCT_V2_IDS");
    }
    return [
      ...(input.step === "BC"
        ? [
            {
              id: `brand:list-by-subcategory:GB:${subcategory}`,
              operation: "BRAND_LIST_BY_SUBCATEGORY" as const,
              expectedCredits: 1,
              params: { countryCode: BRAND_FEASIBILITY_COUNTRY, subcategory, limit: 100, offset: 0 },
            },
          ]
        : []),
      ...ids.flatMap((brandId): BrandFeasibilityCall[] => [
        {
          id: `brand:detail:${brandId}`,
          operation: "BRAND_DETAIL",
          expectedCredits: 1,
          params: { brandId, platform: "instagram", limit: 100, offset: 0, sortColumn: "audienceSimilarity", sortOrderDesc: true },
        },
        { id: `brand:audience:${brandId}`, operation: "BRAND_AUDIENCE", expectedCredits: 2, params: { brandId, platform: "instagram" } },
      ]),
    ];
  }
  throw new BrandFeasibilityPlanError("BRAND_STEP_INVALID");
}

export interface BrandFeasibilityAllowance {
  allowanceId: string;
  enabled: boolean;
  maxCredits: number;
  creditsConsumed: number;
  creditsReserved: number;
}

export interface BrandFeasibilityExecution {
  callId: string;
  operation: ChartmetricOperation;
  params: ChartmetricBrokerRequest["params"];
  status: string;
  reasonCode: string | null;
  creditsCharged: number;
  authHttpCalls: number;
  servedFromRetained: boolean;
  freshLiveObservation: boolean;
  observedAt: string | null;
  cacheKeySha256: string;
  /** Shape only: top-level keys, row counts and provider totals. Never brand or artist records. */
  shape: Record<string, unknown>;
}

export interface BrandFeasibilityReceipt {
  feasibilityId: string;
  step: string;
  startedAt: string;
  allowance: BrandFeasibilityAllowance | null;
  stoppedBecause: "COMPLETE" | "NO_ALLOWANCE" | "REQUEST_NOT_COMPLETED" | "PLAN_INVALID";
  planError: string | null;
  creditsCharged: number;
  authHttpCalls: number;
  executions: BrandFeasibilityExecution[];
}

const uuid = (seed: string): string => {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = "8";
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Describes a provider payload without copying any record from it. */
export function describeBrandPayload(payload: unknown): Record<string, unknown> {
  const obj = isRecord(payload) ? payload.obj : undefined;
  if (Array.isArray(obj)) return { kind: "array", rows: obj.length, rowKeys: isRecord(obj[0]) ? Object.keys(obj[0]) : [] };
  if (!isRecord(obj)) return { kind: obj === null ? "null" : typeof obj };
  const shape: Record<string, unknown> = { kind: "object", keys: Object.keys(obj) };
  if (Array.isArray(obj.data)) {
    shape.rows = obj.data.length;
    shape.rowKeys = isRecord(obj.data[0]) ? Object.keys(obj.data[0]) : [];
  }
  if (typeof obj.total === "number") shape.total = obj.total;
  if (isRecord(obj.facets)) {
    shape.facetCounts = Object.fromEntries(Object.entries(obj.facets).map(([key, value]) => [key, Array.isArray(value) ? value.length : null]));
  }
  if (Array.isArray(obj.artists)) {
    shape.artists = obj.artists.length;
    shape.artistKeys = isRecord(obj.artists[0]) ? Object.keys(obj.artists[0]) : [];
  }
  if (typeof obj.artist_count === "number") shape.artistCount = obj.artist_count;
  return shape;
}

export async function runBrandFeasibility(
  options: ChartmetricBrokerOptions & {
    allowanceId: string;
    inputs: BrandFeasibilityInputs;
    readAllowance: () => Promise<BrandFeasibilityAllowance | null>;
  },
): Promise<BrandFeasibilityReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const receipt: BrandFeasibilityReceipt = {
    feasibilityId: BRAND_FEASIBILITY_ID,
    step: options.inputs.step,
    startedAt: now.toISOString(),
    allowance: null,
    stoppedBecause: "COMPLETE",
    planError: null,
    creditsCharged: 0,
    authHttpCalls: 0,
    executions: [],
  };

  let plan: BrandFeasibilityCall[];
  try {
    plan = planBrandFeasibility(options.inputs);
  } catch (error) {
    receipt.stoppedBecause = "PLAN_INVALID";
    receipt.planError = error instanceof BrandFeasibilityPlanError ? error.code : "BRAND_PLAN_FAILED";
    return receipt;
  }

  const allowance = await options.readAllowance();
  receipt.allowance = allowance;
  if (
    !allowance ||
    !allowance.enabled ||
    allowance.allowanceId !== options.allowanceId ||
    allowance.maxCredits > (/^P:/.test(options.inputs.step) ? BRAND_DIRECTORY_MAX_CREDITS : BRAND_FEASIBILITY_MAX_CREDITS)
  ) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    return receipt;
  }

  for (const call of plan) {
    const seed = `aire-chartmetric-brand:${BRAND_FEASIBILITY_ID}:${call.id}`;
    const result = await executeChartmetricBrokerRequest(
      {
        contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
        requestId: uuid(`${seed}:${now.toISOString()}:request`),
        idempotencyKey: uuid(`${seed}:idempotency`),
        correlationId: uuid(`${seed}:correlation`),
        originatingProduct: "ai_revenue_engine",
        intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
        licenceConfirmed: true,
        tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null },
        operation: call.operation,
        params: call.params,
        cachePolicy: { maxAgeHours: 1, allowCachedReadWhenLiveDisabled: false },
        gates: { discoveryTariffApproved: true, premiumEntitlementConfirmed: call.operation === "BRAND_AUDIENCE" },
        requestedBy: { actorType: "SYSTEM", actorId: "aire:chartmetric-brand-feasibility" },
        createdAt: now.toISOString(),
      },
      options,
    );
    const completed = result.status === "COMPLETED" && result.usage.creditsCharged > 0;
    receipt.creditsCharged += result.usage.creditsCharged;
    receipt.authHttpCalls += result.usage.authHttpCalls;
    receipt.executions.push({
      callId: call.id,
      operation: call.operation,
      params: call.params,
      status: result.status,
      reasonCode: result.reasonCode,
      creditsCharged: result.usage.creditsCharged,
      authHttpCalls: result.usage.authHttpCalls,
      servedFromRetained: result.status === "CACHED",
      freshLiveObservation: completed,
      observedAt: result.observedAt,
      cacheKeySha256: result.cacheKeySha256,
      shape: describeBrandPayload(result.payload),
    });
    if (!completed) {
      receipt.stoppedBecause = "REQUEST_NOT_COMPLETED";
      break;
    }
  }
  return receipt;
}
