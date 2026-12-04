// Cache-only replay of retained first-party crawl results into the industry catalogue (Slice 5).
//
// Production already holds source-discovery results from earlier first-party crawls. Their keys
// predate the pipeline worker, so the worker cannot reuse them. This replays the event listings
// they retained (performers and organisers at each venue) through the same extraction and
// relationship processing the worker uses. It makes no network request and spawns no crawl
// (no expansion context); a party that has no official site is recorded and its website lookup
// is held by the existing paid-provider policy. Each result's extraction is retained under its
// result ref and every statement is fingerprinted, so a repeat replay reuses the evidence.
import { partyKeys, industryKindFor } from "./contracts.ts";
import { extractIndustryMentions, type SourceSubject } from "./extract.ts";
import { processIndustryExtraction, type IndustrySummary } from "./process.ts";
import type { IndustryStore } from "./store.ts";
import type { PipelineStore } from "../pipeline/store.ts";

export const MAX_REPLAY_RESULTS = 10;

// The parts of a stored nexus.source-discovery-result.v2 payload the replay reads.
export type RetainedResultRow = {
  key: string;
  createdAt: string;
  source: { verifiedUrl?: unknown; finalUrl?: unknown; observedAt?: unknown } | null;
  subject: { entityType?: unknown } | null;
  crawlStatus: unknown;
  events: unknown;
  contacts: unknown;
};

export type ReplayItem = { resultRef: string; host: string; label: string; mentions: number; industry?: IndustrySummary; skipped?: string };

function hostOf(url: string) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return null; }
}

// Latest COMPLETED or PARTIAL result per host that carries event listings, optionally narrowed to
// rows whose retained text mentions a market term (for example a city), in a stable order.
export function selectRetained(rows: RetainedResultRow[], match: string | null) {
  const latest = new Map<string, RetainedResultRow>();
  for (const row of rows) {
    const host = hostOf(String(row.source?.verifiedUrl ?? ""));
    if (!host || (row.crawlStatus !== "COMPLETED" && row.crawlStatus !== "PARTIAL")) continue;
    const seen = latest.get(host);
    if (!seen || seen.createdAt < row.createdAt) latest.set(host, row);
  }
  const term = match?.trim().toLowerCase() || null;
  return [...latest.entries()]
    .filter(([, row]) => Array.isArray(row.events) && row.events.length > 0)
    .filter(([, row]) => !term || JSON.stringify([row.source, row.events]).toLowerCase().includes(term))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([host, row]) => ({ host, row }));
}

// The venue's own name as its listings give it most often, otherwise its host.
function labelFor(host: string, events: Array<Record<string, unknown>>) {
  const counts = new Map<string, number>();
  for (const event of events) {
    const text = typeof event.venueText === "string" ? event.venueText.trim() : "";
    if (text.length >= 2 && text.length <= 80) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? host;
}

export async function replayRetainedResult(params: {
  store: PipelineStore;
  industry: IndustryStore;
  host: string;
  row: RetainedResultRow;
  market: string;
  originatingProduct: string;
}): Promise<ReplayItem> {
  const { row, host } = params;
  const resultRef = `nexus_executor_results:${row.key}`;
  const events = (Array.isArray(row.events) ? row.events : []).filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object");
  const label = labelFor(host, events);
  const verifiedUrl = String(row.source?.verifiedUrl ?? "");
  const entityType = typeof row.subject?.entityType === "string" ? row.subject.entityType : "VENUE";
  const kind = industryKindFor(entityType);
  const subjectKey = partyKeys({ name: label, kind, roles: [], officialUrl: verifiedUrl, locality: null })[0] ?? `domain:${host}`;
  const source: SourceSubject = { subjectKey, entityType, label, sourceUrl: verifiedUrl, locality: null };

  let extraction = await params.industry.retained(resultRef);
  if (!extraction) {
    const eventCandidates = events.map((event) => ({
      ...event,
      title: String(event.title ?? ""),
      performers: Array.isArray(event.performers) ? event.performers.filter((p): p is string => typeof p === "string") : [],
      organiser: typeof event.organiser === "string" ? event.organiser : null,
      venueText: typeof event.venueText === "string" ? event.venueText : null,
      sourceEventUrl: String(event.sourceEventUrl ?? event.sourcePageUrl ?? verifiedUrl),
    }));
    const publicContacts = Array.isArray(row.contacts) ? row.contacts as never[] : [];
    const observedAt = typeof row.source?.observedAt === "string" ? row.source.observedAt : row.createdAt;
    extraction = extractIndustryMentions({ documents: [], result: { eventCandidates, publicContacts } as never, source, resultRef, observedAt });
    await params.industry.retainExtraction(resultRef, extraction);
  }
  if (!extraction.mentions.length) return { resultRef, host, label, mentions: 0, skipped: "NO_INDUSTRY_STATEMENTS" };
  const industry = await processIndustryExtraction({
    store: params.store,
    industry: params.industry,
    extraction,
    context: { originatingProduct: params.originatingProduct, market: params.market, workItemId: null, rootKey: `replay:${row.key}`, source, expansion: null },
  });
  return { resultRef, host, label, mentions: extraction.mentions.length, industry };
}
