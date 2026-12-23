import assert from "node:assert/strict";
import { test } from "node:test";
import { crawlVerifiedSource } from "../src/nexus/source-discovery/crawler.ts";
import { readsListPages } from "../src/pipeline/worker.ts";
import { readListedNames } from "../src/industry/lists.ts";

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

// Invented site: the pages a roster and a news index list are only reachable through those index pages.
test("contact pages come before index entries, and entries are opened only when the index gave nothing", async () => {
  const link = (path: string, text: string) => `<a href="${path}">${text}</a>`;
  const acts = ["copper-lanterns", "mara-vell", "low-tide-choir", "paper-kites-club"];
  const fillers = Array.from({ length: 20 }, (_, i) => link(`/about-booking-${i}`, `About booking ${i}`)).join("");
  const site: Record<string, string> = {
    "/": `${fillers}${link("/roster", "Roster")}${link("/news", "News")}${link("/bookings", "Bookings")}`,
    "/roster": `<h1>Roster</h1><ul>${acts.map((a) => `<li>${link(`/roster/${a}`, a.replace(/-/g, " "))}</li>`).join("")}</ul>`,
    "/news": `<h1>News</h1>${link("/news/spring-shows", "Spring shows")}`,
  };
  const opened: string[] = [];
  const fetchImpl = async (input: unknown) => {
    const url = new URL(String(input));
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n", { headers: { "content-type": "text/plain" } });
    opened.push(url.pathname);
    return new Response(`<html><head><title>Invented Agency</title></head><body>${site[url.pathname] ?? "<p>Invented page.</p>"}</body></html>`, { headers: { "content-type": "text/html" } });
  };
  await crawlVerifiedSource({
    verifiedUrl: "https://agency.example/", requestedExtractors: ["IDENTITY", "PUBLIC_CONTACT"], listPages: true,
    budget: { maxPages: 12, maxRequests: 20, maxBytesPerResponse: 1_000_000, maxRedirects: 2, maxRetries: 0, timeoutMs: 5_000, minRequestDelayMs: 0, maxSitemapFetches: 0 },
    fetchImpl: fetchImpl as never, resolveHost: async () => [{ address: "93.184.216.34", family: 4 }], sleep: async () => {},
  } as never);
  assert.ok(opened.length <= 12, String(opened));
  for (const path of ["/roster", "/news", "/bookings", "/news/spring-shows"]) assert.ok(opened.includes(path), `${path} not opened: ${opened}`);
  assert.ok(opened.indexOf("/bookings") < opened.indexOf("/news/spring-shows"), String(opened));
  // The roster page already listed its acts, so their own pages are not needed for that.
  assert.ok(!opened.some((path) => path.startsWith("/roster/")), String(opened));
});

// Invented label: with many ordinary links ahead of them, the roster and releases pages are opened and their names read,
// with the extractors a label job asks for and inside the same limits.
test("a label job opens and reads its roster and releases pages", async () => {
  const link = (path: string, text: string) => `<a href="${path}">${text}</a>`;
  const acts = ["Copper Lanterns", "Mara Vell", "Low Tide Choir", "Paper Kites Club"];
  const slug = (name: string) => name.toLowerCase().replace(/ /g, "-");
  const fillers = Array.from({ length: 30 }, (_, i) => link(`/contact-team-${i}`, `Contact team ${i}`)).join("");
  const pages: Record<string, string> = {
    "/": `${fillers}${link("/our-artists", "Artists")}${link("/releases", "Releases")}${link("/gigs", "Gigs")}${link("/news", "News")}`,
    "/our-artists": `<h1>Artists</h1><ul>${acts.map((a) => `<li>${link(`/our-artists/${slug(a)}`, a)}</li>`).join("")}</ul>`,
    "/releases": `<h1>Releases</h1><ul>${["First Light", "Salt Road", "Night Ferry", "Glass Harbour"].map((a) => `<li>${link(`/releases/${slug(a)}`, a)}</li>`).join("")}</ul>`,
  };
  const result = await crawlVerifiedSource({
    verifiedUrl: "https://label.example/", requestedExtractors: ["EVENTS", "IDENTITY", "PUBLIC_CONTACT"], listPages: true,
    budget: { maxPages: 12, maxRequests: 20, maxBytesPerResponse: 500_000, maxRedirects: 2, maxRetries: 0, timeoutMs: 5_000, minRequestDelayMs: 0, maxSitemapFetches: 1 },
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }], sleep: async () => {},
    fetchImpl: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/robots.txt" || path === "/sitemap.xml") return new Response("missing", { status: 404 });
      return new Response(page("Invented Records", pages[path] ?? "<p>Invented page.</p>"), { headers: { "content-type": "text/html" } });
    },
  });
  const opened = result.documents.map((document) => new URL(document.url).pathname);
  assert.ok(opened.length <= 12 && result.stats.requestCount <= 20, String(opened));
  const names = result.documents.flatMap((document) => readListedNames({ url: document.url, body: document.body }).map((entry) => entry.name));
  for (const name of [...acts, "First Light", "Salt Road", "Night Ferry", "Glass Harbour"]) assert.ok(names.includes(name), `${name} not read; opened ${opened}`);
});
