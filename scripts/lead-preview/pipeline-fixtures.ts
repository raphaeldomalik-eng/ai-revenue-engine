// Isolated acceptance fixtures for the AIRE pipeline. Fictional `.example` subjects only.
// The fixture executor replaces network crawling in the loopback preview: it returns
// deterministic source-discovery results and makes no request of any kind.
import { createHash } from 'node:crypto';
import { CONTRACTS } from '../../src/nexus/contracts.ts';
import type { SourceDiscoveryRequest } from '../../src/nexus/contracts.ts';

export const pipelineSeedObservations = [
  { idempotencyKey: 'preview-harbour-rooms', subjectEntityType: 'VENUE', subjectLabel: 'Harbour Rooms', sourceUrl: 'https://harbour-rooms.example/', sourceClass: 'OPERATOR_SUPPLIED', businessType: 'MUSIC_VENUE', roles: ['LIVE_MUSIC'], locality: 'Bristol' },
  { idempotencyKey: 'preview-grand-hotel', subjectEntityType: 'VENUE', subjectLabel: 'The Grand Hotel Brighton', sourceUrl: 'https://grand-hotel-brighton.example/', sourceClass: 'OFFICIAL_FIRST_PARTY_PAGE', businessType: 'HOTEL', roles: ['EVENT_VENUE', 'CONFERENCE_HOST'], locality: 'Brighton' },
  { idempotencyKey: 'preview-bright-events', subjectEntityType: 'ORGANISATION', subjectLabel: 'Bright Events Ltd', sourceUrl: null, sourceClass: 'PROVIDER_API', businessType: 'EVENT_AGENCY', roles: ['EVENT_ORGANISER'], locality: 'Leeds' },
  { idempotencyKey: 'preview-seafront-fuel', subjectEntityType: 'PLACE', subjectLabel: 'Seafront Fuel', sourceUrl: null, sourceClass: 'PROVIDER_API', businessType: 'PETROL_STATION', roles: [], locality: 'Hove' },
  { idempotencyKey: 'preview-closed-hall', subjectEntityType: 'VENUE', subjectLabel: 'Closed Hall', sourceUrl: 'https://closed-hall.example/', sourceClass: 'OFFICIAL_FIRST_PARTY_PAGE', businessType: 'COMMUNITY_HALL', roles: ['EVENT_VENUE'], locality: 'Bath' },
  { idempotencyKey: 'preview-slow-arts', subjectEntityType: 'VENUE', subjectLabel: 'Slow Arts Centre', sourceUrl: 'https://slow-arts-centre.example/', sourceClass: 'OFFICIAL_FIRST_PARTY_PAGE', businessType: 'ARTS_CENTRE', roles: ['EVENT_VENUE'], locality: 'Exeter' },
  { idempotencyKey: 'preview-harbour-rooms-dup', subjectEntityType: 'VENUE', subjectLabel: 'Harbour Rooms', sourceUrl: 'https://www.harbour-rooms.example/whats-on', sourceClass: 'SECONDARY_PUBLIC_WEB', businessType: 'MUSIC_VENUE', roles: ['LIVE_MUSIC'], locality: 'Bristol' },
].map((seed) => ({ ...seed, originatingProduct: 'ai_revenue_engine', observationKind: 'SOURCE_URL', marketScope: 'GB', evidenceRefs: [`preview-fixture:${seed.idempotencyKey}`], observedAt: '2026-12-04T09:00:00.000Z' }));

const observedAt = '2026-12-04T09:30:00.000Z';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

// Dated listings let the Slice 4 register reconcile them with provider evidence for the same night
// (Cairn Echo, 15 Jan 2027, is also in the Ticketmaster-shaped discovery fixture).
function event(performer: string, links: string[], ticketUrl: string | null = null, startAt: string | null = null) {
  return {
    title: `${performer} live`, sourceEventUrl: `https://harbour-rooms.example/events/${performer.toLowerCase().replace(/\W+/g, '-')}`,
    sourcePageUrl: 'https://harbour-rooms.example/events', performers: [performer], outboundArtistUrls: links, ticketUrl,
    ...(startAt ? { startAt, timezone: 'Europe/London', timePrecision: 'EXPLICIT_INSTANT', venueText: 'Harbour Rooms' } : {}),
    sourceFingerprint: sha(performer), observedAt,
  };
}

export async function previewFixtureExecutor(input: unknown) {
  const request = input as SourceDiscoveryRequest;
  const host = new URL(request.verifiedSourceUrl).hostname;
  const failing = host === 'closed-hall.example' ? { status: 'BLOCKED', retryable: false, warning: 'robots.txt disallows the events path (fixture)' }
    : host === 'slow-arts-centre.example' ? { status: 'FAILED', retryable: true, warning: 'HTTP 503 from origin (fixture)' } : null;
  const fact = (fieldName: string, value: unknown) => ({ subjectEntityType: request.subjectReference.entityType, canonicalEntityId: request.subjectReference.canonicalEntityId, fieldName, value, evidenceRef: `source:${sha(host)}:${fieldName}`, confidence: 0.8, observedAt });
  return {
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_RESULT_V1,
    discoveryRequestId: request.discoveryRequestId,
    idempotencyKey: request.idempotencyKey,
    subjectReference: request.subjectReference,
    source: { verifiedUrl: request.verifiedSourceUrl, finalUrl: request.verifiedSourceUrl, observedAt, sourceHash: sha(request.verifiedSourceUrl) },
    crawl: failing
      ? { status: failing.status, warnings: [failing.warning], requestCount: 2, pageCount: 0, bytesRead: 400, redirects: 0, blockedCount: 1, retryable: failing.retryable }
      : { status: 'COMPLETED', warnings: [], requestCount: 5, pageCount: 4, bytesRead: 48_000, redirects: 0, blockedCount: 0, retryable: false },
    identityFacts: failing ? [] : [fact('officialName', host.replace(/\.example$/, '').replace(/-/g, ' '))],
    publicContacts: [], venueFacts: [], imageCandidates: [], evidenceRefs: [],
    eventCandidates: host === 'harbour-rooms.example' ? [
      event('Cairn Echo', ['https://cairnecho.example/', 'https://open.spotify.com/artist/fixture'], 'https://www.skiddle.com/e/fixture', '2027-01-15T20:00:00.000Z'),
      event('Millgate Tones', ['https://millgatetones.example/'], null, '2027-02-12T19:30:00.000Z'),
      event('Various', ['https://promoter-collective.example/showcase']),
    ] : [],
  };
}
