// Recurring Music Discovery programme (Prestige-Nexus#137): bounded, idempotent, new versus repeat, hard cap 40.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  DISCOVERY_PROGRAMME_GENRES,
  DISCOVERY_PROGRAMME_HARD_CAP,
  DISCOVERY_PROGRAMME_PLANS,
  DISCOVERY_PROGRAMME_TOKEN_EXCHANGE_RESERVE,
  isDiscoveryProgrammePlan,
  planDiscoveryRun,
  runDiscoveryProgramme,
  type DiscoveryProgrammeReceipt,
  type DiscoveryProgrammeStore,
} from "../src/nexus/chartmetric/discovery-programme.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";

const at = (iso: string) => new Date(iso);

test("Week 1 is Group A with profiles E and G: 10 pages, 11 credits with the token reserve, no Britpop, nothing else", () => {
  assert.equal(DISCOVERY_PROGRAMME_HARD_CAP, 40);
  assert.equal(DISCOVERY_PROGRAMME_GENRES.length, 10, "Britpop has no verified classification and is not queried");
  assert.ok(!DISCOVERY_PROGRAMME_GENRES.some(([name]) => /brit/i.test(name)));
  assert.deepEqual(Object.keys(DISCOVERY_PROGRAMME_PLANS), ["pi-week-1"], "no later week exists before the joint gate");
  const plan = planDiscoveryRun({ plan: "pi-week-1", creditsAvailable: 40 });
  assert.equal(plan.length, 10);
  assert.equal(plan.length + DISCOVERY_PROGRAMME_TOKEN_EXCHANGE_RESERVE, 11);
  assert.deepEqual([...new Set(plan.map((q) => q.genre))].sort(), ["alternative", "alternative-rock", "indie-pop", "indie-rock", "punk"]);
  assert.deepEqual(plan.reduce<Record<string, number>>((acc, q) => ({ ...acc, [q.profile]: (acc[q.profile] ?? 0) + 1 }), {}), { E: 5, G: 5 });
  assert.ok(plan.every((q) => q.params.countryCode === "GB" && q.params.sortColumn === "monthly_diff_percent.sp_monthly_listeners" && q.params.sortOrderDesc));
  assert.ok(plan.filter((q) => q.profile === "E").every((q) => q.params.careerTrend === "explosive growth"));
  assert.ok(plan.filter((q) => q.profile === "G").every((q) => q.params.careerTrend === "growth"));
  const alt = plan.filter((q) => q.genre === "alternative");
  assert.ok(alt.length === 2 && alt.every((q) => q.params.tagId === "501132" && q.params.subTagId === undefined), "Alternative is the parent genre: tagId, never subTagId");
  assert.ok(plan.filter((q) => q.genre !== "alternative").every((q) => q.params.tagId === undefined && q.params.subTagId));
  assert.equal(planDiscoveryRun({ plan: "pi-week-1", creditsAvailable: 6 }).length, 5, "cut to the credits left, keeping the token reserve");
  assert.equal(planDiscoveryRun({ plan: "pi-week-1", creditsAvailable: 1 }).length, 0);
  assert.equal(isDiscoveryProgrammePlan("pi-week-2"), false);
  assert.equal(isDiscoveryProgrammePlan(undefined), false);
});
const sent: Array<Record<string, unknown>> = [];
const page = (offset: number): ChartmetricTransport => ({
  getJson: async (_path, params) => (sent.push({ ...params }), {
    ok: true,
    value: { obj: { total: 900, offset: Number(params?.offset), obj: Array.from({ length: 200 }, (_, i) => ({ cm_artist: 1000 + offset + (Number(params?.subTagId) % 7) * 150 + i, name: `Artist ${i}` })) } },
    rateLimit: { limit: null, remaining: null, resetAt: null },
    httpCalls: 1,
    authHttpCalls: 0,
  }),
  rateLimit: () => ({ limit: null, remaining: null, resetAt: null }),
});

function memoryProgramme(maxCredits = 40): DiscoveryProgrammeStore & { runs: DiscoveryProgrammeReceipt[]; seen: Set<string> } {
  const seen = new Set<string>();
  const pages = new Map<string, { newArtists: number; repeatArtists: number }>();
  const runs: DiscoveryProgrammeReceipt[] = [];
  return {
    runs, seen,
    openMonth: async () => ({ allowanceId: "music-discovery-2026-12", maxCredits, creditsConsumed: runs.reduce((sum, r) => sum + r.creditsCharged, 0), status: "EXISTS" as const }),
    observe: async (p) => {
      const key = `${p.runKey}:${p.queryId}`;
      if (pages.has(key)) return pages.get(key)!;
      let n = 0, r = 0;
      for (const row of p.rows) { const id = String((row as { cm_artist: number }).cm_artist); if (seen.has(id)) r += 1; else { seen.add(id); n += 1; } }
      pages.set(key, { newArtists: n, repeatArtists: r });
      return { newArtists: n, repeatArtists: r };
    },
    recordRun: async (summary) => { runs.push(summary); },
  };
}

test("a run spends its 10 pages once; running it again buys nothing and counts nothing twice; every row is tagged", async () => {
  const programme = memoryProgramme();
  const tagged: unknown[] = [];
  const observe = programme.observe;
  programme.observe = async (p) => { tagged.push({ runKey: p.runKey, profile: p.profile, genre: p.genreSlug, offset: p.offset, at: p.observedAt, kind: p.kind }); return observe(p); };
  const broker = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 40, validUntil: "2027-02-01T00:00:00.000Z" });
  const base = { store: broker, programme, plan: "pi-week-1" as const, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true" }, transport: page(0), now: () => Date.parse("2027-01-04T06:00:00Z") };
  sent.length = 0;
  const first = await runDiscoveryProgramme(base);
  assert.equal(first.creditsCharged, 10);
  assert.equal(first.requests, 10);
  assert.equal(first.tokenExchangeReserve, 1);
  assert.equal(first.stoppedBecause, "COMPLETE");
  assert.equal(first.runKey, "discovery-programme:pi-week-1:2027-01");
  assert.ok(first.newArtists > 0);
  assert.equal(first.newArtists + first.repeatArtists, 10 * 200);
  assert.ok(sent.every((q) => q.career_trend === "explosive growth" || q.career_trend === "growth"), "the provider receives career_trend");
  assert.ok(sent.every((q) => q.sortColumn === "monthly_diff_percent.sp_monthly_listeners" && q.sortOrderDesc === "true" && q.code2 === "GB" && q.limit === "200"));
  assert.deepEqual(first.coverage.pagesByProfile, { E: 5, G: 5, D_LOW: 0, D_MAIN: 0, F: 0 });
  assert.deepEqual(first.coverage.gaps.map((g) => g.profile), ["D_LOW", "D_MAIN", "F"], "E and G meet their floors of 4; the unvisited profiles are reported as gaps");
  assert.equal(tagged.length, 10);
  assert.ok(tagged.every((t: any) => ["E", "G"].includes(t.profile) && t.genre && t.offset === 0 && t.at === "2027-01-04T06:00:00.000Z"));
  const again = await runDiscoveryProgramme(base);
  assert.equal(again.creditsCharged, 0, "replay is free");
  assert.equal(again.newArtists + again.repeatArtists, 10 * 200, "replayed pages keep their original counts");
  assert.ok(!JSON.stringify(first).includes("Artist 0"), "the receipt carries counts, never artist records");
});
test("the hard cap is the allowance: a month cannot spend past it, and the run stops at the first refusal", async () => {
  const programme = memoryProgramme();
  const broker = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 7, validUntil: "2027-02-01T00:00:00.000Z" });
  const receipt = await runDiscoveryProgramme({ store: broker, programme, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true" }, plan: "pi-week-1" as const, transport: page(0), now: () => Date.parse("2027-01-04T06:00:00Z") });
  assert.equal(receipt.creditsCharged, 7);
  assert.equal(receipt.stoppedBecause, "REQUEST_NOT_COMPLETED");
  assert.equal(receipt.executions.at(-1)?.reasonCode, "CHARTMETRIC_CREDITS_EXHAUSTED");
});

test("nothing is spent without the live switch, and the run says why", async () => {
  const programme = memoryProgramme();
  const receipt = await runDiscoveryProgramme({ store: new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 40, validUntil: "2027-02-01T00:00:00.000Z" }), programme, env: {}, plan: "pi-week-1" as const, transport: page(0), now: () => Date.parse("2027-01-04T06:00:00Z") });
  assert.equal(receipt.creditsCharged, 0);
  assert.equal(receipt.stoppedBecause, "REQUEST_NOT_COMPLETED");
  assert.equal(receipt.executions.length, 1);
});

test("a competing active allowance stops the programme before any request", async () => {
  const programme = { ...memoryProgramme(), openMonth: async () => ({ allowanceId: "x", maxCredits: 0, creditsConsumed: 0, status: "OTHER_ALLOWANCE_ACTIVE" as const }) };
  const receipt = await runDiscoveryProgramme({ store: new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 40, validUntil: "2027-02-01T00:00:00.000Z" }), programme, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true" }, plan: "pi-week-1" as const, transport: page(0), now: () => Date.parse("2027-01-04T06:00:00Z") });
  assert.equal(receipt.stoppedBecause, "NO_ALLOWANCE");
  assert.equal(receipt.requests, 0);
});

test("the database functions: month allowance capped at 40, history kept, new versus repeat, replay not double counted", async () => {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create function auth.role() returns text language sql as $$ select 'service_role'::text $$;
    create table public.aire_chartmetric_allowance (
      allowance_id text primary key, enabled boolean not null default false, max_credits integer not null default 0,
      credits_consumed integer not null default 0, credits_reserved integer not null default 0, cost_per_credit_micro_usd integer not null default 10000,
      valid_from timestamptz not null default now(), valid_until timestamptz not null default now() + interval '30 days',
      updated_by text not null default 'system', updated_at timestamptz not null default now(), programme text not null default 'MUSIC_DISCOVERY');
    create unique index one_enabled on public.aire_chartmetric_allowance (programme) where enabled;
  `);
  await db.exec(readFileSync("supabase/migrations/20261217060000_aire_chartmetric_discovery_programme.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261217070000_aire_chartmetric_pi_allocation.sql", "utf8"));
  const period = new Date().toISOString().slice(0, 7);
  const open = async () => (await db.query<{ r: any }>(`select public.aire_chartmetric_open_discovery_month('${period}') as r`)).rows[0]!.r;
  const opened = await open();
  assert.deepEqual([opened.status, opened.maxCredits], ["OPENED", 40]);
  assert.equal((await open()).status, "EXISTS", "opening again changes nothing");
  // Credits already spent this month by an earlier Music Discovery allowance (the pilot) come off the 40.
  await db.exec(`update public.aire_chartmetric_allowance set enabled = false where allowance_id = 'music-discovery-${period}'; delete from public.aire_chartmetric_allowance where allowance_id = 'music-discovery-${period}'; insert into public.aire_chartmetric_allowance (allowance_id, enabled, max_credits, credits_consumed, valid_from, valid_until) values ('pilot', false, 57, 57, date_trunc('month', now()), date_trunc('month', now()) + interval '1 month')`);
  assert.equal((await open()).status, "MONTH_BUDGET_SPENT", "a month whose 40 credits are already spent opens nothing");
  await db.exec(`update public.aire_chartmetric_allowance set credits_consumed = 30, max_credits = 30 where allowance_id = 'pilot'`);
  const partial = await open();
  assert.deepEqual([partial.status, partial.maxCredits], ["OPENED", 10]);
  await assert.rejects(db.query(`select public.aire_chartmetric_open_discovery_month('2020-01')`), /NOT_CURRENT/);
  const record = async (runKey: string, ids: number[]) => (await db.query<{ r: any }>(`select public.aire_chartmetric_record_discovery_page($1::jsonb) as r`, [JSON.stringify({
    runKey, queryId: "e:punk", kind: "EXPLOSIVE_GROWTH", profile: "E", genreSlug: "punk", offset: 0, observedAt: new Date().toISOString(), rows: ids.map((id) => ({ cm_artist: id, name: `A${id}` })),
  })])).rows[0]!.r;
  assert.deepEqual(await record("w1", [1, 2, 3]), { newArtists: 3, repeatArtists: 0 });
  assert.deepEqual(await record("w1", [1, 2, 3]), { newArtists: 3, repeatArtists: 0 }, "replay is not counted again");
  assert.deepEqual(await record("w2", [2, 3, 4]), { newArtists: 1, repeatArtists: 2 });
  const rows = (await db.query<any>(`select cm_artist, times_seen from public.aire_chartmetric_discovery_observation order by cm_artist::int`)).rows;
  assert.deepEqual(rows.map((r) => [r.cm_artist, r.times_seen]), [["1", 1], ["2", 2], ["3", 2], ["4", 1]]);
  const tagged = (await db.query<any>(`select run_key, profile, genre_slug, row_offset, cm_artist, new_artist from public.aire_chartmetric_discovery_row order by run_key, position`)).rows;
  assert.equal(tagged.length, 6, "w1 stored once (replay ignored), w2 stored once");
  assert.deepEqual(tagged.filter((r) => r.run_key === "w2").map((r) => [r.cm_artist, r.new_artist, r.profile, r.genre_slug, r.row_offset]), [["2", false, "E", "punk", 0], ["3", false, "E", "punk", 0], ["4", true, "E", "punk", 0]]);
});
