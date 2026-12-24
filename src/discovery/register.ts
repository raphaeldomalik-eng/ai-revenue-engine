// Shared event register and graph expansion for event discovery.
//
// Provider and first-party evidence for the same real-world occurrence resolve to one AIRE-proposed
// event (keyed by provider event ID and by venue + local date + headliner/title), so the same gig is
// never created twice across sources or products. Venues, performers and promoters named by the
// evidence are routed through the Slice 3 intake (identity reuse, dispositions, next action) under
// the parent's expansion budget, and the edges between them are recorded as AIRE proposals for
// Nexus. Nothing here creates canonical entities, LTH gigs, Ticket Report listings or publications.
import { normalizeDomainKey } from "../nexus/source-discovery/emerging-artist-expansion.ts";
import type { EntityType } from "../pipeline/contracts.ts";
import { intakeObservation, type ExpansionContext, type IntakeResult } from "../pipeline/intake.ts";
import type { PipelineStore } from "../pipeline/store.ts";
import {
  EVENT_BATCH_SIZE, MAX_EVENTS_PER_RESULT, MAX_SUBJECTS_PER_RESULT, isStreetAddress, occurrenceKeys, sha, slug,
  type DiscoveryContext, type NormalisedEvent, type Relation,
} from "./contracts.ts";
import type { DiscoveryStore } from "./store.ts";

export type RegisterSummary = {
  received: number;
  created: number;
  matched: number;
  evidenceReused: number;
  conflicts: number;
  unplaced: number;
  truncatedEvents: number;
  relationships: number;
  subjects: { routed: number; replayed: number; duplicates: number; spawned: number; held: number; stopped: number; deferred: number; truncated: number };
};

type SubjectSpec = {
  key: string;
  entityType: Extract<EntityType, "VENUE" | "CREATIVE_ENTITY" | "ORGANISATION">;
  label: string;
  locality: string | null;
  externalRefs: Array<{ system: string; id: string }>;
  sourceUrl: string | null;
  officialSource: boolean;
  roles: string[];
  evidenceRef: string;
  sourceKind: NormalisedEvent["sourceKind"];
};

function sourceKeyFor(url: string) {
  try { return `source:${normalizeDomainKey(url)}`; } catch { return null; }
}

export async function registerEvents(params: {
  store: PipelineStore;
  discovery: DiscoveryStore;
  events: NormalisedEvent[];
  context: DiscoveryContext;
  // Bounded follow-up work. Without a budget, subjects are recorded but nothing executable is spawned.
  expansion: ExpansionContext | null;
  // Performers whose own sites the crawl-level expansion already routed: performer name -> subject key.
  knownPerformerSubjects?: ReadonlyMap<string, string>;
  /** True once the worker no longer holds the item: whoever holds it registers the same result, so this one stops. */
  claimLost?: () => boolean;
  /** Asked between batches; it throws when another worker may hold the item. */
  confirmClaim?: () => Promise<void>;
  /** A run taking over an unfinished one: links are recorded again for evidence already held, as it may have none. */
  resume?: boolean;
}): Promise<RegisterSummary> {
  const { store, discovery, context } = params;
  const summary: RegisterSummary = {
    received: params.events.length, created: 0, matched: 0, evidenceReused: 0, conflicts: 0, unplaced: 0,
    truncatedEvents: Math.max(0, params.events.length - MAX_EVENTS_PER_RESULT), relationships: 0,
    subjects: { routed: 0, replayed: 0, duplicates: 0, spawned: 0, held: 0, stopped: 0, deferred: 0, truncated: 0 },
  };
  const routedSubjects = new Map<string, string>();
  // Distinct subjects past the cap: one venue named on 200 events is one subject left out.
  const overCap = new Set<string>();
  const known = new Map([...(params.knownPerformerSubjects ?? new Map<string, string>())].map(([name, key]) => [slug(name), key]));
  // An artist's own site is the performer: link its events to the crawled subject itself.
  if (context.sourceSubject?.entityType === "CREATIVE_ENTITY" && context.sourceSubject.label) {
    known.set(slug(context.sourceSubject.label), context.sourceSubject.subjectKey);
  }

  // Route one named subject once per result; returns the resolved pipeline subject key.
  const route = async (spec: SubjectSpec): Promise<string> => {
    const existing = routedSubjects.get(spec.key);
    if (existing) return existing;
    if (routedSubjects.size >= MAX_SUBJECTS_PER_RESULT) {
      summary.subjects.truncated = overCap.add(spec.key).size;
      return spec.key;
    }
    // Without a budget an official site is recorded as a secondary mention: no unbounded new root.
    const executable = Boolean(params.expansion) && spec.officialSource && spec.sourceUrl;
    const result: IntakeResult = await intakeObservation({
      idempotencyKey: `discovery-subject:${sha(`${spec.entityType}:${spec.key}`)}`,
      originatingProduct: context.originatingProduct,
      observationKind: spec.sourceKind === "PROVIDER" ? "PROVIDER_RECORD" : "ENTITY_MENTION",
      subjectEntityType: spec.entityType,
      subjectLabel: spec.label,
      externalRefs: spec.externalRefs,
      sourceUrl: spec.sourceUrl,
      sourceClass: executable ? "OFFICIAL_FIRST_PARTY_PAGE" : spec.sourceKind === "PROVIDER" ? "PROVIDER_API" : "SECONDARY_PUBLIC_WEB",
      evidenceRefs: [spec.evidenceRef],
      roles: spec.roles,
      locality: spec.locality,
      marketScope: context.market,
    }, store, params.expansion ?? undefined);
    summary.subjects.routed += 1;
    if (result.observationOutcome === "REPLAYED") summary.subjects.replayed += 1;
    else if (result.identityState === "DUPLICATE_OBSERVATION") summary.subjects.duplicates += 1;
    if (result.work?.outcome === "STOPPED") summary.subjects.stopped += 1;
    else if (result.work?.state === "HELD") summary.subjects.held += 1;
    else if (result.work?.outcome === "CREATED") summary.subjects.spawned += 1;
    else if (!result.work && result.nextAction === "DEFER") summary.subjects.deferred += 1;
    routedSubjects.set(spec.key, result.subjectKey);
    return result.subjectKey;
  };

  const relate = async (fromKey: string, fromType: string, fromLabel: string | null, relation: Relation, toKey: string, toType: string, toLabel: string | null, evidenceRef: string, sourceKind: string) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    await discovery.recordRelationship({ fromKey, fromType, fromLabel, relation, toKey, toType, toLabel, evidenceRefs: [evidenceRef], sourceKind });
    summary.relationships += 1;
  };

  for (const [index, event] of params.events.slice(0, MAX_EVENTS_PER_RESULT).entries()) {
    if (index && index % EVENT_BATCH_SIZE === 0) await params.confirmClaim?.();
    if (params.claimLost?.()) throw Object.assign(new Error("AIRE_PIPELINE_LEASE_LOST"), { code: "AIRE_PIPELINE_LEASE_LOST" });
    const keys = occurrenceKeys(event);
    if (!keys.length || !event.venue) {
      // Without a venue there is no occurrence to reconcile; the evidence stays in the stored result.
      summary.unplaced += 1;
      continue;
    }

    // Venue: the crawled venue itself, or a venue named by the provider / another site.
    const venue = event.venue;
    // Only a street address: the event keeps the text as written and no venue is identified or created from it.
    const unidentified = !venue.providerId && isStreetAddress(venue.label);
    const venueKey = unidentified ? "" : venue.subjectKey && context.sourceSubject?.subjectKey === venue.subjectKey
      ? venue.subjectKey
      : await route({
        key: venue.providerId ? `ext:${(venue.provider ?? "provider").toLowerCase()}:${venue.providerId.toLowerCase()}` : `name:venue:${slug(venue.label)}:${slug(venue.locality) || "any"}`,
        entityType: "VENUE", label: venue.label, locality: venue.locality,
        externalRefs: venue.provider && venue.providerId ? [{ system: venue.provider.toLowerCase(), id: venue.providerId }] : [],
        sourceUrl: venue.officialUrl, officialSource: Boolean(venue.officialUrl), roles: ["EVENT_VENUE"],
        evidenceRef: event.evidenceRef, sourceKind: event.sourceKind,
      });

    const recorded = await discovery.recordEvent({
      keys,
      fingerprint: event.fingerprint,
      title: event.title,
      localDate: event.localDate,
      startAt: event.startAt,
      timezone: event.timezone,
      status: event.status,
      venueSubjectKey: venueKey,
      venueLabel: venue.label,
      locality: venue.locality,
      market: event.market,
      // ISO-2 from the page or the provider's venue record, or null (unknown). Never the scope market.
      venueCountryCode: venue.countryCode ?? null,
      latitude: venue.latitude,
      longitude: venue.longitude,
      scopeKey: context.scopeKey,
      performers: event.performers.map((performer) => performer.name),
      // Event contract v2: position is the order the source lists acts in; the billing role stays UNKNOWN because
      // no source states headliner or support in a structured way. Coordinates keep where they came from.
      performerDetails: event.performers.map((performer, position) => ({
        name: performer.name, position, billingRole: "UNKNOWN", participation: "ADVERTISED",
        provider: performer.provider, providerId: performer.providerId,
      })),
      promoters: event.organisers.filter((organiser) => organiser.name).map((organiser) => ({ name: organiser.name, provider: organiser.provider, providerId: organiser.providerId })),
      coordinatesBasis: venue.latitude === null || venue.longitude === null ? null : venue.provider ? "PROVIDER_VENUE" : "VENUE_PAGE",
      ticketUrl: event.ticketUrl,
      sourceKind: event.sourceKind,
      provider: event.provider,
      externalId: event.externalId,
      sourceUrl: event.sourceUrl,
      evidenceRef: event.evidenceRef,
      workItemId: context.workItemId,
      observedAt: event.observedAt,
    });
    if (recorded.outcome === "CREATED") summary.created += 1;
    else if (recorded.outcome === "MATCHED" || recorded.outcome === "LINEUP_REFRESHED") summary.matched += 1;
    else summary.evidenceReused += 1;
    if (recorded.conflicts?.length) summary.conflicts += 1;
    // Repeat evidence adds nothing new to the graph. A site's own events are linked again all the same, as the run that
    // first recorded one may have died before its links (the same rows, never doubles). Provider repeats are too many.
    if (recorded.outcome === "EVIDENCE_REUSED" && !params.resume && event.sourceKind !== "FIRST_PARTY") continue;

    const eventKey = `event:${recorded.eventId}`;
    await relate(eventKey, "EVENT", event.title, "OCCURS_AT", venueKey, "VENUE", venue.label, event.evidenceRef, event.sourceKind);
    if (event.sourceKind === "PROVIDER" && event.externalId) {
      await relate(`provider:${event.provider.toLowerCase()}:event:${event.externalId}`, "PROVIDER_RECORD", null, "REFERENCES", eventKey, "EVENT", event.title, event.evidenceRef, event.sourceKind);
    }
    if (venue.officialUrl) {
      const source = sourceKeyFor(venue.officialUrl);
      if (source) await relate(source, "SOURCE", venue.officialUrl, "IS_OFFICIAL_SOURCE_FOR", venueKey, "VENUE", venue.label, event.evidenceRef, event.sourceKind);
    }

    for (const performer of event.performers) {
      const performerSlug = slug(performer.name);
      if (performerSlug.length < 2) continue;
      // Performers whose own site the crawl expansion routed already have a subject; link to it.
      const artistKey = known.get(performerSlug) ?? await route({
          key: performer.providerId ? `ext:${(performer.provider ?? "provider").toLowerCase()}:${performer.providerId.toLowerCase()}` : `name:creative_entity:${performerSlug}:any`,
          entityType: "CREATIVE_ENTITY", label: performer.name, locality: null,
          externalRefs: performer.provider && performer.providerId ? [{ system: performer.provider.toLowerCase(), id: performer.providerId }] : [],
          sourceUrl: performer.officialUrl, officialSource: Boolean(performer.officialUrl), roles: ["ARTIST"],
          evidenceRef: event.evidenceRef, sourceKind: event.sourceKind,
        });
      await relate(artistKey, "CREATIVE_ENTITY", performer.name, "PERFORMS_AT", eventKey, "EVENT", event.title, event.evidenceRef, event.sourceKind);
      if (performer.officialUrl) {
        const source = sourceKeyFor(performer.officialUrl);
        if (source) await relate(source, "SOURCE", performer.officialUrl, "IS_OFFICIAL_SOURCE_FOR", artistKey, "CREATIVE_ENTITY", performer.name, event.evidenceRef, event.sourceKind);
      }
    }

    const comparableName = (value: string) => value.toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");
    for (const organiser of event.organisers) {
      if (slug(organiser.name).length < 3) continue;
      // Do not spawn a duplicate URL-less ORGANISATION job when a venue lists itself as its own organiser.
      if (comparableName(organiser.name) === comparableName(venue.label)) {
        await relate(venueKey, "VENUE", venue.label, "PROMOTES", eventKey, "EVENT", event.title, event.evidenceRef, event.sourceKind);
        continue;
      }
      const organiserKey = await route({
        key: organiser.providerId ? `ext:${(organiser.provider ?? "provider").toLowerCase()}:promoter:${organiser.providerId.toLowerCase()}` : `name:organisation:${slug(organiser.name)}:any`,
        entityType: "ORGANISATION", label: organiser.name, locality: null,
        externalRefs: organiser.provider && organiser.providerId ? [{ system: `${organiser.provider.toLowerCase()}-promoter`, id: organiser.providerId }] : [],
        sourceUrl: null, officialSource: false, roles: ["PROMOTER"],
        evidenceRef: event.evidenceRef, sourceKind: event.sourceKind,
      });
      await relate(organiserKey, "ORGANISATION", organiser.name, "PROMOTES", eventKey, "EVENT", event.title, event.evidenceRef, event.sourceKind);
    }
  }
  return summary;
}
