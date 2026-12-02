import { createClient } from "@supabase/supabase-js";
import { handleChartmetricPilotOperatorRequest, isChartmetricPilotLiveEnabled } from "../../../../../../../src/nexus/chartmetric/pilot-runner.ts";
import { planChartmetricCostPilot } from "../../../../../../../src/nexus/chartmetric/pilot.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../../../../src/nexus/chartmetric/store.ts";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  const secret = process.env.NEXUS_HMAC_SECRET?.trim();
  if (!url || !serviceKey || !secret) {
    return Response.json({ code: "CHARTMETRIC_OPERATOR_CONFIGURATION_MISSING" }, { status: 503 });
  }
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  return handleChartmetricPilotOperatorRequest(request, {
    secret,
    execute: isChartmetricPilotLiveEnabled(process.env),
    plan: (payload) => planChartmetricCostPilot(payload.plan),
    options: {
      store: new SupabaseChartmetricBrokerStore(client),
      env: process.env,
    },
  });
}
