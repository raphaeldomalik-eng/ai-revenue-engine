// Venue visits keep their raw pages (write-only) and a decision can be re-taken from them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crawlVerifiedSource, type CrawlBudget } from "../src/nexus/source-discovery/crawler.ts";
import { FileEvidenceArchive, pruneEvidenceArchive, verifyEvidenceArchive } from "../src/nexus/source-discovery/evidence-archive.ts";
import { OriginPoliteness } from "../src/nexus/source-discovery/politeness.ts";
import { assessVenue } from "../src/nexus/source-discovery/venue-verdict.ts";
import type { CachedDocument } from "../src/nexus/source-discovery/types.ts";

const url = "https://lantern.example/";
const T0 = new Date("2026-12-27T09:00:00Z");
const DAY = 86_400_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const temp = () => mkdtempSync(join(tmpdir(), "venue-archive-"));
const doc = (address: string, body: string, observedAt = T0.toISOString()): CachedDocument =>
  ({ url: address, body, contentType: "text/html", bytes: body.length, sourceHash: hash(body), observedAt, kind: "HTML", etag: '"e1"', lastModified: null, retrieval: "STATIC" });
function archiveAt(root: string, clock: { now: Date }, quotaBytes = 10_000_000, lines: string[] = []) {
  return new FileEvidenceArchive({ root, quotaBytes, retentionDays: 90, now: () => clock.now, log: (line) => lines.push(line) });
}

test("a venue visit writes pages and never reads a kept copy", async () => {
  const root = temp();
  try {
    const archive = archiveAt(root, { now: T0 });
    await archive.set(doc(url, "<title>Old</title>"));
    const requested: string[] = [];
    const budget: CrawlBudget = { maxPages: 1, maxRequests: 4, maxBytesPerResponse: 100_000, maxRedirects: 0, maxRetries: 0, timeoutMs: 2_000, minRequestDelayMs: 0 };
    const output = await crawlVerifiedSource({
      verifiedUrl: url, requestedExtractors: ["IDENTITY"], budget, subjectType: "CREATIVE_ENTITY",
      fetchImpl: async (input: RequestInfo | URL) => { requested.push(String(input)); return new Response(String(input).endsWith("robots.txt") ? "User-agent: *\nAllow: /" : "<title>New</title>", { headers: { "content-type": String(input).endsWith("robots.txt") ? "text/plain" : "text/html" } }); },
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      politeness: new OriginPoliteness({ sleep: async () => undefined }), sleep: async () => undefined, now: () => T0,
      documentCache: archive.writeOnly(), freshnessMaxAgeHours: 12,
    });
    assert.ok(requested.includes(url), "the live page is requested even though a copy is kept");
    assert.equal(output.documents[0]!.body, "<title>New</title>");
    assert.equal(archive.stats().hits, 0);
    assert.equal(archive.findReading(url, output.documents[0]!.sourceHash)?.body, "<title>New</title>");
    assert.equal(archive.findReading(url, hash("<title>Old</title>"))?.body, "<title>Old</title>", "the earlier reading is kept too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("prune keeps every reading inside 90 days and removes older raw pages", async () => {
  const root = temp();
  try {
    const clock = { now: new Date(T0.getTime() - 100 * DAY) };
    const archive = archiveAt(root, clock);
    await archive.set(doc(url, "too old"));
    clock.now = new Date(T0.getTime() - 40 * DAY);
    await archive.set(doc(url, "earlier reading"));
    clock.now = T0;
    await archive.set(doc(url, "latest reading"));
    const removed = pruneEvidenceArchive(root, 90, T0);
    assert.equal(removed.objectsRemoved, 1);
    assert.equal(archive.findReading(url, hash("too old")), null);
    assert.equal(archive.findReading(url, hash("earlier reading"))?.body, "earlier reading");
    assert.equal(readdirSync(join(root, "manifest")).length, 3, "the write log is not a raw page and stays");
    assert.equal(verifyEvidenceArchive(root).danglingUrlRecords, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("at the cap the oldest pages go first, the new page is kept, and it is logged and counted", async () => {
  const root = temp();
  try {
    const clock = { now: new Date(T0.getTime() - 10 * DAY) };
    const lines: string[] = [];
    const archive = archiveAt(root, clock, 2_500, lines);
    const bodies = [0, 1, 2, 3].map(() => randomBytes(700).toString("base64"));
    for (const [i, body] of bodies.entries()) { clock.now = new Date(T0.getTime() - (10 - i) * DAY); await archive.set(doc(`${url}${i}`, body)); }
    assert.equal(archive.findReading(`${url}0`, hash(bodies[0]!)), null, "oldest removed");
    assert.equal(archive.findReading(`${url}3`, hash(bodies[3]!))?.body, bodies[3]);
    const stats = archive.stats();
    assert.ok(stats.removedForSpace >= 1 && stats.bytesStored <= 2_500);
    assert.equal(stats.quotaRefusals, 0);
    assert.equal(verifyEvidenceArchive(root).danglingUrlRecords, 0);
    assert.match(lines[0]!, /evidence_archive_removed/);
    await archive.set(doc(`${url}huge`, randomBytes(8_000).toString("base64")));
    assert.equal(archive.stats().quotaRefusals, 1, "a page larger than the cap is counted as not kept");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the pages are kept as the decision saw them: added page data, and a render on another address", async () => {
  const root = temp();
  try {
    const archive = archiveAt(root, { now: T0 });
    const cache = archive.writeOnly();
    const shell = doc(url, "<div id=app></div>");
    await cache.set(shell);
    await cache.keep!({ ...shell, derivedMarkup: "<h1>Lantern Hall</h1>" });
    assert.equal(archive.findReading(url, shell.sourceHash)?.derivedMarkup, "<h1>Lantern Hall</h1>");
    const rendered = { ...doc(`${url}home`, "<h1>Rendered</h1>"), retrieval: "RENDERED" as const };
    await cache.keep!(rendered);
    assert.equal(archive.findReading(rendered.url, rendered.sourceHash)?.retrieval, "RENDERED");
    assert.equal(await cache.get(url), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("one page under two addresses: removal for space leaves nothing dangling after the prune", async () => {
  const root = temp();
  try {
    const clock = { now: new Date(T0.getTime() - 5 * DAY) };
    const archive = archiveAt(root, clock, 2_500);
    const shared = randomBytes(700).toString("base64");
    await archive.set(doc(`${url}a`, shared));
    clock.now = new Date(T0.getTime() - 4 * DAY);
    await archive.set(doc(`${url}b`, shared));
    for (const i of [1, 2, 3]) { clock.now = new Date(T0.getTime() - (3 - i) * DAY); await archive.set(doc(`${url}${i}`, randomBytes(700).toString("base64"))); }
    assert.equal(archive.findReading(`${url}a`, hash(shared)), null);
    pruneEvidenceArchive(root, 30, T0);
    assert.equal(verifyEvidenceArchive(root).danglingUrlRecords, 0);
    await archive.set(doc(`${url}4`, randomBytes(700).toString("base64")));
    assert.ok(archive.stats().bytesStored <= 2_500);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("replay takes the reading that has the added page data", async () => {
  const root = temp();
  try {
    const archive = archiveAt(root, { now: T0 });
    const shell = doc(url, "<div id=app></div>");
    await archive.set({ ...shell, derivedMarkup: "<h1>Lantern Hall</h1>" });
    await archive.set(shell);
    assert.equal(archive.findReading(url, shell.sourceHash)?.derivedMarkup, "<h1>Lantern Hall</h1>");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a venue decision is re-taken from kept pages, and refused when a page is missing", async () => {
  const root = temp();
  try {
    const body = `<html><head><title>The Lantern Hall</title><meta property="og:site_name" content="The Lantern Hall"><script type="application/ld+json">{"@type":"Organization","name":"The Lantern Hall","address":{"streetAddress":"1 Test Row","addressLocality":"Bristol","postalCode":"BS1 1AA"}}</script></head><body><p>${"Live music and theatre every week in the heart of the city. ".repeat(6)}</p></body></html>`;
    const archive = archiveAt(root, { now: T0 });
    await archive.writeOnly().set(doc(url, body));
    const context = { locality: "Bristol", existingFacts: [], territory: "GB", targetWebsite: url } as unknown as Parameters<typeof assessVenue>[1]["context"];
    const page = { country: "GB" as const, heldAddress: "1 Test Row, Bristol BS1 1AA", context, evidenceRef: null, finalUrl: url };
    const live = assessVenue("The Lantern Hall", { ...page, documents: [doc(url, body)] });
    const casePath = join(root, "case.json");
    writeFileSync(casePath, JSON.stringify({ venueName: "The Lantern Hall", ...page, pages: [{ url, sourceHash: hash(body) }] }));
    const run = () => spawnSync(process.execPath, ["--experimental-strip-types", "scripts/evidence-archive.ts", "verdict", root, casePath], { encoding: "utf8" });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const result = JSON.parse(first.stdout.trim()) as { verified: boolean; reason: string; kept: number };
    assert.deepEqual([result.kept, result.verified, result.reason], [1, live.verified, live.reason]);
    writeFileSync(casePath, JSON.stringify({ venueName: "The Lantern Hall", ...page, pages: [{ url, sourceHash: hash(body) }, { url: `${url}contact`, sourceHash: hash("not kept") }] }));
    const second = run();
    assert.equal(second.status, 1);
    assert.equal((JSON.parse(second.stdout.trim()) as { verified: unknown }).verified, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
