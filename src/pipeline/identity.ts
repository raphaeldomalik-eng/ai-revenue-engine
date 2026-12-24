// Duplicate detection and existing-identity reuse. AIRE never mints or merges canonical
// identity: it reuses a Nexus canonical ID when one was supplied (on this or an earlier
// observation of the same subject) and otherwise keys the subject deterministically so the same
// thing is not researched twice. Matching and merge authority stay with Prestige Nexus.
import { normalizeDomainKey } from "../nexus/source-discovery/emerging-artist-expansion.ts";
import type { IdentityState, ObservationInput } from "./contracts.ts";

export type IdentityMatch = {
  observationId: string;
  subjectKey: string;
  canonicalEntityId: string | null;
  identityState: IdentityState;
  subjectEntityType: string;
  createdAt: string;
};

export type IdentityLookup = {
  matches: IdentityMatch[];
  latestResult: { workId: string; state: string; completedAt: string | null; subjectKey: string; freshUntil: string | null; resultRef: string | null } | null;
};

export type IdentityResolution = {
  subjectKey: string;
  identityState: IdentityState;
  canonicalEntityId: string | null;
  duplicateOf: string | null;
  matchedBy: "CANONICAL_ID" | "EXTERNAL_REF" | "DOMAIN" | "NAME_LOCALITY" | null;
  conflictingCanonicalIds: string[];
  freshResult: IdentityLookup["latestResult"];
  // What the matched subject was recorded as, when an earlier observation was matched.
  previousEntityType?: string;
};

// Shared with the industry catalogue so its name keys match pipeline subject keys exactly.
export function subjectSlug(value: string) { return slug(value); }

function slug(value: string) {
  return value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ")
    .replace(/\b(the|ltd|limited|llp|plc|inc)\b/g, " ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function domainKeyFor(url: string | null): string | null {
  if (!url) return null;
  try { return normalizeDomainKey(url); } catch { return null; }
}

// Every key that could identify this subject, strongest first. The first is the subject key.
export function candidateSubjectKeys(observation: ObservationInput): string[] {
  const keys: string[] = [];
  if (observation.canonicalEntityId) keys.push(`canonical:${observation.canonicalEntityId.toLowerCase()}`);
  // Where Nexus names the site itself, its candidate refs are references only: several candidates share a site, and a
  // candidate can move to another one, so a ref must not join two sites.
  const bySite = observation.externalRefs.find((ref) => ref.system === "prestige_nexus_source");
  for (const ref of observation.externalRefs) {
    if (!bySite || ref.system !== "prestige_nexus_research") keys.push(`ext:${ref.system}:${ref.id.toLowerCase()}`);
  }
  // A site that is one property under a shared host is not the whole host.
  const domain = bySite?.id.includes("/") ? null : domainKeyFor(observation.sourceUrl);
  if (domain) keys.push(`domain:${domain}`);
  if (observation.subjectLabel) {
    const name = slug(observation.subjectLabel);
    if (name.length >= 3) keys.push(`name:${observation.subjectEntityType.toLowerCase()}:${name}:${observation.locality ? slug(observation.locality) : "any"}`);
  }
  return [...new Set(keys)].slice(0, 20);
}

const KEY_STRENGTH: Record<string, IdentityResolution["matchedBy"]> = { canonical: "CANONICAL_ID", ext: "EXTERNAL_REF", domain: "DOMAIN", name: "NAME_LOCALITY" };

export function resolveIdentity(observation: ObservationInput, lookup: IdentityLookup, priorKeys: readonly string[] = []): IdentityResolution {
  // Keys already recorded for this website come first, so a record made under another key is found again.
  const keys = [...priorKeys, ...candidateSubjectKeys(observation)];
  if (!keys.length) {
    return { subjectKey: `observation:${observation.idempotencyKey}`, identityState: "UNRESOLVED", canonicalEntityId: null, duplicateOf: null, matchedBy: null, conflictingCanonicalIds: [], freshResult: null };
  }
  const byKey = new Map(lookup.matches.map((match) => [match.subjectKey, match]));
  const hit = keys.map((key) => byKey.get(key)).find(Boolean) ?? null;
  const canonicalIds = new Set([observation.canonicalEntityId, ...lookup.matches.map((match) => match.canonicalEntityId)].filter((id): id is string => Boolean(id)).map((id) => id.toLowerCase()));
  const conflictingCanonicalIds = canonicalIds.size > 1 ? [...canonicalIds].sort() : [];
  const freshResult = lookup.latestResult && lookup.latestResult.freshUntil && Date.parse(lookup.latestResult.freshUntil) > Date.now() ? lookup.latestResult : null;

  if (conflictingCanonicalIds.length) {
    // Two Nexus identities claim the same subject: Nexus must resolve it, AIRE must not pick one.
    return { subjectKey: hit?.subjectKey ?? keys[0]!, identityState: "AMBIGUOUS", canonicalEntityId: null, duplicateOf: null, matchedBy: hit ? KEY_STRENGTH[hit.subjectKey.split(":")[0]!] ?? null : null, conflictingCanonicalIds, freshResult };
  }
  const canonicalEntityId = [...canonicalIds][0] ?? null;
  if (hit) {
    return {
      subjectKey: hit.subjectKey,
      identityState: "DUPLICATE_OBSERVATION",
      canonicalEntityId,
      duplicateOf: hit.observationId,
      previousEntityType: hit.subjectEntityType,
      matchedBy: KEY_STRENGTH[hit.subjectKey.split(":")[0]!] ?? null,
      conflictingCanonicalIds: [],
      freshResult,
    };
  }
  const subjectKey = canonicalEntityId ? `canonical:${canonicalEntityId}` : keys[0]!;
  const identityState: IdentityState = canonicalEntityId ? "CANONICAL_MATCH" : keys.some((key) => key.startsWith("ext:") || key.startsWith("domain:")) ? "CANDIDATE_MATCH" : "UNRESOLVED";
  return { subjectKey, identityState, canonicalEntityId, duplicateOf: null, matchedBy: canonicalEntityId ? "CANONICAL_ID" : null, conflictingCanonicalIds: [], freshResult };
}
