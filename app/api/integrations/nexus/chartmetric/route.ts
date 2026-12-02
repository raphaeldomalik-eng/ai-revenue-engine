import { createClient } from "@supabase/supabase-js";
import { handleChartmetricBrokerHttpRequest } from "../../../../../src/nexus/chartmetric/broker.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../../src/nexus/chartmetric/store.ts";

export const runtime = "nodejs";

/**
 * Shared metered Chartmetric execution endpoint (`POST /api/integrations/nexus/chartmetric`).
 *
 * Security & cost invariants:
 * - Authenticated via AIRE's existing HMAC transport (`x-nexus-timestamp`, `x-nexus-signature`, `NEXUS_HMAC_SECRET`).
 * - Live upstream requests remain CLOSED unless `AIRE_CHARTMETRIC_LIVE_ENABLED=true`,
 *   `CHARTMETRIC_REFRESH_TOKEN` is provisioned, and a durable active allowance exists in Supabase.
 * - Cached observations may be returned at 0 credits within strict isolation scope (`SHARED_INTERNAL`
 *   vs `PRIVATE_TENANT:artist_career_platform:<tenantId>`).
 */
export async function POST(request: Request) {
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
  return handleChartmetricBrokerHttpRequest(request, {
    secret,
    store,
    env: process.env,
  });
}
