// Structured-provider event discovery: Ticketmaster Discovery API.
//
// Donor extraction from Last Train Home (utils/last-train-home/event-providers/ticketmaster.ts on
// LTH main): the event/venue/attraction mapping, status mapping, TBA/TBD time handling and the
// 500 ms request interval are carried over. What changes for the shared platform:
//   * the query is a governed geographic scope (country, city or lat/long + radius, window,
//     classification) instead of a hard-coded London music feed;
//   * pages are hard-capped per scope and every request is counted for the work-item budget;
//   * the API key never leaves this module (it is not stored in payloads, summaries or errors);
//   * output is provider evidence for the shared event register, not LTH gigs or publications.
// LTH keeps its own production Ticketmaster ingestion and editorial decisions untouched.
import { eventStatus, sha, type DiscoveryScope, type NormalisedEvent, type PerformerRef } from "./contracts.ts";

export const TICKETMASTER_DISCOVERY_ENDPOINT = "https://app.ticketmaster.com/discovery/v2/events.json";
export const TICKETMASTER_ORIGIN = "app.ticketmaster.com";
export const TICKETMASTER_PAGE_SIZE = 100;
export const TICKETMASTER_HARD_MAX_PAGES = 5;
export const TICKETMASTER_MIN_REQUEST_INTERVAL_MS = 500;

type TmDate = { dateTime?: string; localDate?: string; localTime?: string; dateTBD?: boolean; dateTBA?: boolean; timeTBA?: boolean; noSpecificTime?: boolean };
type TmLink = { url?: string };
type TmAttraction = { id?: string; name?: string; url?: string; externalLinks?: Record<string, TmLink[]>; classifications?: Array<{ genre?: { name?: string }; subGenre?: { name?: string } }> };
type TmVenue = {
  id?: string; name?: string; url?: string; city?: { name?: string }; country?: { countryCode?: string };
  postalCode?: string; timezone?: string; location?: { latitude?: string; longitude?: string };
};
export type TicketmasterEvent = {
  id?: string; name?: string; url?: string;
  dates?: { start?: TmDate; timezone?: string; status?: { code?: string } };
  promoter?: { id?: string; name?: string }; promoters?: Array<{ id?: string; name?: string }>;
  _embedded?: { venues?: TmVenue[]; attractions?: TmAttraction[] };
};
export type TicketmasterPage = { _embedded?: { events?: TicketmasterEvent[] }; page?: { totalPages?: number; number?: number }; errors?: Array<{ detail?: string }> };

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const httpsOrNull = (value: unknown) => {
  const v = text(value);
  if (!v) return null;
  try { const url = new URL(v); return url.protocol === "https:" ? url.toString() : null; } catch { return null; }
};
const coordinate = (value: unknown, limit: number) => {
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= limit && value !== "" && value != null ? Math.round(n * 1e6) / 1e6 : null;
};

function startOf(date: TmDate | undefined) {
  const localDate = text(date?.localDate) ?? text(date?.dateTime)?.slice(0, 10) ?? null;
  if (!date || date.dateTBA || date.dateTBD) return { localDate: null, startAt: null };
  // Only an explicit offset instant is an instant; a local time without a zone is not.
  const startAt = !date.timeTBA && !date.noSpecificTime && date.dateTime && /(?:Z|[+-]\d{2}:\d{2})$/i.test(date.dateTime) && Number.isFinite(Date.parse(date.dateTime))
    ? new Date(date.dateTime).toISOString() : null;
  return { localDate, startAt };
}

function officialHomepage(attraction: TmAttraction): string | null {
  const links = attraction.externalLinks?.homepage ?? [];
  for (const link of links) {
    const url = httpsOrNull(link.url);
    if (url && !/ticketmaster\./i.test(new URL(url).hostname)) return url;
  }
  return null;
}

export function mapTicketmasterEvent(event: TicketmasterEvent, scope: Pick<DiscoveryScope, "market">, observedAt: string): NormalisedEvent | null {
  const externalId = text(event.id);
  const title = text(event.name);
  const { localDate, startAt } = startOf(event.dates?.start);
  if (!externalId || !title || !localDate || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) return null;
  const venue = event._embedded?.venues?.[0];
  const venueName = text(venue?.name);
  const performers: PerformerRef[] = (event._embedded?.attractions ?? []).flatMap((attraction) => {
    const name = text(attraction.name);
    const providerId = text(attraction.id);
    if (!name || !providerId) return [];
    const genres = [...new Set((attraction.classifications ?? []).flatMap((c) => [text(c.genre?.name), text(c.subGenre?.name)]).filter((g): g is string => Boolean(g) && g !== "Undefined"))].slice(0, 4);
    return [{ name: name.slice(0, 200), provider: "TICKETMASTER" as const, providerId, officialUrl: officialHomepage(attraction), genres }];
  }).slice(0, 20);
  const promoters = [event.promoter, ...(event.promoters ?? [])].flatMap((item) => {
    const name = text(item?.name);
    return name ? [{ name: name.slice(0, 200), provider: "TICKETMASTER" as const, providerId: text(item?.id) }] : [];
  }).filter((item, index, all) => all.findIndex((other) => other.name === item.name) === index).slice(0, 5);
  // The provider's venue record only; the scope market is where we searched, not where the venue is.
  const rawCountry = text(venue?.country?.countryCode)?.toUpperCase();
  const countryCode = rawCountry && /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : null;
  const rawStatus = text(event.dates?.status?.code);
  return {
    sourceKind: "PROVIDER",
    provider: "TICKETMASTER",
    externalId,
    title: title.slice(0, 300),
    localDate,
    startAt,
    timezone: text(event.dates?.timezone) ?? text(venue?.timezone),
    status: eventStatus(rawStatus),
    venue: venueName ? {
      label: venueName.slice(0, 300),
      subjectKey: text(venue?.id) ? `ext:ticketmaster:${text(venue?.id)!.toLowerCase()}` : null,
      locality: text(venue?.city?.name),
      countryCode,
      postalCode: text(venue?.postalCode),
      latitude: coordinate(venue?.location?.latitude, 90),
      longitude: coordinate(venue?.location?.longitude, 180),
      provider: "TICKETMASTER",
      providerId: text(venue?.id),
      officialUrl: null,
    } : null,
    performers,
    organisers: promoters,
    ticketUrl: httpsOrNull(event.url),
    sourceUrl: httpsOrNull(event.url),
    evidenceRef: `provider:ticketmaster:event:${externalId}`,
    // Same provider record + same material facts = same evidence; changed facts are new evidence.
    fingerprint: sha(`ticketmaster:${externalId}:${localDate}:${startAt ?? ""}:${rawStatus ?? ""}:${venue?.id ?? ""}`, 48),
    market: countryCode ?? scope.market,
    observedAt,
  };
}

// Query parameters for one scope page. The key is added only at request time.
export function ticketmasterQuery(scope: DiscoveryScope, now: Date, page: number) {
  const start = new Date(now);
  const end = new Date(now.getTime() + scope.windowDays * 86_400_000);
  const params = new URLSearchParams({
    countryCode: scope.market,
    startDateTime: start.toISOString().replace(/\.\d{3}Z$/, "Z"),
    endDateTime: end.toISOString().replace(/\.\d{3}Z$/, "Z"),
    size: String(TICKETMASTER_PAGE_SIZE),
    page: String(page),
    sort: "date,asc",
  });
  if (scope.classification !== "all") params.set("classificationName", scope.classification);
  if (scope.latitude !== null && scope.longitude !== null) {
    params.set("latlong", `${scope.latitude},${scope.longitude}`);
    params.set("radius", String(scope.radiusKm ?? 25));
    params.set("unit", "km");
  } else if (scope.locality) {
    params.set("city", scope.locality);
  }
  return params;
}

export type ProviderFetchResult = {
  events: NormalisedEvent[];
  usage: { requests: number; pages: number; bytes: number; costMicroUsd: 0 };
  truncated: boolean;
  skipped: number;
  warnings: string[];
  /** The provider's own quota headers from the last response (for example Rate-Limit-Available), when it sent any. */
  allowance?: Record<string, string>;
};

/** Reads only the quota headers Ticketmaster publishes, so remaining entitlement is recorded rather than assumed. */
export function allowanceFromHeaders(headers: { forEach(callback: (value: string, key: string) => void): void } | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const found: Record<string, string> = {};
  headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (/^rate-limit(-[a-z]+)?$/.test(name) && /^[0-9a-z .:+-]{1,40}$/i.test(value)) found[name] = value;
  });
  return Object.keys(found).length ? found : undefined;
}

export class ProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export async function fetchTicketmasterScope(params: {
  apiKey: string;
  scope: DiscoveryScope;
  maxRequests: number;
  now?: Date;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ProviderFetchResult> {
  if (!params.apiKey) throw new ProviderError("PROVIDER_CREDENTIAL_MISSING", "Ticketmaster is not configured.", false);
  const now = params.now ?? new Date();
  const fetchImpl = params.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep = params.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxPages = Math.min(TICKETMASTER_HARD_MAX_PAGES, params.scope.maxProviderPages, Math.max(1, params.maxRequests));
  const observedAt = now.toISOString();
  const usage = { requests: 0, pages: 0, bytes: 0, costMicroUsd: 0 as const };
  const byId = new Map<string, NormalisedEvent>();
  let skipped = 0;
  let totalPages = 1;
  const warnings: string[] = [];
  let allowance: Record<string, string> | undefined;
  for (let page = 0; page < Math.min(totalPages, maxPages); page += 1) {
    if (page > 0) await sleep(TICKETMASTER_MIN_REQUEST_INTERVAL_MS);
    const query = ticketmasterQuery(params.scope, now, page);
    query.set("apikey", params.apiKey);
    usage.requests += 1;
    let response: Response;
    try {
      response = await fetchImpl(`${TICKETMASTER_DISCOVERY_ENDPOINT}?${query.toString()}`, { headers: { Accept: "application/json" } });
    } catch {
      throw new ProviderError("PROVIDER_TRANSPORT_FAILED", "Ticketmaster could not be reached.", true);
    }
    const body = await response.text();
    usage.bytes += body.length;
    allowance = allowanceFromHeaders(response.headers) ?? allowance;
    if (response.status === 429) throw new ProviderError("PROVIDER_RATE_LIMITED", "Ticketmaster rate limit reached.", true);
    if (response.status === 401 || response.status === 403) throw new ProviderError("PROVIDER_AUTH_FAILED", `Ticketmaster refused the request (HTTP ${response.status}).`, false);
    if (!response.ok) throw new ProviderError("PROVIDER_HTTP_ERROR", `Ticketmaster returned HTTP ${response.status}.`, response.status >= 500);
    let payload: TicketmasterPage;
    try { payload = JSON.parse(body) as TicketmasterPage; } catch { throw new ProviderError("PROVIDER_MALFORMED_RESPONSE", "Ticketmaster returned a malformed response.", true); }
    usage.pages += 1;
    totalPages = Math.max(0, Number(payload.page?.totalPages ?? 1));
    for (const raw of payload._embedded?.events ?? []) {
      const mapped = mapTicketmasterEvent(raw, params.scope, observedAt);
      if (!mapped) { skipped += 1; continue; }
      if (!byId.has(mapped.externalId!)) byId.set(mapped.externalId!, mapped);
    }
  }
  const truncated = totalPages > maxPages;
  if (truncated) warnings.push(`Scope has ${totalPages} provider pages; ${maxPages} read within the scope budget.`);
  if (skipped) warnings.push(`${skipped} provider events without a confirmed date were skipped.`);
  return { events: [...byId.values()], usage, truncated, skipped, warnings, ...(allowance ? { allowance } : {}) };
}
