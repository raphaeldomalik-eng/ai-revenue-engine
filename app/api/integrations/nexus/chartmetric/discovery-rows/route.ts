import { createClient } from "@supabase/supabase-js";
import { handleDiscoveryRowsRequest, supabaseDiscoveryRowsReader } from "../../../../../../src/nexus/chartmetric/discovery-rows-read.ts";

export const runtime = "nodejs";
export const maxDuration = 60;

/** Signed, read-only weekly discovery rows for Prestige Intelligence (Prestige-Nexus#137). Never calls the provider. */
export async function GET(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !serviceKey) return Response.json({ code: "CHARTMETRIC_BROKER_CONFIGURATION_MISSING" }, { status: 503 });
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    return await handleDiscoveryRowsRequest(request, { reader: supabaseDiscoveryRowsReader(client) });
  } catch {
    return Response.json({ code: "DISCOVERY_ROWS_UNAVAILABLE" }, { status: 503 });
  }
}
