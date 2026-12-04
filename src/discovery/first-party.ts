// First-party event evidence: event candidates the existing deterministic crawler extracted from a
// verified official website (JSON-LD, ICS, HTML event extractors). Normalised into the same shape
// as provider evidence so both meet in the shared event register.
import type { validateSourceDiscoveryResult } from "../nexus/contracts.ts";
import { eventStatus, sha, type DiscoveryContext, type NormalisedEvent, type PerformerRef } from "./contracts.ts";

type DiscoveryResult = ReturnType<typeof validateSourceDiscoveryResult>;
type EventCandidate = DiscoveryResult["eventCandidates"][number];

function localDateOf(candidate: EventCandidate, timezone: string | null): string | null {
  if (!candidate.startAt) return null;
  const instant = new Date(candidate.startAt);
  if (Number.isNaN(instant.getTime())) return null;
  if (candidate.timePrecision === "DATE_ONLY") return candidate.startAt.slice(0, 10);
  try {
    // The local calendar date at the venue, so a 23:30 show is not filed under the next UTC day.
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
  } catch {
    return candidate.startAt.slice(0, 10);
  }
}

export function normaliseFirstPartyEvents(result: DiscoveryResult, context: DiscoveryContext, fallbackTimezone: string | null): { events: NormalisedEvent[]; undated: number } {
  const subject = context.sourceSubject;
  const venueSite = subject?.entityType === "VENUE";
  const artistSite = subject?.entityType === "CREATIVE_ENTITY";
  const events: NormalisedEvent[] = [];
  let undated = 0;
  for (const candidate of result.eventCandidates) {
    const timezone = candidate.timezone ?? fallbackTimezone;
    const localDate = localDateOf(candidate, timezone);
    if (!localDate) { undated += 1; continue; }
    // A venue's own site inherits the venue; an artist's own site inherits the performer
    // (nexus.source-entity-classification.v1 inheritance directives). Nothing else is inherited.
    const venueLabel = candidate.venueText ?? (venueSite ? subject?.label ?? null : null);
    const performers: PerformerRef[] = candidate.performers.length
      ? candidate.performers.slice(0, 20).map((name) => ({ name: name.slice(0, 200), provider: null, providerId: null, officialUrl: null, genres: [] }))
      : artistSite && subject?.label ? [{ name: subject.label, provider: null, providerId: null, officialUrl: subject.sourceUrl, genres: [] }] : [];
    if (artistSite && subject?.label && performers[0] && performers[0].name === subject.label) performers[0].officialUrl = subject.sourceUrl;
    events.push({
      sourceKind: "FIRST_PARTY",
      provider: "PUBLIC_WEB",
      externalId: candidate.sourceExternalId ?? null,
      title: candidate.title.slice(0, 300),
      localDate,
      startAt: candidate.timePrecision === "DATE_ONLY" ? null : candidate.startAt,
      timezone,
      status: eventStatus(candidate.eventStatus),
      venue: venueLabel ? {
        label: venueLabel.slice(0, 300),
        subjectKey: venueSite && (!candidate.venueText || candidate.venueText === subject?.label) ? subject!.subjectKey : null,
        locality: venueSite ? subject?.locality ?? null : null,
        countryCode: context.market,
        postalCode: null,
        latitude: null,
        longitude: null,
        provider: null,
        providerId: null,
        officialUrl: venueSite ? subject?.sourceUrl ?? null : null,
      } : null,
      performers,
      organisers: candidate.organiser ? [{ name: candidate.organiser.slice(0, 200), provider: null, providerId: null }] : [],
      ticketUrl: candidate.ticketUrl ?? null,
      sourceUrl: candidate.sourceEventUrl,
      evidenceRef: `${context.resultRef}#event:${sha(candidate.sourceEventUrl)}`,
      fingerprint: sha(`first-party:${candidate.sourceFingerprint}:${candidate.startAt ?? ""}:${candidate.eventStatus ?? ""}`, 48),
      market: context.market,
      observedAt: candidate.observedAt,
    });
  }
  return { events, undated };
}
