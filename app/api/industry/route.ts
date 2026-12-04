import { NextResponse } from "next/server";
import { industryAction, industryFailure, industryRead } from "../../../src/industry/api.ts";
import { IndustryStore } from "../../../src/industry/store.ts";
import { createServerSupabaseClient } from "../../../src/lib/supabase-server";
import { supabaseRpc } from "../../../src/pipeline/store.ts";

export const runtime = "nodejs";

// Music industry catalogue API (Slice 5). Session client only: every read and write goes through
// member-checked SECURITY DEFINER functions. Operators review relationships and refer eligible event
// organisers to prospect qualification; nothing here crawls, calls a provider, sends or publishes.
function failure(error: unknown) {
  const { status, body } = industryFailure(error);
  return NextResponse.json(body, { status });
}

async function session() {
  const client = await createServerSupabaseClient();
  const { data: auth } = await client.auth.getUser();
  return auth.user ? new IndustryStore(supabaseRpc(client)) : null;
}

export async function GET(request: Request) {
  if (process.env.AIRE_LEAD_PREVIEW === "1") return (await import("../../../scripts/lead-preview/server")).previewApi(request);
  const store = await session();
  if (!store) return NextResponse.json({ message: "Sign in is required." }, { status: 401 });
  const url = new URL(request.url);
  try {
    return NextResponse.json(await industryRead(store, url.searchParams.get("view") ?? "overview", url.searchParams), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  if (process.env.AIRE_LEAD_PREVIEW === "1") return (await import("../../../scripts/lead-preview/server")).previewApi(request);
  const store = await session();
  if (!store) return NextResponse.json({ message: "Sign in is required." }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return NextResponse.json({ message: "A valid JSON request is required." }, { status: 400 }); }
  if (JSON.stringify(body).length > 5_000) return NextResponse.json({ message: "Request is too large." }, { status: 413 });
  try {
    const result = await industryAction(store, body);
    if (result === null) return NextResponse.json({ message: "Unknown industry action." }, { status: 400 });
    return NextResponse.json({ result });
  } catch (error) {
    return failure(error);
  }
}
