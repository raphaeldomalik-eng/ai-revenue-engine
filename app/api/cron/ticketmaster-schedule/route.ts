import { runTicketmasterSchedule, SCHEDULE_PURPOSE } from "../../../../src/discovery/scheduler.ts";
import { DiscoveryStore } from "../../../../src/discovery/store.ts";
import { hostedWorkerGate, runHostedBatch } from "../../../../src/pipeline/hosted.ts";
import { PipelineStore, supabaseRpc } from "../../../../src/pipeline/store.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Scheduled UK Ticketmaster acquisition (`GET /api/cron/ticketmaster-schedule`), PI-18.
 *
 * Gated, in order:
 *  - a `CRON_SECRET` bearer is required;
 *  - `AIRE_PIPELINE_WORKER_ENABLED=true`, otherwise it returns before any database read;
 *  - `AIRE_TICKETMASTER_SCHEDULE_ENABLED=true` (default off), then the existing provider gates:
 *    AIRE_TICKETMASTER_DISCOVERY_ENABLED, AIRE_TICKETMASTER_API_KEY and the database `structured_providers_enabled`,
 *    pause and kill switch.
 *
 * It plans only enabled GB Ticketmaster scopes outside the London reservation, within AIRE_TICKETMASTER_DAILY_CALL_CAP,
 * and claims only EVENT_PROVIDER_DISCOVERY work. It never touches AIRE_PIPELINE_SCHEDULED_CRAWL_ENABLED or the broad
 * crawl queue. Planning is idempotent per scope and UTC day, so repeat runs resume work rather than repeat requests.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  const gate = hostedWorkerGate();
  if (!gate.ok) return Response.json({ code: gate.code }, { status: gate.code === "AIRE_PIPELINE_WORKER_DISABLED" ? 200 : gate.status });
  const runId = `cron:ticketmaster:${crypto.randomUUID()}`;
  try {
    const rpc = supabaseRpc(gate.client);
    const report = await runTicketmasterSchedule({
      env: process.env,
      discovery: new DiscoveryStore(rpc),
      store: new PipelineStore(rpc),
      runBatch: (batchSize) => runHostedBatch(gate.client, runId, batchSize, null, { purpose: SCHEDULE_PURPOSE }),
    });
    return Response.json({ runId, ...report });
  } catch {
    return Response.json({ code: "TICKETMASTER_SCHEDULE_FAILED", runId }, { status: 503 });
  }
}
