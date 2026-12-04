// Shared by the Production industry route and the loopback preview adapter.
import { PipelineStoreError } from "../pipeline/store.ts";
import { entityHandoff, intelligenceReadiness, privacySafeDossier, relationshipHandoff } from "./projections.ts";
import type { IndustryStore, ReviewDecision } from "./store.ts";

const PLAIN_ERRORS: Record<string, [number, string]> = {
  AIRE_PIPELINE_MEMBER_REQUIRED: [403, "Active Revenue Engine membership is required."],
  AIRE_PIPELINE_WRITER_REQUIRED: [403, "Active operator access is required."],
  AIRE_PIPELINE_REASON_REQUIRED: [400, "Give a reason of at least five characters."],
  AIRE_INDUSTRY_ENTITY_NOT_FOUND: [404, "Industry record not found."],
  AIRE_INDUSTRY_RELATIONSHIP_NOT_FOUND: [404, "Relationship not found."],
  AIRE_INDUSTRY_DECISION_INVALID: [400, "Unknown review decision."],
  AIRE_INDUSTRY_WEAK_EVIDENCE: [409, "Only weak evidence supports this. Add a first-party or corroborating source before confirming or referring."],
  AIRE_INDUSTRY_RELATIONSHIP_ENDED: [409, "This relationship has ended. Reopen it with new evidence before confirming."],
  AIRE_INDUSTRY_NOT_QUALIFICATION_STRATEGY: [409, "Only promoters, event organisers, festivals and talent buyers go to sales qualification. Venues follow the welcome programme and suppliers the catalogue."],
  AIRE_INDUSTRY_PERSON_NOT_REFERRABLE: [409, "People are not referred as prospects. Refer the organisation they work for."],
  AIRE_INDUSTRY_MARKET_UNSUPPORTED: [409, "Prospect qualification covers GB and ZA only."],
  AIRE_INDUSTRY_CONFLICT_UNRESOLVED: [409, "Resolve the identity conflict before referring."],
};

export function industryFailure(error: unknown): { status: number; body: { code: string; message: string } } {
  const code = error instanceof PipelineStoreError ? error.code : "AIRE_PIPELINE_STORE_FAILED";
  const [status, message] = PLAIN_ERRORS[code] ?? [503, "The industry catalogue is unavailable until its migration is applied."];
  return { status, body: { code, message } };
}

const FILTER_KEYS = ["q", "role", "kind", "genre", "market", "locality", "relation", "strategy", "limit", "offset"] as const;

export function directoryFilters(params: URLSearchParams | Record<string, unknown>) {
  const read = (key: string) => params instanceof URLSearchParams ? params.get(key) : params[key];
  const filters: Record<string, string | number> = {};
  for (const key of FILTER_KEYS) {
    const value = read(key);
    if (value === null || value === undefined || value === "") continue;
    filters[key] = key === "limit" || key === "offset" ? Math.max(0, Math.min(1000, Number(value) || 0)) : String(value).slice(0, 120);
  }
  return filters;
}

export async function industryRead(store: IndustryStore, view: string, params: URLSearchParams) {
  if (view === "directory") {
    const directory = await store.directory(directoryFilters(params));
    return { directory: { ...directory, items: (directory.items ?? []).map((item: Record<string, any>) => ({ ...item, handoff: entityHandoff(item as any) })) } };
  }
  if (view === "dossier") {
    const dossier = privacySafeDossier(await store.dossier(String(params.get("id") ?? "")));
    return {
      dossier: {
        ...dossier,
        handoff: entityHandoff({ ...(dossier.entity as any) }),
        relationships: (dossier.relationships ?? []).map((relationship: Record<string, any>) => ({ ...relationship, handoff: relationshipHandoff(relationship as any) })),
      },
    };
  }
  const overview = await store.overview();
  const reviewQueue = (overview.reviewQueue ?? []).map((row: Record<string, any>) => ({ ...row, handoff: relationshipHandoff(row as any) }));
  const { entityStates = [], relationshipStates = [], ...rest } = overview;
  return {
    overview: {
      ...rest,
      reviewQueue,
      intelligence: intelligenceReadiness({
        entities: entityStates.map((row: any) => ({ kind: row.kind, reviewState: row.reviewState, canonicalEntityId: row.canonical ? "nexus" : null, n: row.n })),
        relationships: relationshipStates,
        cities: (overview.cities ?? []).length,
        genres: Object.keys(overview.genres ?? {}).length,
        events: Number(overview.linkedEvents ?? 0),
      }),
    },
  };
}

const DECISIONS: ReadonlySet<string> = new Set(["CONFIRM", "REJECT", "MARK_ENDED", "REOPEN"]);

export async function industryAction(store: IndustryStore, body: Record<string, unknown>) {
  if (body.action === "REVIEW_RELATIONSHIP") {
    const decision = String(body.decision ?? "");
    if (!DECISIONS.has(decision)) throw new PipelineStoreError("AIRE_INDUSTRY_DECISION_INVALID");
    return await store.reviewRelationship(String(body.relationshipId ?? ""), decision as ReviewDecision, String(body.reason ?? ""));
  }
  if (body.action === "REFER_FOR_QUALIFICATION") {
    return await store.referForQualification(String(body.entityId ?? ""), String(body.reason ?? ""));
  }
  return null;
}
