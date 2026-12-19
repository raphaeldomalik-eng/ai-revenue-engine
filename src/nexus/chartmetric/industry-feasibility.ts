import { createHash } from "node:crypto";
import { CHARTMETRIC_BROKER_CONTRACTS, type ChartmetricBrokerRequest, type ChartmetricOperation } from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";

/**
 * One-off industry-database feasibility test (MI-23, owner approval 18 December 2026; Prestige-Nexus#137).
 *
 * Six list routes, one bounded request each, expected six credits against a dedicated allowance of at most seven (one credit
 * of headroom for any billable overhead). It is separate from MI-16 weekly discovery and from the MI-21 brand test, and never
 * touches their allowances. No pagination, no retries, no per-record calls. Cached responses are never used: a run asks for
 * a one-hour cache age with cached reads off and stops at the first request that is not a fresh, charged live call. Fixed
 * idempotency keys make a repeat a replay that buys nothing. The receipt carries parameters, counts, field completeness and
 * credit accounting; provider payloads stay in the broker's shared internal cache (rights: internal research and derived
 * outputs only, no public display or redistribution) for read-only analysis.
 */
export const INDUSTRY_FEASIBILITY_ID = "industry-feasibility-2026-12-18";
export const INDUSTRY_FEASIBILITY_MAX_CREDITS = 7;
export const INDUSTRY_FEASIBILITY_COUNTRY = "GB";
/** 90 days before the approval date. Fixed, so a replay is the same request. */
export const INDUSTRY_TRACK_RELEASE_FROM = "2026-09-19";
export const INDUSTRY_TRACK_ARTIST_COUNT = 20;
/** Indie Rock, the first approved genre tag (Chartmetric genre id, as used for the weekly discovery cells). */
export const INDUSTRY_PLAYLIST_TAG_ID = 501169;
export const INDUSTRY_CURATOR_KEYWORD = "indie rock";
/** Per career stage, how many of the twenty artists. */
export const INDUSTRY_TRACK_STAGE_QUOTA = { UNDISCOVERED: 7, DEVELOPING: 7, MID_LEVEL: 6 } as const;

export interface IndustryCall {
  id: string;
  operation: ChartmetricOperation;
  params: ChartmetricBrokerRequest["params"];
}

export interface TrackArtistCandidate {
  cmArtist: string;
  profile: string;
  trendScore: number | null;
}

/**
 * Twenty distinct retained in-scope artists across the three career stages, taken from the weekly discovery rows already
 * held (no new artist query). Within a stage the highest provider trend score first (recent activity is more likely to mean
 * a release in the window), ties by id, so the selection is deterministic. This favours active artists and says nothing
 * about the whole population.
 */
export function selectTrackArtists(candidates: readonly TrackArtistCandidate[]): number[] {
  const picked: number[] = [];
  for (const [profile, quota] of Object.entries(INDUSTRY_TRACK_STAGE_QUOTA)) {
    const pool = candidates
      .filter((c) => c.profile === profile && /^[0-9]{1,12}$/.test(c.cmArtist) && Number(c.cmArtist) >= 2)
      .sort((a, b) => (b.trendScore ?? -1) - (a.trendScore ?? -1) || Number(a.cmArtist) - Number(b.cmArtist));
    for (const id of [...new Set(pool.map((c) => Number(c.cmArtist)))].slice(0, quota)) {
      if (picked.length < INDUSTRY_TRACK_ARTIST_COUNT && !picked.includes(id)) picked.push(id);
    }
  }
  return picked;
}

export function planIndustryFeasibility(trackArtistIds: readonly number[]): IndustryCall[] {
  const country = INDUSTRY_FEASIBILITY_COUNTRY;
  return [
    {
      id: "playlist:spotify:GB:indie-rock:independent",
      operation: "INDUSTRY_PLAYLIST_LIST",
      params: { countryCode: country, tagIds: [INDUSTRY_PLAYLIST_TAG_ID], indie: true, editorial: false, sortColumn: "followers", sortOrderDesc: true, limit: 200, offset: 0 },
    },
    {
      id: "curator:spotify:keyword:indie-rock:independent",
      operation: "INDUSTRY_CURATOR_LIST",
      params: { playlistKeyword: INDUSTRY_CURATOR_KEYWORD, indie: true, sortColumn: "followers", sortOrderDesc: true, limit: 200, offset: 0 },
    },
    { id: "radio:station-list:GB", operation: "INDUSTRY_RADIO_STATIONS", params: { countryCode: country } },
    {
      id: "festival:list:GB:all-sizes",
      operation: "INDUSTRY_FESTIVAL_LIST",
      params: { countryCode: country, sortColumn: "startDate", sortOrderDesc: true, limit: 200, offset: 0 },
    },
    {
      id: "venue:list:GB",
      operation: "INDUSTRY_VENUE_LIST",
      params: { countryCode: country, sortColumn: "latestShowDate", sortOrderDesc: true, includeFutureShows: true, limit: 100, offset: 0 },
    },
    {
      id: "track:list-filter:20-artists:90d",
      operation: "INDUSTRY_TRACK_FILTER",
      params: { artistIds: [...trackArtistIds], minReleaseDate: INDUSTRY_TRACK_RELEASE_FROM, limit: 200, offset: 0 },
    },
  ];
}

export interface IndustryAllowance {
  allowanceId: string;
  enabled: boolean;
  maxCredits: number;
  creditsConsumed: number;
  creditsReserved: number;
}

export interface IndustryExecution {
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
  /** Shape only: row counts, provider totals and per-field completeness. Never records. */
  shape: Record<string, unknown>;
}

export interface IndustryReceipt {
  feasibilityId: string;
  startedAt: string;
  allowance: IndustryAllowance | null;
  trackArtistIds: number[];
  stoppedBecause: "COMPLETE" | "NO_ALLOWANCE" | "TRACK_ARTISTS_INCOMPLETE" | "REQUEST_NOT_COMPLETED";
  creditsCharged: number;
  authHttpCalls: number;
  executions: IndustryExecution[];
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

const present = (value: unknown): boolean =>
  value !== null && value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0);

/** The row array of a provider payload: `obj` itself, or `obj.data` (venues). */
function rowsOf(payload: unknown): { rows: unknown[]; container: Record<string, unknown> | null } {
  const obj = isRecord(payload) ? payload.obj : undefined;
  if (Array.isArray(obj)) return { rows: obj, container: isRecord(payload) ? payload : null };
  if (isRecord(obj) && Array.isArray(obj.data)) return { rows: obj.data, container: obj };
  return { rows: [], container: isRecord(obj) ? obj : null };
}

/** Describes a provider payload without copying any record: counts, provider total and how complete each field is. */
export function describeIndustryPayload(payload: unknown): Record<string, unknown> {
  const { rows, container } = rowsOf(payload);
  const records = rows.filter(isRecord);
  const shape: Record<string, unknown> = { rows: rows.length };
  if (container) {
    if (typeof container.total === "number") shape.providerTotal = container.total;
    if (typeof (isRecord(payload) ? payload.total : undefined) === "number") shape.providerTotal = (payload as Record<string, unknown>).total;
    if (typeof container.offset === "number") shape.providerOffset = container.offset;
  }
  const keys = new Set<string>();
  for (const r of records) for (const k of Object.keys(r)) keys.add(k);
  shape.rowKeys = [...keys].sort();
  shape.fieldCompleteness = Object.fromEntries([...keys].sort().map((k) => [k, records.filter((r) => present(r[k])).length]));
  return shape;
}

export async function runIndustryFeasibility(
  options: ChartmetricBrokerOptions & {
    allowanceId: string;
    readAllowance: () => Promise<IndustryAllowance | null>;
    readTrackArtists: () => Promise<TrackArtistCandidate[]>;
  },
): Promise<IndustryReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const receipt: IndustryReceipt = {
    feasibilityId: INDUSTRY_FEASIBILITY_ID,
    startedAt: now.toISOString(),
    allowance: null,
    trackArtistIds: [],
    stoppedBecause: "COMPLETE",
    creditsCharged: 0,
    authHttpCalls: 0,
    executions: [],
  };

  const allowance = await options.readAllowance();
  receipt.allowance = allowance;
  if (
    !allowance ||
    !allowance.enabled ||
    allowance.allowanceId !== options.allowanceId ||
    allowance.maxCredits > INDUSTRY_FEASIBILITY_MAX_CREDITS
  ) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    return receipt;
  }

  receipt.trackArtistIds = selectTrackArtists(await options.readTrackArtists());
  if (receipt.trackArtistIds.length !== INDUSTRY_TRACK_ARTIST_COUNT) {
    receipt.stoppedBecause = "TRACK_ARTISTS_INCOMPLETE";
    return receipt;
  }

  await executeIndustryCalls(planIndustryFeasibility(receipt.trackArtistIds), INDUSTRY_FEASIBILITY_ID, now, options, receipt);
  return receipt;
}

/** The one extra request owner-approved after the first run: the playlist filter returned zero rows, so the unspent credit retries it with `indie` dropped (tag and `editorial=false` kept). */
export const INDUSTRY_PLAYLIST_PROBE_ID = "industry-playlist-probe-2026-12-18";
export const INDUSTRY_PLAYLIST_PROBE_MAX_CREDITS = 1;

export function planIndustryPlaylistProbe(): IndustryCall[] {
  return [
    {
      id: "playlist:spotify:GB:indie-rock:probe-no-indie-flag",
      operation: "INDUSTRY_PLAYLIST_LIST",
      params: { countryCode: INDUSTRY_FEASIBILITY_COUNTRY, tagIds: [INDUSTRY_PLAYLIST_TAG_ID], indie: false, editorial: false, sortColumn: "followers", sortOrderDesc: true, limit: 100, offset: 0 },
    },
  ];
}

export async function runIndustryPlaylistProbe(
  options: ChartmetricBrokerOptions & { allowanceId: string; readAllowance: () => Promise<IndustryAllowance | null> },
): Promise<IndustryReceipt> {
  const now = new Date(options.now?.() ?? Date.now());
  const receipt: IndustryReceipt = {
    feasibilityId: INDUSTRY_PLAYLIST_PROBE_ID,
    startedAt: now.toISOString(),
    allowance: null,
    trackArtistIds: [],
    stoppedBecause: "COMPLETE",
    creditsCharged: 0,
    authHttpCalls: 0,
    executions: [],
  };
  const allowance = await options.readAllowance();
  receipt.allowance = allowance;
  if (!allowance || !allowance.enabled || allowance.allowanceId !== options.allowanceId || allowance.maxCredits > INDUSTRY_PLAYLIST_PROBE_MAX_CREDITS) {
    receipt.stoppedBecause = "NO_ALLOWANCE";
    return receipt;
  }
  await executeIndustryCalls(planIndustryPlaylistProbe(), INDUSTRY_PLAYLIST_PROBE_ID, now, options, receipt);
  return receipt;
}

async function executeIndustryCalls(
  calls: readonly IndustryCall[],
  feasibilityId: string,
  now: Date,
  options: ChartmetricBrokerOptions,
  receipt: IndustryReceipt,
): Promise<void> {
  for (const call of calls) {
    const seed = `aire-chartmetric-industry:${feasibilityId}:${call.id}`;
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
        gates: { discoveryTariffApproved: true, statPathConfirmed: false, premiumEntitlementConfirmed: false },
        requestedBy: { actorType: "SYSTEM", actorId: "aire:chartmetric-industry-feasibility" },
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
      shape: describeIndustryPayload(result.payload),
    });
    if (!completed) {
      receipt.stoppedBecause = "REQUEST_NOT_COMPLETED";
      break;
    }
  }
}
