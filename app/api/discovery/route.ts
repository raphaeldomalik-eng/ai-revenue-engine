import { NextResponse } from "next/server";
import { decorateOverview, discoveryFailure } from "../../../src/discovery/api.ts";
import { validateScope } from "../../../src/discovery/contracts.ts";
import { planScope } from "../../../src/discovery/planner.ts";
import { DiscoveryStore } from "../../../src/discovery/store.ts";
import { createServerSupabaseClient } from "../../../src/lib/supabase-server";
import { PipelineStore, supabaseRpc } from "../../../src/pipeline/store.ts";

export const runtime = "nodejs";

// Shared event and emerging-artist discovery API (Slice 4). Session client only: every read and
// write goes through member-checked SECURITY DEFINER functions. Planning queues bounded work; it
// never calls a provider itself, never activates a provider, never publishes and never sends.
function failure(error: unknown) {
  const { status, body } = discoveryFailure(error);
  return NextResponse.json(body, { status });
}

async function session() {
  const client = await createServerSupabaseClient();
  const { data: auth } = await client.auth.getUser();
  return auth.user ? supabaseRpc(client) : null;
}

export async function GET(request: Request) {
  if (process.env.AIRE_LEAD_PREVIEW === "1") return (await import("../../../scripts/lead-preview/server")).previewApi(request);
  const rpc = await session();
  if (!rpc) return NextResponse.json({ message: "Sign in is required." }, { status: 401 });
  try {
    return NextResponse.json({ overview: decorateOverview(await new DiscoveryStore(rpc).overview()) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  if (process.env.AIRE_LEAD_PREVIEW === "1") return (await import("../../../scripts/lead-preview/server")).previewApi(request);
  const rpc = await session();
  if (!rpc) return NextResponse.json({ message: "Sign in is required." }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return NextResponse.json({ message: "A valid JSON request is required." }, { status: 400 }); }
  if (JSON.stringify(body).length > 20_000) return NextResponse.json({ message: "Request is too large." }, { status: 413 });
  try {
    if (body.action === "PLAN_SCOPE") {
      return NextResponse.json({ result: await planScope({ store: new PipelineStore(rpc), discovery: new DiscoveryStore(rpc), scopeKey: String(body.scopeKey ?? ""), reason: String(body.reason ?? "") }) });
    }
    if (body.action === "UPSERT_SCOPE") {
      return NextResponse.json({ result: await new DiscoveryStore(rpc).upsertScope(validateScope(body.scope), String(body.reason ?? "")) });
    }
    return NextResponse.json({ message: "Unknown discovery action." }, { status: 400 });
  } catch (error) {
    return failure(error);
  }
}
