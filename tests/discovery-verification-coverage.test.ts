import assert from "node:assert/strict";
import test from "node:test";
import { assessWebsiteIdentity, candidateRejection } from "../src/nexus/official-website-discovery.ts";
import { ladderCandidates } from "../src/nexus/search/discovery-ladder.ts";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";
import { standalonePostcodeAddress } from "../src/nexus/source-discovery/extractors/resources.ts";
import { GapPlanner } from "../src/nexus/source-discovery/planner.ts";
import { venuePageTier } from "../src/nexus/source-discovery/venue/page-tier.ts";
import { assessVenueLink, rankVenueLinks } from "../src/nexus/source-discovery/venue/selection.ts";

// Fixtures are shortened from the 2026-12-13 second-20 experiment (Nexus outbox/inbox payloads and the
// stored AIRE search receipts). Names and hosts are only shapes; no rule below names a venue or a site.
const observedAt = "2026-12-13T12:00:00Z";
const html = (url: string, body: string) => ({ url, body, kind: "HTML" as const, contentType: "text/html", bytes: body.length, observedAt, sourceHash: "a".repeat(64) });

test("an unnumbered footer address ending in a postcode is extracted, preferring the block that names the venue", () => {
  const footer = '<footer><div class="widget"><p class="wp-block-paragraph">Other Hall, Mill Lane, Hatfield, AL10 9AA</p><p class="wp-block-paragraph">Wyllyotts Theatre, Wyllyotts Place, Darkes Lane, Potters Bar, EN6 2HZ</p><p>Tel: 01707 645005 | Email: box@example.org</p></div></footer>';
  assert.equal(standalonePostcodeAddress(footer, "Wyllyotts Theatre"), "Wyllyotts Theatre, Wyllyotts Place, Darkes Lane, Potters Bar, EN6 2HZ");
  assert.equal(standalonePostcodeAddress(footer), "Other Hall, Mill Lane, Hatfield, AL10 9AA", "without a name the first address block is used");
  assert.equal(standalonePostcodeAddress("<p>Join us this summer in Potters Bar for a show, then visit EN6 2HZ</p>"), null, "a sentence is not an address");
  assert.equal(standalonePostcodeAddress("<p>The Barn<br>Hambledon Road<br>Godalming GU8 4AY</p>"), "The Barn, Hambledon Road, Godalming GU8 4AY", "line breaks separate address lines");
});

test("the extracted footer address completes same-sector identity for a venue-named domain", () => {
  const url = "https://wyllyottstheatre.co.uk/";
  const doc = html(url, '<html><head><title>Home | Wyllyotts Theatre</title></head><body><h1>Welcome</h1><footer><p class="wp-block-paragraph">Wyllyotts Theatre, Wyllyotts Place, Darkes Lane, Potters Bar, EN6 2HZ</p></footer></body></html>');
  const facts = extractFromFetchedDocuments([doc], ["IDENTITY"], "Wyllyotts Theatre").identityFacts;
  assert.ok(facts.some((f) => f.fieldName === "address" && String(f.value).includes("EN6 2HZ")));
  const r = assessWebsiteIdentity({ venueName: "Wyllyotts Theatre", country: "GB", heldAddress: "EN6 2HN", context: { locality: "Enfield", existingFacts: [] }, finalUrl: url, identityFacts: facts, requireOperatedSite: true });
  assert.equal(r.verified, true, r.reason);
});

const titled = (finalUrl: string, title: string, venueName: string, locality: string, heldAddress: string | null = null, path = "") => assessWebsiteIdentity({
  venueName, country: "GB", heldAddress, context: { locality, existingFacts: [] }, finalUrl, requireOperatedSite: true,
  identityFacts: [{ fieldName: "siteName", value: title, sourceUrl: finalUrl + path }, { fieldName: "pageTitle", value: title, sourceUrl: finalUrl + path }],
});

test("a domain spelling the whole venue name with the held town in its homepage title is verified", () => {
  const ok = titled("https://clockbarnhall.co.uk/", "Wedding venue in Godalming, Surrey. Civil ceremonies, barn venue", "CLOCK BARN HALL", "Godalming", "CLOCK BARN FARM, HAMBLEDON ROAD, GODALMING, SURREY, GU8 4AY");
  assert.equal(ok.verified, true, ok.reason);
  assert.ok(ok.signals.includes("held locality in first-party homepage title"));
});

test("the town-in-title rule needs the full-name domain, the homepage, the held town, and a town outside the name", () => {
  // Domain misses a name word ("hall"): a sister venue elsewhere stays unresolved.
  assert.equal(titled("https://clockbarn.co.uk/", "Barn weddings near Godalming", "Clock Barn Hall", "Godalming").verified, false);
  // Another town in the title.
  assert.equal(titled("https://clockbarnhall.co.uk/", "Wedding venue in Whitchurch, Hampshire", "Clock Barn Hall", "Godalming").verified, false);
  // Town only on a deep page, not the homepage.
  assert.equal(titled("https://clockbarnhall.co.uk/", "Weddings in Godalming", "Clock Barn Hall", "Godalming", null, "weddings").verified, false);
  // The town is part of the venue name, so its presence proves nothing.
  assert.equal(titled("https://unit7london.com/", "Art and event space in London", "Unit 7 London", "London").verified, false);
});

test("a record holding two premises does not conflict with a site at either of its postcodes", () => {
  const held = "CALVERLEY STREET, LEEDS, LS1 1UR, CITY WALK, HOLBECK, LEEDS, LS11 9AT";
  const at = (postcode: string) => assessWebsiteIdentity({ venueName: "Example Rooms Leeds", country: "GB", heldAddress: held, context: { locality: "Leeds", existingFacts: [] }, finalUrl: "https://examplerooms.co.uk/",
    identityFacts: [{ fieldName: "siteName", value: "Example Rooms Leeds", sourceUrl: "https://examplerooms.co.uk/" }, { fieldName: "address", value: `City Walk, Leeds ${postcode}`, sourceUrl: "https://examplerooms.co.uk/" }] });
  assert.notEqual(at("LS11 9AT").reason, "ADDRESS_POSTCODE_CONFLICT");
  assert.equal(at("M1 1AA").reason, "ADDRESS_POSTCODE_CONFLICT");
});

test("listing, food-ordering, travel-guide and affiliate hotel hosts are not website candidates", () => {
  for (const url of ["https://www.venuecrew.com/uk/venues/x/", "https://cornwallweddings.co.uk/listing/x/", "https://hallmatch.co.uk/venues/x", "https://www.thefork.co.uk/restaurant/x", "https://www.just-eat.co.uk/restaurants-x/menu", "https://www.forbestravelguide.com/hotels/x", "https://guide.michelin.com/gb/en/x", "https://x-hotel.in-norfolk.com/en/", "https://the-x.at-london-hotels.com/en/"]) assert.ok(candidateRejection(url), url);
  for (const url of ["https://in-norfolk.com/", "https://www.atlondonhotel.co.uk/", "https://visitbude.info/x/"]) assert.equal(candidateRejection(url), null, url);
  const out = ladderCandidates([{ source: "WEB", query: "q", provider: "serper-google-search", observedAt, results: [
    { url: "https://cornwallweddings.co.uk/listing/bude-beach-hut-weddings/", title: "Bude Beach Hut Weddings" },
    { url: "https://st-giles-house-hotel.in-norfolk.com/en/", title: "St Giles House Hotel" },
  ] }], { name: "BUDE BEACH HUT WEDDINGS", locality: null, address: "SUMMERLEAZE BEACH, BUDE, CORNWALL, EX23 8HN" });
  assert.deepEqual(out.candidates, []);
});

// Venue crawl ordering: a GapPlanner fed only by the venue tiers and link strengths, the same way the crawler is.
function plan(origin: string, links: Array<[string, string]>, picks: number, dims = ["VENUE_FACTS:SPACES", "VENUE_FACTS:CAPACITY", "VENUE_FACTS:FACILITIES", "VENUE_FACTS:ACCESSIBILITY"]) {
  const planner = new GapPlanner(dims, undefined, 99, { tierOf: (url, label) => venuePageTier(url, label, "") });
  for (const [path, label] of links) {
    const url = new URL(path, origin).href;
    if (venuePageTier(url, label) === 4) continue;
    const a = assessVenueLink(url, label);
    if (!a) continue;
    planner.add({ url, kind: url.endsWith(".pdf") ? "PDF" : "PAGE", dims: a.dims.filter((d) => dims.includes(d)).length ? a.dims.filter((d) => dims.includes(d)) : [dims[0]!], source: "LINK", discoveredFrom: origin, label, strength: a.strength });
  }
  const out: string[] = [];
  for (let i = 0; i < picks; i++) { const next = planner.next(true); if (!next) break; out.push(new URL(next.url).pathname); planner.markDone(next.url); }
  return out;
}

test("a wedding-manor link set reads hire, events, rooms and facilities pages before story, gallery and journal pages", () => {
  const picks = plan("https://manor.example/", [
    ["/journal/our-summer-2026", "Journal"], ["/gallery", "Gallery"], ["/our-story", "Our Story"], ["/shop", "Shop"],
    ["/weddings", "Weddings"], ["/private-%26-exclusive-hire", "Private & Exclusive Hire"], ["/corporate-%26-events", "Corporate & Events"],
    ["/manor-facilities", "Facilities"], ["/manor-rooms", "Rooms"], ["/careers", "Careers"], ["/privacy-policy", "Privacy"],
  ], 6);
  // The identity page ("our story") keeps its tier-1 place; every hire, events, rooms and facilities page follows
  // before the gallery, and journal, shop, careers and legal pages are never planned.
  assert.deepEqual(new Set(picks), new Set(["/our-story", "/weddings", "/private-%26-exclusive-hire", "/corporate-%26-events", "/manor-facilities", "/manor-rooms"]));
  assert.equal(venuePageTier("https://manor.example/journal/our-summer-2026"), 4);
});

test("a pub or restaurant reads private dining, functions and capacity before menus, blog or vouchers", () => {
  const links: Array<[string, string]> = [
    ["/menus/food", "Food Menu"], ["/drinks", "Drinks"], ["/blog/new-chef", "Blog"], ["/gift-vouchers", "Gift Vouchers"],
    ["/book-a-table", "Book a table"], ["/private-dining", "Private Dining"], ["/functions", "Functions"], ["/gallery", "Gallery"],
    ["/downloads/function-room-capacity.pdf", "Function room capacity (PDF)"], ["/getting-here", "Getting here"],
  ];
  const picks = plan("https://pub.example/", links, 4);
  // Gaps are served round-robin, so the arrival page may take one of the first slots; menus never do.
  assert.deepEqual(new Set(picks), new Set(["/private-dining", "/functions", "/downloads/function-room-capacity.pdf", "/getting-here"]));
  assert.ok(!picks.some((p) => /menus|drinks|blog|vouchers/.test(p)));
  assert.equal(venuePageTier("https://pub.example/getting-here"), 2, "arrival practicalities rank with hire pages");
});

test("hotel bedroom and spa pages wait behind event pages; exclusive-use and meeting rooms do not", () => {
  const origin = "https://hotel.example/";
  for (const path of ["/spa/spa-day-packages", "/spa/wellness-suite", "/stay/rooms-and-suites", "/stay/beach-huts-and-suites", "/accommodation"]) assert.equal(venuePageTier(origin + path.slice(1)), 3, path);
  for (const path of ["/weddings/exclusive-use", "/meeting-rooms", "/team-building/team-building-events", "/restaurant/private-dining", "/floor-plans"]) assert.equal(venuePageTier(origin + path.slice(1)), 2, path);
  const picks = plan(origin, [["/spa/spa-day-packages", "Spa Days"], ["/stay/rooms-and-suites", "Rooms & Suites"], ["/spa/wellness-suite", "Wellness Suite"], ["/weddings/exclusive-use", "Exclusive Use"], ["/restaurant/private-dining", "Private Dining"], ["/meetings", "Meetings"]], 3);
  assert.deepEqual(new Set(picks), new Set(["/weddings/exclusive-use", "/restaurant/private-dining", "/meetings"]));
  const ranked = rankVenueLinks([{ href: "/stay/rooms-and-suites", label: "Rooms" }, { href: "/function-rooms", label: "Function Rooms" }], origin);
  assert.equal(new URL(ranked[0]!.url).pathname, "/function-rooms");
});
