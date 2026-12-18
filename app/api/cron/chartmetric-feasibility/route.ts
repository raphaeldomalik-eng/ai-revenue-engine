import { createClient } from "@supabase/supabase-js";
import { isChartmetricLiveEnabled, isChartmetricTokenConfigured } from "../../../../src/nexus/chartmetric/broker.ts";
import { runDiscoveryFeasibility } from "../../../../src/nexus/chartmetric/discovery-feasibility.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../src/nexus/chartmetric/store.ts";
import { createAireChartmetricTransport } from "../../../../src/nexus/chartmetric/transport.ts";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * One-off Undiscovered population feasibility test (`GET /api/cron/chartmetric-feasibility`, Prestige-Nexus#137).
 * Five list calls, at most six credits, against a dedicated allowance named in
 * `AIRE_CHARTMETRIC_FEASIBILITY_ALLOWANCE_ID`. It spends nothing unless `CRON_SECRET`,
 * `AIRE_CHARTMETRIC_FEASIBILITY_ENABLED=true`, the allowance id, the live switch, the credential and an enabled allowance
 * of at most six credits are all present. It is unrelated to the recurring programme. The response carries counts, query
 * parameters and credit receipts only, never artist records.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  if (process.env.AIRE_CHARTMETRIC_FEASIBILITY_ENABLED?.trim().toLowerCase() !== "true") {
    return Response.json({ code: "CHARTMETRIC_FEASIBILITY_DISABLED" }, { status: 200 });
  }
  const allowanceId = process.env.AIRE_CHARTMETRIC_FEASIBILITY_ALLOWANCE_ID?.trim();
  if (!allowanceId) {
    return Response.json({ code: "CHARTMETRIC_FEASIBILITY_ALLOWANCE_NOT_NAMED" }, { status: 200 });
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
    return Response.json({ code: "CHARTMETRIC_FEASIBILITY_CONFIGURATION_MISSING" }, { status: 503 });
  }
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const receipt = await runDiscoveryFeasibility({
      store: new SupabaseChartmetricBrokerStore(client),
      env: process.env,
      transport: createAireChartmetricTransport({ refreshToken: process.env.CHARTMETRIC_REFRESH_TOKEN!.trim() }),
      allowanceId,
      readAllowance: async () => {
        const { data, error } = await client
          .from("aire_chartmetric_allowance")
          .select("allowance_id, enabled, max_credits, credits_consumed, credits_reserved")
          .eq("programme", "MUSIC_DISCOVERY")
          .eq("enabled", true)
          .maybeSingle();
        if (error || !data) return null;
        return {
          allowanceId: String(data.allowance_id),
          enabled: Boolean(data.enabled),
          maxCredits: Number(data.max_credits),
          creditsConsumed: Number(data.credits_consumed),
          creditsReserved: Number(data.credits_reserved),
        };
      },
    });
    console.log(JSON.stringify({ event: "chartmetric_discovery_feasibility", ...receipt }));
    return Response.json(receipt, { status: 200 });
  } catch {
    return Response.json({ code: "CHARTMETRIC_FEASIBILITY_FAILED" }, { status: 503 });
  }
}
