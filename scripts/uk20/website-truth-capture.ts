// Bounded, write-once official-site capture for the UK-20 website-truth benchmark.
// Uses the production venue crawl entry point (robots-respecting, same-site, standard
// VENUE_CRAWL_BUDGET); no search providers, no database, no publication.
// Usage:
//   node --experimental-strip-types scripts/uk20/website-truth-capture.ts <ground-truth.json> <receipt-dir> <out-dir> [--only=1,2]
// Existing NN-captured.json files are never overwritten.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crawlVenueOfficialSite } from "../../src/nexus/source-discovery/venue/crawl.ts";

const [truthPath, receiptDir, outDir] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",").map(Number) ?? null;
if (!truthPath || !receiptDir || !outDir) throw new Error("usage: <ground-truth.json> <receipt-dir> <out-dir> [--only=1,2]");
mkdirSync(outDir, { recursive: true });
const truth = JSON.parse(readFileSync(truthPath, "utf8")) as { venues: Array<{ ordinal: number; name: string; site: string }> };

for (const venue of truth.venues) {
  if (only && !only.includes(venue.ordinal)) continue;
  const nn = String(venue.ordinal).padStart(2, "0");
  const out = join(outDir, `${nn}-captured.json`);
  if (existsSync(out)) { console.log(`${nn} kept (write-once)`); continue; }
  const receipt = JSON.parse(readFileSync(join(receiptDir, `${nn}.json`), "utf8"));
  const started = new Date().toISOString();
  try {
    const result = await crawlVenueOfficialSite({ authorisedUrl: venue.site, venueName: receipt.venueName });
    const crawl = result.crawl;
    writeFileSync(out, JSON.stringify({
      ordinal: venue.ordinal, venueName: receipt.venueName, site: venue.site, startedAt: started, completedAt: new Date().toISOString(),
      refusal: result.refusal, sameSite: result.sameSite, finalUrl: crawl?.finalUrl ?? null,
      stats: crawl?.stats ?? null, stopReason: crawl?.observability?.stopReason ?? null,
      dimensionsMissing: crawl?.observability?.dimensionsMissing ?? null,
      documents: crawl?.documents ?? [],
    }, null, 1));
    console.log(`${nn} ${receipt.venueName}: pages=${crawl?.stats.pageCount ?? 0} requests=${crawl?.stats.requestCount ?? 0} stop=${crawl?.observability?.stopReason ?? result.refusal}`);
  } catch (error) {
    writeFileSync(out, JSON.stringify({ ordinal: venue.ordinal, venueName: receipt.venueName, site: venue.site, startedAt: started, error: error instanceof Error ? error.message : String(error), documents: [] }, null, 1));
    console.log(`${nn} ${receipt.venueName}: ERROR ${error instanceof Error ? error.message : error}`);
  }
}
