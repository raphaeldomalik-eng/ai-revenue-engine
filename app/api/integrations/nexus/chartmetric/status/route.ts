import { createClient } from "@supabase/supabase-js";
import { handleChartmetricStatusHttpRequest } from "../../../../../../src/nexus/chartmetric/broker.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../../../src/nexus/chartmetric/store.ts";

export const runtime = "nodejs";

/**
 * Read-only aggregate status endpoint (`GET /api/integrations/nexus/chartmetric/status`).
 * Exposes custody readiness (`configured` boolean only — never secret values),
 * live gate state, allowance remaining/consumed/reserved, cache hit totals, and refresh schedule counts.
 */
export async function GET(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  const secret = process.env.NEXUS_HMAC_SECRET?.trim();
  if (!url || !serviceKey || !secret) {
    return Response.json({ code: "CHARTMETRIC_BROKER_CONFIGURATION_MISSING" }, { status: 503 });
  }

  const client = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const store = new SupabaseChartmetricBrokerStore(client);
  return handleChartmetricStatusHttpRequest(request, {
    secret,
    store,
    env: process.env,
  });
}
