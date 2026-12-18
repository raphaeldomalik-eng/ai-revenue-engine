import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, CHARTMETRIC_DISCOVERY_MAX_LIMIT } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";
import { DISCOVERY_PROGRAMME_GENRES } from "./discovery-programme.ts";

/**
 * One-off Undiscovered population feasibility test (owner approval, 18 December 2026; Prestige-Nexus#137).
 *
 * Five list calls, one per genre, identical filters apart from the genre: UK, career stage Undiscovered, career trend
 * Steady, Spotify monthly listeners 500 to 150,000, first release within five years (1,825 days). The population is the
 * provider-reported `total` in the response metadata; no further pages are bought. The list endpoint has no latest-release
 * filter, so none is sent and none is claimed.
 *
 * It is separate from the recurring programme. It runs only against a dedicated allowance of at most six credits (five
 * pages and one conservatively reserved token exchange) whose id is named in the environment, never against the monthly
 * programme allowance. Every page has a fixed idempotency key, so running it again replays the stored results and buys nothing.
 */
export const DISCOVERY_FEASIBILITY_ID = "undiscovered-steady-feasibility-2026-12-18";
export const DISCOVERY_FEASIBILITY_MAX_CREDITS = 6;
export const DISCOVERY_FEASIBILITY_FIRST_RELEASE_DAYS = 5 * 365;
export const DISCOVERY_FEASIBILITY_LISTENER_RANGE = [500, 150_000] as const;
export const DISCOVERY_FEASIBILITY_GENRES = ["indie-rock", "alternative-rock", "punk", "pop-punk", "alternative"] as const;

export interface DiscoveryFeasibilityQuery {
  id: string;
  genre: string;
  params: {
    countryCode: "GB";
    careerStage: "undiscovered";
    careerTrend: "steady";
    spMonthlyListenersRange: readonly [number, number];
    firstReleaseDaysAgo: number;
    sortColumn: "sp_monthly_listeners";
    sortOrderDesc: true;
    subTagId?: string;
    tagId?: string;
  };
}

export function planDiscoveryFeasibility(): DiscoveryFeasibilityQuery[] {
  return DISCOVERY_FEASIBILITY_GENRES.map((genre) => {
    const [, genreId, filter] = DISCOVERY_PROGRAMME_GENRES.find(([name]) => name === genre)!;
    return {
      id: `feasibility:${genre}`,
      genre,
      params: {
        countryCode: "GB",
        careerStage: "undiscovered",
        careerTrend: "steady",
        spMonthlyListenersRange: DISCOVERY_FEASIBILITY_LISTENER_RANGE,
        firstReleaseDaysAgo: DISCOVERY_FEASIBILITY_FIRST_RELEASE_DAYS,
        sortColumn: "sp_monthly_listeners",
        sortOrderDesc: true,
        [filter]: genreId,
      },
    };
  });
}

export interface DiscoveryFeasibilityAllowance {
  allowanceId: string;
  enabled: boolean;
  maxCredits: number;
  creditsConsumed: number;
  creditsReserved: number;
}

export interface DiscoveryFeasibilityExecution {
  queryId: string;
  genre: string;
  filter: "subTagId" | "tagId";
  genreId: string;
  status: string;
  reasonCode: string | null;
  creditsCharged: number;
  authHttpCalls: number;
  rows: number;
  /** Provider-reported number of matching artists (response metadata `total`). */
  total: number | null;
  /** Pages needed for full coverage at 200 a page. The provider caps offset + limit at 10,000. */
  pagesForFullCoverage: number | null;
  reachableWithinProviderCap: boolean | null;
  cacheKeySha256: string;
  observedAt: string | null;
}

export interface DiscoveryFeasibilityReceipt {
  feasibilityId: string;
  startedAt: string;
  allowance: DiscoveryFeasibilityAllowance | null;
  stoppedBecause: "COMPLETE" | "NO_ALLOWANCE" | "REQUEST_NOT_COMPLETED";
  tokenExchangeReserve: number;
  creditsCharged: number;
  authHttpCalls: number;
  query: { filters: Record<string, unknown>; latestReleaseFilter: "NOT_SUPPORTED_BY_ENDPOINT" };
  executions: DiscoveryFeasibilityExecution[];
}

const uuid = (seed: string): string => {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = "8";
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
};

const readPage = (payload: unknown): { rows: unknown[]; total: number | null } => {
  const page = (payload as { obj?: { obj?: unknown; total?: unknown } } | null)?.obj;
  return { rows: Array.isArray(page?.obj) ? page.obj : [], total: typeof page?.total === "number" ? page.total : null };
};

/**
 * The run is refused unless the one enabled Music Discovery allowance is the named feasibility allowance and holds at most
 * six credits, so it can never draw on the monthly programme allowance. The database reserves each page atomically.
 */
export async function runDiscoveryFeasibility(
  options: ChartmetricBrokerOptions & {
    allowanceId: string;
    readAllowance: () => Promise<DiscoveryFeasibilityAllowance | null>;
  },
): Promise<DiscoveryFeasibilityReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const plan = planDiscoveryFeasibility();
  const receipt: DiscoveryFeasibilityReceipt = {
    feasibilityId: DISCOVERY_FEASIBILITY_ID,
    startedAt: now.toISOString(),
    allowance: null,
    stoppedBecause: "COMPLETE",
    tokenExchangeReserve: DISCOVERY_FEASIBILITY_MAX_CREDITS - plan.length,
    creditsCharged: 0,
    authHttpCalls: 0,
    query: {
      filters: {
        countryCode: "GB",
        careerStage: "undiscovered",
        careerTrend: "steady",
        spMonthlyListenersRange: [...DISCOVERY_FEASIBILITY_LISTENER_RANGE],
        firstReleaseDaysAgo: DISCOVERY_FEASIBILITY_FIRST_RELEASE_DAYS,
        sortColumn: "sp_monthly_listeners",
        sortOrderDesc: true,
        limit: CHARTMETRIC_DISCOVERY_MAX_LIMIT,
        offset: 0,
      },
      latestReleaseFilter: "NOT_SUPPORTED_BY_ENDPOINT",
    },
    executions: [],
  };

  const allowance = await options.readAllowance();
  receipt.allowance = allowance;
  if (
    !allowance ||
    !allowance.enabled ||
    allowance.allowanceId !== options.allowanceId ||
    allowance.maxCredits > DISCOVERY_FEASIBILITY_MAX_CREDITS
  ) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    return receipt;
  }

  for (const query of plan) {
    const seed = `aire-chartmetric-feasibility:${DISCOVERY_FEASIBILITY_ID}:${query.id}`;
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
        operation: "DISCOVERY_ARTIST_FILTER",
        params: { ...query.params, limit: CHARTMETRIC_DISCOVERY_MAX_LIMIT, offset: 0 },
        cachePolicy: { maxAgeHours: 720, allowCachedReadWhenLiveDisabled: true },
        gates: { discoveryTariffApproved: true },
        requestedBy: { actorType: "SYSTEM", actorId: "aire:chartmetric-discovery-feasibility" },
        createdAt: now.toISOString(),
      },
      options,
    );
    const { rows, total } = readPage(result.payload);
    const completed = result.status === "COMPLETED" || result.status === "CACHED";
    const filter = query.params.tagId ? "tagId" : "subTagId";
    receipt.creditsCharged += result.usage.creditsCharged;
    receipt.authHttpCalls += result.usage.authHttpCalls;
    receipt.executions.push({
      queryId: query.id,
      genre: query.genre,
      filter,
      genreId: String(query.params.tagId ?? query.params.subTagId),
      status: result.status,
      reasonCode: result.reasonCode,
      creditsCharged: result.usage.creditsCharged,
      authHttpCalls: result.usage.authHttpCalls,
      rows: rows.length,
      total,
      pagesForFullCoverage: total === null ? null : Math.ceil(total / CHARTMETRIC_DISCOVERY_MAX_LIMIT),
      reachableWithinProviderCap: total === null ? null : total <= 10_000,
      cacheKeySha256: result.cacheKeySha256,
      observedAt: result.observedAt,
    });
    if (!completed) {
      receipt.stoppedBecause = "REQUEST_NOT_COMPLETED";
      break;
    }
  }
  return receipt;
}
