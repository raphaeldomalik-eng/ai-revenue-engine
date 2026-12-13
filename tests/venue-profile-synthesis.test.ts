import assert from "node:assert/strict";
import test from "node:test";
import { CONTRACTS } from "../src/nexus/contracts.ts";
import { executeSourceDiscoveryRequest } from "../src/nexus/executor.ts";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";
import { hireSubpageLinks } from "../src/nexus/source-discovery/extractors/profiles.ts";
import type { FetchedDocument } from "../src/nexus/source-discovery/types.ts";
import { capacityStatements, mergeProtectedVenueFields, selectVenueProfile } from "../src/nexus/source-discovery/venue/profile-synthesis.ts";

// Fixtures paraphrase the page structures found on the UK-20 official sites (2026-12-13 inspection):
// heading-styled room cards, label-first capacity lists, bulleted layout lists, branch pages,
// negative parking statements, and contact purposes stated next to the address.

const doc = (url: string, inner: string, title = ""): FetchedDocument => {
  const body = `<html><head><title>${title}</title></head><body>${inner}</body></html>`;
  return { url, body, contentType: "text/html", bytes: body.length, sourceHash: "x", observedAt: "2026-12-13T00:00:00Z", kind: "HTML" };
};
const profileOf = (docs: FetchedDocument[], name: string, locality?: string) =>
  selectVenueProfile(docs, extractFromFetchedDocuments(docs, ["IDENTITY", "PUBLIC_CONTACT", "VENUE_FACTS", "IMAGE_CANDIDATES"], name), name, { locality });
const caps = (p: ReturnType<typeof profileOf>) => p.capacities.map((c) => `${c.space ?? "(venue)"}:${c.layout}:${c.count}`).sort();

test("capacity figures take the layout written next to them, in either order", () => {
  assert.deepEqual(capacityStatements("CAPACITY: 350 SEATED, 900 STANDING.").map((c) => `${c.layout}:${c.count}`), ["seated:350", "standing:900"]);
  assert.deepEqual(capacityStatements("Reception 200 Theatre 150 Dinner 100").map((c) => `${c.layout}:${c.count}`), ["standing:200", "theatre:150", "dinner:100"]);
  assert.deepEqual(capacityStatements("Capacity : Theatre style • Up to 200 Cabaret style • 130 (with dance floor) • 160 (no dance floor)").map((c) => `${c.layout}:${c.count}`), ["theatre:200", "cabaret:130", "cabaret:160"]);
  assert.deepEqual(capacityStatements("a private dining room, Boa Vida, seating 10 – 14 guests").map((c) => `${c.layout}:${c.count}`), ["seated:10", "seated:14"]);
});

test("prices, years, dimensions and phone numbers are never capacities", () => {
  assert.deepEqual(capacityStatements("Hire from £350. Opened 1998. Dimensions 16 x 10m. Call 01234 718044."), []);
});

test("room cards styled as headline divs bind each capacity to its own room", () => {
  const page = doc("https://freight.example/private-hire", `<h1>Spaces</h1>
    <div class="font_headline">The Platform</div><p><strong>CAPACITY: 350 SEATED, 900 STANDING.</strong></p>
    <div class="font_headline">The Plant Room</div><p>CAPACITY: 300</p>
    <div class="font_headline">Bookings</div><p>Please use the form for 20+ guests.</p>`);
  const p = profileOf([page], "Freight Example");
  assert.deepEqual(p.spaces.map((s) => s.name), ["The Platform", "The Plant Room"]);
  assert.deepEqual(caps(p), ["The Plant Room:unspecified:300", "The Platform:seated:350", "The Platform:standing:900"]);
});

test("a group page keeps only this branch and binds prose figures to the named room", () => {
  const page = doc("https://group.example/events/", `<h1>Private Dining</h1><p>Private dining room hire, exclusive hire and private events for groups.</p><p>Private dining menus.</p>
    <h2>London Bridge</h2><p>Casa London Bridge offers an intimate private dining room, Boa Vida, seating 10 – 14 guests. Boa Pinga holds 45 seated or 60 standing.</p>
    <h2>Mayfair</h2><p>Two private dining rooms, Sol and Mar, seat up to 14 guests each, combined up to 36 guests.</p>`);
  const p = profileOf([page], "Casa Example London Bridge");
  assert.deepEqual(p.spaces.map((s) => s.name).sort(), ["Boa Pinga", "Boa Vida"]);
  assert.equal(p.capacities.some((c) => c.count === 36), false, "another branch's figure must not be used");
});

test("negative and limited parking statements keep their meaning", () => {
  const page = doc("https://brook.example/venue-info/", `<h1>Venue Information</h1>
    <p>Please do not park in the neighbouring car park, as it may be clamped or towed.</p>
    <p>We do not have Blue Badge parking at the venue.</p><p>The balcony is not wheelchair accessible.</p>`);
  const p = profileOf([page], "Brook Example");
  const parking = p.facts.filter((f) => f.field === "parking");
  assert.equal(parking.some((f) => f.polarity === "NEGATIVE"), true);
  assert.equal(parking.some((f) => f.value === "Blue Badge parking"), false, "a 'no Blue Badge parking' sentence is not a positive");
  assert.equal(p.facts.some((f) => f.field === "accessibility" && f.polarity === "NEGATIVE"), true);
  assert.equal(parking.every((f) => f.quote.length > 20), true, "facts keep the whole source sentence");
});

test("contacts are routed by what the page says about them, and purpose mailboxes keep their purpose", () => {
  const page = doc("https://www.hallexample.co.uk/contact/", `<h1>Contact</h1>
    <p>For room hire and bookings please contact <a href="mailto:hello@hallexample.co.uk">hello@hallexample.co.uk</a></p>
    <p>Film suggestions: <a href="mailto:productions@hallexample.co.uk">productions@hallexample.co.uk</a></p>
    <p>Box office: <a href="mailto:boxoffice@hallexample.co.uk">boxoffice@hallexample.co.uk</a></p>`);
  const p = profileOf([page], "Hall Example");
  const role = (v: string) => p.contacts.find((c) => c.value === v)?.role;
  assert.equal(role("hello@hallexample.co.uk"), "EVENTS_HIRE");
  assert.equal(role("productions@hallexample.co.uk"), "OTHER_PURPOSE");
  assert.equal(role("boxoffice@hallexample.co.uk"), "BOX_OFFICE");
});

test("the description is composed from stated facts, never a copied promotional paragraph", () => {
  const home = doc("https://hall.example/", `<h1>Hall Example</h1><p>Hall Example is a village hall in the heart of the community. KENT'S No.1 BEST NIGHT OUT!</p>`, "Hall Example");
  const hire = doc("https://hall.example/hire/", `<h1>Hire</h1><h2>Main Hall</h2><p>Capacity: 120 seated.</p><p>Available for weddings, parties and meetings. We have a kitchen and a licensed bar.</p>`);
  const p = profileOf([home, hire], "Hall Example", "Brewood");
  assert.ok(p.description);
  assert.match(p.description!.text, /^Hall Example is a village hall in Brewood\./);
  assert.match(p.description!.text, /Main Hall \(up to 120 guests\)/);
  assert.doesNotMatch(p.description!.text, /No\.1|BEST NIGHT/i);
});

test("an empty field records why it is empty and never invents a value", () => {
  const home = doc("https://pub.example/", `<h1>Pub Example</h1><p>Welcome.</p><a href="/room-hire/">Room hire</a>`);
  const p = profileOf([home], "Pub Example");
  assert.equal(p.spaces.length, 0);
  assert.equal(p.description, null);
  assert.equal(p.missing.find((m) => m.field === "spaces")?.reason, "LINKED_PAGE_NOT_READ");
});

test("operator and verified values are never overwritten by source evidence", () => {
  const { merged, preserved } = mergeProtectedVenueFields(
    { description: "Operator text", capacity: null as number | null }, new Set(["description", "capacity"] as const), { description: "Synthesised", capacity: 120 });
  assert.equal(merged.description, "Operator text");
  assert.equal(merged.capacity, 120);
  assert.deepEqual(preserved, ["description"]);
});

test("hire listing child pages and hire-named pages are recognised as room pages", () => {
  const listing = doc("https://pavilion.example/weddings-events/", `<a href="/weddings-events/ocean-room/">Ocean Room</a>
    <a href="/weddings-events/the-theatre/">The Theatre</a><a href="/events/panto-2026/">Panto</a><a href="/about-us/hire-us/hire-our-cinema/">Cinema</a>
    <a href="https://other.example/weddings-events/x/">Other site</a><a href="/weddings-events/brochure.pdf">Brochure</a>`);
  assert.deepEqual(hireSubpageLinks(listing).sort(), [
    "https://pavilion.example/about-us/hire-us/hire-our-cinema/",
    "https://pavilion.example/weddings-events/ocean-room/",
    "https://pavilion.example/weddings-events/the-theatre/",
  ]);
});

test("the crawler reads linked room pages before treating spaces and capacity as found", async () => {
  const requested: string[] = [];
  const html = (inner: string) => new Response(`<html><body>${inner}</body></html>`, { headers: { "content-type": "text/html" } });
  const fetchImpl = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requested.push(url.pathname);
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /");
    if (url.pathname === "/") return html('<title>Pavilion Example</title><h1>Pavilion Example</h1><a href="/weddings-events/">Weddings &amp; events</a>');
    if (url.pathname === "/weddings-events/") return html('<h1>Weddings &amp; Events</h1><p>The Theatre seats 988.</p><a href="/weddings-events/ocean-room/">Ocean Room</a><a href="/weddings-events/sun-deck/">Sun Deck</a>');
    if (url.pathname === "/weddings-events/ocean-room/") return html("<h1>Ocean Room</h1><p>Capacity: 350 seated, 600 standing.</p>");
    if (url.pathname === "/weddings-events/sun-deck/") return html("<h1>Sun Deck</h1><p>Capacity: 50 standing.</p>");
    return new Response("missing", { status: 404 });
  };
  const result = await executeSourceDiscoveryRequest({
    contractVersion: CONTRACTS.SOURCE_DISCOVERY_REQUEST,
    discoveryRequestId: "44444444-4444-4444-8444-444444444491",
    idempotencyKey: "22222222-2222-4222-8222-222222222291",
    correlationId: "33333333-3333-4333-8333-333333333391",
    originatingProduct: "event_suite_resources",
    subjectReference: { canonicalEntityId: null, candidateReference: { sourceSystem: "event_suite_resources", sourceRecordId: "Pavilion Example" }, entityType: "VENUE" },
    verifiedSourceUrl: "https://pavilion.example/",
    requestedExtractors: ["IDENTITY", "VENUE_FACTS"],
    acquisitionGoal: "VENUE_FACTS",
    venueName: "Pavilion Example",
    freshnessRequirements: { maxAgeHours: 24 },
    crawlBudget: { maxPages: 6, maxRequests: 12, maxBytesPerResponse: 100000, maxRedirects: 2, maxRetries: 0, timeoutMs: 1000, minRequestDelayMs: 0 },
    existingEvidenceRefs: [],
    requestedBy: { actorType: "PRODUCT", actorId: "resources" },
    createdAt: "2026-12-13T00:00:00Z",
  }, { resolveHost: async () => [{ address: "93.184.216.34", family: 4 }], fetchImpl }) as any;
  assert.equal(requested.includes("/weddings-events/ocean-room/"), true);
  assert.equal(requested.includes("/weddings-events/sun-deck/"), true);
  assert.equal(result.venueFacts.some((f: any) => f.fieldName === "capacity" && f.value?.count === 600), true);
  // The synthesised profile travels as one additive, reviewable fact through the existing result contract.
  const profile = result.venueFacts.find((f: any) => f.fieldName === "venueProfile");
  assert.ok(profile, "the venue profile is part of the persisted result");
  assert.equal(profile.reviewRequired, true);
  assert.equal(profile.value.version, "aire.venue-profile.v1");
  assert.deepEqual(profile.value.spaces.map((s: any) => s.name).sort(), ["Ocean Room", "Sun Deck"]);
  assert.equal(profile.value.capacities.some((c: any) => c.space === "Ocean Room" && c.count === 600), true);
  assert.equal(result.evidenceRefs.includes(profile.evidenceRef), true);
});
