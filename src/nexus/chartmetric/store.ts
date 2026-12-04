import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  CHARTMETRIC_CREDIT_COST_MICRO_USD,
  type ChartmetricConsumerProduct,
  type ChartmetricIntendedUse,
  type ChartmetricOperation,
  type ChartmetricRightsMetadata,
} from "./contracts.ts";

export interface ChartmetricCacheEntry {
  cacheKeySha256: string;
  isolationScope: string;
  operation: ChartmetricOperation;
  payload: unknown;
  rights: ChartmetricRightsMetadata;
  observedAt: string;
  expiresAt: string;
  originatingProduct: ChartmetricConsumerProduct;
  tenantScopeId: string | null;
  creditsCharged: number;
}

export interface ChartmetricAllowanceRecord {
  allowanceId: string;
  enabled: boolean;
  maxCredits: number;
  creditsConsumed: number;
  creditsReserved: number;
  costPerCreditMicroUsd: number;
  validFrom: string;
  validUntil: string;
  updatedBy: string;
}

export interface ChartmetricReserveInput {
  idempotencyKey: string;
  cacheKeySha256: string;
  isolationScope: string;
  originatingProduct: ChartmetricConsumerProduct;
  tenantScopeId: string | null;
  intendedUse: ChartmetricIntendedUse;
  operation: ChartmetricOperation | "PILOT_AUTH_TOKEN_EXCHANGE";
  creditsRequested: number;
  maxAgeHours: number;
  allowReserveLive: boolean;
  nowIso: string;
}

export type ChartmetricReserveOutcome =
  | {
      state: "CACHED";
      entry: ChartmetricCacheEntry;
    }
  | {
      state: "REPLAYED";
      reservationId: string;
      status: "CONSUMED" | "FAILED" | "DENIED";
      entry: ChartmetricCacheEntry | null;
      errorCode: string | null;
      creditsCharged: number;
    }
  | {
      state: "RESERVED";
      reservationId: string;
      allowanceId: string;
      creditsReserved: number;
      costPerCreditMicroUsd: number;
    }
  | {
      state: "DENIED";
      reason:
        | "LIVE_EXECUTION_DISABLED"
        | "ALLOWANCE_INACTIVE"
        | "ALLOWANCE_EXPIRED"
        | "CREDITS_EXHAUSTED"
        | "IN_FLIGHT_DUPLICATE"
        | "IDEMPOTENCY_KEY_REUSED";
    };

/** The original request scope an idempotency key is permanently bound to. */
export interface ChartmetricReplayBinding {
  cacheKeySha256: string;
  isolationScope: string;
  originatingProduct?: string | null;
  tenantScopeId?: string | null;
  intendedUse?: string | null;
  operation?: string | null;
}

/**
 * An idempotency key may only replay the exact request scope that first claimed it.
 * Rows written before scope fields were recorded still bind on isolation scope + cache key,
 * which already encode tenant, operation, path and parameters.
 */
export function chartmetricReplayBindingMatches(
  prior: ChartmetricReplayBinding,
  input: Pick<ChartmetricReserveInput, "cacheKeySha256" | "isolationScope" | "originatingProduct" | "tenantScopeId" | "intendedUse" | "operation">,
): boolean {
  if (prior.cacheKeySha256 !== input.cacheKeySha256 || prior.isolationScope !== input.isolationScope) return false;
  if (prior.originatingProduct !== undefined && prior.originatingProduct !== input.originatingProduct) return false;
  if (prior.tenantScopeId !== undefined && (prior.tenantScopeId ?? null) !== (input.tenantScopeId ?? null)) return false;
  if (prior.intendedUse !== undefined && prior.intendedUse !== input.intendedUse) return false;
  if (prior.operation !== undefined && prior.operation !== input.operation) return false;
  return true;
}

export interface ChartmetricSettleInput {
  reservationId: string;
  outcome: "CONSUMED" | "FAILED" | "RELEASED";
  creditsCharged: number;
  costMicroUsd: number;
  cacheEntry?: ChartmetricCacheEntry;
  rateLimitRemaining?: number | null;
  errorCode?: string | null;
  nowIso: string;
}

export interface ChartmetricRefreshScheduleItem {
  scheduleId: string;
  originatingProduct: ChartmetricConsumerProduct;
  tenantScopeId: string | null;
  isolationScope: string;
  intendedUse: ChartmetricIntendedUse;
  operation: ChartmetricOperation;
  params: Record<string, unknown>;
  cadenceHours: number;
  enabled: boolean;
  lastRefreshedAt: string | null;
  nextDueAt: string;
  lastStatus: string | null;
}

export interface ChartmetricStoreStatusSummary {
  allowance: {
    allowanceId: string | null;
    enabled: boolean;
    maxCredits: number;
    creditsConsumed: number;
    creditsReserved: number;
    creditsRemaining: number;
    costPerCreditMicroUsd: number;
    validFrom: string | null;
    validUntil: string | null;
  };
  cache: {
    activeSharedEntries: number;
    activePrivateTenantEntries: number;
    totalCacheHits: number;
  };
  schedules: {
    totalSchedules: number;
    enabledSchedules: number;
    dueNow: number;
  };
}

export interface ChartmetricBrokerStore {
  reserve(input: ChartmetricReserveInput): Promise<ChartmetricReserveOutcome>;
  settle(input: ChartmetricSettleInput): Promise<void>;
  readStatus(nowIso: string): Promise<ChartmetricStoreStatusSummary>;
  listDueSchedules(nowIso: string, limit?: number): Promise<ChartmetricRefreshScheduleItem[]>;
  markScheduleRun(scheduleId: string, status: string, nowIso: string, nextDueAt: string): Promise<void>;
}

/**
 * Production durable store backed by AIRE Supabase RPCs (`SECURITY DEFINER`, `service_role` only).
 */
export class SupabaseChartmetricBrokerStore implements ChartmetricBrokerStore {
  private readonly client: SupabaseClient;

  constructor(client: SupabaseClient) {
    this.client = client;
  }

  async reserve(input: ChartmetricReserveInput): Promise<ChartmetricReserveOutcome> {
    const { data, error } = await this.client.rpc("reserve_aire_chartmetric_request", {
      p_request: {
        idempotencyKey: input.idempotencyKey,
        cacheKeySha256: input.cacheKeySha256,
        isolationScope: input.isolationScope,
        originatingProduct: input.originatingProduct,
        tenantScopeId: input.tenantScopeId,
        intendedUse: input.intendedUse,
        operation: input.operation,
        creditsRequested: input.creditsRequested,
        maxAgeHours: input.maxAgeHours,
        allowReserveLive: input.allowReserveLive,
      },
    });
    if (error) {
      throw new Error(`CHARTMETRIC_RESERVATION_RPC_FAILED:${error.message}`);
    }
    const row = (data ?? {}) as Record<string, unknown>;
    if (row.state === "CACHED") {
      return {
        state: "CACHED",
        entry: row.entry as ChartmetricCacheEntry,
      };
    }
    if (row.state === "REPLAYED") {
      return {
        state: "REPLAYED",
        reservationId: String(row.reservationId),
        status: row.status as "CONSUMED" | "FAILED" | "DENIED",
        entry: (row.entry as ChartmetricCacheEntry | null) ?? null,
        errorCode: typeof row.errorCode === "string" ? row.errorCode : null,
        creditsCharged: Number(row.creditsCharged ?? 0),
      };
    }
    if (row.state === "RESERVED") {
      return {
        state: "RESERVED",
        reservationId: String(row.reservationId),
        allowanceId: String(row.allowanceId),
        creditsReserved: Number(row.creditsReserved ?? input.creditsRequested),
        costPerCreditMicroUsd: Number(row.costPerCreditMicroUsd ?? CHARTMETRIC_CREDIT_COST_MICRO_USD),
      };
    }
    return {
      state: "DENIED",
      reason: (row.reason as ChartmetricReserveOutcome & { state: "DENIED" } extends { reason: infer R } ? R : never) ?? "ALLOWANCE_INACTIVE",
    };
  }

  async settle(input: ChartmetricSettleInput): Promise<void> {
    const { error } = await this.client.rpc("settle_aire_chartmetric_request", {
      p_settlement: {
        reservationId: input.reservationId,
        outcome: input.outcome,
        creditsCharged: input.creditsCharged,
        costMicroUsd: input.costMicroUsd,
        cacheEntry: input.cacheEntry ?? null,
        rateLimitRemaining: input.rateLimitRemaining ?? null,
        errorCode: input.errorCode ?? null,
      },
    });
    if (error) {
      throw new Error(`CHARTMETRIC_SETTLEMENT_RPC_FAILED:${error.message}`);
    }
  }

  async readStatus(): Promise<ChartmetricStoreStatusSummary> {
    const { data, error } = await this.client.rpc("read_aire_chartmetric_budget_status");
    if (error || !data) {
      throw new Error("CHARTMETRIC_STATUS_RPC_FAILED");
    }
    return data as ChartmetricStoreStatusSummary;
  }

  async listDueSchedules(nowIso: string, limit = 25): Promise<ChartmetricRefreshScheduleItem[]> {
    const { data, error } = await this.client
      .from("aire_chartmetric_refresh_schedule")
      .select("schedule_id,originating_product,tenant_scope_id,isolation_scope,intended_use,operation,target_params,cadence_hours,enabled,last_refreshed_at,next_due_at,last_status")
      .eq("enabled", true)
      .lte("next_due_at", nowIso)
      .order("next_due_at", { ascending: true })
      .limit(limit);
    if (error) throw new Error(`CHARTMETRIC_SCHEDULES_READ_FAILED:${error.message}`);
    return (data ?? []).map((row) => ({
      scheduleId: String(row.schedule_id),
      originatingProduct: row.originating_product as ChartmetricConsumerProduct,
      tenantScopeId: row.tenant_scope_id ? String(row.tenant_scope_id) : null,
      isolationScope: String(row.isolation_scope),
      intendedUse: row.intended_use as ChartmetricIntendedUse,
      operation: row.operation as ChartmetricOperation,
      params: (row.target_params ?? {}) as Record<string, unknown>,
      cadenceHours: Number(row.cadence_hours),
      enabled: Boolean(row.enabled),
      lastRefreshedAt: row.last_refreshed_at ? String(row.last_refreshed_at) : null,
      nextDueAt: String(row.next_due_at),
      lastStatus: row.last_status ? String(row.last_status) : null,
    }));
  }

  async markScheduleRun(scheduleId: string, status: string, nowIso: string, nextDueAt: string): Promise<void> {
    const { error } = await this.client
      .from("aire_chartmetric_refresh_schedule")
      .update({ last_refreshed_at: nowIso, next_due_at: nextDueAt, last_status: status, updated_at: nowIso })
      .eq("schedule_id", scheduleId);
    if (error) throw new Error(`CHARTMETRIC_SCHEDULE_UPDATE_FAILED:${error.message}`);
  }
}

/**
 * Concurrency-safe in-memory store for deterministic unit tests (zero live DB or paid calls).
 */
export class InMemoryChartmetricBrokerStore implements ChartmetricBrokerStore {
  private allowance: ChartmetricAllowanceRecord | null;
  private readonly cache = new Map<string, ChartmetricCacheEntry>();
  private readonly ledger = new Map<
    string,
    {
      reservationId: string;
      idempotencyKey: string;
      cacheKeySha256: string;
      isolationScope: string;
      originatingProduct: string;
      tenantScopeId: string | null;
      intendedUse: string;
      operation: string;
      state: "RESERVED" | "CONSUMED" | "FAILED" | "RELEASED" | "DENIED";
      creditsReserved: number;
      creditsCharged: number;
      errorCode: string | null;
    }
  >();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly schedules = new Map<string, ChartmetricRefreshScheduleItem>();
  private totalCacheHits = 0;
  private lock: Promise<void> = Promise.resolve();

  constructor(initialAllowance: Partial<ChartmetricAllowanceRecord> | null = null) {
    if (initialAllowance) {
      this.allowance = {
        allowanceId: initialAllowance.allowanceId ?? "chartmetric-default-allowance",
        enabled: initialAllowance.enabled ?? false,
        maxCredits: initialAllowance.maxCredits ?? 0,
        creditsConsumed: initialAllowance.creditsConsumed ?? 0,
        creditsReserved: initialAllowance.creditsReserved ?? 0,
        costPerCreditMicroUsd: initialAllowance.costPerCreditMicroUsd ?? CHARTMETRIC_CREDIT_COST_MICRO_USD,
        validFrom: initialAllowance.validFrom ?? "2026-01-01T00:00:00.000Z",
        validUntil: initialAllowance.validUntil ?? "2027-01-01T00:00:00.000Z",
        updatedBy: initialAllowance.updatedBy ?? "system",
      };
    } else {
      this.allowance = null;
    }
  }

  private async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    let release = () => {};
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = this.lock;
    this.lock = current.then(() => next);
    await current;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  seedCacheEntry(entry: ChartmetricCacheEntry): void {
    this.cache.set(`${entry.isolationScope}:${entry.cacheKeySha256}`, entry);
  }

  seedSchedule(item: ChartmetricRefreshScheduleItem): void {
    this.schedules.set(item.scheduleId, { ...item });
  }

  setAllowance(allowance: ChartmetricAllowanceRecord | null): void {
    this.allowance = allowance ? { ...allowance } : null;
  }

  getLedgerSnapshot() {
    return [...this.ledger.values()];
  }

  async reserve(input: ChartmetricReserveInput): Promise<ChartmetricReserveOutcome> {
    return this.withLock(() => {
      const nowMs = Date.parse(input.nowIso);

      // 1. Check idempotency replay first
      const priorReservationId = this.idempotencyIndex.get(input.idempotencyKey);
      if (priorReservationId) {
        const prior = this.ledger.get(priorReservationId);
        if (prior) {
          if (!chartmetricReplayBindingMatches(prior, input)) {
            return { state: "DENIED", reason: "IDEMPOTENCY_KEY_REUSED" };
          }
          if (prior.state === "RESERVED") {
            return { state: "DENIED", reason: "IN_FLIGHT_DUPLICATE" };
          }
          const cached = this.cache.get(`${prior.isolationScope}:${prior.cacheKeySha256}`) ?? null;
          return {
            state: "REPLAYED",
            reservationId: prior.reservationId,
            status: prior.state === "CONSUMED" ? "CONSUMED" : prior.state === "FAILED" ? "FAILED" : "DENIED",
            entry: cached,
            errorCode: prior.errorCode,
            creditsCharged: prior.creditsCharged,
          };
        }
      }

      // 2. Check non-expired cache strictly scoped by isolationScope (prevents private ACP leakage)
      const cacheEntry = this.cache.get(`${input.isolationScope}:${input.cacheKeySha256}`);
      if (cacheEntry) {
        const observedMs = Date.parse(cacheEntry.observedAt);
        const expiresMs = Date.parse(cacheEntry.expiresAt);
        const ageMs = nowMs - observedMs;
        if (expiresMs > nowMs && ageMs <= input.maxAgeHours * 3_600_000) {
          this.totalCacheHits += 1;
          return { state: "CACHED", entry: cacheEntry };
        }
      }

      // 3. If live execution is closed, fail closed with 0 credits reserved
      if (!input.allowReserveLive) {
        return { state: "DENIED", reason: "LIVE_EXECUTION_DISABLED" };
      }

      // 4. Verify active durable credit allowance
      if (!this.allowance || !this.allowance.enabled) {
        return { state: "DENIED", reason: "ALLOWANCE_INACTIVE" };
      }
      if (nowMs < Date.parse(this.allowance.validFrom) || nowMs >= Date.parse(this.allowance.validUntil)) {
        return { state: "DENIED", reason: "ALLOWANCE_EXPIRED" };
      }
      const remaining = this.allowance.maxCredits - (this.allowance.creditsConsumed + this.allowance.creditsReserved);
      if (remaining < input.creditsRequested) {
        return { state: "DENIED", reason: "CREDITS_EXHAUSTED" };
      }

      // 5. Prevent concurrent duplicate live calls for the exact same (isolationScope, cacheKeySha256)
      for (const row of this.ledger.values()) {
        if (
          row.state === "RESERVED" &&
          row.isolationScope === input.isolationScope &&
          row.cacheKeySha256 === input.cacheKeySha256
        ) {
          return { state: "DENIED", reason: "IN_FLIGHT_DUPLICATE" };
        }
      }

      const reservationId = randomUUID();
      this.allowance.creditsReserved += input.creditsRequested;
      this.ledger.set(reservationId, {
        reservationId,
        idempotencyKey: input.idempotencyKey,
        cacheKeySha256: input.cacheKeySha256,
        isolationScope: input.isolationScope,
        originatingProduct: input.originatingProduct,
        tenantScopeId: input.tenantScopeId,
        intendedUse: input.intendedUse,
        operation: input.operation,
        state: "RESERVED",
        creditsReserved: input.creditsRequested,
        creditsCharged: 0,
        errorCode: null,
      });
      this.idempotencyIndex.set(input.idempotencyKey, reservationId);

      return {
        state: "RESERVED",
        reservationId,
        allowanceId: this.allowance.allowanceId,
        creditsReserved: input.creditsRequested,
        costPerCreditMicroUsd: this.allowance.costPerCreditMicroUsd,
      };
    });
  }

  async settle(input: ChartmetricSettleInput): Promise<void> {
    return this.withLock(() => {
      const row = this.ledger.get(input.reservationId);
      if (!row || row.state !== "RESERVED") {
        throw new Error(`CHARTMETRIC_RESERVATION_NOT_ACTIVE:${input.reservationId}`);
      }
      if (this.allowance) {
        this.allowance.creditsReserved = Math.max(0, this.allowance.creditsReserved - row.creditsReserved);
        this.allowance.creditsConsumed += input.creditsCharged;
      }
      row.state = input.outcome;
      row.creditsCharged = input.creditsCharged;
      row.errorCode = input.errorCode ?? null;
      if (input.outcome === "CONSUMED" && input.cacheEntry) {
        this.cache.set(`${input.cacheEntry.isolationScope}:${input.cacheEntry.cacheKeySha256}`, input.cacheEntry);
      }
    });
  }

  async readStatus(nowIso: string): Promise<ChartmetricStoreStatusSummary> {
    return this.withLock(() => {
      const nowMs = Date.parse(nowIso);
      let activeSharedEntries = 0;
      let activePrivateTenantEntries = 0;
      for (const entry of this.cache.values()) {
        if (Date.parse(entry.expiresAt) > nowMs) {
          if (entry.isolationScope === "SHARED_INTERNAL") activeSharedEntries += 1;
          else activePrivateTenantEntries += 1;
        }
      }
      const allSchedules = [...this.schedules.values()];
      const enabledSchedules = allSchedules.filter((s) => s.enabled);
      const dueNow = enabledSchedules.filter((s) => Date.parse(s.nextDueAt) <= nowMs).length;

      return {
        allowance: this.allowance
          ? {
              allowanceId: this.allowance.allowanceId,
              enabled: this.allowance.enabled,
              maxCredits: this.allowance.maxCredits,
              creditsConsumed: this.allowance.creditsConsumed,
              creditsReserved: this.allowance.creditsReserved,
              creditsRemaining: Math.max(
                0,
                this.allowance.maxCredits - (this.allowance.creditsConsumed + this.allowance.creditsReserved),
              ),
              costPerCreditMicroUsd: this.allowance.costPerCreditMicroUsd,
              validFrom: this.allowance.validFrom,
              validUntil: this.allowance.validUntil,
            }
          : {
              allowanceId: null,
              enabled: false,
              maxCredits: 0,
              creditsConsumed: 0,
              creditsReserved: 0,
              creditsRemaining: 0,
              costPerCreditMicroUsd: CHARTMETRIC_CREDIT_COST_MICRO_USD,
              validFrom: null,
              validUntil: null,
            },
        cache: {
          activeSharedEntries,
          activePrivateTenantEntries,
          totalCacheHits: this.totalCacheHits,
        },
        schedules: {
          totalSchedules: allSchedules.length,
          enabledSchedules: enabledSchedules.length,
          dueNow,
        },
      };
    });
  }

  async listDueSchedules(nowIso: string, limit = 25): Promise<ChartmetricRefreshScheduleItem[]> {
    return this.withLock(() => {
      const nowMs = Date.parse(nowIso);
      return [...this.schedules.values()]
        .filter((s) => s.enabled && Date.parse(s.nextDueAt) <= nowMs)
        .sort((a, b) => a.nextDueAt.localeCompare(b.nextDueAt))
        .slice(0, limit);
    });
  }

  async markScheduleRun(scheduleId: string, status: string, nowIso: string, nextDueAt: string): Promise<void> {
    return this.withLock(() => {
      const existing = this.schedules.get(scheduleId);
      if (existing) {
        existing.lastRefreshedAt = nowIso;
        existing.nextDueAt = nextDueAt;
        existing.lastStatus = status;
      }
    });
  }
}
