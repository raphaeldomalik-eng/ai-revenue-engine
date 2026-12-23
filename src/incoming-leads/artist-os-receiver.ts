// Receives sales enquiries from the Artist OS marketing site (artistos.co.uk/contact) into Incoming Leads.
//
// The caller is the Artist OS Production deployment, proved by its Vercel identity token: there is no shared secret to issue or rotate.
// The answer is "accepted" only after the database function has committed the enquiry. Nothing is sent to anyone: a person reads the
// lead in the operator queue and decides what to do.
import type { PipelineRpc } from "../pipeline/store.ts";
import type { ExpectedCaller, OidcResult } from "../security/vercel-oidc.ts";

export const ARTIST_OS_CONTRACT = "artist-os.sales-enquiry.v1";
export const ARTIST_OS_CALLER: ExpectedCaller = { projectId: "prj_hkFl2FkP7ux1NcVrUyzDslUmHY5U", environment: "production" };
export const PROJECT_TYPES: Record<string, string> = {
  website: "A bespoke artist website", connected: "A website with career-management tools", "fan-club": "Fan Club & Commerce",
  redesign: "An existing website redesign", management: "Management company / artist team", partnership: "Partnership or integration",
};
const MAX_BODY_BYTES = 40_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ATTRIBUTION = { source: 100, medium: 100, campaign: 100, term: 100, content: 100, clickIdType: 10, referrerHost: 253, landingPath: 200 } as const;

type Rec = Record<string, unknown>;
const rec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, min: number, max: number): string | null => {
  if (v === undefined || v === null) return min === 0 ? "" : null;
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length >= min && t.length <= max ? t : null;
};

/** The database payload for one enquiry, or null when anything is missing, too long or not in the contract. */
export function artistOsPayload(body: unknown): Rec | null {
  if (!rec(body) || body.contractVersion !== ARTIST_OS_CONTRACT || !rec(body.enquiry)) return null;
  const e = body.enquiry;
  const name = text(e.name, 1, 100), email = text(e.email, 3, 254), organisation = text(e.organisation, 1, 160), goal = text(e.goal, 10, 2000);
  const website = text(e.website, 0, 500), details = text(e.details, 0, 3000), noticeVersion = text(body.privacyNoticeVersion, 1, 80);
  const type = typeof e.type === "string" && Object.hasOwn(PROJECT_TYPES, e.type) ? e.type : null;
  if (typeof body.submissionId !== "string" || !UUID.test(body.submissionId)) return null;
  if (!name || !email || !EMAIL.test(email) || !organisation || !goal || website === null || details === null || !noticeVersion || !type) return null;
  const attribution: Rec = {};
  if (rec(body.attribution)) for (const [key, max] of Object.entries(ATTRIBUTION)) {
    const value = text(body.attribution[key], 1, max);
    if (value) attribution[key] = value;
  }
  return {
    sourceSystem: "artist_os", productCode: "artist-os", sourceCategory: "TALK_TO_SALES", environment: "PRODUCTION",
    sourceRecordId: body.submissionId, sourceDetail: `Artist OS sales enquiry: ${PROJECT_TYPES[type]}`, sourcePage: "https://artistos.co.uk/contact",
    contactName: name, submittedEmail: email, organisationName: organisation, campaignIdentifier: attribution.campaign ?? null, attribution,
    consentEvidence: { privacyNoticeVersion: noticeVersion, marketingConsentRequested: false },
    originalPayload: { enquiryType: "artist_os_sales", projectType: type, website, goal, details },
  };
}

const json = (status: number, body: Rec) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function handleArtistOsEnquiry(request: Request, deps: {
  verifyCaller: (token: string | null, expected: ExpectedCaller) => Promise<OidcResult>;
  rpc: PipelineRpc | null;
}): Promise<Response> {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
  const caller = await deps.verifyCaller(token, ARTIST_OS_CALLER);
  if (!caller.ok) return json(caller.code === "OIDC_KEYS_UNAVAILABLE" ? 503 : caller.code === "OIDC_CALLER_NOT_ALLOWED" ? 403 : 401, { code: caller.code });
  if (!deps.rpc) return json(503, { code: "ARTIST_OS_RECEIVER_NOT_CONFIGURED" });

  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json(413, { code: "PAYLOAD_TOO_LARGE" });
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return json(413, { code: "PAYLOAD_TOO_LARGE" });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return json(400, { code: "JSON_INVALID" }); }
  const payload = artistOsPayload(body);
  if (!payload) return json(422, { code: "ARTIST_OS_ENQUIRY_INVALID" });

  let result: unknown;
  try {
    result = await deps.rpc("ingest_artist_os_sales_enquiry", { p_payload: payload });
  } catch (error) {
    const message = error instanceof Error ? error.message : String((error as Rec | null)?.message ?? "");
    if (message.includes("ARTIST_OS_ENQUIRY_RATE_LIMITED")) return json(429, { code: "ARTIST_OS_ENQUIRY_RATE_LIMITED" });
    if (message.includes("ARTIST_OS_ENQUIRY_KEY_CONFLICT")) return json(409, { code: "ARTIST_OS_ENQUIRY_KEY_CONFLICT" });
    if (message.includes("ARTIST_OS_ENQUIRY_INVALID")) return json(422, { code: "ARTIST_OS_ENQUIRY_INVALID" });
    console.error(JSON.stringify({ event: "artist_os_enquiry_not_recorded" })); // never the enquiry itself
    return json(502, { code: "ARTIST_OS_ENQUIRY_NOT_RECORDED" });
  }
  const row = (Array.isArray(result) ? result[0] : result) as { submission_id?: unknown; outcome?: unknown } | null | undefined;
  if (typeof row?.submission_id !== "string" || !["created", "retry", "repeat"].includes(String(row.outcome))) return json(502, { code: "ARTIST_OS_ENQUIRY_NOT_RECORDED" });
  // The reference is the start of the submission's own id, so an operator can find it from what the enquirer quotes.
  return json(200, { status: "accepted", contractVersion: ARTIST_OS_CONTRACT, reference: `AOS-${row.submission_id.slice(0, 8).toUpperCase()}`, outcome: row.outcome });
}
