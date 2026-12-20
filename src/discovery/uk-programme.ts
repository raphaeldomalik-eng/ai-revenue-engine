// UK-wide live music acquisition programme (outside London). Uses the existing GB Ticketmaster capability
// through ordinary discovery scopes: no new worker, register or adapter. Every scope is created DISABLED and
// planning still holds provider work until the database and deployment gates are separately opened.
//
// One scope is one bounded provider request set: at most `maxProviderPages` pages of 100 events. The programme
// call ceiling is the sum of those pages per planned day, so utilisation is known before anything runs.
import type { DiscoveryScope } from "./contracts.ts";
import { validateScope } from "./contracts.ts";
import { overlapsReservedLondon } from "./source-policy.ts";

type Centre = { key: string; label: string; latitude: number; longitude: number; radiusKm: number; pages: number; region: "ENG" | "SCT" | "WLS" | "NIR" };

// Chosen so the circles cover the large live-music conurbations without overlapping London. Dense centres get
// the full five pages; smaller ones two. Truncation is reported by the worker, never hidden.
export const UK_CENTRES: readonly Centre[] = [
  { key: "manchester", label: "Greater Manchester", latitude: 53.4808, longitude: -2.2426, radiusKm: 35, pages: 5, region: "ENG" },
  { key: "birmingham", label: "Birmingham and Black Country", latitude: 52.4862, longitude: -1.8904, radiusKm: 35, pages: 5, region: "ENG" },
  { key: "leeds-bradford", label: "Leeds and Bradford", latitude: 53.8008, longitude: -1.5491, radiusKm: 30, pages: 4, region: "ENG" },
  { key: "liverpool", label: "Liverpool and Merseyside", latitude: 53.4084, longitude: -2.9916, radiusKm: 25, pages: 4, region: "ENG" },
  { key: "sheffield", label: "Sheffield and South Yorkshire", latitude: 53.3811, longitude: -1.4701, radiusKm: 30, pages: 3, region: "ENG" },
  { key: "newcastle", label: "Tyneside and Wearside", latitude: 54.9783, longitude: -1.6178, radiusKm: 35, pages: 3, region: "ENG" },
  { key: "nottingham-leicester", label: "East Midlands", latitude: 52.8, longitude: -1.2, radiusKm: 60, pages: 3, region: "ENG" },
  { key: "bristol-bath", label: "Bristol and Bath", latitude: 51.4545, longitude: -2.5879, radiusKm: 30, pages: 3, region: "ENG" },
  { key: "southampton-portsmouth", label: "Solent", latitude: 50.8998, longitude: -1.4044, radiusKm: 35, pages: 2, region: "ENG" },
  { key: "brighton", label: "Brighton and Sussex coast", latitude: 50.8225, longitude: -0.1372, radiusKm: 30, pages: 2, region: "ENG" },
  { key: "norwich", label: "Norwich and Norfolk", latitude: 52.63, longitude: 1.29, radiusKm: 70, pages: 2, region: "ENG" },
  { key: "cambridge", label: "Cambridge and Peterborough", latitude: 52.3, longitude: -0.1, radiusKm: 30, pages: 2, region: "ENG" },
  { key: "south-west", label: "Devon and Cornwall", latitude: 50.6, longitude: -4.0, radiusKm: 120, pages: 2, region: "ENG" },
  { key: "cardiff-swansea", label: "South Wales", latitude: 51.55, longitude: -3.4, radiusKm: 60, pages: 3, region: "WLS" },
  { key: "glasgow", label: "Glasgow and Clyde", latitude: 55.8642, longitude: -4.2518, radiusKm: 35, pages: 4, region: "SCT" },
  { key: "edinburgh", label: "Edinburgh and Lothian", latitude: 55.9533, longitude: -3.1883, radiusKm: 35, pages: 3, region: "SCT" },
  { key: "north-scotland", label: "Aberdeen and the Highlands", latitude: 57.3, longitude: -3.6, radiusKm: 180, pages: 2, region: "SCT" },
  { key: "belfast", label: "Belfast and Northern Ireland", latitude: 54.6, longitude: -6.4, radiusKm: 100, pages: 3, region: "NIR" },
];

export const UK_PROGRAMME_WINDOW_DAYS = 45;

export function ukProgrammeScopes(): DiscoveryScope[] {
  return UK_CENTRES.map((c) => validateScope({
    scopeKey: `uk-music-${c.key}`,
    label: `UK music: ${c.label}`,
    market: "GB",
    latitude: c.latitude,
    longitude: c.longitude,
    radiusKm: c.radiusKm,
    // Product tag is evidence routing only. LTH is not a consumer here; publication is never authorised.
    products: ["prestige_global"],
    providers: ["TICKETMASTER"],
    classification: "music",
    windowDays: UK_PROGRAMME_WINDOW_DAYS,
    maxProviderPages: c.pages,
    seeds: [],
    expansion: { maxDepth: 1, maxSpawned: 25, maxRequests: 150, maxPages: 60 },
    enabled: false,
  }));
}

export type ProgrammeBudget = { scopes: number; callsPerDay: number; maxEventsPerDay: number; londonOverlaps: string[]; regions: Record<string, number> };

/** Worst-case provider load if every scope is planned once per day. Pure; nothing is requested. */
export function programmeBudget(scopes: DiscoveryScope[] = ukProgrammeScopes()): ProgrammeBudget {
  const regions: Record<string, number> = {};
  for (const centre of UK_CENTRES) regions[centre.region] = (regions[centre.region] ?? 0) + 1;
  return {
    scopes: scopes.length,
    callsPerDay: scopes.reduce((sum, scope) => sum + scope.maxProviderPages, 0),
    maxEventsPerDay: scopes.reduce((sum, scope) => sum + scope.maxProviderPages * 100, 0),
    londonOverlaps: scopes.filter(overlapsReservedLondon).map((scope) => scope.scopeKey),
    regions,
  };
}
