// Hosted pipeline execution, shared by the cron route and the admin start controls. Both reach the
// same gates: AIRE_PIPELINE_WORKER_ENABLED in the deployment, the database pause and kill switch
// (enforced by the claim function), and the database check that keeps paid providers disabled.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { structuredProvidersFromEnv } from "../discovery/runtime.ts";
import { DiscoveryStore } from "../discovery/store.ts";
import { LISTING_EXTRACTION_VERSION, MAX_REPLAY_RESULTS, replayRetainedResult, retainedRefFor, selectRetained, selectRetainedSources, type ReplayItem, type RetainedResultRow } from "../industry/replay.ts";
import { IndustryStore } from "../industry/store.ts";
import { SupabaseNexusResultStore } from "../nexus/persistence.ts";
import type { RenderAdapter } from "../nexus/source-discovery/render.ts";
import type { DocumentCache } from "../nexus/source-discovery/types.ts";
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

export async function runHostedBatch(
  client: SupabaseClient,
  workerId: string,
  batchSize: number,
  acceptanceRun?: string | null,
  options?: { renderAdapter?: RenderAdapter; renderTourWidgets?: boolean; documentCache?: DocumentCache; purpose?: string | null; maxBatches?: number },
) {
  const rpc = supabaseRpc(client);
  const report = await runPipelineWorker({
    store: new PipelineStore(rpc),
    resultStore: new SupabaseNexusResultStore(client),
    discovery: new DiscoveryStore(rpc),
    industry: new IndustryStore(rpc),
    structuredProviders: structuredProvidersFromEnv(process.env),
    executorOptions: options?.renderAdapter ? { renderAdapter: options.renderAdapter, renderTourWidgets: options.renderTourWidgets === true, ...(options.documentCache ? { documentCache: options.documentCache } : {}) } : undefined,
    workerId,
    batchSize: Number.isFinite(batchSize) ? Math.max(1, Math.min(5, batchSize)) : 3,
    leaseSeconds: 240,
    maxBatches: options?.maxBatches ?? 1,
    acceptanceRun: acceptanceRun ?? null,
    purpose: options?.purpose ?? null,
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

export const RETAINED_SOURCE_CONTRACTS = ["nexus.source-discovery-result.v1", "nexus.source-discovery-result.v2"] as const;
const LIGHT_COLUMNS = "idempotency_key, created_at, verifiedUrl:result_payload->source->>verifiedUrl, crawlStatus:result_payload->crawl->>status";

async function pages<T>(read: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>, max = 50_000) {
  const out: T[] = [];
  for (let from = 0; from < max; from += 1000) {
    const { data, error } = await read(from, from + 999);
    if (error) throw new PipelineStoreError("AIRE_PIPELINE_STORE_FAILED", error.message);
    out.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }
  return out;
}

// Continuous acquisition from retained research. Every first-party source the existing crawler has
// reached (latest completed or partial result per host, both result versions) that this extraction
// version has not yet processed is replayed into the catalogue, cache-only, until the time budget
// or item cap is reached. New crawl results join the pending set automatically. It makes no network
// request, spawns no crawl and honours the same pause and kill switch as the worker.
export async function replayHostedPending(client: SupabaseClient, options: { budgetMs: number; maxResults: number; now?: () => number }) {
  const now = options.now ?? Date.now;
  const started = now();
  const { data: control, error: controlError } = await client.from("aire_pipeline_control").select("paused, kill_switch").maybeSingle();
  if (controlError || !control) throw new PipelineStoreError("AIRE_PIPELINE_STORE_FAILED");
  if (control.kill_switch || control.paused) return { code: control.kill_switch ? "AIRE_PIPELINE_KILL_SWITCH_ACTIVE" : "AIRE_PIPELINE_PAUSED", sources: 0, pending: 0, processed: 0, recorded: 0, skipped: {} as Record<string, number>, items: [] as ReplayItem[] };

  type Light = { idempotency_key: string; created_at: string; verifiedUrl: string | null; crawlStatus: string | null };
  const light = await pages<Light>((from, to) => client.from("nexus_executor_results").select(LIGHT_COLUMNS)
    .in("contract_version", [...RETAINED_SOURCE_CONTRACTS]).order("created_at", { ascending: true }).range(from, to) as never);
  const sources = selectRetainedSources(light.map((r) => ({ key: r.idempotency_key, createdAt: r.created_at, source: { verifiedUrl: r.verifiedUrl }, crawlStatus: r.crawlStatus })));
  const done = new Set((await pages<{ result_ref: string }>((from, to) => client.from("aire_industry_retained_extraction").select("result_ref")
    .like("result_ref", `%#listings:v${LISTING_EXTRACTION_VERSION}`).order("result_ref").range(from, to) as never)).map((r) => r.result_ref));
  const pending = sources.filter(({ row }) => !done.has(retainedRefFor(row.key)));

  const rpc = supabaseRpc(client);
  const store = new PipelineStore(rpc);
  const industry = new IndustryStore(rpc);
  const items: ReplayItem[] = [];
  const cap = Math.max(1, Math.min(500, Math.floor(options.maxResults) || 1));
  for (let i = 0; i < pending.length && items.length < cap && now() - started < options.budgetMs; i += 10) {
    const chunk = pending.slice(i, i + 10);
    const { data, error } = await client.from("nexus_executor_results").select(RETAINED_COLUMNS).in("idempotency_key", chunk.map(({ row }) => row.key));
    if (error) throw new PipelineStoreError("AIRE_PIPELINE_STORE_FAILED", error.message);
    const byKey = new Map((data ?? []).map((r) => [String((r as Record<string, unknown>).idempotency_key), r as Record<string, unknown>]));
    for (const { host, row: lightRow } of chunk) {
      if (items.length >= cap || now() - started >= options.budgetMs) break;
      const r = byKey.get(lightRow.key);
      if (!r) continue;
      const row: RetainedResultRow = { key: lightRow.key, createdAt: String(r.created_at), source: r.source as RetainedResultRow["source"], subject: r.subject as RetainedResultRow["subject"], crawlStatus: r.crawlStatus, events: r.events, contacts: r.contacts, facts: r.facts };
      try {
        items.push(await replayRetainedResult({ store, industry, host, row, originatingProduct: "ai_revenue_engine" }));
      } catch (error) {
        // Left pending (not retained) for a later run; one bad result never stalls the rest.
        items.push({ resultRef: `nexus_executor_results:${row.key}`, host, label: host, market: null, marketSignals: [], mentions: 0, skipped: `FAILED:${error instanceof PipelineStoreError ? error.code : "UNEXPECTED"}` });
      }
    }
  }
  const skipped: Record<string, number> = {};
  for (const item of items) if (item.skipped) skipped[item.skipped] = (skipped[item.skipped] ?? 0) + 1;
  return { code: "AIRE_INDUSTRY_ACQUISITION_RAN", sources: sources.length, pending: pending.length, processed: items.length, recorded: items.filter((i) => !i.skipped).length, skipped, items };
}
