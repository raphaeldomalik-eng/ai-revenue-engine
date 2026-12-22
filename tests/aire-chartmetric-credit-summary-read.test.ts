import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handleCreditSummaryRequest, supabaseCreditSummaryReader, type CreditSummaryReader } from "../src/nexus/chartmetric/credit-summary-read.ts";

const SECRET = "p".repeat(40), NOW = Date.parse("2026-12-26T07:00:00.000Z");
const env = { AIRE_CHARTMETRIC_PI_HMAC_SECRET: SECRET, AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET: "n".repeat(40) };
const sign = (secret: string, ts = String(Math.floor(NOW / 1000))) => ({ "x-nexus-timestamp": ts, "x-nexus-signature": `sha256=${createHmac("sha256", secret).update(`${ts}.`).digest("hex")}` });
const call = (reader: CreditSummaryReader, headers: Record<string, string> = sign(SECRET)) =>
  handleCreditSummaryRequest(new Request("https://x.test/api", { headers }), { env, reader, now: () => NOW });

type Row = Record<string, any>;
/** In-memory stand-in for the PostgREST builder, with its 1,000-row page limit. */
function fakeClient(tables: Record<string, Row[]>, failing?: string) {
  const reads: string[] = [];
  const from = (table: string) => {
    reads.push(table);
    let rows = [...(tables[table] ?? [])], span: [number, number] = [0, 999];
    const at = (v: unknown) => (typeof v === "string" && /^\d{4}-/.test(v) ? Date.parse(v) : v) as any;
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return q; },
      not: (c: string) => { rows = rows.filter((r) => r[c] !== null); return q; },
      in: (c: string, v: unknown[]) => { rows = rows.filter((r) => v.includes(r[c])); return q; },
      gt: (c: string, v: any) => { rows = rows.filter((r) => at(r[c]) > at(v)); return q; },
      gte: (c: string, v: any) => { rows = rows.filter((r) => r[c] !== null && at(r[c]) >= at(v)); return q; },
      lt: (c: string, v: any) => { rows = rows.filter((r) => r[c] !== null && at(r[c]) < at(v)); return q; },
      order: (c: string, o?: { ascending: boolean }) => { rows.sort((a, b) => (at(a[c]) < at(b[c]) ? -1 : 1) * (o?.ascending === false ? -1 : 1)); return q; },
      limit: (n: number) => { span = [0, n - 1]; return q; },
      range: (a: number, b: number) => { span = [a, Math.min(b, a + 999)]; return q; },
      then: (ok: any, bad: any) => Promise.resolve(table === failing ? { data: null, error: { message: "secret detail" } } : { data: rows.slice(span[0], span[1] + 1), error: null }).then(ok, bad),
    };
    return q;
  };
  return { from, reads };
}
const ledger = (id: string, state: string, charged: number, settled: string | null, allowance = "week") =>
  ({ reservation_id: id, allowance_id: allowance, state, credits_charged: charged, settled_at: settled });
const receipt = (id: string, state: string, reserved: string, error: string | null = null) =>
  ({ query_sha256: id, allowance_id: "serper-a", state, reserved_micro_usd: 1000, reserved_at: reserved, error_code: error });
const tables = () => ({
  aire_chartmetric_allowance: [{ allowance_id: "week", programme: "MUSIC_DISCOVERY", enabled: false, max_credits: 19, credits_consumed: 19, credits_reserved: 1, valid_until: "2026-12-25T18:30:00+00:00" }],
  nexus_directory_search_allowance: [{ allowance_id: "serper-a", provider_id: "serper-google-search", purpose: null, enabled: true, allocated_micro_usd: 8_000_000, reserved_micro_usd: 49_000, expires_at: "9999-12-31T00:00:00+00:00" }],
  aire_chartmetric_credit_ledger: [
    ledger("a", "CONSUMED", 2, "2026-12-26T06:59:59+00:00"), ledger("b", "FAILED", 1, "2026-12-25T07:00:00+00:00"),
    ledger("c", "CONSUMED", 16, "2026-12-25T06:59:59+00:00"), ledger("d", "RESERVED", 0, null), ledger("e", "DENIED", 0, "2026-12-26T01:00:00+00:00"),
  ] as Row[],
  nexus_directory_search_receipt: [
    receipt("1", "COMPLETED", "2026-12-26T01:00:00+00:00", "TRANSIENT_CACHE_EXPIRED"), receipt("2", "FAILED", "2026-12-26T02:00:00+00:00", "X"),
    receipt("3", "COMPLETED", "2026-12-20T00:00:00+00:00"),
  ] as Row[],
});
const read = async (t: Record<string, Row[]> = tables()) => (await call(supabaseCreditSummaryReader(fakeClient(t)))).json() as Promise<any>;

test("the agreed shape: 24 hours, both providers, unknown stays null", async () => {
  const body = await read();
  assert.equal(body.contractVersion, "aire.credit-ledger-summary.v1");
  assert.deepEqual([body.asOf, body.window], ["2026-12-26T07:00:00.000Z", { from: "2026-12-25T07:00:00.000Z", to: "2026-12-26T07:00:00.000Z" }]);
  assert.deepEqual(body.providers, [
    { provider: "chartmetric", purpose: "MUSIC_DISCOVERY", allowanceId: "week", enabled: false, unit: "credits", cap: 19, consumedInAllowance: 19, reserved: 1,
      consumedInWindow: 3, callsInWindow: 2, failedInWindow: 1, lastChargedAt: "2026-12-26T06:59:59.000Z", expiresAt: "2026-12-25T18:30:00.000Z", providerConfirmedBalance: null, balanceAsOf: null },
    { provider: "serper", purpose: "unspecified", allowanceId: "serper-a", enabled: true, unit: "usd", cap: 8, consumedInAllowance: 0.049, reserved: null,
      consumedInWindow: 0.002, callsInWindow: 2, failedInWindow: 1, lastChargedAt: "2026-12-26T02:00:00.000Z", expiresAt: null, providerConfirmedBalance: null, balanceAsOf: null },
  ]);
});

test("a day without spend is a real zero, and an allowance never charged has no last charge", async () => {
  const t = tables(); t.aire_chartmetric_credit_ledger = []; t.nexus_directory_search_receipt = [];
  for (const p of (await read(t)).providers) assert.deepEqual([p.consumedInWindow, p.callsInWindow, p.failedInWindow, p.lastChargedAt], [0, 0, 0, null]);
});

test("more than one page of charges is counted in full", async () => {
  const t = tables();
  t.nexus_directory_search_receipt = Array.from({ length: 2500 }, (_, i) => receipt(String(i).padStart(5, "0"), "COMPLETED", "2026-12-26T01:00:00+00:00"));
  const serper = (await read(t)).providers[1];
  assert.deepEqual([serper.callsInWindow, serper.consumedInWindow], [2500, 2.5]);
});

test("only Prestige Intelligence's signature reads, and nothing is read before it is checked", async () => {
  const client = fakeClient(tables()), reader = supabaseCreditSummaryReader(client);
  assert.equal((await call(reader, {})).status, 401);
  assert.equal((await call(reader, sign("w".repeat(40)))).status, 401);
  assert.equal((await call(reader, sign(SECRET, String(Math.floor(NOW / 1000) - 3600)))).status, 401);
  assert.equal((await call(reader, sign("n".repeat(40)))).status, 403);
  assert.deepEqual(client.reads, []);
});

test("a failed read or an unmatched charge is an error, never a partial or zero report", async () => {
  await assert.rejects(call(supabaseCreditSummaryReader(fakeClient(tables(), "nexus_directory_search_receipt"))), /credit summary read failed/);
  const t = tables(); t.aire_chartmetric_credit_ledger.push(ledger("z", "CONSUMED", 1, "2026-12-26T03:00:00+00:00", "gone"));
  await assert.rejects(call(supabaseCreditSummaryReader(fakeClient(t))), /charge without an allowance/);
});
