// Offline, fictional discovery fixtures (Slice 4). Every name, venue, URL and provider ID here is
// invented (.example domains, synthetic IDs). The Ticketmaster-shaped pages exercise the real
// mapper and the real fetch loop through an injected fetch, so no provider request is ever made.
import type { TicketmasterEvent, TicketmasterPage } from "../../src/discovery/ticketmaster.ts";

export const bristolScope = {
  scopeKey: "gb-bristol-live",
  label: "Bristol live music",
  market: "GB",
  locality: "Bristol",
  latitude: 51.4545,
  longitude: -2.5879,
  radiusKm: 15,
  products: ["last_train_home", "prestige_global", "event_suite_resources"],
  providers: ["TICKETMASTER"],
  classification: "music",
  windowDays: 90,
  maxProviderPages: 2,
  seeds: [{ label: "Harbour Rooms", url: "https://harbour-rooms.example/", entityType: "VENUE", roles: ["LIVE_MUSIC"], businessType: "MUSIC_VENUE" }],
  expansion: { maxDepth: 1, maxSpawned: 10, maxRequests: 200, maxPages: 60 },
  enabled: true,
};

export const johannesburgScope = {
  scopeKey: "za-johannesburg-live",
  label: "Johannesburg live music",
  market: "ZA",
  locality: "Johannesburg",
  latitude: -26.2041,
  longitude: 28.0473,
  radiusKm: 25,
  products: ["ticket_report"],
  providers: ["TICKETMASTER"],
  classification: "music",
  windowDays: 90,
  maxProviderPages: 1,
  seeds: [],
  expansion: { maxDepth: 1, maxSpawned: 5, maxRequests: 100, maxPages: 30 },
  enabled: true,
};

const harbourRooms = { id: "ZFIX-V-HARBOUR", name: "Harbour Rooms", city: { name: "Bristol" }, country: { countryCode: "GB" }, postalCode: "BS1 0XX", timezone: "Europe/London", location: { latitude: "51.4501", longitude: "-2.5964" } };
const lanternHall = { id: "ZFIX-V-LANTERN", name: "Lantern Hall", city: { name: "Bristol" }, country: { countryCode: "GB" }, postalCode: "BS2 0XX", timezone: "Europe/London", location: { latitude: "51.4589", longitude: "-2.5841" } };
const orbit = { id: "ZFIX-V-ORBIT", name: "The Orbit Rooms", city: { name: "Johannesburg" }, country: { countryCode: "ZA" }, timezone: "Africa/Johannesburg", location: { latitude: "-26.1921", longitude: "28.0339" } };

type Attractions = NonNullable<NonNullable<TicketmasterEvent["_embedded"]>["attractions"]>;
type Start = NonNullable<NonNullable<TicketmasterEvent["dates"]>["start"]>;

function tmEvent(id: string, name: string, venue: typeof harbourRooms | typeof orbit, start: Start, attractions: Attractions, extra: Partial<TicketmasterEvent> = {}): TicketmasterEvent {
  return {
    id, name, url: `https://tickets.ticketmaster.example/event/${id}`,
    dates: { start, timezone: venue.timezone, status: { code: "onsale" } },
    _embedded: { venues: [venue], attractions },
    ...extra,
  };
}

export const bristolProviderEvents: TicketmasterEvent[] = [
  // The same occurrence the venue's own site lists: must resolve to one event, not two.
  tmEvent("ZFIX-E-CAIRN-0115", "Cairn Echo", harbourRooms, { localDate: "2027-01-15", localTime: "20:00:00", dateTime: "2027-01-15T20:00:00Z" },
    [{ id: "ZFIX-A-CAIRN", name: "Cairn Echo", externalLinks: { homepage: [{ url: "https://cairnecho.example/" }] }, classifications: [{ genre: { name: "Rock" }, subGenre: { name: "Indie Rock" } }] }],
    { promoter: { id: "ZFIX-P-HARBOUR", name: "Harbour Promotions" } }),
  tmEvent("ZFIX-E-MILLGATE-0122", "Millgate Tones: Winter Tour", lanternHall, { localDate: "2027-01-22", localTime: "19:30:00", dateTime: "2027-01-22T19:30:00Z" },
    [{ id: "ZFIX-A-MILLGATE", name: "Millgate Tones", classifications: [{ genre: { name: "Folk" } }] }, { id: "ZFIX-A-SALTMARSH", name: "Saltmarsh Choir" }]),
  tmEvent("ZFIX-E-SALT-0203", "Saltmarsh Choir", lanternHall, { localDate: "2027-02-03", dateTime: "2027-02-03T19:00:00Z" },
    [{ id: "ZFIX-A-SALTMARSH", name: "Saltmarsh Choir" }], { dates: { start: { localDate: "2027-02-03", dateTime: "2027-02-03T19:00:00Z" }, timezone: "Europe/London", status: { code: "cancelled" } } }),
  // No confirmed date: skipped, never guessed.
  tmEvent("ZFIX-E-TBA", "Harbour Rooms New Year Special", harbourRooms, { dateTBA: true }, []),
];

export const johannesburgProviderEvents: TicketmasterEvent[] = [
  tmEvent("ZFIX-E-HIGHVELD-0130", "Highveld Static", orbit, { localDate: "2027-01-30", dateTime: "2027-01-30T18:00:00Z" },
    [{ id: "ZFIX-A-HIGHVELD", name: "Highveld Static", classifications: [{ genre: { name: "Electronic" } }] }]),
];

export function providerPage(events: TicketmasterEvent[]): TicketmasterPage {
  return { _embedded: { events }, page: { totalPages: 1, number: 0 } };
}

// Fetch stand-in for the real Ticketmaster fetch loop: answers by country, records every URL so
// tests can prove the key is only ever on the outbound request, never in results.
export function fixtureTicketmasterFetch(requested: string[] = []) {
  return async (input: string) => {
    requested.push(input);
    const country = new URL(input).searchParams.get("countryCode");
    const events = country === "ZA" ? johannesburgProviderEvents : country === "GB" ? bristolProviderEvents : [];
    return new Response(JSON.stringify(providerPage(events)), { status: 200, headers: { "content-type": "application/json" } });
  };
}

// The venue's own site lists the same Cairn Echo night (first-party evidence for the same occurrence).
export function harbourRoomsEventCandidates(observedAt = "2026-12-04T10:00:00.000Z") {
  return [
    {
      title: "Cairn Echo live", sourceEventUrl: "https://harbour-rooms.example/events/cairn-echo", sourcePageUrl: "https://harbour-rooms.example/events",
      venueText: "Harbour Rooms", startAt: "2027-01-15T20:00:00.000Z", timezone: "Europe/London", timePrecision: "EXPLICIT_INSTANT",
      performers: ["Cairn Echo"], outboundArtistUrls: ["https://cairnecho.example/"], ticketUrl: "https://tickets.ticketmaster.example/event/ZFIX-E-CAIRN-0115",
      sourceFingerprint: "fixture-harbour-cairn-0115", observedAt,
    },
    {
      title: "Quayside Sessions: Ferrylight", sourceEventUrl: "https://harbour-rooms.example/events/ferrylight", sourcePageUrl: "https://harbour-rooms.example/events",
      venueText: "Harbour Rooms", startAt: "2027-01-29T20:00:00.000Z", timezone: "Europe/London", timePrecision: "EXPLICIT_INSTANT",
      performers: ["Ferrylight"], outboundArtistUrls: [], ticketUrl: null, organiser: "Quayside Sessions",
      sourceFingerprint: "fixture-harbour-ferrylight-0129", observedAt,
    },
  ];
}
