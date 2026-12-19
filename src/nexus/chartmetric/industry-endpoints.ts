import type { ChartmetricBrokerRequest } from "./contracts.ts";

/**
 * Industry-database list routes for the MI-23 feasibility test (Prestige-Nexus#137, owner approval 18 December 2026).
 *
 * Six GET routes, one bounded request each. Parameter names follow the published Chartmetric reference
 * (apidocs.chartmetric.com, read 18 December 2026). Only parameters the reference documents are sent; a route whose
 * documented contract cannot express the approved query is refused rather than guessed.
 *
 *   INDUSTRY_PLAYLIST_LIST   GET /api/playlist/spotify/lists   code2, tagIds[], indie, editorial, sort, limit, offset
 *   INDUSTRY_CURATOR_LIST    GET /api/curator/spotify/lists    playlistKeywordSearch, indie, sort, limit, offset (no country filter exists)
 *   INDUSTRY_RADIO_STATIONS  GET /api/radio/station-list       code2 only (the reference documents no paging)
 *   INDUSTRY_FESTIVAL_LIST   GET /api/festival/list            code2s[], eventSizes[], sort, limit, offset
 *   INDUSTRY_VENUE_LIST      GET /api/venue                    code2, sort, includeFutureShows, limit (max 100), offset
 *   INDUSTRY_TRACK_FILTER    GET /api/track/list/filter        artists[], min_release_date (YYYY-MM-DD), limit, offset
 */
export const INDUSTRY_OPERATIONS = [
  "INDUSTRY_PLAYLIST_LIST",
  "INDUSTRY_CURATOR_LIST",
  "INDUSTRY_RADIO_STATIONS",
  "INDUSTRY_FESTIVAL_LIST",
  "INDUSTRY_VENUE_LIST",
  "INDUSTRY_TRACK_FILTER",
] as const;
export type IndustryOperation = (typeof INDUSTRY_OPERATIONS)[number];

export const isIndustryOperation = (operation: string): operation is IndustryOperation =>
  (INDUSTRY_OPERATIONS as readonly string[]).includes(operation);

type Fail = (code: string, message: string, status?: number) => never;
type Query = Record<string, string | readonly string[]>;
type Resolved = {
  normalizedParams: ChartmetricBrokerRequest["params"];
  endpoint: {
    path: string;
    queryParams: Query;
    estimatedCredits: number;
    estimatedCostMicroUsd: number;
    defaultTtlHours: number;
  };
};

const PLAYLIST_SORTS = ["active_ratio", "fdiff_month", "fdiff_percent_month", "fdiff_percent_week", "fdiff_week", "followers", "last_updated", "num_track", "playlist_updated", "score_100"] as const;
const CURATOR_SORTS = ["num_playlists", "followers", "num_updates", "num_tracks_updated", "fdiff_month", "fdiff_percent_month", "sp_playlist_total_reach"] as const;
const FESTIVAL_SORTS = ["rank", "score", "festivalName", "startDate", "numberOfDays", "eventSize", "totalEditions"] as const;
const FESTIVAL_SIZES = ["small", "medium", "large", "mega"] as const;
const VENUE_SORTS = ["name", "capacity", "latestShowDate"] as const;

export function resolveIndustryEndpoint(
  operation: IndustryOperation,
  rawParams: Record<string, unknown>,
  fail: Fail,
  creditCostMicroUsd: number,
): Resolved {
  const base = { estimatedCredits: 1, estimatedCostMicroUsd: creditCostMicroUsd, defaultTtlHours: 24 * 30 };
  const int = (name: string, fallback: number, min: number, max: number) => {
    const value = Number(rawParams[name] ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) fail(`CHARTMETRIC_${name.toUpperCase()}_INVALID`, `${name} must be an integer ${min}..${max}.`);
    return value;
  };
  const oneOf = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const value = rawParams[name] ?? fallback;
    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) fail(`CHARTMETRIC_${name.toUpperCase()}_INVALID`, `${name} is not an allowed value.`);
    return value as T;
  };
  const country = () => {
    const raw = typeof rawParams.countryCode === "string" ? rawParams.countryCode.trim().toUpperCase() : "";
    if (!/^[A-Z]{2}$/.test(raw)) fail("CHARTMETRIC_COUNTRY_CODE_INVALID", "countryCode must be ISO-2.");
    return raw;
  };
  const bool = (name: string) => (rawParams[name] == null ? undefined : rawParams[name] === true);
  const ids = (name: string, min: number, max: number, minItems: number, maxItems: number) => {
    const list = rawParams[name];
    if (!Array.isArray(list) || list.length < minItems || list.length > maxItems) fail(`CHARTMETRIC_${name.toUpperCase()}_INVALID`, `${name} must list ${minItems}..${maxItems} ids.`);
    const out = list.map(Number);
    if (!out.every((v) => Number.isInteger(v) && v >= min && v <= max) || new Set(out).size !== out.length) {
      fail(`CHARTMETRIC_${name.toUpperCase()}_INVALID`, `${name} must be distinct integers ${min}..${max}.`);
    }
    return out;
  };
  const paging = (maxLimit: number, fallbackLimit: number) => {
    const limit = int("limit", fallbackLimit, 1, maxLimit);
    const offset = int("offset", 0, 0, 10_000);
    if (offset !== 0) fail("CHARTMETRIC_INDUSTRY_PAGINATION_NOT_APPROVED", "The MI-23 test approves one page per route; offset must be 0.");
    return { limit, offset };
  };
  const sort = <T extends string>(allowed: readonly T[], fallback: T, desc: boolean) => ({
    sortColumn: oneOf("sortColumn", allowed, fallback),
    sortOrderDesc: rawParams.sortOrderDesc == null ? desc : rawParams.sortOrderDesc === true,
  });

  if (operation === "INDUSTRY_PLAYLIST_LIST") {
    const countryCode = country();
    const tagIds = ids("tagIds", 0, 2_147_483_647, 1, 1);
    const { limit, offset } = paging(200, 200);
    const { sortColumn, sortOrderDesc } = sort(PLAYLIST_SORTS, "followers", true);
    const indie = rawParams.indie === true;
    // The reference defaults `editorial` to true, so an independent query must send editorial=false explicitly.
    const editorial = rawParams.editorial === true;
    const queryParams: Query = {
      code2: countryCode, "tagIds[]": tagIds.map(String), editorial: String(editorial),
      sortColumn, sortOrderDesc: String(sortOrderDesc), limit: String(limit), offset: String(offset),
      ...(indie ? { indie: "true" } : {}),
    };
    return { normalizedParams: { countryCode, tagIds, indie, editorial, sortColumn, sortOrderDesc, limit, offset }, endpoint: { path: "/api/playlist/spotify/lists", queryParams, ...base } };
  }

  if (operation === "INDUSTRY_CURATOR_LIST") {
    const keyword = typeof rawParams.playlistKeyword === "string" ? rawParams.playlistKeyword.trim() : "";
    if (!keyword || keyword.length > 100) fail("CHARTMETRIC_PLAYLISTKEYWORD_INVALID", "playlistKeyword is required (1..100 characters).");
    if (rawParams.countryCode != null) fail("CHARTMETRIC_INDUSTRY_COUNTRY_FILTER_UNDOCUMENTED", "The curator list documents no country filter; do not send one.");
    const { limit, offset } = paging(200, 200);
    const { sortColumn, sortOrderDesc } = sort(CURATOR_SORTS, "followers", true);
    const indie = rawParams.indie === true;
    const queryParams: Query = {
      playlistKeywordSearch: keyword, sortColumn, sortOrderDesc: String(sortOrderDesc), limit: String(limit), offset: String(offset),
      ...(indie ? { indie: "true" } : {}),
    };
    return { normalizedParams: { playlistKeyword: keyword, indie, sortColumn, sortOrderDesc, limit, offset }, endpoint: { path: "/api/curator/spotify/lists", queryParams, ...base } };
  }

  if (operation === "INDUSTRY_RADIO_STATIONS") {
    if (rawParams.limit != null || rawParams.offset != null) fail("CHARTMETRIC_INDUSTRY_PAGINATION_UNDOCUMENTED", "The station list documents no paging parameters.");
    const countryCode = country();
    return { normalizedParams: { countryCode }, endpoint: { path: "/api/radio/station-list", queryParams: { code2: countryCode }, ...base } };
  }

  if (operation === "INDUSTRY_FESTIVAL_LIST") {
    const countryCode = country();
    const { limit, offset } = paging(200, 200);
    const { sortColumn, sortOrderDesc } = sort(FESTIVAL_SORTS, "startDate", false);
    if (rawParams.eventSizes != null) {
      const sizes = rawParams.eventSizes;
      if (!Array.isArray(sizes) || !sizes.every((s) => (FESTIVAL_SIZES as readonly string[]).includes(String(s)))) fail("CHARTMETRIC_EVENTSIZES_INVALID", "eventSizes must be small|medium|large|mega.");
    }
    const queryParams: Query = { "code2s[]": [countryCode], sortColumn, sortOrderDesc: String(sortOrderDesc), limit: String(limit), offset: String(offset) };
    return { normalizedParams: { countryCode, sortColumn, sortOrderDesc, limit, offset }, endpoint: { path: "/api/festival/list", queryParams, ...base } };
  }

  if (operation === "INDUSTRY_VENUE_LIST") {
    const countryCode = country();
    const { limit, offset } = paging(100, 100);
    const { sortColumn, sortOrderDesc } = sort(VENUE_SORTS, "name", false);
    const includeFutureShows = bool("includeFutureShows") ?? false;
    const queryParams: Query = {
      code2: countryCode, sortColumn, sortOrderDesc: String(sortOrderDesc), includeFutureShows: String(includeFutureShows), limit: String(limit), offset: String(offset),
    };
    return { normalizedParams: { countryCode, sortColumn, sortOrderDesc, includeFutureShows, limit, offset }, endpoint: { path: "/api/venue", queryParams, ...base } };
  }

  // INDUSTRY_TRACK_FILTER
  const artistIds = ids("artistIds", 2, 2_147_483_647, 1, 20);
  const minReleaseDate = typeof rawParams.minReleaseDate === "string" ? rawParams.minReleaseDate : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(minReleaseDate) || !Number.isFinite(Date.parse(`${minReleaseDate}T00:00:00.000Z`))) {
    fail("CHARTMETRIC_MINRELEASEDATE_INVALID", "minReleaseDate must be YYYY-MM-DD.");
  }
  const { limit, offset } = paging(200, 200);
  const queryParams: Query = { "artists[]": artistIds.map(String), min_release_date: minReleaseDate, limit: String(limit), offset: String(offset) };
  return { normalizedParams: { artistIds, minReleaseDate, limit, offset }, endpoint: { path: "/api/track/list/filter", queryParams, ...base } };
}
