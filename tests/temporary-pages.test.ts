import assert from "node:assert/strict";
import test from "node:test";
import { classifyCrawlDisposition } from "../src/nexus/source-discovery/crawl-disposition.ts";
import { crawlVerifiedSource } from "../src/nexus/source-discovery/crawler.ts";

// Invented site. The home page answers as given; robots.txt is absent.
async function read(home: () => Response) {
  const asked: string[] = [];
  const crawl = await crawlVerifiedSource({
    verifiedUrl: "https://harbour-rooms.example/",
    requestedExtractors: ["EVENTS"],
    budget: { maxPages: 5, maxRequests: 10, maxBytesPerResponse: 1_000_000, maxRedirects: 2, maxRetries: 1, timeoutMs: 5_000, minRequestDelayMs: 0 },
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    sleep: async () => {},
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      asked.push(url.pathname);
      return url.pathname === "/" ? home() : new Response("", { status: 404 });
    },
  });
  return { crawl, home: asked.filter((path) => path === "/").length };
}

test("408 and the 52x range are temporary, within the same attempts as any server error", async () => {
  const usual = (await read(() => new Response("x", { status: 503 }))).home;
  for (const status of [408, 520, 522, 524]) {
    const { crawl, home } = await read(() => new Response("x", { status }));
    assert.equal(crawl.stats.failureClass, "RETRYABLE", String(status));
    assert.equal(home, usual, String(status));
  }
  assert.equal((await read(() => new Response("x", { status: 403 }))).crawl.stats.failureClass, "TERMINAL");
});

const html = (body: string) => () => new Response(body, { headers: { "content-type": "text/html" } });

test("an empty page or a plain maintenance notice is temporary; a real page that mentions maintenance is read", async () => {
  for (const body of ["", "   \n",
    "<html><head><title>Down for maintenance</title></head><body><p>Back soon.</p></body></html>",
    "<html><head><title>Harbour Rooms</title></head><body><h1>Our website is currently under maintenance</h1></body></html>",
    "<html><head><title>Maintenance mode - Harbour Rooms</title></head><body></body></html>"]) {
    const { crawl } = await read(html(body));
    assert.equal(crawl.documents.length, 0, body);
    assert.equal(crawl.stats.failureClass, "RETRYABLE", body);
    assert.equal(classifyCrawlDisposition(crawl).retryable, true, body);
  }
  for (const body of [
    "<html><head><title>Harbour Rooms</title></head><body><h1>Gigs</h1><p>The car park is closed for maintenance.</p></body></html>",
    "<html><head><title>Under maintenance</title></head><body><h1>Under Maintenance</h1><a href=\"/a\">Gigs</a><a href=\"/b\">Hire</a></body></html>",
    "<html><head><title>Coming soon</title></head><body><h1>Coming soon</h1></body></html>",
    "<html><head><title>Boat maintenance</title></head><body><h1>Maintenance courses</h1></body></html>"]) {
    assert.equal((await read(html(body))).crawl.documents.length, 1, body);
  }
});
