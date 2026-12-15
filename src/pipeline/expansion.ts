// Bounded relationship and graph expansion. Reuses the existing follow-up evaluator from the
// emerging-artist discovery loop (ticketing/streaming rejection, visited-origin skipping, hop
// limits). Each surviving edge becomes an EXPANSION_CANDIDATE observation that is routed like any
// other observation and, when executable, charged to the root expansion budget (depth, spawn,
// request, page and byte limits enforced in the database). Reaching a limit is STOP, not failure.
import { createHash } from "node:crypto";
import type { validateSourceDiscoveryResult } from "../nexus/contracts.ts";
import {
  evaluateFollowUpUrlsFromDiscoveryResult, normalizeDomainKey,
  type EvaluatedFollowUpCandidate, type FollowUpDisposition,
} from "../nexus/source-discovery/emerging-artist-expansion.ts";
import type { EntityType, SourceClass, WorkItem } from "./contracts.ts";
import { intakeObservation } from "./intake.ts";
import type { PipelineStore } from "./store.ts";

// Per parent result, at most this many edges are routed; the rest are counted, not dropped silently.
export const MAX_EDGES_PER_RESULT = 25;

export type ExpansionSummary = {
  evaluated: number;
  byDisposition: Partial<Record<FollowUpDisposition, number>>;
  routed: number;
  spawned: number;
  stopped: number;
  held: number;
  truncated: number;
  stopReason: string | null;
  // Subjects routed from performer links, so event registration links to them instead of
  // creating a second, name-only artist subject.
  performerSubjects?: Array<{ performer: string; subjectKey: string; url: string }>;
};

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

// A linked site is crawlable first-party evidence only when it is demonstrably the performer's own
// site (host matches the billed act) or its domain is already a verified pipeline source.
function sourceClassFor(candidate: EvaluatedFollowUpCandidate, verifiedDomains: ReadonlySet<string>): SourceClass {
  if (candidate.inferredRole === "ARTIST_CONTROLLED_WEBSITE" || verifiedDomains.has(candidate.registrableDomain)) return "OFFICIAL_FIRST_PARTY_PAGE";
  return "SECONDARY_PUBLIC_WEB";
}

function entityTypeFor(candidate: EvaluatedFollowUpCandidate): EntityType {
  if (candidate.inferredRole === "ARTIST_CONTROLLED_WEBSITE") return "CREATIVE_ENTITY";
  if (candidate.inferredRole === "VENUE_OR_EVENT_WEBSITE") return "VENUE";
  return "ORGANISATION";
}

export async function expandFromDiscoveryResult(params: {
  store: PipelineStore;
  item: WorkItem;
  discoveryResult: ReturnType<typeof validateSourceDiscoveryResult>;
  resultRef: string;
  verifiedDomains?: ReadonlySet<string>;
}): Promise<ExpansionSummary> {
  const { store, item, discoveryResult } = params;
  const maxDepth = Math.min(2, Math.max(0, Number(item.payload.expansionMaxDepth ?? 0)));
  const summary: ExpansionSummary = { evaluated: 0, byDisposition: {}, routed: 0, spawned: 0, stopped: 0, held: 0, truncated: 0, stopReason: null };
  if (!item.expansion_budget_id) return { ...summary, stopReason: "NO_EXPANSION_BUDGET" };
  if (item.depth >= maxDepth) return { ...summary, stopReason: `MAX_DEPTH_${maxDepth}_REACHED` };

  const sourceDomain = normalizeDomainKey(discoveryResult.source.verifiedUrl);
  const candidates = evaluateFollowUpUrlsFromDiscoveryResult(discoveryResult, {
    currentHopDepth: item.depth,
    maxExpansionHops: maxDepth,
    phaseBudgetMode: "PHASE3B",
    visitedOrigins: new Set([sourceDomain, new URL(discoveryResult.source.verifiedUrl).origin]),
    evaluateOriginPermission: () => ({ permitted: true, reasonCode: "BOUNDED_PIPELINE_EXPANSION" }),
  });
  summary.evaluated = candidates.length;
  for (const candidate of candidates) summary.byDisposition[candidate.disposition] = (summary.byDisposition[candidate.disposition] ?? 0) + 1;

  const eligible = candidates.filter((candidate) => candidate.disposition === "ELIGIBLE_FOLLOW_UP")
    .sort((a, b) => a.candidateUrl.localeCompare(b.candidateUrl));
  summary.truncated = Math.max(0, eligible.length - MAX_EDGES_PER_RESULT);

  const acceptanceRun = typeof item.payload.acceptanceRun === "string" ? item.payload.acceptanceRun : null;

  for (const candidate of eligible.slice(0, MAX_EDGES_PER_RESULT)) {
    const label = candidate.relatedPerformers.length === 1 ? candidate.relatedPerformers[0]! : null;
    const result = await intakeObservation({
      idempotencyKey: `expansion:${item.id}:${hash(candidate.candidateUrl)}`,
      originatingProduct: item.originating_product,
      observationKind: "EXPANSION_CANDIDATE",
      subjectEntityType: entityTypeFor(candidate),
      subjectLabel: label ?? candidate.registrableDomain,
      sourceUrl: candidate.candidateUrl,
      sourceClass: sourceClassFor(candidate, params.verifiedDomains ?? new Set()),
      evidenceRefs: [`${params.resultRef}#event:${hash(candidate.discoveredFromEventUrl)}`],
      roles: candidate.inferredRole === "ARTIST_CONTROLLED_WEBSITE" ? ["ARTIST"] : candidate.inferredRole === "PROMOTER_OR_SHOWCASE_WEBSITE" ? ["PROMOTER"] : [],
      marketScope: typeof item.payload.marketScope === "string" ? item.payload.marketScope : "GB",
    }, store, { expansionBudgetId: item.expansion_budget_id, parentWorkId: item.id, depth: candidate.hopDepth, expansionMaxDepth: maxDepth, acceptanceRun });
    summary.routed += 1;
    if (label) (summary.performerSubjects ??= []).push({ performer: label, subjectKey: result.subjectKey, url: candidate.candidateUrl });
    if (result.work?.outcome === "STOPPED") {
      summary.stopped += 1;
      summary.stopReason ??= result.work.stopReason ?? "EXPANSION_LIMIT";
    } else if (result.work?.state === "HELD") summary.held += 1;
    else if (result.work?.outcome === "CREATED") summary.spawned += 1;
  }
  if (!eligible.length) summary.stopReason ??= "NO_FURTHER_EXPANSION";
  return summary;
}
