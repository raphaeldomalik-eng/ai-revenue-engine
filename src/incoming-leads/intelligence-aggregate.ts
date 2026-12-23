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

  let result: AggregateDto;
  try {
    result = shapeIntakeAggregate(await options.rpc("aire_intake_aggregate", { p: { from, to, granularity } }), from, to);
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

// The outward response is an explicit allowlist: only these fields, only {key, count} / {period, count}
// rows, only finite non-negative integer counts. Anything else the database returns is dropped.
type Bucket = { key: string; count: number };
type AggregateDto = ReturnType<typeof shapeIntakeAggregate>;
const count = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error("AIRE_INTAKE_AGGREGATE_SHAPE_INVALID");
  return n;
};
const obj = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("AIRE_INTAKE_AGGREGATE_SHAPE_INVALID");
  return value as Record<string, unknown>;
};
const buckets = (value: unknown): Bucket[] => {
  if (!Array.isArray(value)) throw new Error("AIRE_INTAKE_AGGREGATE_SHAPE_INVALID");
  return value.map((row) => {
    const r = obj(row);
    if (typeof r.key !== "string") throw new Error("AIRE_INTAKE_AGGREGATE_SHAPE_INVALID");
    return { key: r.key.slice(0, 80), count: count(r.count) };
  });
};

export function shapeIntakeAggregate(raw: unknown, from: string, to: string) {
  const root = obj(raw);
  const s = obj(root.submissions);
  const l = obj(root.leads);
  const o = obj(root.opportunities);
  const coverage = obj(s.attributionCoverage);
  const c = obj(root.conversions);
  if (!Array.isArray(s.series)) throw new Error("AIRE_INTAKE_AGGREGATE_SHAPE_INVALID");
  const registrationTypes = buckets(s.byRegistrationType);
  for (const row of registrationTypes) {
    if (!REGISTRATION_TYPES.has(row.key)) throw new Error("AIRE_INTAKE_AGGREGATE_SHAPE_INVALID");
  }
  return {
    range: { from, to },
    submissions: {
      total: count(s.total),
      bySourceCategory: buckets(s.bySourceCategory),
      byRegistrationType: registrationTypes,
      // Which Prestige product the submission was for. Absent until migration 20261223150000 is applied.
      ...(s.byProductCode === undefined ? {} : { byProductCode: buckets(s.byProductCode) }),
      byUtmSource: buckets(s.byUtmSource),
      byUtmMedium: buckets(s.byUtmMedium),
      byUtmCampaign: buckets(s.byUtmCampaign),
      byCampaignIdentifier: buckets(s.byCampaignIdentifier),
      byResourceIdentifier: buckets(s.byResourceIdentifier),
      byTemplateIdentifier: buckets(s.byTemplateIdentifier),
      withLinkCode: count(s.withLinkCode),
      attributionCoverage: { utmSource: count(coverage.utmSource), utmMedium: count(coverage.utmMedium), utmCampaign: count(coverage.utmCampaign) },
      series: s.series.map((row) => {
        const r = obj(row);
        if (typeof r.period !== "string" || !DATE.test(r.period)) throw new Error("AIRE_INTAKE_AGGREGATE_SHAPE_INVALID");
        return { period: r.period, count: count(r.count) };
      }),
    },
    leads: {
      total: count(l.total),
      byStage: buckets(l.byStage),
      byClassification: buckets(l.byClassification),
      byOriginatingSourceCategory: buckets(l.byOriginatingSourceCategory),
      withOwner: count(l.withOwner),
      withOpportunity: count(l.withOpportunity),
    },
    opportunities: { total: count(o.total), byStage: buckets(o.byStage), withAttribution: count(o.withAttribution) },
    conversions: {
      // incoming-lead.v1 cannot carry a paid conversion, so it is reported as not measured, never as zero.
      paidConversionFeed: "NOT_MEASURED" as const,
      convertedOpportunities: count(c.convertedOpportunities),
    },
  };
}

// Controlled registration types (see migration 20261211090000). Anything else fails closed.
export const REGISTRATION_TYPES = new Set([
  "resource_download", "demo_request", "sales_enquiry",
  "ticketing_free_registration", "product_trial", "trial_unclassified", "(unclassified)", "(other)",
]);
