import assert from "node:assert/strict";
import test from "node:test";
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
