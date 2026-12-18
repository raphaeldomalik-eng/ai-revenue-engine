import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handleDiscoveryRowsRequest, type DiscoveryRowRecord, type DiscoveryRowsReader } from "../src/nexus/chartmetric/discovery-rows-read.ts";

const SECRET = "p".repeat(40), NOW = Date.parse("2026-12-18T12:00:00.000Z");
const env = { AIRE_CHARTMETRIC_PI_HMAC_SECRET: SECRET, AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET: "n".repeat(40) };
const sign = (secret: string, ts = String(Math.floor(NOW / 1000))) => ({ "x-nexus-timestamp": ts, "x-nexus-signature": `sha256=${createHmac("sha256", secret).update(`${ts}.`).digest("hex")}` });
const rows: DiscoveryRowRecord[] = Array.from({ length: 5 }, (_, i) => ({ cm_artist: String(100 + i), name: `A${i}`, profile: "DEVELOPING", genre_slug: "punk", row_offset: 0, position: i, observed_at: "2026-12-18T05:22:11.152+00:00", new_artist: true, provider_row: { career_status: { stage: "developing" } } }));
const reader: DiscoveryRowsReader = {
  run: async (k) => (k === "mi16-weekly:2026-12-14" ? { runKey: k, creditsCharged: 50, receipt: { readSummary: { rowsTotal: 5, uniqueArtists: 5, pages: 1, coverageCells: [{ profile: "DEVELOPING", genre_slug: "punk", pagesUsed: 1, exhausted: true }], observedFrom: "a", observedTo: "b" }, returningIds: ["100"] } } : null),
  rows: async (_k, o, l) => rows.slice(o, o + l),
};
const call = (qs: string, headers: Record<string, string>) => handleDiscoveryRowsRequest(new Request(`https://x.test/api?${qs}`, { headers }), { env, reader, now: () => NOW });

test("PI reads the contract envelope; receipt on every page, returningIds only on the first", async () => {
  const first = await call("run=mi16-weekly:2026-12-14&limit=2", sign(SECRET));
  assert.equal(first.status, 200);
  const a = await first.json() as any;
  assert.equal(a.contract, "chartmetric-discovery-rows/1");
  assert.equal(a.scope, "private_research");
  assert.deepEqual(a.run.receipt.returningIds, ["100"]);
  assert.equal(a.run.receipt.credits, 50);
  assert.equal(a.rows.length, 2);
  assert.ok(a.nextCursor);
  const second = await (await call(`run=mi16-weekly:2026-12-14&limit=2&cursor=${a.nextCursor}`, sign(SECRET))).json() as any;
  assert.equal(second.run.receipt.returningIds, undefined);
  assert.equal(second.run.receipt.rowsTotal, 5);
  assert.equal(second.rows[0].cm_artist, "102");
  const last = await (await call(`run=mi16-weekly:2026-12-14&limit=2&cursor=${second.nextCursor}`, sign(SECRET))).json() as any;
  assert.equal(last.nextCursor, null);
});

test("only PI's signature reads; unknown run is 404; bad cursor 400; no secrets in the body", async () => {
  assert.equal((await call("run=mi16-weekly:2026-12-14", {})).status, 401);
  assert.equal((await call("run=mi16-weekly:2026-12-14", sign("w".repeat(40)))).status, 401);
  assert.equal((await call("run=mi16-weekly:2026-12-14", sign("n".repeat(40)))).status, 403);
  assert.equal((await call("run=mi16-weekly:2026-12-21", sign(SECRET))).status, 404);
  assert.equal((await call("run=other", sign(SECRET))).status, 404);
  assert.equal((await call("run=mi16-weekly:2026-12-14&cursor=!!", sign(SECRET))).status, 400);
  const body = JSON.stringify(await (await call("run=mi16-weekly:2026-12-14", sign(SECRET))).json());
  assert.ok(!body.includes(SECRET));
});
