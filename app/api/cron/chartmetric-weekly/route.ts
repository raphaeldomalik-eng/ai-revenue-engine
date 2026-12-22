import { createClient } from "@supabase/supabase-js";
import { isChartmetricLiveEnabled, isChartmetricTokenConfigured } from "../../../../src/nexus/chartmetric/broker.ts";
import { runWeeklyAcquisition, supabaseWeeklyStore, type WeeklyAllowance } from "../../../../src/nexus/chartmetric/discovery-weekly.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../src/nexus/chartmetric/store.ts";
import { createAireChartmetricTransport } from "../../../../src/nexus/chartmetric/transport.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Remaining MI-16 Chartmetric pilot (`GET /api/cron/chartmetric-weekly`, Fridays 06:30 UTC, Prestige-Nexus#137): 19 credits on
 * 25 December 2026, 40 on 1 January 2027 and 19 on 8 January 2027. Any other date buys nothing.
 * It spends nothing unless the bearer secret, `AIRE_CHARTMETRIC_WEEKLY_ENABLED=true`, the live switch and the credential are
 * present and the database opens that date's dedicated allowance, which is disabled again when the run ends.
 * The response carries counts, query parameters and credit receipts only, never artist records.
 */
export async function GET(request: Request) {
  const secrets = [process.env.CRON_SECRET, process.env.AIRE_MUSIC_RUN_TOKEN].map((v) => v?.trim()).filter(Boolean);
  const bearer = request.headers.get("authorization");
  if (!secrets.length || !secrets.some((s) => bearer === `Bearer ${s}`)) return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  if (process.env.AIRE_CHARTMETRIC_WEEKLY_ENABLED?.trim().toLowerCase() !== "true") return Response.json({ code: "CHARTMETRIC_WEEKLY_DISABLED" }, { status: 200 });
  if (!isChartmetricLiveEnabled(process.env)) return Response.json({ code: "CHARTMETRIC_LIVE_DISABLED" }, { status: 200 });
  if (!isChartmetricTokenConfigured(process.env)) return Response.json({ code: "CHARTMETRIC_CREDENTIAL_NOT_CONFIGURED" }, { status: 503 });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !serviceKey) return Response.json({ code: "CHARTMETRIC_WEEKLY_CONFIGURATION_MISSING" }, { status: 503 });
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const receipt = await runWeeklyAcquisition({
      store: new SupabaseChartmetricBrokerStore(client),
      weekly: supabaseWeeklyStore(client as never),
      env: process.env,
      transport: createAireChartmetricTransport({ refreshToken: process.env.CHARTMETRIC_REFRESH_TOKEN!.trim() }),
      openAllowance: async (runDate) => {
        const { data, error } = await client.rpc("aire_chartmetric_open_weekly_run", { p_run_date: runDate });
        if (error) throw new Error("weekly allowance could not be opened");
        return (data as WeeklyAllowance | null) ?? null;
      },
      closeAllowance: async (allowanceId) => {
        const { error } = await client.rpc("aire_chartmetric_close_weekly_run", { p_allowance_id: allowanceId });
        if (error) console.error(JSON.stringify({ event: "chartmetric_weekly_close_failed", allowanceId }));
      },
    });
    console.log(JSON.stringify({ event: "chartmetric_weekly", ...receipt, executions: receipt.executions.length }));
    return Response.json(receipt, { status: 200 });
  } catch {
    return Response.json({ code: "CHARTMETRIC_WEEKLY_FAILED" }, { status: 503 });
  }
}