import { createClient } from "@supabase/supabase-js";
import { handleArtistOsEnquiry } from "../../../../../src/incoming-leads/artist-os-receiver.ts";
import { supabaseRpc } from "../../../../../src/pipeline/store.ts";
import { createVercelOidcVerifier } from "../../../../../src/security/vercel-oidc.ts";

export const runtime = "nodejs";

const verifyCaller = createVercelOidcVerifier();

// Sales enquiries from artistos.co.uk/contact. The caller proves itself with its Vercel identity token (no shared secret).
export async function POST(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  const rpc = url && key ? supabaseRpc(createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })) : null;
  return handleArtistOsEnquiry(request, { verifyCaller, rpc });
}
