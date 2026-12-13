import { createClient } from "@supabase/supabase-js";
import { isChartmetricLiveEnabled, isChartmetricTokenConfigured } from "../../../../src/nexus/chartmetric/broker.ts";
import { runChartmetricDiscoveryPilot } from "../../../../src/nexus/chartmetric/discovery-pilot.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../src/nexus/chartmetric/store.ts";
import { createAireChartmetricTransport } from "../../../../src/nexus/chartmetric/transport.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Runs Music Discovery Pilot V2 once (`GET /api/cron/chartmetric-discovery`), started with the
 * "Run" action on the Vercel cron job. It needs `CRON_SECRET`, the pilot switch, the live switch,
 * the Chartmetric credential and an enabled Music Discovery allowance. Without all of them it spends
 * nothing. Query pages already bought are replayed, not bought again.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  if (process.env.AIRE_CHARTMETRIC_DISCOVERY_PILOT_ENABLED?.trim().toLowerCase() !== "true") {
    return Response.json({ code: "CHARTMETRIC_DISCOVERY_PILOT_DISABLED" }, { status: 200 });
  }
  if (!isChartmetricLiveEnabled(process.env)) {
    return Response.json({ code: "CHARTMETRIC_LIVE_DISABLED" }, { status: 200 });
  }
  if (!isChartmetricTokenConfigured(process.env)) {
    return Response.json({ code: "CHARTMETRIC_CREDENTIAL_NOT_CONFIGURED" }, { status: 503 });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !serviceKey) {
    return Response.json({ code: "CHARTMETRIC_DISCOVERY_CONFIGURATION_MISSING" }, { status: 503 });
  }
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const receipt = await runChartmetricDiscoveryPilot({
      store: new SupabaseChartmetricBrokerStore(client),
      env: process.env,
      transport: createAireChartmetricTransport({ refreshToken: process.env.CHARTMETRIC_REFRESH_TOKEN!.trim() }),
      runId: process.env.AIRE_CHARTMETRIC_DISCOVERY_RUN_ID?.trim() || "pilot-v2",
    });
    console.log(JSON.stringify({ event: "chartmetric_discovery_pilot", ...receipt }));
    return Response.json(receipt, { status: 200 });
  } catch {
    return Response.json({ code: "CHARTMETRIC_DISCOVERY_FAILED" }, { status: 503 });
  }
}
