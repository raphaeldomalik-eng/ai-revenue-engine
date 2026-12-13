import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, CHARTMETRIC_DISCOVERY_MAX_LIMIT } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";

/**
 * Music Discovery Pilot V2 (owner approval, 8 December 2026: 35 credits, hard cap 40).
 *
 * The recovered queries are the ones run on 25 November 2026 and retained with their receipts:
 * UK artists in indie rock (sub-genre 501169) by Chartmetric career stage. The extension queries
 * repeat that same shape across the neighbouring genres in scope, until the pilot budget is used.
 * The first page of the recovered "undiscovered" query is not bought again.
 */
export const CHARTMETRIC_DISCOVERY_PILOT_BUDGET = 35;

export interface ChartmetricDiscoveryQuery {
  id: string;
  origin: "RECOVERED_25_NOV" | "PILOT_V2_EXTENSION";
  params: {
    countryCode: "GB";
    subTagId: string;
    careerStage?: "undiscovered" | "developing";
    firstReleaseDaysAgo?: number;
    sortColumn: "sp_monthly_listeners";
    sortOrderDesc: boolean;
  };
  startOffset: number;
  maxPages: number;
}

const recovered = (
  id: string,
  params: Partial<ChartmetricDiscoveryQuery["params"]>,
  startOffset: number,
  maxPages: number,
): ChartmetricDiscoveryQuery => ({
  id,
  origin: "RECOVERED_25_NOV",
  params: { countryCode: "GB", subTagId: "501169", sortColumn: "sp_monthly_listeners", sortOrderDesc: false, ...params },
  startOffset,
  maxPages,
});

const EXTENSION_GENRES = [
  ["punk", "501168"],
  ["post-punk", "507772"],
  ["alternative-rock", "501167"],
  ["pop-punk", "501706"],
  ["indie-pop", "501160"],
  ["emo", "501460"],
  ["shoegaze", "501763"],
  ["grunge", "501173"],
  ["alternative", "501132"],
] as const;

const extension = (careerStage: "undiscovered" | "developing", maxPages: number): ChartmetricDiscoveryQuery[] =>
  EXTENSION_GENRES.map(([name, subTagId]) => ({
    id: `${name}-${careerStage}`,
    origin: "PILOT_V2_EXTENSION",
    // Largest audiences first, so a page cut off by the budget keeps the artists with most evidence.
    params: { countryCode: "GB", subTagId, careerStage, sortColumn: "sp_monthly_listeners", sortOrderDesc: true },
    startOffset: 0,
    maxPages,
  }));

export const CHARTMETRIC_DISCOVERY_PILOT_QUERIES: readonly ChartmetricDiscoveryQuery[] = Object.freeze([
  recovered("indie-rock-developing", { careerStage: "developing" }, 0, 2),
  recovered("indie-rock-undiscovered", { careerStage: "undiscovered" }, 200, 4),
  recovered("indie-rock-first-release-365d", { firstReleaseDaysAgo: 365 }, 0, 1),
  ...extension("developing", 2),
  ...extension("undiscovered", 2),
]);

export interface ChartmetricDiscoveryExecution {
  queryId: string;
  offset: number;
  status: string;
  reasonCode: string | null;
  creditsCharged: number;
  rows: number;
  total: number | null;
  cacheKeySha256: string;
}

export interface ChartmetricDiscoveryReceipt {
  runId: string;
  budget: number;
  creditsCharged: number;
  stoppedBecause: "MANIFEST_COMPLETE" | "PILOT_BUDGET_REACHED" | "REQUEST_NOT_COMPLETED";
  rows: number;
  uniqueArtists: number;
  executions: ChartmetricDiscoveryExecution[];
}

function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = "8";
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

function readPage(payload: unknown): { rows: unknown[]; total: number | null } {
  const page = (payload as { obj?: { obj?: unknown; total?: unknown } } | null)?.obj;
  return {
    rows: Array.isArray(page?.obj) ? page.obj : [],
    total: typeof page?.total === "number" ? page.total : null,
  };
}

/**
 * Runs the manifest in order through the shared broker. Each query page has a fixed idempotency key
 * for the run, so running it again does not buy the same page twice. It stops at the first request
 * that does not complete, and never exceeds the pilot budget; the database allowance enforces the cap.
 * The receipt carries counts and cache keys only, never artist records.
 */
export async function runChartmetricDiscoveryPilot(
  options: ChartmetricBrokerOptions & { runId: string },
): Promise<ChartmetricDiscoveryReceipt> {
  const nowIso = new Date(options.now?.() ?? Date.now()).toISOString();
  const executions: ChartmetricDiscoveryExecution[] = [];
  const artists = new Set<string>();
  let creditsCharged = 0;
  let stoppedBecause: ChartmetricDiscoveryReceipt["stoppedBecause"] = "MANIFEST_COMPLETE";

  queries: for (const query of CHARTMETRIC_DISCOVERY_PILOT_QUERIES) {
    for (let page = 0; page < query.maxPages; page += 1) {
      // Every page bought so far counts, including pages replayed from an earlier attempt of this run.
      if (executions.length >= CHARTMETRIC_DISCOVERY_PILOT_BUDGET) {
        stoppedBecause = "PILOT_BUDGET_REACHED";
        break queries;
      }
      const offset = query.startOffset + page * CHARTMETRIC_DISCOVERY_MAX_LIMIT;
      const seed = `aire-chartmetric-discovery:${options.runId}:${query.id}:${offset}`;
      const result = await executeChartmetricBrokerRequest(
        {
          contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
          requestId: deterministicUuid(`${seed}:request`),
          idempotencyKey: deterministicUuid(`${seed}:idempotency`),
          correlationId: deterministicUuid(`${seed}:correlation`),
          originatingProduct: "ai_revenue_engine",
          intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
          licenceConfirmed: true,
          tenantScope: { isolationMode: "SHARED_INTERNAL", tenantId: null },
          operation: "DISCOVERY_ARTIST_FILTER",
          params: { ...query.params, limit: CHARTMETRIC_DISCOVERY_MAX_LIMIT, offset },
          cachePolicy: { maxAgeHours: 720, allowCachedReadWhenLiveDisabled: true },
          gates: { discoveryTariffApproved: true },
          requestedBy: { actorType: "SYSTEM", actorId: "aire:chartmetric-discovery-pilot-v2" },
          createdAt: nowIso,
        },
        options,
      );
      const { rows, total } = readPage(result.payload);
      creditsCharged += result.usage.creditsCharged;
      executions.push({
        queryId: query.id,
        offset,
        status: result.status,
        reasonCode: result.reasonCode,
        creditsCharged: result.usage.creditsCharged,
        rows: rows.length,
        total,
        cacheKeySha256: result.cacheKeySha256,
      });
      if (result.status !== "COMPLETED" && result.status !== "CACHED") {
        stoppedBecause = "REQUEST_NOT_COMPLETED";
        break queries;
      }
      for (const row of rows) {
        const id = (row as { cm_artist?: unknown }).cm_artist;
        if (typeof id === "number" || typeof id === "string") artists.add(String(id));
      }
      if (rows.length < CHARTMETRIC_DISCOVERY_MAX_LIMIT || (total !== null && offset + rows.length >= total)) break;
    }
  }

  return {
    runId: options.runId,
    budget: CHARTMETRIC_DISCOVERY_PILOT_BUDGET,
    creditsCharged,
    stoppedBecause,
    rows: executions.reduce((sum, item) => sum + item.rows, 0),
    uniqueArtists: artists.size,
    executions,
  };
}
