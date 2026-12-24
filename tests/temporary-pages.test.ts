import assert from "node:assert/strict";
import test from "node:test";
import { classifyCrawlDisposition } from "../src/nexus/source-discovery/crawl-disposition.ts";
import { crawlVerifiedSource, isThinPage } from "../src/nexus/source-discovery/crawler.ts";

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
const thin = (body: string) => isThinPage({ url: "https://harbour-rooms.example/", body, contentType: "text/html", bytes: body.length, sourceHash: "h", observedAt: "2026-12-23T00:00:00.000Z", kind: "HTML" });

test("an empty body is temporary", async () => {
  for (const body of ["", "   \n"]) {
    const { crawl } = await read(html(body));
    assert.equal(crawl.documents.length, 0);
    assert.equal(crawl.stats.failureClass, "RETRYABLE");
    assert.equal(classifyCrawlDisposition(crawl).code, "EMPTY_PAGE");
  }
});

test("almost no text and nothing stated but a name, social links or a logo is a thin page, whatever its words", () => {
  for (const body of [
    "<html><head></head><body></body></html>",
    "<html><head><title>Site maintenance</title></head><body><h1>Site maintenance</h1><p>We are down for maintenance. Please try again later.</p></body></html>",
    "<html><head><title>Alpha Hall</title></head><body><h1>Sorry, we are down for maintenance</h1></body></html>",
    "<html><head><title>Alpha Hall</title></head><body><h1>We’ll be back soon!</h1><p>Sorry for the inconvenience, we are performing some maintenance at the moment.</p></body></html>",
    "<html><head><title>Alpha Hall - Under Maintenance</title></head><body>Alpha Hall</body></html>",
    "<html><head><title>Under Maintenance</title></head><body><h1>Under Maintenance</h1><a href=\"https://x.com/alphahall\">X</a><a href=\"https://facebook.com/alphahall\">Facebook</a></body></html>",
    "<html><head><title>Quiet Lamp</title></head><body><img src=\"/logo.png\" alt=\"logo\"><a href=\"https://instagram.com/quietlamp\">Instagram</a></body></html>",
    "<html><head><title>Brass Yard</title></head><body><h1>Opening in spring</h1></body></html>",
  ]) assert.equal(thin(body), true, body);
  for (const body of [
    "<html><head><title>Harbour Rooms</title></head><body><a href=\"/gigs\">Gigs</a></body></html>",
    "<html><head><title>Harbour Rooms</title></head><body><a href=\"mailto:hello@harbour-rooms.example\">Write</a></body></html>",
    "<html><head><title>Harbour Rooms</title></head><body><iframe src=\"https://widgets.example/shows\"></iframe></body></html>",
    `<html><body><h1>Gigs</h1><p>${"Live music every week in the back room. ".repeat(8)}</p></body></html>`,
  ]) assert.equal(thin(body), false, body);
});