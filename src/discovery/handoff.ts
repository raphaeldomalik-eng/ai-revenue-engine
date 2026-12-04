// Nexus handoff readiness for discovered events and relationships. AIRE creates no new cross-product
// contract: first-party event evidence already reaches Nexus as eventCandidates inside the existing
// nexus.source-discovery-result.v2 (stored executor results), and Nexus owns canonical events,
// creative entities, venues and their relationships. Structured-provider evidence has no Nexus
// provider class yet (nexus.research-result.v1 allows GOOGLE_PLACES, PUBLIC_WEB, COMPANIES_HOUSE,
// APOLLO, OPENAI), so provider-only events are held until Nexus versions a contract for them.
// Nothing here sends, publishes or creates canonical records.
import { PROVIDER_ALLOWANCES } from "../nexus/contracts.ts";

export type HandoffState = "CARRIED_BY_SOURCE_DISCOVERY_RESULT" | "HELD_CONTRACT_GAP" | "HELD_CONFLICT" | "NEXUS_CANONICAL";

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
  contractGap: { provider: string; missingFrom: "nexus.research-result.v1"; heldEvents: number } | null;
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
  return { eventId: event.id, state: "HELD_CONTRACT_GAP", reason: `Only ${providers.join(", ") || "provider"} evidence; Nexus has no contract provider class for it yet.` };
}

export function buildHandoffSummary(events: DiscoveredEventRow[]): HandoffSummary {
  const counts: Record<HandoffState, number> = { CARRIED_BY_SOURCE_DISCOVERY_RESULT: 0, HELD_CONTRACT_GAP: 0, HELD_CONFLICT: 0, NEXUS_CANONICAL: 0 };
  const handoffs = events.map(eventHandoff);
  for (const handoff of handoffs) counts[handoff.state] += 1;
  return {
    contract: "nexus.source-discovery-result.v2",
    sent: false,
    publicationAuthorised: false,
    counts,
    contractGap: counts.HELD_CONTRACT_GAP ? { provider: "TICKETMASTER", missingFrom: "nexus.research-result.v1", heldEvents: counts.HELD_CONTRACT_GAP } : null,
    events: handoffs,
  };
}
