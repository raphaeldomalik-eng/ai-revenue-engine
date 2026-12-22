import { loadChartmetricConsumerPrincipals, resolveChartmetricConsumerPrincipal } from "./consumers.ts";

/**
 * Signed read of metered provider spend for Prestige Intelligence (`GET /api/integrations/nexus/chartmetric/credit-summary`,
 * Prestige-Nexus#137). Read-only: no provider call, no credit, no reservation. Counts, allowance ids and dates only.
 * Window: the 24 hours ending at the request. `null` means AIRE does not know; it is never a zero.
 */
export const CREDIT_SUMMARY_CONTRACT = "aire.credit-ledger-summary.v1";
const WINDOW_MS = 24 * 60 * 60 * 1000;
const PAGE = 1000;
const MICRO = 1_000_000;

export interface CreditCharge { allowanceId: string; amount: number; failed: boolean }
export interface CreditAllowance {
  provider: string; purpose: string; allowanceId: string; enabled: boolean; unit: "credits" | "usd";
  cap: number; consumed: number;
  /** null where the ledger does not keep reservations apart from consumption. */
  reserved: number | null;
  lastChargedAt: string | null; expiresAt: string | null;
}
export interface CreditSummaryReader {
  allowances(): Promise<CreditAllowance[]>;
  /** Every charge with from <= charged at < to. */
  charges(from: string, to: string): Promise<CreditCharge[]>;
}

const usd = (micro: number) => Math.round(micro) / MICRO;
const iso = (value: unknown) => {
  if (value === null || value === undefined) return null;
  const at = new Date(String(value));
  // Search allowances without an end use year 9999.
  return Number.isNaN(at.getTime()) || at.getUTCFullYear() >= 9999 ? null : at.toISOString();
};

export async function handleCreditSummaryRequest(
  request: Request,
  options: { env?: Record<string, string | undefined>; reader: CreditSummaryReader; now?: () => number },
): Promise<Response> {
  const config = loadChartmetricConsumerPrincipals(options.env ?? process.env);
  if (!config.ok) return Response.json({ code: "CHARTMETRIC_BROKER_CONFIGURATION_MISSING" }, { status: 503 });
  const now = options.now?.() ?? Date.now();
  const principal = resolveChartmetricConsumerPrincipal(
    config.principals, request.headers.get("x-nexus-signature"), request.headers.get("x-nexus-timestamp"), "", now);
  if (!principal) return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  if (principal.principalId !== "prestige_intelligence") return Response.json({ code: "FORBIDDEN" }, { status: 403 });

  const window = { from: new Date(now - WINDOW_MS).toISOString(), to: new Date(now).toISOString() };
  const [allowances, charges] = await Promise.all([options.reader.allowances(), options.reader.charges(window.from, window.to)]);
  const byAllowance = new Map<string, { consumed: number; calls: number; failed: number }>(
    allowances.map((a) => [a.allowanceId, { consumed: 0, calls: 0, failed: 0 }]));
  for (const c of charges) {
    const total = byAllowance.get(c.allowanceId);
    // Spend that belongs to no listed allowance must not vanish from the report.
    if (!total) throw new Error("charge without an allowance");
    total.consumed += c.amount;
    total.calls += 1;
    if (c.failed) total.failed += 1;
  }
  return Response.json({
    contractVersion: CREDIT_SUMMARY_CONTRACT,
    asOf: window.to,
    window,
    providers: allowances.map((a) => {
      const total = byAllowance.get(a.allowanceId)!;
      return {
        provider: a.provider, purpose: a.purpose, allowanceId: a.allowanceId, enabled: a.enabled, unit: a.unit, cap: a.cap,
        consumedInAllowance: a.consumed, reserved: a.reserved,
        consumedInWindow: a.unit === "usd" ? Math.round(total.consumed * MICRO) / MICRO : total.consumed,
        callsInWindow: total.calls, failedInWindow: total.failed,
        lastChargedAt: a.lastChargedAt, expiresAt: a.expiresAt,
        // AIRE holds operator readings and estimates of provider accounts, not balances reported by the provider.
        providerConfirmedBalance: null, balanceAsOf: null,
      };
    }),
  }, { status: 200, headers: { "cache-control": "no-store" } });
}

const SEARCH_PROVIDERS: Record<string, string> = { "serper-google-search": "serper", "brave-web-search": "brave" };

/** Supabase reader over the service-role client. */
export function supabaseCreditSummaryReader(client: { from: (table: string) => any }): CreditSummaryReader {
  const all = async (query: () => any): Promise<any[]> => {
    const rows: any[] = [];
    for (;;) {
      const { data, error } = await query().range(rows.length, rows.length + PAGE - 1);
      if (error) throw new Error("credit summary read failed");
      rows.push(...(data ?? []));
      if ((data ?? []).length < PAGE) return rows;
    }
  };
  const latest = async (table: string, column: string, allowanceId: string, charged?: string) => {
    let query = client.from(table).select(column).eq("allowance_id", allowanceId).not(column, "is", null);
    if (charged) query = query.gt(charged, 0);
    const { data, error } = await query.order(column, { ascending: false }).limit(1);
    if (error) throw new Error("credit summary read failed");
    return iso(data?.[0]?.[column]);
  };
  return {
    allowances: async () => {
      const [chartmetric, search] = await Promise.all([
        all(() => client.from("aire_chartmetric_allowance")
          .select("allowance_id, programme, enabled, max_credits, credits_consumed, credits_reserved, valid_until").order("allowance_id")),
        all(() => client.from("nexus_directory_search_allowance")
          .select("allowance_id, provider_id, purpose, enabled, allocated_micro_usd, reserved_micro_usd, expires_at").order("allowance_id")),
      ]);
      return Promise.all([
        ...chartmetric.map(async (a): Promise<CreditAllowance> => ({
          provider: "chartmetric", purpose: String(a.programme ?? "unspecified"), allowanceId: a.allowance_id, enabled: a.enabled === true, unit: "credits",
          cap: Number(a.max_credits), consumed: Number(a.credits_consumed), reserved: Number(a.credits_reserved),
          lastChargedAt: await latest("aire_chartmetric_credit_ledger", "settled_at", a.allowance_id, "credits_charged"), expiresAt: iso(a.valid_until),
        })),
        // A search is charged when it is reserved, so the running reserved total is what has been spent.
        ...search.map(async (a): Promise<CreditAllowance> => ({
          provider: SEARCH_PROVIDERS[a.provider_id] ?? String(a.provider_id), purpose: String(a.purpose ?? "unspecified"), allowanceId: a.allowance_id,
          enabled: a.enabled === true, unit: "usd", cap: usd(Number(a.allocated_micro_usd)), consumed: usd(Number(a.reserved_micro_usd)), reserved: null,
          lastChargedAt: await latest("nexus_directory_search_receipt", "reserved_at", a.allowance_id), expiresAt: iso(a.expires_at),
        })),
      ]);
    },
    charges: async (from, to) => {
      const [chartmetric, search] = await Promise.all([
        all(() => client.from("aire_chartmetric_credit_ledger").select("reservation_id, allowance_id, state, credits_charged")
          .in("state", ["CONSUMED", "FAILED"]).gte("settled_at", from).lt("settled_at", to).order("reservation_id")),
        all(() => client.from("nexus_directory_search_receipt").select("query_sha256, allowance_id, state, reserved_micro_usd")
          .gte("reserved_at", from).lt("reserved_at", to).order("query_sha256")),
      ]);
      return [
        ...chartmetric.map((r) => ({ allowanceId: String(r.allowance_id), amount: Number(r.credits_charged), failed: r.state === "FAILED" })),
        // Use state, not error_code: a completed search is later stamped TRANSIENT_CACHE_EXPIRED.
        ...search.map((r) => ({ allowanceId: String(r.allowance_id), amount: usd(Number(r.reserved_micro_usd)), failed: r.state === "FAILED" })),
      ];
    },
  };
}
