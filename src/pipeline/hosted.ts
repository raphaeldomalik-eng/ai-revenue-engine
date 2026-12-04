// Hosted pipeline execution, shared by the cron route and the admin start controls. Both reach the
// same gates: AIRE_PIPELINE_WORKER_ENABLED in the deployment, the database pause and kill switch
// (enforced by the claim function), and the database check that keeps paid providers disabled.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { structuredProvidersFromEnv } from "../discovery/runtime.ts";
import { DiscoveryStore } from "../discovery/store.ts";
import { MAX_REPLAY_RESULTS, replayRetainedResult, selectRetained, type ReplayItem, type RetainedResultRow } from "../industry/replay.ts";
import { IndustryStore } from "../industry/store.ts";
import { SupabaseNexusResultStore } from "../nexus/persistence.ts";
import { PipelineStore, PipelineStoreError, supabaseRpc } from "./store.ts";
import { runPipelineWorker } from "./worker.ts";

export type HostedGate = { ok: true; client: SupabaseClient } | { ok: false; code: string; status: number };

export function hostedWorkerGate(env: NodeJS.ProcessEnv = process.env): HostedGate {
  if (env.AIRE_PIPELINE_WORKER_ENABLED?.trim().toLowerCase() !== "true") return { ok: false, code: "AIRE_PIPELINE_WORKER_DISABLED", status: 409 };
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !serviceKey) return { ok: false, code: "AIRE_PIPELINE_WORKER_CONFIGURATION_MISSING", status: 503 };
  return { ok: true, client: createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }) };
}

export async function runHostedBatch(client: SupabaseClient, workerId: string, batchSize: number) {
  const rpc = supabaseRpc(client);
  const report = await runPipelineWorker({
    store: new PipelineStore(rpc),
    resultStore: new SupabaseNexusResultStore(client),
    discovery: new DiscoveryStore(rpc),
    industry: new IndustryStore(rpc),
    structuredProviders: structuredProvidersFromEnv(process.env),
    workerId,
    batchSize: Number.isFinite(batchSize) ? Math.max(1, Math.min(5, batchSize)) : 3,
    leaseSeconds: 240,
    maxBatches: 1,
  });
  return {
    claimed: report.claimed,
    items: report.items.map(({ workId, purpose, subjectKey, outcome, state, errorCode, replayed, industry }) => ({ workId, purpose, subjectKey, outcome, state, errorCode, replayed, industry })),
  };
}

const RETAINED_COLUMNS = "idempotency_key, created_at, source:result_payload->source, subject:result_payload->subjectReference, crawlStatus:result_payload->crawl->>status, events:result_payload->eventCandidates, contacts:result_payload->publicContacts, facts:result_payload->identityFacts";

// Replays up to MAX_REPLAY_RESULTS retained first-party results, page by page (offset), into the
// catalogue. Refuses while the pipeline is paused or killed, so the same controls stop it.
export async function replayHostedRetained(client: SupabaseClient, options: { offset: number; limit: number; match: string | null }) {
  const { data: control, error: controlError } = await client.from("aire_pipeline_control").select("paused, kill_switch").maybeSingle();
  if (controlError || !control) throw new PipelineStoreError("AIRE_PIPELINE_STORE_FAILED");
  if (control.kill_switch) throw new PipelineStoreError("AIRE_PIPELINE_KILL_SWITCH_ACTIVE");
  if (control.paused) throw new PipelineStoreError("AIRE_PIPELINE_PAUSED");

  const rows: RetainedResultRow[] = [];
  for (let from = 0; from < 5000; from += 500) {
    const { data, error } = await client.from("nexus_executor_results").select(RETAINED_COLUMNS)
      .eq("contract_version", "nexus.source-discovery-result.v2").order("created_at", { ascending: true }).range(from, from + 499);
    if (error) throw new PipelineStoreError("AIRE_PIPELINE_STORE_FAILED", error.message);
    for (const row of data ?? []) {
      const r = row as Record<string, unknown>;
      rows.push({ key: String(r.idempotency_key), createdAt: String(r.created_at), source: r.source as RetainedResultRow["source"], subject: r.subject as RetainedResultRow["subject"], crawlStatus: r.crawlStatus, events: r.events, contacts: r.contacts, facts: r.facts });
    }
    if ((data ?? []).length < 500) break;
  }
  const selected = selectRetained(rows, options.match);
  const offset = Math.max(0, Math.floor(options.offset) || 0);
  const limit = Math.max(1, Math.min(MAX_REPLAY_RESULTS, Math.floor(options.limit) || MAX_REPLAY_RESULTS));
  const rpc = supabaseRpc(client);
  const store = new PipelineStore(rpc);
  const industry = new IndustryStore(rpc);
  const items: ReplayItem[] = [];
  for (const { host, row } of selected.slice(offset, offset + limit)) {
    items.push(await replayRetainedResult({ store, industry, host, row, originatingProduct: "ai_revenue_engine" }));
  }
  return { eligible: selected.length, offset, nextOffset: offset + items.length < selected.length ? offset + items.length : null, items };
}
