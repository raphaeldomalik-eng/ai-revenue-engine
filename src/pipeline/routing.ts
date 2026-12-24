// Phase 1 routing: four separate decisions (PRD section 11) and one machine-readable next action
// (section 13). Pure and deterministic: no provider, AI, database or communication side effect.
// Entity classification here is an AIRE proposal backed by supplied evidence; when the subject
// carries a Nexus canonical ID the authority is recorded as NEXUS_CANONICAL and AIRE adds nothing
// canonical of its own.
import {
  DEFAULT_EXPANSION_POLICY, PIPELINE_ROUTE_VERSION,
  type CommercialDisposition, type EntityDisposition, type NextAction, type ObservationInput,
  type ProductDispositions, type ProviderAllowance, type WorkPurpose, type WorkSubmission,
} from "./contracts.ts";
import { domainKeyFor, type IdentityResolution } from "./identity.ts";

// Obvious irrelevant businesses stop without AI, human review, account or contact (section 12.3).
const STOP_BUSINESS_TYPES = new Set([
  "PETROL_STATION", "GAS_STATION", "FUEL_STATION", "SUPERMARKET", "CONVENIENCE_STORE", "PHARMACY", "CAR_WASH",
  "CAR_REPAIR", "CAR_DEALER", "BANK", "ATM", "PARKING", "DENTIST", "DOCTOR", "POST_OFFICE", "LAUNDRY", "STORAGE",
]);
const VENUE_BUSINESS_TYPES = new Set([
  "HOTEL", "CONFERENCE_CENTRE", "MUSIC_VENUE", "THEATRE", "ARENA", "STADIUM", "PUB", "BAR", "NIGHTCLUB",
  "BANQUETING_HALL", "EVENT_SPACE", "ARTS_CENTRE", "COMMUNITY_HALL", "CONCERT_HALL", "COMEDY_CLUB",
]);
const VENUE_ROLES = new Set(["EVENT_VENUE", "CONFERENCE_HOST", "WEDDING_VENUE", "MUSIC_VENUE", "LIVE_MUSIC", "THEATRE", "FESTIVAL_SITE"]);
const COMMERCIAL_ORGANISER_ROLES = new Set(["EVENT_AGENCY", "EVENT_ORGANISER", "PROMOTER", "FESTIVAL_ORGANISER", "CONFERENCE_ORGANISER", "VENUE_OPERATOR"]);
const MUSIC_SIGNALS = new Set(["MUSIC_VENUE", "LIVE_MUSIC", "PROMOTER", "ARTIST", "FESTIVAL", "FESTIVAL_ORGANISER", "CONCERT_HALL"]);
const VERIFIED_SOURCE_CLASSES = new Set(["OFFICIAL_FIRST_PARTY_PAGE", "OFFICIAL_FEED", "OPERATOR_SUPPLIED"]);

// A governed revisit lets a signed Prestige Nexus research job re-crawl a subject AIRE has already observed
// (Prestige-Nexus#137). Identity, duplicate linkage and evidence history are kept: the work reuses the matched
// subject key and the observation still records DUPLICATE_OBSERVATION with duplicateOf. The minimum interval is
// AIRE's, not the caller's, and the database enforces it again at submit (FRESH_RESULT_EXISTS within
// least(freshness_hours, REVISIT_MIN_INTERVAL_HOURS)).
export const REVISIT_REASONS = ["DUE_FOR_REVISIT", "EXTRACTION_REVISION", "PREVIOUS_ATTEMPT_NOT_EXECUTED"] as const;
export type RevisitReason = (typeof REVISIT_REASONS)[number];
export type RevisitIntent = { reason: RevisitReason; ref: string; attempt: number };
export const REVISIT_MIN_INTERVAL_HOURS = 12;

export type RouteOptions = { revisit?: RevisitIntent | null; now?: number };

export type RouteDecision = {
  routeVersion: string;
  entityDisposition: EntityDisposition;
  productDispositions: ProductDispositions;
  commercialDisposition: CommercialDisposition;
  nextAction: NextAction;
  nextActionReason: string;
  work: Omit<WorkSubmission, "observationId"> | null;
};

function signals(observation: ObservationInput) {
  const roles = new Set(observation.roles);
  const business = observation.businessType;
  const stop = Boolean(business && STOP_BUSINESS_TYPES.has(business)) && ![...roles].some((role) => VENUE_ROLES.has(role) || COMMERCIAL_ORGANISER_ROLES.has(role));
  const venue = observation.subjectEntityType === "VENUE"
    || Boolean(business && VENUE_BUSINESS_TYPES.has(business))
    || [...roles].some((role) => VENUE_ROLES.has(role));
  const organiser = [...roles].some((role) => COMMERCIAL_ORGANISER_ROLES.has(role)) || business === "EVENT_AGENCY";
  const music = [...roles].some((role) => MUSIC_SIGNALS.has(role)) || business === "MUSIC_VENUE" || observation.subjectEntityType === "CREATIVE_ENTITY";
  const classified = observation.subjectEntityType !== "UNKNOWN" || Boolean(business) || roles.size > 0;
  return { roles, business, stop, venue, organiser, music, classified };
}

function entityDisposition(observation: ObservationInput, identity: IdentityResolution, s: ReturnType<typeof signals>): EntityDisposition {
  const authority = identity.canonicalEntityId ? "NEXUS_CANONICAL" : s.classified ? "AIRE_PROPOSED" : "UNRESOLVED";
  const confidence = identity.canonicalEntityId ? "HIGH"
    : !s.classified ? "NONE"
      : ["OFFICIAL_FIRST_PARTY_PAGE", "OFFICIAL_FEED", "PROVIDER_API", "LEGAL_REGISTRY"].includes(observation.sourceClass) ? "MEDIUM" : "LOW";
  return {
    kind: observation.subjectEntityType,
    businessType: s.business,
    roles: [...s.roles].sort(),
    authority,
    confidence,
    evidenceRefs: observation.evidenceRefs,
  };
}

function productDispositions(observation: ObservationInput, s: ReturnType<typeof signals>): ProductDispositions {
  if (s.stop) {
    const reason = `${s.business} is outside every product projection.`;
    return {
      event_suite_resources: { disposition: "NOT_APPLICABLE", reason },
      last_train_home: { disposition: "NOT_APPLICABLE", reason },
      ticket_report: { disposition: "NOT_APPLICABLE", reason },
      prestige_global: { disposition: "NOT_APPLICABLE", reason },
    };
  }
  const market = observation.marketScope.toUpperCase();
  const resources = s.venue
    ? { disposition: "RELEVANT_CANDIDATE" as const, reason: "Venue type or roles make it a Resources venue-directory candidate, pending Resources eligibility review." }
    : observation.subjectEntityType === "UNKNOWN"
      ? { disposition: "UNASSESSED" as const, reason: "The entity is not yet classified." }
      : { disposition: "NOT_APPLICABLE" as const, reason: "Resources lists venues; this subject is not a venue." };
  const lth = s.music && market === "GB"
    ? { disposition: "RELEVANT_CANDIDATE" as const, reason: "UK music signal; LTH editorial intake decides relevance." }
    : market !== "GB" ? { disposition: "NOT_APPLICABLE" as const, reason: "Last Train Home projects the UK only." }
      : { disposition: "UNASSESSED" as const, reason: "No UK music signal in the supplied evidence." };
  const ticketReport = market === "ZA" && (s.venue || observation.subjectEntityType === "EVENT" || s.music)
    ? { disposition: "RELEVANT_CANDIDATE" as const, reason: "South African event or venue signal for Ticket Report review." }
    : { disposition: "NOT_APPLICABLE" as const, reason: "Ticket Report projects South Africa only." };
  const global = s.venue || observation.subjectEntityType === "EVENT" || s.music
    ? { disposition: "RELEVANT_CANDIDATE" as const, reason: "Live-discovery venue, event or performer signal." }
    : { disposition: "UNASSESSED" as const, reason: "No discovery signal yet." };
  return { event_suite_resources: resources, last_train_home: lth, ticket_report: ticketReport, prestige_global: global };
}

function commercialDisposition(observation: ObservationInput, s: ReturnType<typeof signals>): CommercialDisposition {
  const base = { relationship: "UNKNOWN" as const, lifecycle: "DISCOVERED" as const, decisionBasis: "DETERMINISTIC" as const, communicationAuthorised: false as const };
  if (s.stop) return { ...base, fit: "NOT_RELEVANT", productLenses: [], readiness: "STOP" };
  // Prestige Nexus sends AIRE music research only. Whatever the subject is (promoter, festival, venue), researching
  // it is not a sales signal: no lens, no readiness, nothing for a lead to be made from.
  if (observation.originatingProduct === "prestige_nexus") return { ...base, fit: "NOT_RELEVANT", productLenses: [], readiness: "NONE" };
  const lenses = [
    ...(s.venue ? ["VENUE_OPERATIONS"] : []),
    ...(s.organiser ? ["EVENT_MANAGEMENT"] : []),
  ];
  if (lenses.length) return { ...base, fit: "RELEVANT", productLenses: lenses, readiness: "RESEARCH" };
  if (observation.subjectEntityType === "CREATIVE_ENTITY") return { ...base, fit: "NOT_RELEVANT", productLenses: [], readiness: "NONE" };
  return { ...base, fit: "UNASSESSED", productLenses: [], readiness: "NONE" };
}

function extractorsFor(observation: ObservationInput, s: ReturnType<typeof signals>): string[] {
  if (!s.classified) return ["IDENTITY", "SOURCE_CLASSIFICATION"];
  const extractors = new Set(["IDENTITY", "PUBLIC_CONTACT"]);
  if (s.venue) { extractors.add("VENUE_FACTS"); extractors.add("EVENTS"); }
  if (s.music || s.organiser || observation.subjectEntityType === "EVENT") extractors.add("EVENTS");
  return [...extractors];
}

function workFor(
  observation: ObservationInput,
  identity: IdentityResolution,
  purpose: WorkPurpose,
  providerAllowances: ProviderAllowance[],
  requestedOutputs: string[],
  priority: number,
  payload: Record<string, unknown>,
): Omit<WorkSubmission, "observationId"> {
  const expandable = purpose === "SOURCE_DISCOVERY" && observation.observationKind !== "EXPANSION_CANDIDATE";
  return {
    idempotencyKey: `work:${purpose}:${observation.idempotencyKey}`.slice(0, 200),
    purpose,
    originatingProduct: observation.originatingProduct,
    subjectEntityType: observation.subjectEntityType,
    subjectKey: identity.subjectKey,
    subjectLabel: observation.subjectLabel,
    canonicalEntityId: identity.canonicalEntityId,
    triggerRef: `observation:${observation.idempotencyKey}`.slice(0, 512),
    requestedOutputs,
    providerAllowances,
    depth: 0,
    parentWorkId: null,
    expansionBudgetId: null,
    expansion: expandable ? { ...DEFAULT_EXPANSION_POLICY, marketScope: observation.marketScope } : null,
    requestBudget: 20,
    costCeilingMicroUsd: 0,
    freshnessHours: 168,
    originKey: domainKeyFor(observation.sourceUrl),
    priority,
    maxAttempts: 4,
    payload,
  };
}

export function routeObservation(observation: ObservationInput, identity: IdentityResolution, options: RouteOptions = {}): RouteDecision {
  const s = signals(observation);
  const revisit = options.revisit && observation.originatingProduct === "prestige_nexus" && options.revisit.attempt > 1 ? options.revisit : null;
  const decision = {
    routeVersion: PIPELINE_ROUTE_VERSION,
    entityDisposition: entityDisposition(observation, identity, s),
    productDispositions: productDispositions(observation, s),
    commercialDisposition: commercialDisposition(observation, s),
  };
  const done = (nextAction: NextAction, nextActionReason: string, work: RouteDecision["work"] = null): RouteDecision => ({ ...decision, nextAction, nextActionReason, work });
  const priority = 40 + (identity.canonicalEntityId ? 10 : 0) + (decision.productDispositions.event_suite_resources?.disposition === "RELEVANT_CANDIDATE" ? 10 : 0) + (decision.commercialDisposition.fit === "RELEVANT" ? 5 : 0);

  if (s.stop) return done("STOP", `${s.business} is an obvious non-event business; stopped without research.`);
  if (identity.identityState === "AMBIGUOUS") {
    return done("IDENTITY_REVIEW", `Conflicting Nexus identities (${identity.conflictingCanonicalIds.join(", ")}) claim this subject; Nexus must resolve it.`,
      workFor(observation, identity, "IDENTITY_REVIEW", [], ["IDENTITY_RESOLUTION"], priority, { conflictingCanonicalIds: identity.conflictingCanonicalIds }));
  }
  const verifiedSource = observation.sourceUrl && VERIFIED_SOURCE_CLASSES.has(observation.sourceClass) ? observation.sourceUrl : null;
  // A research job that names a different kind of subject than the site was first recorded as is read afresh under
  // the same subject key: the earlier reading was made as something else and does not answer this job.
  const retyped = observation.originatingProduct === "prestige_nexus" && observation.observationKind === "SOURCE_URL"
    && identity.identityState === "DUPLICATE_OBSERVATION" && identity.previousEntityType !== observation.subjectEntityType;
  if (identity.identityState === "DUPLICATE_OBSERVATION" && !((revisit || retyped) && verifiedSource && s.classified)) {
    return done("NO_ACTION", `Already observed as ${identity.subjectKey} (matched by ${identity.matchedBy ?? "subject key"}); the earlier observation carries the work.`);
  }
  if (identity.freshResult) {
    const completedAt = identity.freshResult.completedAt ? Date.parse(identity.freshResult.completedAt) : Number.NaN;
    const sinceHours = Number.isFinite(completedAt) ? ((options.now ?? Date.now()) - completedAt) / 3_600_000 : 0;
    if (!revisit && !retyped) return done("NO_ACTION", `Fresh evidence exists until ${identity.freshResult.freshUntil}; reused instead of re-crawling.`);
    if (sinceHours < REVISIT_MIN_INTERVAL_HOURS) {
      return done("NO_ACTION", `Revisit refused: last research of ${identity.subjectKey} completed ${identity.freshResult.completedAt}, inside the ${REVISIT_MIN_INTERVAL_HOURS}h minimum revisit interval.`);
    }
  }

  if (verifiedSource) {
    const extractors = extractorsFor(observation, s);
    const nextAction: NextAction = !s.classified ? "ENTITY_CLASSIFICATION" : extractors.includes("EVENTS") ? "EVENT_DISCOVERY" : "SOURCE_DISCOVERY";
    const reason = !s.classified
      ? "Unclassified subject with a verified first-party source; deterministic source classification comes first."
      : nextAction === "EVENT_DISCOVERY"
        ? "Verified first-party source for a venue, organiser or performer; crawl for events, facts and public contact routes."
        : "Verified first-party source; crawl for identity and public contact evidence.";
    const work = workFor(observation, identity, "SOURCE_DISCOVERY", ["PUBLIC_WEB"], extractors, priority, {
      verifiedSourceUrl: verifiedSource,
      requestedExtractors: extractors,
      venueName: s.venue ? observation.subjectLabel : null,
      subjectLabel: observation.subjectLabel,
      locality: observation.locality,
      marketScope: observation.marketScope,
      ...(revisit ? { revisit: { reason: revisit.reason, ref: revisit.ref, attempt: revisit.attempt, duplicateOf: identity.duplicateOf } } : {}),
    });
    if (retyped && !revisit) {
      return done(nextAction, `First recorded as ${identity.previousEntityType}, now researched as ${observation.subjectEntityType} under the same subject. ${reason}`,
        { ...work, freshnessHours: REVISIT_MIN_INTERVAL_HOURS });
    }
    if (!revisit || (identity.identityState !== "DUPLICATE_OBSERVATION" && !identity.freshResult)) return done(nextAction, reason, work);
    // The shorter freshness window makes the database's FRESH_RESULT_EXISTS check enforce the revisit interval and
    // gives the worker a new request key, so the revisit crawls instead of replaying the stored result.
    return done(nextAction, `Governed Nexus revisit (${revisit.reason}, attempt ${revisit.attempt}) of ${identity.subjectKey}${identity.duplicateOf ? `; duplicate of observation ${identity.duplicateOf} kept` : ""}. ${reason}`,
      { ...work, freshnessHours: REVISIT_MIN_INTERVAL_HOURS });
  }
  if (!s.classified) {
    return done("ENTITY_CLASSIFICATION", "Unclassified subject without a verified source; classification needs evidence that is not yet available.",
      workFor(observation, identity, "ENTITY_CLASSIFICATION", [], ["ENTITY_CLASSIFICATION"], priority, { sourceUrl: observation.sourceUrl }));
  }
  if (s.venue || s.organiser || observation.subjectEntityType === "ORGANISATION") {
    // Finding an official website needs a search or places provider; both are paid and held.
    return done("WEBSITE_RESOLUTION", observation.sourceUrl
      ? "Only a secondary source is known; the official website must be resolved before crawling."
      : "No verified website is known; website resolution is required before deterministic crawling.",
    workFor(observation, identity, "WEBSITE_RESOLUTION", ["GOOGLE_PLACES"], ["OFFICIAL_WEBSITE"], priority, { secondarySourceUrl: observation.sourceUrl }));
  }
  return done("DEFER", "No executable evidence gap for the supplied subject; wait for a verified source or a Nexus identity.");
}
