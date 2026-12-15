import type { AireCatalogueItem, CatalogueFilterParams } from "./catalogue.ts";

type Env = Record<string, string | undefined>;
type Page = { items: AireCatalogueItem[]; total: number; page: number; pageSize: number; pageCount: number };
type Detail = { entity: AireCatalogueItem | null };
type GatewaySettings = { env?: Env; fetcher?: typeof fetch; provider?: string };
const PATH = "/api/read/aire-venue-catalogue";
const GATEWAY_KEYS = [
  "AIRE_NEXUS_VENUE_CATALOGUE_READ_ENABLED", "AIRE_NEXUS_VENUE_CATALOGUE_URL", "AIRE_NEXUS_VENUE_CATALOGUE_TOKEN",
];

export function venueCatalogueGatewayRequested(env: Env = process.env) {
  return GATEWAY_KEYS.some(key => env[key] !== undefined);
}

const invalid = () => new Error("CATALOGUE_GATEWAY_UNAVAILABLE");
const row = (value: unknown): value is AireCatalogueItem =>
  !!value && typeof value === "object" && typeof (value as AireCatalogueItem).external_reference_id === "string" &&
  typeof (value as AireCatalogueItem).provider === "string" &&
  ((value as AireCatalogueItem).normalized_profile === "dedicated_event_venue" ||
    ["EXPLICIT_EVENT_VENUE", "VENUE_CAPABLE_NEEDS_WEB_VERIFICATION", "OWNER_CONFIRMATION_LIKELY"].includes((value as AireCatalogueItem).event_capability));

export function readVenueCatalogueGateway(filters: CatalogueFilterParams, reference: string, settings?: GatewaySettings): Promise<Detail>;
export function readVenueCatalogueGateway(filters: CatalogueFilterParams, reference?: undefined, settings?: GatewaySettings): Promise<Page>;
export async function readVenueCatalogueGateway(
  filters: CatalogueFilterParams,
  reference?: string,
  settings: GatewaySettings = {},
): Promise<Page | Detail> {
  const env = settings.env ?? process.env;
  const token = env.AIRE_NEXUS_VENUE_CATALOGUE_TOKEN?.trim();
  const configuredUrl = env.AIRE_NEXUS_VENUE_CATALOGUE_URL?.trim();
  if (env.AIRE_NEXUS_VENUE_CATALOGUE_READ_ENABLED !== "true" || !token || token.length < 32 || !configuredUrl) throw invalid();
  if (["NEXUS_READ_API_TOKEN", "NEXUS_HMAC_SECRET"].some(key => env[key]?.trim() === token)) throw invalid();

  const url = new URL(configuredUrl);
  if (url.protocol !== "https:" || url.pathname !== PATH || url.search || url.hash || url.username || url.password) throw invalid();

  if (reference) {
    url.searchParams.set("externalReferenceId", reference);
    if (settings.provider) url.searchParams.set("provider", settings.provider);
  } else {
    for (const [name, value] of Object.entries(filters)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
  }
  const response = await (settings.fetcher ?? fetch)(url, {
    headers: { Authorization: `Bearer ${token}`, "X-Prestige-Caller": "ai-revenue-engine", "X-Prestige-Tenant-Id": "tenant-prestige-core" },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw invalid();
  const result = await response.json();
  if (result?.contractVersion !== "nexus.aire-venue-catalogue.v1" || result.scope !== "venue_catalogue") throw invalid();
  if (reference) {
    if (result.entity === null) return { entity: null };
    if (!row(result.entity) || result.entity.external_reference_id !== reference ||
        (settings.provider && result.entity.provider !== settings.provider)) throw invalid();
    return { entity: result.entity };
  }
  const { items, total, page, pageSize, pageCount } = result;
  const expectedSize = filters.limit ?? 50;
  const expectedPage = (filters.offset ?? 0) / expectedSize + 1;
  if (!Array.isArray(items) || items.length > expectedSize || !items.every(row) || !Number.isSafeInteger(total) ||
      total < items.length || page !== expectedPage || pageSize !== expectedSize || pageCount !== Math.ceil(total / pageSize)) throw invalid();
  return { items, total, page, pageSize, pageCount };
}
