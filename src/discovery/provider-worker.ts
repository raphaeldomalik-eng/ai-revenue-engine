// Structured-provider event discovery for one geographic scope. Runs inside the Slice 3 durable
// worker: the database has already charged the scope's provider budget and confirmed structured
// providers are activated; the worker refuses again here when no fetcher was configured, so
// activation always needs the database flag AND a deployment-level fetcher AND a credential.
import type { StructuredEventProvider, WorkItem, WorkOutcome } from "../pipeline/contracts.ts";
import type { PipelineStore } from "../pipeline/store.ts";
import { validateScope } from "./contracts.ts";
import { registerEvents, type RegisterSummary } from "./register.ts";
import type { DiscoveryStore } from "./store.ts";
import { ProviderError, type ProviderFetchResult } from "./ticketmaster.ts";
import { holdLease, LONGEST_HELD_MS } from "../pipeline/hold.ts";

export type ProviderFetcher = (scope: ReturnType<typeof validateScope>, maxRequests: number) => Promise<ProviderFetchResult>;
export type StructuredProviders = Partial<Record<StructuredEventProvider, ProviderFetcher>>;

const ZERO_USAGE = { requests: 0, pages: 0, bytes: 0, costMicroUsd: 0 };

export async function runProviderDiscovery(item: WorkItem, deps: {
  store: PipelineStore;
  discovery: DiscoveryStore;
  providers: StructuredProviders | undefined;
  workerId: string;
  leaseSeconds: number;
  heartbeatMs?: number;
  longestReadMs?: number;
}): Promise<{ outcome: WorkOutcome; register?: RegisterSummary }> {
  const provider = item.provider_allowances.find((allowance) => allowance === "TICKETMASTER");
  const fetcher = provider ? deps.providers?.[provider] : undefined;
  if (!provider || !fetcher) {
    return { outcome: { kind: "HELD", holdReason: "PROVIDER_NOT_ACTIVATED", error: "No structured provider is configured for this deployment.", usage: ZERO_USAGE } };
  }
  const scope = validateScope(item.payload.scope);
  await deps.store.checkpoint(item.id, deps.workerId, { stage: "PROVIDER_DISCOVERY_STARTED", provider, scopeKey: scope.scopeKey }, deps.leaseSeconds);

  let fetched: ProviderFetchResult;
  try {
    fetched = await fetcher(scope, item.request_budget);
  } catch (error) {
    if (error instanceof ProviderError) {
      return error.retryable
        ? { outcome: { kind: "RETRY", errorCode: error.code, error: error.message.slice(0, 1000), usage: { ...ZERO_USAGE, requests: 1 } } }
        : { outcome: { kind: "FAILED", errorCode: error.code, error: error.message.slice(0, 1000), usage: { ...ZERO_USAGE, requests: 1 } } };
    }
    throw error;
  }
  const resultRef = `provider:${provider.toLowerCase()}:scope:${scope.scopeKey}:${item.id}`;
  const stage = { stage: "PROVIDER_RESULT_FETCHED", provider, events: fetched.events.length, requests: fetched.usage.requests };
  await deps.store.checkpoint(item.id, deps.workerId, stage, deps.leaseSeconds);
  // Registering is many writes: without renewal another run could claim the item and ask the provider again.
  const claim = holdLease(() => deps.store.checkpoint(item.id, deps.workerId, stage, deps.leaseSeconds),
    deps.leaseSeconds * 1000, deps.heartbeatMs ?? (deps.leaseSeconds * 1000) / 3, deps.longestReadMs ?? LONGEST_HELD_MS);

  const maxDepth = Math.min(2, Math.max(0, Number(item.payload.expansionMaxDepth ?? scope.expansion.maxDepth ?? 1)));
  let register: RegisterSummary;
  try {
  register = await registerEvents({
    store: deps.store,
    discovery: deps.discovery,
    events: fetched.events,
    context: {
      originatingProduct: item.originating_product,
      scopeKey: scope.scopeKey,
      market: scope.market,
      workItemId: item.id,
      resultRef,
      sourceSubject: null,
    },
    // Follow-up crawls of official venue and artist sites are charged to this scope's budget.
    expansion: item.expansion_budget_id && item.depth < maxDepth
      ? { expansionBudgetId: item.expansion_budget_id, parentWorkId: item.id, depth: item.depth + 1, expansionMaxDepth: maxDepth }
      : null,
    claimLost: claim.claimLost,
    confirmClaim: claim.confirm,
    resume: item.attempt_count > 1,
  });
  } finally { claim.release(); }
  const resultSummary = {
    provider,
    scopeKey: scope.scopeKey,
    events: fetched.events.length,
    truncated: fetched.truncated,
    skipped: fetched.skipped,
    warnings: fetched.warnings.slice(0, 5),
    ...(fetched.allowance ? { allowance: fetched.allowance } : {}),
    register,
  };
  return {
    register,
    outcome: { kind: fetched.events.length ? "SUCCEEDED" : "NO_FURTHER_ACTION", resultRef, resultSummary, usage: fetched.usage },
  };
}
