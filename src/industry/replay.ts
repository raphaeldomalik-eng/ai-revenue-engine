import { NAME_CONFIRMED, NAME_UNCONFIRMED } from "../nexus/source-discovery/extractors/resources.ts";
import { isNavigationName, isWebAddress, isOtherCompanyName } from "../nexus/source-discovery/extractors/name-safety.ts";
// Cache-only replay of retained first-party crawl results into the industry catalogue (Slice 5).
//
// Production already holds source-discovery results from earlier first-party crawls. Their keys
// predate the pipeline worker, so the worker cannot reuse them. This replays the event listings
// they retained (performers and organisers at each venue) through the same extraction and
// relationship processing the worker uses. It makes no network request and spawns no crawl
// (no expansion context); a party that has no official site is recorded and its website lookup
// is held by the existing paid-provider policy. The market is taken from the result's own evidence. Each result's extraction is retained under its
// result ref and every statement is fingerprinted, so a repeat replay reuses the evidence.
import { partyKeys, industryKindFor } from "./contracts.ts";
import { extractIndustryMentions, type SourceSubject } from "./extract.ts";
import { processIndustryExtraction, type IndustrySummary } from "./process.ts";
import type { IndustryStore } from "./store.ts";
import type { PipelineStore } from "../pipeline/store.ts";

export const MAX_REPLAY_RESULTS = 10;
// Bumped whenever listing extraction changes. Each version's extraction is retained under its own
// ref, so a result cached by an earlier extractor is re-extracted once from the stored listings and
// then reused. Statements are fingerprinted from their content, so a re-extraction that repeats an
// earlier statement reuses its evidence (and keeps any operator decision) instead of adding a record.
// v3: every reached source is recorded as its own party (a venue's own site), with or without listings.
export const LISTING_EXTRACTION_VERSION = 3;

// The parts of a stored nexus.source-discovery-result.v2 payload the replay reads.
export type RetainedResultRow = {
  key: string;
  createdAt: string;
  source: { verifiedUrl?: unknown; finalUrl?: unknown; observedAt?: unknown } | null;
  subject: { entityType?: unknown } | null;
  crawlStatus: unknown;
  events: unknown;
  contacts: unknown;
  facts?: unknown;
};

export type ReplayItem = { resultRef: string; host: string; label: string; market: string | null; marketSignals: string[]; mentions: number; industry?: IndustrySummary; skipped?: string };

// The market a retained result evidences, or null. Every signal comes from the stored crawl of the
// venue's own site: its domain, the postal addresses it publishes, international phone prefixes and
// the timezone its listings state. Local-format numbers and unstated timezones are not signals. A
// record is attributed to a market only when at least one signal names it and none names another.
const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
export function marketFromEvidence(host: string, row: Pick<RetainedResultRow, "events" | "contacts" | "facts">): { market: string | null; signals: string[] } {
  const signals = new Set<string>();
  if (/\.(uk|cymru|wales|scot)$/.test(host)) signals.add("GB:domain");
  else if (/\.ie$/.test(host)) signals.add("IE:domain");
  else if (/\.za$/.test(host)) signals.add("ZA:domain");
  const list = (value: unknown) => (Array.isArray(value) ? value : []).filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === "object");
  for (const fact of list(row.facts)) {
    if (!/^(address|addressCountry|postalCode|addressRegion|addressLocality|streetAddress)$/.test(String(fact.fieldName ?? ""))) continue;
    const value = String(fact.value ?? "");
    if (/united kingdom|\b(england|scotland|wales|northern ireland)\b|,\s*(GB|UK)\b/i.test(value) || UK_POSTCODE.test(value)) signals.add("GB:address");
    else if (/south africa|,\s*ZA\b/i.test(value)) signals.add("ZA:address");
    else if (/\bireland\b|,\s*IE\b/i.test(value)) signals.add("IE:address");
    else if (/,\s*[A-Z]{2}\s*$/.test(value.trim())) signals.add(`OTHER:address:${value.trim().slice(-2)}`);
  }
  for (const contact of list(row.contacts)) {
    if (contact.type !== "PHONE") continue;
    const digits = String(contact.value ?? "").replace(/[^\d+]/g, "").replace(/^00/, "+");
    if (!digits.startsWith("+")) continue;
    signals.add(digits.startsWith("+44") ? "GB:phone" : digits.startsWith("+353") ? "IE:phone" : digits.startsWith("+27") ? "ZA:phone" : `OTHER:phone:${digits.slice(0, 4)}`);
  }
  for (const event of list(row.events)) {
    const zone = event.timezone;
    if (zone === "Europe/London") signals.add("GB:timezone");
    else if (zone === "Europe/Dublin") signals.add("IE:timezone");
    else if (zone === "Africa/Johannesburg") signals.add("ZA:timezone");
  }
  const markets = new Set([...signals].map((signal) => signal.split(":")[0]!));
  return { market: markets.size === 1 && !markets.has("OTHER") ? [...markets][0]! : null, signals: [...signals].sort() };
}

function hostOf(url: string) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return null; }
}

// Latest COMPLETED or PARTIAL result per host that carries event listings, optionally narrowed to
// rows whose retained text mentions a market term (for example a city), in a stable order.
function latestPerHost<T extends Pick<RetainedResultRow, "source" | "crawlStatus" | "createdAt">>(rows: T[]) {
  const latest = new Map<string, T>();
  for (const row of rows) {
    const host = hostOf(String(row.source?.verifiedUrl ?? ""));
    if (!host || (row.crawlStatus !== "COMPLETED" && row.crawlStatus !== "PARTIAL")) continue;
    const seen = latest.get(host);
    if (!seen || seen.createdAt < row.createdAt) latest.set(host, row);
  }
  return latest;
}

// Every first-party source the crawler reached (latest COMPLETED or PARTIAL result per host), with or
// without listings, in a stable order. Continuous acquisition records each source as its own party.
export function selectRetainedSources<T extends Pick<RetainedResultRow, "source" | "crawlStatus" | "createdAt">>(rows: T[]) {
  return [...latestPerHost(rows).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([host, row]) => ({ host, row }));
}

export function selectRetained(rows: RetainedResultRow[], match: string | null) {
  const latest = latestPerHost(rows);
  const term = match?.trim().toLowerCase() || null;
  return [...latest.entries()]
    .filter(([, row]) => Array.isArray(row.events) && row.events.length > 0)
    .filter(([, row]) => !term || JSON.stringify([row.source, row.events]).toLowerCase().includes(term))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([host, row]) => ({ host, row }));
}

// A venue's own name as its listings give it most often; any other source's name as its own site
// states it (identity facts), otherwise its host. A promoter is never labelled with a venue's name.
export function identityName(facts: unknown, fields: string[]) {
  const list = (Array.isArray(facts) ? facts : []).filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === "object");
  // A name the site itself confirms wins; after that the site's name comes before a trading or legal one.
  const confirmed = list.find((f) => f.fieldName === "siteName" && Number(f.confidence) >= NAME_CONFIRMED && typeof f.value === "string" && f.value.trim().length >= 2 && f.value.trim().length <= 80 && !isNavigationName(f.value))?.value;
  if (typeof confirmed === "string") return confirmed.trim();
  const usable = (f: Record<string, unknown>) => typeof f.value === "string" && f.value.trim().length >= 2 && f.value.trim().length <= 80 && !isNavigationName(f.value) && !isWebAddress(f.value) && !isOtherCompanyName(f.value);
  // A name the site states comes first; one only a title gave, and then a legal name, stand in when there is none.
  const stated = fields.filter((field) => field !== "legalName");
  for (const [searched, titleToo] of [[stated, false], [fields, true]] as const) {
    for (const field of searched) {
      const value = list.find((f) => f.fieldName === field && usable(f) && (titleToo || !(Number(f.confidence) <= NAME_UNCONFIRMED)))?.value;
      if (typeof value === "string") return value.trim();
    }
  }
  return null;
}

// A venue with no listings is named from its own site: the name it states for itself, then its site name.
const VENUE_NAME_FIELDS = ["explicitVenueName", "placeName", "tradingName", "siteName"];

function labelFor(host: string, entityType: string, events: Array<Record<string, unknown>>, facts: unknown) {
  if (entityType !== "VENUE") return identityName(facts, ["siteName", "tradingName", "legalName"]) ?? host;
  const counts = new Map<string, number>();
  for (const event of events) {
    const text = typeof event.venueText === "string" ? event.venueText.trim() : "";
    if (text.length >= 2 && text.length <= 80) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? identityName(facts, VENUE_NAME_FIELDS) ?? host;
}

export function retainedRefFor(key: string) {
  return `nexus_executor_results:${key}#listings:v${LISTING_EXTRACTION_VERSION}`;
}

export async function replayRetainedResult(params: {
  store: PipelineStore;
  industry: IndustryStore;
  host: string;
  row: RetainedResultRow;
  originatingProduct: string;
}): Promise<ReplayItem> {
  const { row, host } = params;
  const resultRef = `nexus_executor_results:${row.key}`;
  const events = (Array.isArray(row.events) ? row.events : []).filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object");
  const entityType = typeof row.subject?.entityType === "string" ? row.subject.entityType : "VENUE";
  const label = labelFor(host, entityType, events, row.facts);
  const { market, signals: marketSignals } = marketFromEvidence(host, row);
  // No market is assumed: without consistent evidence the result is left for review, not recorded.
  const retainedRef = retainedRefFor(row.key);
  if (!market) {
    // Retained as reviewed under this version, so continuous acquisition does not revisit it every run.
    await params.industry.retainExtraction(retainedRef, { source: { roles: [], genres: [], evidenceRef: null }, mentions: [], truncated: 0, skipped: "MARKET_UNRESOLVED", marketSignals } as never);
    return { resultRef, host, label, market, marketSignals, mentions: 0, skipped: "MARKET_UNRESOLVED" };
  }
  const verifiedUrl = String(row.source?.verifiedUrl ?? "");
  const kind = industryKindFor(entityType);
  const subjectKey = partyKeys({ name: label, kind, roles: [], officialUrl: verifiedUrl, locality: null })[0] ?? `domain:${host}`;
  const source: SourceSubject = { subjectKey, entityType, label, sourceUrl: verifiedUrl, locality: null };

  let extraction = await params.industry.retained(retainedRef);
  const cached = Boolean(extraction);
  if (!extraction) {
    const eventCandidates = events.map((event) => ({
      ...event,
      title: String(event.title ?? ""),
      eventStatus: typeof event.eventStatus === "string" ? event.eventStatus : null,
      startAt: typeof event.startAt === "string" ? event.startAt : null,
      performers: Array.isArray(event.performers) ? event.performers.filter((p): p is string => typeof p === "string") : [],
      organiser: typeof event.organiser === "string" ? event.organiser : null,
      venueText: typeof event.venueText === "string" ? event.venueText : null,
      sourceEventUrl: String(event.sourceEventUrl ?? event.sourcePageUrl ?? verifiedUrl),
    }));
    const publicContacts = Array.isArray(row.contacts) ? row.contacts as never[] : [];
    const observedAt = typeof row.source?.observedAt === "string" ? row.source.observedAt : row.createdAt;
    extraction = extractIndustryMentions({ documents: [], result: { eventCandidates, publicContacts } as never, source, resultRef, observedAt });
  }
  // A source with no statements is still a party when its own verified site establishes its role
  // (a venue's site is evidence that it is a venue). Otherwise there is nothing to record.
  if (!extraction.mentions.length && !extraction.source.roles.length) {
    if (!cached) await params.industry.retainExtraction(retainedRef, extraction);
    return { resultRef, host, label, market, marketSignals, mentions: 0, skipped: "NO_INDUSTRY_STATEMENTS" };
  }
  const industry = await processIndustryExtraction({
    store: params.store,
    industry: params.industry,
    extraction,
    context: { originatingProduct: params.originatingProduct, market, workItemId: null, rootKey: `replay:${row.key}`, source, expansion: null },
  });
  // Retained only once processed, so a failure part-way leaves the result pending for the next run.
  if (!cached) await params.industry.retainExtraction(retainedRef, extraction);
  return { resultRef, host, label, market, marketSignals, mentions: extraction.mentions.length, industry };
}
