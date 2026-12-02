import { handleChartmetricPilotPlanHttpRequest } from "../../../../../../src/nexus/chartmetric/broker.ts";

export const runtime = "nodejs";

/**
 * Signed zero-network planning surface for ACP's dormant two-artist cost pilot.
 * It intentionally does not read Supabase, provider credentials, live payloads or schedules.
 */
export async function POST(request: Request) {
  const secret = process.env.NEXUS_HMAC_SECRET?.trim();
  if (!secret) return Response.json({ code: "CHARTMETRIC_PILOT_CONFIGURATION_MISSING" }, { status: 503 });
  return handleChartmetricPilotPlanHttpRequest(request, { secret });
}
