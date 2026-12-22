// Scheduled UK Ticketmaster acquisition (PI-18). It reuses what already exists and adds no mechanism of its own:
//  - the enabled discovery scopes (the 18 UK scopes in uk-programme.ts, enabled one by one by an operator or custodian);
//  - planScope, which queues one bounded EVENT_PROVIDER_DISCOVERY work item per scope per UTC day (idempotent);
//  - the hosted pipeline worker, claiming ONLY that purpose through the purpose-scoped claim, so it can never claim
//    crawl, website-resolution or source-discovery work and does not switch on the broad crawl queue.
// Every existing gate still applies: the database pause and kill switch, `structured_providers_enabled`,
// AIRE_TICKETMASTER_DISCOVERY_ENABLED and AIRE_TICKETMASTER_API_KEY. This module adds one more: the schedule itself is
// off unless AIRE_TICKETMASTER_SCHEDULE_ENABLED=true, and a daily provider-call cap bounds what a day may plan.
// London is never scheduled: the reservation is checked again here, so Last Train Home's London intake is not duplicated.
import { structuredProvidersFromEnv } from "./runtime.ts";
import { planScope } from "./planner.ts";
import { overlapsReservedLondon } from "./source-policy.ts";
import type { DiscoveryStore } from "./store.ts";
import type { PipelineStore } from "../pipeline/store.ts";

export const SCHEDULE_PURPOSE = "EVENT_PROVIDER_DISCOVERY";
export const DEFAULT_DAILY_CALL_CAP = 60;
const MAX_DAILY_CALL_CAP = 200;
// The claim allows one Ticketmaster item per origin at a time, so a batch is one scope; the time budget bounds the loop.
const BATCH_SIZE = 1;
const MAX_BATCHES = 24;

export type OverviewScope = {
  scopeKey: string;
  market: string;
  locality: string | null;
  latitude: number | null;
  longitude: number | null;
  radiusKm: number | null;
  providers: string[];
  maxProviderPages: number;
  enabled: boolean;
  lastPlannedAt: string | null;
};

export type ScopeSelection = {
  /** Scopes already planned today: their work exists, so they are drained but not planned again. */
  alreadyPlanned: string[];
  /** Scopes to plan in this run, oldest plan first, within what is left of the daily call cap. */
  plan: string[];
  /** Eligible scopes that did not fit under the cap today. They wait for tomorrow and are never silently dropped. */
  deferred: string[];
  /** Enabled scopes refused because they overlap the London reservation. */
  londonRefused: string[];
  callCap: number;
  callsPlanned: number;
};

export function dailyCallCap(env: Record<string, string | undefined>): number {
  const raw = Number(env.AIRE_TICKETMASTER_DAILY_CALL_CAP);
  if (!Number.isInteger(raw) || raw < 1) return DEFAULT_DAILY_CALL_CAP;
  return Math.min(raw, MAX_DAILY_CALL_CAP);
}

function scheduled(scope: OverviewScope): boolean {
  return scope.enabled && scope.market === "GB" && scope.providers.includes("TICKETMASTER");
}

/** Pure: decides what a run may plan. Nothing is requested here. */
export function selectScopes(scopes: OverviewScope[], now: Date, callCap: number): ScopeSelection {
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const eligible: OverviewScope[] = [];
  const londonRefused: string[] = [];
  for (const scope of scopes.filter(scheduled)) {
    if (overlapsReservedLondon({ market: scope.market, locality: scope.locality, latitude: scope.latitude, longitude: scope.longitude, radiusKm: scope.radiusKm, providers: ["TICKETMASTER"] } as Parameters<typeof overlapsReservedLondon>[0])) {
      londonRefused.push(scope.scopeKey);
    } else {
      eligible.push(scope);
    }
  }
  const plannedToday = (scope: OverviewScope) => scope.lastPlannedAt !== null && Date.parse(scope.lastPlannedAt) >= dayStart;
  const alreadyPlanned = eligible.filter(plannedToday);
  let calls = alreadyPlanned.reduce((sum, scope) => sum + scope.maxProviderPages, 0);
  const waiting = eligible.filter((scope) => !plannedToday(scope))
    .sort((a, b) => (a.lastPlannedAt ? Date.parse(a.lastPlannedAt) : 0) - (b.lastPlannedAt ? Date.parse(b.lastPlannedAt) : 0) || a.scopeKey.localeCompare(b.scopeKey));
  const plan: string[] = [];
  const deferred: string[] = [];
  for (const scope of waiting) {
    if (calls + scope.maxProviderPages <= callCap) {
      plan.push(scope.scopeKey);
      calls += scope.maxProviderPages;
    } else {
      deferred.push(scope.scopeKey);
    }
  }
  return { alreadyPlanned: alreadyPlanned.map((scope) => scope.scopeKey), plan, deferred, londonRefused, callCap, callsPlanned: calls };
}

export type ScheduleDeps = {
  env: Record<string, string | undefined>;
  discovery: DiscoveryStore;
  store: PipelineStore;
  /** Claims and runs one small batch of EVENT_PROVIDER_DISCOVERY work only. */
  runBatch: (batchSize: number) => Promise<{ claimed: number; items: Array<{ workId: string; state: string | null; errorCode?: string | null }> }>;
  now?: () => Date;
  budgetMs?: number;
};

export type ScheduleReport = {
  code: "SCHEDULE_DISABLED" | "PROVIDER_NOT_CONFIGURED" | "PIPELINE_PAUSED" | "STRUCTURED_PROVIDERS_NOT_ENABLED" | "NO_ELIGIBLE_SCOPES" | "TICKETMASTER_SCHEDULE_RAN";
  selection?: ScopeSelection;
  planned?: Array<{ scopeKey: string; outcome?: string; state?: string; holdReason?: string | null; error?: string }>;
  claimed?: number;
  items?: Array<{ workId: string; state: string | null; errorCode: string | null }>;
  batches?: number;
};

export async function runTicketmasterSchedule(deps: ScheduleDeps): Promise<ScheduleReport> {
  const now = deps.now ?? (() => new Date());
  if (deps.env.AIRE_TICKETMASTER_SCHEDULE_ENABLED?.trim().toLowerCase() !== "true") return { code: "SCHEDULE_DISABLED" };
  if (!structuredProvidersFromEnv(deps.env)?.TICKETMASTER) return { code: "PROVIDER_NOT_CONFIGURED" };

  const overview = await deps.discovery.overview() as { control?: { paused?: boolean; killSwitch?: boolean; structuredProvidersEnabled?: boolean }; scopes?: OverviewScope[] };
  if (overview.control?.paused || overview.control?.killSwitch) return { code: "PIPELINE_PAUSED" };
  if (overview.control?.structuredProvidersEnabled !== true) return { code: "STRUCTURED_PROVIDERS_NOT_ENABLED" };

  const selection = selectScopes(overview.scopes ?? [], now(), dailyCallCap(deps.env));
  if (!selection.plan.length && !selection.alreadyPlanned.length) return { code: "NO_ELIGIBLE_SCOPES", selection };

  const day = now().toISOString().slice(0, 10);
  const planned: NonNullable<ScheduleReport["planned"]> = [];
  for (const scopeKey of selection.plan) {
    try {
      const result = await planScope({ store: deps.store, discovery: deps.discovery, scopeKey, reason: `Scheduled UK Ticketmaster acquisition ${day}`, now: now() });
      const work = result.providerWork[0];
      planned.push({ scopeKey, outcome: work?.outcome, state: work?.state, holdReason: work?.holdReason ?? null });
    } catch (error) {
      planned.push({ scopeKey, error: error instanceof Error ? error.message.slice(0, 120) : "PLAN_FAILED" });
    }
  }

  // Drain the provider queue in small batches inside the time budget; anything left is claimed by the next run.
  const started = Date.now();
  const budgetMs = deps.budgetMs ?? 200_000;
  const items: NonNullable<ScheduleReport["items"]> = [];
  let claimed = 0;
  let batches = 0;
  while (batches < MAX_BATCHES && Date.now() - started < budgetMs) {
    const batch = await deps.runBatch(BATCH_SIZE);
    batches += 1;
    claimed += batch.claimed;
    for (const item of batch.items) items.push({ workId: item.workId, state: item.state, errorCode: item.errorCode ?? null });
    if (batch.claimed === 0) break;
  }
  return { code: "TICKETMASTER_SCHEDULE_RAN", selection, planned, claimed, items, batches };
}
