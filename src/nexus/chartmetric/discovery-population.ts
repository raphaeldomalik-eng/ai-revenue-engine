import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, CHARTMETRIC_DISCOVERY_MAX_LIMIT } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";
import { DISCOVERY_PROGRAMME_GENRES } from "./discovery-programme.ts";

/**
 * One-off career-stage population measurement (owner approval, 18 December 2026; Prestige-Nexus#137).
 *
 * Fifteen list calls: five genres by three career stages (Undiscovered, Developing, Mid-level). The only filters are
 * country GB, Spotify monthly listeners 500 to 150,000, the stage and the genre, sorted by monthly listeners descending,
 * limit 200, offset 0. No career trend, career score, first-release or latest-release restriction is sent. The population is
 * the provider-reported `total` in the response metadata; no later page is bought. Alternative is a parent genre and is
 * sent as `tagId`; the other four are sub-genres and are sent as `subTagId`.
 *
 * It runs only against a dedicated allowance of at most sixteen credits (fifteen pages and one conservatively reserved
 * token exchange) whose id is named in the environment, never the monthly programme allowance. Every page has a fixed
 * idempotency key. Cached responses are never used: the run asks for a one-hour cache age with cached reads off, and it stops
 * at any request that is not a fresh, charged live call, so a retained observation can never be reported as a new measurement.
 * Historical responses are for comparison only.
 */
export const DISCOVERY_POPULATION_ID = "stage-population-matrix-2026-12-18";
export const DISCOVERY_POPULATION_LIST_CREDITS = 15;
export const DISCOVERY_POPULATION_MAX_CREDITS = 16;
export const DISCOVERY_POPULATION_LISTENER_RANGE = [500, 150_000] as const;
export const DISCOVERY_POPULATION_GENRES = ["indie-rock", "alternative-rock", "punk", "pop-punk", "alternative"] as const;
export const DISCOVERY_POPULATION_STAGES = ["undiscovered", "developing", "mid-level"] as const;
export type DiscoveryPopulationStage = (typeof DISCOVERY_POPULATION_STAGES)[number];

export interface DiscoveryPopulationQuery {
  id: string;
  genre: string;
  stage: DiscoveryPopulationStage;
  params: {
    countryCode: "GB";
    careerStage: DiscoveryPopulationStage;
    spMonthlyListenersRange: readonly [number, number];
    sortColumn: "sp_monthly_listeners";
    sortOrderDesc: true;
    subTagId?: string;
    tagId?: string;
  };
}

export function planDiscoveryPopulation(): DiscoveryPopulationQuery[] {
  return DISCOVERY_POPULATION_GENRES.flatMap((genre) =>
    DISCOVERY_POPULATION_STAGES.map((stage) => {
      const [, genreId, filter] = DISCOVERY_PROGRAMME_GENRES.find(([name]) => name === genre)!;
      return {
        id: `population:${genre}:${stage}`,
        genre,
        stage,
        params: {
          countryCode: "GB" as const,
          careerStage: stage,
          spMonthlyListenersRange: DISCOVERY_POPULATION_LISTENER_RANGE,
          sortColumn: "sp_monthly_listeners" as const,
          sortOrderDesc: true as const,
          [filter]: genreId,
        },
      };
    }),
  );
}

export interface DiscoveryPopulationAllowance {
  allowanceId: string;
  enabled: boolean;
  maxCredits: number;
  creditsConsumed: number;
  creditsReserved: number;
}

export interface DiscoveryPopulationExecution {
  queryId: string;
  genre: string;
  stage: DiscoveryPopulationStage;
  filter: "subTagId" | "tagId";
  genreId: string;
  status: string;
  reasonCode: string | null;
  creditsCharged: number;
  authHttpCalls: number;
  /** True when the exact request was served from a retained response and nothing was bought. */
  servedFromRetained: boolean;
  /** True only for a live provider call made in this run, charged a credit, with its own observation timestamp. */
  freshLiveObservation: boolean;
  rows: number;
  /** Provider-reported number of matching artists (response metadata `total`). */
  total: number | null;
  /** Pages needed for full coverage at 200 a page. The provider caps offset + limit at 10,000. */
  pagesForFullCoverage: number | null;
  reachableWithinProviderCap: boolean | null;
  cacheKeySha256: string;
  observedAt: string | null;
}

export interface DiscoveryPopulationReceipt {
  populationId: string;
  startedAt: string;
  allowance: DiscoveryPopulationAllowance | null;
  stoppedBecause: "COMPLETE" | "NO_ALLOWANCE" | "REQUEST_NOT_COMPLETED";
  tokenExchangeReserve: number;
  creditsCharged: number;
  authHttpCalls: number;
  query: { filters: Record<string, unknown>; notApplied: string[] };
  executions: DiscoveryPopulationExecution[];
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
 * The run is refused unless the one enabled Music Discovery allowance is the named allowance and holds at most sixteen
 * credits, so it can never draw on the monthly programme allowance. The database reserves each page atomically.
 */
export async function runDiscoveryPopulation(
  options: ChartmetricBrokerOptions & {
    allowanceId: string;
    readAllowance: () => Promise<DiscoveryPopulationAllowance | null>;
  },
): Promise<DiscoveryPopulationReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const plan = planDiscoveryPopulation();
  const receipt: DiscoveryPopulationReceipt = {
    populationId: DISCOVERY_POPULATION_ID,
    startedAt: now.toISOString(),
    allowance: null,
    stoppedBecause: "COMPLETE",
    tokenExchangeReserve: DISCOVERY_POPULATION_MAX_CREDITS - plan.length,
    creditsCharged: 0,
    authHttpCalls: 0,
    query: {
      filters: {
        countryCode: "GB",
        spMonthlyListenersRange: [...DISCOVERY_POPULATION_LISTENER_RANGE],
        careerStages: [...DISCOVERY_POPULATION_STAGES],
        sortColumn: "sp_monthly_listeners",
        sortOrderDesc: true,
        limit: CHARTMETRIC_DISCOVERY_MAX_LIMIT,
        offset: 0,
      },
      notApplied: ["careerTrend", "careerTrendScore", "firstReleaseDaysAgo", "latestRelease"],
    },
    executions: [],
  };

  const allowance = await options.readAllowance();
  receipt.allowance = allowance;
  if (
    !allowance ||
    !allowance.enabled ||
    allowance.allowanceId !== options.allowanceId ||
    allowance.maxCredits > DISCOVERY_POPULATION_MAX_CREDITS
  ) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    return receipt;
  }

  for (const query of plan) {
    const seed = `aire-chartmetric-population:${DISCOVERY_POPULATION_ID}:${query.id}`;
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
        cachePolicy: { maxAgeHours: 1, allowCachedReadWhenLiveDisabled: false },
        gates: { discoveryTariffApproved: true },
        requestedBy: { actorType: "SYSTEM", actorId: "aire:chartmetric-discovery-population" },
        createdAt: now.toISOString(),
      },
      options,
    );
    const { rows, total } = readPage(result.payload);
    // A cached or replayed response is never accepted as a new measurement: only a fresh live call counts.
    const completed = result.status === "COMPLETED" && result.usage.creditsCharged > 0;
    const filter = query.params.tagId ? "tagId" : "subTagId";
    receipt.creditsCharged += result.usage.creditsCharged;
    receipt.authHttpCalls += result.usage.authHttpCalls;
    receipt.executions.push({
      queryId: query.id,
      genre: query.genre,
      stage: query.stage,
      filter,
      genreId: String(query.params.tagId ?? query.params.subTagId),
      status: result.status,
      reasonCode: result.reasonCode,
      creditsCharged: result.usage.creditsCharged,
      authHttpCalls: result.usage.authHttpCalls,
      servedFromRetained: result.status === "CACHED",
      freshLiveObservation: completed,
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


