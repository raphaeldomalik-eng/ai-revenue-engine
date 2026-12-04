// Geographic discovery planning. A scope (market + locality or lat/long radius + products) becomes
// bounded pipeline work: one structured-provider work item per provider, each the root of its own
// expansion budget, plus first-party seed sites routed through the normal Slice 3 intake. Planning
// is idempotent per scope, provider and day; the database still holds provider work until
// structured providers are activated.
import type { ExpansionPolicy, WorkSubmission } from "../pipeline/contracts.ts";
import { intakeObservation, type IntakeResult } from "../pipeline/intake.ts";
import type { PipelineStore, SubmitResult } from "../pipeline/store.ts";
import { scopeFromRow, sha, type DiscoveryScope } from "./contracts.ts";
import type { DiscoveryStore } from "./store.ts";
import { TICKETMASTER_ORIGIN } from "./ticketmaster.ts";

export type PlanResult = {
  scope: DiscoveryScope;
  structuredProvidersEnabled: boolean;
  providerWork: Array<{ provider: string; outcome: SubmitResult["outcome"]; state: string; holdReason: string | null; workId: string }>;
  seeds: Array<{ label: string; url: string; nextAction: string; outcome: IntakeResult["observationOutcome"]; workState: string | null }>;
};

export function providerSubmission(scope: DiscoveryScope, provider: DiscoveryScope["providers"][number], now: Date): WorkSubmission {
  const day = now.toISOString().slice(0, 10);
  const expansion: ExpansionPolicy = {
    marketScope: scope.market,
    allowedEntityTypes: ["VENUE", "CREATIVE_ENTITY", "ORGANISATION", "PLACE"],
    maxDepth: scope.expansion.maxDepth ?? 1,
    maxSpawned: scope.expansion.maxSpawned ?? 25,
    maxRequests: scope.expansion.maxRequests ?? 300,
    maxPages: scope.expansion.maxPages ?? 120,
    maxBytes: 60_000_000,
    costCeilingMicroUsd: 0,
    // Follow-up work may crawl official sites (PUBLIC_WEB) but never a paid provider.
    providerAllowances: [provider, "PUBLIC_WEB"],
  };
  return {
    idempotencyKey: `discovery:${scope.scopeKey}:${provider.toLowerCase()}:${day}`,
    purpose: "EVENT_PROVIDER_DISCOVERY",
    originatingProduct: "ai_revenue_engine",
    subjectEntityType: "PLACE",
    subjectKey: `scope:${scope.scopeKey}:${provider.toLowerCase()}`,
    subjectLabel: scope.label,
    canonicalEntityId: null,
    observationId: null,
    triggerRef: `discovery-scope:${scope.scopeKey}`,
    requestedOutputs: ["EVENTS", "VENUES", "PERFORMERS"],
    providerAllowances: [provider],
    depth: 0,
    parentWorkId: null,
    expansionBudgetId: null,
    expansion,
    requestBudget: scope.maxProviderPages,
    costCeilingMicroUsd: 0,
    freshnessHours: 24,
    originKey: provider === "TICKETMASTER" ? TICKETMASTER_ORIGIN : null,
    priority: 50,
    maxAttempts: 3,
    payload: { scopeKey: scope.scopeKey, scope, expansionMaxDepth: expansion.maxDepth, marketScope: scope.market, products: scope.products },
  };
}

export async function planScope(params: { store: PipelineStore; discovery: DiscoveryStore; scopeKey: string; reason: string; now?: Date }): Promise<PlanResult> {
  const now = params.now ?? new Date();
  const claimed = await params.discovery.claimScope(params.scopeKey, params.reason);
  const scope = scopeFromRow(claimed);
  const result: PlanResult = { scope, structuredProvidersEnabled: claimed.structuredProvidersEnabled === true, providerWork: [], seeds: [] };

  for (const provider of scope.providers) {
    const submitted = await params.store.submitWork(providerSubmission(scope, provider, now));
    result.providerWork.push({ provider, outcome: submitted.outcome, state: submitted.state, holdReason: submitted.holdReason ?? null, workId: submitted.workId });
  }

  // First-party seeds: verified official sites named on the scope. Each is an ordinary observation,
  // so identity reuse, freshness and its own bounded expansion budget apply exactly as in Slice 3.
  for (const seed of scope.seeds) {
    const intake = await intakeObservation({
      idempotencyKey: `seed:${scope.scopeKey}:${sha(seed.url)}`,
      originatingProduct: "ai_revenue_engine",
      observationKind: "SOURCE_URL",
      subjectEntityType: seed.entityType,
      subjectLabel: seed.label,
      sourceUrl: seed.url,
      sourceClass: "OFFICIAL_FIRST_PARTY_PAGE",
      evidenceRefs: [`discovery-scope:${scope.scopeKey}#seed:${sha(seed.url)}`],
      businessType: seed.businessType ?? null,
      roles: seed.roles ?? [],
      locality: scope.locality,
      marketScope: scope.market,
    }, params.store);
    result.seeds.push({ label: seed.label, url: seed.url, nextAction: intake.nextAction, outcome: intake.observationOutcome, workState: intake.work?.state ?? null });
  }
  return result;
}
