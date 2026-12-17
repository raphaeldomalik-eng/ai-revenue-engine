// Relationship processing (Slice 5). Turns evidenced statements into industry profiles and
// relationships, reusing the Slice 3 intake for every non-person party (identity reuse, dispositions,
// bounded follow-up work) so a party named by several sites, in several roles, is one record.
//
// Circular discovery is bounded three ways:
//   1. the shared expansion budget and depth limit of the parent crawl (Slice 3);
//   2. a per-root visit ledger: a root reaches each subject at most once (agency -> artist -> agency
//      is refused as a cycle) and may start at most MAX_FOLLOW_UPS_PER_ROOT follow-ups;
//   3. known dead sources (404/410 retained by the crawler) and weak evidence never start a crawl.
// People are recorded by name and role only; they are never crawled or routed as prospects.
import type { ExpansionContext } from "../pipeline/intake.ts";
import { intakeObservation } from "../pipeline/intake.ts";
import type { PipelineStore } from "../pipeline/store.ts";
import {
  MAX_FOLLOW_UPS_PER_ROOT, industryKindFor, partyKeys, pipelineEntityType, sha,
  type ExtractionResult, type IndustryMention, type IndustryRole, type PartyRef,
} from "./contracts.ts";
import { sourceName, type SourceSubject } from "./extract.ts";
import type { ListeningIdentifier } from "./listening.ts";
import type { IndustryStore } from "./store.ts";

export type IndustryContext = {
  originatingProduct: string;
  market: string;
  workItemId: string | null;
  rootKey: string;
  source: SourceSubject;
  // Bounded follow-up work. Without it, parties are recorded and nothing executable is spawned.
  expansion: ExpansionContext | null;
  isTerminalUrl?: (url: string) => Promise<boolean>;
};

export type IndustrySummary = {
  mentions: number;
  truncated: number;
  listening?: ListeningIdentifier[];
  entities: { created: number; matched: number; conflicts: number };
  relationships: { created: number; matched: number; evidenceReused: number; conflicts: number; ended: number };
  followUps: { spawned: number; held: number; reused: number; cycles: number; rootLimit: number; deadSources: number; weakNotFollowed: number; recordOnly: number };
};

type Party = Exclude<PartyRef, { ref: "SOURCE" }>;

// Pipeline routing understands these role tokens; the rest are carried through as recorded roles.
const PIPELINE_ROLE: Partial<Record<IndustryRole, string>> = {
  ARTIST: "ARTIST", BAND: "ARTIST", PERFORMER: "ARTIST", DJ: "ARTIST",
  PROMOTER: "PROMOTER", EVENT_ORGANISER: "EVENT_ORGANISER", FESTIVAL: "FESTIVAL_ORGANISER", VENUE: "LIVE_MUSIC",
};

function sourceKeys(source: SourceSubject): string[] {
  const kind = industryKindFor(source.entityType);
  const keys = [source.subjectKey];
  if (source.label) keys.push(...partyKeys({ name: source.label, kind, roles: [], officialUrl: source.sourceUrl, locality: source.locality }));
  return [...new Set(keys)];
}

export async function processIndustryExtraction(params: {
  store: PipelineStore;
  industry: IndustryStore;
  extraction: ExtractionResult;
  context: IndustryContext;
}): Promise<IndustrySummary> {
  const { store, industry, extraction, context } = params;
  const summary: IndustrySummary = {
    mentions: extraction.mentions.length, truncated: extraction.truncated,
    ...(extraction.source.listening ? { listening: extraction.source.listening } : {}),
    entities: { created: 0, matched: 0, conflicts: 0 },
    relationships: { created: 0, matched: 0, evidenceReused: 0, conflicts: 0, ended: 0 },
    followUps: { spawned: 0, held: 0, reused: 0, cycles: 0, rootLimit: 0, deadSources: 0, weakNotFollowed: 0, recordOnly: 0 },
  };
  // Page-title wording never becomes the recorded name of a source.
  const source = { ...context.source, label: sourceName(context.source.label, context.source.sourceUrl) };
  const tally = (result: { outcome: string; conflicts: unknown[] }) => {
    if (result.outcome === "CREATED") summary.entities.created += 1; else summary.entities.matched += 1;
    if (result.conflicts.length) summary.entities.conflicts += 1;
  };

  // The crawled subject describes itself on its own verified site: strong evidence of its roles.
  const ownKeys = sourceKeys(source);
  const self = await industry.recordEntity({
    keys: ownKeys, kind: industryKindFor(source.entityType), label: source.label ?? source.subjectKey, roles: extraction.source.roles,
    locality: source.locality, market: context.market, officialUrl: new URL(source.sourceUrl).origin + "/", genres: extraction.source.genres,
    evidenceRef: extraction.source.evidenceRef ?? `${source.subjectKey}#self`, strength: "STRONG", workItemId: context.workItemId,
  });
  tally(self);
  const sourceKey = ownKeys[0]!;
  // The root itself counts as visited, so a page deeper in the graph naming it back is a cycle.
  if (context.expansion?.depth === 1) await industry.visit(context.rootKey, partyKeys({ name: source.label ?? sourceKey, kind: industryKindFor(source.entityType), roles: [], officialUrl: source.sourceUrl, locality: source.locality })[0] ?? sourceKey, 0, MAX_FOLLOW_UPS_PER_ROOT);

  const resolved = new Map<string, string>();
  const resolve = async (party: Party, mention: IndustryMention): Promise<string> => {
    const keys = partyKeys(party);
    const cacheKey = keys[0] ?? `${party.kind}:${party.name}`;
    const cached = resolved.get(cacheKey);
    if (cached) return cached;
    let primary = keys[0]!;
    const type = pipelineEntityType(party.kind);
    if (type) {
      // Decide whether this party may start a follow-up crawl, cheapest refusal first.
      let follow = false;
      if (context.expansion && party.officialUrl) {
        if (mention.strength === "WEAK") summary.followUps.weakNotFollowed += 1;
        else if (await context.isTerminalUrl?.(party.officialUrl)) summary.followUps.deadSources += 1;
        else {
          const visit = await industry.visit(context.rootKey, primary, context.expansion.depth, MAX_FOLLOW_UPS_PER_ROOT);
          if (visit === "CYCLE") summary.followUps.cycles += 1;
          else if (visit === "ROOT_LIMIT") summary.followUps.rootLimit += 1;
          else follow = true;
        }
      } else summary.followUps.recordOnly += 1;
      const intake = await intakeObservation({
        idempotencyKey: `industry-subject:${sha(`${type}:${primary}`)}`,
        originatingProduct: context.originatingProduct,
        observationKind: "ENTITY_MENTION",
        subjectEntityType: type,
        subjectLabel: party.name,
        externalRefs: [],
        // A named official site gives identity (domain key) but is crawled only when followed.
        sourceUrl: party.officialUrl,
        sourceClass: follow ? "OFFICIAL_FIRST_PARTY_PAGE" : "SECONDARY_PUBLIC_WEB",
        evidenceRefs: [mention.evidenceRef],
        roles: [...new Set(party.roles.map((role) => PIPELINE_ROLE[role] ?? role))],
        locality: party.locality,
        marketScope: context.market,
      }, store, follow ? context.expansion! : undefined);
      if (follow && intake.work?.outcome === "CREATED" && intake.work.state !== "HELD") summary.followUps.spawned += 1;
      else if (follow && intake.work) summary.followUps.held += 1;
      // A followed party already known from an earlier observation is reused, not crawled again.
      else if (follow) summary.followUps.reused += 1;
      primary = intake.subjectKey;
    }
    const recorded = await industry.recordEntity({
      keys: [...new Set([primary, ...keys])], kind: party.kind, label: party.name, roles: party.roles, locality: party.locality,
      market: context.market, officialUrl: party.kind === "PERSON" ? null : party.officialUrl, evidenceRef: mention.evidenceRef,
      strength: mention.strength, workItemId: context.workItemId,
    });
    tally(recorded);
    resolved.set(cacheKey, primary);
    return primary;
  };

  for (const mention of extraction.mentions) {
    const fromKey = mention.from.ref === "SOURCE" ? sourceKey : await resolve(mention.from as Party, mention);
    const toKey = mention.to.ref === "SOURCE" ? sourceKey : await resolve(mention.to as Party, mention);
    if (fromKey === toKey) continue;
    const involvesSource = mention.from.ref === "SOURCE" || mention.to.ref === "SOURCE";
    const result = await industry.recordRelationship({
      fromKey, toKey, relation: mention.relation, assertion: mention.assertion, strength: mention.strength, confidence: mention.confidence,
      sourceKind: mention.strength === "WEAK" ? "SECONDARY" : involvesSource ? "FIRST_PARTY_SUBJECT" : "FIRST_PARTY_THIRD",
      sourceUrl: mention.sourceUrl, evidenceRef: mention.evidenceRef, excerpt: mention.excerpt, observedAt: mention.observedAt,
      // Stable across crawls of the same page: the same statement seen again is reused, not re-counted.
      fingerprint: sha(`industry:${mention.relation}:${fromKey}:${toKey}:${mention.assertion}:${mention.sourceUrl}:${mention.excerpt ?? ""}`, 48),
      workItemId: context.workItemId,
    });
    if (result.outcome === "CREATED") summary.relationships.created += 1;
    else if (result.outcome === "MATCHED") summary.relationships.matched += 1;
    else summary.relationships.evidenceReused += 1;
    if (result.reviewState === "CONFLICT") summary.relationships.conflicts += 1;
    if (result.isCurrent === false) summary.relationships.ended += 1;
  }
  return summary;
}
