// Signed, read-only pull of the AIRE industry catalogue by Prestige Nexus.
//
// Nexus already signs its calls to AIRE with the shared HMAC envelope (src/nexus/transport.ts); this
// handler accepts exactly that envelope and nothing else. It reads one page through the service-role
// function aire_industry_nexus_catalogue and returns it. It never writes, never calls a provider, never
// pushes anywhere and never touches the general Nexus executor, which stays disabled in Production.
//
// Nexus remains the identity authority: every record is an AIRE proposal (UNVERIFIED_CANDIDATE) unless
// Nexus has already supplied a canonical id, and every performance or promotion is an ADVERTISED
// listing, never a completed performance. The payload identifier is AIRE-local (the read model this
// repository owns), not a new Nexus contract.
import type { PipelineRpc } from "../pipeline/store.ts";
import { NEXUS_MAX_AGE_SECONDS, NEXUS_MAX_BODY_BYTES, parseNexusEnvelope, verifyNexusSignature } from "../nexus/transport.ts";
import { READ_MODEL } from "./projections.ts";
import { LISTED_MARGIN_MS, listedPage, type ListedReader } from "./listed-read.ts";

export const CATALOGUE_READ_REQUEST = "aire-local/industry-catalogue-read@1";
export const CATALOGUE_PAGE_LIMIT = 100;
const SECTIONS = new Set(["ENTITIES", "RELATIONSHIPS", "EVENTS", "LISTED"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CatalogueReadOptions = {
  enabled: boolean;
  secret: string;
  rpc: PipelineRpc | null;
  /** Retained readings that hold listed names; without it the LISTED section is not served. */
  listed?: ListedReader | null;
  now?: () => number;
};

const json = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function handleCatalogueReadRequest(request: Request, options: CatalogueReadOptions): Promise<Response> {
  if (!options.enabled) return json(404, { code: "AIRE_CATALOGUE_READ_NOT_AVAILABLE" });
  if (!options.secret || !options.rpc) return json(503, { code: "AIRE_CATALOGUE_READ_CONFIGURATION_MISSING" });
  if (request.method !== "POST") return json(405, { code: "AIRE_CATALOGUE_METHOD_NOT_ALLOWED" });

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > NEXUS_MAX_BODY_BYTES) return json(413, { code: "NEXUS_PAYLOAD_TOO_LARGE" });
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > NEXUS_MAX_BODY_BYTES) return json(413, { code: "NEXUS_PAYLOAD_TOO_LARGE" });

  const timestamp = request.headers.get("x-nexus-timestamp");
  const signature = request.headers.get("x-nexus-signature");
  if (!signature) return json(401, { code: "NEXUS_SIGNATURE_REQUIRED" });
  const now = options.now?.() ?? Date.now();
  if (!timestamp || !Number.isInteger(Number(timestamp))) return json(401, { code: "NEXUS_TIMESTAMP_INVALID" });
  if (Math.abs(now / 1000 - Number(timestamp)) > NEXUS_MAX_AGE_SECONDS) return json(401, { code: "NEXUS_TIMESTAMP_EXPIRED" });
  if (!verifyNexusSignature(signature, timestamp, raw, options.secret, now)) return json(401, { code: "NEXUS_SIGNATURE_INVALID" });

  let payload: Record<string, unknown>;
  try {
    payload = parseNexusEnvelope(raw);
  } catch {
    return json(400, { code: "NEXUS_ENVELOPE_INVALID" });
  }
  if (payload.contractVersion !== CATALOGUE_READ_REQUEST) return json(422, { code: "NEXUS_CONTRACT_UNSUPPORTED" });
  // Shared research only: the catalogue holds no tenant or private CRM data, and no caller may ask
  // this route for any other scope.
  if (payload.originatingProduct !== "prestige_nexus" || payload.dataScope !== "SHARED_RESEARCH") {
    return json(403, { code: "AIRE_CATALOGUE_SCOPE_DENIED" });
  }
  const section = typeof payload.section === "string" ? payload.section.toUpperCase() : "";
  if (!SECTIONS.has(section) || (section === "LISTED" && !options.listed)) return json(422, { code: "AIRE_CATALOGUE_SECTION_INVALID" });
  const after = payload.after ?? null;
  if (after !== null && (typeof after !== "string" || !UUID.test(after))) return json(422, { code: "AIRE_CATALOGUE_CURSOR_INVALID" });
  const requested = payload.limit ?? CATALOGUE_PAGE_LIMIT;
  if (!Number.isInteger(requested) || (requested as number) < 1) return json(422, { code: "AIRE_CATALOGUE_LIMIT_INVALID" });
  const limit = Math.min(requested as number, CATALOGUE_PAGE_LIMIT);

  let page: Record<string, unknown>;
  try {
    page = section === "LISTED"
      ? listedPage(await options.listed!(new Date(now - LISTED_MARGIN_MS).toISOString()), after as string | null, limit)
      : await options.rpc("aire_industry_nexus_catalogue", { p: { section, after, limit } }) as Record<string, unknown>;
  } catch {
    return json(503, { code: "AIRE_CATALOGUE_READ_FAILED" });
  }
  return json(200, {
    contractVersion: READ_MODEL,
    requestId: typeof payload.requestId === "string" ? payload.requestId.slice(0, 120) : null,
    authority: "AIRE_PROPOSALS_NEXUS_DECIDES_IDENTITY",
    ...page,
  });
}
