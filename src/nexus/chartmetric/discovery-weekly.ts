import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, CHARTMETRIC_DISCOVERY_MAX_LIMIT } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";
import { DISCOVERY_PROGRAMME_GENRES } from "./discovery-programme.ts";

/**
 * Standard Chartmetric acquisition for the remaining MI-16 pilot (Prestige-Nexus#137, owner revision of 18 December 2026,
 * comment 7853781160). It replaces the five-genre, 50-credit weekly plan. One credit buys one page of up to 200 UK artists.
 *
 *   25 Dec 2026  LIGHT  19 credits
 *    1 Jan 2027  FULL   40 credits
 *    8 Jan 2027  LIGHT  19 credits
 *
 * LIGHT buys Developing and Mid-level for Alternative and Indie Rock. FULL adds Undiscovered for both and all three Punk
 * stages. Alternative Rock and Pop Punk have no routine query. No other date runs: there is no fifth run, renewal, catch-up
 * or reuse of saved credits, and `WEEKLY_SCHEDULE` changes only with a new owner decision. The same dates and ceilings are
 * enforced in the database by `aire_chartmetric_open_weekly_run`.
 *
 * Scope is unchanged: country GB, Spotify monthly listeners 500 to 150,000, sorted by monthly listeners descending, limit
 * 200, every trend retained. Alternative (501132) is a parent genre sent as `tagId`; the others are sent as `subTagId`.
 *
 * Page 0 of every scheduled cell is bought before any deeper page. Deeper pages are recalculated from the provider's reported
 * `total`. A cell not due is reported as a deliberate skip, a population larger than the plan as truncation, and a page not
 * reached as a gap; none of these means an artist declined or left. The allowance equals the run's ceiling, so billable
 * overhead is inside it, and the database reserves each page atomically.
 */
export const WEEKLY_PLAN = "mi16-weekly";
export const WEEKLY_LISTENER_RANGE = [500, 150_000] as const;
export const WEEKLY_STAGES = ["undiscovered", "developing", "mid-level"] as const;
export type WeeklyStage = (typeof WEEKLY_STAGES)[number];
export const WEEKLY_STAGE_TAG: Record<WeeklyStage, "UNDISCOVERED" | "DEVELOPING" | "MID_LEVEL"> = {
  undiscovered: "UNDISCOVERED", developing: "DEVELOPING", "mid-level": "MID_LEVEL",
};

export type WeeklySweep = "LIGHT" | "FULL";
/** Approved pages per genre and stage (Undiscovered, Developing, Mid-level). LIGHT sums to 19, FULL to 40. */
export const WEEKLY_PAGES: Record<WeeklySweep, Record<string, readonly [number, number, number]>> = {
  LIGHT: { "indie-rock": [0, 2, 1], punk: [0, 0, 0], alternative: [0, 15, 1] },
  FULL: { "indie-rock": [1, 2, 1], punk: [4, 4, 1], alternative: [11, 15, 1] },
};
/** The only approved run dates (UTC). */
export const WEEKLY_SCHEDULE: Record<string, { sweep: WeeklySweep; maxCredits: number }> = {
  "2026-12-25": { sweep: "LIGHT", maxCredits: 19 },
  "2027-01-01": { sweep: "FULL", maxCredits: 40 },
  "2027-01-08": { sweep: "LIGHT", maxCredits: 19 },
};
/** Genres acquired in the 18 December baseline that no longer have a routine query. Their history and labels are kept. */
export const WEEKLY_GENRES_WITHOUT_QUERY = ["alternative-rock", "pop-punk"] as const;
export interface WeeklyCell {
  id: string;
  genre: string;
  stage: WeeklyStage;
  plannedPages: number;
  filter: "subTagId" | "tagId";
  genreId: string;
}

export interface WeeklySkippedCell { cell: string; genre: string; stage: WeeklyStage; reason: "FORTNIGHTLY_NOT_DUE" | "NO_ROUTINE_QUERY" }

/** The cells a sweep buys. */
export function weeklyCells(sweep: WeeklySweep): WeeklyCell[] {
  return Object.entries(WEEKLY_PAGES[sweep]).flatMap(([genre, pages]) => {
    const [, genreId, filter] = DISCOVERY_PROGRAMME_GENRES.find(([name]) => name === genre)!;
    return WEEKLY_STAGES.map((stage, i) => ({ id: `${genre}:${stage}`, genre, stage, plannedPages: pages[i]!, filter, genreId }));
  }).filter((c) => c.plannedPages > 0);
}

/** The baseline cells a sweep deliberately does not buy, so an absent artist is never read as a decline or a deletion. */
export function weeklySkippedCells(sweep: WeeklySweep): WeeklySkippedCell[] {
  const notDue = Object.entries(WEEKLY_PAGES[sweep]).flatMap(([genre, pages]) =>
    WEEKLY_STAGES.filter((_, i) => pages[i] === 0).map((stage) => ({ cell: `${genre}:${stage}`, genre, stage, reason: "FORTNIGHTLY_NOT_DUE" as const })));
  const noQuery = WEEKLY_GENRES_WITHOUT_QUERY.flatMap((genre) =>
    WEEKLY_STAGES.map((stage) => ({ cell: `${genre}:${stage}`, genre, stage, reason: "NO_ROUTINE_QUERY" as const })));
  return [...notDue, ...noQuery];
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
  runDate: string; sweep: WeeklySweep | null; plannedCredits: number;
  stoppedBecause: "COMPLETE" | "NOT_SCHEDULED" | "NO_ALLOWANCE" | "REQUEST_NOT_COMPLETED" | "CREDIT_CEILING";
  creditsCharged: number; authHttpCalls: number; requests: number; resumedPages: number; newArtists: number; repeatArtists: number;
  coveragePhaseComplete: boolean;
  cells: Array<{ cell: string; plannedPages: number; targetPages: number | null; pagesObtained: number; total: number | null; gap: number; truncatedPages: number }>;
  gaps: Array<{ cell: string; missingPages: number; reason: string }>;
  skippedCells: WeeklySkippedCell[];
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
  options: ChartmetricBrokerOptions & {
    weekly: WeeklyStore;
    /** Opens (or returns) the dedicated allowance for a scheduled run date. */
    openAllowance: (runDate: string) => Promise<WeeklyAllowance | null>;
    /** Disables that allowance once the run has ended, so nothing else can draw on it. */
    closeAllowance: (allowanceId: string) => Promise<void>;
  },
): Promise<WeeklyReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const weekStart = weekStartOf(now);
  const runKey = `${WEEKLY_PLAN}:${weekStart}`;
  const runDate = now.toISOString().slice(0, 10);
  const scheduled = Object.hasOwn(WEEKLY_SCHEDULE, runDate) ? WEEKLY_SCHEDULE[runDate]! : null;
  const cells = scheduled ? weeklyCells(scheduled.sweep) : [];
  const receipt: WeeklyReceipt = {
    runKey, plan: WEEKLY_PLAN, period: now.toISOString().slice(0, 7), weekStart, startedAt: now.toISOString(), allowance: null, runDate, sweep: scheduled?.sweep ?? null, plannedCredits: cells.reduce((n, c) => n + c.plannedPages, 0),
    stoppedBecause: "COMPLETE", creditsCharged: 0, authHttpCalls: 0, requests: 0, resumedPages: 0, newArtists: 0, repeatArtists: 0,
    coveragePhaseComplete: false, cells: [], gaps: [], skippedCells: scheduled ? weeklySkippedCells(scheduled.sweep) : [],
    query: {
      filters: { countryCode: "GB", spMonthlyListenersRange: [...WEEKLY_LISTENER_RANGE], careerStages: [...new Set(cells.map((c) => c.stage))], sortColumn: "sp_monthly_listeners", sortOrderDesc: true, limit: CHARTMETRIC_DISCOVERY_MAX_LIMIT },
      notApplied: ["careerTrend", "careerTrendScore", "firstReleaseDaysAgo", "latestRelease"],
    },
    executions: [],
  };
  // Neither outcome buys anything, so neither is stored: a repeat call must not overwrite the receipt of the run that did.
  if (!scheduled) {
    receipt.stoppedBecause = "NOT_SCHEDULED";
    return receipt;
  }
  const allowance = await options.openAllowance(runDate);
  receipt.allowance = allowance;
  if (!allowance || !allowance.enabled || allowance.maxCredits !== scheduled.maxCredits) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    return receipt;
  }
  try {
    return await buyWeeklyPages(options, receipt, cells, now);
  } finally {
    await options.closeAllowance(allowance.allowanceId);
  }
}

async function buyWeeklyPages(
  options: ChartmetricBrokerOptions & { weekly: WeeklyStore }, receipt: WeeklyReceipt, cells: WeeklyCell[], now: Date,
): Promise<WeeklyReceipt> {
  const { runKey } = receipt;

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
    receipt.cells.push({ cell: c.id, plannedPages: c.plannedPages, targetPages: target, pagesObtained: s.obtained, total: s.total, gap: missing,
      truncatedPages: s.total === null ? 0 : Math.max(0, Math.ceil(s.total / CHARTMETRIC_DISCOVERY_MAX_LIMIT) - c.plannedPages) });
    if (missing > 0) receipt.gaps.push({ cell: c.id, missingPages: missing, reason: s.blocked ?? (receipt.coveragePhaseComplete ? "NOT_REACHED" : "COVERAGE_PHASE_INCOMPLETE") });
  }
  // A pure replay bought and observed nothing; it must not overwrite the summary of the run that did.
  if (!(receipt.requests === 0 && receipt.resumedPages > 0)) await options.weekly.recordRun(receipt);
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
    recordRun: async (summary) => {
      await call("aire_chartmetric_record_discovery_run", { p: { ...summary, weekStart: summary.weekStart } });
      // Read summary for Prestige Intelligence, derived from the stored pages and rows (never from provider payloads).
      const all = async (table: string, columns: string, match: Record<string, string>, neq?: [string, string]) => {
        const out: Array<Record<string, any>> = [];
        for (let from = 0; ; from += 1000) {
          let q = client.from(table).select(columns).order("query_id", { ascending: true });
          if (table === "aire_chartmetric_discovery_row") q = q.order("cm_artist", { ascending: true }).order("run_key", { ascending: true });
          q = q.range(from, from + 999);
          for (const [k, v] of Object.entries(match)) q = q.eq(k, v);
          if (neq) q = q.neq(neq[0], neq[1]);
          const { data, error } = await q;
          if (error) throw new Error("weekly.summary: read failed");
          out.push(...(data ?? []));
          if (!data || data.length < 1000) return out;
        }
      };
      const rows = await all("aire_chartmetric_discovery_row", "cm_artist, observed_at, query_id", { run_key: summary.runKey });
      const pages = await all("aire_chartmetric_discovery_page", "query_id, profile, genre_slug, row_offset, row_count", { run_key: summary.runKey });
      const earlier = new Set((await all("aire_chartmetric_discovery_row", "cm_artist, query_id", {}, ["run_key", summary.runKey])).map((r) => String(r.cm_artist)));
      const unique = [...new Set(rows.map((r) => String(r.cm_artist)))];
      const cells = new Map<string, { profile: string; genre_slug: string; pagesUsed: number; last: number; lastRows: number }>();
      for (const p of pages) {
        const k = `${p.genre_slug}|${p.profile}`;
        const c = cells.get(k) ?? { profile: p.profile, genre_slug: p.genre_slug, pagesUsed: 0, last: -1, lastRows: 0 };
        c.pagesUsed += 1;
        if (p.row_offset > c.last) { c.last = p.row_offset; c.lastRows = p.row_count; }
        cells.set(k, c);
      }
      const times = rows.map((r) => String(r.observed_at)).sort();
      const { data: current } = await client.from("aire_chartmetric_discovery_run").select("receipt").eq("run_key", summary.runKey).maybeSingle();
      const merged = {
        ...((current?.receipt ?? {}) as Record<string, unknown>),
        readSummary: {
          rowsTotal: rows.length, uniqueArtists: unique.length, pages: pages.length,
          coverageCells: [...cells.values()].sort((a, b) => (a.genre_slug + a.profile).localeCompare(b.genre_slug + b.profile)).map((c) => ({ profile: c.profile, genre_slug: c.genre_slug, pagesUsed: c.pagesUsed, exhausted: c.lastRows < 200 })),
          observedFrom: times[0] ?? null, observedTo: times[times.length - 1] ?? null,
        },
        returningIds: unique.filter((id) => earlier.has(id)),
        returningBasis: "ids seen in earlier weekly runs",
      };
      await client.from("aire_chartmetric_discovery_run").update({ receipt: merged }).eq("run_key", summary.runKey);
    },
  };
}



