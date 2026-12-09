import { createClient } from "@supabase/supabase-js";
import { handleIntakeAggregateRequest, loadIntakeAggregatePrincipal } from "../../../../../src/incoming-leads/intelligence-aggregate.ts";
import { supabaseRpc } from "../../../../../src/pipeline/store.ts";

export const runtime = "nodejs";

// Signed, read-only intake counts for Prestige Intelligence (no personal data). Off unless
// AIRE_INTAKE_AGGREGATE_READ_ENABLED=true; signed with Prestige Intelligence's own AIRE_INTAKE_PI_HMAC_SECRET.
export async function POST(request: Request) {
  const enabled = process.env.AIRE_INTAKE_AGGREGATE_READ_ENABLED?.trim() === "true";
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  const config = loadIntakeAggregatePrincipal(process.env);
  const rpc = enabled && url && key ? supabaseRpc(createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })) : null;
  return handleIntakeAggregateRequest(request, { enabled, config, rpc });
}
