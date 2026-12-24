// Durable worker: claim -> checkpoint -> execute through the existing executor -> account usage
// -> complete (success, no further action, held, retry with backoff, or dead). Work is dispatched
// by purpose; only SOURCE_DISCOVERY is executable in phase 2. Paid providers are refused here as
// well as in the database.
import { createHash } from "node:crypto";
import { CONTRACTS, validateSourceDiscoveryResult } from "../nexus/contracts.ts";
import {
  executeSourceDiscoveryRequest, sourceDiscoveryExecutionKey, sourceDiscoveryReplayable, storageFailureCode, SOURCE_DISCOVERY_EXECUTION_VERSION,
  type NexusResultStore, type SourceDiscoveryExecutorOptions,
} from "../nexus/executor.ts";
import { normaliseFirstPartyEvents } from "../discovery/first-party.ts";
import { runProviderDiscovery, type StructuredProviders } from "../discovery/provider-worker.ts";
import { registerEvents, type RegisterSummary } from "../discovery/register.ts";
import type { DiscoveryStore } from "../discovery/store.ts";
import { extractIndustryMentions } from "../industry/extract.ts";
import { identityName } from "../industry/replay.ts";
import { isNavigationName, isWebAddress } from "../nexus/source-discovery/extractors/name-safety.ts";
import type { ExtractionResult } from "../industry/contracts.ts";
import { processIndustryExtraction, type IndustrySummary } from "../industry/process.ts";
import { holdLease, LONGEST_HELD_MS } from "./hold.ts";
import type { IndustryStore } from "../industry/store.ts";
import type { FetchedDocument } from "../nexus/source-discovery/types.ts";
import { resultStoreTerminalUrlHistory } from "../nexus/source-discovery/terminal-url-history.ts";
import { EXECUTABLE_PURPOSES, PAID_PROVIDERS, PipelineInputError, type WorkItem, type WorkOutcome } from "./contracts.ts";
import { expandFromDiscoveryResult, type ExpansionSummary } from "./expansion.ts";
import type { PipelineStore } from "./store.ts";

export type WorkerDeps = {
  store: PipelineStore;
  resultStore: NexusResultStore;
  // How often the claim on an item is renewed while its website is being read. Default: a third of the lease.
  heartbeatMs?: number;
  // The longest one read may hold its item. Default: LONGEST_HELD_MS.
  longestReadMs?: number;
  executorOptions?: SourceDiscoveryExecutorOptions;
  // Defaults to the existing Nexus source-discovery executor; injectable for offline replay tests.
  executeSourceDiscovery?: typeof executeSourceDiscoveryRequest;
  // Shared event register (Slice 4). Without it, first-party events stay in the stored result only.
  discovery?: DiscoveryStore;
  // Structured providers configured for this deployment. Absent = provider work is held.
  structuredProviders?: StructuredProviders;
  // Music industry catalogue (Slice 5). Without it, industry statements stay in the stored pages only.
  industry?: IndustryStore;
  now?: () => Date;
};

export type WorkerItemReport = { workId: string; purpose: string; subjectKey: string; outcome: WorkOutcome["kind"]; state: string | null; errorCode?: string; replayed?: boolean; expansion?: ExpansionSummary; events?: RegisterSummary; industry?: IndustrySummary | { failed: string }; leaseLost?: boolean };

const MARKET_TIMEZONES: Record<string, string> = { GB: "Europe/London", IE: "Europe/Dublin", ZA: "Africa/Johannesburg" };
export type WorkerReport = { workerId: string; claimed: number; items: WorkerItemReport[] };

function uuidFrom(seed: string) {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16]!, 16) % 4]!;
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

const ZERO_USAGE = { requests: 0, pages: 0, bytes: 0, costMicroUsd: 0 };

// The request key is stable per subject, source, extractor set and freshness window, so retries
// and repeat submissions reuse the stored evidence instead of crawling again.
export function sourceDiscoveryRequestFor(item: WorkItem, now: Date) {
  const verifiedSourceUrl = String(item.payload.verifiedSourceUrl ?? "");
  const requested = Array.isArray(item.payload.requestedExtractors) ? (item.payload.requestedExtractors as string[]) : ["IDENTITY"];
  // A declared music organisation (label, agency, radio and so on) is read for its shows and events too.
  const extractors = [...new Set(item.payload.declaredSubjectType ? [...requested, "EVENTS"] : requested)].sort();
  const freshnessBucket = Math.floor(now.getTime() / (item.freshness_hours * 3_600_000));
  // A declared organisation type is part of the key, so a result read as something else is never replayed for it.
  const readAs = typeof item.payload.declaredSubjectType === "string" ? `:${item.payload.declaredSubjectType}` : "";
  const part = continuationOf(item);
  const idempotencyKey = uuidFrom(`aire-pipeline:${item.subject_key}:${verifiedSourceUrl}:${extractors.join(",")}:${freshnessBucket}${readAs}${part ? `:part${part.part}` : ""}`);
  const venueName = typeof item.payload.venueName === "string" && item.payload.venueName.trim() ? item.payload.venueName.trim() : null;
  return {
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_REQUEST,
    discoveryRequestId: uuidFrom(`aire-pipeline-request:${item.id}`),
    idempotencyKey,
    correlationId: uuidFrom(`aire-pipeline-correlation:${item.id}`),
    originatingProduct: item.originating_product,
    subjectReference: item.canonical_entity_id
      ? { canonicalEntityId: item.canonical_entity_id, candidateReference: null, entityType: item.subject_entity_type }
      : { canonicalEntityId: null, candidateReference: { sourceSystem: "ai_revenue_engine_pipeline", sourceRecordId: item.subject_key.slice(0, 512) }, entityType: item.subject_entity_type },
    verifiedSourceUrl,
    requestedExtractors: extractors,
    venueName,
    freshnessRequirements: { maxAgeHours: item.freshness_hours },
    crawlBudget: {
      maxPages: Math.max(1, Math.min(12, item.request_budget - 2)),
      maxRequests: item.request_budget,
      maxBytesPerResponse: 2_500_000,
      maxRedirects: 4,
      maxRetries: 1,
      timeoutMs: 15_000,
      minRequestDelayMs: 500,
      maxSitemapFetches: 1,
    },
    existingEvidenceRefs: [],
    requestedBy: { actorType: "SYSTEM", actorId: "aire-pipeline-worker" },
    createdAt: now.toISOString(),
  };
}

// A read that ran out of time is continued by the next attempt, as its own part with its own stored result.
type Continuation = { part: number; unread: string[]; read: string[] };
const continuationOf = (item: Pick<WorkItem, "checkpoint">): Continuation | null => {
  const value = item.checkpoint?.continuation as Continuation | undefined;
  return value && Number.isInteger(value.part) && Array.isArray(value.unread) && Array.isArray(value.read) ? value : null;
};

// Roster, line-up and release pages are planned only for Nexus research on a source that is not a venue.
export const readsListPages = (item: Pick<WorkItem, "originating_product" | "subject_entity_type">) =>
  item.originating_product === "prestige_nexus" && item.subject_entity_type !== "VENUE";

async function registerFirstPartyEvents(item: WorkItem, deps: WorkerDeps, result: ReturnType<typeof validateSourceDiscoveryResult>, resultRef: string, expansion: ExpansionSummary, claim: { claimLost: () => boolean; confirm: () => Promise<void> }): Promise<RegisterSummary | undefined> {
  if (!deps.discovery || !result.eventCandidates.length) return undefined;
  const market = typeof item.payload.marketScope === "string" ? item.payload.marketScope : "GB";
  const context = {
    originatingProduct: item.originating_product,
    // Seed crawls planned from a discovery scope carry it in their trigger (observation:seed:<scope>:<hash>).
    scopeKey: typeof item.payload.scopeKey === "string" ? item.payload.scopeKey : /^observation:seed:([a-z0-9][a-z0-9-]{2,63}):/.exec(item.trigger_ref ?? "")?.[1] ?? null,
    market,
    workItemId: item.id,
    resultRef,
    sourceSubject: {
      subjectKey: item.subject_key,
      entityType: item.subject_entity_type,
      label: item.subject_label,
      locality: typeof item.payload.locality === "string" ? item.payload.locality : null,
      sourceUrl: result.source.verifiedUrl,
    },
  };
  const { events } = normaliseFirstPartyEvents(result, context, MARKET_TIMEZONES[market] ?? null);
  const maxDepth = Math.min(2, Math.max(0, Number(item.payload.expansionMaxDepth ?? 0)));
  const acceptanceRun = typeof item.payload.acceptanceRun === "string" ? item.payload.acceptanceRun : null;
  return await registerEvents({
    store: deps.store,
    discovery: deps.discovery,
    events,
    context,
    claimLost: claim.claimLost,
    confirmClaim: claim.confirm,
    resume: item.attempt_count > 1,
    // Performer sites the crawl expansion already routed are linked, not routed a second time.
    knownPerformerSubjects: new Map((expansion.performerSubjects ?? []).map((entry) => [entry.performer, entry.subjectKey])),
    expansion: item.expansion_budget_id && item.depth < maxDepth
      ? { expansionBudgetId: item.expansion_budget_id, parentWorkId: item.id, depth: item.depth + 1, expansionMaxDepth: maxDepth, acceptanceRun }
      : null,
  });
}

// Industry statements from the pages this crawl fetched (or, on replay, the extraction retained when
// they were first fetched), processed into profiles and relationships under the same budget as
// event expansion.
const PAGE_FACTS_NOT_HELD = "AIRE_INDUSTRY_PAGES_NOT_HELD";
type SourceResult = ReturnType<typeof validateSourceDiscoveryResult>;
const industrySource = (item: WorkItem, result: SourceResult) => ({
  subjectKey: item.subject_key, entityType: item.subject_entity_type,
  // A web address or a menu label is not a name where the page states one.
  label: !item.subject_label || isWebAddress(item.subject_label) || isNavigationName(item.subject_label)
    ? identityName(result.identityFacts, item.subject_entity_type === "VENUE" ? ["explicitVenueName", "placeName", "siteName"] : ["siteName", "tradingName"]) ?? item.subject_label : item.subject_label,
  sourceUrl: result.source.verifiedUrl, locality: typeof item.payload.locality === "string" ? item.payload.locality : null,
  declaredType: typeof item.payload.declaredSubjectType === "string" ? item.payload.declaredSubjectType : null,
});
const nothingToExtract = (result: SourceResult, documents: FetchedDocument[]) => !documents.length && !result.eventCandidates.length && !result.publicContacts.length;
const extractFor = (item: WorkItem, result: SourceResult, resultRef: string, documents: FetchedDocument[]) =>
  extractIndustryMentions({ documents, result, source: industrySource(item, result), resultRef, observedAt: result.source.observedAt });
const industryFailure = (error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  return { failed: typeof code === "string" ? code : "AIRE_INDUSTRY_PROCESSING_FAILED" };
};

// Kept before the result is stored: a run stopped later is finished from the stored result, which has no pages.
async function keepPageFacts(item: WorkItem, deps: WorkerDeps, result: SourceResult, resultRef: string, documents: FetchedDocument[]) {
  if (!deps.industry || nothingToExtract(result, documents)) return;
  let extraction: ReturnType<typeof extractIndustryMentions>;
  // A page the extractor cannot read is reported when the extraction is processed; failing to save one stops the run.
  try { extraction = extractFor(item, result, resultRef, documents); } catch { return; }
  await retainPageFacts(deps.industry, resultRef, extraction);
}

// A kept extraction is never overwritten, so one that said nothing must not stand in for a later one that does.
const saysSomething = (extraction: ExtractionResult) => extraction.mentions.length > 0;
async function retainPageFacts(industry: IndustryStore, resultRef: string, extraction: ExtractionResult) {
  await industry.retainExtraction(resultRef, extraction);
  if (!saysSomething(extraction)) return;
  const held = await industry.retained(resultRef);
  if (held && !saysSomething(held)) await industry.retainExtraction(`${resultRef}#filled`, extraction);
}
async function keptPageFacts(industry: IndustryStore, resultRef: string) {
  const held = await industry.retained(resultRef);
  return held && !saysSomething(held) ? await industry.retained(`${resultRef}#filled`) ?? held : held;
}

// Database errors are not caught: the item is tried again from the stored result and never reported done without these.
async function processIndustry(item: WorkItem, deps: WorkerDeps, result: SourceResult, resultRef: string, documents: FetchedDocument[], replayed: boolean): Promise<IndustrySummary | { failed: string } | undefined> {
  if (!deps.industry) return undefined;
  const market = typeof item.payload.marketScope === "string" ? item.payload.marketScope : "GB";
  const source = industrySource(item, result);
  let extraction = await keptPageFacts(deps.industry, resultRef);
  if (!extraction) {
    // A read of pages leaves its extraction behind. Without it, what the pages said cannot be rebuilt from the result.
    if (replayed && !documents.length && result.crawl.pageCount > 0) return { failed: PAGE_FACTS_NOT_HELD };
    if (nothingToExtract(result, documents)) return undefined;
    try { extraction = extractFor(item, result, resultRef, documents); } catch (error) { return industryFailure(error); }
    await retainPageFacts(deps.industry, resultRef, extraction);
  }
  if (!saysSomething(extraction) && !extraction.source.roles.length) return undefined;
  const maxDepth = Math.min(2, Math.max(0, Number(item.payload.expansionMaxDepth ?? 0)));
  const acceptanceRun = typeof item.payload.acceptanceRun === "string" ? item.payload.acceptanceRun : null;
  const terminal = deps.resultStore.terminalUrlHistory ?? resultStoreTerminalUrlHistory(deps.resultStore);
  return await processIndustryExtraction({
    store: deps.store,
    industry: deps.industry,
    extraction,
    context: {
      originatingProduct: item.originating_product,
      market,
      workItemId: item.id,
      rootKey: item.expansion_budget_id ? `budget:${item.expansion_budget_id}` : `subject:${item.subject_key}`,
      source,
      expansion: item.expansion_budget_id && item.depth < maxDepth
        ? { expansionBudgetId: item.expansion_budget_id, parentWorkId: item.id, depth: item.depth + 1, expansionMaxDepth: maxDepth, acceptanceRun }
        : null,
      isTerminalUrl: async (url) => { try { return Boolean(await terminal.get(url)); } catch { return false; } },
    },
  });
}

export { LONGEST_HELD_MS };

async function runSourceDiscovery(item: WorkItem, deps: WorkerDeps, workerId: string, leaseSeconds: number): Promise<{ outcome: WorkOutcome; replayed: boolean; expansion?: ExpansionSummary; events?: RegisterSummary; industry?: IndustrySummary | { failed: string } }> {
  const now = deps.now?.() ?? new Date();
  const request = sourceDiscoveryRequestFor(item, now);
  const executionKey = sourceDiscoveryExecutionKey(request.idempotencyKey, SOURCE_DISCOVERY_EXECUTION_VERSION, null);
  const resultRef = `nexus_executor_results:${executionKey}`;
  const replayed = sourceDiscoveryReplayable(await deps.resultStore.get(executionKey));
  const continuation = continuationOf(item);
  const seenThin = item.checkpoint?.thinPage === true;
  const carried = { ...(continuation ? { continuation } : {}), ...(seenThin ? { thinPage: true } : {}) };
  await deps.store.checkpoint(item.id, workerId, { stage: "SOURCE_DISCOVERY_STARTED", executionKey, replayed, ...carried }, leaseSeconds);

  const execute = deps.executeSourceDiscovery ?? executeSourceDiscoveryRequest;
  let documents: FetchedDocument[] = [];
  // Held until everything found has been registered; each renewal records the stage reached.
  let stage: Record<string, unknown> = { stage: "SOURCE_DISCOVERY_STARTED", executionKey, replayed, ...carried };
  const claim = holdLease(
    () => deps.store.checkpoint(item.id, workerId, stage, leaseSeconds),
    leaseSeconds * 1000, deps.heartbeatMs ?? (leaseSeconds * 1000) / 3, deps.longestReadMs ?? LONGEST_HELD_MS,
  );
  const executorOptions = { ...(deps.executorOptions ?? {}), listPages: readsListPages(item), claimLost: claim.stopReading, confirmClaim: claim.confirm,
    ...(continuation ? { readFirst: continuation.unread, alreadyRead: continuation.read } : {}),
    beforeStore: (stored: SourceResult, pages: FetchedDocument[]) => keepPageFacts(item, deps, stored, resultRef, pages), onDocuments: (fetched: FetchedDocument[]) => { documents = fetched; } };
  let result: ReturnType<typeof validateSourceDiscoveryResult>;
  try {
  result = validateSourceDiscoveryResult(await execute(request, executorOptions, deps.resultStore));
  // A replayed result made no new requests; charging it again would double count.
  const usage = replayed ? ZERO_USAGE : { requests: result.crawl.requestCount, pages: result.crawl.pageCount, bytes: result.crawl.bytesRead ?? 0, costMicroUsd: 0 };
  const summary = {
    crawlStatus: result.crawl.status,
    replayed,
    pages: result.crawl.pageCount,
    requests: result.crawl.requestCount,
    identityFacts: result.identityFacts.length,
    publicContacts: result.publicContacts.length,
    venueFacts: result.venueFacts.length,
    eventCandidates: result.eventCandidates.length,
    warnings: result.crawl.warnings.slice(0, 5),
  };

  const read = result.crawl.status === "COMPLETED" || result.crawl.status === "PARTIAL";
  // A page with almost no content is neither success nor error until it has been looked at again, a day later.
  const thin = read && (result.crawl.disposition as { code?: string } | undefined)?.code === "THIN_PAGE";
  if (thin && !seenThin && item.attempt_count < item.max_attempts) {
    await deps.store.checkpoint(item.id, workerId, { ...stage, thinPage: true }, leaseSeconds);
    return { replayed, outcome: { kind: "RETRY", errorCode: "THIN_PAGE", error: "The page has almost no content; it is looked at once more after a day.", retryNotBefore: new Date(now.getTime() + 24 * 3_600_000).toISOString(), usage } };
  }
  if (read) {
    stage = { stage: "SOURCE_DISCOVERY_RESULT_STORED", executionKey, resultRef, ...carried };
    await deps.store.checkpoint(item.id, workerId, stage, leaseSeconds);
    const expansion = await expandFromDiscoveryResult({ store: deps.store, item, discoveryResult: result, resultRef });
    const events = await registerFirstPartyEvents(item, deps, result, resultRef, expansion, claim);
    const industry = await processIndustry(item, deps, result, resultRef, documents, replayed);
    if (industry && "failed" in industry && industry.failed === PAGE_FACTS_NOT_HELD) {
      return { replayed, expansion, events, industry, outcome: { kind: "HELD", holdReason: "PAGE_FACTS_NOT_HELD", errorCode: PAGE_FACTS_NOT_HELD, resultSummary: { ...summary, expansion, ...(events ? { events } : {}), industry }, usage } };
    }
    const unread = result.crawl.unreadPages ?? [];
    if (unread.length) {
      // Recorded only after what was read is registered. Never reported as finished: out of attempts, it ends as an error.
      const read = [...new Set([...(continuation?.read ?? []), ...((result.crawl.evidenceManifest?.pages ?? []) as Array<{ url: string }>).map((page) => page.url)])];
      stage = { ...stage, continuation: { part: (continuation?.part ?? 1) + 1, unread, read } };
      await deps.store.checkpoint(item.id, workerId, stage, leaseSeconds);
      return { replayed, expansion, events, industry, outcome: { kind: "RETRY", errorCode: "SOURCE_PARTIAL_UNREAD_PAGES", error: `${unread.length} page(s) not read: ${unread.join(" ")}`.slice(0, 1000), usage } };
    }
    const industryFound = Boolean(industry && "mentions" in industry && industry.mentions > 0);
    const evidenceFound = summary.identityFacts + summary.publicContacts + summary.venueFacts + summary.eventCandidates > 0 || industryFound;
    return {
      replayed,
      expansion,
      events,
      industry,
      outcome: { kind: !thin && (evidenceFound || expansion.routed > 0) ? "SUCCEEDED" : "NO_FURTHER_ACTION", resultRef, resultSummary: { ...summary, ...(thin ? { reason: "PAGE_HAS_ALMOST_NO_CONTENT" } : {}), expansion, ...(events ? { events } : {}), ...(industry ? { industry } : {}) }, usage },
    };
  }
  const ownFailure = storageFailureCode(result.crawl);
  if (ownFailure) return { replayed, outcome: { kind: "RETRY", errorCode: `AIRE_${ownFailure}`, error: (result.crawl.warnings.at(-1) ?? "AIRE could not read or keep its own records.").slice(0, 1000), usage } };
  const warning = result.crawl.warnings[0] ?? `Source discovery ${result.crawl.status.toLowerCase()}.`;
  if (result.crawl.retryable) {
    return { replayed, outcome: { kind: "RETRY", errorCode: `SOURCE_${result.crawl.status}_RETRYABLE`, error: warning.slice(0, 1000), usage } };
  }
  return { replayed, outcome: { kind: "FAILED", errorCode: `SOURCE_${result.crawl.status}`, error: warning.slice(0, 1000), resultSummary: summary, usage } };
  } finally { claim.release(); }
}

export async function processWorkItem(item: WorkItem, deps: WorkerDeps, workerId: string, leaseSeconds: number): Promise<WorkerItemReport> {
  let outcome: WorkOutcome;
  let replayed: boolean | undefined;
  let expansion: ExpansionSummary | undefined;
  let events: RegisterSummary | undefined;
  let industry: IndustrySummary | { failed: string } | undefined;
  try {
    if (item.provider_allowances.some((provider) => PAID_PROVIDERS.has(provider))) {
      outcome = { kind: "HELD", holdReason: "PAID_PROVIDER_DISABLED", usage: ZERO_USAGE };
    } else if (!EXECUTABLE_PURPOSES.has(item.purpose)) {
      outcome = { kind: "HELD", holdReason: "EXECUTION_NOT_ACTIVATED", usage: ZERO_USAGE };
    } else if (item.purpose === "EVENT_PROVIDER_DISCOVERY") {
      if (!deps.discovery) outcome = { kind: "HELD", holdReason: "PROVIDER_NOT_ACTIVATED", usage: ZERO_USAGE };
      else ({ outcome, register: events } = await runProviderDiscovery(item, { store: deps.store, discovery: deps.discovery, providers: deps.structuredProviders, workerId, leaseSeconds, heartbeatMs: deps.heartbeatMs, longestReadMs: deps.longestReadMs }));
    } else {
      ({ outcome, replayed, expansion, events, industry } = await runSourceDiscovery(item, deps, workerId, leaseSeconds));
    }
  } catch (error) {
    const code = error instanceof PipelineInputError ? error.code : (error as { code?: unknown })?.code;
    const message = error instanceof Error ? error.message : String(error);
    if (typeof code === "string" && code === "AIRE_PIPELINE_LEASE_LOST") {
      return { workId: item.id, purpose: item.purpose, subjectKey: item.subject_key, outcome: "RETRY", state: null, errorCode: code, leaseLost: true };
    }
    // Contract or validation errors will not improve on retry; everything else may be transient.
    const terminal = error instanceof PipelineInputError || (typeof code === "string" && /^INVALID_/.test(code)) || /^INVALID_/.test(message);
    outcome = terminal
      ? { kind: "FAILED", errorCode: typeof code === "string" ? code.slice(0, 128) : "HANDLER_INVALID_INPUT", error: message.slice(0, 1000), usage: ZERO_USAGE }
      : { kind: "RETRY", errorCode: "HANDLER_EXCEPTION", error: message.slice(0, 1000), usage: ZERO_USAGE };
  }
  try {
    const completed = await deps.store.complete(item.id, workerId, outcome);
    return { workId: item.id, purpose: item.purpose, subjectKey: item.subject_key, outcome: outcome.kind, state: completed.state, errorCode: "errorCode" in outcome ? outcome.errorCode : undefined, replayed, expansion, events, industry };
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    return { workId: item.id, purpose: item.purpose, subjectKey: item.subject_key, outcome: outcome.kind, state: null, errorCode: typeof code === "string" ? code : "AIRE_PIPELINE_COMPLETE_FAILED", leaseLost: code === "AIRE_PIPELINE_LEASE_LOST" };
  }
}

export async function runPipelineWorker(params: WorkerDeps & { workerId: string; batchSize?: number; leaseSeconds?: number; maxBatches?: number; acceptanceRun?: string | null; purpose?: string | null }): Promise<WorkerReport> {
  const batchSize = Math.max(1, Math.min(25, params.batchSize ?? 3));
  const leaseSeconds = Math.max(10, Math.min(600, params.leaseSeconds ?? 180));
  const maxBatches = Math.max(1, Math.min(10, params.maxBatches ?? 1));
  const report: WorkerReport = { workerId: params.workerId, claimed: 0, items: [] };
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const items = await params.store.claim(params.workerId, batchSize, leaseSeconds, params.acceptanceRun, params.purpose);
    if (!items.length) break;
    report.claimed += items.length;
    for (const item of items) report.items.push(await processWorkItem(item, params, params.workerId, leaseSeconds));
  }
  return report;
}
