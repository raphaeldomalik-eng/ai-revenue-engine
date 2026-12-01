// Targeted official-source acquisition for eligible UK-20 records.
// Chooses at most N same-origin hire / rooms / capacity / facilities pages
// linked from each venue's own retained pages that were never retained or
// requested before, then fetches each with AIRE's crawler under a strict
// per-page budget (robots.txt + the page, no redirects or retries). No paid
// provider, search or AI calls. A venue already acquired is never fetched again.
//
//   node --experimental-strip-types scripts/uk20/targeted-acquisition.ts \
//     <receipt-dir> <staging-packet.json> <out-dir> [--plan] [--max=3] [ordinal ...]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crawlVerifiedSource } from "../../src/nexus/source-discovery/crawler.ts";
import { robotsAllows } from "../../src/nexus/source-discovery/crawler.ts";
import { conventionalSitemapUrls, parseSitemap, rankChildSitemaps, robotsSitemapDirectives } from "../../src/nexus/source-discovery/sitemap.ts";
import { rankVenueLinks } from "../../src/nexus/source-discovery/venue/selection.ts";
import { UK20_HOLDS, descriptiveSourcePage, verifiedDocuments } from "./retained-handoff.ts";

const ALREADY_IN_STAGING = new Set([15, 18]);
const TARGET_DIMS = /SPACES|CAPACITY|FACILITIES|ACCESSIBILITY|DESCRIPTION/;
const USER_AGENT = "AiRevenueEngineNexusSourceDiscovery/1.0";
// Guest bedrooms and accommodation pages are not event spaces.
const BEDROOM_PATH = /(?:^|\/)(?:rooms?-\d+|bedrooms?|stay|accommodation|suites?-\d+)(?:\/|$)/i;
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export function anchorsIn(html: string): Array<{ href: string; label: string }> {
  const anchors: Array<{ href: string; label: string }> = [];
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = m[2]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    anchors.push({ href: m[1]!.replace(/&amp;/g, "&"), label });
  }
  return anchors;
}

type Packet = { rows: Array<{ number: number; receipt: string; receiptSha256: string; evidencePages: Array<{ url: string; sha256: string; observedAt: string }> }> };

type Target = { url: string; strength: number; reason: string; dims: string[] };

function knownUrls(receipt: any, retainedPages: Array<{ url: string }>): Set<string> {
  return new Set<string>([
    ...retainedPages.map((p) => new URL(p.url).href),
    ...(receipt.source?.manifest?.requests ?? []).map((r: { url: string }) => new URL(r.url).href),
  ]);
}

/** Rank candidate same-origin links and keep hire / rooms / facility pages never fetched before. */
export function selectTargets(
  anchors: Array<{ href: string; label: string }>, pageUrl: string, known: Set<string>, venueName: string, max: number,
): Target[] {
  const ranked = new Map<string, Target>();
  for (const a of rankVenueLinks(anchors, pageUrl)) {
    if (known.has(a.url) || BEDROOM_PATH.test(new URL(a.url).pathname)) continue;
    if (!descriptiveSourcePage(a.url, venueName)) continue;
    if (!a.dims.some((d) => /SPACES|CAPACITY|FACILITIES|ACCESSIBILITY/.test(d))) continue;
    const prior = ranked.get(a.url);
    if (!prior || a.strength > prior.strength) ranked.set(a.url, { url: a.url, strength: a.strength, reason: a.reason, dims: a.dims });
  }
  return [...ranked.values()].sort((x, y) => y.strength - x.strength || x.url.localeCompare(y.url)).slice(0, max);
}

/** Deterministic target choice from retained evidence only (no network). */
export function chooseTargets(receipt: any, retainedPages: Array<{ url: string }>, max: number): Target[] {
  const known = knownUrls(receipt, retainedPages);
  const all: Target[] = [];
  for (const doc of receipt.source.documents) {
    if (!/html/i.test(doc.contentType ?? "html")) continue;
    all.push(...selectTargets(anchorsIn(doc.body), doc.url, known, receipt.venueName, max));
  }
  const best = new Map<string, Target>();
  for (const t of all) if (!best.has(t.url) || t.strength > best.get(t.url)!.strength) best.set(t.url, t);
  return [...best.values()].sort((x, y) => y.strength - x.strength || x.url.localeCompare(y.url)).slice(0, max);
}

/**
 * Fallback when the retained pages link no hire or rooms page: read robots.txt
 * and at most two sitemap documents it permits (at most three requests).
 */
async function sitemapTargets(receipt: any, retainedPages: Array<{ url: string }>, max: number, count: () => void) {
  const origin = new URL(receipt.source.finalUrl ?? receipt.seed).origin;
  const get = async (url: string) => {
    count();
    const res = await fetch(url, { redirect: "manual", headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(8000) });
    return res.ok ? (await res.text()).slice(0, 2_000_000) : null;
  };
  const robots = (await get(`${origin}/robots.txt`)) ?? "";
  const candidates = [...robotsSitemapDirectives(robots), ...conventionalSitemapUrls(origin)]
    .filter((u) => { try { return new URL(u).origin === origin && robotsAllows(robots, u, USER_AGENT); } catch { return false; } });
  const first = candidates[0];
  if (!first) return { targets: [] as Target[], sitemaps: [] as string[] };
  const sitemaps = [first];
  let parsed = parseSitemap((await get(first)) ?? "");
  if (parsed.kind === "INDEX") {
    const child = rankChildSitemaps(parsed.urls.map((u) => u.loc)).find((u) => new URL(u).origin === origin);
    parsed = child ? parseSitemap((sitemaps.push(child), (await get(child)) ?? "")) : { kind: "URLSET", urls: [] };
  }
  const allowed = parsed.urls.flatMap((u) => {
    try {
      const href = new URL(u.loc, `${origin}/`).href;
      return new URL(href).origin === origin && robotsAllows(robots, href, USER_AGENT) ? [{ href, label: "" }] : [];
    } catch { return []; }
  });
  return { targets: selectTargets(allowed, `${origin}/`, knownUrls(receipt, retainedPages), receipt.venueName, max), sitemaps };
}

async function main() {
  const args = process.argv.slice(2);
  const plan = args.includes("--plan");
  const max = Number(args.find((a) => a.startsWith("--max="))?.slice(6) ?? 3);
  const [receiptDir, packetPath, outDir, ...rest] = args.filter((a) => !a.startsWith("--"));
  const only = rest.map(Number);
  const packet = JSON.parse(readFileSync(packetPath!, "utf8")) as Packet;
  mkdirSync(outDir!, { recursive: true });
  const ledger: unknown[] = [];
  let requests = 0;
  for (const row of packet.rows) {
    if (only.length && !only.includes(row.number)) continue;
    if (UK20_HOLDS.has(row.number) || ALREADY_IN_STAGING.has(row.number)) continue;
    const out = join(outDir!, `${String(row.number).padStart(2, "0")}-targeted.json`);
    if (existsSync(out)) { ledger.push({ ordinal: row.number, status: "ALREADY_ACQUIRED" }); continue; }
    const bytes = readFileSync(join(receiptDir!, row.receipt.split("/").pop()!));
    if (sha256(bytes) !== row.receiptSha256) throw new Error(`RECEIPT_HASH_MISMATCH:${row.number}`);
    const receipt = JSON.parse(bytes.toString("utf8"));
    verifiedDocuments(receipt, row.evidencePages);
    let targets = chooseTargets(receipt, row.evidencePages, max);
    let discovery: { source: string; sitemaps?: string[] } = { source: "RETAINED_PAGE_LINKS" };
    if (plan) { ledger.push({ ordinal: row.number, venue: receipt.venueName, targets, fallback: targets.length ? null : "SITEMAP" }); continue; }
    if (!targets.length) {
      const found = await sitemapTargets(receipt, row.evidencePages, max, () => { requests += 1; });
      targets = found.targets;
      discovery = { source: "ROBOTS_DECLARED_SITEMAP", sitemaps: found.sitemaps };
    }
    const documents: unknown[] = [];
    const attempts: unknown[] = [];
    for (const target of targets) {
      const url = new URL(target.url);
      const permit = new Set([target.url, new URL("/robots.txt", url).href]);
      const attempted: string[] = [];
      const pdf = /\.pdf$/i.test(url.pathname);
      const result = await crawlVerifiedSource({
        verifiedUrl: target.url, allowedHosts: [url.hostname], venueName: receipt.venueName, subjectType: "VENUE",
        requestedExtractors: ["IDENTITY", "VENUE_FACTS"],
        budget: { maxPages: 1, maxRequests: 2, maxBytesPerResponse: pdf ? 8_000_000 : 1_000_000, maxRedirects: 0, maxRetries: 0, timeoutMs: 8000, minRequestDelayMs: 1500, maxPdfDocuments: pdf ? 1 : 0, maxSitemapFetches: 0 },
        fetchImpl: (input: RequestInfo | URL, options?: RequestInit) => {
          if (!permit.delete(String(input))) throw new Error("OUTSIDE_TARGETED_SCOPE");
          attempted.push(String(input));
          requests += 1;
          return fetch(input, { ...options, redirect: "manual" });
        },
      } as never);
      const doc = (result.documents ?? []).find((d: { url: string }) => d.url === target.url) as
        | { url: string; body: string; sourceHash: string; observedAt: string } | undefined;
      if (doc && sha256(doc.body) !== doc.sourceHash) throw new Error(`BODY_HASH_MISMATCH:${doc.url}`);
      if (doc) documents.push(doc);
      attempts.push({ target, attempted, status: result.stats?.status, warnings: result.stats?.warnings ?? [], retained: Boolean(doc) });
    }
    writeFileSync(out, JSON.stringify({
      ordinal: row.number, listingId: receipt.listingId, venueName: receipt.venueName,
      parentReceiptSha256: row.receiptSha256, acquiredAt: new Date().toISOString(), providerCalls: 0, discovery, attempts, documents,
    }, null, 2) + "\n", { flag: "wx" });
    ledger.push({ ordinal: row.number, venue: receipt.venueName, targets: targets.length, retained: documents.length, attempts: attempts.length });
  }
  const summary = { plan, requests, paidCalls: 0, rows: ledger };
  if (!plan) writeFileSync(join(outDir!, `ledger-${Date.now()}.json`), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 1));
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("targeted-acquisition.ts")) {
  await main();
}
