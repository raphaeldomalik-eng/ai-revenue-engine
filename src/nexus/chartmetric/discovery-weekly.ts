import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, CHARTMETRIC_DISCOVERY_MAX_LIMIT } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";
import { DISCOVERY_PROGRAMME_GENRES } from "./discovery-programme.ts";

/**
 * Standard weekly Chartmetric acquisition (owner decision MI-16, 18 December 2026; Prestige-Nexus#137): up to 50 credits a
 * week for four weekly cycles, then owner review. One credit buys one page of up to 200 UK artists.
 *
 * Scope: country GB, Spotify monthly listeners 500 to 150,000, careerStage Undiscovered, Developing and Mid-level, five paid
 * genres, sorted by monthly listeners descending, limit 200. No career trend, career score or release-date restriction is
 * sent, so every trend (including declining) is retained. Alternative (501132) is a parent genre sent as `tagId`; the other
 * four are sub-genres sent as `subTagId`.
 *
 * Order of work: page 0 of all fifteen genre/stage cells first, so coverage is complete before any further page is bought.
 * Then deeper pages, cell by cell round-robin, up to each cell's planned pages, recalculated from the provider's reported
 * `total` (never more pages than the provider holds, offset + limit never above 10,000). Anything not reached is reported as a
 * gap; nothing is substituted from a retained response. The run uses a dedicated allowance of at most 50 credits, so billable
 * overhead (a token exchange) is inside the same ceiling, and the database reserves each page atomically.
 */
export const WEEKLY_PLAN = "mi16-weekly";
export const WEEKLY_HARD_CAP = 50;
export const WEEKLY_LISTENER_RANGE = [500, 150_000] as const;
export const WEEKLY_STAGES = ["undiscovered", "developing", "mid-level"] as const;
export type WeeklyStage = (typeof WEEKLY_STAGES)[number];
export const WEEKLY_STAGE_TAG: Record<WeeklyStage, "UNDISCOVERED" | "DEVELOPING" | "MID_LEVEL"> = {
  undiscovered: "UNDISCOVERED", developing: "DEVELOPING", "mid-level": "MID_LEVEL",
};
/** Approved pages per genre and stage (Undiscovered, Developing, Mid-level). Sums to 50. */
export const WEEKLY_PAGES: Record<string, readonly [number, number, number]> = {
  "indie-rock": [1, 2, 1],
  "alternative-rock": [2, 2, 1],
  punk: [4, 4, 1],
  "pop-punk": [2, 2, 1],
  alternative: [11, 15, 1],
};

export interface WeeklyCell {
  id: string;
  genre: string;
  stage: WeeklyStage;
  plannedPages: number;
  filter: "subTagId" | "tagId";
  genreId: string;
}

export function weeklyCells(): WeeklyCell[] {
  return Object.entries(WEEKLY_PAGES).flatMap(([genre, pages]) => {
    const [, genreId, filter] = DISCOVERY_PROGRAMME_GENRES.find(([name]) => name === genre)!;
    return WEEKLY_STAGES.map((stage, i) => ({ id: `${genre}:${stage}`, genre, stage, plannedPages: pages[i]!, filter, genreId }));
  });
}

export const weekStartOf = (date: Date): string => {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

export interface WeeklyAllowance { allowanceId: string; enabled: boolean; maxCredits: number; creditsConsumed: number; creditsReserved: number }

export interface WeeklyPageObservation {
  runKey: string; queryId: string; kind: "STAGE_WEEKLY"; profile: "UNDISCOVERED" | "DEVELOPING" | "MID_LEVEL";
  genreSlug: string; offset: number; observedAt: string; rows: unknown[];
}
export interface WeeklyStore {
  /** True when this page was already observed in this run (resume after an interrupted invocation). */
  done(runKey: string, queryId: string): Promise<boolean>;
  observe(page: WeeklyPageObservation): Promise<{ newArtists: number; repeatArtists: number }>;
  recordRun(summary: WeeklyReceipt): Promise<void>;
}

export interface WeeklyExecution {
  cell: string; genre: string; stage: WeeklyStage; page: number; offset: number; status: string; reasonCode: string | null;
  creditsCharged: number; authHttpCalls: number; fresh: boolean; rows: number; total: number | null; newArtists: number; repeatArtists: number;
  observedAt: string | null;
}
export interface WeeklyReceipt {
  runKey: string; plan: typeof WEEKLY_PLAN; period: string; weekStart: string; startedAt: string;
  allowance: WeeklyAllowance | null;
  stoppedBecause: "COMPLETE" | "NO_ALLOWANCE" | "REQUEST_NOT_COMPLETED" | "CREDIT_CEILING";
  creditsCharged: number; authHttpCalls: number; requests: number; resumedPages: number; newArtists: number; repeatArtists: number;
  coveragePhaseComplete: boolean;
  cells: Array<{ cell: string; plannedPages: number; targetPages: number | null; pagesObtained: number; total: number | null; gap: number }>;
  gaps: Array<{ cell: string; missingPages: number; reason: string }>;
  query: { filters: Record<string, unknown>; notApplied: string[] };
  executions: WeeklyExecution[];
}

const uuid = (seed: string): string => {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4"; hex[16] = "8";
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
};
const readPage = (payload: unknown): { rows: unknown[]; total: number | null } => {
  const page = (payload as { obj?: { obj?: unknown; total?: unknown } } | null)?.obj;
  return { rows: Array.isArray(page?.obj) ? page.obj : [], total: typeof page?.total === "number" ? page.total : null };
};

export async function runWeeklyAcquisition(
  options: ChartmetricBrokerOptions & { allowanceId: string; weekly: WeeklyStore; readAllowance: () => Promise<WeeklyAllowance | null> },
): Promise<WeeklyReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const weekStart = weekStartOf(now);
  const runKey = `${WEEKLY_PLAN}:${weekStart}`;
  const cells = weeklyCells();
  const receipt: WeeklyReceipt = {
    runKey, plan: WEEKLY_PLAN, period: now.toISOString().slice(0, 7), weekStart, startedAt: now.toISOString(), allowance: null,
    stoppedBecause: "COMPLETE", creditsCharged: 0, authHttpCalls: 0, requests: 0, resumedPages: 0, newArtists: 0, repeatArtists: 0,
    coveragePhaseComplete: false, cells: [], gaps: [],
    query: {
      filters: { countryCode: "GB", spMonthlyListenersRange: [...WEEKLY_LISTENER_RANGE], careerStages: [...WEEKLY_STAGES], sortColumn: "sp_monthly_listeners", sortOrderDesc: true, limit: CHARTMETRIC_DISCOVERY_MAX_LIMIT },
      notApplied: ["careerTrend", "careerTrendScore", "firstReleaseDaysAgo", "latestRelease"],
    },
    executions: [],
  };
  const allowance = await options.readAllowance();
  receipt.allowance = allowance;
  if (!allowance || !allowance.enabled || allowance.allowanceId !== options.allowanceId || allowance.maxCredits > WEEKLY_HARD_CAP) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    await options.weekly.recordRun(receipt);
    return receipt;
  }

  const state = new Map(cells.map((c) => [c.id, { cell: c, total: null as number | null, obtained: 0, target: c.plannedPages as number | null, blocked: null as string | null }]));
  let stop: WeeklyReceipt["stoppedBecause"] | null = null;

  const fetchPage = async (id: string, page: number): Promise<boolean> => {
    const s = state.get(id)!;
    const offset = page * CHARTMETRIC_DISCOVERY_MAX_LIMIT;
    const queryId = `weekly:${id}:p${page}`;
    if (await options.weekly.done(runKey, queryId)) {
      receipt.resumedPages += 1;
      s.obtained += 1;
      return true;
    }
    const seed = `aire-chartmetric-weekly:${runKey}:${queryId}`;
    const params: Record<string, unknown> = {
      countryCode: "GB", careerStage: s.cell.stage, spMonthlyListenersRange: WEEKLY_LISTENER_RANGE,
      sortColumn: "sp_monthly_listeners", sortOrderDesc: true, [s.cell.filter]: s.cell.genreId,
      limit: CHARTMETRIC_DISCOVERY_MAX_LIMIT, offset,
    };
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
        params,
        cachePolicy: { maxAgeHours: 1, allowCachedReadWhenLiveDisabled: false },
        gates: { discoveryTariffApproved: true },
        requestedBy: { actorType: "SYSTEM", actorId: "aire:chartmetric-weekly" },
        createdAt: now.toISOString(),
      } as never,
      options,
    );
    const { rows, total } = readPage(result.payload);
    // Only a fresh, charged live call counts: a retained or replayed response is never reported as this week's observation.
    const fresh = result.status === "COMPLETED" && result.usage.creditsCharged > 0;
    const seen = fresh && rows.length > 0
      ? await options.weekly.observe({
        runKey, queryId, kind: "STAGE_WEEKLY", profile: WEEKLY_STAGE_TAG[s.cell.stage], genreSlug: s.cell.genre, offset,
        observedAt: result.observedAt ?? now.toISOString(), rows,
      })
      : { newArtists: 0, repeatArtists: 0 };
    receipt.requests += 1;
    receipt.creditsCharged += result.usage.creditsCharged;
    receipt.authHttpCalls += result.usage.authHttpCalls;
    receipt.newArtists += seen.newArtists;
    receipt.repeatArtists += seen.repeatArtists;
    receipt.executions.push({
      cell: id, genre: s.cell.genre, stage: s.cell.stage, page, offset, status: result.status, reasonCode: result.reasonCode,
      creditsCharged: result.usage.creditsCharged, authHttpCalls: result.usage.authHttpCalls, fresh, rows: rows.length, total,
      newArtists: seen.newArtists, repeatArtists: seen.repeatArtists, observedAt: result.observedAt,
    });
    if (!fresh) {
      s.blocked = result.reasonCode ?? result.status;
      stop = result.reasonCode === "ALLOWANCE_EXHAUSTED" || /BUDGET|ALLOWANCE|CREDIT/.test(String(result.reasonCode)) ? "CREDIT_CEILING" : "REQUEST_NOT_COMPLETED";
      return false;
    }
    if (total !== null) {
      s.total = total;
      const reachable = Math.ceil(Math.min(total, 10_000) / CHARTMETRIC_DISCOVERY_MAX_LIMIT);
      s.target = Math.min(s.cell.plannedPages, reachable);
    }
    s.obtained += 1;
    return true;
  };

  // Phase 1: every genre/stage cell gets its first page before any deeper page is bought.
  for (const c of cells) if (!stop) await fetchPage(c.id, 0);
  receipt.coveragePhaseComplete = !stop && cells.every((c) => state.get(c.id)!.obtained >= 1);
  // Phase 2: deeper pages, round-robin by page index, only within the recalculated target.
  if (receipt.coveragePhaseComplete) {
    const deepest = Math.max(...cells.map((c) => c.plannedPages));
    for (let page = 1; page < deepest && !stop; page++) {
      for (const c of cells) {
        if (stop) break;
        const s = state.get(c.id)!;
        if (page < (s.target ?? c.plannedPages)) await fetchPage(c.id, page);
      }
    }
  }

  receipt.stoppedBecause = stop ?? "COMPLETE";
  for (const c of cells) {
    const s = state.get(c.id)!;
    const target = s.target;
    const missing = Math.max(0, (target ?? c.plannedPages) - s.obtained);
    receipt.cells.push({ cell: c.id, plannedPages: c.plannedPages, targetPages: target, pagesObtained: s.obtained, total: s.total, gap: missing });
    if (missing > 0) receipt.gaps.push({ cell: c.id, missingPages: missing, reason: s.blocked ?? (receipt.coveragePhaseComplete ? "NOT_REACHED" : "COVERAGE_PHASE_INCOMPLETE") });
  }
  await options.weekly.recordRun(receipt);
  return receipt;
}

export function supabaseWeeklyStore(client: {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
  from: (table: string) => any;
}): WeeklyStore {
  const call = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message ?? "failed"}`);
    return data as T;
  };
  return {
    done: async (runKey, queryId) => {
      const { data, error } = await client.from("aire_chartmetric_discovery_page").select("query_id").eq("run_key", runKey).eq("query_id", queryId).maybeSingle();
      if (error) throw new Error("weekly.done: failed");
      return Boolean(data);
    },
    observe: (page) => call("aire_chartmetric_record_discovery_page", { p: page }),
    recordRun: async (summary) => { await call("aire_chartmetric_record_discovery_run", { p: { ...summary, weekStart: summary.weekStart } }); },
  };
}
