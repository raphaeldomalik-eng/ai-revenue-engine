// MI-18 (Prestige-Nexus#137): SA raw-evidence archive behind the crawler's DocumentCache.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, cpSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { crawlVerifiedSource, type CrawlBudget, type CrawlInput } from "../src/nexus/source-discovery/crawler.ts";
import { evidenceArchiveFromEnv, FileEvidenceArchive, pruneEvidenceArchive, verifyEvidenceArchive } from "../src/nexus/source-discovery/evidence-archive.ts";
import { OriginPoliteness } from "../src/nexus/source-discovery/politeness.ts";
import type { CachedDocument } from "../src/nexus/source-discovery/types.ts";

const origin = "https://artist.example";
const budget: CrawlBudget = { maxPages: 5, maxRequests: 10, maxBytesPerResponse: 2_000_000, maxRedirects: 3, maxRetries: 0, timeoutMs: 2_000, minRequestDelayMs: 0 };
const resolveHost = async () => [{ address: "93.184.216.34", family: 4 }];
const T0 = new Date("2026-12-18T09:00:00Z");

function temp() { return mkdtempSync(join(tmpdir(), "mi18-archive-")); }
function doc(url: string, body: string, observedAt = T0.toISOString()): CachedDocument {
  return { url, body, contentType: "text/html", bytes: body.length, sourceHash: "a".repeat(64), observedAt, kind: "HTML", etag: '"e1"', lastModified: null, retrieval: "STATIC" };
}

function site(pages: Record<string, string>) {
  const log: string[] = [];
  const fetchImpl = async (input: RequestInfo | URL) => {
    const url = String(input);
    log.push(url);
    if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nAllow: /", { headers: { "content-type": "text/plain" } });
    const body = pages[url];
    return body === undefined ? new Response("nf", { status: 404, headers: { "content-type": "text/html" } }) : new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  };
  return { fetchImpl, log };
}

function crawl(fetchImpl: CrawlInput["fetchImpl"], archive: FileEvidenceArchive, now: Date) {
  return crawlVerifiedSource({
    verifiedUrl: `${origin}/`, requestedExtractors: ["IDENTITY", "EVENTS"], budget, subjectType: "CREATIVE_ENTITY", fetchImpl, resolveHost,
    politeness: new OriginPoliteness({ sleep: async () => undefined }), sleep: async () => undefined, now: () => now,
    documentCache: archive, freshnessMaxAgeHours: 12,
  });
}

test("set/get round-trips a page, content-addressed, with restricted file modes and a manifest line", async () => {
  const root = temp();
  try {
    const archive = new FileEvidenceArchive({ root, quotaBytes: 1_000_000, retentionDays: 30, now: () => T0 });
    await archive.set(doc(`${origin}/`, "<title>Artist</title>"));
    const back = await archive.get(`${origin}/`);
    assert.equal(back?.body, "<title>Artist</title>");
    assert.equal(back?.etag, '"e1"');
    assert.equal(await archive.get(`${origin}/other`), null);
    const stats = archive.stats();
    assert.equal(stats.objects, 1);
    assert.equal(stats.hits, 1);
    assert.equal(stats.misses, 1);
    const manifest = readFileSync(join(root, "manifest", "2026-12-18.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(manifest.length, 1);
    assert.match(manifest[0].objectDigest, /^[0-9a-f]{64}$/);
    assert.equal(manifest[0].deduplicated, false);
    if (process.platform !== "win32") assert.equal(statSync(join(root, "objects")).mode & 0o077, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("identical content at two URLs is stored once (duplicate prevention)", async () => {
  const root = temp();
  try {
    const archive = new FileEvidenceArchive({ root, quotaBytes: 1_000_000, retentionDays: 30, now: () => T0 });
    await archive.set(doc(`${origin}/a`, "same"));
    await archive.set(doc(`${origin}/b`, "same"));
    await archive.set(doc(`${origin}/a`, "same"));
    assert.equal(archive.stats().objects, 1);
    assert.equal(archive.stats().deduplicated, 2);
    assert.equal((await archive.get(`${origin}/b`))?.body, "same");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a tampered object fails its digest check and is treated as a miss; verify reports it", async () => {
  const root = temp();
  try {
    const archive = new FileEvidenceArchive({ root, quotaBytes: 1_000_000, retentionDays: 30, now: () => T0 });
    await archive.set(doc(`${origin}/`, "original"));
    const shardDir = readdirSync(join(root, "objects"))[0]!;
    const file = readdirSync(join(root, "objects", shardDir))[0]!;
    writeFileSync(join(root, "objects", shardDir, file), gzipSync(Buffer.from(JSON.stringify({ body: "tampered" }))));
    assert.equal(await archive.get(`${origin}/`), null);
    assert.equal(archive.stats().integrityFailures, 1);
    const verify = verifyEvidenceArchive(root);
    assert.equal(verify.objects, 1);
    assert.equal(verify.failed.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the quota refuses new objects without failing the caller", async () => {
  const root = temp();
  try {
    const archive = new FileEvidenceArchive({ root, quotaBytes: 60, retentionDays: 30, now: () => T0 });
    await archive.set(doc(`${origin}/1`, "x".repeat(10)));
    await archive.set(doc(`${origin}/2`, "y".repeat(5_000) + Math.random()));
    assert.equal(archive.stats().quotaRefusals, 1);
    assert.equal(await archive.get(`${origin}/2`), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("retention: expired records are not served and prune removes them and unreferenced objects", async () => {
  const root = temp();
  try {
    const old = new FileEvidenceArchive({ root, quotaBytes: 1_000_000, retentionDays: 30, now: () => new Date("2026-10-01T00:00:00Z") });
    await old.set(doc(`${origin}/old`, "old page"));
    const current = new FileEvidenceArchive({ root, quotaBytes: 1_000_000, retentionDays: 30, now: () => T0 });
    await current.set(doc(`${origin}/new`, "new page"));
    assert.equal(await current.get(`${origin}/old`), null);
    assert.equal(current.stats().expired, 1);
    const pruned = pruneEvidenceArchive(root, 30, T0);
    assert.deepEqual([pruned.urlRecordsRemoved, pruned.objectsRemoved], [1, 1]);
    const verify = verifyEvidenceArchive(root);
    assert.deepEqual([verify.objects, verify.verified, verify.urlRecords, verify.danglingUrlRecords], [1, 1, 1, 0]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("backup copy restores to a fresh root and verifies byte-for-byte", async () => {
  const root = temp();
  const restored = temp();
  try {
    const archive = new FileEvidenceArchive({ root, quotaBytes: 1_000_000, retentionDays: 30, now: () => T0 });
    await archive.set(doc(`${origin}/`, "<p>gig list</p>"));
    cpSync(root, restored, { recursive: true });
    const verify = verifyEvidenceArchive(restored);
    assert.deepEqual([verify.objects, verify.verified, verify.failed.length, verify.danglingUrlRecords], [1, 1, 0, 0]);
    const reopened = new FileEvidenceArchive({ root: restored, quotaBytes: 1_000_000, retentionDays: 30, now: () => T0 });
    assert.equal((await reopened.get(`${origin}/`))?.body, "<p>gig list</p>");
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(restored, { recursive: true, force: true }); }
});

test("interrupted handoff replay: a second crawl inside the freshness window serves pages from SA evidence without refetching them", async () => {
  const root = temp();
  try {
    const pages = { [`${origin}/`]: "<html><head><title>Artist</title></head><body><h1>Artist</h1><p>Live 19 Dec 2026, The Hall, Leeds</p></body></html>" };
    const first = site(pages);
    const archiveA = new FileEvidenceArchive({ root, quotaBytes: 1_000_000, retentionDays: 30, now: () => T0 });
    const a = await crawl(first.fetchImpl, archiveA, T0);
    assert.ok(first.log.includes(`${origin}/`));
    assert.ok(archiveA.stats().writes >= 1);
    // Simulated failure after the crawl (UK write lost) and a service restart: a new archive instance on the same root.
    const second = site(pages);
    const archiveB = new FileEvidenceArchive({ root, quotaBytes: 1_000_000, retentionDays: 30, now: () => new Date(T0.getTime() + 3_600_000) });
    const b = await crawl(second.fetchImpl, archiveB, new Date(T0.getTime() + 3_600_000));
    assert.ok(!second.log.includes(`${origin}/`), second.log.join());
    assert.equal(b.documents[0]!.retrieval, "CACHE_FRESH");
    assert.equal(b.documents[0]!.sourceHash, a.documents[0]!.sourceHash);
    assert.ok(archiveB.stats().hits >= 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("archive is off unless AIRE_EVIDENCE_ARCHIVE_DIR is set; bad limits are refused", () => {
  assert.equal(evidenceArchiveFromEnv({}), null);
  const root = temp();
  try {
    assert.ok(evidenceArchiveFromEnv({ AIRE_EVIDENCE_ARCHIVE_DIR: root, AIRE_EVIDENCE_ARCHIVE_QUOTA_MB: "64", AIRE_EVIDENCE_ARCHIVE_RETENTION_DAYS: "30" }));
    assert.throws(() => evidenceArchiveFromEnv({ AIRE_EVIDENCE_ARCHIVE_DIR: root, AIRE_EVIDENCE_ARCHIVE_QUOTA_MB: "0" }));
    assert.throws(() => evidenceArchiveFromEnv({ AIRE_EVIDENCE_ARCHIVE_DIR: root, AIRE_EVIDENCE_ARCHIVE_RETENTION_DAYS: "0" }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
