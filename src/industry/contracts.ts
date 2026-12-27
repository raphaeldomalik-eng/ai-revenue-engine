// Music industry catalogue vocabulary (Slice 5). AIRE-local execution state, not a cross-product
// contract: roles and relationships are AIRE proposals backed by evidence. Prestige Nexus stays the
// canonical identity and relationship authority; nothing here is a new Nexus contract.
import { createHash } from "node:crypto";
import { domainKeyFor, subjectSlug } from "../pipeline/identity.ts";
import type { ListeningIdentifier } from "./listening.ts";
import type { ListedName } from "./lists.ts";

export const INDUSTRY_KINDS = ["PERSON", "ORGANISATION", "CREATIVE_ENTITY", "VENUE"] as const;
export type IndustryKind = (typeof INDUSTRY_KINDS)[number];

export const ROLE_GROUPS = {
  artists: ["ARTIST", "BAND", "PERFORMER", "DJ"],
  professionals: ["MANAGER", "BOOKING_AGENT", "PROMOTER", "PRODUCER", "PUBLICIST", "TALENT_BUYER"],
  organisations: ["RECORD_LABEL", "BOOKING_AGENCY", "MANAGEMENT_COMPANY", "PUBLISHER", "DISTRIBUTOR"],
  venues: ["VENUE", "VENUE_OPERATOR", "FESTIVAL", "EVENT_ORGANISER"],
  suppliers: ["PRODUCTION_SUPPLIER", "SOUND_SUPPLIER", "LIGHTING_SUPPLIER", "STAGING_SUPPLIER", "MARKETING_SERVICE", "PR_AGENCY", "EVENT_SERVICES"],
} as const;
export const INDUSTRY_ROLES = Object.values(ROLE_GROUPS).flat() as IndustryRole[];
export type IndustryRole = (typeof ROLE_GROUPS)[keyof typeof ROLE_GROUPS][number];

export const RELATIONS = [
  "MANAGES", "BOOKS", "REPRESENTS_PR", "SIGNED_TO", "PUBLISHED_BY", "DISTRIBUTED_BY", "PRODUCED_BY",
  "PROMOTES_AT", "PERFORMS_AT", "OPERATES", "ORGANISES", "EMPLOYED_BY", "MEMBER_OF", "SUPPLIES", "BOOKS_TALENT_FOR",
] as const;
export type Relation = (typeof RELATIONS)[number];

export const RELATION_LABELS: Record<Relation, string> = {
  MANAGES: "manages", BOOKS: "books (agent)", REPRESENTS_PR: "handles PR for", SIGNED_TO: "signed to", PUBLISHED_BY: "published by",
  DISTRIBUTED_BY: "distributed by", PRODUCED_BY: "produced by", PROMOTES_AT: "promotes at", PERFORMS_AT: "performs at",
  OPERATES: "operates", ORGANISES: "organises", EMPLOYED_BY: "works at", MEMBER_OF: "member of", SUPPLIES: "supplies", BOOKS_TALENT_FOR: "books talent for",
};

export type Strength = "STRONG" | "MODERATE" | "WEAK";
export type Assertion = "CURRENT" | "ENDED" | "DENIED";
export type SourceKind = "FIRST_PARTY_SUBJECT" | "FIRST_PARTY_COUNTERPARTY" | "FIRST_PARTY_THIRD" | "PROVIDER" | "SECONDARY";

// A party named by evidence. "SOURCE" is the subject whose official site was crawled.
export type PartyRef =
  | { ref: "SOURCE" }
  | { ref?: undefined; name: string; kind: IndustryKind; roles: IndustryRole[]; officialUrl: string | null; locality: string | null; worksFor?: string | null };

// One evidenced statement extracted deterministically from a page or a stored result.
export type IndustryMention = {
  from: PartyRef;
  relation: Relation;
  to: PartyRef;
  assertion: Assertion;
  strength: Strength;
  confidence: number;
  sourceUrl: string;
  excerpt: string | null;
  observedAt: string;
  evidenceRef: string;
};

export type SourceProfile = {
  // Roles evidenced for the crawled subject itself (e.g. an agency site describing itself).
  roles: IndustryRole[];
  genres: string[];
  evidenceRef: string | null;
  // Listening profiles an artist links from its own pages (src/industry/listening.ts). Absent on retained results
  // extracted before this field existed.
  listening?: ListeningIdentifier[];
  // Names repeated on the source's own roster, line-up or releases pages (src/industry/lists.ts). No relationship
  // is asserted by a listing. Never set for a venue.
  listed?: ListedName[];
  /** Names read but not kept, for want of room in the stored record. */
  listedDropped?: number;
  /** Set with `listed`: what the source is called, and which reader read the names. */
  listedBy?: string;
  listedVersion?: string;
  /** Set with `listed`: when each listed page was read. A page read earlier and reused keeps its first date. */
  listedPageReadAt?: Record<string, string>;
};

export type ExtractionResult = { source: SourceProfile; mentions: IndustryMention[]; truncated: number };

export const MAX_MENTIONS_PER_RESULT = 60;
export const MAX_ROSTER_ENTRIES = 40;
// Follow-up crawls one research root may start through the industry graph, on top of the shared
// expansion budget. Revisits from the same root are refused outright (cycle).
export const MAX_FOLLOW_UPS_PER_ROOT = 12;

export const sha = (value: string, length = 40) => createHash("sha256").update(value).digest("hex").slice(0, length);
export const slug = (value: string | null | undefined) => (value ? subjectSlug(value) : "");

const ORG_HINT = /\b(management|mgmt|agency|agents?|artists|entertainment|records|recordings|music(?:\s+group)?|songs|tunes|editions|catalog(?:ue)?|sync|studios?|group|ltd|limited|llp|inc|publishing|publisher|distribution|productions?|presents|promotions?|events|festival|audio|sound|lighting|staging|pr|press|media|collective|label)\b/i;

export function looksLikeOrganisation(name: string) { return ORG_HINT.test(name); }

// Identity keys in pipeline form, strongest first, so an industry party and a pipeline subject for
// the same thing share keys (one record, several roles).
export function partyKeys(party: Exclude<PartyRef, { ref: "SOURCE" }>): string[] {
  const keys: string[] = [];
  const domain = domainKeyFor(party.officialUrl);
  if (domain && party.kind !== "PERSON") keys.push(`domain:${domain}`);
  const name = slug(party.name);
  if (party.kind === "PERSON") {
    // People are only ever keyed within the organisation that publishes them: no person is matched
    // across organisations on name alone.
    keys.push(`person:${name}:${slug(party.worksFor) || "unattached"}`);
  } else if (name.length >= 3) {
    const pipelineType = party.kind === "VENUE" ? "venue" : party.kind === "CREATIVE_ENTITY" ? "creative_entity" : "organisation";
    keys.push(`name:${pipelineType}:${name}:${party.locality ? slug(party.locality) : "any"}`);
    // A venue named with its city is keyed by that city only: "Albert Hall, Manchester" and an Albert
    // Hall elsewhere are different places, so no city-agnostic key may join them.
    if (party.locality && party.kind !== "VENUE") keys.push(`name:${pipelineType}:${name}:any`);
  }
  return [...new Set(keys)];
}

export function pipelineEntityType(kind: IndustryKind): "ORGANISATION" | "CREATIVE_ENTITY" | "VENUE" | null {
  return kind === "PERSON" ? null : kind;
}

export function industryKindFor(entityType: string): IndustryKind {
  return entityType === "VENUE" ? "VENUE" : entityType === "CREATIVE_ENTITY" ? "CREATIVE_ENTITY" : "ORGANISATION";
}
