import assert from "node:assert/strict";
import test from "node:test";
import { extractIndustryMentions } from "../src/industry/extract.ts";
import { listedPage, type StoredListing } from "../src/industry/listed-read.ts";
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
  const undated = source(); delete undated.listedReadAt;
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
