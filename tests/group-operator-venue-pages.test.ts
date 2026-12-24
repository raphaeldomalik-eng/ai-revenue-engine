import assert from "node:assert/strict";
import test from "node:test";
import { CONTRACTS } from "../src/nexus/contracts.ts";
import { assessWebsiteIdentity, executeOfficialWebsiteDiscovery, type PublicWebSearchProvider, type PublicWebSearchResult } from "../src/nexus/official-website-discovery.ts";
import { crawlVerifiedSource } from "../src/nexus/source-discovery/crawler.ts";
import { assessGroupPropertyPage, headingNamesVenue, propertyScopeFor, sharedOperatorPath, withinPropertyScope } from "../src/nexus/source-discovery/property-scope.ts";
import { guardedRender, RenderRefusal } from "../src/nexus/source-discovery/render.ts";
import { SiteIdentity } from "../src/nexus/source-discovery/site-identity.ts";

// Fixture HTML only; no network. Hosts resolve to a public documentation address.
const NOW = "2026-12-14T12:00:00.000Z";
const resolver = async () => [{ address: "93.184.216.34", family: 4 }];
const GROUP = "https://www.oetkerhotels.com";
const LANES = `${GROUP}/hotels/the-lanesborough/`;
const SCOPE = LANES;
const HELD_ADDRESS = "Hyde Park Corner, London SW1X 7TA, UK";

const LANES_PAGE = `<html><head><title>The Lanesborough | Luxury Hotel in Knightsbridge, London | Oetker Collection</title></head><body>
<header><nav><a href="/">Oetker Collection</a><a href="/hotels/le-bristol-paris/">Le Bristol Paris</a><a href="/contact/">Contact us</a></nav></header>
<h1>The Lanesborough</h1><p>The Lanesborough is a Regency landmark overlooking Hyde Park Corner, with private dining and event rooms.</p>
<a href="/hotels/the-lanesborough/meetings-events/">Meetings and events</a>
<a href="/hotels/the-lanesborough/contact/">Contact The Lanesborough</a>
<a href="/hotels/le-bristol-paris/contact/">Contact Le Bristol</a>
<p>Events enquiries: <a href="mailto:events@lanesborough.com">events@lanesborough.com</a></p>
<address>The Lanesborough, Hyde Park Corner, London SW1X 7TA</address></body></html>`;
const LANES_EVENTS = `<html><head><title>Meetings and events | The Lanesborough</title></head><body><h1>Meetings and events</h1><p>The Withdrawing Room seats 60 guests.</p><address>The Lanesborough, Hyde Park Corner, London SW1X 7TA</address></body></html>`;
const LANES_CONTACT = `<html><head><title>Contact | The Lanesborough</title></head><body><h1>Contact</h1><p>Enquiries: <a href="mailto:info@lanesborough.com">info@lanesborough.com</a></p><address>The Lanesborough, Hyde Park Corner, London SW1X 7TA</address></body></html>`;
const SHARED_CONTACT = `<html><head><title>Contact | Oetker Collection</title></head><body><h1>Contact us</h1><p>Central reservations: <a href="mailto:reservations@oetkercollection.com">reservations@oetkercollection.com</a></p></body></html>`;
const SIBLING_PAGE = `<html><head><title>Le Bristol Paris | Oetker Collection</title></head><body><h1>Le Bristol Paris</h1><p>Events: <a href="mailto:events@lebristolparis.com">events@lebristolparis.com</a></p><address>112 Rue du Faubourg Saint-Honoré, 75008 Paris</address><p>Sister hotel: The Lanesborough, London SW1X 7TA</p></body></html>`;
const GROUP_HOME = `<html><head><title>Oetker Collection | Masterpiece Hotels</title></head><body><h1>Oetker Collection</h1>
<a href="/hotels/the-lanesborough/">The Lanesborough, London SW1X 7TA</a><a href="/hotels/le-bristol-paris/">Le Bristol Paris</a>
<address>Oetker Hotel Management Company, 1 Example Street, London W1K 1AA</address></body></html>`;

type Sites = Record<string, string | { status: number; body?: string; headers?: Record<string, string> }>;
function siteFetch(sites: Sites) {
  const seen: string[] = [];
  const fetchImpl = async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /", { status: 200 });
    const site = sites[url];
    if (site == null) return new Response("", { status: 404, headers: { "content-type": "text/html" } });
    if (typeof site === "string") return new Response(site, { status: 200, headers: { "content-type": "text/html" } });
    return new Response(site.body ?? "", { status: site.status, headers: { "content-type": "text/html", ...site.headers } });
  };
  return { fetchImpl, seen };
}
const GROUP_SITES: Sites = {
  [`${GROUP}/`]: GROUP_HOME,
  [LANES]: LANES_PAGE,
  [`${GROUP}/hotels/the-lanesborough/meetings-events/`]: LANES_EVENTS,
  [`${GROUP}/hotels/the-lanesborough/contact/`]: LANES_CONTACT,
  [`${GROUP}/contact/`]: SHARED_CONTACT,
  [`${GROUP}/hotels/le-bristol-paris/`]: SIBLING_PAGE,
  [`${GROUP}/hotels/le-bristol-paris/contact/`]: SIBLING_PAGE,
};
const sibling = (url: string) => /\/hotels\/le-bristol-paris\//.test(url);

function search(results: PublicWebSearchResult[]) {
  const provider: PublicWebSearchProvider = { id: "fixture-search", costModel: { kind: "ZERO_INCREMENTAL", currency: "USD", amountPerCall: 0 }, async search() { return results; } };
  return provider;
}
function request(identity: Record<string, unknown>) {
  return {
    contractVersion: CONTRACTS.OFFICIAL_WEBSITE_DISCOVERY_REQUEST,
    requestId: "11111111-1111-4111-8111-111111111111",
    idempotencyKey: "22222222-2222-4222-8222-222222222222",
    correlationId: "33333333-3333-4333-8333-333333333333",
    originatingProduct: "event_suite_resources",
    subject: { canonicalEntityId: "44444444-4444-4444-8444-444444444444", candidateReference: null, entityType: "VENUE" },
    identity: { administrativeRegion: "England", country: "GB", placeId: null, placeIdEvidenceRef: null, ...identity },
    providerAllowances: ["PUBLIC_WEB_SEARCH", "PUBLIC_WEB"],
    costCeiling: { currency: "USD", amount: 0 },
    requestedBy: { actorType: "SYSTEM", actorId: "aire-official-website-discovery" },
    createdAt: NOW,
  };
}
const page = (url: string, body: string) => [{ url, body, kind: "HTML" }];
// The group rule itself, on a website already held. A page found by search is checked separately: this rule alone never accepts it.
const assess = (heldAddress: string | null, url: string, body: string, venueName = "The Lanesborough", requireOperatedSite = false) =>
  assessWebsiteIdentity({ venueName, country: "GB", heldAddress, context: { locality: "London", existingFacts: [] }, finalUrl: url, identityFacts: [], requireOperatedSite, documents: page(url, body) });

test("scope: a venue-named path on a multi-property host is a path prefix; venue-named hosts and homepages are not", () => {
  assert.equal(propertyScopeFor(LANES, "The Lanesborough"), SCOPE);
  assert.equal(propertyScopeFor(`${GROUP}/hotels/the-lanesborough/rooms-suites/`, "The Lanesborough"), SCOPE);
  assert.equal(propertyScopeFor(`${GROUP}/hotels/lanesborough`, "The Lanesborough"), `${GROUP}/hotels/lanesborough/`);
  assert.equal(propertyScopeFor(`${GROUP}/`, "The Lanesborough"), null, "the bare operator homepage never becomes a venue scope");
  assert.equal(propertyScopeFor(`${GROUP}/hotels/the-lanesborough-club-spa/`, "The Lanesborough"), null, "a longer different property slug is not the venue");
  assert.equal(propertyScopeFor("https://www.lanesborough.com/the-lanesborough/", "The Lanesborough"), null, "a host that names the venue keeps origin scope");
  assert.equal(propertyScopeFor("http://www.oetkerhotels.com/hotels/the-lanesborough/", "The Lanesborough"), null, "HTTPS only");
  assert.equal(withinPropertyScope(`${GROUP}/hotels/the-lanesborough`, SCOPE), true);
  assert.equal(withinPropertyScope("https://oetkerhotels.com/hotels/the-lanesborough/contact/", SCOPE), true, "www/apex tolerant");
  assert.equal(withinPropertyScope(`${GROUP}/hotels/le-bristol-paris/`, SCOPE), false);
  assert.equal(withinPropertyScope(`${GROUP}/hotels/the-lanesborough-club/`, SCOPE), false);
  assert.equal(headingNamesVenue("The Lanesborough | Luxury Hotel | Oetker Collection", "The Lanesborough"), true);
  assert.equal(headingNamesVenue("The Lanesborough Club & Spa", "The Lanesborough"), false);
});

test("Lanesborough-like held property page verifies with a path-prefix scope; found by search it is held for review", () => {
  const result = assess(HELD_ADDRESS, LANES, LANES_PAGE);
  assert.equal(result.verified, true);
  assert.equal(result.state, "SELECTED");
  assert.equal(result.scopeUrl, SCOPE);
  assert.ok(result.signals.includes(`verified scope: PATH_PREFIX ${SCOPE}`));
  assert.ok(result.signals.includes("held postcode published on property page"));
  const searched = assess(HELD_ADDRESS, LANES, LANES_PAGE, "The Lanesborough", true);
  assert.equal(searched.reason, "GROUP_PAGE_OPERATOR_NOT_PROVEN", "the cost of refusing listings: a real operator page found by search waits too");
  assert.equal(searched.verified, false);
  // Identity facts alone (stored-verifier path) carry the same proof when they belong to that exact page.
  const fromFacts = assessGroupPropertyPage({ venueName: "The Lanesborough", country: "GB", heldAddress: HELD_ADDRESS, pageUrl: LANES, identityFacts: [{ fieldName: "pageTitle", value: "The Lanesborough | Oetker Collection", sourceUrl: LANES }, { fieldName: "address", value: "The Lanesborough, Hyde Park Corner, London SW1X 7TA", sourceUrl: LANES }] });
  assert.equal(fromFacts.applicable && fromFacts.verified, true);
  // A record joining two premises holds two postcodes; either one on the page proves the property.
  assert.equal(assess("Hyde Park Corner, London SW1X 7TA, 1 Other Road, London W1K 1AA", LANES, LANES_PAGE).verified, true);
});

const LISTING = "https://www.venue-listings.example/places/fernleigh-barn";
const LISTING_PAGE = `<html><head><title>Fernleigh Barn | Venue Listings</title></head><body><h1>Fernleigh Barn</h1><address>Fernleigh Barn, Orchard Lane, Exampleton ZZ1 1ZZ</address></body></html>`;
const listing = (requireOperatedSite: boolean, existingFacts: Array<{ fieldName: string; value: unknown; evidenceRef?: string }> = []) =>
  assessWebsiteIdentity({ venueName: "Fernleigh Barn", country: "GB", heldAddress: "Orchard Lane, Exampleton ZZ1 1ZZ", context: { locality: "Exampleton", existingFacts }, finalUrl: LISTING, identityFacts: [], requireOperatedSite, documents: page(LISTING, LISTING_PAGE) });

test("a search-found listing page with the venue's name and postcode is not the venue's website", () => {
  const found = listing(true);
  assert.equal(found.verified, false);
  assert.equal(found.state, "UNVERIFIED", "held for review, not rejected: a real group page looks the same");
  assert.equal(found.reason, "GROUP_PAGE_OPERATOR_NOT_PROVEN");
  assert.equal(found.scopeUrl, undefined);
  assert.deepEqual(found.signals, [], "no path-prefix grant travels with a refusal");
  // A website Nexus or AIRE already holds, or an accepted association, is not a search guess and still verifies.
  assert.equal(listing(false).verified, true);
  assert.equal(listing(true, [{ fieldName: "verifiedWebsiteOriginMatch", value: true, evidenceRef: "evidence:fixture" }]).verified, true);
});

test("the group homepage never verifies as the venue, even when it lists the venue and its postcode", () => {
  const home = assess(HELD_ADDRESS, `${GROUP}/`, GROUP_HOME);
  assert.equal(home.verified, false);
  assert.equal(home.scopeUrl, undefined);
  assert.deepEqual(assessGroupPropertyPage({ venueName: "The Lanesborough", country: "GB", heldAddress: HELD_ADDRESS, pageUrl: `${GROUP}/`, identityFacts: [], documents: page(`${GROUP}/`, GROUP_HOME) }), { applicable: false });
  // A sibling property page that mentions the venue and its postcode is not the venue either.
  assert.equal(assess(HELD_ADDRESS, `${GROUP}/hotels/le-bristol-paris/`, SIBLING_PAGE).verified, false);
});

test("a property page that names the venue but lacks the held postcode is rejected", () => {
  const noPostcode = LANES_PAGE.replace(/SW1X 7TA/g, "");
  const group = assessGroupPropertyPage({ venueName: "The Lanesborough", country: "GB", heldAddress: HELD_ADDRESS, pageUrl: LANES, identityFacts: [], documents: page(LANES, noPostcode) });
  assert.equal(group.applicable && !group.verified && group.reason, "PROPERTY_PAGE_POSTCODE_NOT_PUBLISHED");
  assert.equal(assess(HELD_ADDRESS, LANES, noPostcode).verified, false);
  const otherPostcode = LANES_PAGE.replace(/SW1X 7TA/g, "SW1X 7TB");
  assert.equal(assess(HELD_ADDRESS, LANES, otherPostcode).verified, false, "a different full postcode is not the held one");
  const otherName = LANES_PAGE.replace(/<title>[^<]*<\/title>/, "<title>The Lanesborough Club &amp; Spa</title>").replace("<h1>The Lanesborough</h1>", "<h1>The Lanesborough Club &amp; Spa</h1>");
  assert.equal(assess(HELD_ADDRESS, LANES, otherName).verified, false, "a longer different property name in title/H1 is not the venue");
});

test("a truncated held postcode is completed only by a page postcode with the same outward code that starts with it", () => {
  assert.equal(assess("Hyde Park Corner, London SW1X 7", LANES, LANES_PAGE).verified, true);
  const outward = assess("Hyde Park Corner, London SW1X", LANES, LANES_PAGE);
  assert.equal(outward.verified, true);
  assert.ok(outward.signals.includes("truncated held postcode completed on property page"));
  assert.equal(assess("Hyde Park Corner, London SW1X 8", LANES, LANES_PAGE).verified, false, "inward digit must match");
  assert.equal(assess("Hyde Park Corner, London SW1", LANES, LANES_PAGE).verified, false, "SW1 is a different outward code from SW1X");
  const unnamed = LANES_PAGE.replace(/<title>[^<]*<\/title>/, "<title>Luxury hotel in London</title>").replace("<h1>The Lanesborough</h1>", "<h1>Welcome</h1>");
  assert.equal(assess("Hyde Park Corner, London SW1X 7", LANES, unnamed).verified, false, "the page must also name the venue");
});

test("site identity: sibling properties are refused; operator-shared pages only when linked from inside the prefix", () => {
  const site = new SiteIdentity(LANES, 2, SCOPE);
  assert.equal(site.isAllowedUrl(`${GROUP}/hotels/the-lanesborough/contact/`), true);
  assert.equal(site.admitUrl(`${GROUP}/hotels/le-bristol-paris/`, LANES), false);
  assert.equal(site.admitUrl(`${GROUP}/`, LANES), false, "operator homepage");
  assert.equal(site.admitUrl(`${GROUP}/hotels/contact/`, LANES), false, "under the property container: a sibling slot, not shared");
  assert.equal(sharedOperatorPath(`${GROUP}/hotels/le-bristol-paris/contact/`, SCOPE), false);
  assert.equal(site.admitUrl(`${GROUP}/contact/`, `${GROUP}/hotels/le-bristol-paris/`), false, "linked from outside the prefix");
  assert.equal(site.admitUrl(`${GROUP}/contact/`, LANES), true);
  assert.equal(site.isAllowedUrl(`${GROUP}/contact/`), true);
  assert.equal(site.admitUrl(`${GROUP}/terms-and-conditions/`, `${GROUP}/contact/`), false, "a shared page cannot admit further shared pages");
  assert.equal(site.admitUrl(`${GROUP}/en/brochure/`, LANES), true);
  assert.equal(site.admitLinkedSubdomain("https://careers.oetkerhotels.com/contact/", LANES), false, "no sibling subdomains for a path-scoped site");
  assert.equal(site.decideRedirect(LANES, "/hotels/le-bristol-paris/", 301, "PAGE").next, null);
  assert.equal(site.decideRedirect(LANES, "/", 302, "ENTRY").reason, "OUTSIDE_PROPERTY_SCOPE");
  assert.throws(() => new SiteIdentity(`${GROUP}/`, 2, SCOPE), /outside its verified path scope/);
});

test("crawl: static fetches stay inside the prefix; sibling properties, operator homepage and sitemaps are never requested", async () => {
  const { fetchImpl, seen } = siteFetch(GROUP_SITES);
  const out = await crawlVerifiedSource({ verifiedUrl: LANES, scopeUrl: SCOPE, requestedExtractors: ["IDENTITY", "PUBLIC_CONTACT", "VENUE_FACTS"], venueName: "The Lanesborough", emailGoal: true,
    budget: { maxPages: 8, maxRequests: 20, maxBytesPerResponse: 1_000_000, maxRedirects: 2, maxRetries: 0, timeoutMs: 5_000, minRequestDelayMs: 0 }, fetchImpl, resolveHost: resolver });
  assert.ok(out.documents.length >= 1);
  assert.equal(seen.some(sibling), false, `sibling fetched: ${seen.join(", ")}`);
  assert.equal(seen.includes(`${GROUP}/`), false, "operator homepage fetched");
  assert.equal(seen.some((url) => /sitemap/i.test(url)), false);
  for (const url of seen.filter((item) => !item.endsWith("/robots.txt"))) assert.ok(withinPropertyScope(url, SCOPE) || url === `${GROUP}/contact/`, `out of scope: ${url}`);
  assert.equal(out.observability?.verifiedScope?.kind, "PATH_PREFIX");
  assert.equal(out.observability?.verifiedScope?.url, SCOPE);
});

test("crawl: an entry redirect onto the operator homepage is refused", async () => {
  const { fetchImpl, seen } = siteFetch({ ...GROUP_SITES, [LANES]: { status: 301, headers: { location: "/" } } });
  const out = await crawlVerifiedSource({ verifiedUrl: LANES, scopeUrl: SCOPE, requestedExtractors: ["IDENTITY"],
    budget: { maxPages: 3, maxRequests: 6, maxBytesPerResponse: 1_000_000, maxRedirects: 2, maxRetries: 0, timeoutMs: 5_000, minRequestDelayMs: 0 }, fetchImpl, resolveHost: resolver });
  assert.equal(out.documents.length, 0);
  assert.equal(seen.includes(`${GROUP}/`), false);
  assert.ok(out.observability?.redirectChain.some((hop) => hop.decision === "REFUSED" && hop.reason === "OUTSIDE_PROPERTY_SCOPE"));
});

test("rendered fetches: navigation, documents and the final URL must stay inside the prefix", async () => {
  const site = new SiteIdentity(LANES, 2, SCOPE);
  const base = { policy: { maxRenderedPages: 1, timeoutMs: 2_000 }, maxBytes: 100_000, userAgent: "test", resolveHost: resolver, isAllowedOrigin: (origin: string) => site.isAllowedOrigin(origin), isAllowedDocument: (url: string) => site.isAllowedUrl(url), robotsAllows: () => true };
  const allowed: Array<[string, string, boolean]> = [];
  const adapter = (finalUrl: string) => ({ name: "fixture", async render(args: { allowRequest: (url: string, type: string) => Promise<boolean> }) {
    for (const [url, type] of [[`${GROUP}/hotels/le-bristol-paris/`, "document"], [`${GROUP}/assets/app.js`, "script"], [`${GROUP}/hotels/the-lanesborough/rooms/`, "document"]] as const) allowed.push([url, type, await args.allowRequest(url, type)]);
    return { finalUrl, html: "<html><body>ok</body></html>" };
  } });
  const ok = await guardedRender({ ...base, adapter: adapter(LANES), url: LANES });
  assert.equal(ok.finalUrl, LANES);
  assert.deepEqual(allowed.map(([, , value]) => value), [false, true, true], "sibling document blocked; same-origin script and in-scope document allowed");
  await assert.rejects(guardedRender({ ...base, adapter: adapter(`${GROUP}/hotels/le-bristol-paris/`), url: LANES }), RenderRefusal);
  await assert.rejects(guardedRender({ ...base, adapter: adapter(LANES), url: `${GROUP}/hotels/le-bristol-paris/` }), RenderRefusal);
});

test("official website discovery: a searched group property page is held for review and nothing outside it is requested", async () => {
  const { fetchImpl, seen } = siteFetch(GROUP_SITES);
  const provider = search([
    { url: `${GROUP}/`, title: "Oetker Collection | Masterpiece Hotels" },
    { url: LANES, title: "The Lanesborough | Luxury Hotel in Knightsbridge, London" },
    { url: `${GROUP}/hotels/le-bristol-paris/`, title: "Le Bristol Paris" },
  ]);
  const result = await executeOfficialWebsiteDiscovery(request({ venueName: "The Lanesborough", locality: "London", formattedAddress: HELD_ADDRESS }),
    { searchProvider: provider, fetchImpl, resolveHost: resolver, now: () => NOW, sourceDiscoveryBudget: { minRequestDelayMs: 0 } }) as any;
  assert.notEqual(result.websiteStatus, "OFFICIAL_WEBSITE_DISCOVERED_AND_VERIFIED");
  const held = result.candidates.find((item: any) => item.reasons.includes("GROUP_PAGE_OPERATOR_NOT_PROVEN"));
  assert.ok(held, JSON.stringify(result.candidates));
  assert.ok(held.reasons.includes("PROPERTY_PATH_ALIGNMENT"));
  assert.equal(held.state, "UNVERIFIED");
  assert.equal(seen.some(sibling), false, `sibling fetched: ${seen.join(", ")}`);
  assert.equal(seen.includes(`${GROUP}/`), false, "operator homepage fetched");
});

// Production case (run af1eecde, 2026-12-14): held name carries a trailing "HOTEL"; the held address joins the
// property (truncated postcode) and a registered office. Page fixture modelled on the cached search title and the
// published Lanesborough Place SW1X 7TA address; no network.
const HELD_NAME = "THE LANESBOROUGH HOTEL";
const PROD_HELD = "LANESBOROUGH PLACE, LONDON, SW1X 7A, 1 PORTLAND PLACE, LONDON, W1B 1PR";
const REAL_LIKE_PAGE = `<html><head><title>The Lanesborough London | Luxury Hotel in Knightsbridge</title></head><body>
<nav><a href="/hotels/le-bristol-paris/">Le Bristol Paris</a></nav><h1>The Lanesborough</h1>
<p>The 5-star Lanesborough Hotel in London's Knightsbridge offers 93 luxury rooms.</p>
<a href="/hotels/the-lanesborough/restaurants-bars/">Restaurants &amp; Bars</a>
<p>Events enquiries: <a href="mailto:events@lanesborough.com">events@lanesborough.com</a></p>
<address>The Lanesborough, Hyde Park Corner, 1 Lanesborough Place, London SW1X 7TA</address></body></html>`;
const WITH_OFFICE_FOOTER = REAL_LIKE_PAGE.replace("</body>", "<footer>Registered office: 1 Portland Place, London W1B 1PR</footer></body>");
const groupOf = (heldAddress: string, body: string, url = LANES, venueName = HELD_NAME) => assessGroupPropertyPage({ venueName, country: "GB", heldAddress, pageUrl: url, identityFacts: [], documents: page(url, body) });
const reasonOf = (result: ReturnType<typeof assessGroupPropertyPage>) => result.applicable ? result.reason : "NOT_APPLICABLE";

test("held name with a trailing venue-type word: the property slug and heading match without it, only with that type word on the page", () => {
  assert.equal(propertyScopeFor(LANES, HELD_NAME), SCOPE, "the-lanesborough is the property slug of THE LANESBOROUGH HOTEL");
  assert.equal(propertyScopeFor(`${GROUP}/hotels/grand/`, "Grand Hotel"), null, "a name with no distinctive word left is never shortened");
  assert.equal(propertyScopeFor(`${GROUP}/hotels/the-lanesborough-club-spa/`, HELD_NAME), null);
  assert.equal(headingNamesVenue("The Lanesborough", HELD_NAME), false, "the type word must appear in the page's title or H1");
  assert.equal(headingNamesVenue("The Lanesborough", HELD_NAME, ["The Lanesborough London | Luxury Hotel in Knightsbridge", "The Lanesborough"]), true);
  assert.equal(headingNamesVenue("The Lanesborough", "The Lanesborough Grill", ["The Lanesborough London | Luxury Hotel in Knightsbridge", "The Lanesborough"]), false, "a different type word is not the venue");
  assert.equal(headingNamesVenue("The Lanesborough Club & Spa", HELD_NAME, ["The Lanesborough Club & Spa", "Hotel"]), false);
});

test("production Lanesborough evidence: held SW1X 7A is not a prefix of the page's SW1X 7TA, and the registered office alone does not prove the property", () => {
  assert.equal(reasonOf(groupOf(PROD_HELD, REAL_LIKE_PAGE)), "PROPERTY_PAGE_POSTCODE_NOT_PUBLISHED");
  assert.equal(reasonOf(groupOf(PROD_HELD, WITH_OFFICE_FOOTER)), "PROPERTY_PAGE_ADDRESS_CONFLICT");
  assert.equal(assess(PROD_HELD, LANES, WITH_OFFICE_FOOTER, HELD_NAME).verified, false);
});

test("multi-address held record: every held postcode is considered, including a truncated one before a registered office", () => {
  const consistent = "LANESBOROUGH PLACE, LONDON, SW1X 7T, 1 PORTLAND PLACE, LONDON, W1B 1PR";
  const result = assess(consistent, LANES, REAL_LIKE_PAGE, HELD_NAME);
  assert.equal(result.verified, true, JSON.stringify(result));
  assert.equal(result.scopeUrl, SCOPE);
  assert.ok(result.signals.includes("truncated held postcode completed on property page"));
  assert.equal(assess(consistent, LANES, WITH_OFFICE_FOOTER, HELD_NAME).verified, true, "property and office both on the page");
  assert.equal(assess("LANESBOROUGH PLACE, LONDON, SW1X 7TA, 1 PORTLAND PLACE, LONDON, W1B 1PR", LANES, WITH_OFFICE_FOOTER, HELD_NAME).signals.includes("held postcode published on property page"), true);
  // Negatives.
  const elsewhere = REAL_LIKE_PAGE.replace("SW1X 7TA", "SW3 1AA");
  assert.equal(assess(consistent, LANES, elsewhere, HELD_NAME).verified, false, "a page postcode matching neither held postcode");
  const officeOnly = WITH_OFFICE_FOOTER.replace("SW1X 7TA", "SW3 1AA");
  assert.equal(reasonOf(groupOf(consistent, officeOnly)), "PROPERTY_PAGE_ADDRESS_CONFLICT", "the registered-office postcode alone does not verify a page whose address differs");
  assert.equal(assess(consistent, LANES, officeOnly, HELD_NAME).verified, false);
  const siblingUrl = `${GROUP}/hotels/le-bristol-paris/`;
  assert.equal(assess(consistent, siblingUrl, SIBLING_PAGE.replace("</body>", "<p>Lanesborough Place, London SW1X 7TA</p></body>"), HELD_NAME).verified, false, "a sibling property page on the same operator domain");
  assert.equal(reasonOf(groupOf("Unit B2, Some Street, London W1B 1PR", LANES_PAGE.replace("SW1X 7TA", "B2 1AA"), LANES, "The Lanesborough")), "PROPERTY_PAGE_POSTCODE_NOT_PUBLISHED", "a unit number inside an address part is not a truncated postcode");
});

test("official website discovery on the cached search results: the operator property page is offered to the property rule and held for review even with consistent held evidence", async () => {
  const cached: PublicWebSearchResult[] = [
    { url: LANES, title: "The Lanesborough London | Luxury Hotel in Knightsbridge" },
    { url: "https://www.booking.com/hotel/gb/the-lanesborough.en-gb.html", title: "The Lanesborough, Oetker Hotels, London" },
    { url: "https://en.wikipedia.org/wiki/The_Lanesborough", title: "The Lanesborough" },
    { url: "https://www.instagram.com/the_lanesborough/", title: "The Lanesborough (@the_lanesborough)" },
    { url: `${GROUP}/hotels/the-lanesborough/restaurants-bars/`, title: "Restaurants & Bars in Knightsbridge | The Lanesborough Hotel" },
  ];
  const sites = { ...GROUP_SITES, [LANES]: REAL_LIKE_PAGE };
  const run = async (formattedAddress: string) => {
    const { fetchImpl, seen } = siteFetch(sites);
    const result = await executeOfficialWebsiteDiscovery(request({ venueName: HELD_NAME, locality: "London", formattedAddress }),
      { searchProvider: search(cached), fetchImpl, resolveHost: resolver, now: () => NOW, sourceDiscoveryBudget: { minRequestDelayMs: 0 } }) as any;
    return { result, seen };
  };
  const prod = await run(PROD_HELD);
  const lanes = prod.result.candidates.find((item: any) => item.origin === `${GROUP}/`);
  assert.ok(lanes.reasons.includes("PROPERTY_PATH_ALIGNMENT"), JSON.stringify(lanes));
  assert.notEqual(prod.result.websiteStatus, "OFFICIAL_WEBSITE_DISCOVERED_AND_VERIFIED");
  assert.equal(prod.seen.includes(`${GROUP}/`), false, "operator homepage never fetched");
  const fixed = await run("LANESBOROUGH PLACE, LONDON, SW1X 7T, 1 PORTLAND PLACE, LONDON, W1B 1PR");
  assert.notEqual(fixed.result.websiteStatus, "OFFICIAL_WEBSITE_DISCOVERED_AND_VERIFIED");
  assert.ok(fixed.result.candidates.some((item: any) => item.reasons.includes("GROUP_PAGE_OPERATOR_NOT_PROVEN")), JSON.stringify(fixed.result.candidates));
  assert.equal(fixed.seen.some(sibling), false);
});

test("regression: a normal single-venue site is unchanged (origin scope, no path-prefix signal or fact)", async () => {
  const home = '<html><head><title>Cornex Hall | Events venue in Bristol</title></head><body><h1>Cornex Hall</h1><address>12 Mill Lane, Bristol BS1 4AA</address><a href="/about/">About</a><a href="mailto:events@cornexhall.co.uk">events@cornexhall.co.uk</a></body></html>';
  assert.equal(propertyScopeFor("https://www.cornexhall.co.uk/cornex-hall/", "Cornex Hall"), null);
  const plain = new SiteIdentity("https://www.cornexhall.co.uk/about/");
  assert.equal(plain.scopeUrl, null);
  assert.equal(plain.isAllowedUrl("https://www.cornexhall.co.uk/anything/at/all"), true);
  assert.equal(plain.admitUrl("https://www.cornexhall.co.uk/other/", "https://www.cornexhall.co.uk/about/"), true);
  const { fetchImpl } = siteFetch({ "https://www.cornexhall.co.uk/": home, "https://www.cornexhall.co.uk/about/": home });
  const result = await executeOfficialWebsiteDiscovery(request({ venueName: "Cornex Hall", locality: "Bristol", formattedAddress: "12 Mill Lane, Bristol BS1 4AA, UK" }),
    { searchProvider: search([{ url: "https://www.cornexhall.co.uk/about", title: "Cornex Hall | Events venue in Bristol" }]), fetchImpl, resolveHost: resolver, now: () => NOW, sourceDiscoveryBudget: { minRequestDelayMs: 0 } }) as any;
  assert.equal(result.websiteStatus, "OFFICIAL_WEBSITE_DISCOVERED_AND_VERIFIED");
  assert.equal(result.officialWebsite.url, "https://www.cornexhall.co.uk/");
  assert.equal(result.officialWebsite.verificationSignals.some((signal: string) => /PATH_PREFIX/.test(signal)), false);
  assert.equal(result.candidates[0].reasons.includes("PROPERTY_PATH_ALIGNMENT"), false);
  assert.equal(result.sourceDiscovery.identityFacts.some((fact: any) => fact.fieldName === "verifiedWebsiteScope"), false);
  assert.ok(result.publicContacts.some((item: any) => item.value === "events@cornexhall.co.uk"));
});
