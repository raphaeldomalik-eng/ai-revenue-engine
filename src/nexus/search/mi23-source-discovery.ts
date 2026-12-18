import type { PublicWebSearchProvider } from "../official-website-discovery.ts";
import { DirectorySearchAllocationDeniedError } from "./brave-public-web-search.ts";

/**
 * MI-23 bounded source discovery (Prestige-Nexus#137, owner-authorised 18 Dec 2026).
 * One governed Serper search per distinct radio brand or festival brand that needs an official website.
 * Spends only from the dedicated allowance, which reserve_directory_search hard-caps at MI23_MAX_SEARCHES.
 * The batch receipt returns result URLs, hosts and ranks only: never titles, snippets or provider payload.
 */
export const MI23_ALLOWANCE = "mi23-serper-source-discovery-20261218";
export const MI23_MAX_SEARCHES = 212;
export const MI23_MAX_BATCH = 25;

export type Mi23Kind = "RADIO" | "FESTIVAL";
export type Mi23Item = { key: string; kind: Mi23Kind; query: string };
export type Mi23ItemReceipt = {
  key: string;
  state: "SEARCHED" | "CACHED" | "DENIED" | "FAILED";
  providerRequests: number;
  results: Array<{ rank: number; url: string; host: string }>;
  reason?: string;
};
export type Mi23BatchReceipt = {
  allowanceId: string;
  startedAt: string;
  finishedAt: string;
  count: number;
  providerRequests: number;
  cacheReused: number;
  items: Mi23ItemReceipt[];
};

const KEY = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
export function validMi23Items(value: unknown): Mi23Item[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MI23_MAX_BATCH) throw Error("MI23_BATCH_INVALID");
  const seen = new Set<string>();
  return value.map((raw) => {
    const item = raw as Partial<Mi23Item>;
    if (!item || typeof item.key !== "string" || !KEY.test(item.key) || seen.has(item.key)) throw Error("MI23_ITEM_INVALID");
    if (item.kind !== "RADIO" && item.kind !== "FESTIVAL") throw Error("MI23_ITEM_INVALID");
    if (typeof item.query !== "string" || item.query.trim().length < 3 || item.query.length > 160) throw Error("MI23_ITEM_INVALID");
    seen.add(item.key);
    return { key: item.key, kind: item.kind, query: item.query.trim() };
  });
}

const hostOf = (url: string) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };

/** One search per item, sequential. A finished query is served from the durable receipt (cache) and spends nothing; a failed one is never bought again. */
export async function runMi23Batch(options: {
  items: Mi23Item[];
  providerFor: (item: Mi23Item) => PublicWebSearchProvider;
  now?: () => number;
}): Promise<Mi23BatchReceipt> {
  const now = options.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const items: Mi23ItemReceipt[] = [];
  let providerRequests = 0, cacheReused = 0;
  for (const item of options.items) {
    const provider = options.providerFor(item);
    let state: Mi23ItemReceipt["state"] = "SEARCHED", reason: string | undefined, results: Mi23ItemReceipt["results"] = [];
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
  return { allowanceId: MI23_ALLOWANCE, startedAt, finishedAt: new Date(now()).toISOString(), count: items.length, providerRequests, cacheReused, items };
}
