// SA raw page-evidence archive (Prestige-Nexus#137 MI-18). A filesystem DocumentCache for the private SA render
// service's music research lane: every public first-party page the crawler fetches is retained in South Africa,
// content-addressed and digest-verified, so a failed or interrupted UK handoff is replayed from retained evidence
// inside the job's freshness window instead of re-acquiring the pages. Refined results still go to the UK only.
//
// Layout under the root (mode 0700, owned by the render service user):
//   objects/<aa>/<objectDigest>.json.gz  immutable payload {body, pdfPages?, derivedMarkup?, shellSignals?}
//   urls/<aa>/<urlKey>.json              latest record for one URL (metadata + objectDigest), replaced atomically
//   manifest/<YYYY-MM-DD>.jsonl          append-only write log for the SA indexer, backup and audit; every reading
//                                        has a line, so a page read again keeps both versions until retention ends
// objectDigest = sha256 of the uncompressed canonical payload JSON; urlKey = sha256 of the URL.
// Reads re-hash the payload and refuse (miss) on any mismatch. Writes never fail a crawl. At the quota the oldest
// pages are removed to make room; a page that still cannot be stored is counted and not archived.
// Venue visits use writeOnly(): they add readings and never read old copies.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { CachedDocument, DocumentCache } from "./types.ts";

export const EVIDENCE_ARCHIVE_VERSION = 1;
const HEX64 = /^[0-9a-f]{64}$/;

export type EvidenceArchiveStats = {
  enabled: true; objects: number; bytesStored: number; quotaBytes: number; retentionDays: number;
  hits: number; misses: number; writes: number; renderedWrites: number; deduplicated: number; expired: number;
  integrityFailures: number; quotaRefusals: number; writeFailures: number; removedForSpace: number;
};
/** Room freed beyond the new page, so a full archive is not rescanned on every write. */
const EVICT_TO = 0.99;

type Payload = { body: string; pdfPages?: string[]; derivedMarkup?: string; shellSignals?: string[] };
type UrlRecord = {
  v: number; url: string; objectDigest: string; sourceHash: string; observedAt: string; archivedAt: string;
  contentType: string | null; bytes: number; kind: CachedDocument["kind"] | null; etag: string | null; lastModified: string | null;
  /** How the archived body was acquired; absent on records written before rendered-page archiving (static). */
  retrieval?: "STATIC" | "RENDERED";
};

export type EvidenceArchiveOptions = { root: string; quotaBytes: number; retentionDays: number; now?: () => Date; log?: (line: string) => void };

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const shard = (digest: string) => digest.slice(0, 2);

function canonicalPayload(document: CachedDocument): string {
  const payload: Payload = { body: document.body };
  if (document.pdfPages) payload.pdfPages = document.pdfPages;
  if (document.derivedMarkup !== undefined) payload.derivedMarkup = document.derivedMarkup;
  if (document.shellSignals) payload.shellSignals = document.shellSignals;
  return JSON.stringify(payload);
}

function atomicWrite(path: string, data: Buffer | string) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

/** Sum of stored object bytes (compressed), walked once at start-up. */
function storedBytes(root: string): { objects: number; bytes: number } {
  const dir = join(root, "objects");
  let objects = 0, bytes = 0;
  if (!existsSync(dir)) return { objects, bytes };
  for (const s of readdirSync(dir)) {
    const sub = join(dir, s);
    for (const name of readdirSync(sub)) {
      if (!name.endsWith(".json.gz")) continue;
      objects += 1;
      bytes += statSync(join(sub, name)).size;
    }
  }
  return { objects, bytes };
}

export class FileEvidenceArchive implements DocumentCache {
  readonly root: string;
  private readonly quotaBytes: number;
  private readonly retentionMs: number;
  private readonly retentionDays: number;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly counters = { hits: 0, misses: 0, writes: 0, renderedWrites: 0, deduplicated: 0, expired: 0, integrityFailures: 0, quotaRefusals: 0, writeFailures: 0, removedForSpace: 0 };
  private objects: number;
  private bytes: number;

  constructor(options: EvidenceArchiveOptions) {
    if (!options.root || !Number.isFinite(options.quotaBytes) || options.quotaBytes <= 0) throw new Error("EVIDENCE_ARCHIVE_CONFIG_INVALID");
    if (!Number.isInteger(options.retentionDays) || options.retentionDays < 1 || options.retentionDays > 365) throw new Error("EVIDENCE_ARCHIVE_CONFIG_INVALID");
    this.root = options.root;
    this.quotaBytes = options.quotaBytes;
    this.retentionDays = options.retentionDays;
    this.retentionMs = options.retentionDays * 86_400_000;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((line) => console.log(line));
    for (const dir of ["objects", "urls", "manifest"]) mkdirSync(join(this.root, dir), { recursive: true, mode: 0o700 });
    const usage = storedBytes(this.root);
    this.objects = usage.objects;
    this.bytes = usage.bytes;
  }

  private urlPath(url: string) { const key = sha256(url); return join(this.root, "urls", shard(key), `${key}.json`); }
  private objectPath(digest: string) { return join(this.root, "objects", shard(digest), `${digest}.json.gz`); }

  /** Reads and verifies one object; null on absence or any integrity failure. */
  readObject(digest: string): Payload | null {
    if (!HEX64.test(digest)) return null;
    const path = this.objectPath(digest);
    if (!existsSync(path)) return null;
    try {
      const text = gunzipSync(readFileSync(path)).toString("utf8");
      if (sha256(text) !== digest) { this.counters.integrityFailures += 1; return null; }
      return JSON.parse(text) as Payload;
    } catch {
      this.counters.integrityFailures += 1;
      return null;
    }
  }

  async get(url: string): Promise<CachedDocument | null> {
    const path = this.urlPath(url);
    if (!existsSync(path)) { this.counters.misses += 1; return null; }
    let record: UrlRecord;
    try { record = JSON.parse(readFileSync(path, "utf8")) as UrlRecord; } catch { this.counters.integrityFailures += 1; return null; }
    if (record.url !== url || !HEX64.test(record.objectDigest)) { this.counters.integrityFailures += 1; return null; }
    if (this.now().getTime() - Date.parse(record.archivedAt) > this.retentionMs) { this.counters.expired += 1; return null; }
    const payload = this.readObject(record.objectDigest);
    if (!payload) { this.counters.misses += 1; return null; }
    this.counters.hits += 1;
    return {
      url: record.url, body: payload.body, contentType: record.contentType, bytes: record.bytes, sourceHash: record.sourceHash,
      observedAt: record.observedAt, ...(record.kind ? { kind: record.kind } : {}), ...(payload.pdfPages ? { pdfPages: payload.pdfPages } : {}),
      ...(payload.derivedMarkup !== undefined ? { derivedMarkup: payload.derivedMarkup } : {}), ...(payload.shellSignals ? { shellSignals: payload.shellSignals } : {}),
      etag: record.etag, lastModified: record.lastModified,
      ...(record.retrieval === "RENDERED" ? { archivedRetrieval: "RENDERED" as const } : {}),
    };
  }

  /**
   * A cache that only keeps: every lookup misses, so the caller always reads the live page. `keep` stores each
   * final document again as the decision saw it (added hydration text, a render that ended on another address).
   */
  writeOnly(): DocumentCache {
    return {
      get: async () => null,
      set: (document) => this.set(document),
      keep: (document) => this.set({ ...document, etag: null, lastModified: null, ...(document.retrieval === "RENDERED" ? { archivedRetrieval: "RENDERED" as const } : {}) }),
    };
  }

  /** The kept page for one reading of one address, from the write log; null when it was not kept or has been removed. */
  findReading(url: string, sourceHash: string): CachedDocument | null {
    let plainReading: CachedDocument | null = null;
    const dir = join(this.root, "manifest");
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort().reverse()) {
      for (const line of readFileSync(join(dir, name), "utf8").split("\n").reverse()) {
        if (!line.includes(sourceHash)) continue;
        let r: ManifestLine;
        try { r = JSON.parse(line) as ManifestLine; } catch { continue; }
        if (r.url !== url || r.sourceHash !== sourceHash) continue;
        const payload = this.readObject(r.objectDigest);
        if (!payload) continue;
        const reading: CachedDocument = {
          url, body: payload.body, contentType: r.contentType ?? null, bytes: Buffer.byteLength(payload.body, "utf8"), sourceHash, observedAt: r.observedAt,
          ...(r.kind ? { kind: r.kind } : {}), ...(payload.pdfPages ? { pdfPages: payload.pdfPages } : {}),
          ...(payload.derivedMarkup !== undefined ? { derivedMarkup: payload.derivedMarkup } : {}), ...(payload.shellSignals ? { shellSignals: payload.shellSignals } : {}),
          etag: null, lastModified: null, retrieval: r.retrieval ?? "STATIC",
        };
        // The same page may also be kept without its added page data (research lane); a visit decided with it.
        if (reading.derivedMarkup !== undefined) return reading;
        plainReading ??= reading;
      }
    }
    return plainReading;
  }

  /**
   * Removes the longest-unread pages until `needed` more bytes fit, following the write log from its oldest line, so
   * the cost follows what is removed and not what was ever written: the place reached is kept on disk. Sizes are
   * re-read first, because the nightly prune runs in another process.
   */
  private makeRoom(needed: number): void {
    const usage = storedBytes(this.root);
    this.objects = usage.objects;
    this.bytes = usage.bytes;
    if (this.bytes + needed <= this.quotaBytes || needed > this.quotaBytes) return;
    const target = Math.min(this.quotaBytes - needed, Math.floor(this.quotaBytes * EVICT_TO));
    const dir = join(this.root, "manifest");
    const cursorPath = join(this.root, "evict-cursor.json");
    let cursor = { file: "", line: 0 };
    try { cursor = JSON.parse(readFileSync(cursorPath, "utf8")) as typeof cursor; } catch { /* first removal: from the oldest line */ }
    let objectsRemoved = 0, bytesRemoved = 0;
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl") && n >= cursor.file).sort()) {
      if (this.bytes <= target) break;
      const lines = readFileSync(join(dir, name), "utf8").split("\n");
      let index = name === cursor.file ? cursor.line : 0;
      for (; index < lines.length && this.bytes > target; index += 1) {
        let r: ManifestLine;
        try { r = JSON.parse(lines[index]!) as ManifestLine; } catch { continue; }
        const path = this.objectPath(r.objectDigest);
        let info;
        try { info = statSync(path); } catch { continue; }
        // Read again since this line: its later line decides.
        if (info.mtimeMs > Date.parse(r.archivedAt) + 1_000) continue;
        unlinkSync(path);
        this.bytes -= info.size;
        this.objects -= 1;
        objectsRemoved += 1;
        bytesRemoved += info.size;
        try {
          const urlPath = this.urlPath(r.url);
          if ((JSON.parse(readFileSync(urlPath, "utf8")) as UrlRecord).objectDigest === r.objectDigest) unlinkSync(urlPath);
        } catch { /* no record, or already replaced */ }
      }
      // The last split piece is the empty end of the file; lines appended later start there.
      cursor = { file: name, line: Math.min(index, lines.length - 1) };
    }
    atomicWrite(cursorPath, JSON.stringify(cursor));
    this.counters.removedForSpace += objectsRemoved;
    this.log(JSON.stringify({ event: "evidence_archive_removed", reason: "QUOTA", objectsRemoved, bytesRemoved }));
  }

  async set(document: CachedDocument): Promise<void> {
    try {
      const text = canonicalPayload(document);
      const objectDigest = sha256(text);
      const objectPath = this.objectPath(objectDigest);
      const deduplicated = existsSync(objectPath);
      let stored = 0;
      if (!deduplicated) {
        const gz = gzipSync(Buffer.from(text, "utf8"));
        if (this.bytes + gz.length > this.quotaBytes) this.makeRoom(gz.length);
        if (this.bytes + gz.length > this.quotaBytes) { this.counters.quotaRefusals += 1; return; }
        mkdirSync(join(this.root, "objects", shard(objectDigest)), { recursive: true, mode: 0o700 });
        atomicWrite(objectPath, gz);
        stored = gz.length;
        this.objects += 1;
        this.bytes += stored;
      }
      const archivedAt = this.now().toISOString();
      if (deduplicated) this.counters.deduplicated += 1;
      utimesSync(objectPath, new Date(archivedAt), new Date(archivedAt));
      const retrieval: "STATIC" | "RENDERED" = document.archivedRetrieval === "RENDERED" ? "RENDERED" : "STATIC";
      const record: UrlRecord = {
        v: EVIDENCE_ARCHIVE_VERSION, url: document.url, objectDigest, sourceHash: document.sourceHash, observedAt: document.observedAt, archivedAt,
        contentType: document.contentType, bytes: document.bytes, kind: document.kind ?? null, etag: document.etag ?? null, lastModified: document.lastModified ?? null,
        retrieval,
      };
      const urlKey = sha256(document.url);
      mkdirSync(join(this.root, "urls", shard(urlKey)), { recursive: true, mode: 0o700 });
      atomicWrite(this.urlPath(document.url), JSON.stringify(record));
      appendFileSync(join(this.root, "manifest", `${archivedAt.slice(0, 10)}.jsonl`),
        `${JSON.stringify({ v: EVIDENCE_ARCHIVE_VERSION, archivedAt, urlKey, url: document.url, objectDigest, sourceHash: document.sourceHash, observedAt: document.observedAt, bytesStored: stored, deduplicated, retrieval, kind: document.kind ?? null, contentType: document.contentType })}\n`,
        { mode: 0o600 });
      this.counters.writes += 1;
      if (retrieval === "RENDERED") this.counters.renderedWrites += 1;
    } catch {
      this.counters.writeFailures += 1;
    }
  }

  stats(): EvidenceArchiveStats {
    return { enabled: true, objects: this.objects, bytesStored: this.bytes, quotaBytes: this.quotaBytes, retentionDays: this.retentionDays, ...this.counters };
  }
}

/** Re-hashes every object; returns counts and the digests that fail. Used by the SA backup/restore proof. */
export function verifyEvidenceArchive(root: string): { objects: number; verified: number; failed: string[]; urlRecords: number; danglingUrlRecords: number } {
  const archive = new FileEvidenceArchive({ root, quotaBytes: Number.MAX_SAFE_INTEGER, retentionDays: 365 });
  const failed: string[] = [];
  let objects = 0, verified = 0, urlRecords = 0, dangling = 0;
  const objectsDir = join(root, "objects");
  for (const s of readdirSync(objectsDir)) for (const name of readdirSync(join(objectsDir, s))) {
    if (!name.endsWith(".json.gz")) continue;
    objects += 1;
    const digest = name.slice(0, -".json.gz".length);
    if (archive.readObject(digest)) verified += 1; else failed.push(digest);
  }
  const urlsDir = join(root, "urls");
  for (const s of readdirSync(urlsDir)) for (const name of readdirSync(join(urlsDir, s))) {
    if (!name.endsWith(".json")) continue;
    urlRecords += 1;
    try {
      const record = JSON.parse(readFileSync(join(urlsDir, s, name), "utf8")) as UrlRecord;
      if (!existsSync(join(objectsDir, shard(record.objectDigest), `${record.objectDigest}.json.gz`))) dangling += 1;
    } catch { dangling += 1; }
  }
  return { objects, verified, failed, urlRecords, danglingUrlRecords: dangling };
}

type ManifestLine = { url: string; objectDigest: string; sourceHash: string; observedAt: string; archivedAt: string; retrieval?: "STATIC" | "RENDERED"; kind?: CachedDocument["kind"] | null; contentType?: string | null };

function removeUrlRecords(root: string, drop: (record: UrlRecord) => boolean, keep?: Set<string>): number {
  let removed = 0;
  const urlsDir = join(root, "urls");
  for (const s of readdirSync(urlsDir)) for (const name of readdirSync(join(urlsDir, s))) {
    if (!name.endsWith(".json")) continue;
    const path = join(urlsDir, s, name);
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as UrlRecord;
      if (drop(record)) { unlinkSync(path); removed += 1; } else keep?.add(record.objectDigest);
    } catch { /* unreadable records are left for verify to report */ }
  }
  return removed;
}

/** Removes URL records archived before the retention cut-off, then pages read by nothing since the cut-off. The write log stays. */
export function pruneEvidenceArchive(root: string, retentionDays: number, now = new Date()): { urlRecordsRemoved: number; urlRecordsWithoutPage: number; objectsRemoved: number; bytesRemoved: number } {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error("EVIDENCE_ARCHIVE_CONFIG_INVALID");
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  const live = new Set<string>();
  let objectsRemoved = 0, bytesRemoved = 0;
  const urlRecordsRemoved = removeUrlRecords(root, (record) => Date.parse(record.archivedAt) < cutoff, live);
  // Earlier readings of an address are only in the write log: keep those still inside retention.
  const manifestDir = join(root, "manifest");
  for (const name of existsSync(manifestDir) ? readdirSync(manifestDir) : []) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(manifestDir, name);
    if (Date.parse(name.slice(0, 10)) + 86_400_000 <= cutoff) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      try { const r = JSON.parse(line) as ManifestLine; if (Date.parse(r.archivedAt) >= cutoff) live.add(r.objectDigest); } catch { /* blank or partial line */ }
    }
  }
  const objectsDir = join(root, "objects");
  for (const s of readdirSync(objectsDir)) for (const name of readdirSync(join(objectsDir, s))) {
    if (!name.endsWith(".json.gz")) continue;
    const digest = name.slice(0, -".json.gz".length);
    if (live.has(digest)) continue;
    const path = join(objectsDir, s, name);
    bytesRemoved += statSync(path).size;
    unlinkSync(path);
    objectsRemoved += 1;
  }
  // Two addresses can share one stored page; removing it for space clears only one of their records.
  const urlRecordsWithoutPage = removeUrlRecords(root, (record) => !existsSync(join(objectsDir, shard(record.objectDigest), `${record.objectDigest}.json.gz`)));
  return { urlRecordsRemoved, urlRecordsWithoutPage, objectsRemoved, bytesRemoved };
}

/** Archive configuration from the SA service environment; null (off) unless AIRE_EVIDENCE_ARCHIVE_DIR is set. */
export function evidenceArchiveFromEnv(env: Readonly<Record<string, string | undefined>>): FileEvidenceArchive | null {
  const root = env.AIRE_EVIDENCE_ARCHIVE_DIR?.trim();
  if (!root) return null;
  const quotaMb = Number(env.AIRE_EVIDENCE_ARCHIVE_QUOTA_MB?.trim() || 10_240);
  const retentionDays = Number(env.AIRE_EVIDENCE_ARCHIVE_RETENTION_DAYS?.trim() || 30);
  if (!Number.isInteger(quotaMb) || quotaMb < 1 || quotaMb > 102_400) throw new Error("EVIDENCE_ARCHIVE_CONFIG_INVALID");
  return new FileEvidenceArchive({ root, quotaBytes: quotaMb * 1_048_576, retentionDays });
}
