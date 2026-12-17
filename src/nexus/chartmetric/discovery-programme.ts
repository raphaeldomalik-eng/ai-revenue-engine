import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, CHARTMETRIC_DISCOVERY_MAX_LIMIT } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";

/**
 * Recurring Music Discovery programme (owner approval, 17 December 2026): basic bulk discovery only, about 35
 * credits and never more than 40 in a calendar month. One credit buys one page of up to 200 UK artists.
 *
 *   undiscovered artists                  monthly   every genre in scope, one page each (10 credits)
 *   developing artists                    weekly    3 genres a week, rotating
 *   first release in the last 365 days    weekly    2 genres a week, rotating
 *
 * A month with five weekly runs spends 35 credits; four spend 30. The 40-credit ceiling is the database allowance
 * for that month, which reserves credits atomically, so nothing here can exceed it. Britpop has no verified
 * Chartmetric classification and is not queried. Artist-level lookups, audience data and platform ids are not part of
 * this programme. Each run is idempotent: a page already bought for the same week is replayed, never bought again.
 */
export const DISCOVERY_PROGRAMME_TARGET_CREDITS = 35;
export const DISCOVERY_PROGRAMME_HARD_CAP = 40;

/** Genres with a verified Chartmetric sub-genre id. Britpop is deliberately absent until its classification is verified. */
export const DISCOVERY_PROGRAMME_GENRES = [
  ["indie-rock", "501169"],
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

export type DiscoveryProgrammeKind = "UNDISCOVERED_MONTHLY" | "DEVELOPING_WEEKLY" | "FIRST_RELEASE_WEEKLY";

export interface DiscoveryProgrammeQuery {
  id: string;
  kind: DiscoveryProgrammeKind;
  genre: string;
  params: {
    countryCode: "GB";
    subTagId: string;
    careerStage?: "undiscovered" | "developing";
    firstReleaseDaysAgo?: number;
    sortColumn: "sp_monthly_listeners";
    sortOrderDesc: boolean;
  };
  cacheMaxAgeHours: number;
}

const DAY = 86_400_000;

/** Monday (UTC) of the week containing the date, as YYYY-MM-DD. */
export function weekStart(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Zero-based number of the week, counted from the first Monday of 2026, so rotation continues across months. */
export function weekNumber(weekStartIso: string): number {
  return Math.floor((Date.parse(`${weekStartIso}T00:00:00Z`) - Date.parse("2026-01-05T00:00:00Z")) / (7 * DAY));
}

export const periodOf = (date: Date): string => date.toISOString().slice(0, 7);

const genreQuery = (kind: DiscoveryProgrammeKind, [genre, subTagId]: readonly [string, string]): DiscoveryProgrammeQuery => ({
  id: `${kind.toLowerCase()}:${genre}`,
  kind,
  genre,
  params: {
    countryCode: "GB",
    subTagId,
    ...(kind === "UNDISCOVERED_MONTHLY" ? { careerStage: "undiscovered" as const } : {}),
    ...(kind === "DEVELOPING_WEEKLY" ? { careerStage: "developing" as const } : {}),
    ...(kind === "FIRST_RELEASE_WEEKLY" ? { firstReleaseDaysAgo: 365 } : {}),
    sortColumn: "sp_monthly_listeners",
    // Largest audiences first, so the page that is bought carries the artists with most evidence.
    sortOrderDesc: true,
  },
  cacheMaxAgeHours: kind === "UNDISCOVERED_MONTHLY" ? 720 : 160,
});

/**
 * The queries for one weekly run. The monthly query set is included on the first run of the calendar month, and is
 * recognised by whether any earlier run of the month already paid for it (`monthlyDone`). The plan is cut so that credits
 * already used plus planned credits stay within the target.
 */
export function planDiscoveryRun(input: { now: Date; creditsUsedThisMonth: number; monthlyDone: boolean }): DiscoveryProgrammeQuery[] {
  const week = weekNumber(weekStart(input.now));
  const genres = DISCOVERY_PROGRAMME_GENRES;
  const pick = (count: number, step: number) => Array.from({ length: count }, (_, i) => genres[(week * step + i) % genres.length]!);
  const planned: DiscoveryProgrammeQuery[] = [
    ...pick(3, 3).map((g) => genreQuery("DEVELOPING_WEEKLY", g)),
    ...pick(2, 2).map((g) => genreQuery("FIRST_RELEASE_WEEKLY", g)),
    ...(input.monthlyDone ? [] : genres.map((g) => genreQuery("UNDISCOVERED_MONTHLY", g))),
  ];
  const room = Math.max(0, DISCOVERY_PROGRAMME_TARGET_CREDITS - input.creditsUsedThisMonth);
  return planned.slice(0, room);
}

export interface DiscoveryPageObservation {
  runKey: string;
  queryId: string;
  kind: DiscoveryProgrammeKind;
  observedAt: string;
  rows: unknown[];
}

export interface DiscoveryProgrammeStore {
  /** Opens (idempotently) the allowance for the calendar month: at most 40 credits, valid for that month only. */
  openMonth(period: string): Promise<{ allowanceId: string; maxCredits: number; creditsConsumed: number; status: "OPENED" | "EXISTS" | "OTHER_ALLOWANCE_ACTIVE" | "MONTH_BUDGET_SPENT" }>;
  /** Queries of this calendar month already paid for. */
  monthlyDone(period: string): Promise<boolean>;
  /** Records artists seen on one page; returns how many were never seen before and how many were seen again. */
  observe(page: DiscoveryPageObservation): Promise<{ newArtists: number; repeatArtists: number }>;
  recordRun(summary: DiscoveryProgrammeReceipt): Promise<void>;
}

export interface DiscoveryProgrammeReceipt {
  runKey: string;
  period: string;
  weekStart: string;
  startedAt: string;
  allowance: { allowanceId: string | null; maxCredits: number | null; creditsBefore: number | null };
  stoppedBecause: "COMPLETE" | "NO_ALLOWANCE" | "REQUEST_NOT_COMPLETED" | "TARGET_REACHED";
  creditsCharged: number;
  requests: number;
  cached: number;
  newArtists: number;
  repeatArtists: number;
  executions: Array<{ queryId: string; kind: DiscoveryProgrammeKind; status: string; reasonCode: string | null; creditsCharged: number; rows: number; total: number | null; newArtists: number; repeatArtists: number }>;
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
 * One scheduled run. The idempotency key of each page is fixed by the week (monthly set: by the month), so running the
 * same week again replays results and spends nothing. It stops at the first request that does not complete.
 * The receipt carries counts, query ids and credits only, never artist records.
 */
export async function runDiscoveryProgramme(
  options: ChartmetricBrokerOptions & { programme: DiscoveryProgrammeStore },
): Promise<DiscoveryProgrammeReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const period = periodOf(now);
  const week = weekStart(now);
  const receipt: DiscoveryProgrammeReceipt = {
    runKey: `discovery-programme:${week}`,
    period,
    weekStart: week,
    startedAt: now.toISOString(),
    allowance: { allowanceId: null, maxCredits: null, creditsBefore: null },
    stoppedBecause: "COMPLETE",
    creditsCharged: 0,
    requests: 0,
    cached: 0,
    newArtists: 0,
    repeatArtists: 0,
    executions: [],
  };

  const month = await options.programme.openMonth(period);
  receipt.allowance = { allowanceId: month.allowanceId, maxCredits: month.maxCredits, creditsBefore: month.creditsConsumed };
  if (month.status === "OTHER_ALLOWANCE_ACTIVE" || month.status === "MONTH_BUDGET_SPENT" || month.maxCredits <= 0 || month.maxCredits > DISCOVERY_PROGRAMME_HARD_CAP) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    await options.programme.recordRun(receipt);
    return receipt;
  }

  const plan = planDiscoveryRun({ now, creditsUsedThisMonth: month.creditsConsumed, monthlyDone: await options.programme.monthlyDone(period) });
  if (plan.length === 0) receipt.stoppedBecause = "TARGET_REACHED";

  for (const query of plan) {
    // Weekly pages are keyed by week; the monthly set by month, so a later week never re-buys it.
    const scopeKey = query.kind === "UNDISCOVERED_MONTHLY" ? period : week;
    const seed = `aire-chartmetric-discovery-programme:${scopeKey}:${query.id}`;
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
        cachePolicy: { maxAgeHours: query.cacheMaxAgeHours, allowCachedReadWhenLiveDisabled: true },
        gates: { discoveryTariffApproved: true },
        requestedBy: { actorType: "SYSTEM", actorId: "aire:chartmetric-discovery-programme" },
        createdAt: now.toISOString(),
      },
      options,
    );
    const { rows, total } = readPage(result.payload);
    const completed = result.status === "COMPLETED" || result.status === "CACHED";
    const seen = completed && rows.length > 0
      ? await options.programme.observe({ runKey: receipt.runKey, queryId: query.id, kind: query.kind, observedAt: now.toISOString(), rows })
      : { newArtists: 0, repeatArtists: 0 };
    receipt.requests += 1;
    receipt.creditsCharged += result.usage.creditsCharged;
    if (result.status === "CACHED") receipt.cached += 1;
    receipt.newArtists += seen.newArtists;
    receipt.repeatArtists += seen.repeatArtists;
    receipt.executions.push({
      queryId: query.id, kind: query.kind, status: result.status, reasonCode: result.reasonCode, creditsCharged: result.usage.creditsCharged,
      rows: rows.length, total, newArtists: seen.newArtists, repeatArtists: seen.repeatArtists,
    });
    if (!completed) {
      receipt.stoppedBecause = "REQUEST_NOT_COMPLETED";
      break;
    }
  }

  await options.programme.recordRun(receipt);
  return receipt;
}

/** Supabase implementation over the service-role RPC functions in migration 20261217060000. */
export function supabaseDiscoveryProgrammeStore(client: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message?: string } | null }> }): DiscoveryProgrammeStore {
  const call = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message ?? "failed"}`);
    return data as T;
  };
  return {
    openMonth: (period) => call("aire_chartmetric_open_discovery_month", { p_period: period }),
    monthlyDone: async (period) => Boolean((await call<{ monthlyDone: boolean }>("aire_chartmetric_discovery_month_status", { p_period: period })).monthlyDone),
    observe: (page) => call("aire_chartmetric_record_discovery_page", { p: page }),
    recordRun: async (summary) => { await call("aire_chartmetric_record_discovery_run", { p: summary }); },
  };
}
