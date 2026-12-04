import { hostedWorkerGate, runHostedBatch } from "../../../../src/pipeline/hosted.ts";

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
 * check constraint, and no communication or publication path is reachable from here. Industry
 * statements on crawled pages are recorded in the music industry catalogue (Slice 5).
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
  const gate = hostedWorkerGate();
  if (!gate.ok) return Response.json({ code: gate.code }, { status: gate.code === "AIRE_PIPELINE_WORKER_DISABLED" ? 200 : gate.status });
  try {
    const report = await runHostedBatch(gate.client, `cron:${crypto.randomUUID()}`, Number(process.env.AIRE_PIPELINE_WORKER_BATCH ?? 3));
    return Response.json({ code: "AIRE_PIPELINE_WORKER_RAN", claimed: report.claimed, items: report.items.map(({ workId, purpose, outcome, state, errorCode, replayed }) => ({ workId, purpose, outcome, state, errorCode, replayed })) });
  } catch {
    return Response.json({ code: "AIRE_PIPELINE_WORKER_FAILED" }, { status: 503 });
  }
}
