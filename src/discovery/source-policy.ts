// Event-provider source policy for AIRE acquisition. One small register, not a second source register:
// Nexus keeps the canonical source register; this is the execution-side rule set AIRE enforces.
//
// Only evidenced Ticketmaster obligations are encoded here. The published terms establish no universal
// zero-day post-event retention rule; the 24 hour obligation concerns content removal requests. Last Train
// Home's zero-day setting and 12 hour freshness are LTH's own operational policy for public listings, not a
// contract term, and are not carried into historical intelligence. Use is internal research only
// (Prestige Music Intelligence), never publication or resale.
//
// A past event is historical intelligence (gig history, touring patterns, venue and artist relationships) and
// is kept. Nothing expires automatically because an event has taken place or because Ticketmaster supplied it.
import type { DiscoveryScope } from "./contracts.ts";

export type ProviderSourcePolicy = {
  provider: "TICKETMASTER";
  usage: "INTERNAL_RESEARCH";
  /** Content removal requests are honoured within this window, per request. */
  removalRequestSlaHours: number;
  /** Set only from the applicable agreement text. null = no retention limit is evidenced. */
  evidencedRetentionLimitDays: number | null;
  /** Never delete on event date or on provider presence alone. */
  automaticExpiry: false;
  publishable: false;
};

export const TICKETMASTER_POLICY: ProviderSourcePolicy = {
  provider: "TICKETMASTER",
  usage: "INTERNAL_RESEARCH",
  removalRequestSlaHours: 24,
  evidencedRetentionLimitDays: null,
  automaticExpiry: false,
  publishable: false,
};

// Last Train Home stays London-focused and keeps its own London acquisition and freshness. AIRE therefore
// makes no London provider request at all: London evidence reaches Nexus through LTH, not a second feed.
export const LONDON_CENTRE = { latitude: 51.5074, longitude: -0.1278 } as const;
export const LONDON_RESERVED_RADIUS_KM = 35;

function distanceKm(aLat: number, aLon: number, bLat: number, bLon: number) {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

/** A provider scope must not cover London, which Last Train Home acquires itself. */
export function overlapsReservedLondon(scope: Pick<DiscoveryScope, "market" | "locality" | "latitude" | "longitude" | "radiusKm" | "providers">): boolean {
  if (scope.market !== "GB" || !scope.providers.length) return false;
  if (scope.locality && /\blondon\b/i.test(scope.locality)) return true;
  if (scope.latitude === null || scope.longitude === null) return false;
  return distanceKm(scope.latitude, scope.longitude, LONDON_CENTRE.latitude, LONDON_CENTRE.longitude) < LONDON_RESERVED_RADIUS_KM + (scope.radiusKm ?? 25);
}
