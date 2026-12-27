import assert from "node:assert/strict";
import test from "node:test";
import { extractIndustryMentions } from "../src/industry/extract.ts";
import { listedPage, type StoredListing } from "../src/industry/listed-read.ts";
import { supabaseListedReader } from "../src/industry/listed-store.ts";
import { CATALOGUE_READ_REQUEST, handleCatalogueReadRequest } from "../src/industry/nexus-read.ts";
import { buildNexusEnvelope } from "../src/nexus/transport.ts";

const ACTS = ["The Paper Lanterns", "Marsh Harrier", "Ada Quay", "Tin Orchard", "Salt Road Choir", "Night Ferry"];
const slug = (name: string) => name.toLowerCase().replaceAll(" ", "-");
const roster = `<html><body><main><h1>Our Roster</h1><ul>${ACTS.map((act) => `<li><a href="/roster/${slug(act)}"><h3>${act}</h3></a></li>`).join("")}</ul></main></body></html>`;
const source = () => extractIndustryMentions({
  documents: [{ url: "https://harbourpine.example/roster", status: 200, contentType: "text/html", body: roster } as never],
  source: { subjectKey: "domain:harbourpine.example", entityType: "ORGANISATION", label: "Harbour Pine Agency", sourceUrl: "https://harbourpine.example/", locality: null },
  result: { eventCandidates: [], publicContacts: [] }, resultRef: "fixture:listed", observedAt: "2026-12-04T10:00:00.000Z",
}).source;

test("a source's list is served whole, with stable ids, and only when it can be read", async () => {
  const stored: StoredListing[] = [{ source: source(), storedAt: "2026-12-04T10:00:00.000Z" }];
  const page = listedPage(stored, null, 100);
  assert.equal(page.total, 1);
  const list = page.items[0]!;
  assert.deepEqual([list.listType, list.source.key, list.source.name, list.pageUrl], ["roster", "harbourpine.example", "Harbour Pine Agency", "https://harbourpine.example/roster"]);
  assert.deepEqual([list.extractionVersion, list.complete, list.truncated, list.edition], ["listed-names@1", false, false, null]);
  assert.deepEqual(list.entries.map((entry) => entry.name).sort(), [...ACTS].sort());
  // Read again, unchanged: the same list id and entry keys. An act gone from a later read is simply not in that list.
  const again = listedPage([...stored, { source: source(), storedAt: "2026-12-10T10:00:00.000Z" }], null, 100).items[0]!;
  assert.equal(again.id, list.id);
  assert.deepEqual(again.entries.map((entry) => entry.key), list.entries.map((entry) => entry.key));
  assert.equal(listedPage(stored, null, 100).snapshot, page.snapshot);
  assert.equal(listedPage(stored, list.id, 100).items.length, 0);
  // Dated by when the pages were read: storing it again later does not move the date, and one without a read time is not served.
  assert.deepEqual([list.state, list.observedAt, again.observedAt], ["NAMES", "2026-12-04T10:00:00.000Z", "2026-12-04T10:00:00.000Z"]);
  const undated = source(); delete undated.listedPageReadAt;
  assert.equal(listedPage([{ source: undated, storedAt: "2026-12-10T10:00:00.000Z" }], null, 100).total, 0);

  const secret = "test-secret", now = Date.parse("2026-12-05T00:00:00.000Z");
  const ask = () => {
    const { body, timestamp, signature } = buildNexusEnvelope({ contractVersion: CATALOGUE_READ_REQUEST, originatingProduct: "prestige_nexus", dataScope: "SHARED_RESEARCH", section: "LISTED", after: null, limit: 100 }, secret, String(now / 1000));
    return new Request("https://aire.test/api/integrations/nexus/industry-catalogue", { method: "POST", body, headers: { "content-type": "application/json", "x-nexus-timestamp": timestamp, "x-nexus-signature": signature } });
  };
  const options = { enabled: true, secret, rpc: async () => ({}), now: () => now };
  assert.equal((await handleCatalogueReadRequest(ask(), options)).status, 422);
  let before = "";
  const served = await handleCatalogueReadRequest(ask(), { ...options, listed: async (storedBefore) => { before = storedBefore; return stored; } });
  assert.equal(served.status, 200);
  assert.equal(before, "2026-12-04T23:50:00.000Z");
  const answer = await served.json();
  assert.deepEqual([answer.section, answer.total, answer.nextAfter, answer.items.length], ["LISTED", 1, null, 1]);
});

test("a reused page keeps its first read date, a cut list says so, and www and a closing slash are one list", () => {
  const read = (url: string, body: string, pageReadAt?: string) => extractIndustryMentions({
    documents: [{ url, status: 200, contentType: "text/html", body, ...(pageReadAt ? { observedAt: pageReadAt } : {}) } as never],
    source: { subjectKey: "domain:harbourpine.example", entityType: "ORGANISATION", label: "Harbour Pine Agency", sourceUrl: "https://harbourpine.example/", locality: null },
    result: { eventCandidates: [], publicContacts: [] }, resultRef: "fixture:listed", observedAt: "2026-12-06T10:00:00.000Z",
  }).source;
  const newer = read("https://harbourpine.example/roster", roster, "2026-12-04T10:00:00.000Z");
  const reused = read("https://www.harbourpine.example/roster/", roster.replace("Tin Orchard", "Old Act"), "2026-12-01T10:00:00.000Z");
  const page = listedPage([{ source: newer, storedAt: "2026-12-04T10:00:00.000Z" }, { source: reused, storedAt: "2026-12-06T10:00:00.000Z" }], null, 100);
  assert.equal(page.total, 1);
  assert.equal(page.items[0]!.observedAt, "2026-12-04T10:00:00.000Z");
  assert.ok(page.items[0]!.entries.some((entry) => entry.name === "Tin Orchard"));
  const words = ["amber", "birch", "cedar", "delta", "ember", "flint", "grove", "heron", "iris", "juniper", "kestrel", "larch", "moss", "nettle", "onyx", "pebble", "quartz", "rowan", "sorrel", "thistle", "umber", "violet", "willow", "yarrow"];
  const many = words.flatMap((a) => words.map((b) => `${a} ${b}`));
  const big = `<html><body><main><h1>Our Roster</h1><ul>${many.map((act) => `<li><a href="/roster/${slug(act)}"><h3>${act}</h3></a></li>`).join("")}</ul></main></body></html>`;
  const cut = listedPage([{ source: read("https://harbourpine.example/roster", big), storedAt: "2026-12-06T10:00:00.000Z" }], null, 100).items[0]!;
  assert.deepEqual([cut.entries.length, cut.truncated], [500, true]);
});

test("the stored reader walks by key, one batch at a time", async () => {
  const all = Array.from({ length: 1_100 }, (_, i) => ({ result_ref: `r${String(i).padStart(5, "0")}`, created_at: "2026-12-04T10:00:00.000Z", source: i % 400 === 0 ? { listed: [] } : { roles: [] } }));
  const asked: string[] = [];
  const client = { from: () => { let after = "", size = 0; const query = { select: () => query, order: () => query, limit: (n: number) => { size = n; return query; }, gt: (_: string, v: string) => { after = v; return query; },
    then: (done: (value: unknown) => void) => { asked.push(after); done({ data: all.filter((row) => row.result_ref > after).slice(0, size), error: null }); } }; return query; } };
  const rows = await supabaseListedReader(client as never)("2026-12-05T00:00:00.000Z");
  assert.deepEqual([rows.length, asked.length], [3, 3]);
});
