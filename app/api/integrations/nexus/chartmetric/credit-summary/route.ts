import { createClient } from "@supabase/supabase-js";
import { handleCreditSummaryRequest, supabaseCreditSummaryReader } from "../../../../../../src/nexus/chartmetric/credit-summary-read.ts";

export const runtime = "nodejs";
export const maxDuration = 60;

/** Signed, read-only provider credit summary for the Prestige Intelligence daily report (Prestige-Nexus#137). Never calls a provider. */
export async function GET(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !serviceKey) return Response.json({ code: "CHARTMETRIC_BROKER_CONFIGURATION_MISSING" }, { status: 503 });
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    return await handleCreditSummaryRequest(request, { reader: supabaseCreditSummaryReader(client) });
  } catch {
    return Response.json({ code: "CREDIT_SUMMARY_UNAVAILABLE" }, { status: 503 });
  }
}
