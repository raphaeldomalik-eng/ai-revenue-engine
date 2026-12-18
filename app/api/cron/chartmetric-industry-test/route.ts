import { createClient } from "@supabase/supabase-js";
import { isChartmetricLiveEnabled, isChartmetricTokenConfigured } from "../../../../src/nexus/chartmetric/broker.ts";
import { runIndustryFeasibility, runIndustryPlaylistProbe, type TrackArtistCandidate } from "../../../../src/nexus/chartmetric/industry-feasibility.ts";
import { SupabaseChartmetricBrokerStore } from "../../../../src/nexus/chartmetric/store.ts";
import { createAireChartmetricTransport } from "../../../../src/nexus/chartmetric/transport.ts";

export const runtime = "nodejs";
export const maxDuration = 120;

/** The retained weekly discovery run the twenty track artists come from (no new artist query). */
const SOURCE_RUN_KEY = "mi16-weekly:2026-12-14";

/**
 * One-off industry-database feasibility test (`GET /api/cron/chartmetric-industry-test`, Prestige-Nexus#137, MI-23).
 * Spends nothing unless `CRON_SECRET`, `AIRE_CHARTMETRIC_INDUSTRY_TEST_ENABLED=true`, the named dedicated allowance (at most
 * seven credits), the live switch and the credential are all present. The response carries parameters, counts, field
 * completeness and credit receipts only, never records.
 */
export async function GET(request: Request) {
  const secrets = [process.env.CRON_SECRET, process.env.AIRE_MUSIC_RUN_TOKEN].map((v) => v?.trim()).filter(Boolean);
  const bearer = request.headers.get("authorization");
  if (!secrets.length || !secrets.some((s) => bearer === `Bearer ${s}`)) {
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  if (process.env.AIRE_CHARTMETRIC_INDUSTRY_TEST_ENABLED?.trim().toLowerCase() !== "true") {
    return Response.json({ code: "CHARTMETRIC_INDUSTRY_TEST_DISABLED" }, { status: 200 });
  }
  const allowanceId = process.env.AIRE_CHARTMETRIC_INDUSTRY_TEST_ALLOWANCE_ID?.trim();
  if (!allowanceId) {
    return Response.json({ code: "CHARTMETRIC_INDUSTRY_TEST_ALLOWANCE_NOT_NAMED" }, { status: 200 });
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
    return Response.json({ code: "CHARTMETRIC_INDUSTRY_TEST_CONFIGURATION_MISSING" }, { status: 503 });
  }
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const readAllowance = async () => {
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
  };
  try {
    if (new URL(request.url).searchParams.get("probe") === "playlist") {
      const probe = await runIndustryPlaylistProbe({
        store: new SupabaseChartmetricBrokerStore(client),
        env: process.env,
        transport: createAireChartmetricTransport({ refreshToken: process.env.CHARTMETRIC_REFRESH_TOKEN!.trim() }),
        allowanceId,
        readAllowance,
      });
      console.log(JSON.stringify({ event: "chartmetric_industry_playlist_probe", ...probe }));
      return Response.json(probe, { status: 200 });
    }
    const receipt = await runIndustryFeasibility({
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
      readTrackArtists: async () => {
        const out: TrackArtistCandidate[] = [];
        for (let from = 0; from < 20_000; from += 1000) {
          const { data, error } = await client
            .from("aire_chartmetric_discovery_row")
            .select("cm_artist, profile, trend:provider_row->career_status->>trend_score")
            .eq("run_key", SOURCE_RUN_KEY)
            .order("genre_slug")
            .order("row_offset")
            .order("position")
            .range(from, from + 999);
          if (error) throw new Error("TRACK_ARTIST_READ_FAILED");
          for (const row of data ?? []) {
            const score = Number((row as { trend?: unknown }).trend);
            out.push({ cmArtist: String(row.cm_artist), profile: String(row.profile), trendScore: Number.isFinite(score) ? score : null });
          }
          if (!data || data.length < 1000) break;
        }
        return out;
      },
    });
    console.log(JSON.stringify({ event: "chartmetric_industry_feasibility", ...receipt }));
    return Response.json(receipt, { status: 200 });
  } catch {
    return Response.json({ code: "CHARTMETRIC_INDUSTRY_TEST_FAILED" }, { status: 503 });
  }
}
