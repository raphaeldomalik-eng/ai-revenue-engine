import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPreviewDatabase } from "../scripts/lead-preview/database.ts";
import type { PGlite } from "@electric-sql/pglite";
import { DiscoveryStore } from "../src/discovery/store.ts";
import { normaliseFirstPartyEvents } from "../src/discovery/first-party.ts";
import { mapTicketmasterEvent } from "../src/discovery/ticketmaster.ts";
import { registerEvents } from "../src/discovery/register.ts";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";
import { PipelineStore, sqlRpc } from "../src/pipeline/store.ts";

const MIGRATION = "supabase/migrations/20261223090000_aire_event_venue_country_code.sql";
const ROLLBACK = "release/rollback/venue-country-code-rollback.sql";

async function service(database: PGlite) {
  await database.query("select set_config('app.preview_role','service_role',false), set_config('app.preview_user','',false)");
}
let n = 0;
function payload(overrides: Record<string, unknown>) {
  n += 1;
  return {
    keys: [`occurrence:${n}`], fingerprint: `fingerprint-padding-${n}`, title: `Gig ${n}`, localDate: "2027-03-05", startAt: "2027-03-05T20:00:00Z", status: "SCHEDULED",
    venueLabel: "Stage", locality: "Galway", market: "GB", sourceKind: "FIRST_PARTY", provider: null, evidenceRef: `ref-${n}`,
    observedAt: "2026-12-23T10:00:00Z", ...overrides,
  };
}
const record = async (database: PGlite, body: Record<string, unknown>) =>
  (await database.query<{ r: any }>("select public.aire_discovery_record_event($1::jsonb) r", [JSON.stringify(body)])).rows[0]!.r;
const events_ = async (database: PGlite) => {
  const page = (await database.query<{ r: any }>("select public.aire_industry_nexus_catalogue($1::jsonb) r", [JSON.stringify({ section: "EVENTS", limit: 100 })])).rows[0]!.r;
  return new Map<string, any>(page.items.map((item: any) => [item.title, item]));
};

test("country flows from the recorder to the catalogue, and the code works both before and after the migration", async () => {
  const database = await createPreviewDatabase();
  await service(database);

  // BEFORE: the preview database already carries the migration, so roll it back to the live Production definitions first.
  await database.exec(await readFile(ROLLBACK, "utf8"));
  // The old function ignores the key, the catalogue has no such field, and nothing breaks.
  await record(database, payload({ title: "Old row", venueCountryCode: "IE", keys: ["occurrence:old"], fingerprint: "fingerprint-old-row" }));
  let before = await events_(database);
  assert.equal(before.get("Old row").market, "GB");
  assert.ok(!("venueCountryCode" in before.get("Old row")));

  await database.exec(await readFile(MIGRATION, "utf8"));

  // AFTER: existing rows are not backfilled; unknown is null, and market is untouched.
  let after = await events_(database);
  assert.equal(after.get("Old row").venueCountryCode, null);
  assert.equal(after.get("Old row").market, "GB");

  // Galway = IE, unknown = null, a malformed value is unknown, not stored.
  await record(database, payload({ title: "Galway gig", venueCountryCode: "IE" }));
  await record(database, payload({ title: "Unknown gig", fingerprint: "fingerprint-unknown-gig" }));
  await record(database, payload({ title: "Bad value", venueCountryCode: "Ireland" }));
  await record(database, payload({ title: "Lower case", venueCountryCode: "ie" }));
  after = await events_(database);
  assert.equal(after.get("Galway gig").venueCountryCode, "IE");
  assert.equal(after.get("Galway gig").market, "GB", "market stays as sent");
  assert.equal(after.get("Unknown gig").venueCountryCode, null);
  assert.equal(after.get("Bad value").venueCountryCode, null);
  assert.equal(after.get("Lower case").venueCountryCode, "IE");

  // A matched event keeps a stored value, fills a null, and records a conflict when two sources differ.
  const base = await record(database, payload({ title: "Matched", keys: ["occurrence:m"], fingerprint: "fingerprint-matched-1", venueCountryCode: "IE" }));
  const same = await record(database, payload({ title: "Matched", keys: ["occurrence:m"], fingerprint: "fingerprint-matched-2", venueCountryCode: "IE", sourceKind: "PROVIDER", provider: "TICKETMASTER" }));
  assert.equal(same.outcome, "MATCHED");
  assert.deepEqual(same.conflicts, []);
  const clash = await record(database, payload({ title: "Matched", keys: ["occurrence:m"], fingerprint: "fingerprint-matched-3", venueCountryCode: "GB", sourceKind: "PROVIDER", provider: "TICKETMASTER" }));
  assert.equal(clash.reviewState, "CONFLICT");
  assert.equal(clash.conflicts[0].code, "COUNTRY_MISMATCH");
  assert.equal(base.eventId, clash.eventId);
  after = await events_(database);
  assert.equal(after.get("Matched").venueCountryCode, "IE", "the stored value is kept");

  await record(database, payload({ title: "Fill me", keys: ["occurrence:f"], fingerprint: "fingerprint-fill-1" }));
  await record(database, payload({ title: "Fill me", keys: ["occurrence:f"], fingerprint: "fingerprint-fill-2", venueCountryCode: "IE", sourceKind: "PROVIDER", provider: "TICKETMASTER" }));
  assert.equal((await events_(database)).get("Fill me").venueCountryCode, "IE");

  // Same evidence seen again with a country fills a null as well (the reuse path), and changes the snapshot.
  const snapshot = async () => (await database.query<{ r: any }>("select public.aire_industry_nexus_catalogue($1::jsonb) r", [JSON.stringify({ section: "EVENTS" })])).rows[0]!.r.snapshot;
  const s1 = await snapshot();
  const reused = await record(database, payload({ title: "Unknown gig", keys: ["occurrence:u"], fingerprint: "fingerprint-unknown-gig", venueCountryCode: "FR" }));
  assert.equal(reused.outcome, "EVIDENCE_REUSED");
  assert.equal((await events_(database)).get("Unknown gig").venueCountryCode, "FR");
  assert.notEqual(await snapshot(), s1);
});

test("the rollback restores the previous behaviour and drops the column", async () => {
  const database = await createPreviewDatabase();
  await service(database);
  await record(database, payload({ title: "Galway gig", venueCountryCode: "IE" }));
  assert.equal((await events_(database)).get("Galway gig").venueCountryCode, "IE");
  await database.exec(await readFile(ROLLBACK, "utf8"));
  const item = (await events_(database)).get("Galway gig");
  assert.ok(!("venueCountryCode" in item));
  assert.equal(item.market, "GB");
  const columns = await database.query("select 1 from information_schema.columns where table_name='aire_discovery_event' and column_name='venue_country_code'");
  assert.equal(columns.rows.length, 0);
  await record(database, payload({ title: "After rollback", venueCountryCode: "IE" }));
});

test("page to catalogue: Galway = IE, unknown = null, never the scope market", async () => {
  const database = await createPreviewDatabase();
  await service(database);
  const rpc = sqlRpc((sql, params) => database.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const discovery = new DiscoveryStore(rpc);
  const ld = (event: Record<string, unknown>) => `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "MusicEvent", ...event })}</script>`;
  const body = ld({ name: "Folk Night", url: "https://hall.example/folk", startDate: "2027-03-05T20:00:00+00:00", location: { name: "Westside Cowboy, Galway, Ireland" } })
    + ld({ name: "Open Room", url: "https://hall.example/open", startDate: "2027-03-06T20:00:00+00:00", location: { name: "The Open Room" } });
  const document = { url: "https://hall.example/gigs", body, contentType: "text/html", bytes: body.length, sourceHash: "h".repeat(64), observedAt: "2026-12-23T10:00:00Z", kind: "HTML" as const };
  const extracted = extractFromFetchedDocuments([document], ["EVENTS"]);
  const context = { originatingProduct: "prestige_nexus" as const, scopeKey: null, market: "GB", workItemId: null, resultRef: "nexus_executor_results:country", sourceSubject: null };
  const { events } = normaliseFirstPartyEvents({ eventCandidates: extracted.eventCandidates } as never, context, "Europe/London");
  const tm = mapTicketmasterEvent({
    id: "tm1", name: "Provider Show", url: "https://www.ticketmaster.co.uk/tm1", dates: { start: { localDate: "2027-03-07", dateTime: "2027-03-07T20:00:00Z" } },
    _embedded: { venues: [{ id: "v1", name: "Dublin Hall", city: { name: "Dublin" }, country: { countryCode: "IE" } }] },
  } as never, { market: "GB" }, "2026-12-23T10:00:00Z")!;
  const registered = await registerEvents({ store, discovery, events: [...events, tm], context, expansion: null });
  assert.equal(registered.created, 3);
  const items = await events_(database);
  assert.equal(items.get("Folk Night").venueCountryCode, "IE");
  assert.equal(items.get("Open Room").venueCountryCode, null);
  assert.equal(items.get("Provider Show").venueCountryCode, "IE");
  // market is untouched: the sender's value, which is the scope market when the country is unknown.
  assert.deepEqual([items.get("Folk Night").market, items.get("Open Room").market, items.get("Provider Show").market], ["IE", "GB", "IE"]);
});