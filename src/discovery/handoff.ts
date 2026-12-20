// Nexus handoff readiness for discovered events and relationships. AIRE creates no new cross-product
// contract: first-party event evidence already reaches Nexus as eventCandidates inside the existing
// nexus.source-discovery-result.v2 (stored executor results), and Nexus owns canonical events,
// creative entities, venues and their relationships. Structured-provider evidence has no Nexus
// provider class (nexus.research-result.v1 allows GOOGLE_PLACES, PUBLIC_WEB, COMPANIES_HOUSE, APOLLO, OPENAI),
// but provider-only events do not need one: the existing event catalogue read already carries them to Nexus.
// Nothing here sends, publishes or creates canonical records.
import { PROVIDER_ALLOWANCES } from "../nexus/contracts.ts";

export type HandoffState = "CARRIED_BY_SOURCE_DISCOVERY_RESULT" | "CARRIED_BY_EVENT_CATALOGUE_READ" | "HELD_CONFLICT" | "NEXUS_CANONICAL";

export type DiscoveredEventRow = {
  id: string;
  title: string;
  local_date?: string;
  localDate?: string;
  review_state?: string;
  reviewState?: string;
  providers?: string[];
  canonical_event_id?: string | null;
  canonicalEventId?: string | null;
};

export type EventHandoff = { eventId: string; state: HandoffState; reason: string };

export type HandoffSummary = {
  contract: "nexus.source-discovery-result.v2";
  sent: false;
  publicationAuthorised: false;
  counts: Record<HandoffState, number>;
  events: EventHandoff[];
};

const NEXUS_PROVIDER_CLASSES: ReadonlySet<string> = new Set(PROVIDER_ALLOWANCES);

export function eventHandoff(event: DiscoveredEventRow): EventHandoff {
  const canonical = event.canonicalEventId ?? event.canonical_event_id ?? null;
  const review = event.reviewState ?? event.review_state ?? "CANDIDATE";
  const providers = event.providers ?? [];
  if (canonical) return { eventId: event.id, state: "NEXUS_CANONICAL", reason: "Nexus already holds the canonical event; AIRE adds evidence only." };
  if (review === "CONFLICT") return { eventId: event.id, state: "HELD_CONFLICT", reason: "Sources disagree on date, time or status; Nexus review is needed before any handoff." };
  if (providers.some((provider) => NEXUS_PROVIDER_CLASSES.has(provider))) {
    return { eventId: event.id, state: "CARRIED_BY_SOURCE_DISCOVERY_RESULT", reason: "First-party evidence is already in the stored source-discovery result for Nexus." };
  }
  // Provider-only events travel in the EVENTS section of aire-local/industry-catalogue-read@1, which Nexus pulls
  // into integration.research_event_occurrence as PRIVATE_RESEARCH (provider names are not a closed vocabulary
  // there). The provider's retention and removal rules apply on both sides of that pull.
  return { eventId: event.id, state: "CARRIED_BY_EVENT_CATALOGUE_READ", reason: `${providers.join(", ") || "Provider"} evidence is offered to Nexus as private research through the event catalogue read.` };
}

export function buildHandoffSummary(events: DiscoveredEventRow[]): HandoffSummary {
  const counts: Record<HandoffState, number> = { CARRIED_BY_SOURCE_DISCOVERY_RESULT: 0, CARRIED_BY_EVENT_CATALOGUE_READ: 0, HELD_CONFLICT: 0, NEXUS_CANONICAL: 0 };
  const handoffs = events.map(eventHandoff);
  for (const handoff of handoffs) counts[handoff.state] += 1;
  return {
    contract: "nexus.source-discovery-result.v2",
    sent: false,
    publicationAuthorised: false,
    counts,
    events: handoffs,
  };
}
