// AIRE shared event and emerging-artist discovery (PRD aire-platform-pipeline-v1, phase 3).
// AIRE-local execution vocabulary. Nexus owns canonical events, creative entities, venues and
// their relationships; everything here is an AIRE proposal backed by evidence.
import { createHash } from "node:crypto";
import { overlapsReservedLondon } from "./source-policy.ts";
import { PipelineInputError, type EntityType, type OriginatingProduct, type StructuredEventProvider } from "../pipeline/contracts.ts";

export const DISCOVERY_PRODUCTS = ["last_train_home", "ticket_report", "prestige_global", "event_suite_resources"] as const;
export type DiscoveryProduct = (typeof DISCOVERY_PRODUCTS)[number];
export const EVENT_STATUSES = ["SCHEDULED", "CANCELLED", "POSTPONED", "RESCHEDULED", "UNKNOWN"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];
export const RELATIONS = ["OCCURS_AT", "PERFORMS_AT", "PROMOTES", "IS_OFFICIAL_SOURCE_FOR", "REFERENCES"] as const;
export type Relation = (typeof RELATIONS)[number];

// Hard per-result ceilings: a single provider page or crawl result cannot flood the graph.
export const MAX_EVENTS_PER_RESULT = 500;
// Events are registered in batches of this size, with the claim on the work asked for again between them.
export const EVENT_BATCH_SIZE = 100;
export const MAX_SUBJECTS_PER_RESULT = 40;

export type DiscoverySeed = { label: string; url: string; entityType: "VENUE" | "CREATIVE_ENTITY" | "ORGANISATION"; roles?: string[]; businessType?: string | null };

export type DiscoveryScope = {
  scopeKey: string;
  label: string;
  market: string;
  locality: string | null;
  latitude: number | null;
  longitude: number | null;
  radiusKm: number | null;
  products: DiscoveryProduct[];
  providers: StructuredEventProvider[];
  classification: "music" | "arts" | "comedy" | "all";
  windowDays: number;
  maxProviderPages: number;
  seeds: DiscoverySeed[];
  expansion: { maxDepth?: number; maxSpawned?: number; maxRequests?: number; maxPages?: number };
  enabled: boolean;
};

export type VenueRef = {
  label: string;
  subjectKey: string | null;
  locality: string | null;
  countryCode: string | null;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
  provider: StructuredEventProvider | null;
  providerId: string | null;
  officialUrl: string | null;
};

export type PerformerRef = { name: string; provider: StructuredEventProvider | null; providerId: string | null; officialUrl: string | null; genres: string[] };
export type OrganiserRef = { name: string; provider: StructuredEventProvider | null; providerId: string | null };

// One observed occurrence from one source, normalised so provider and first-party evidence compare.
export type NormalisedEvent = {
  sourceKind: "PROVIDER" | "FIRST_PARTY";
  provider: StructuredEventProvider | "PUBLIC_WEB";
  externalId: string | null;
  title: string;
  localDate: string;
  startAt: string | null;
  timezone: string | null;
  status: EventStatus;
  venue: VenueRef | null;
  performers: PerformerRef[];
  organisers: OrganiserRef[];
  ticketUrl: string | null;
  sourceUrl: string | null;
  evidenceRef: string;
  fingerprint: string;
  market: string;
  observedAt: string;
};

export type DiscoveryContext = {
  originatingProduct: OriginatingProduct;
  scopeKey: string | null;
  market: string;
  workItemId: string | null;
  resultRef: string;
  // The crawled first-party subject, when events came from its own website.
  sourceSubject: { subjectKey: string; entityType: EntityType; label: string | null; locality: string | null; sourceUrl: string } | null;
};

export function sha(value: string, length = 32) {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function slug(value: string | null | undefined) {
  return (value ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ")
    .replace(/\b(the|ltd|limited|live|presents)\b/g, " ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function eventStatus(raw: string | null | undefined): EventStatus {
  const value = (raw ?? "").toLowerCase().replace(/^https?:\/\/schema\.org\//, "");
  if (!value || ["onsale", "offsale", "scheduled", "eventscheduled"].includes(value)) return "SCHEDULED";
  if (["cancelled", "canceled", "eventcancelled"].includes(value)) return "CANCELLED";
  if (["postponed", "eventpostponed"].includes(value)) return "POSTPONED";
  if (["rescheduled", "eventrescheduled", "eventmovedonline"].includes(value)) return "RESCHEDULED";
  return "UNKNOWN";
}

// Identity keys for one occurrence, strongest first. Provider event IDs are evidence references,
// never canonical IDs; the venue+date+headliner key is what lets provider and first-party evidence
// meet on the same occurrence.
export function occurrenceKeys(event: Pick<NormalisedEvent, "provider" | "externalId" | "venue" | "localDate" | "performers" | "title">): string[] {
  const keys: string[] = [];
  if (event.externalId && event.provider !== "PUBLIC_WEB") keys.push(`ext:${event.provider.toLowerCase()}:event:${event.externalId.toLowerCase()}`);
  // Locality is deliberately not part of the key: an artist's own site often names the venue but not
  // the town, and one headliner cannot play two same-named venues on the same date.
  const venue = slug(event.venue?.label?.split(",")[0]);
  if (venue.length >= 3) {
    const headliner = slug(event.performers[0]?.name);
    if (headliner.length >= 2) keys.push(`occ:${venue}:${event.localDate}:${headliner}`);
    const title = slug(event.title);
    if (title.length >= 2 && title !== headliner) keys.push(`occ-title:${venue}:${event.localDate}:${title}`);
  }
  return [...new Set(keys)].map((key) => key.slice(0, 400));
}

export function artistSubjectKey(performer: PerformerRef): string {
  if (performer.provider && performer.providerId) return `ext:${performer.provider.toLowerCase()}:${performer.providerId.toLowerCase()}`;
  return `name:creative_entity:${slug(performer.name)}:any`;
}

const SCOPE_KEY = /^[a-z0-9][a-z0-9-]{2,63}$/;
const isProduct = (value: unknown): value is DiscoveryProduct => (DISCOVERY_PRODUCTS as readonly string[]).includes(String(value));

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}

export function validateScope(input: unknown): DiscoveryScope {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new PipelineInputError("DISCOVERY_SCOPE_INVALID");
  const v = input as Record<string, unknown>;
  const scopeKey = String(v.scopeKey ?? "");
  if (!SCOPE_KEY.test(scopeKey)) throw new PipelineInputError("DISCOVERY_SCOPE_KEY_INVALID");
  const label = typeof v.label === "string" ? v.label.trim() : "";
  if (label.length < 2 || label.length > 120) throw new PipelineInputError("DISCOVERY_SCOPE_LABEL_INVALID");
  const market = String(v.market ?? "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(market)) throw new PipelineInputError("DISCOVERY_SCOPE_MARKET_INVALID");
  const products = Array.isArray(v.products) ? v.products.filter(isProduct) : [];
  if (!products.length || products.length !== (v.products as unknown[]).length) throw new PipelineInputError("DISCOVERY_SCOPE_PRODUCTS_INVALID");
  const providers = Array.isArray(v.providers) ? v.providers : [];
  if (providers.some((provider) => provider !== "TICKETMASTER")) throw new PipelineInputError("DISCOVERY_SCOPE_PROVIDERS_INVALID");
  const num = (value: unknown, min: number, max: number) => {
    if (value == null || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) throw new PipelineInputError("DISCOVERY_SCOPE_GEO_INVALID");
    return n;
  };
  const latitude = num(v.latitude, -90, 90);
  const longitude = num(v.longitude, -180, 180);
  if ((latitude === null) !== (longitude === null)) throw new PipelineInputError("DISCOVERY_SCOPE_GEO_INVALID");
  const radiusKm = num(v.radiusKm, 1, 200);
  if (radiusKm !== null && latitude === null) throw new PipelineInputError("DISCOVERY_SCOPE_GEO_INVALID");
  const seeds = Array.isArray(v.seeds) ? v.seeds : [];
  if (seeds.length > 50) throw new PipelineInputError("DISCOVERY_SCOPE_SEEDS_INVALID");
  const validSeeds = seeds.map((seed) => {
    const s = seed as Record<string, unknown>;
    const url = httpsUrl(s?.url);
    const seedLabel = typeof s?.label === "string" ? s.label.trim() : "";
    const entityType = s?.entityType;
    if (!url || seedLabel.length < 2 || !["VENUE", "CREATIVE_ENTITY", "ORGANISATION"].includes(String(entityType))) throw new PipelineInputError("DISCOVERY_SCOPE_SEEDS_INVALID");
    return { label: seedLabel.slice(0, 200), url, entityType: entityType as DiscoverySeed["entityType"], roles: Array.isArray(s.roles) ? (s.roles as unknown[]).filter((r): r is string => typeof r === "string").slice(0, 8) : [], businessType: typeof s.businessType === "string" ? s.businessType : null };
  });
  const expansion = (v.expansion && typeof v.expansion === "object" ? v.expansion : {}) as DiscoveryScope["expansion"];
  const classification = (["music", "arts", "comedy", "all"].includes(String(v.classification)) ? v.classification : "music") as DiscoveryScope["classification"];
  const windowDays = num(v.windowDays ?? 60, 1, 180)!;
  const maxProviderPages = num(v.maxProviderPages ?? 2, 1, 5)!;
  const built: DiscoveryScope = {
    scopeKey, label, market, locality: typeof v.locality === "string" && v.locality.trim() ? v.locality.trim().slice(0, 120) : null,
    latitude, longitude, radiusKm, products, providers: providers as StructuredEventProvider[], classification,
    windowDays: Math.round(windowDays), maxProviderPages: Math.round(maxProviderPages), seeds: validSeeds,
    expansion: {
      maxDepth: Math.min(2, Math.max(0, Number(expansion.maxDepth ?? 1))),
      maxSpawned: Math.min(100, Math.max(0, Number(expansion.maxSpawned ?? 25))),
      maxRequests: Math.min(2000, Math.max(1, Number(expansion.maxRequests ?? 300))),
      maxPages: Math.min(1000, Math.max(1, Number(expansion.maxPages ?? 120))),
    },
    enabled: v.enabled === true,
  };
  // Last Train Home acquires London itself; a provider scope over London would duplicate it.
  if (overlapsReservedLondon(built)) throw new PipelineInputError("DISCOVERY_SCOPE_LONDON_RESERVED");
  return built;
}

// Scope rows come back from the database in snake/camel mixed form; normalise to DiscoveryScope.
export function scopeFromRow(row: Record<string, unknown>): DiscoveryScope {
  return validateScope({
    scopeKey: row.scope_key ?? row.scopeKey, label: row.label, market: row.market, locality: row.locality,
    latitude: row.latitude, longitude: row.longitude, radiusKm: row.radius_km ?? row.radiusKm, products: row.products,
    providers: row.providers, classification: row.classification, windowDays: row.window_days ?? row.windowDays,
    maxProviderPages: row.max_provider_pages ?? row.maxProviderPages, seeds: row.seeds, expansion: row.expansion, enabled: row.enabled,
  });
}

const HOUSE_NUMBER = /^\d+[a-z]?(?:\s*[-–/]\s*\d+[a-z]?)?$/i;
const NUMBERED_STREET = /^\d+[a-z]?(?:\s*[-–/]\s*\d+[a-z]?)?\s+(?:[\p{L}'’.-]+\s+){0,4}(?:street|road|lane|avenue|way|place|square|drive|close|terrace|row|hill|gate|quay|parade|crescent|court|walk|st|rd|ave)\.?$/iu;
const UK_POSTCODE = /^[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}$/i;

/** A listing that gives only a street address names no venue: "23 Quay Street, Exampleton". */
export function isStreetAddress(place: string): boolean {
  const [first = "", second = ""] = place.split(",").map((part) => part.trim());
  return NUMBERED_STREET.test(HOUSE_NUMBER.test(first) ? `${first} ${second}` : first) || UK_POSTCODE.test(first);
}
