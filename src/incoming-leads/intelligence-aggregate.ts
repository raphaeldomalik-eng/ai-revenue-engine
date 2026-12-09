// Signed, read-only intake analytics for Prestige Intelligence.
//
// Prestige Intelligence signs the existing `x-nexus-timestamp` / `x-nexus-signature` envelope with its
// OWN server-only secret (`AIRE_INTAKE_PI_HMAC_SECRET`), the same per-product principal pattern as the
// Chartmetric broker: the verifying secret fixes the caller. The shared `NEXUS_HMAC_SECRET` and the
// Chartmetric consumer secrets are refused as this identity.
//
// The handler reads one date range through the service-role function aire_intake_aggregate and returns
// counts only. It never writes, never returns a person, contact value, organisation, record id, free
// text or referral code, and never sends anything anywhere.
import type { PipelineRpc } from "../pipeline/store.ts";
import { NEXUS_MAX_AGE_SECONDS, NEXUS_MAX_BODY_BYTES, parseNexusEnvelope, verifyNexusSignature } from "../nexus/transport.ts";

export const INTAKE_AGGREGATE_REQUEST = "aire-local/intake-aggregate-read@1";
export const INTAKE_AGGREGATE_RESPONSE = "aire-local/intake-aggregate@1";
export const INTAKE_AGGREGATE_MIN_SECRET_LENGTH = 32;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const GRANULARITIES = new Set(["none", "day", "week", "month"]);
const OTHER_SECRET_ENVS = ["NEXUS_HMAC_SECRET", "AIRE_CHARTMETRIC_PI_HMAC_SECRET", "AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET", "AIRE_CHARTMETRIC_ACP_HMAC_SECRET"];

export type IntakeAggregateConfig =
  | { ok: true; secret: string }
  | { ok: false; code: "AIRE_INTAKE_AGGREGATE_CONFIGURATION_INVALID" | "AIRE_INTAKE_AGGREGATE_CONFIGURATION_MISSING"; detail: string };

/** Loads the Prestige Intelligence principal; ambiguity fails closed. Details name env keys only. */
export function loadIntakeAggregatePrincipal(env: Record<string, string | undefined> = process.env): IntakeAggregateConfig {
  const secret = env.AIRE_INTAKE_PI_HMAC_SECRET?.trim();
  if (!secret) return { ok: false, code: "AIRE_INTAKE_AGGREGATE_CONFIGURATION_MISSING", detail: "AIRE_INTAKE_PI_HMAC_SECRET is not set" };
  if (secret.length < INTAKE_AGGREGATE_MIN_SECRET_LENGTH) {
    return { ok: false, code: "AIRE_INTAKE_AGGREGATE_CONFIGURATION_INVALID", detail: `AIRE_INTAKE_PI_HMAC_SECRET is shorter than ${INTAKE_AGGREGATE_MIN_SECRET_LENGTH} characters` };
  }
  for (const key of OTHER_SECRET_ENVS) {
    if (env[key]?.trim() === secret) return { ok: false, code: "AIRE_INTAKE_AGGREGATE_CONFIGURATION_INVALID", detail: `AIRE_INTAKE_PI_HMAC_SECRET must differ from ${key}` };
  }
  return { ok: true, secret };
}

export type IntakeAggregateOptions = {
  enabled: boolean;
  config: IntakeAggregateConfig;
  rpc: PipelineRpc | null;
  now?: () => number;
};

const json = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

const validDate = (value: unknown): value is string =>
  typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

export async function handleIntakeAggregateRequest(request: Request, options: IntakeAggregateOptions): Promise<Response> {
  if (!options.enabled) return json(404, { code: "AIRE_INTAKE_AGGREGATE_NOT_AVAILABLE" });
  if (!options.config.ok || !options.rpc) {
    return json(503, { code: options.config.ok ? "AIRE_INTAKE_AGGREGATE_CONFIGURATION_MISSING" : options.config.code });
  }
  if (request.method !== "POST") return json(405, { code: "AIRE_INTAKE_AGGREGATE_METHOD_NOT_ALLOWED" });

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
  if (!verifyNexusSignature(signature, timestamp, raw, options.config.secret, now)) return json(401, { code: "NEXUS_SIGNATURE_INVALID" });

  let payload: Record<string, unknown>;
  try {
    payload = parseNexusEnvelope(raw);
  } catch {
    return json(400, { code: "NEXUS_ENVELOPE_INVALID" });
  }
  if (payload.contractVersion !== INTAKE_AGGREGATE_REQUEST) return json(422, { code: "NEXUS_CONTRACT_UNSUPPORTED" });
  if (payload.originatingProduct !== "prestige_intelligence" || payload.dataScope !== "AGGREGATE_ONLY") {
    return json(403, { code: "AIRE_INTAKE_AGGREGATE_SCOPE_DENIED" });
  }
  const { from, to } = payload;
  if (!validDate(from) || !validDate(to) || to < from) return json(422, { code: "AIRE_INTAKE_AGGREGATE_RANGE_INVALID" });
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 > 731) {
    return json(422, { code: "AIRE_INTAKE_AGGREGATE_RANGE_TOO_LONG" });
  }
  const granularity = payload.granularity ?? "none";
  if (typeof granularity !== "string" || !GRANULARITIES.has(granularity)) return json(422, { code: "AIRE_INTAKE_AGGREGATE_GRANULARITY_INVALID" });

  let result: Record<string, unknown>;
  try {
    result = await options.rpc("aire_intake_aggregate", { p: { from, to, granularity } }) as Record<string, unknown>;
  } catch {
    return json(503, { code: "AIRE_INTAKE_AGGREGATE_READ_FAILED" });
  }
  return json(200, {
    contractVersion: INTAKE_AGGREGATE_RESPONSE,
    requestId: typeof payload.requestId === "string" ? payload.requestId.slice(0, 120) : null,
    dataScope: "AGGREGATE_ONLY",
    generatedAt: new Date(now).toISOString(),
    ...result,
  });
}
