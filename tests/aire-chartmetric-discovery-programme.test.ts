// Recurring Music Discovery programme (Prestige-Nexus#137): bounded, idempotent, new versus repeat, hard cap 40.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  DISCOVERY_PROGRAMME_GENRES,
  DISCOVERY_PROGRAMME_HARD_CAP,
  DISCOVERY_PROGRAMME_TARGET_CREDITS,
  planDiscoveryRun,
  runDiscoveryProgramme,
  weekStart,
  type DiscoveryProgrammeReceipt,
  type DiscoveryProgrammeStore,
} from "../src/nexus/chartmetric/discovery-programme.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";

const at = (iso: string) => new Date(iso);

test("the plan is bounded: 5 weekly pages, the 10 monthly pages once a month, cut at the 35-credit target", () => {
  assert.equal(DISCOVERY_PROGRAMME_TARGET_CREDITS, 35);
  assert.equal(DISCOVERY_PROGRAMME_HARD_CAP, 40);
  assert.equal(DISCOVERY_PROGRAMME_GENRES.length, 10, "Britpop has no verified classification and is not queried");
  assert.ok(!DISCOVERY_PROGRAMME_GENRES.some(([name]) => /brit/i.test(name)));
  const first = planDiscoveryRun({ now: at("2026-12-07T06:00:00Z"), creditsUsedThisMonth: 0, monthlyDone: false });
  assert.equal(first.length, 15);
  assert.deepEqual(first.map((q) => q.kind).reduce<Record<string, number>>((acc, k) => ({ ...acc, [k]: (acc[k] ?? 0) + 1 }), {}),
    { DEVELOPING_WEEKLY: 3, FIRST_RELEASE_WEEKLY: 2, UNDISCOVERED_MONTHLY: 10 });
  assert.equal(planDiscoveryRun({ now: at("2026-12-14T06:00:00Z"), creditsUsedThisMonth: 15, monthlyDone: true }).length, 5);
  assert.equal(planDiscoveryRun({ now: at("2026-12-28T06:00:00Z"), creditsUsedThisMonth: 33, monthlyDone: true }).length, 2, "never past 35");
  assert.equal(planDiscoveryRun({ now: at("2026-12-28T06:00:00Z"), creditsUsedThisMonth: 35, monthlyDone: true }).length, 0);
  assert.ok(first.every((q) => q.params.countryCode === "GB" && (q.params.careerStage || q.params.firstReleaseDaysAgo)));
  assert.equal(weekStart(at("2026-12-17T10:00:00Z")), "2026-12-14");
});

test("weekly rotation reaches every genre and repeats no genre within a run", () => {
  const seen = new Set<string>();
  for (let week = 0; week < 4; week += 1) {
    const plan = planDiscoveryRun({ now: new Date(Date.UTC(2026, 11, 7 + week * 7, 6)), creditsUsedThisMonth: 0, monthlyDone: true });
    const developing = plan.filter((q) => q.kind === "DEVELOPING_WEEKLY").map((q) => q.genre);
    assert.equal(new Set(developing).size, developing.length);
    developing.forEach((g) => seen.add(g));
  }
  assert.equal(seen.size, 10, "four weeks of developing queries cover every genre in scope");
});

const page = (offset: number): ChartmetricTransport => ({
  getJson: async (_path, params) => ({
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
  let monthly = false;
  return {
    runs, seen,
    openMonth: async () => ({ allowanceId: "music-discovery-2026-12", maxCredits, creditsConsumed: runs.reduce((sum, r) => sum + r.creditsCharged, 0), status: "EXISTS" as const }),
    monthlyDone: async () => monthly,
    observe: async (p) => {
      const key = `${p.runKey}:${p.queryId}`;
      if (pages.has(key)) return pages.get(key)!;
      let n = 0, r = 0;
      for (const row of p.rows) { const id = String((row as { cm_artist: number }).cm_artist); if (seen.has(id)) r += 1; else { seen.add(id); n += 1; } }
      if (p.kind === "UNDISCOVERED_MONTHLY") monthly = true;
      pages.set(key, { newArtists: n, repeatArtists: r });
      return { newArtists: n, repeatArtists: r };
    },
    recordRun: async (summary) => { runs.push(summary); },
  };
}

test("a run spends its planned credits once; running the same week again buys nothing and counts nothing twice", async () => {
  const programme = memoryProgramme();
  const broker = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 40 });
  const base = { store: broker, programme, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true" }, transport: page(0), now: () => Date.parse("2026-12-07T06:00:00Z") };
  const first = await runDiscoveryProgramme(base);
  assert.equal(first.creditsCharged, 15);
  assert.equal(first.requests, 15);
  assert.equal(first.stoppedBecause, "COMPLETE");
  assert.ok(first.newArtists > 0);
  assert.ok(first.repeatArtists > 0, "overlapping genre pages are reported as repeat observations, not new discoveries");
  assert.equal(first.newArtists + first.repeatArtists, 15 * 200);
  const again = await runDiscoveryProgramme(base);
  assert.equal(again.creditsCharged, 0, "replay is free");
  assert.equal(again.requests, 5, "the monthly set is done, so only the weekly pages are replayed");
  assert.equal(again.newArtists + again.repeatArtists, 5 * 200, "replayed pages keep their original counts");
  assert.ok(!JSON.stringify(first).includes("Artist 0"), "the receipt carries counts, never artist records");
});

test("the hard cap is the allowance: a month cannot spend past it, and the run stops at the first refusal", async () => {
  const programme = memoryProgramme();
  const broker = new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 12 });
  const receipt = await runDiscoveryProgramme({ store: broker, programme, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true" }, transport: page(0), now: () => Date.parse("2026-12-07T06:00:00Z") });
  assert.equal(receipt.creditsCharged, 12);
  assert.equal(receipt.stoppedBecause, "REQUEST_NOT_COMPLETED");
  assert.equal(receipt.executions.at(-1)?.reasonCode, "CHARTMETRIC_CREDITS_EXHAUSTED");
});

test("nothing is spent without the live switch, and the run says why", async () => {
  const programme = memoryProgramme();
  const receipt = await runDiscoveryProgramme({ store: new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 40 }), programme, env: {}, transport: page(0), now: () => Date.parse("2026-12-07T06:00:00Z") });
  assert.equal(receipt.creditsCharged, 0);
  assert.equal(receipt.stoppedBecause, "REQUEST_NOT_COMPLETED");
  assert.equal(receipt.executions.length, 1);
});

test("a competing active allowance stops the programme before any request", async () => {
  const programme = { ...memoryProgramme(), openMonth: async () => ({ allowanceId: "x", maxCredits: 0, creditsConsumed: 0, status: "OTHER_ALLOWANCE_ACTIVE" as const }) };
  const receipt = await runDiscoveryProgramme({ store: new InMemoryChartmetricBrokerStore({ enabled: true, maxCredits: 40 }), programme, env: { AIRE_CHARTMETRIC_LIVE_ENABLED: "true" }, transport: page(0), now: () => Date.parse("2026-12-07T06:00:00Z") });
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
    runKey, queryId: "developing_weekly:punk", kind: "DEVELOPING_WEEKLY", observedAt: new Date().toISOString(), rows: ids.map((id) => ({ cm_artist: id, name: `A${id}` })),
  })])).rows[0]!.r;
  assert.deepEqual(await record("w1", [1, 2, 3]), { newArtists: 3, repeatArtists: 0 });
  assert.deepEqual(await record("w1", [1, 2, 3]), { newArtists: 3, repeatArtists: 0 }, "replay is not counted again");
  assert.deepEqual(await record("w2", [2, 3, 4]), { newArtists: 1, repeatArtists: 2 });
  const rows = (await db.query<any>(`select cm_artist, times_seen from public.aire_chartmetric_discovery_observation order by cm_artist::int`)).rows;
  assert.deepEqual(rows.map((r) => [r.cm_artist, r.times_seen]), [["1", 1], ["2", 2], ["3", 2], ["4", 1]]);
});
