import { loadChartmetricConsumerPrincipals, resolveChartmetricConsumerPrincipal } from "./consumers.ts";

/**
 * Signed read of stored weekly discovery rows for Prestige Intelligence (`GET /api/integrations/nexus/chartmetric/discovery-rows`,
 * Prestige-Nexus#137). Read-only: no provider call, no credit. Same signature scheme as the other signed Nexus reads
 * (`x-nexus-timestamp` / `x-nexus-signature` over an empty body) and only the prestige_intelligence principal may read.
 * Envelope: contract `chartmetric-discovery-rows/1`, one run, receipt on every page, rows ordered by
 * (genre_slug, profile, row_offset, position), opaque cursor, `returningIds` on the first page only.
 */
export const DISCOVERY_ROWS_CONTRACT = "chartmetric-discovery-rows/1";
export const DISCOVERY_ROWS_MAX_LIMIT = 500;
const RUN_KEY_RE = /^mi16-weekly:\d{4}-\d{2}-\d{2}$/;

export interface DiscoveryRowRecord {
  cm_artist: string; name: string | null; profile: string; genre_slug: string; row_offset: number; position: number;
  observed_at: string; new_artist: boolean; provider_row: unknown;
}
export interface DiscoveryRunRecord { runKey: string; creditsCharged: number; receipt: Record<string, unknown> }
export interface DiscoveryRowsReader {
  run(runKey: string): Promise<DiscoveryRunRecord | null>;
  rows(runKey: string, offset: number, limit: number): Promise<DiscoveryRowRecord[]>;
}

const encodeCursor = (offset: number) => Buffer.from(JSON.stringify({ o: offset }), "utf8").toString("base64url");
function decodeCursor(cursor: string | null): number | null {
  if (!cursor) return 0;
  try {
    const o = (JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { o?: unknown }).o;
    return Number.isInteger(o) && (o as number) >= 0 ? (o as number) : null;
  } catch {
    return null;
  }
}

export async function handleDiscoveryRowsRequest(
  request: Request,
  options: { env?: Record<string, string | undefined>; reader: DiscoveryRowsReader; now?: () => number },
): Promise<Response> {
  const env = options.env ?? process.env;
  const config = loadChartmetricConsumerPrincipals(env);
  if (!config.ok) return Response.json({ code: "CHARTMETRIC_BROKER_CONFIGURATION_MISSING" }, { status: 503 });
  const principal = resolveChartmetricConsumerPrincipal(
    config.principals, request.headers.get("x-nexus-signature"), request.headers.get("x-nexus-timestamp"), "", options.now?.() ?? Date.now());
  if (!principal) return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  if (principal.principalId !== "prestige_intelligence") return Response.json({ code: "FORBIDDEN" }, { status: 403 });

  const params = new URL(request.url).searchParams;
  const runKey = params.get("run") ?? "";
  if (!RUN_KEY_RE.test(runKey)) return Response.json({ code: "RUN_NOT_FOUND" }, { status: 404 });
  const offset = decodeCursor(params.get("cursor"));
  if (offset === null) return Response.json({ code: "CURSOR_INVALID" }, { status: 400 });
  const limit = Math.min(Math.max(Number(params.get("limit")) || DISCOVERY_ROWS_MAX_LIMIT, 1), DISCOVERY_ROWS_MAX_LIMIT);

  const run = await options.reader.run(runKey);
  if (!run) return Response.json({ code: "RUN_NOT_FOUND" }, { status: 404 });
  const rows = await options.reader.rows(runKey, offset, limit);
  const summary = (run.receipt.readSummary ?? {}) as Record<string, unknown>;
  const nextCursor = rows.length === limit ? encodeCursor(offset + limit) : null;
  return Response.json({
    scope: "private_research",
    contract: DISCOVERY_ROWS_CONTRACT,
    run: {
      runKey,
      receipt: {
        credits: run.creditsCharged,
        pages: summary.pages ?? null,
        rowsTotal: summary.rowsTotal ?? null,
        uniqueArtists: summary.uniqueArtists ?? null,
        sweep: run.receipt.sweep ?? null,
        coverage: { cells: summary.coverageCells ?? [], skipped: run.receipt.skippedCells ?? [], gaps: run.receipt.gaps ?? [] },
        observedFrom: summary.observedFrom ?? null,
        observedTo: summary.observedTo ?? null,
        ...(offset === 0 ? { returningIds: Array.isArray(run.receipt.returningIds) ? run.receipt.returningIds : [], returningBasis: run.receipt.returningBasis ?? null } : {}),
      },
    },
    rows: rows.map((r) => ({
      runKey, cm_artist: r.cm_artist, name: r.name, profile: r.profile, genre_slug: r.genre_slug, row_offset: r.row_offset,
      position: r.position, observed_at: new Date(r.observed_at).toISOString(), new_artist: r.new_artist, provider_row: r.provider_row,
    })),
    nextCursor,
  }, { status: 200 });
}

/** Supabase reader over the service-role client. */
export function supabaseDiscoveryRowsReader(client: { from: (table: string) => any }): DiscoveryRowsReader {
  return {
    run: async (runKey) => {
      const { data, error } = await client.from("aire_chartmetric_discovery_run").select("run_key, credits_charged, receipt").eq("run_key", runKey).maybeSingle();
      if (error) throw new Error("discovery run read failed");
      return data ? { runKey: String(data.run_key), creditsCharged: Number(data.credits_charged), receipt: (data.receipt ?? {}) as Record<string, unknown> } : null;
    },
    rows: async (runKey, offset, limit) => {
      const { data, error } = await client.from("aire_chartmetric_discovery_row")
        .select("cm_artist, name, profile, genre_slug, row_offset, position, observed_at, new_artist, provider_row")
        .eq("run_key", runKey)
        .order("genre_slug", { ascending: true }).order("profile", { ascending: true })
        .order("row_offset", { ascending: true }).order("position", { ascending: true })
        .range(offset, offset + limit - 1);
      if (error) throw new Error("discovery rows read failed");
      return (data ?? []) as DiscoveryRowRecord[];
    },
  };
}
