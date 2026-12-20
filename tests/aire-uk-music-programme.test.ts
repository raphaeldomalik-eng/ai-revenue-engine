import test from "node:test";
import assert from "node:assert/strict";
import { createPreviewDatabase } from "../scripts/lead-preview/database.ts";
import { validateScope } from "../src/discovery/contracts.ts";
import { overlapsReservedLondon, TICKETMASTER_POLICY } from "../src/discovery/source-policy.ts";
import { DiscoveryStore } from "../src/discovery/store.ts";
import { programmeBudget, ukProgrammeScopes } from "../src/discovery/uk-programme.ts";
import { sqlRpc } from "../src/pipeline/store.ts";

const rows = async (db: any, sql: string) => (await db.query(sql)).rows as any[];

test("UK programme: every scope is valid, disabled, Ticketmaster-only, outside London and bounded", () => {
  const scopes = ukProgrammeScopes();
  assert.ok(scopes.length >= 15);
  for (const scope of scopes) {
    assert.equal(scope.enabled, false);
    assert.equal(scope.market, "GB");
    assert.deepEqual(scope.providers, ["TICKETMASTER"]);
    assert.ok(scope.maxProviderPages <= 5 && (scope.radiusKm ?? 0) <= 200);
    assert.equal(overlapsReservedLondon(scope), false, scope.scopeKey);
  }
  assert.equal(new Set(scopes.map((s) => s.scopeKey)).size, scopes.length);
  const budget = programmeBudget(scopes);
  assert.deepEqual(budget.londonOverlaps, []);
  assert.ok(budget.callsPerDay <= 60, `daily calls ${budget.callsPerDay}`);
  assert.equal(budget.maxEventsPerDay, budget.callsPerDay * 100);
});

test("London is reserved to Last Train Home: provider scopes over London are refused, other markets and first-party seeds are not", () => {
  const base = { scopeKey: "gb-test-area", label: "Test area", market: "GB", products: ["prestige_global"], providers: ["TICKETMASTER"] };
  assert.throws(() => validateScope({ ...base, locality: "London" }), /DISCOVERY_SCOPE_LONDON_RESERVED/);
  assert.throws(() => validateScope({ ...base, latitude: 51.5, longitude: -0.12, radiusKm: 10 }), /DISCOVERY_SCOPE_LONDON_RESERVED/);
  assert.throws(() => validateScope({ ...base, latitude: 51.7, longitude: -0.5, radiusKm: 25 }), /DISCOVERY_SCOPE_LONDON_RESERVED/);
  assert.doesNotThrow(() => validateScope({ ...base, latitude: 51.4545, longitude: -2.5879, radiusKm: 30 }));
  assert.doesNotThrow(() => validateScope({ ...base, providers: [], locality: "London", seeds: [] }));
  assert.doesNotThrow(() => validateScope({ ...base, market: "ZA", locality: "Johannesburg" }));
});

test("Ticketmaster policy encodes only evidenced obligations: removal requests, internal use, no automatic expiry", () => {
  assert.equal(TICKETMASTER_POLICY.removalRequestSlaHours, 24);
  assert.equal(TICKETMASTER_POLICY.evidencedRetentionLimitDays, null);
  assert.equal(TICKETMASTER_POLICY.automaticExpiry, false);
  assert.equal(TICKETMASTER_POLICY.publishable, false);
  assert.equal(TICKETMASTER_POLICY.usage, "INTERNAL_RESEARCH");
});
function payload(id: string, date: string, kind: "PROVIDER" | "FIRST_PARTY", provider: "TICKETMASTER" | "PUBLIC_WEB", extra: Record<string, unknown> = {}) {
  return {
    keys: [`occ:venue-${id}:${date}:act-${id}`, ...(provider === "TICKETMASTER" ? [`ext:ticketmaster:event:zfix-${id}`] : [])],
    fingerprint: `fp-${id}-${provider}-0123456789`, title: `Fixture ${id}`, localDate: date, status: "SCHEDULED",
    venueSubjectKey: `ext:ticketmaster:v-${id}`, venueLabel: `Venue ${id}`, locality: "Leeds", market: "GB", scopeKey: "uk-music-leeds-bradford",
    performers: [`Act ${id}`], sourceKind: kind, provider, externalId: provider === "TICKETMASTER" ? `ZFIX-${id}` : null,
    sourceUrl: "https://example.test/e", evidenceRef: `ref:${id}:${provider}`, observedAt: "2026-12-20T00:00:00Z", ticketUrl: "https://tickets.example/e", ...extra,
  };
}

test("past events are kept: no automatic deletion exists, and no retention objects are created", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const store = new DiscoveryStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  await store.recordEvent(payload("past", "2020-01-10", "PROVIDER", "TICKETMASTER"));
  await store.recordEvent(payload("fp", "2020-01-12", "FIRST_PARTY", "PUBLIC_WEB"));
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event"))[0].n, 2);
  assert.equal((await rows(db, "select count(*)::int n from pg_proc where proname = 'aire_discovery_apply_provider_retention'"))[0].n, 0);
  assert.equal((await rows(db, "select count(*)::int n from information_schema.tables where table_name = 'aire_discovery_event_stat'"))[0].n, 0);
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event_evidence where provider = 'TICKETMASTER'"))[0].n, 1);
});

test("removal request: provider-only event goes, a mixed event keeps its other-source evidence; invalid or non-service callers refused", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const store = new DiscoveryStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  await store.recordEvent(payload("rm", "2027-03-01", "PROVIDER", "TICKETMASTER"));
  assert.deepEqual(await store.removeProviderRecord("TICKETMASTER", "ZFIX-rm", "Organiser removal request"), { removedEvidence: 1, removedEvents: 1 });
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event"))[0].n, 0);
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event_key"))[0].n, 0);
  // Mixed: the venue's own evidence for the same occurrence survives a Ticketmaster removal.
  await store.recordEvent(payload("mx", "2026-12-09", "PROVIDER", "TICKETMASTER"));
  await store.recordEvent({ ...payload("mx", "2026-12-09", "FIRST_PARTY", "PUBLIC_WEB"), keys: ["occ:venue-mx:2026-12-09:act-mx"] });
  const entityEdges = "select count(*)::int n from aire_discovery_relationship where from_type not in ('EVENT','PROVIDER_RECORD') and to_type <> 'EVENT'";
  const edgesBefore = (await rows(db, entityEdges))[0].n;
  await store.removeProviderRecord("TICKETMASTER", "ZFIX-mx", "Organiser removal request");
  // Artist/venue relationships are persistent entities' edges: a removal request never touches them.
  assert.equal((await rows(db, entityEdges))[0].n, edgesBefore);
  const left = await rows(db, "select title, providers, ticket_url from aire_discovery_event");
  assert.equal(left.length, 1);
  assert.deepEqual(left[0].providers, ["PUBLIC_WEB"]);
  assert.equal(left[0].ticket_url, null);
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event_evidence where provider = 'PUBLIC_WEB'"))[0].n, 1);
  await assert.rejects(() => store.removeProviderRecord("TICKETMASTER", "ZFIX-rm", "short"), /AIRE_PROVIDER_REMOVAL_INVALID/);
  await db.query("select set_config('app.preview_role','authenticated',false)");
  await assert.rejects(() => store.removeProviderRecord("TICKETMASTER", "ZFIX-mx", "Organiser removal request"), /SERVICE_ROLE_REQUIRED/);
});