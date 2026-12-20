import { hostedWorkerGate, replayHostedPending, runHostedBatch } from "../../../../src/pipeline/hosted.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

const RUN_BUDGET_MS = 270_000;

/**
 * Durable pipeline worker and continuous industry acquisition (`GET /api/cron/pipeline-worker`).
 *
 * Scheduled in `vercel.json`. Each run is gated three times:
 *  - a `CRON_SECRET` bearer is required;
 *  - `AIRE_PIPELINE_WORKER_ENABLED=true` is required, otherwise it returns before any database read;
 *  - the database control row (pause and kill switch) stops both steps.
 *
 * 1. One bounded worker batch, only when `AIRE_PIPELINE_SCHEDULED_CRAWL_ENABLED=true` (default off:
 *    bounded research batches until full acquisition is separately activated). Only deterministic
 *    verified-source crawling executes. Paid providers
 *    stay disabled by a database check constraint, and no communication or publication path is
 *    reachable from here. Industry statements on crawled pages are recorded in the music industry
 *    catalogue (Slice 5).
 * 2. With the remaining time, cache-only replay of retained first-party results not yet processed
 *    by the current extraction version (`replayHostedPending`). No request is made and no crawl is
 *    spawned; new crawl results join the pending set on the next run.
 *
 * Structured-provider event discovery (Slice 4) needs three more independent gates: the database
 * `structured_providers_enabled` flag (default false, no RPC sets it), and in this deployment
 * `AIRE_TICKETMASTER_DISCOVERY_ENABLED=true` plus `AIRE_TICKETMASTER_API_KEY`. Without them the
 * provider work stays HELD with no request made.
 */
export async function GET(request: Request) {
  const started = Date.now();
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  const gate = hostedWorkerGate();
  if (!gate.ok) return Response.json({ code: gate.code }, { status: gate.code === "AIRE_PIPELINE_WORKER_DISABLED" ? 200 : gate.status });
  const runId = `cron:${crypto.randomUUID()}`;
  try {
    // Bounded research batches only: the scheduled run crawls nothing unless crawling is separately
    // switched on. Operator-started batches (RUN_BATCH) are unaffected.
    const crawl = process.env.AIRE_PIPELINE_SCHEDULED_CRAWL_ENABLED?.trim().toLowerCase() === "true";
    const report = crawl ? await runHostedBatch(gate.client, runId, Number(process.env.AIRE_PIPELINE_WORKER_BATCH ?? 3)) : { claimed: 0, items: [] };
    const acquisition = await replayHostedPending(gate.client, {
      budgetMs: Math.max(0, RUN_BUDGET_MS - (Date.now() - started)),
      maxResults: Number(process.env.AIRE_INDUSTRY_ACQUISITION_BATCH ?? 50),
    });
    // Provider retention (Ticketmaster: zero days after the event) runs every tick, independent of provider activation.
    const retention = await gate.client.rpc("aire_discovery_apply_provider_retention");
    return Response.json({
      code: "AIRE_PIPELINE_WORKER_RAN",
      retention: retention.error ? { code: "PROVIDER_RETENTION_UNAVAILABLE" } : retention.data,
      runId,
      scheduledCrawl: crawl,
      claimed: report.claimed,
      items: report.items.map(({ workId, purpose, outcome, state, errorCode, replayed }) => ({ workId, purpose, outcome, state, errorCode, replayed })),
      acquisition: { code: acquisition.code, sources: acquisition.sources, pending: acquisition.pending, processed: acquisition.processed, recorded: acquisition.recorded, skipped: acquisition.skipped },
    });
  } catch {
    return Response.json({ code: "AIRE_PIPELINE_WORKER_FAILED", runId }, { status: 503 });
  }
}
