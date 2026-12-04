import { createHash } from "node:crypto";
import { mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, closeSync } from "node:fs";
import { join } from "node:path";
import type {
  ChartmetricAllowanceRecord,
  ChartmetricBrokerStore,
  ChartmetricCacheEntry,
  ChartmetricRefreshScheduleItem,
  ChartmetricReserveInput,
  ChartmetricReserveOutcome,
  ChartmetricSettleInput,
  ChartmetricStoreStatusSummary,
} from "./store.ts";
import { chartmetricReplayBindingMatches } from "./store.ts";
import { CHARTMETRIC_CREDIT_COST_MICRO_USD } from "./contracts.ts";

type LedgerRow = {
  reservationId: string;
  idempotencyKey: string;
  cacheKeySha256: string;
  isolationScope: string;
  originatingProduct?: string;
  tenantScopeId?: string | null;
  intendedUse?: string;
  operation?: string;
  state: "RESERVED" | "CONSUMED" | "FAILED" | "RELEASED" | "DENIED";
  creditsReserved: number;
  creditsCharged: number;
  errorCode: string | null;
};

type State = {
  version: 1;
  allowance: ChartmetricAllowanceRecord;
  ledger: LedgerRow[];
  cache: ChartmetricCacheEntry[];
  totalCacheHits: number;
};

function atomicWrite(path: string, value: unknown) {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

export class FileChartmetricPilotStore implements ChartmetricBrokerStore {
  private readonly stateDirectory: string;
  private readonly statePath: string;
  private readonly lockPath: string;
  private lockHeld = false;

  constructor(stateDirectory: string, allowance: Omit<ChartmetricAllowanceRecord, "creditsConsumed" | "creditsReserved">) {
    this.stateDirectory = stateDirectory;
    if (!Number.isInteger(allowance.maxCredits) || allowance.maxCredits < 1 || allowance.maxCredits > 220) {
      throw new Error("LOCAL_CHARTMETRIC_ALLOWANCE_MUST_BE_1_TO_220");
    }
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    this.statePath = join(stateDirectory, "chartmetric-pilot-state.json");
    this.lockPath = join(stateDirectory, "chartmetric-pilot.lock");
    try {
      statSync(this.statePath);
    } catch {
      atomicWrite(this.statePath, {
        version: 1,
        allowance: { ...allowance, creditsConsumed: 0, creditsReserved: 0 },
        ledger: [],
        cache: [],
        totalCacheHits: 0,
      } satisfies State);
    }
  }

  acquireLease(options: { operatorId: string; nowIso: string; expiresAt: string }): () => void {
    if (this.lockHeld) throw new Error("LOCAL_CHARTMETRIC_LEASE_ALREADY_HELD");
    try {
      const fd = openSync(this.lockPath, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, ...options }));
      closeSync(fd);
    } catch (error) {
      const existing = this.readJson<Record<string, unknown>>(this.lockPath);
      if (!existing || !Number.isFinite(Date.parse(String(existing.expiresAt))) || Date.parse(String(existing.expiresAt)) <= Date.parse(options.nowIso)) {
        rmSync(this.lockPath, { force: true });
        return this.acquireLease(options);
      }
      throw error;
    }
    this.lockHeld = true;
    return () => {
      if (!this.lockHeld) return;
      rmSync(this.lockPath, { force: true });
      this.lockHeld = false;
    };
  }

  isKilled() {
    try {
      statSync(join(this.stateDirectory, "STOP"));
      return true;
    } catch {
      return false;
    }
  }

  private requireLease() {
    if (!this.lockHeld) throw new Error("LOCAL_CHARTMETRIC_LEASE_REQUIRED");
  }

  private readJson<T>(path = this.statePath): T | null {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch {
      return null;
    }
  }

  private state(): State {
    const value = this.readJson<State>();
    if (!value || value.version !== 1) throw new Error("LOCAL_CHARTMETRIC_STATE_INVALID");
    return value;
  }

  private persist(value: State) {
    atomicWrite(this.statePath, value);
  }

  async reserve(input: ChartmetricReserveInput): Promise<ChartmetricReserveOutcome> {
    this.requireLease();
    if (this.isKilled()) return { state: "DENIED", reason: "LIVE_EXECUTION_DISABLED" };
    const state = this.state();
    const nowMs = Date.parse(input.nowIso);
    const prior = state.ledger.find((row) => row.idempotencyKey === input.idempotencyKey);
    if (prior) {
      if (!chartmetricReplayBindingMatches(prior, input)) return { state: "DENIED", reason: "IDEMPOTENCY_KEY_REUSED" };
      if (prior.state === "RESERVED") return { state: "DENIED", reason: "IN_FLIGHT_DUPLICATE" };
      const cached = state.cache.find((item) =>
        item.isolationScope === prior.isolationScope && item.cacheKeySha256 === prior.cacheKeySha256);
      return {
        state: "REPLAYED",
        reservationId: prior.reservationId,
        status: prior.state === "CONSUMED" ? "CONSUMED" : prior.state === "FAILED" ? "FAILED" : "DENIED",
        entry: cached ?? null,
        errorCode: prior.errorCode,
        creditsCharged: prior.creditsCharged,
      };
    }
    const cached = state.cache.find((item) =>
      item.isolationScope === input.isolationScope
      && item.cacheKeySha256 === input.cacheKeySha256
      && Date.parse(item.expiresAt) > nowMs
      && nowMs - Date.parse(item.observedAt) <= input.maxAgeHours * 3_600_000);
    if (cached) {
      state.totalCacheHits += 1;
      this.persist(state);
      return { state: "CACHED", entry: cached };
    }
    if (!input.allowReserveLive) return { state: "DENIED", reason: "LIVE_EXECUTION_DISABLED" };
    const allowance = state.allowance;
    if (!allowance.enabled) return { state: "DENIED", reason: "ALLOWANCE_INACTIVE" };
    if (nowMs < Date.parse(allowance.validFrom) || nowMs >= Date.parse(allowance.validUntil)) {
      return { state: "DENIED", reason: "ALLOWANCE_EXPIRED" };
    }
    if (allowance.maxCredits > 220) throw new Error("LOCAL_CHARTMETRIC_ALLOWANCE_EXCEEDS_220");
    if (allowance.creditsConsumed + allowance.creditsReserved + input.creditsRequested > allowance.maxCredits) {
      return { state: "DENIED", reason: "CREDITS_EXHAUSTED" };
    }
    if (state.ledger.some((row) =>
      row.state === "RESERVED"
      && row.isolationScope === input.isolationScope
      && row.cacheKeySha256 === input.cacheKeySha256)) {
      return { state: "DENIED", reason: "IN_FLIGHT_DUPLICATE" };
    }
    const reservationId = crypto.randomUUID();
    state.ledger.push({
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
    allowance.creditsReserved += input.creditsRequested;
    this.persist(state);
    return {
      state: "RESERVED",
      reservationId,
      allowanceId: allowance.allowanceId,
      creditsReserved: input.creditsRequested,
      costPerCreditMicroUsd: allowance.costPerCreditMicroUsd,
    };
  }

  async settle(input: ChartmetricSettleInput): Promise<void> {
    this.requireLease();
    const state = this.state();
    const row = state.ledger.find((item) => item.reservationId === input.reservationId);
    if (!row || row.state !== "RESERVED") throw new Error(`CHARTMETRIC_RESERVATION_NOT_ACTIVE:${input.reservationId}`);
    if (input.creditsCharged > row.creditsReserved) throw new Error("CHARTMETRIC_CHARGED_EXCEEDS_RESERVED");
    state.allowance.creditsReserved = Math.max(0, state.allowance.creditsReserved - row.creditsReserved);
    state.allowance.creditsConsumed += input.creditsCharged;
    row.state = input.outcome;
    row.creditsCharged = input.creditsCharged;
    row.errorCode = input.errorCode ?? null;
    if (input.outcome === "CONSUMED" && input.cacheEntry) {
      const existing = state.cache.findIndex((item) =>
        item.isolationScope === input.cacheEntry!.isolationScope
        && item.cacheKeySha256 === input.cacheEntry!.cacheKeySha256);
      if (existing < 0) state.cache.push(input.cacheEntry);
      else state.cache[existing] = input.cacheEntry;
    }
    this.persist(state);
  }

  async readStatus(nowIso: string): Promise<ChartmetricStoreStatusSummary> {
    this.requireLease();
    const state = this.state();
    const nowMs = Date.parse(nowIso);
    const active = state.cache.filter((item) => Date.parse(item.expiresAt) > nowMs);
    return {
      allowance: {
        allowanceId: state.allowance.allowanceId,
        enabled: state.allowance.enabled,
        maxCredits: state.allowance.maxCredits,
        creditsConsumed: state.allowance.creditsConsumed,
        creditsReserved: state.allowance.creditsReserved,
        creditsRemaining: Math.max(0, state.allowance.maxCredits - state.allowance.creditsConsumed - state.allowance.creditsReserved),
        costPerCreditMicroUsd: state.allowance.costPerCreditMicroUsd,
        validFrom: state.allowance.validFrom,
        validUntil: state.allowance.validUntil,
      },
      cache: {
        activeSharedEntries: active.filter((item) => item.isolationScope === "SHARED_INTERNAL").length,
        activePrivateTenantEntries: active.filter((item) => item.isolationScope !== "SHARED_INTERNAL").length,
        totalCacheHits: state.totalCacheHits,
      },
      schedules: { totalSchedules: 0, enabledSchedules: 0, dueNow: 0 },
    };
  }

  async listDueSchedules(): Promise<ChartmetricRefreshScheduleItem[]> {
    return [];
  }

  async markScheduleRun(): Promise<void> {
    throw new Error("LOCAL_CHARTMETRIC_SCHEDULES_DISABLED");
  }

  stateDigest() {
    return createHash("sha256").update(readFileSync(this.statePath)).digest("hex");
  }
}

export function defaultOneOffAllowance(nowIso: string) {
  return {
    allowanceId: "acp-224-one-off-220",
    enabled: true,
    maxCredits: 220,
    costPerCreditMicroUsd: CHARTMETRIC_CREDIT_COST_MICRO_USD,
    validFrom: nowIso,
    validUntil: new Date(Date.parse(nowIso) + 24 * 3_600_000).toISOString(),
    updatedBy: "local:acp224-one-off-operator",
  };
}
