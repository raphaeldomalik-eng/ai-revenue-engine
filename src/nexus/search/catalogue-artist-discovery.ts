import type { PublicWebSearchProvider } from "../official-website-discovery.ts";
import { DirectorySearchAllocationDeniedError } from "./brave-public-web-search.ts";

/**
 * Catalogue-wide artist source discovery (Prestige-Nexus#137, owner-approved 18 Dec 2026).
 * One governed Serper search per eligible artist. Spends only from the dedicated purpose-scoped allowance, which
 * reserve_directory_search hard-caps at CATALOGUE_MAX_SEARCHES. The batch receipt returns result URLs, hosts and ranks
 * only: never titles, snippets or provider payload. Items are keyed by the caller's exact id, never by name.
 */
export const CATALOGUE_ALLOWANCE = "catalogue-serper-artist-discovery-20261218";
export const CATALOGUE_MAX_SEARCHES = 8000;
export const CATALOGUE_MAX_BATCH = 25;

export type CatalogueItem = { key: string; query: string };
export type CatalogueItemReceipt = {
  key: string;
  state: "SEARCHED" | "CACHED" | "DENIED" | "FAILED";
  providerRequests: number;
  results: Array<{ rank: number; url: string; host: string }>;
  reason?: string;
};
export type CatalogueBatchReceipt = {
  allowanceId: string;
  startedAt: string;
  finishedAt: string;
  count: number;
  providerRequests: number;
  cacheReused: number;
  items: CatalogueItemReceipt[];
};

const KEY = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
export function validCatalogueItems(value: unknown): CatalogueItem[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > CATALOGUE_MAX_BATCH) throw Error("CATALOGUE_BATCH_INVALID");
  const seen = new Set<string>();
  return value.map((raw) => {
    const item = raw as Partial<CatalogueItem>;
    if (!item || typeof item.key !== "string" || !KEY.test(item.key) || seen.has(item.key)) throw Error("CATALOGUE_ITEM_INVALID");
    if (typeof item.query !== "string" || item.query.trim().length < 3 || item.query.length > 160) throw Error("CATALOGUE_ITEM_INVALID");
    seen.add(item.key);
    return { key: item.key, query: item.query.trim() };
  });
}

const hostOf = (url: string) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };

/** One search per item, sequential. A finished query is served from the durable receipt (cache) and spends nothing; a failed one is never bought again. */
export async function runCatalogueBatch(options: {
  items: CatalogueItem[];
  providerFor: (item: CatalogueItem) => PublicWebSearchProvider;
  now?: () => number;
}): Promise<CatalogueBatchReceipt> {
  const now = options.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const items: CatalogueItemReceipt[] = [];
  let providerRequests = 0, cacheReused = 0;
  for (const item of options.items) {
    const provider = options.providerFor(item);
    let state: CatalogueItemReceipt["state"] = "SEARCHED", reason: string | undefined, results: CatalogueItemReceipt["results"] = [];
    try {
      const found = await provider.search({ query: item.query, country: "GB", maxResults: 10 });
      results = found.map((r, i) => ({ rank: i + 1, url: r.url, host: hostOf(r.url) })).filter((r) => /^https:\/\//.test(r.url) && r.host);
      if ((provider.usage?.cacheReused ?? 0) > 0) state = "CACHED";
    } catch (error) {
      if (error instanceof DirectorySearchAllocationDeniedError) { state = "DENIED"; reason = /^[A-Z0-9_]+$/.test(error.reason) ? error.reason : "DENIED"; }
      else { state = "FAILED"; reason = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : "PROVIDER_FAILURE"; }
    }
    const used = provider.usage?.requests ?? 0;
    providerRequests += used; cacheReused += provider.usage?.cacheReused ?? 0;
    items.push({ key: item.key, state, providerRequests: used, results, ...(reason ? { reason } : {}) });
  }
  return { allowanceId: CATALOGUE_ALLOWANCE, startedAt, finishedAt: new Date(now()).toISOString(), count: items.length, providerRequests, cacheReused, items };
}
