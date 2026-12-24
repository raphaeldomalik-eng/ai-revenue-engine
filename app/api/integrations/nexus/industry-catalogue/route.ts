import { createClient } from "@supabase/supabase-js";
import { handleCatalogueReadRequest } from "../../../../../src/industry/nexus-read.ts";
import { supabaseRpc } from "../../../../../src/pipeline/store.ts";

import { supabaseListedReader } from "../../../../../src/industry/listed-store.ts";

export const runtime = "nodejs";

// Signed, read-only industry catalogue pull for Prestige Nexus. Off unless explicitly enabled; it is
// independent of the general Nexus executor, which stays disabled in Production.
export async function POST(request: Request) {
  const enabled = process.env.AIRE_NEXUS_CATALOGUE_READ_ENABLED?.trim() === "true";
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  const secret = process.env.NEXUS_HMAC_SECRET?.trim() ?? "";
  const client = enabled && url && key ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
  return handleCatalogueReadRequest(request, { enabled, secret, rpc: client ? supabaseRpc(client) : null, listed: client ? supabaseListedReader(client) : null });
}
