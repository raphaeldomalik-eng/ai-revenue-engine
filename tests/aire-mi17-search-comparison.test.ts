// MI-17 Serper versus Brave comparison (Prestige-Nexus#137): frozen cohort, identical query, one governed call per artist, no fallback or rebuy.
import test from "node:test";
import assert from "node:assert/strict";
import { MI17_ALLOWANCE, MI17_COHORT, MI17_COHORT_SHA256, mi17CohortSha256, mi17Query, runMi17Batch } from "../src/nexus/search/mi17-search-comparison.ts";
import { createBravePublicWebSearchProvider, type BraveReservation } from "../src/nexus/search/brave-public-web-search.ts";
import { createGovernedSerperSearch } from "../src/nexus/search/governed-directory-search.ts";

test("frozen cohort matches the PI Music owner's checksum: 100 unique ids, 20 per genre", () => {
  assert.equal(MI17_COHORT.length, 100);
  assert.equal(new Set(MI17_COHORT.map((a) => a.id)).size, 100);
  assert.equal(mi17CohortSha256(), MI17_COHORT_SHA256);
  for (const genre of ["alternative", "alternative-rock", "indie-rock", "pop-punk", "punk"]) assert.equal(MI17_COHORT.filter((a) => a.genre === genre).length, 20);
});

test("query template is exact and band-dependent", () => {
  assert.equal(mi17Query({ name: "King Nun", band: true }), '"King Nun" UK band music');
  assert.equal(mi17Query({ name: "Shad", band: null }), '"Shad" UK musician music');
  assert.equal(mi17Query({ name: "Bill Fay", band: false }), '"Bill Fay" UK musician music');
});

type Receipt = { allowanceId: string; state: string; requestKey: string };
const ledger = (limit = 100) => {
  const receipts = new Map<string, Receipt>(), counts = new Map<string, number>();
  return {
    receipts, counts,
    reserve: async (r: BraveReservation) => {
      const prior = receipts.get(r.querySha256);
      if (prior) return prior.state === "COMPLETED" ? { state: "CACHED", results: [{ url: "https://cached.example/", title: "c", snippet: null }], observedAt: "2026-12-18T06:00:00Z" } : { state: "DENIED", reason: "IN_FLIGHT_OR_UNKNOWN" };
      const used = counts.get(r.allowanceId) ?? 0;
      if (used >= limit) return { state: "DENIED", reason: "ALLOCATION_EXHAUSTED" };
      counts.set(r.allowanceId, used + 1);
      receipts.set(r.querySha256, { allowanceId: r.allowanceId, state: "RESERVED", requestKey: r.requestKey });
      return { state: "RESERVED", reservedMicroUsd: r.allowanceId.includes("brave") ? 5000 : 1000 };
    },
    complete: async (r: BraveReservation) => { receipts.get(r.querySha256)!.state = "COMPLETED"; },
    fail: async (r: BraveReservation) => { receipts.get(r.querySha256)!.state = "FAILED"; },
  };
};

const braveFetch = (sent: URL[]) => (async (url: string | URL) => {
  sent.push(new URL(String(url)));
  return new Response(JSON.stringify({ type: "search", web: { results: Array.from({ length: 12 }, (_, i) => ({ url: `https://r${i}.example/`, title: "t", description: "d" })) } }), { status: 200 });
}) as typeof fetch;

test("Brave batch: one call per artist with identical query and GB locale, capped at ten results, rerun reuses receipts", async () => {
  const l = ledger(), sent: URL[] = [];
  const providerFor = (a: { id: number }) => createBravePublicWebSearchProvider({ apiKey: "k", allowanceId: MI17_ALLOWANCE.brave, requestKey: `mi17:brave:${a.id}`, reserve: l.reserve, complete: l.complete, fail: l.fail, fetchImpl: braveFetch(sent) });
  const first = await runMi17Batch({ provider: "brave", from: 0, count: 25, providerFor });
  assert.equal(first.providerRequests, 25);
  assert.equal(first.reservedCreditMicroUsd, 125000);
  assert.ok(first.artists.every((a) => a.state === "SEARCHED" && a.resultCount === 10));
  assert.equal(sent[0].searchParams.get("q"), mi17Query(MI17_COHORT[0]));
  assert.equal(sent[0].searchParams.get("country"), "gb");
  assert.equal(sent[0].searchParams.get("count"), "10");
  const again = await runMi17Batch({ provider: "brave", from: 0, count: 25, providerFor });
  assert.equal(again.providerRequests, 0);
  assert.equal(sent.length, 25);
  assert.ok(again.artists.every((a) => a.state === "CACHED"));
});

test("Serper failure is recorded once and never bought again; no fallback to the other provider", async () => {
  const l = ledger(); let calls = 0;
  const failing = (async () => { calls++; return new Response("{}", { status: 500 }); }) as typeof fetch;
  const providerFor = (a: { id: number }) => createGovernedSerperSearch({ apiKey: "k", allowanceId: MI17_ALLOWANCE.serper, requestKey: `mi17:serper:${a.id}`, reserve: l.reserve, complete: l.complete, fail: l.fail, fetchImpl: failing });
  const first = await runMi17Batch({ provider: "serper", from: 0, count: 2, providerFor });
  assert.deepEqual(first.artists.map((a) => a.state), ["FAILED", "FAILED"]);
  const callsAfterFirst = calls;
  const again = await runMi17Batch({ provider: "serper", from: 0, count: 2, providerFor });
  assert.deepEqual(again.artists.map((a) => [a.state, a.reason]), [["DENIED", "IN_FLIGHT_OR_UNKNOWN"], ["DENIED", "IN_FLIGHT_OR_UNKNOWN"]]);
  assert.equal(calls, callsAfterFirst);
  assert.equal(l.counts.get(MI17_ALLOWANCE.brave), undefined);
});

test("allowance cap denies further spend and batches are bounded", async () => {
  const l = ledger(3), sent: URL[] = [];
  const providerFor = (a: { id: number }) => createBravePublicWebSearchProvider({ apiKey: "k", allowanceId: MI17_ALLOWANCE.brave, requestKey: `mi17:brave:${a.id}`, reserve: l.reserve, complete: l.complete, fail: l.fail, fetchImpl: braveFetch(sent) });
  const r = await runMi17Batch({ provider: "brave", from: 0, count: 5, providerFor });
  assert.equal(r.providerRequests, 3);
  assert.deepEqual(r.artists.slice(3).map((a) => a.reason), ["ALLOCATION_EXHAUSTED", "ALLOCATION_EXHAUSTED"]);
  await assert.rejects(runMi17Batch({ provider: "brave", from: 0, count: 26, providerFor }), /MI17_BATCH_INVALID/);
});

test("Serper request uses the identical query with the UK locale equivalent (gl=uk) and ten results", async () => {
  const l = ledger(); const bodies: Record<string, unknown>[] = [];
  const ok = (async (_url: string | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ organic: [{ link: "https://a.example/", title: "a", snippet: "s" }] }), { status: 200 });
  }) as typeof fetch;
  const r = await runMi17Batch({ provider: "serper", from: 10, count: 1, providerFor: (a) => createGovernedSerperSearch({ apiKey: "k", allowanceId: MI17_ALLOWANCE.serper, requestKey: `mi17:serper:${a.id}`, reserve: l.reserve, complete: l.complete, fail: l.fail, fetchImpl: ok }) });
  assert.equal(r.providerRequests, 1);
  assert.equal(bodies[0].q, mi17Query(MI17_COHORT[10]));
  assert.equal(bodies[0].gl, "uk");
  assert.equal(bodies[0].num, 10);
});
