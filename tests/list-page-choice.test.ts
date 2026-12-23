import assert from "node:assert/strict";
import { test } from "node:test";
import { crawlVerifiedSource } from "../src/nexus/source-discovery/crawler.ts";
import { readsListPages } from "../src/pipeline/worker.ts";

const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body>${body}</body></html>`;
const list = (items: string[]) => `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;
const acts = ["Northern Lanterns", "Mara Vell", "The Quiet Harbour", "Low Tide Choir"];
const site: Record<string, string> = {
  "/": page("Lantern Live | Booking Agency", `<a href="/about">About</a><a href="/news">News</a><a href="/who">Our artists</a><a href="/roster">Roster</a><a href="/releases">Releases</a><a href="/contact">Contact</a>`),
  "/roster": page("Roster", list(acts)),
  "/releases": page("Releases", list(["First Light", "Salt Road", "Night Ferry", "Glass Harbour"])),
  "/who": page("Who", "<p>Nothing listed here.</p>"),
  "/about": page("About", "<p>We are Lantern Live.</p>"),
  "/news": page("News", "<p>News.</p>"),
  "/contact": page("Contact", "<p>Email hello@lanternlive.example or call 0117 496 0000 for bookings.</p>"),
};

async function chosen(listPages: boolean, maxPages = 6) {
  const result = await crawlVerifiedSource({
    verifiedUrl: "https://lanternlive.example/", requestedExtractors: ["IDENTITY", "PUBLIC_CONTACT"], listPages,
    budget: { maxPages, maxRequests: maxPages + 4, maxBytesPerResponse: 500_000, maxRedirects: 2, maxRetries: 0, timeoutMs: 5_000, minRequestDelayMs: 0, maxSitemapFetches: 0 },
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }], sleep: async () => {},
    fetchImpl: async (url) => {
      const path = new URL(String(url)).pathname;
      return site[path] ? new Response(site[path], { headers: { "content-type": "text/html" } }) : new Response("missing", { status: 404 });
    },
  });
  return result.documents.map((document) => new URL(document.url).pathname);
}

test("with list pages on, the roster and releases pages are opened inside the same page limit", async () => {
  const paths = await chosen(true);
  assert.ok(paths.includes("/roster") && paths.includes("/releases"), paths.join(" "));
  assert.ok(paths.length <= 6);
});

test("without the flag the pages are chosen as before", async () => {
  const paths = await chosen(false, 3);
  assert.equal(paths.length, 3);
  assert.ok(paths.includes("/contact"), paths.join(" "));
  assert.ok((await chosen(true, 6)).includes("/contact"));
});

test("only Nexus research on a non-venue source turns list pages on", () => {
  assert.equal(readsListPages({ originating_product: "prestige_nexus", subject_entity_type: "CREATIVE_ENTITY" }), true);
  assert.equal(readsListPages({ originating_product: "prestige_nexus", subject_entity_type: "VENUE" }), false);
  assert.equal(readsListPages({ originating_product: "event_suite_resources", subject_entity_type: "CREATIVE_ENTITY" }), false);
});
