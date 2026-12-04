// Offline, fictional music industry fixtures (Slice 5). Every name, site and person here is invented
// (.example domains). The pages are handed to the real extractor through the executor's onDocuments
// hook, exactly as fetched pages would be, so no request of any kind is made.
import { createHash } from "node:crypto";
import type { FetchedDocument } from "../../src/nexus/source-discovery/types.ts";
import { previewFixtureExecutor } from "./pipeline-fixtures.ts";

const observedAt = "2026-12-04T10:00:00.000Z";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function page(url: string, html: string): FetchedDocument {
  return { url, body: `<!doctype html><html><body>${html}</body></html>`, contentType: "text/html", bytes: html.length, sourceHash: sha(html), observedAt };
}

// Fourteen festival acts with their own sites: more than one research root may follow (12).
export const festivalActs = [
  "Cairn Echo", "Ferrylight", "Saltmarsh Choir", "Millgate Tones", "Copper Wren", "Tidal Static", "Glass Harbour", "North Pier Strings",
  "Lowtide Club", "Paper Lanterns", "Westgate Drums", "Silt & Signal", "Brackwater", "Old Quay Brass",
].map((name) => ({ name, url: `https://${name.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "")}.example/` }));

// A roster site whose page now returns 404 (retained by the crawler): never crawled again.
export const deadArtistUrl = "https://quietcoast.example/";

export const INDUSTRY_PAGES: Record<string, FetchedDocument[]> = {
  // Artist: management (person at a company), two booking agents by territory, label, PR, genres,
  // and a former manager (history, not current).
  "cairnecho.example": [
    page("https://cairnecho.example/contact", `<h1>Cairn Echo</h1>
      <p>Management: Jane Hale @ North Star Management — northstar-mgmt.example</p>
      <p>Booking (UK): Lantern Live Agency — lanternlive.example</p>
      <p>Booking (Europe): Atlas Routes Agency</p>
      <p>Label: Tidewater Records</p>
      <p>Press: Marlow PR</p>
      <p>Genre: indie rock, dream pop</p>
      <p>Cairn Echo were formerly managed by Driftwood Artists.</p>`),
  ],
  // Artist whose own site names a different manager than the management company's roster: conflict.
  "ferrylight.example": [
    page("https://ferrylight.example/about", `<h1>Ferrylight</h1><p>Management: Driftwood Artists</p><p>Genre: folk</p>`),
  ],
  // Booking agency: describes itself, roster (including the dead site), staff.
  "lanternlive.example": [
    page("https://lanternlive.example/", `<h1>Lantern Live Agency</h1><p>Lantern Live is an independent booking agency for touring artists.</p>`),
    page("https://lanternlive.example/roster", `<nav><a href="/">Home</a><a href="/about">About</a><a href="/contact">Contact</a></nav>
      <ul><li><a href="https://cairnecho.example/">Cairn Echo</a></li><li><a href="https://ferrylight.example/">Ferrylight</a></li>
      <li><a href="/roster/saltmarsh-choir">Saltmarsh Choir</a></li><li><a href="${deadArtistUrl}">Quiet Coast</a></li>
      <li><a href="https://instagram.com/lanternlive">Instagram</a></li></ul>`),
    page("https://lanternlive.example/team", `<p>Priya Natt – Senior Booking Agent</p><p>Tom Reyes - Agent</p>`),
  ],
  // Management company: roster and staff. Its roster names Ferrylight, whose own site disagrees.
  "northstar-mgmt.example": [
    page("https://northstar-mgmt.example/", `<h1>North Star Management</h1><p>An artist management company. We manage songwriters and bands.</p>`),
    page("https://northstar-mgmt.example/artists", `<a href="https://cairnecho.example/">Cairn Echo</a><a href="https://ferrylight.example/">Ferrylight</a>`),
    page("https://northstar-mgmt.example/team", `<p>Jane Hale – Artist Manager</p>`),
  ],
  // Venue: operator, promoter, talent buyer, sound/lighting suppliers and a supplier list.
  "harbour-rooms.example": [
    page("https://harbour-rooms.example/about", `<h1>Harbour Rooms</h1>
      <p>Operated by: Quayside Leisure Ltd</p><p>Promoted by: Harbour Promotions — harbourpromotions.example</p>
      <p>Talent buyer: Sam Okafor</p><p>Sound: Brightwave Audio — brightwave-audio.example</p><p>Lighting: Lumen Rig Hire</p>
      <p>Our suppliers: Dockside Staging, Gull Street Events</p>`),
  ],
  // Festival: organiser (the same promoter as the venue: one record, two roles), production
  // partners (the same sound supplier as the venue) and a fourteen-act line-up.
  "quayfront-festival.example": [
    page("https://quayfront-festival.example/", `<h1>Quayfront Festival</h1><p>Quayfront Festival returns to the harbour: tickets and line-up out now.</p>
      <p>Organised by: Harbour Promotions — harbourpromotions.example</p><p>Production partners: Brightwave Audio, Dockside Staging</p>`),
    page("https://quayfront-festival.example/line-up", festivalActs.map((act) => `<a href="${act.url}">${act.name}</a>`).join(" ")),
  ],
  // Supplier: describes itself.
  "brightwave-audio.example": [
    page("https://brightwave-audio.example/", `<h1>Brightwave Audio</h1><p>PA hire and sound hire for venues and festivals across the South West.</p>`),
  ],
  // Promoter site: describes itself.
  "harbourpromotions.example": [
    page("https://harbourpromotions.example/", `<h1>Harbour Promotions</h1><p>Independent live music promoters in Bristol. We promote gigs and organise Quayfront Festival.</p>`),
  ],
};

// Weak evidence only: a bookings mailbox on another organisation's domain.
const WEAK_CONTACTS: Record<string, unknown[]> = {
  "millgatetones.example": [{ type: "EMAIL", value: "bookings@routes-agency.example", sourceUrl: "https://millgatetones.example/contact", observedAt, evidenceRef: "fixture:millgate-bookings", confidence: 0.6, reviewRequired: true, purpose: "BOOKINGS", label: "Bookings" }],
};

const FESTIVAL_EVENTS = [{
  title: "Quayfront Festival 2027", sourceEventUrl: "https://quayfront-festival.example/2027", sourcePageUrl: "https://quayfront-festival.example/",
  startAt: "2027-07-10T12:00:00.000Z", timezone: "Europe/London", timePrecision: "EXPLICIT_INSTANT", venueText: "Harbourside Green",
  performers: ["Cairn Echo"], outboundArtistUrls: [], ticketUrl: null, organiser: "Harbour Promotions",
  sourceFingerprint: "fixture-quayfront-2027", observedAt,
}];

// Executor stand-in: the Slice 3/4 fixture result plus the pages above handed to onDocuments.
export async function industryFixtureExecutor(input: unknown, options: { onDocuments?: (documents: FetchedDocument[]) => void } = {}) {
  const host = new URL((input as { verifiedSourceUrl: string }).verifiedSourceUrl).hostname.replace(/^www\./, "");
  const result = await previewFixtureExecutor(input) as Record<string, any>;
  if (result.crawl.status !== "COMPLETED") return result;
  options.onDocuments?.(INDUSTRY_PAGES[host] ?? []);
  if (WEAK_CONTACTS[host]) result.publicContacts = WEAK_CONTACTS[host];
  if (host === "quayfront-festival.example") result.eventCandidates = FESTIVAL_EVENTS;
  return result;
}

// Root crawls for the industry journeys, routed by the real intake path (verified official sites).
export const industrySeedObservations = [
  { key: "lantern-live", label: "Lantern Live Agency", url: "https://lanternlive.example/", type: "ORGANISATION", roles: [] },
  { key: "quayfront", label: "Quayfront Festival", url: "https://quayfront-festival.example/", type: "ORGANISATION", roles: ["FESTIVAL_ORGANISER"] },
  { key: "north-star", label: "North Star Management", url: "https://northstar-mgmt.example/", type: "ORGANISATION", roles: [] },
  { key: "brightwave", label: "Brightwave Audio", url: "https://brightwave-audio.example/", type: "ORGANISATION", roles: [] },
  { key: "millgate", label: "Millgate Tones", url: "https://millgatetones.example/", type: "CREATIVE_ENTITY", roles: ["ARTIST"] },
].map((seed) => ({
  idempotencyKey: `preview-industry-${seed.key}`, originatingProduct: "ai_revenue_engine", observationKind: "SOURCE_URL",
  subjectEntityType: seed.type, subjectLabel: seed.label, sourceUrl: seed.url, sourceClass: "OFFICIAL_FIRST_PARTY_PAGE",
  roles: seed.roles, locality: "Bristol", marketScope: "GB", evidenceRefs: [`preview-fixture:industry:${seed.key}`], observedAt: "2026-12-04T09:00:00.000Z",
}));
