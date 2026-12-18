import { createClient } from "@supabase/supabase-js";
import { isChartmetricLiveEnabled, isChartmetricTokenConfigured } from "../../../../src/nexus/chartmetric/broker.ts";
import { runWeeklyAcquisition, supabaseWeeklyStore } from "../../../../src/nexus/chartmetric/discovery-weekly.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../src/nexus/chartmetric/store.ts";
import { createAireChartmetricTransport } from "../../../../src/nexus/chartmetric/transport.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Standard weekly Chartmetric acquisition (`GET /api/cron/chartmetric-weekly`, owner decision MI-16, Prestige-Nexus#137).
 * Fifty credits at most, against a dedicated allowance named in `AIRE_CHARTMETRIC_WEEKLY_ALLOWANCE_ID`. It spends nothing
 * unless the bearer secret, `AIRE_CHARTMETRIC_WEEKLY_ENABLED=true`, the allowance id, the live switch, the credential and an
 * enabled allowance of at most fifty credits are all present. Resumable: a page already recorded this week is not bought again.
 * The response carries counts, query parameters and credit receipts only, never artist records.
 */
export async function GET(request: Request) {
  const secrets = [process.env.CRON_SECRET, process.env.AIRE_MUSIC_RUN_TOKEN].map((v) => v?.trim()).filter(Boolean);
  const bearer = request.headers.get("authorization");
  if (!secrets.length || !secrets.some((s) => bearer === `Bearer ${s}`)) return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  if (process.env.AIRE_CHARTMETRIC_WEEKLY_ENABLED?.trim().toLowerCase() !== "true") return Response.json({ code: "CHARTMETRIC_WEEKLY_DISABLED" }, { status: 200 });
  const allowanceId = process.env.AIRE_CHARTMETRIC_WEEKLY_ALLOWANCE_ID?.trim();
  if (!allowanceId) return Response.json({ code: "CHARTMETRIC_WEEKLY_ALLOWANCE_NOT_NAMED" }, { status: 200 });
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
      allowanceId,
      readAllowance: async () => {
        const { data, error } = await client.from("aire_chartmetric_allowance")
          .select("allowance_id, enabled, max_credits, credits_consumed, credits_reserved")
          .eq("programme", "MUSIC_DISCOVERY").eq("enabled", true).maybeSingle();
        if (error || !data) return null;
        return { allowanceId: String(data.allowance_id), enabled: Boolean(data.enabled), maxCredits: Number(data.max_credits), creditsConsumed: Number(data.credits_consumed), creditsReserved: Number(data.credits_reserved) };
      },
    });
    console.log(JSON.stringify({ event: "chartmetric_weekly", ...receipt, executions: receipt.executions.length }));
    return Response.json(receipt, { status: 200 });
  } catch {
    return Response.json({ code: "CHARTMETRIC_WEEKLY_FAILED" }, { status: 503 });
  }
}