import { NextResponse } from "next/server";
import { createServerSupabaseClient } from "../../../src/lib/supabase-server";
import { intakeObservation, operatorObservation } from "../../../src/pipeline/intake.ts";
import { PipelineInputError } from "../../../src/pipeline/contracts.ts";
import { hostedWorkerGate, replayHostedRetained, runHostedBatch } from "../../../src/pipeline/hosted.ts";
import { PipelineStore, PipelineStoreError, supabaseRpc } from "../../../src/pipeline/store.ts";

export const runtime = "nodejs";

// Operator pipeline API. Reads, intake and controls go through the member-checked SECURITY DEFINER
// functions, using the signed-in member's session. Intake only routes and queues deterministic work;
// it never sends, enriches through a paid provider or publishes. The two admin start controls
// (RUN_BATCH, REPLAY_RETAINED) run the hosted worker or the cache-only replay server-side under the
// same gates as the cron worker (deployment flag, database pause and kill switch, paid providers off).
const CONTROL_ACTIONS = new Set(["PAUSE", "RESUME", "KILL", "CLEAR_KILL", "REQUEUE", "CANCEL"]);

const PLAIN_ERRORS: Record<string, [number, string]> = {
  AIRE_PIPELINE_MEMBER_REQUIRED: [403, "Active Revenue Engine membership is required."],
  AIRE_PIPELINE_OPERATOR_REQUIRED: [403, "Active operator access is required."],
  AIRE_PIPELINE_WRITER_REQUIRED: [403, "Active operator access is required."],
  AIRE_PIPELINE_ADMIN_REQUIRED: [403, "Only an admin can resume the pipeline, clear the kill switch or requeue work."],
  AIRE_PIPELINE_REASON_REQUIRED: [400, "Give a reason of at least five characters."],
  AIRE_PIPELINE_KILL_SWITCH_ACTIVE: [409, "Clear the kill switch before resuming."],
  AIRE_PIPELINE_PAUSED: [409, "Resume the pipeline before starting work."],
  AIRE_PIPELINE_REQUEUE_NOT_PERMITTED: [409, "This work cannot be requeued: it is held by policy (paid provider, inactive execution or missing verified source)."],
  AIRE_PIPELINE_DUPLICATE_ACTIVE: [409, "Active work already exists for this subject and purpose."],
  AIRE_PIPELINE_CANCEL_NOT_PERMITTED: [409, "Only queued, held or dead work can be cancelled."],
  AIRE_PIPELINE_WORK_NOT_FOUND: [404, "Work item not found."],
};

function failure(error: unknown) {
  if (error instanceof PipelineInputError) return NextResponse.json({ code: error.code, message: "The observation is incomplete or invalid." }, { status: 400 });
  const code = error instanceof PipelineStoreError ? error.code : "AIRE_PIPELINE_STORE_FAILED";
  const [status, message] = PLAIN_ERRORS[code] ?? [503, "The pipeline is unavailable until its migration is applied."];
  return NextResponse.json({ code, message }, { status });
}

async function session() {
  const client = await createServerSupabaseClient();
  const { data: auth } = await client.auth.getUser();
  if (!auth.user) return { error: NextResponse.json({ message: "Sign in is required." }, { status: 401 }) };
  return { client, userId: auth.user.id, store: new PipelineStore(supabaseRpc(client)) };
}

export async function GET(request: Request) {
  if (process.env.AIRE_LEAD_PREVIEW === "1") return (await import("../../../scripts/lead-preview/server")).previewApi(request);
  const s = await session();
  if (s.error) return s.error;
  try {
    return NextResponse.json({ overview: await s.store.overview() }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  if (process.env.AIRE_LEAD_PREVIEW === "1") return (await import("../../../scripts/lead-preview/server")).previewApi(request);
  const s = await session();
  if (s.error) return s.error;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return NextResponse.json({ message: "A valid JSON request is required." }, { status: 400 }); }
  if (JSON.stringify(body).length > 8000) return NextResponse.json({ message: "Request is too large." }, { status: 413 });
  try {
    if (body.action === "INTAKE") {
      const result = await intakeObservation(operatorObservation(body, s.userId), s.store);
      return NextResponse.json({ result });
    }
    if (body.action === "RUN_BATCH" || body.action === "REPLAY_RETAINED") {
      // Admin start controls: one bounded worker batch, or one page of cache-only replay of retained
      // crawl results into the industry catalogue. Same gates as the cron worker; PAUSE/KILL stop both.
      const { data: member } = await s.client.from("revenue_members").select("member_role, active").eq("user_id", s.userId).maybeSingle();
      if (!member?.active || String(member.member_role).toLowerCase() !== "admin") return NextResponse.json({ code: "AIRE_PIPELINE_ADMIN_REQUIRED", message: "Only an admin can start pipeline work." }, { status: 403 });
      if (String(body.reason ?? "").trim().length < 5) return failure(new PipelineStoreError("AIRE_PIPELINE_REASON_REQUIRED", "reason"));
      const gate = hostedWorkerGate();
      if (!gate.ok) return NextResponse.json({ code: gate.code, message: "Hosted pipeline execution is not enabled in this deployment." }, { status: gate.status });
      const result = body.action === "RUN_BATCH"
        ? await runHostedBatch(gate.client, `operator:${s.userId}:${crypto.randomUUID()}`, Number(body.batchSize ?? 3))
        : await replayHostedRetained(gate.client, { offset: Number(body.offset ?? 0), limit: Number(body.limit ?? 10), match: typeof body.match === "string" ? body.match.slice(0, 60) : null, market: "GB" });
      return NextResponse.json({ result });
    }
    if (typeof body.action === "string" && CONTROL_ACTIONS.has(body.action)) {
      const result = await s.store.operatorAction(body.action, typeof body.workId === "string" ? body.workId : null, String(body.reason ?? ""));
      return NextResponse.json({ result });
    }
    return NextResponse.json({ message: "Unknown pipeline action." }, { status: 400 });
  } catch (error) {
    return failure(error);
  }
}
