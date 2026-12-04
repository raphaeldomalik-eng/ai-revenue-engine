import { createClient } from "@supabase/supabase-js";
import { structuredProvidersFromEnv } from "../../../../src/discovery/runtime.ts";
import { DiscoveryStore } from "../../../../src/discovery/store.ts";
import { SupabaseNexusResultStore } from "../../../../src/nexus/persistence.ts";
import { PipelineStore, supabaseRpc } from "../../../../src/pipeline/store.ts";
import { runPipelineWorker } from "../../../../src/pipeline/worker.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Durable pipeline worker (`GET /api/cron/pipeline-worker`).
 *
 * Ready but not scheduled: there is no Vercel cron entry until Production execution is
 * separately authorised (PRD phase 2: activation only after explicit gates). Even when invoked it
 * is gated three times:
 *  - a `CRON_SECRET` bearer is required;
 *  - `AIRE_PIPELINE_WORKER_ENABLED=true` is required, otherwise it returns before any database read;
 *  - the database control row starts paused, and an admin must resume it.
 * Only deterministic verified-source crawling executes. Paid providers stay disabled by a database
 * check constraint, and no communication or publication path is reachable from here.
 *
 * Structured-provider event discovery (Slice 4) needs three more independent gates: the database
 * `structured_providers_enabled` flag (default false, no RPC sets it), and in this deployment
 * `AIRE_TICKETMASTER_DISCOVERY_ENABLED=true` plus `AIRE_TICKETMASTER_API_KEY`. Without them the
 * provider work stays HELD with no request made.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  if (process.env.AIRE_PIPELINE_WORKER_ENABLED?.trim().toLowerCase() !== "true") {
    return Response.json({ code: "AIRE_PIPELINE_WORKER_DISABLED" }, { status: 200 });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !serviceKey) {
    return Response.json({ code: "AIRE_PIPELINE_WORKER_CONFIGURATION_MISSING" }, { status: 503 });
  }
  const batchSize = Number(process.env.AIRE_PIPELINE_WORKER_BATCH ?? 3);
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const rpc = supabaseRpc(client);
    const report = await runPipelineWorker({
      store: new PipelineStore(rpc),
      resultStore: new SupabaseNexusResultStore(client),
      discovery: new DiscoveryStore(rpc),
      structuredProviders: structuredProvidersFromEnv(process.env),
      workerId: `cron:${crypto.randomUUID()}`,
      batchSize: Number.isFinite(batchSize) ? batchSize : 3,
      leaseSeconds: 240,
      maxBatches: 1,
    });
    return Response.json({ code: "AIRE_PIPELINE_WORKER_RAN", claimed: report.claimed, items: report.items.map(({ workId, purpose, outcome, state, errorCode, replayed }) => ({ workId, purpose, outcome, state, errorCode, replayed })) });
  } catch {
    return Response.json({ code: "AIRE_PIPELINE_WORKER_FAILED" }, { status: 503 });
  }
}
