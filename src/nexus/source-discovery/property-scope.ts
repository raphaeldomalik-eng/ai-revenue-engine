import { distinctiveNameTokens, registrableDomain } from "../venue-email.ts";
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

/** A path segment that spells the whole venue name once slugified ("the-lanesborough", "lanesborough"). */
function venueNamedSegmentIndex(segments: string[], venueName: string) {
  const wanted = new Set(nameVariants(venueName).map((value) => value.replace(/\s+/g, "")));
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
  return `${parsed.origin}/${segments.slice(0, index + 1).join("/")}/`;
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
export function headingNamesVenue(value: string, venueName: string) {
  const wanted = new Set(nameVariants(venueName));
  return value.split(/\s+[-–—|·•:]\s+|\s*[|·•–—]\s*|,\s*/).map(normalise).some((part) => wanted.has(part) || wanted.has(part.replace(/^the\s+/, "")));
}

const FULL_UK_POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/gi;
function fullPostcodes(text: string) {
  return [...text.matchAll(FULL_UK_POSTCODE)].map((m) => ({ outward: m[1]!.toUpperCase(), inward: m[2]!.toUpperCase() }));
}
/** A held address that ends in a truncated UK postcode: an outward code alone, or with part of the inward code ("SW1X 7"). */
function truncatedHeldPostcode(address: string) {
  const match = address.trim().match(/(?:^|[\s,])([A-Z]{1,2}\d[A-Z\d]?)(?:\s+(\d[A-Z]?))?\s*$/i);
  if (!match) return null;
  return { outward: match[1]!.toUpperCase(), inwardPrefix: (match[2] ?? "").toUpperCase() };
}

export type GroupPropertyAssessment =
  | { applicable: false }
  | { applicable: true; verified: false; reason: "PROPERTY_PAGE_NOT_FETCHED" | "PROPERTY_PAGE_NAME_NOT_IN_TITLE_OR_HEADING" | "PROPERTY_PAGE_POSTCODE_NOT_PUBLISHED" | "HELD_POSTCODE_UNAVAILABLE"; scopeUrl: string }
  | { applicable: true; verified: true; reason: "VERIFIED_GROUP_PROPERTY_PAGE"; scopeUrl: string; signals: string[] };

/**
 * Accepts a venue's page on a multi-property operator website only when all hold:
 * 1. The URL path has a segment that spells the whole venue name, and the host does not name the venue
 *    (otherwise it is an ordinary single-venue site and this rule does not apply). A bare origin never applies.
 * 2. The page's own <title> or <h1> has a part that is exactly the venue name (not a longer property name).
 * 3. The page publishes a held full UK postcode (any one of several when the held address joins two premises).
 *    A held postcode truncated to its outward code (optionally with the inward digit) is accepted only when a full
 *    postcode on the page has that same outward code and starts with the held inward part; rule 2 already requires
 *    the page to name the venue.
 * GB only: four-digit ZA postal codes are too ambiguous in free page text to carry this proof.
 */
export function assessGroupPropertyPage(input: { venueName: string; country: "GB" | "ZA"; heldAddress: string | null; pageUrl: string; identityFacts: IdentityFact[]; documents?: PageDocument[] }): GroupPropertyAssessment {
  const scopeUrl = propertyScopeFor(input.pageUrl, input.venueName);
  if (!scopeUrl || input.country !== "GB") return { applicable: false };
  const page = pageFacts(input.pageUrl, input.documents, input.identityFacts);
  if (!page) return { applicable: true, verified: false, reason: "PROPERTY_PAGE_NOT_FETCHED", scopeUrl };
  if (!page.titles.some((value) => headingNamesVenue(value, input.venueName))) return { applicable: true, verified: false, reason: "PROPERTY_PAGE_NAME_NOT_IN_TITLE_OR_HEADING", scopeUrl };
  const held = fullPostcodes(input.heldAddress ?? "").map((p) => p.outward + p.inward);
  const truncated = held.length ? null : truncatedHeldPostcode(input.heldAddress ?? "");
  if (!held.length && !truncated) return { applicable: true, verified: false, reason: "HELD_POSTCODE_UNAVAILABLE", scopeUrl };
  const onPage = fullPostcodes(page.text);
  const exact = onPage.some((p) => held.includes(p.outward + p.inward));
  const completed = !exact && truncated !== null && onPage.some((p) => p.outward === truncated.outward && p.inward.startsWith(truncated.inwardPrefix));
  if (!exact && !completed) return { applicable: true, verified: false, reason: "PROPERTY_PAGE_POSTCODE_NOT_PUBLISHED", scopeUrl };
  return {
    applicable: true, verified: true, reason: "VERIFIED_GROUP_PROPERTY_PAGE", scopeUrl,
    signals: [
      "group operator property page",
      "venue named in property page title or heading",
      exact ? "held postcode published on property page" : "truncated held postcode completed on property page",
      "venue-named property path",
      `${PATH_PREFIX_SCOPE_SIGNAL} ${scopeUrl}`.slice(0, 256),
    ],
  };
}
