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

test("Ticketmaster policy matches the Last Train Home production values and is never publishable", () => {
  assert.deepEqual([TICKETMASTER_POLICY.maxStalenessHours, TICKETMASTER_POLICY.retentionDaysAfterEvent, TICKETMASTER_POLICY.removalSlaHours], [12, 0, 24]);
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

test("retention: past provider-only events are counted then removed, future and first-party evidence are kept, mixed events lose only provider evidence", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const store = new DiscoveryStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  await store.recordEvent(payload("past", "2026-12-10", "PROVIDER", "TICKETMASTER"));
  await store.recordEvent(payload("cancelled", "2026-12-11", "PROVIDER", "TICKETMASTER", { status: "CANCELLED", keys: ["occ:venue-c:2026-12-11:act-c", "ext:ticketmaster:event:zfix-c"], fingerprint: "fp-cancelled-0123456789abc", externalId: "ZFIX-c" }));
  await store.recordEvent(payload("future", "2027-02-01", "PROVIDER", "TICKETMASTER"));
  await store.recordEvent(payload("fp", "2026-12-12", "FIRST_PARTY", "PUBLIC_WEB"));
  // Mixed: the same occurrence seen by the provider and the venue's own site.
  await store.recordEvent(payload("mixed", "2026-12-09", "PROVIDER", "TICKETMASTER"));
  await store.recordEvent({ ...payload("mixed", "2026-12-09", "FIRST_PARTY", "PUBLIC_WEB"), keys: ["occ:venue-mixed:2026-12-09:act-mixed"] });
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event"))[0].n, 5);

  const result = await store.applyProviderRetention(new Date("2026-12-20T12:00:00Z"));
  assert.deepEqual(result, { removedEvents: 2, strippedMixedEvents: 1 });
  const left = await rows(db, "select title, providers from aire_discovery_event order by title");
  assert.deepEqual(left.map((r) => r.title), ["Fixture fp", "Fixture future", "Fixture mixed"]);
  assert.deepEqual(left.find((r) => r.title === "Fixture mixed").providers, ["PUBLIC_WEB"]);
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event_evidence where provider = 'TICKETMASTER' and local_date < '2026-12-20'"))[0].n, 0);
  const stat = await rows(db, "select period_month::text m, events, cancelled from aire_discovery_event_stat");
  assert.deepEqual(stat, [{ m: "2026-12-01", events: 2, cancelled: 1 }]);
  // The statistics table holds counts only: no content columns exist.
  const cols = (await rows(db, "select column_name from information_schema.columns where table_name = 'aire_discovery_event_stat'")).map((r) => r.column_name).sort();
  assert.deepEqual(cols, ["cancelled", "events", "market", "period_month", "provider", "scope_key", "updated_at"]);
  // Idempotent.
  assert.deepEqual(await store.applyProviderRetention(new Date("2026-12-20T12:00:00Z")), { removedEvents: 0, strippedMixedEvents: 0 });
});

test("removal on request deletes one provider record and its edges; invalid or non-service callers are refused", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  const store = new DiscoveryStore(sqlRpc((sql, params) => db.query(sql, params) as any));
  await store.recordEvent(payload("rm", "2027-03-01", "PROVIDER", "TICKETMASTER"));
  assert.deepEqual(await store.removeProviderRecord("TICKETMASTER", "ZFIX-rm", "Organiser removal request"), { removedEvidence: 1, removedEvents: 1 });
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event"))[0].n, 0);
  assert.equal((await rows(db, "select count(*)::int n from aire_discovery_event_key"))[0].n, 0);
  await assert.rejects(() => store.removeProviderRecord("TICKETMASTER", "ZFIX-rm", "short"), /AIRE_PROVIDER_REMOVAL_INVALID/);
  await db.query("select set_config('app.preview_role','authenticated',false)");
  await assert.rejects(() => store.applyProviderRetention(), /SERVICE_ROLE_REQUIRED/);
});
