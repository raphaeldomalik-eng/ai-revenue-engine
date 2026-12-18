import { createClient } from "@supabase/supabase-js";
import { isChartmetricLiveEnabled, isChartmetricTokenConfigured } from "../../../../src/nexus/chartmetric/broker.ts";
import { isDiscoveryProgrammePlan, runDiscoveryProgramme, supabaseDiscoveryProgrammeStore } from "../../../../src/nexus/chartmetric/discovery-programme.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../src/nexus/chartmetric/store.ts";
import { createAireChartmetricTransport } from "../../../../src/nexus/chartmetric/transport.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Recurring Music Discovery programme (`GET /api/cron/chartmetric-discovery-programme`, weekly).
 * Owner approval of 17 December 2026: basic bulk discovery, never more than 40 credits a calendar month.
 * It spends nothing unless `CRON_SECRET`, `AIRE_CHARTMETRIC_DISCOVERY_PROGRAMME_ENABLED=true`, a known plan in
 * `AIRE_CHARTMETRIC_DISCOVERY_PROGRAMME_PLAN` (only the plan agreed at the joint gate is ever set), the live switch and the
 * credential are all present, and the monthly allowance (40 credits at most) is opened by the database function.
 * The response and the stored receipt carry counts and query ids, never artist records.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  if (process.env.AIRE_CHARTMETRIC_DISCOVERY_PROGRAMME_ENABLED?.trim().toLowerCase() !== "true") {
    return Response.json({ code: "CHARTMETRIC_DISCOVERY_PROGRAMME_DISABLED" }, { status: 200 });
  }
  const plan = process.env.AIRE_CHARTMETRIC_DISCOVERY_PROGRAMME_PLAN?.trim();
  if (!isDiscoveryProgrammePlan(plan)) {
    return Response.json({ code: "CHARTMETRIC_DISCOVERY_PLAN_NOT_SELECTED" }, { status: 200 });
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
    const receipt = await runDiscoveryProgramme({
      store: new SupabaseChartmetricBrokerStore(client),
      programme: supabaseDiscoveryProgrammeStore(client),
      plan,
      env: process.env,
      transport: createAireChartmetricTransport({ refreshToken: process.env.CHARTMETRIC_REFRESH_TOKEN!.trim() }),
    });
    console.log(JSON.stringify({ event: "chartmetric_discovery_programme", ...receipt }));
    return Response.json(receipt, { status: 200 });
  } catch {
    return Response.json({ code: "CHARTMETRIC_DISCOVERY_PROGRAMME_FAILED" }, { status: 503 });
  }
}
