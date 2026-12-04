import { createClient } from "@supabase/supabase-js";
import { executeDueChartmetricRefreshes } from "../../../../src/nexus/chartmetric/scheduler.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../src/nexus/chartmetric/store.ts";

export const runtime = "nodejs";

/**
 * Central Chartmetric refresh coordinator (`GET /api/cron/chartmetric-refresh`).
 *
 * Ready but not scheduled: no Vercel cron entry exists until recurring refresh is separately
 * authorised. Even when invoked it is double-gated:
 *  - `CRON_SECRET` bearer is required;
 *  - `AIRE_CHARTMETRIC_SCHEDULER_ENABLED=true` is required, otherwise it returns before any
 *    database read.
 * Each due schedule then runs through the same broker path, so the global live switch, the
 * credential, the enabled allowance and the per-run cap still bound any spend. Private ACP
 * schedules never coalesce with shared or other-tenant schedules.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  if (process.env.AIRE_CHARTMETRIC_SCHEDULER_ENABLED?.trim().toLowerCase() !== "true") {
    return Response.json({ code: "CHARTMETRIC_SCHEDULER_DISABLED" }, { status: 200 });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !serviceKey) {
    return Response.json({ code: "CHARTMETRIC_SCHEDULER_CONFIGURATION_MISSING" }, { status: 503 });
  }
  const maxRequestsPerRun = Number(process.env.AIRE_CHARTMETRIC_SCHEDULER_MAX_REQUESTS ?? 10);
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const summary = await executeDueChartmetricRefreshes({
      store: new SupabaseChartmetricBrokerStore(client),
      env: process.env,
      maxRequestsPerRun: Number.isFinite(maxRequestsPerRun) ? maxRequestsPerRun : 10,
    });
    return Response.json(summary, { status: 200 });
  } catch {
    return Response.json({ code: "CHARTMETRIC_SCHEDULER_FAILED" }, { status: 503 });
  }
}
