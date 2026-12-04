// Read projections prepared for the Music section of Prestige Intelligence, and their handoff
// readiness. AIRE creates no cross-product contract and writes nothing to Intelligence or Nexus:
// Intelligence reads through governed Nexus contracts, so what can travel today is what an existing
// Nexus contract can carry, and everything else is held as a named contract dependency owned by
// Prestige Nexus (and, for the receiving screens, Prestige Intelligence). Receiving-product
// acceptance is reported as not started until those owners record it.
import { ENTITY_TYPES } from "../nexus/contracts.ts";

export const READ_MODEL = "aire-local/music-industry-read-model@1";

export type EntityHandoffState = "NEXUS_CANONICAL" | "READY_AS_RESEARCH_FACTS" | "HELD_PERSON_CONTRACT_GAP" | "HELD_CONFLICT";
export type RelationshipHandoffState = "CARRIED_AS_EVENT_EVIDENCE" | "HELD_RELATIONSHIP_CONTRACT_GAP" | "HELD_UNVERIFIED" | "HELD_CONFLICT" | "HISTORICAL_ONLY";

// `n` lets grouped rows (one row per state combination) count as many records.
type EntityRow = { kind: string; reviewState?: string; canonicalEntityId?: string | null; n?: number };
type RelationshipRow = { relation: string; verificationState: string; reviewState?: string; isCurrent?: boolean; n?: number };

const NEXUS_ENTITY_TYPES: ReadonlySet<string> = new Set(ENTITY_TYPES);

export function entityHandoff(entity: EntityRow): { state: EntityHandoffState; reason: string } {
  if (entity.canonicalEntityId) return { state: "NEXUS_CANONICAL", reason: "Nexus holds the canonical record; AIRE adds evidence only." };
  if (entity.reviewState === "CONFLICT") return { state: "HELD_CONFLICT", reason: "Identity keys or kinds disagree; Nexus identity review first." };
  if (entity.kind === "PERSON" || !NEXUS_ENTITY_TYPES.has(entity.kind)) {
    return { state: "HELD_PERSON_CONTRACT_GAP", reason: "Nexus entity types have no person; managers, agents and publicists wait for a Nexus contract extension." };
  }
  return { state: "READY_AS_RESEARCH_FACTS", reason: "Name, official site and locality fit proposed facts in nexus.research-result.v1 for Nexus matching." };
}

export function relationshipHandoff(relationship: RelationshipRow): { state: RelationshipHandoffState; reason: string } {
  if (relationship.isCurrent === false) return { state: "HISTORICAL_ONLY", reason: "Ended or rejected; kept as history, never offered as current." };
  if (relationship.reviewState === "CONFLICT" || relationship.verificationState === "DISPUTED") return { state: "HELD_CONFLICT", reason: "Sources disagree; review before anything leaves AIRE." };
  if (relationship.relation === "PERFORMS_AT") return { state: "CARRIED_AS_EVENT_EVIDENCE", reason: "Performances already travel as event candidates in nexus.source-discovery-result.v2." };
  if (!["CORROBORATED", "OPERATOR_CONFIRMED", "NEXUS_CONFIRMED"].includes(relationship.verificationState)) {
    return { state: "HELD_UNVERIFIED", reason: "Single-source or weak evidence stays inside AIRE." };
  }
  return { state: "HELD_RELATIONSHIP_CONTRACT_GAP", reason: "Verified, but Nexus has no industry relationship contract yet." };
}

// Contract dependencies escalated through Atlas. Descriptions only: identifiers are assigned by the
// owning repository, never invented here.
export const CONTRACT_DEPENDENCIES = [
  { owner: "Prestige Nexus", need: "Person entities (manager, agent, publicist, talent buyer) with privacy rules", blocks: ["Professional dossiers", "Relationship explorer"] },
  { owner: "Prestige Nexus", need: "Industry roles and evidenced, dated relationships with verification state", blocks: ["Organisation profiles", "Relationship explorer", "Industry directory roles"] },
  { owner: "Prestige Nexus", need: "Structured event-provider evidence class for Ticketmaster (research-result provider vocabulary)", blocks: ["Live Circuit provider-only events"] },
  { owner: "Prestige Intelligence", need: "Music section consumer for the Nexus projections above", blocks: ["All Music section screens"] },
] as const;

export type IntelligenceReadiness = ReturnType<typeof intelligenceReadiness>;

export function intelligenceReadiness(params: {
  entities: EntityRow[];
  relationships: RelationshipRow[];
  cities: number;
  genres: number;
  events: number;
}) {
  const entityCounts: Record<EntityHandoffState, number> = { NEXUS_CANONICAL: 0, READY_AS_RESEARCH_FACTS: 0, HELD_PERSON_CONTRACT_GAP: 0, HELD_CONFLICT: 0 };
  for (const entity of params.entities) entityCounts[entityHandoff(entity).state] += entity.n ?? 1;
  const relationshipCounts: Record<RelationshipHandoffState, number> = { CARRIED_AS_EVENT_EVIDENCE: 0, HELD_RELATIONSHIP_CONTRACT_GAP: 0, HELD_UNVERIFIED: 0, HELD_CONFLICT: 0, HISTORICAL_ONLY: 0 };
  for (const relationship of params.relationships) relationshipCounts[relationshipHandoff(relationship).state] += relationship.n ?? 1;
  const entityTotal = Object.values(entityCounts).reduce((sum, count) => sum + count, 0);
  const relationshipTotal = Object.values(relationshipCounts).reduce((sum, count) => sum + count, 0);
  const projection = (name: string, localState: "READY_LOCAL" | "EMPTY", handoff: "PARTIAL_VIA_EXISTING_CONTRACTS" | "BLOCKED_CONTRACT_GAP", detail: string) =>
    ({ name, localState, handoff, detail });
  return {
    readModel: READ_MODEL,
    receivingProduct: "prestige_intelligence" as const,
    section: "Music",
    route: "Intelligence reads Prestige Nexus. AIRE writes nothing to Intelligence and publishes nothing.",
    receivingAcceptance: "NOT_STARTED" as const,
    sent: false as const,
    publicationAuthorised: false as const,
    projections: [
      projection("Industry directory", entityTotal ? "READY_LOCAL" : "EMPTY", "PARTIAL_VIA_EXISTING_CONTRACTS", "Search and filter by role, kind, evidenced genre, market, city and relationship. Organisations, artists and venues can reach Nexus as research facts; roles cannot yet."),
      projection("Artist and professional dossiers", entityTotal ? "READY_LOCAL" : "EMPTY", "BLOCKED_CONTRACT_GAP", "Roles, relationships with evidence and history, events. Professionals are people, which Nexus cannot represent yet."),
      projection("Organisation profiles", entityTotal ? "READY_LOCAL" : "EMPTY", "PARTIAL_VIA_EXISTING_CONTRACTS", "Identity facts travel today; roster, staff and suppliers wait for the relationship contract."),
      projection("Relationship explorer", relationshipTotal ? "READY_LOCAL" : "EMPTY", "BLOCKED_CONTRACT_GAP", "Evidenced, dated, verified relationships with conflicts. Needs the Nexus relationship contract."),
      projection("City intelligence", params.cities ? "READY_LOCAL" : "EMPTY", "PARTIAL_VIA_EXISTING_CONTRACTS", "Counts by city and role group; venues and events already carry location through existing contracts."),
      projection("Artist discovery and Live Circuit", params.events ? "READY_LOCAL" : "EMPTY", "PARTIAL_VIA_EXISTING_CONTRACTS", "Performances join Slice 4 events; first-party events travel in source-discovery results, provider-only events wait for the Ticketmaster evidence class."),
    ],
    entityCounts,
    relationshipCounts,
    genresEvidenced: params.genres,
    contractDependencies: CONTRACT_DEPENDENCIES,
  };
}

// Contact privacy for every projection: no contact values, people reduced to name, roles and the
// organisation that published them.
export function privacySafeDossier<T extends { entity?: Record<string, unknown> }>(dossier: T): T {
  if (!dossier.entity || dossier.entity.kind !== "PERSON") return dossier;
  const { officialUrl: _url, genreEvidence: _genres, ...entity } = dossier.entity as Record<string, unknown>;
  return { ...dossier, entity };
}
