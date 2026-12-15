import { distinctiveNameTokens, INTERCHANGEABLE_VENUE_SUFFIXES, registrableDomain } from "../venue-email.ts";
import { tags, visibleText } from "./html.ts";

/**
 * Group-operator property pages: one venue's page on an operator website that hosts many properties
 * (https://www.oetkerhotels.com/hotels/the-lanesborough/). The verified website of such a venue is the
 * property's path prefix, never the operator origin, and the crawl stays inside that prefix.
 *
 * Everything here is deterministic and name/URL/page based. There are no per-venue or per-operator lists.
 */

export const PATH_PREFIX_SCOPE_SIGNAL = "verified scope: PATH_PREFIX";

function normalise(value: string) {
  return value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}
function fold(value: string) { return normalise(value).replace(/\s+/g, ""); }
/** The venue name with and without a leading article: "The Lanesborough" also reads as "Lanesborough". */
function nameVariants(venueName: string) {
  const full = normalise(venueName);
  const bare = full.replace(/^the\s+/, "");
  return [...new Set([full, bare].filter((value) => value.length >= 3))];
}
/**
 * A held name ending in a venue-type word ("THE LANESBOROUGH HOTEL") is also read without it ("The Lanesborough"),
 * as ordinary name matching does, but only when the rest still has a distinctive word ("Grand Hotel" never
 * shortens to "Grand"). Headings must then show that same type word somewhere in the page's title or H1.
 */
function typeWordTrimmed(venueName: string) {
  const words = normalise(venueName).split(/\s+/).filter(Boolean);
  const typeWord = words.at(-1);
  if (words.length < 2 || !typeWord || !INTERCHANGEABLE_VENUE_SUFFIXES.has(typeWord)) return null;
  const base = words.slice(0, -1).join(" ");
  if (!distinctiveNameTokens(base).length) return null;
  return { variants: nameVariants(base), typeWord };
}
function stripHost(host: string) { return host.toLowerCase().replace(/\.$/, "").replace(/^www\./, ""); }

/**
 * The host itself names the venue (lanesborough.com, wyllyottstheatre.co.uk, npg.org.uk): a single-venue site whose
 * verified scope stays its origin, exactly as before. Same domain criteria as siteOperatedBySubject.
 */
export function hostNamesVenue(url: string, venueName: string) {
  let host: string;
  try { host = stripHost(new URL(url).hostname); } catch { return false; }
  const label = registrableDomain(host).split(".")[0]!.replace(/[^a-z0-9]/g, "");
  const folded = registrableDomain(host).replace(/[^a-z0-9]/g, "");
  if (distinctiveNameTokens(venueName).some((token) => token.length >= 4 && folded.includes(token))) return true;
  if (label.length >= 5 && fold(venueName).includes(label)) return true;
  const initials = normalise(venueName).split(/\s+/).filter((word) => word && !/^(?:the|of|and|at|in|on|a)$/.test(word)).map((word) => word[0]).join("");
  return initials.length >= 3 && label === initials;
}

/**
 * A path segment that spells the whole venue name once slugified ("the-lanesborough", "lanesborough"), or the
 * name without a trailing venue-type word ("the-lanesborough" for "The Lanesborough Hotel").
 */
function venueNamedSegmentIndex(segments: string[], venueName: string) {
  const wanted = new Set([...nameVariants(venueName), ...(typeWordTrimmed(venueName)?.variants ?? [])].map((value) => value.replace(/\s+/g, "")));
  return segments.findIndex((segment) => {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { /* keep raw */ }
    const slug = fold(decoded.replace(/\.(?:html?|php|aspx?)$/i, ""));
    return slug.length >= 3 && wanted.has(slug);
  });
}

/**
 * The verified path-prefix scope for a venue page on a multi-property operator domain, or null when the URL is
 * an ordinary single-venue site (the host names the venue), a bare origin/homepage, or has no venue-named segment.
 * Returns the HTTPS origin plus the path up to and including the venue-named segment, with a trailing slash.
 */
export function propertyScopeFor(url: string, venueName: string | null | undefined): string | null {
  if (!venueName || !venueName.trim()) return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return null;
  if (hostNamesVenue(url, venueName)) return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (!segments.length) return null;
  const index = venueNamedSegmentIndex(segments, venueName);
  if (index < 0) return null;
  // A brand segment can precede the city, branch code and detail endpoint.
  // Do not widen a property grant to every sibling under the brand.
  const end = propertyPathEnd(segments,index);
  return `${parsed.origin}/${segments.slice(0, end).join("/")}/`;
}

export function propertyPathEnd(segments:string[], namedIndex:number) {
  const subpage = segments.findIndex((s,i) => i > namedIndex &&
    /^(?:feedback|contact|enquiries|book(?:ing)?|rooms|menus?|offers|weddings|events|directions|gallery|reviews?)(?:-|$)/i.test(s));
  return subpage < 0 ? segments.length : subpage;
}

/** Same HTTPS host (www/apex tolerant) and a path equal to, or below, the scope prefix. */
export function withinPropertyScope(url: string, scopeUrl: string) {
  try {
    const target = new URL(url);
    const scope = new URL(scopeUrl);
    if (target.protocol !== "https:" || scope.protocol !== "https:" || target.username || target.password || target.port !== scope.port) return false;
    if (stripHost(target.hostname) !== stripHost(scope.hostname)) return false;
    const prefix = scope.pathname.endsWith("/") ? scope.pathname : `${scope.pathname}/`;
    return target.pathname === prefix.slice(0, -1) || target.pathname.startsWith(prefix);
  } catch { return false; }
}

// Operator-wide shared pages a property page may link to: contact, enquiries, brochures and terms-type pages.
// An optional two-letter locale segment may precede them ("/en/contact"). Any other path is another property's
// page or operator marketing and stays outside the venue's scope.
const SHARED_OPERATOR_SEGMENT = /^(?:contact(?:-us)?|get-in-touch|enquir(?:y|ies)|enquire|brochures?|downloads?|terms(?:-and-conditions|-of-use|-conditions)?|conditions(?:-of-(?:use|sale))?|legal|legal-notice|imprint|privacy(?:-policy|-notice)?|cookies?(?:-policy)?|accessibility(?:-statement)?)$/i;

export function sharedOperatorPath(url: string, scopeUrl: string) {
  let target: URL;
  let scope: URL;
  try { target = new URL(url); scope = new URL(scopeUrl); } catch { return false; }
  if (stripHost(target.hostname) !== stripHost(scope.hostname) || target.protocol !== "https:" || target.port !== scope.port) return false;
  if (withinPropertyScope(url, scopeUrl)) return false;
  const segments = target.pathname.split("/").filter(Boolean);
  const body = segments.length >= 2 && /^[a-z]{2}(?:-[a-z]{2})?$/i.test(segments[0]!) ? segments.slice(1) : segments;
  if (!body.length || body.length > 2 || !SHARED_OPERATOR_SEGMENT.test(body[0]!)) return false;
  // The property's own container ("/hotels/") holds sibling properties; nothing under it is operator-shared.
  const container = scope.pathname.split("/").filter(Boolean).slice(0, -1);
  if (container.length && container.every((segment, index) => segments[index] === segment)) return false;
  return true;
}

type PageFacts = { url: string; titles: string[]; text: string };
type IdentityFact = { fieldName: string; value: unknown; sourceUrl?: string };
type PageDocument = { url: string; body: string; kind?: string };

function sameDocument(a: string, b: string) {
  try {
    const x = new URL(a), y = new URL(b);
    x.hash = ""; y.hash = "";
    return stripHost(x.hostname) === stripHost(y.hostname) && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "") && x.search === y.search;
  } catch { return false; }
}

function pageFacts(pageUrl: string, documents: PageDocument[] | undefined, identityFacts: IdentityFact[]): PageFacts | null {
  const document = documents?.find((item) => item.kind !== "PDF" && item.kind !== "CALENDAR" && sameDocument(item.url, pageUrl));
  if (document) {
    const title = visibleText(tags(document.body, "title")[0]?.inner ?? "");
    const heading = visibleText(tags(document.body, "h1")[0]?.inner ?? "");
    return { url: document.url, titles: [title, heading].filter(Boolean), text: visibleText(document.body) };
  }
  const own = identityFacts.filter((fact) => fact.sourceUrl && sameDocument(fact.sourceUrl, pageUrl) && typeof fact.value === "string");
  if (!own.length) return null;
  return {
    url: pageUrl,
    titles: own.filter((fact) => ["pageTitle", "siteName", "explicitVenueName"].includes(fact.fieldName)).map((fact) => fact.value as string),
    text: own.filter((fact) => fact.fieldName === "address").map((fact) => fact.value as string).join(" \n "),
  };
}

/**
 * A title or H1 names the venue when one of its separated parts is exactly the venue name ("The Lanesborough |
 * Luxury Hotel in Knightsbridge | Oetker Collection"). "The Lanesborough Club & Spa" names a different thing.
 */
export function headingNamesVenue(value: string, venueName: string, pageHeadings: string[] = [value]) {
  const parts = value.split(/\s+[-–—|·•:]\s+|\s*[|·•–—]\s*|,\s*/).map(normalise);
  const named = (wanted: Set<string>) => parts.some((part) => wanted.has(part) || wanted.has(part.replace(/^the\s+/, "")));
  if (named(new Set(nameVariants(venueName)))) return true;
  // "The Lanesborough" names "THE LANESBOROUGH HOTEL" only when the page's own title or H1 also says "hotel".
  const trimmed = typeWordTrimmed(venueName);
  return Boolean(trimmed && named(new Set(trimmed.variants)) && pageHeadings.some((heading) => ` ${normalise(heading)} `.includes(` ${trimmed.typeWord} `)));
}

const FULL_UK_POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/gi;
// A chain name plus a town is not sufficient. Require the same page to
// publish the held street, town and full postcode, on a property path
// below the named brand. A region, neighbourhood or marketing suffix fails.
function localityQualifiedName(page: PageFacts, name: string, held: string | null, addresses: string[]) {
  const [street, town] = (held ?? "").split(",").map(normalise);
  const codes = fullPostcodes(held ?? "");
  if (!street || street.length < 4 || !town || town.length < 3 || codes.length !== 1 ||
      normalise(name).split(" ").includes(town)) return false;
  const segments = new URL(page.url).pathname.split("/").filter(Boolean);
  const brand = venueNamedSegmentIndex(segments, name);
  const city = segments.findIndex((part,i) => i > brand && fold(part) === fold(town));
  if (brand < 0 || city < 0 || city >= segments.length-1) return false;
  const expected = normalise(name) + " " + town;
  if (!page.titles.some(t => normalise(t) === expected)) return false;
  return addresses.some(address => {
    const parts = address.split(",").map(normalise);
    return parts[0] === street && parts[1] === town && fullPostcodes(address).some(code =>
      code.outward === codes[0]!.outward && code.inward === codes[0]!.inward);
  });
}

function fullPostcodes(text: string) {
  return [...text.matchAll(FULL_UK_POSTCODE)].map((m) => ({ outward: m[1]!.toUpperCase(), inward: m[2]!.toUpperCase() }));
}
/** A truncated UK postcode at the end of an address part: an outward code alone, or with part of the inward code ("SW1X 7"). */
function truncatedPostcode(part: string) {
  const match = part.trim().match(/(?:^|[\s,])([A-Z]{1,2}\d[A-Z\d]?)(?:\s+(\d[A-Z]?))?\s*$/i);
  if (!match) return null;
  return { outward: match[1]!.toUpperCase(), inward: (match[2] ?? "").toUpperCase() };
}
const POSTCODE_ONLY_PART = /^[A-Z]{1,2}\d[A-Z\d]?(?:\s+\d[A-Z]?)?$/i;
type HeldPostcode = { outward: string; inward: string; full: boolean };
/**
 * Every postcode a held address carries. Inventory rows can join two addresses ("LANESBOROUGH PLACE, LONDON,
 * SW1X 7A, 1 PORTLAND PLACE, LONDON, W1B 1PR"): each full postcode counts, and so does a truncated one that is
 * either its own comma-separated part or ends the whole address (where "Unit B2"-style text cannot be mistaken for it).
 */
function heldPostcodes(address: string): HeldPostcode[] {
  const parts = address.split(",").map((part) => part.trim()).filter(Boolean);
  const held: HeldPostcode[] = [];
  parts.forEach((part, index) => {
    const full = fullPostcodes(part);
    if (full.length) { held.push(...full.map((p) => ({ ...p, full: true }))); return; }
    const truncated = index === parts.length - 1 || POSTCODE_ONLY_PART.test(part) ? truncatedPostcode(part) : null;
    if (truncated) held.push({ ...truncated, full: false });
  });
  return held.filter((item, index) => held.findIndex((other) => other.outward === item.outward && other.inward === item.inward && other.full === item.full) === index);
}
/** A page postcode is the held one, or completes a truncated held one (same outward code, starts with the held inward part). */
function explains(page: { outward: string; inward: string }, held: HeldPostcode) {
  return page.outward === held.outward && (held.full ? page.inward === held.inward : page.inward.startsWith(held.inward));
}

export type GroupPropertyAssessment =
  | { applicable: false }
  | { applicable: true; verified: false; reason: "PROPERTY_PAGE_NOT_FETCHED" | "PROPERTY_PAGE_NAME_NOT_IN_TITLE_OR_HEADING" | "PROPERTY_PAGE_POSTCODE_NOT_PUBLISHED" | "PROPERTY_PAGE_ADDRESS_CONFLICT" | "HELD_POSTCODE_UNAVAILABLE"; scopeUrl: string }
  | { applicable: true; verified: true; reason: "VERIFIED_GROUP_PROPERTY_PAGE"; scopeUrl: string; signals: string[] };

/**
 * Accepts a venue's page on a multi-property operator website only when all hold:
 * 1. The URL path has a segment that spells the whole venue name, and the host does not name the venue
 *    (otherwise it is an ordinary single-venue site and this rule does not apply). A bare origin never applies.
 * 2. The page's own <title> or <h1> has a part that is exactly the venue name (not a longer property name). A held
 *    name ending in a venue-type word may be named without it when the title or H1 also carries that word.
 * 3. The page publishes a held full UK postcode (any one of several when the held address joins two addresses).
 *    A held postcode truncated to its outward code (optionally with the inward digit) is accepted only when a full
 *    postcode on the page has that same outward code and starts with the held inward part; rule 2 already requires
 *    the page to name the venue. When the held record joins two addresses, the page shows only one of them and
 *    also publishes a postcode neither explains, the page's address differs and it is rejected.
 * GB only: four-digit ZA postal codes are too ambiguous in free page text to carry this proof.
 */
export function assessGroupPropertyPage(input: { venueName: string; country: "GB" | "ZA"; heldAddress: string | null; pageUrl: string; identityFacts: IdentityFact[]; documents?: PageDocument[] }): GroupPropertyAssessment {
  const scopeUrl = propertyScopeFor(input.pageUrl, input.venueName);
  if (!scopeUrl || input.country !== "GB") return { applicable: false };
  const page = pageFacts(input.pageUrl, input.documents, input.identityFacts);
  if (!page) return { applicable: true, verified: false, reason: "PROPERTY_PAGE_NOT_FETCHED", scopeUrl };
  const directName = page.titles.some(value => headingNamesVenue(value, input.venueName, page.titles));
  const addresses = input.identityFacts.filter(f => f.fieldName === "address" && f.sourceUrl &&
    sameDocument(f.sourceUrl, page.url) && typeof f.value === "string").map(f => f.value as string);
  const localName = !directName && localityQualifiedName(page, input.venueName, input.heldAddress, addresses);
  if (!directName && !localName) return { applicable: true, verified: false, reason: "PROPERTY_PAGE_NAME_NOT_IN_TITLE_OR_HEADING", scopeUrl };
  const held = heldPostcodes(input.heldAddress ?? "");
  if (!held.length) return { applicable: true, verified: false, reason: "HELD_POSTCODE_UNAVAILABLE", scopeUrl };
  const onPage = fullPostcodes(page.text);
  const published = addresses.flatMap(fullPostcodes);
  if ((published.length && !published.some(p => held.some(h => explains(p,h)))) ||
      (localName && [...onPage,...published].some(p => !held.some(h => explains(p,h)))))
    return { applicable: true, verified: false, reason: "PROPERTY_PAGE_ADDRESS_CONFLICT", scopeUrl };
  const matched = held.filter((h) => onPage.some((p) => explains(p, h)));
  if (!matched.length) return { applicable: true, verified: false, reason: "PROPERTY_PAGE_POSTCODE_NOT_PUBLISHED", scopeUrl };
  // A record joining two addresses (premises plus a registered office) where the page shows only one of them and
  // also publishes a postcode neither held address explains: the page's own address differs from the held
  // premises, so the matched postcode (typically an operator office in a footer) does not prove this property.
  if (held.length > 1 && matched.length < held.length && onPage.some((p) => !held.some((h) => explains(p, h))))
    return { applicable: true, verified: false, reason: "PROPERTY_PAGE_ADDRESS_CONFLICT", scopeUrl };
  const exact = matched.some((h) => h.full);
  return {
    applicable: true, verified: true, reason: "VERIFIED_GROUP_PROPERTY_PAGE", scopeUrl,
    signals: [
      "group operator property page",
      "venue named in property page title or heading",
      ...(localName ? ["locality suffix independently matched to property path, street and postcode"] : []),
      exact ? "held postcode published on property page" : "truncated held postcode completed on property page",
      "venue-named property path",
      `${PATH_PREFIX_SCOPE_SIGNAL} ${scopeUrl}`.slice(0, 256),
    ],
  };
}
