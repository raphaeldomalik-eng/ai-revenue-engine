import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, CHARTMETRIC_DISCOVERY_MAX_LIMIT } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";

/**
 * Recurring Music Discovery programme (owner approval of 17 December 2026): basic bulk discovery only, never more than
 * 40 credits in a calendar month. One credit buys one page of up to 200 UK artists.
 *
 * The queries follow the Music Intelligence allocation (Prestige-Intelligence #159, #162, #164): stage-independent
 * Growth (G) and Explosive Growth (E) monitoring, sorted by the monthly change in Spotify monthly listeners. Only the
 * plans listed in `DISCOVERY_PROGRAMME_PLANS` exist, and the cron route runs only the plan named by
 * `AIRE_CHARTMETRIC_DISCOVERY_PROGRAMME_PLAN`. Later plans are added after the joint first-sweep gate, never before.
 *
 * Credits are bounded three ways: the plan is cut to the credits left in the month (less the token-exchange reserve),
 * the database allowance (40 at most, reduced by credits already spent that month) reserves each page atomically in the
 * broker, and each page is idempotent, so replaying a run buys nothing. Britpop has no verified Chartmetric
 * classification and is not queried. Artist-level lookups, audience data and platform ids are not part of this programme.
 */
export const DISCOVERY_PROGRAMME_HARD_CAP = 40;
/** The provider documents no token charge, and the broker ledger records none; each run conservatively reserves one credit for it. */
export const DISCOVERY_PROGRAMME_TOKEN_EXCHANGE_RESERVE = 1;

/**
 * Genres with a verified Chartmetric genre id and the filter it belongs to. "alternative" (501132) is a parent genre, so
 * it is sent as `tagId`; the rest are sub-genres sent as `subTagId`. Britpop is deliberately absent: the provider's
 * genre taxonomy has no Britpop entry.
 */
export const DISCOVERY_PROGRAMME_GENRES = [
  ["indie-rock", "501169", "subTagId"],
  ["punk", "501168", "subTagId"],
  ["post-punk", "507772", "subTagId"],
  ["alternative-rock", "501167", "subTagId"],
  ["pop-punk", "501706", "subTagId"],
  ["indie-pop", "501160", "subTagId"],
  ["emo", "501460", "subTagId"],
  ["shoegaze", "501763", "subTagId"],
  ["grunge", "501173", "subTagId"],
  ["alternative", "501132", "tagId"],
] as const;

/** Minimum pages per calendar month for each profile (Music Intelligence allocation, Prestige-Intelligence #162). One credit is one page. */
export const DISCOVERY_PROFILE_FLOORS = { E: 4, G: 4, D_LOW: 2, D_MAIN: 2, F: 2 } as const;
export type DiscoveryFloorProfile = keyof typeof DISCOVERY_PROFILE_FLOORS;

export type DiscoveryProfile = "E" | "G";
export type DiscoveryProgrammeKind = "EXPLOSIVE_GROWTH" | "GROWTH";
const PROFILE: Record<DiscoveryProfile, { kind: DiscoveryProgrammeKind; careerTrend: "explosive growth" | "growth" }> = {
  E: { kind: "EXPLOSIVE_GROWTH", careerTrend: "explosive growth" },
  G: { kind: "GROWTH", careerTrend: "growth" },
};

export interface DiscoveryProgrammeQuery {
  id: string;
  kind: DiscoveryProgrammeKind;
  profile: DiscoveryProfile;
  genre: string;
  offset: number;
  params: {
    countryCode: "GB";
    subTagId?: string;
    tagId?: string;
    careerTrend: "explosive growth" | "growth";
    sortColumn: "monthly_diff_percent.sp_monthly_listeners";
    sortOrderDesc: true;
  };
  cacheMaxAgeHours: number;
}

/** Plans the programme can run. Week 1 is Group A (five genres) with profiles E and G: 10 pages, 11 credits with the token reserve. */
export const DISCOVERY_PROGRAMME_PLANS = {
  "pi-week-1": { genres: ["indie-rock", "alternative-rock", "indie-pop", "alternative", "punk"], profiles: ["E", "G"] as DiscoveryProfile[] },
} as const;
export type DiscoveryProgrammePlanName = keyof typeof DISCOVERY_PROGRAMME_PLANS;
export const isDiscoveryProgrammePlan = (value: unknown): value is DiscoveryProgrammePlanName =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(DISCOVERY_PROGRAMME_PLANS, value);

export const periodOf = (date: Date): string => date.toISOString().slice(0, 7);

const genreQuery = (profile: DiscoveryProfile, [genre, genreId, filter]: readonly [string, string, "subTagId" | "tagId"]): DiscoveryProgrammeQuery => ({
  id: `${profile.toLowerCase()}:${genre}`,
  kind: PROFILE[profile].kind,
  profile,
  genre,
  offset: 0,
  params: {
    countryCode: "GB",
    [filter]: genreId,
    careerTrend: PROFILE[profile].careerTrend,
    sortColumn: "monthly_diff_percent.sp_monthly_listeners",
    sortOrderDesc: true,
  },
  cacheMaxAgeHours: 720,
});

/** The queries of a plan, cut to the credits still available this month after the token-exchange reserve. */
export function planDiscoveryRun(input: { plan: DiscoveryProgrammePlanName; creditsAvailable: number }): DiscoveryProgrammeQuery[] {
  const spec = DISCOVERY_PROGRAMME_PLANS[input.plan];
  const planned = spec.profiles.flatMap((profile) =>
    spec.genres.map((genre) => genreQuery(profile, DISCOVERY_PROGRAMME_GENRES.find(([name]) => name === genre)!)));
  return planned.slice(0, Math.max(0, input.creditsAvailable - DISCOVERY_PROGRAMME_TOKEN_EXCHANGE_RESERVE));
}

export interface DiscoveryPageObservation {
  runKey: string;
  queryId: string;
  kind: DiscoveryProgrammeKind;
  profile: DiscoveryProfile;
  genreSlug: string;
  offset: number;
  observedAt: string;
  rows: unknown[];
}

export interface DiscoveryProgrammeStore {
  /** Opens (idempotently) the allowance for the calendar month: at most 40 credits, valid for that month only. */
  openMonth(period: string): Promise<{ allowanceId: string; maxCredits: number; creditsConsumed: number; status: "OPENED" | "EXISTS" | "OTHER_ALLOWANCE_ACTIVE" | "MONTH_BUDGET_SPENT" }>;
  /** Records artists seen on one page, tagged with run, profile, genre, offset and time; returns new and repeat counts. */
  observe(page: DiscoveryPageObservation): Promise<{ newArtists: number; repeatArtists: number }>;
  recordRun(summary: DiscoveryProgrammeReceipt): Promise<void>;
}

export interface DiscoveryProgrammeReceipt {
  runKey: string;
  plan: DiscoveryProgrammePlanName;
  period: string;
  startedAt: string;
  allowance: { allowanceId: string | null; maxCredits: number | null; creditsBefore: number | null };
  stoppedBecause: "COMPLETE" | "NO_ALLOWANCE" | "REQUEST_NOT_COMPLETED" | "TARGET_REACHED";
  tokenExchangeReserve: number;
  creditsCharged: number;
  requests: number;
  cached: number;
  newArtists: number;
  repeatArtists: number;
  /** Pages bought by this run for each floor profile, and every profile still under its monthly floor (a coverage gap). */
  coverage: { pagesByProfile: Record<DiscoveryFloorProfile, number>; gaps: Array<{ profile: DiscoveryFloorProfile; floor: number; pages: number }> };
  executions: Array<{ queryId: string; profile: DiscoveryProfile; genre: string; status: string; reasonCode: string | null; creditsCharged: number; rows: number; total: number | null; newArtists: number; repeatArtists: number }>;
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
 * One run of a plan. The run key and every page's idempotency key are fixed by plan and month, so running it again
 * replays results and spends nothing. It stops at the first request that does not complete. The receipt carries counts,
 * query ids and credits only, never artist records.
 */
export async function runDiscoveryProgramme(
  options: ChartmetricBrokerOptions & { programme: DiscoveryProgrammeStore; plan: DiscoveryProgrammePlanName },
): Promise<DiscoveryProgrammeReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const period = periodOf(now);
  const runKey = `discovery-programme:${options.plan}:${period}`;
  const receipt: DiscoveryProgrammeReceipt = {
    runKey,
    plan: options.plan,
    period,
    startedAt: now.toISOString(),
    allowance: { allowanceId: null, maxCredits: null, creditsBefore: null },
    stoppedBecause: "COMPLETE",
    tokenExchangeReserve: DISCOVERY_PROGRAMME_TOKEN_EXCHANGE_RESERVE,
    creditsCharged: 0,
    requests: 0,
    cached: 0,
    newArtists: 0,
    repeatArtists: 0,
    coverage: { pagesByProfile: { E: 0, G: 0, D_LOW: 0, D_MAIN: 0, F: 0 }, gaps: [] },
    executions: [],
  };

  const month = await options.programme.openMonth(period);
  receipt.allowance = { allowanceId: month.allowanceId, maxCredits: month.maxCredits, creditsBefore: month.creditsConsumed };
  if (month.status === "OTHER_ALLOWANCE_ACTIVE" || month.status === "MONTH_BUDGET_SPENT" || month.maxCredits <= 0 || month.maxCredits > DISCOVERY_PROGRAMME_HARD_CAP) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    await options.programme.recordRun(receipt);
    return receipt;
  }

  // Credits available is what the month's allowance still holds. A replayed run costs nothing, so its pages are still planned.
  const plan = planDiscoveryRun({ plan: options.plan, creditsAvailable: Math.max(0, month.maxCredits - month.creditsConsumed) });
  if (plan.length === 0) receipt.stoppedBecause = "TARGET_REACHED";

  for (const query of plan) {
    const seed = `aire-chartmetric-discovery-programme:${options.plan}:${period}:${query.id}`;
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
        params: { ...query.params, limit: CHARTMETRIC_DISCOVERY_MAX_LIMIT, offset: query.offset },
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
      ? await options.programme.observe({
        runKey, queryId: query.id, kind: query.kind, profile: query.profile, genreSlug: query.genre, offset: query.offset,
        observedAt: now.toISOString(), rows,
      })
      : { newArtists: 0, repeatArtists: 0 };
    receipt.requests += 1;
    receipt.creditsCharged += result.usage.creditsCharged;
    if (result.status === "CACHED") receipt.cached += 1;
    receipt.newArtists += seen.newArtists;
    receipt.repeatArtists += seen.repeatArtists;
    receipt.executions.push({
      queryId: query.id, profile: query.profile, genre: query.genre, status: result.status, reasonCode: result.reasonCode,
      creditsCharged: result.usage.creditsCharged, rows: rows.length, total, newArtists: seen.newArtists, repeatArtists: seen.repeatArtists,
    });
    if (!completed) {
      receipt.stoppedBecause = "REQUEST_NOT_COMPLETED";
      break;
    }
  }

  for (const e of receipt.executions) if (e.status === "COMPLETED" || e.status === "CACHED") receipt.coverage.pagesByProfile[e.profile] += 1;
  receipt.coverage.gaps = (Object.keys(DISCOVERY_PROFILE_FLOORS) as DiscoveryFloorProfile[])
    .map((profile) => ({ profile, floor: DISCOVERY_PROFILE_FLOORS[profile], pages: receipt.coverage.pagesByProfile[profile] }))
    .filter((c) => c.pages < c.floor);
  await options.programme.recordRun(receipt);
  return receipt;
}

/** Supabase implementation over the service-role RPC functions in migrations 20261217060000 and 20261217070000. */
export function supabaseDiscoveryProgrammeStore(client: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message?: string } | null }> }): DiscoveryProgrammeStore {
  const call = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message ?? "failed"}`);
    return data as T;
  };
  return {
    openMonth: (period) => call("aire_chartmetric_open_discovery_month", { p_period: period }),
    observe: (page) => call("aire_chartmetric_record_discovery_page", { p: page }),
    recordRun: async (summary) => { await call("aire_chartmetric_record_discovery_run", { p: summary }); },
  };
}
