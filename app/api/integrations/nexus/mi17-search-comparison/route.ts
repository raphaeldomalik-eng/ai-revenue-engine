import { createClient } from "@supabase/supabase-js";
import { createHash, timingSafeEqual } from "node:crypto";
import { createBravePublicWebSearchProvider } from "../../../../../src/nexus/search/brave-public-web-search.ts";
import { SupabaseBraveSearchGovernor } from "../../../../../src/nexus/search/brave-search-store.ts";
import { createGovernedSerperSearch } from "../../../../../src/nexus/search/governed-directory-search.ts";
import { MI17_ALLOWANCE, runMi17Batch, type Mi17Provider } from "../../../../../src/nexus/search/mi17-search-comparison.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

const sameSecret = (given: string | null, expected: string) => {
  if (!given) return false;
  const a = createHash("sha256").update(given).digest(), b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
};

/**
 * One-off MI-17 Serper versus Brave comparison (Prestige-Nexus#137).
 * `POST /api/integrations/nexus/mi17-search-comparison?provider=serper|brave&from=0&count=25`
 * Inert unless `AIRE_MI17_SEARCH_ENABLED=true` and the caller presents `AIRE_MI17_SEARCH_TOKEN`.
 * Each provider spends only from its dedicated MI-17 allowance (100 requests, enforced by
 * reserve_directory_search); repeated calls reuse the durable receipt and never buy again.
 * The response carries counts and states only, never search results or provider secrets.
 */
export async function POST(request: Request) {
  if (process.env.AIRE_MI17_SEARCH_ENABLED?.trim().toLowerCase() !== "true") return Response.json({ code: "MI17_SEARCH_DISABLED" }, { status: 404 });
  const token = process.env.AIRE_MI17_SEARCH_TOKEN?.trim();
  if (!token || token.length < 32 || !sameSecret(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null, token))
    return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const provider = params.get("provider") as Mi17Provider | null;
  const from = Number(params.get("from")), count = Number(params.get("count") ?? 25);
  if (provider !== "serper" && provider !== "brave") return Response.json({ code: "MI17_PROVIDER_REQUIRED" }, { status: 400 });
  const apiKey = (provider === "serper" ? process.env.SERPER_API_KEY : process.env.BRAVE_SEARCH_API_KEY)?.trim();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!apiKey || !url || !serviceKey) return Response.json({ code: "MI17_CONFIGURATION_MISSING" }, { status: 503 });
  const governor = new SupabaseBraveSearchGovernor(createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }));
  try {
    const receipt = await runMi17Batch({
      provider, from, count,
      providerFor: (artist) => {
        const options = {
          apiKey, allowanceId: MI17_ALLOWANCE[provider], requestKey: `mi17:${provider}:${artist.id}`,
          reserve: (r: Parameters<SupabaseBraveSearchGovernor["reserve"]>[0]) => governor.reserve(r),
          complete: (r: Parameters<SupabaseBraveSearchGovernor["complete"]>[0], results: Parameters<SupabaseBraveSearchGovernor["complete"]>[1], usage: Record<string, unknown>) => governor.complete(r, results, usage),
          fail: (r: Parameters<SupabaseBraveSearchGovernor["fail"]>[0], code: string) => governor.fail(r, code),
        };
        return provider === "serper" ? createGovernedSerperSearch(options) : createBravePublicWebSearchProvider(options);
      },
    });
    console.log(JSON.stringify({ event: "mi17_search_comparison_batch", provider, from: receipt.from, count: receipt.count, providerRequests: receipt.providerRequests, cacheReused: receipt.cacheReused }));
    return Response.json(receipt, { status: 200 });
  } catch (error) {
    return Response.json({ code: error instanceof Error && /^MI17_[A-Z_]+$/.test(error.message) ? error.message : "MI17_SEARCH_FAILED" }, { status: 400 });
  }
}
