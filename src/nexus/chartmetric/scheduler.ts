import { createHash } from "node:crypto";
import {
  CHARTMETRIC_BROKER_CONTRACTS,
  validateChartmetricBrokerRequest,
  type ChartmetricBrokerResult,
} from "./contracts.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";
import type { ChartmetricRefreshScheduleItem } from "./store.ts";

export interface PlannedChartmetricRefresh {
  dedupeKey: string;
  isolationScope: string;
  primarySchedule: ChartmetricRefreshScheduleItem;
  coalescedScheduleIds: string[];
}

export interface ChartmetricScheduledRunSummary {
  executedAt: string;
  dueSchedules: number;
  plannedRequests: number;
  coalescedDuplicates: number;
  completed: number;
  cached: number;
  denied: number;
  failed: number;
  creditsCharged: number;
  results: Array<{
    scheduleId: string;
    coalescedScheduleIds: string[];
    status: ChartmetricBrokerResult["status"];
    reasonCode: string | null;
    creditsCharged: number;
  }>;
}

function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16]!, 16) % 4]!;
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

function buildScheduledRequestPayload(item: ChartmetricRefreshScheduleItem, nowIso: string, weekBucket: string) {
  const seed = `aire-chartmetric-schedule:${item.scheduleId}:${weekBucket}`;
  return {
    contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
    requestId: deterministicUuid(`${seed}:req`),
    idempotencyKey: deterministicUuid(`${seed}:idem`),
    correlationId: deterministicUuid(`${seed}:corr`),
    originatingProduct: item.originatingProduct,
    intendedUse: item.intendedUse,
    licenceConfirmed: true,
    tenantScope: {
      isolationMode: item.isolationScope === "SHARED_INTERNAL" ? "SHARED_INTERNAL" : "PRIVATE_TENANT_ONLY",
      tenantId: item.tenantScopeId,
    },
    operation: item.operation,
    params: item.params,
    cachePolicy: {
      maxAgeHours: item.cadenceHours,
      allowCachedReadWhenLiveDisabled: true,
    },
    gates: {
      discoveryTariffApproved: item.operation === "DISCOVERY_ARTIST_FILTER",
      statPathConfirmed: false,
    },
    requestedBy: {
      actorType: "SYSTEM",
      actorId: "aire:chartmetric-scheduler",
    },
    createdAt: nowIso,
  };
}

/**
 * Coalesces due schedules that resolve to the exact same `(isolationScope, cacheKeySha256)`.
 * - Shared internal schedules (e.g. PI + Nexus requesting the same artist cmStats) coalesce into 1 paid call.
 * - Private Artist OS (ACP) schedules have `PRIVATE_TENANT:artist_career_platform:<tenantId>` and NEVER coalesce across tenants or with shared schedules.
 */
export function planDueChartmetricRefreshes(
  dueItems: ChartmetricRefreshScheduleItem[],
  nowIso: string,
  rejectedScheduleIds: string[] = [],
): PlannedChartmetricRefresh[] {
  const weekBucket = nowIso.slice(0, 10);
  const grouped = new Map<string, PlannedChartmetricRefresh>();

  for (const item of dueItems) {
    const payload = buildScheduledRequestPayload(item, nowIso, weekBucket);
    let validated: ReturnType<typeof validateChartmetricBrokerRequest>;
    try {
      validated = validateChartmetricBrokerRequest(payload);
    } catch {
      rejectedScheduleIds.push(item.scheduleId);
      continue;
    }
    // A schedule row may only refresh the isolation scope its own product/tenant resolves to;
    // a mislabelled row must never write a private payload into SHARED_INTERNAL or another tenant.
    if (validated.isolationScope !== item.isolationScope) {
      rejectedScheduleIds.push(item.scheduleId);
      continue;
    }
    const dedupeKey = `${validated.isolationScope}:${validated.cacheKeySha256}`;
    const existing = grouped.get(dedupeKey);
    if (existing) {
      existing.coalescedScheduleIds.push(item.scheduleId);
    } else {
      grouped.set(dedupeKey, {
        dedupeKey,
        isolationScope: validated.isolationScope,
        primarySchedule: item,
        coalescedScheduleIds: [],
      });
    }
  }

  return [...grouped.values()];
}

/**
 * Runs due Chartmetric scheduled refreshes centrally inside AIRE with strict per-run caps.
 * Respects `AIRE_CHARTMETRIC_LIVE_ENABLED` (defaults false -> 0 credits spent).
 */
export async function executeDueChartmetricRefreshes(
  options: ChartmetricBrokerOptions & { maxRequestsPerRun?: number },
): Promise<ChartmetricScheduledRunSummary> {
  const nowMs = options.now?.() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const weekBucket = nowIso.slice(0, 10);
  const maxRequests = Math.max(1, Math.min(options.maxRequestsPerRun ?? 10, 50));

  const due = await options.store.listDueSchedules(nowIso, maxRequests * 3);
  const rejected: string[] = [];
  const planned = planDueChartmetricRefreshes(due, nowIso, rejected);
  const selected = planned.slice(0, maxRequests);

  let completed = 0;
  let cached = 0;
  let denied = rejected.length;
  const retryIso = new Date(nowMs + 24 * 3_600_000).toISOString();
  for (const scheduleId of rejected) {
    await options.store.markScheduleRun(scheduleId, "REJECTED_SCOPE_INVALID", nowIso, retryIso);
  }
  let failed = 0;
  let creditsCharged = 0;
  const results: ChartmetricScheduledRunSummary["results"] = rejected.map((scheduleId) => ({
    scheduleId,
    coalescedScheduleIds: [],
    status: "DENIED" as const,
    reasonCode: "CHARTMETRIC_SCHEDULE_SCOPE_INVALID",
    creditsCharged: 0,
  }));

  for (const plan of selected) {
    const item = plan.primarySchedule;
    const payload = buildScheduledRequestPayload(item, nowIso, weekBucket);
    const result = await executeChartmetricBrokerRequest(payload, options);

    if (result.status === "COMPLETED") completed += 1;
    else if (result.status === "CACHED") cached += 1;
    else if (result.status === "DENIED" || result.status === "UNAVAILABLE") denied += 1;
    else failed += 1;

    creditsCharged += result.usage.creditsCharged;

    const shouldAdvanceSchedule = result.status === "COMPLETED" || result.status === "CACHED";
    const nextDueIso = shouldAdvanceSchedule
      ? new Date(nowMs + item.cadenceHours * 3_600_000).toISOString()
      : new Date(nowMs + 24 * 3_600_000).toISOString();

    for (const scheduleId of [item.scheduleId, ...plan.coalescedScheduleIds]) {
      await options.store.markScheduleRun(scheduleId, result.status, nowIso, nextDueIso);
    }

    results.push({
      scheduleId: item.scheduleId,
      coalescedScheduleIds: plan.coalescedScheduleIds,
      status: result.status,
      reasonCode: result.reasonCode,
      creditsCharged: result.usage.creditsCharged,
    });
  }

  return {
    executedAt: nowIso,
    dueSchedules: due.length,
    plannedRequests: selected.length,
    coalescedDuplicates: selected.reduce((sum, p) => sum + p.coalescedScheduleIds.length, 0),
    completed,
    cached,
    denied,
    failed,
    creditsCharged,
    results,
  };
}
