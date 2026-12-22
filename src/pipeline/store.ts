// Durable pipeline state lives in AIRE Postgres (migration 20261204180000). Every transition
// goes through a SECURITY DEFINER function, so the same store works over Supabase RPC in
// Production and over plain SQL in the isolated PGlite preview and tests.
import type { WorkItem, WorkOutcome, WorkSubmission } from "./contracts.ts";
import type { IdentityLookup } from "./identity.ts";

export type PipelineRpc = (fn: string, args: Record<string, unknown>, options?: { set?: boolean }) => Promise<unknown>;

export class PipelineStoreError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

const KNOWN_CODE = /\b(AIRE_PIPELINE_[A-Z_]+|AIRE_DISCOVERY_[A-Z_]+|AIRE_INDUSTRY_[A-Z_]+|REVENUE_MEMBER_REQUIRED)\b/;
function storeError(message: string) {
  return new PipelineStoreError(KNOWN_CODE.exec(message)?.[1] ?? "AIRE_PIPELINE_STORE_FAILED", message);
}

type SupabaseLike = { rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }> };

export function supabaseRpc(client: SupabaseLike): PipelineRpc {
  return async (fn, args) => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw storeError(error.message);
    return data;
  };
}

type QueryLike = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

// Named-notation SQL calls for PGlite/pg. Function names are fixed by the store, never user input.
export function sqlRpc(query: QueryLike): PipelineRpc {
  return async (fn, args, options) => {
    if (!/^[a-z_]+$/.test(fn)) throw new PipelineStoreError("AIRE_PIPELINE_STORE_FAILED", "Invalid function name.");
    const names = Object.keys(args);
    const params = names.map((name) => {
      const value = args[name];
      return value !== null && typeof value === "object" && !Array.isArray(value) ? JSON.stringify(value) : value;
    });
    const call = `public.${fn}(${names.map((name, index) => `${name} => $${index + 1}${typeof args[name] === "object" && args[name] !== null && !Array.isArray(args[name]) ? "::jsonb" : ""}`).join(", ")})`;
    try {
      if (options?.set) return (await query(`select * from ${call}`, params)).rows;
      return (await query(`select ${call} as result`, params)).rows[0]?.result ?? null;
    } catch (error) {
      throw storeError(error instanceof Error ? error.message : String(error));
    }
  };
}

export type SubmitResult = { outcome: "CREATED" | "REPLAYED" | "DUPLICATE_ACTIVE" | "FRESH_RESULT_EXISTS" | "STOPPED" | "RELEASED"; workId: string; state: string; holdReason?: string | null; stopReason?: string | null; expansionBudgetId?: string | null };
export type RecordResult = { outcome: "CREATED" | "REPLAYED"; observationId: string; nextAction: string; identityState: string; duplicateOf?: string | null; workItemId?: string | null };

export class PipelineStore {
  private readonly rpc: PipelineRpc;
  constructor(rpc: PipelineRpc) {
    this.rpc = rpc;
  }

  async lookupIdentity(subjectKeys: string[], purpose = "SOURCE_DISCOVERY"): Promise<IdentityLookup> {
    const result = await this.rpc("aire_pipeline_identity_lookup", { p_subject_keys: subjectKeys, p_purpose: purpose }) as IdentityLookup | null;
    return { matches: result?.matches ?? [], latestResult: result?.latestResult ?? null };
  }

  async recordObservation(payload: Record<string, unknown>): Promise<RecordResult> {
    return await this.rpc("aire_pipeline_record_observation", { p: payload }) as RecordResult;
  }

  async submitWork(submission: WorkSubmission): Promise<SubmitResult> {
    return await this.rpc("aire_pipeline_submit_work", { p: submission as unknown as Record<string, unknown> }) as SubmitResult;
  }

  async claim(workerId: string, batch: number, leaseSeconds: number, acceptanceRun?: string | null, purpose?: string | null): Promise<WorkItem[]> {
    const args: Record<string, unknown> = { p_worker: workerId, p_batch: batch, p_lease_seconds: leaseSeconds };
    if (acceptanceRun != null) args.p_acceptance_run = acceptanceRun;
    // Only sent when asked for, so every existing caller keeps its exact call.
    if (purpose != null) args.p_purpose = purpose;
    return await this.rpc("aire_pipeline_claim_work", args, { set: true }) as WorkItem[];
  }

  async checkpoint(workId: string, workerId: string, checkpoint: Record<string, unknown>, leaseSeconds: number): Promise<string> {
    return await this.rpc("aire_pipeline_checkpoint_work", { p_work_id: workId, p_worker: workerId, p_checkpoint: checkpoint, p_lease_seconds: leaseSeconds }) as string;
  }

  async complete(workId: string, workerId: string, outcome: WorkOutcome): Promise<{ workId: string; state: string; availableAt: string; attemptCount: number }> {
    return await this.rpc("aire_pipeline_complete_work", { p_work_id: workId, p_worker: workerId, p_outcome: outcome as unknown as Record<string, unknown> }) as { workId: string; state: string; availableAt: string; attemptCount: number };
  }

  async overview(): Promise<Record<string, unknown>> {
    return await this.rpc("aire_pipeline_operator_overview", {}) as Record<string, unknown>;
  }

  async operatorAction(action: string, workId: string | null, reason: string): Promise<Record<string, unknown>> {
    return await this.rpc("aire_pipeline_operator_action", { p_action: action, p_work_id: workId, p_reason: reason }) as Record<string, unknown>;
  }
}
