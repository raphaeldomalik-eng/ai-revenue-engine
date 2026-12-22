// Remaining MI-16 pilot (Prestige-Nexus#137): 19 credits on 25 December, 40 on 1 January, 19 on 8 January, nothing on any other date.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { WEEKLY_SCHEDULE, runWeeklyAcquisition, weekStartOf, weeklyCells, weeklySkippedCells, type WeeklyReceipt, type WeeklyStore } from "../src/nexus/chartmetric/discovery-weekly.ts";
import { InMemoryChartmetricBrokerStore } from "../src/nexus/chartmetric/store.ts";
import type { ChartmetricTransport } from "../src/nexus/chartmetric/transport.ts";

const live = { AIRE_CHARTMETRIC_LIVE_ENABLED: "true", CHARTMETRIC_REFRESH_TOKEN: "test-token" };
const allowance = (date: string, max: number) => ({
  allowanceId: `run-${date}`, enabled: true, maxCredits: max, creditsConsumed: 0, creditsReserved: 0,
  validFrom: `${date}T00:00:00.000Z`, validUntil: `${date}T23:59:59.000Z`,
});
const transport = (sent: Array<Record<string, unknown>>, total: (p: Record<string, unknown>) => number = () => 99_999): ChartmetricTransport => ({
  getJson: async (_path, rawParams) => { const params = (rawParams ?? {}) as Record<string, unknown>; return (sent.push({ ...params }), {
    ok: true,
    value: { obj: { total: total(params), obj: Array.from({ length: 200 }, (_, i) => ({ cm_artist: String(Number(params.offset) * 10 + i) })) } },
    rateLimit: { limit: null, remaining: null, resetAt: null }, httpCalls: 1, authHttpCalls: sent.length === 1 ? 1 : 0,
  }); },
  rateLimit: () => ({ limit: null, remaining: null, resetAt: null }),
});

const memoryStore = () => {
  const pages = new Set<string>();
  const observed: Array<{ queryId: string; profile: string; offset: number }> = [];
  let run: WeeklyReceipt | null = null;
  const weekly: WeeklyStore = {
    done: async (k, q) => pages.has(`${k}|${q}`),
    observe: async (p) => (pages.add(`${p.runKey}|${p.queryId}`), observed.push({ queryId: p.queryId, profile: p.profile, offset: p.offset }), { newArtists: p.rows.length, repeatArtists: 0 }),
    recordRun: async (r) => { run = r; },
  };
  return { weekly, observed, run: () => run };
};

const run = async (date: string, over: { max?: number; brokerMax?: number; total?: (p: Record<string, unknown>) => number; enabled?: boolean; m?: ReturnType<typeof memoryStore>; store?: InMemoryChartmetricBrokerStore } = {}) => {
  const sent: Array<Record<string, unknown>> = [];
  const closed: string[] = [];
  const m = over.m ?? memoryStore();
  const max = over.max ?? WEEKLY_SCHEDULE[date]?.maxCredits ?? 50;
  const receipt = await runWeeklyAcquisition({
    store: over.store ?? new InMemoryChartmetricBrokerStore(allowance(date, over.brokerMax ?? max)), weekly: m.weekly, env: live,
    transport: transport(sent, over.total), now: () => Date.parse(`${date}T06:30:00.000Z`),
    openAllowance: async () => ({ ...allowance(date, max), enabled: over.enabled ?? true }),
    closeAllowance: async (id) => { closed.push(id); },
  });
  return { receipt, sent, closed, m };
};

test("the approved plan is 19, 40 and 19 pages on three dates, 128 credits with the 18 December baseline", () => {
  assert.deepEqual(Object.entries(WEEKLY_SCHEDULE).map(([d, s]) => [d, s.sweep, s.maxCredits]), [
    ["2026-12-25", "LIGHT", 19], ["2027-01-01", "FULL", 40], ["2027-01-08", "LIGHT", 19],
  ]);
  for (const s of Object.values(WEEKLY_SCHEDULE)) assert.equal(weeklyCells(s.sweep).reduce((n, c) => n + c.plannedPages, 0), s.maxCredits);
  assert.equal(50 + Object.values(WEEKLY_SCHEDULE).reduce((n, s) => n + s.maxCredits, 0), 128);
  assert.deepEqual(Object.keys(WEEKLY_SCHEDULE).map((d) => weekStartOf(new Date(d))), ["2026-12-21", "2026-12-28", "2027-01-04"]);
});

test("25 December buys only Alternative and Indie Rock, Developing and Mid-level", async () => {
  const { receipt, sent, closed, m } = await run("2026-12-25");
  assert.equal(receipt.runKey, "mi16-weekly:2026-12-21");
  assert.equal(receipt.stoppedBecause, "COMPLETE");
  assert.equal(receipt.creditsCharged, 19);
  assert.equal(sent.length, 19);
  assert.ok(sent.slice(0, 4).every((p) => p.offset === "0"), "every scheduled cell gets page 0 first");
  assert.deepEqual(new Set(sent.map((p) => p.career_stage)), new Set(["developing", "mid-level"]));
  assert.deepEqual(new Set(sent.map((p) => p.tagId ?? p.subTagId)), new Set(["501132", "501169"]));
  assert.ok(sent.every((p) => !("career_trend" in p) && !("career_trend_score[]" in p) && !("firstReleaseDaysAgo" in p)));
  assert.equal(receipt.skippedCells.filter((c) => c.reason === "FORTNIGHTLY_NOT_DUE").length, 5);
  assert.equal(receipt.skippedCells.filter((c) => c.reason === "NO_ROUTINE_QUERY").length, 6);
  assert.equal(receipt.gaps.length, 0);
  assert.deepEqual(closed, ["run-2026-12-25"]);
  assert.equal(m.run()?.sweep, "LIGHT");
});

test("1 January buys all three stages of Alternative, Indie Rock and Punk", async () => {
  const { receipt, sent } = await run("2027-01-01");
  assert.equal(receipt.creditsCharged, 40);
  assert.ok(sent.slice(0, 9).every((p) => p.offset === "0"));
  assert.deepEqual(new Set(sent.map((p) => p.tagId ?? p.subTagId)), new Set(["501132", "501169", "501168"]));
  assert.ok(weeklySkippedCells("FULL").every((c) => c.reason === "NO_ROUTINE_QUERY"));
});

test("any other date, a wrong ceiling or a closed allowance buys nothing and does not overwrite a stored run", async () => {
  for (const date of ["2026-12-24", "2026-12-26", "2026-12-28", "2027-01-15"]) {
    const { receipt, sent, m } = await run(date);
    assert.equal(receipt.stoppedBecause, "NOT_SCHEDULED");
    assert.equal(sent.length, 0);
    assert.equal(m.run(), null);
  }
  const m = memoryStore();
  await run("2026-12-25", { m });
  const stored = m.run();
  for (const over of [{ enabled: false }, { max: 50 }]) {
    const { receipt, sent } = await run("2026-12-25", { m, ...over });
    assert.equal(receipt.stoppedBecause, "NO_ALLOWANCE");
    assert.equal(sent.length, 0);
    assert.equal(m.run(), stored);
  }
});

test("pages follow the provider total; a larger population is truncation and a shortfall is a gap", async () => {
  const small = await run("2027-01-01", { total: (p) => (p.career_stage === "mid-level" ? 150 : 650) });
  assert.equal(small.receipt.cells.find((c) => c.cell === "alternative:undiscovered")!.targetPages, 4, "650 artists is four pages, not eleven");
  assert.ok(small.sent.length < 40);
  const large = await run("2026-12-25", { total: (p) => (p.career_stage === "mid-level" ? 401 : 3_000) });
  assert.equal(large.receipt.cells.find((c) => c.cell === "alternative:mid-level")!.truncatedPages, 2);
  assert.equal(large.receipt.cells.find((c) => c.cell === "alternative:developing")!.truncatedPages, 0);
  assert.equal(large.receipt.gaps.length, 0);
  assert.equal(large.receipt.creditsCharged, 19);
  const cut = await run("2026-12-25", { brokerMax: 10 });
  assert.equal(cut.sent.length, 10);
  assert.notEqual(cut.receipt.stoppedBecause, "COMPLETE");
  assert.ok(cut.receipt.gaps.length > 0);
  assert.equal(cut.closed.length, 1, "the allowance is closed after a stopped run too");
});

test("a second call the same day buys nothing", async () => {
  const m = memoryStore();
  const store = new InMemoryChartmetricBrokerStore(allowance("2026-12-25", 19));
  await run("2026-12-25", { m, store });
  const again = await run("2026-12-25", { m, store });
  assert.equal(again.sent.length, 0);
  assert.equal(again.receipt.resumedPages, 19);
});

test("the database opens one allowance per approved date, once, and never beside another", async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth;
      create function auth.role() returns text language sql stable as $f$ select current_setting('test.role', true) $f$;
      select set_config('test.role', 'service_role', false);
      create table public.aire_chartmetric_allowance (allowance_id text primary key, programme text not null, enabled boolean not null default false,
        max_credits integer not null, credits_consumed integer not null default 0, credits_reserved integer not null default 0,
        valid_from timestamptz not null, valid_until timestamptz not null, updated_by text, updated_at timestamptz default now(), check (valid_until > valid_from));
      create unique index one_enabled on public.aire_chartmetric_allowance (programme) where enabled;`);
    const sql = readFileSync("supabase/migrations/20261222030000_aire_chartmetric_weekly_schedule.sql", "utf8");
    await db.exec(sql.replaceAll("now()", "current_setting('test.now')::timestamptz"));
    const at = (date: string) => db.query("select set_config('test.now', $1, false)", [`${date}T06:30:00Z`]);
    const open = async (date: string) => (await db.query<{ r: any }>("select public.aire_chartmetric_open_weekly_run($1::date) r", [date])).rows[0]!.r;
    const close = (id: string) => db.query("select public.aire_chartmetric_close_weekly_run($1)", [id]);

    for (const [date, max] of [["2026-12-25", 19], ["2027-01-01", 40], ["2027-01-08", 19]] as const) {
      await at(date);
      const a = await open(date);
      assert.equal(a.maxCredits, max);
      assert.equal(a.enabled, true);
      await close(a.allowanceId);
      assert.equal((await open(date)).enabled, false, "a finished run is not reopened");
    }
    await at("2026-12-24");
    assert.equal(await open("2026-12-25"), null, "not before its date");
    await at("2027-01-15");
    assert.equal(await open("2027-01-15"), null, "no fifth run");
    assert.equal(await open("2027-01-08"), null, "no catch-up");

    await db.exec(`delete from public.aire_chartmetric_allowance;
      insert into public.aire_chartmetric_allowance (allowance_id, programme, enabled, max_credits, valid_from, valid_until) values ('other', 'MUSIC_DISCOVERY', true, 5, '2026-01-01', '2028-01-01');`);
    await at("2026-12-25");
    assert.equal(await open("2026-12-25"), null);
    await close("other");
    assert.equal((await db.query<{ enabled: boolean }>("select enabled from public.aire_chartmetric_allowance where allowance_id = 'other'")).rows[0]!.enabled, true, "only its own allowances are closed");
    await db.query("select set_config('test.role', 'authenticated', false)");
    await assert.rejects(open("2026-12-25"), /CHARTMETRIC_SERVICE_ROLE_REQUIRED/);
  } finally {
    await db.close();
  }
});