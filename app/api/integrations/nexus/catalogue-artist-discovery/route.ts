import { createClient } from "@supabase/supabase-js";
import { createHash, timingSafeEqual } from "node:crypto";
import { SupabaseBraveSearchGovernor } from "../../../../../src/nexus/search/brave-search-store.ts";
import { createGovernedSerperSearch } from "../../../../../src/nexus/search/governed-directory-search.ts";
import { CATALOGUE_ALLOWANCE, runCatalogueBatch, validCatalogueItems } from "../../../../../src/nexus/search/catalogue-artist-discovery.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

const sameSecret = (given: string | null, expected: string) => {
  if (!given) return false;
  const a = createHash("sha256").update(given).digest(), b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
};

/**
 * Catalogue-wide artist source discovery (Prestige-Nexus#137). `POST /api/integrations/nexus/catalogue-artist-discovery`
 * body `{ items: [{ key, query }] }` (at most 25). Inert unless `AIRE_CATALOGUE_SEARCH_ENABLED=true` and the caller presents
 * `AIRE_CATALOGUE_SEARCH_TOKEN`. Spends only from the dedicated purpose-scoped allowance enforced by reserve_directory_search.
 * The response carries result URLs, hosts and ranks only, never search content or secrets.
 */
export async function POST(request: Request) {
  if (process.env.AIRE_CATALOGUE_SEARCH_ENABLED?.trim().toLowerCase() !== "true") return Response.json({ code: "CATALOGUE_SEARCH_DISABLED" }, { status: 404 });
  const token = process.env.AIRE_CATALOGUE_SEARCH_TOKEN?.trim();
  if (!token || token.length < 32 || !sameSecret(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null, token))
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  const apiKey = process.env.SERPER_API_KEY?.trim();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!apiKey || !url || !serviceKey) return Response.json({ code: "CATALOGUE_CONFIGURATION_MISSING" }, { status: 503 });
  let items;
  try { items = validCatalogueItems((await request.json() as { items?: unknown }).items); }
  catch (error) { return Response.json({ code: error instanceof Error && /^CATALOGUE_[A-Z_]+$/.test(error.message) ? error.message : "CATALOGUE_BATCH_INVALID" }, { status: 400 }); }
  const governor = new SupabaseBraveSearchGovernor(createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }));
  try {
    const receipt = await runCatalogueBatch({
      items,
      providerFor: (item) => createGovernedSerperSearch({
        apiKey, allowanceId: CATALOGUE_ALLOWANCE, requestKey: `catalogue:${item.key}`,
        reserve: (r: Parameters<SupabaseBraveSearchGovernor["reserve"]>[0]) => governor.reserve(r),
        complete: (r: Parameters<SupabaseBraveSearchGovernor["complete"]>[0], results: Parameters<SupabaseBraveSearchGovernor["complete"]>[1], usage: Record<string, unknown>) => governor.complete(r, results, usage),
        fail: (r: Parameters<SupabaseBraveSearchGovernor["fail"]>[0], code: string) => governor.fail(r, code),
      }),
    });
    console.log(JSON.stringify({ event: "catalogue_artist_discovery_batch", count: receipt.count, providerRequests: receipt.providerRequests, cacheReused: receipt.cacheReused }));
    return Response.json(receipt, { status: 200 });
  } catch (error) {
    return Response.json({ code: error instanceof Error && /^CATALOGUE_[A-Z_]+$/.test(error.message) ? error.message : "CATALOGUE_SEARCH_FAILED" }, { status: 400 });
  }
}
