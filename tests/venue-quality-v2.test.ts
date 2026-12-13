import assert from "node:assert/strict";
import test from "node:test";
import { validateSourceDiscoveryRequest } from "../src/nexus/contracts.ts";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";
import type { CrawlBudget, FetchedDocument } from "../src/nexus/source-discovery/types.ts";
import { VENUE_ADAPTIVE_EXTENSION, VENUE_CRAWL_BUDGET, crawlVenueOfficialSite } from "../src/nexus/source-discovery/venue/crawl.ts";
import { capacityStatements, selectVenueProfile } from "../src/nexus/source-discovery/venue/profile-synthesis.ts";

// Second UK-20 quality pass (2026-12-13). Fixtures paraphrase structures found on the official sites:
// staff directories under a hire heading, commented-out retired numbers, footer box-office numbers,
// "N guests standing M theatre style", opening hours and dialling codes next to labels, headline
// and programme headings, room cards without figures, and a nine-room hire listing.

const doc = (url: string, inner: string, title = ""): FetchedDocument => {
  const body = `<html><head><title>${title}</title></head><body>${inner}</body></html>`;
  return { url, body, contentType: "text/html", bytes: body.length, sourceHash: "x", observedAt: "2026-12-13T00:00:00Z", kind: "HTML" };
};
const profileOf = (docs: FetchedDocument[], name: string, locality?: string) =>
  selectVenueProfile(docs, extractFromFetchedDocuments(docs, ["IDENTITY", "PUBLIC_CONTACT", "VENUE_FACTS", "IMAGE_CANDIDATES"], name), name, { locality });
const layouts = (text: string) => capacityStatements(text).map((c) => `${c.layout}:${c.count}`);

test("a staff mailbox is a hire contact only when its own label says so", () => {
  const page = doc("https://www.centreexample.co.uk/contact/", `<h1>Contact</h1>
    <p>Key contacts: Business Development Manager Rebecca Brown <a href="mailto:r.brown@centreexample.co.uk">r.brown@centreexample.co.uk</a> (contact for venue hire)
    Head of Creative Programmes Bryony Davis <a href="mailto:b.davis@centreexample.co.uk">b.davis@centreexample.co.uk</a> (contact for creative engagement programme enquiries)</p>
    <h3>ROOM HIRE &amp; WEDDINGS</h3><p>Julie Storey – Events Manager</p>
    <h3>TECH</h3><p><a href="mailto:harry@centreexample.co.uk">Harry Steele</a> – Technical Manager</p>
    <h3>MARKETING</h3><p><a href="mailto:abby@centreexample.co.uk">Abby Prowse</a> – Marketing Assistant</p>`);
  const p = profileOf([page], "Centre Example");
  const role = (v: string) => p.contacts.find((c) => c.value.toLowerCase() === v)?.role;
  assert.equal(role("r.brown@centreexample.co.uk"), "EVENTS_HIRE");
  assert.notEqual(role("b.davis@centreexample.co.uk"), "EVENTS_HIRE", "the previous card's note must not leak onto the next person");
  assert.notEqual(role("harry@centreexample.co.uk"), "EVENTS_HIRE", "the nearest label (TECH) wins over an earlier hire heading");
  assert.notEqual(role("abby@centreexample.co.uk"), "EVENTS_HIRE");
});

test("a site-wide number is general, not a hire contact, unless its label says hire", () => {
  const home = doc("https://www.guildexample.org.uk/", `<h1>Guild Example</h1><p>Contact the Conferencing team 023 9387 0182 <a href="mailto:enquiries@guildexample.org.uk">enquiries@guildexample.org.uk</a></p>
    <p>Get Involved at the Guildhall 023 9387 0193 <a href="mailto:schools@guildexample.org.uk">schools@guildexample.org.uk</a></p>
    <p>Individual &amp; Corporate giving 023 9387 0205 <a href="mailto:andy.grays@guildexample.org.uk">andy.grays@guildexample.org.uk</a></p>`);
  const hire = doc("https://www.guildexample.org.uk/venue-hire/", `<h1>Venue hire</h1><p>Weddings and conferences. Call 023 9387 0182.</p>`);
  const p = profileOf([home, hire], "Guild Example");
  const role = (v: string) => p.contacts.find((c) => c.value.replace(/\D/g, "").endsWith(v) || c.value === v)?.role;
  assert.equal(role("enquiries@guildexample.org.uk"), "EVENTS_HIRE");
  assert.equal(role("2393870182"), "EVENTS_HIRE");
  assert.notEqual(role("2393870193"), "EVENTS_HIRE");
  assert.notEqual(role("andy.grays@guildexample.org.uk"), "EVENTS_HIRE", "'Corporate giving' is fundraising, not corporate hire");
});

test("ambiguous contacts are withheld, and another page's ticket wording does not narrow the hire contact", () => {
  const home = doc("https://hallexample.co.uk/", `<h1>Hall Example</h1>
    <p>Tickets are £15. If you'd like to reserve some tickets in advance please email hello@hallexample.co.uk</p>
    <p>Our resident DJ: <a href="mailto:aaron@djexample.net">aaron@djexample.net</a></p>`);
  // As on the real page: the enquiry form and its notices sit between the heading and the footer address block.
  const notice = "This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply. ".repeat(3);
  const hire = doc("https://hallexample.co.uk/private-hire-enquiries", `<h1>Private hire</h1><p>Weddings and parties.</p><form>Name Email Message Send</form>
    <p>${notice}</p><footer>Hall Example 6 High Street, Brewood 01902 900000 hello@hallexample.co.uk</footer>
    <p>${notice}</p><p>Stay nearby: <a href="mailto:rooms@bunkexample.com">rooms@bunkexample.com</a></p>`);
  const p = profileOf([home, hire], "Hall Example");
  const role = (v: string) => p.contacts.find((c) => c.value === v)?.role;
  assert.equal(role("hello@hallexample.co.uk"), "GENERAL");
  assert.equal(role("rooms@bunkexample.com"), "UNCLASSIFIED", "an unlabelled mailbox on another domain asserts no purpose");
  assert.equal(p.contacts.some((c) => c.role === "EVENTS_HIRE" && c.offSite), false);
});

test("commented-out numbers are not published; labelled footer and 'by calling' numbers are", () => {
  const page = doc("https://clubexample.co.uk/", `<h1>Club Example</h1>
    <div id="telephone">For more information call<br /><!-- <span>0121 742 5490</span> --><span>0121 742 7155</span></div>
    <p>Contact our Events Manager by emailing events@clubexample.co.uk or by calling 01305 780909.</p>
    <footer><p>Box Office: 01305 783 225</p></footer>`);
  const phones = extractFromFetchedDocuments([page], ["PUBLIC_CONTACT"], "Club Example").publicContacts
    .filter((c) => c.type === "PHONE").map((c) => c.value.replace(/\D/g, ""));
  assert.equal(phones.some((p) => p.endsWith("7425490")), false);
  assert.equal(phones.some((p) => p.endsWith("7427155")), true);
  assert.equal(phones.some((p) => p.endsWith("305780909")), true);
  assert.equal(phones.some((p) => p.endsWith("305783225")), true);
});

test("capacity layouts: a figure's own layout, bullets as labels only before a figure, no hours, dialling codes or beds", () => {
  assert.deepEqual(layouts("Capacity for up to 900 guests standing 500 theatre style • Exclusive bar"), ["standing:900", "theatre:500"]);
  assert.deepEqual(layouts("Capacity : Theatre style • Up to 200 Cabaret style • 130 (with dance floor)"), ["theatre:200", "cabaret:130"]);
  assert.deepEqual(layouts("The cinema is a 300 seat venue including 3 wheelchair spaces."), ["seated:300"]);
  assert.deepEqual(layouts("Lunch: 12–2.15pm Dinner: 5–8.30pm"), []);
  assert.deepEqual(layouts("Contact Details: Reception: 0121 742 5490"), []);
  assert.deepEqual(layouts("seven rooms sleeping up to 31 guests"), []);
});

test("headlines, page sections and programmes are not rooms; room cards are, even without figures", () => {
  const hire = doc("https://storeexample.co.uk/space-hire", `<h2>Space Hire</h2>
    <h2 class="list-item-content__title">Sanctuary</h2><p>The Sanctuary is a spacious, private room for classes and workshops.</p>
    <h2 class="list-item-content__title">Chapter House</h2><p>A characterful meeting room with views over the High Street.</p>
    <h2>A First-Class Auditorium Experience</h2><p>Seating up to 2000.</p>
    <h2>Your Visit</h2><p>Plan your visit.</p><h2>Youth Theatre</h2><p>Weekly sessions for young people in our studio.</p>
    <h2>Commercial charges</h2><p>Hire of the room is charged hourly.</p>`);
  const p = profileOf([hire], "Store Example");
  assert.deepEqual(p.spaces.map((s) => s.name).sort(), ["Chapter House", "Sanctuary"]);
});

test("a figure repeated from a sibling room is not bound to the page's room", () => {
  const cinema = doc("https://centreexample.co.uk/hire-us/hire-our-cinema/", `<h1>Hire our cinema</h1>
    <p>With a capacity of 340 and up to 3 wheelchair spaces, the theatre has great viewing angles.</p>
    <p>The cinema is a 300 seat venue including 3 wheelchair spaces.</p>`);
  const p = profileOf([cinema], "Centre Example");
  const bound = p.capacities.filter((c) => /cinema/i.test(c.space ?? "")).map((c) => c.count);
  assert.equal(bound.includes(340), false);
  assert.equal(bound.includes(300), true);
});

test("a room page named only in its title segment binds its stated capacity", () => {
  const page = doc("https://www.clubexample.com/spheralounge", `<p>Sphera has its own entrance. Perfect for corporate events, birthdays and weddings.
    The venue has a capacity of up to 150 guests.</p>`, "CLUB EXAMPLE | SPHERA LOUNGE");
  const p = profileOf([page], "Club Example");
  assert.deepEqual(p.spaces.map((s) => s.name), ["Sphera Lounge"]);
  assert.equal(p.capacities.some((c) => c.space === "Sphera Lounge" && c.count === 150), true);
});

test("with no stated venue type the description names the venue by its stated rooms, inventing no type", () => {
  const hire = doc("https://cornexample.co.uk/venue-hire/", `<h1>Venue Hire</h1><h2>Harpur Suite</h2><p>Capacity: Theatre style • Up to 200</p>
    <p>Available for weddings, private parties and corporate events.</p>`);
  const p = profileOf([hire], "Corn Example", "Bedford");
  assert.ok(p.description);
  assert.match(p.description!.text, /^Corn Example in Bedford has a hire space, Harpur Suite \(up to 200 guests\)\./);
  assert.doesNotMatch(p.description!.text, / is an? /);
});

test("page headings are not rooms and the description reads as plain stated facts", () => {
  const faqs = doc("https://armsexample.co.uk/weddings/wedding-faqs", `<h1>Wedding FAQs</h1><p>We can accommodate a maximum of 100 guests for a wedding breakfast.</p>`);
  const bespoke = doc("https://armsexample.co.uk/weddings/bespoke-weddings", `<h1>Bespoke Weddings at Arms Example</h1><p>Corporate events and weddings by the sea.</p>`);
  const dining = doc("https://armsexample.co.uk/restaurant/private-dining", `<h1>Devon Private Dining</h1><p>Ideal for private parties and business events.</p>
    <h2>The Conservatory</h2><p>Our ocean-facing conservatory. Seating up to 32 people, this is our largest private space.</p>
    <h2>The Wheel House</h2><p>Seating up to 8 people, the Wheel House is an intimate room.</p>`);
  const p = profileOf([faqs, bespoke, dining], "ARMS EXAMPLE AND SPA", "Torquay");
  const names = p.spaces.map((s) => s.name);
  for (const bad of ["Wedding FAQs", "Bespoke Weddings at Arms Example", "Devon Private Dining"]) assert.equal(names.includes(bad), false, bad);
  assert.ok(names.includes("The Conservatory") && names.includes("The Wheel House"));
  const text = p.description!.text;
  assert.match(text, /^Arms Example and Spa in Torquay has spaces for hire including The Conservatory \(up to 32 guests\) and The Wheel House \(up to 8 guests\)\./);
  assert.doesNotMatch(text, /ARMS EXAMPLE|lists it for/);
  for (const sentence of text.split(/(?<=\.)\s+/)) assert.ok(sentence.split(/\s+/).length <= 32, sentence);
});

// A nine-room hire listing behind generic pages. Base budget 3 pages; the extension may read only hire/room pages.
function nineRoomSite() {
  const requested: string[] = [];
  const rooms = Array.from({ length: 9 }, (_, i) => `room-${i + 1}`);
  const html = (inner: string, title = "") => new Response(`<html><head><title>${title}</title></head><body>${inner}</body></html>`, { headers: { "content-type": "text/html" } });
  const fetchImpl = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requested.push(url.pathname);
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /");
    if (url.pathname === "/") return html('<h1>Guild Example</h1><a href="/about-us/">About us</a><a href="/faqs/">FAQs</a><a href="/news/">News</a><a href="/contact/">Contact</a><a href="/conferencing/spaces/">Spaces for hire</a>', "Guild Example");
    if (url.pathname === "/conferencing/spaces/") return html(`<h1>Spaces</h1>${rooms.map((r) => `<a href="/conferencing/spaces/${r}/">${r.replace("-", " ")}</a>`).join("")}`);
    const room = rooms.find((r) => url.pathname === `/conferencing/spaces/${r}/`);
    if (room) return html(`<h1>${room.replace("-", " ")}</h1><p>Theatre: Up to ${100 + Number(room.split("-")[1])} people</p>`);
    if (["/about-us/", "/faqs/", "/news/", "/contact/"].includes(url.pathname)) return html(`<h1>${url.pathname}</h1><p>General information. Email info@guildexample.org.uk</p>`);
    return new Response("missing", { status: 404 });
  };
  return { requested, rooms, fetchImpl };
}
const base: CrawlBudget = { ...VENUE_CRAWL_BUDGET, maxPages: 3, maxRequests: 6, minRequestDelayMs: 0, adaptiveExtension: undefined };
const resolveHost = async () => [{ address: "93.184.216.34", family: 4 as const }];

test("without an adaptive extension the base budget is a hard stop", async () => {
  const site = nineRoomSite();
  const result = await crawlVenueOfficialSite({ authorisedUrl: "https://guildexample.org.uk/", venueName: "Guild Example", budget: base, fetchImpl: site.fetchImpl, resolveHost });
  assert.ok((result.crawl?.stats.pageCount ?? 0) <= 3);
  assert.ok(site.rooms.filter((r) => site.requested.includes(`/conferencing/spaces/${r}/`)).length < 9);
});

test("the adaptive extension reads every room page, never generic pages, and stops when the rooms are read", async () => {
  const site = nineRoomSite();
  const result = await crawlVenueOfficialSite({
    authorisedUrl: "https://guildexample.org.uk/", venueName: "Guild Example", fetchImpl: site.fetchImpl, resolveHost,
    budget: { ...base, adaptiveExtension: VENUE_ADAPTIVE_EXTENSION },
  });
  const crawl = result.crawl!;
  assert.deepEqual(site.rooms.filter((r) => !site.requested.includes(`/conferencing/spaces/${r}/`)), [], "all nine room pages are read");
  const extensionPages = site.requested.filter((p) => !/robots|sitemap/.test(p)).slice(3);
  assert.equal(extensionPages.some((p) => ["/about-us/", "/faqs/", "/news/"].includes(p)), false, "generic pages never use the extension");
  assert.ok(crawl.stats.pageCount <= 3 + VENUE_ADAPTIVE_EXTENSION.maxExtraPages);
  assert.ok(crawl.stats.warnings.some((w) => w.startsWith("ADAPTIVE_EXTENSION_STARTED")));
  assert.notEqual(crawl.observability?.stopReason, "PAGE_BUDGET", "it stops because the room gaps closed, not at a ceiling");
});

test("the adaptive extension stops at its own page ceiling", async () => {
  const site = nineRoomSite();
  const result = await crawlVenueOfficialSite({
    authorisedUrl: "https://guildexample.org.uk/", venueName: "Guild Example", fetchImpl: site.fetchImpl, resolveHost,
    budget: { ...base, adaptiveExtension: { ...VENUE_ADAPTIVE_EXTENSION, maxExtraPages: 2 } },
  });
  assert.equal(result.crawl!.stats.pageCount, 5);
  assert.equal(result.crawl!.observability?.stopReason, "PAGE_BUDGET");
});

test("the request contract accepts a bounded adaptive extension and refuses a wider one", () => {
  const request = (adaptiveExtension: unknown) => ({
    contractVersion: "nexus.source-discovery-request.v1", discoveryRequestId: "44444444-4444-4444-8444-444444444492",
    idempotencyKey: "22222222-2222-4222-8222-222222222292", correlationId: "33333333-3333-4333-8333-333333333392",
    originatingProduct: "event_suite_resources",
    subjectReference: { canonicalEntityId: null, candidateReference: { sourceSystem: "event_suite_resources", sourceRecordId: "x" }, entityType: "VENUE" },
    verifiedSourceUrl: "https://guildexample.org.uk/", requestedExtractors: ["VENUE_FACTS"], acquisitionGoal: "VENUE_FACTS", venueName: "Guild Example",
    freshnessRequirements: { maxAgeHours: 24 },
    crawlBudget: { maxPages: 8, maxRequests: 14, maxBytesPerResponse: 1_500_000, maxRedirects: 4, maxRetries: 1, timeoutMs: 12_000, minRequestDelayMs: 200, adaptiveExtension },
    existingEvidenceRefs: [], requestedBy: { actorType: "PRODUCT", actorId: "resources" }, createdAt: "2026-12-13T00:00:00Z",
  });
  const ok = validateSourceDiscoveryRequest(request({ ...VENUE_ADAPTIVE_EXTENSION, dimensions: [...VENUE_ADAPTIVE_EXTENSION.dimensions] })) as { crawlBudget: CrawlBudget };
  assert.equal(ok.crawlBudget.adaptiveExtension?.maxExtraPages, 12);
  assert.throws(() => validateSourceDiscoveryRequest(request({ ...VENUE_ADAPTIVE_EXTENSION, maxExtraPages: 40 })), /INVALID_CRAWL_ADAPTIVE_PAGES/);
  assert.throws(() => validateSourceDiscoveryRequest(request({ ...VENUE_ADAPTIVE_EXTENSION, tiers: [1, 2] })), /INVALID_CRAWL_ADAPTIVE_TIERS/);
  assert.throws(() => validateSourceDiscoveryRequest(request({ ...VENUE_ADAPTIVE_EXTENSION, dimensions: ["PUBLIC_CONTACT:EMAIL"] })), /INVALID_CRAWL_ADAPTIVE_DIMENSIONS/);
  const without = validateSourceDiscoveryRequest(request(undefined)) as { crawlBudget: CrawlBudget };
  assert.equal(without.crawlBudget.adaptiveExtension, undefined);
});

test("hyphenated seat counts are seated capacities (Shaw Theatre's 446-seat auditorium)", () => {
  const out = capacityStatements("Our 446-seat theatre is available to hire. A flexible 120-seater room.");
  assert.deepEqual(out.map((c) => [c.count, c.layout]), [[446, "seated"], [120, "seated"]]);
});
