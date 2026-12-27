import { listedDomainLabels } from "../../public-suffix.ts";
import { createHash } from "node:crypto";
import type { SourceExtractor } from "../../contracts.ts";
import { byTag, closestAncestor, elements, parseHtml, precedingHeading, textContent, type DomElement } from "../dom.ts";
import { attributes, decodeHtml, hrefTags, selfClosingTags, tags, visibleText } from "../html.ts";
import { canonicalHttpsUrl } from "../network.ts";
import { registrableDomain, wwwCounterpart } from "../site-identity.ts";
import { recognisedEmailDomain } from "../../email-suffix.ts";
import { acceptVenueEmail, distinctiveNameTokens } from "../../venue-email.ts";
import type { FetchedDocument } from "../types.ts";
import { cleanVenueNameCandidate, isAdvicePageUrl, isFurnitureHeading, plausibleSpaceName, isNavigationName, isWebAddress, isOtherCompanyName } from "./name-safety.ts";
import { addressSourceText, insideExcluded, trimFactText, vetAddress, withoutVisitorText } from "./address-safety.ts";

export type IdentityFact = { fieldName: string; value: unknown; sourceUrl: string; evidenceRef: string; confidence?: number };
export type ContactPurpose = "ENQUIRIES" | "BOOKINGS" | "SALES_HIRE" | "CORPORATE_SUPPORT" | "GENERAL" | "SWITCHBOARD" | "BOX_OFFICE" | "MESSAGING" | "FORM";
export type PublicContact = {
  type: string; value: string; sourceUrl: string; confidence: number | null; reviewRequired: boolean; evidenceRef: string;
  /** Internal classification; V1 publicContact cannot carry these, so they drive ordering and telemetry only. */
  purpose: ContactPurpose; normalized: string; original: string; label: string | null;
};
export type VenueFact = { fieldName: string; value: unknown; sourceUrl: string; confidence: number | null; reviewRequired: boolean; evidenceRef: string };
type RightsState = "UNKNOWN_RIGHTS" | "PERMISSION_REQUIRED" | "RIGHTS_RESERVED" | "VERIFIED_REUSABLE";
type RightsEvidence = { basis: string; sourceUrl: string; evidenceRef: string; statement: string };
export type ImageCandidate = { sourceImageUrl: string; sourcePageUrl: string; filename: string | null; alt: string | null; title: string | null; caption: string | null; width: number | null; height: number | null; mime: string | null; likelyRole: string; exactVenue: boolean | null; discoveredAt: string; originDomain: string; rightsState: RightsState; rightsEvidence: RightsEvidence | null; operatorConfirmed: false };
export type ResourceExtraction = { identityFacts: IdentityFact[]; publicContacts: PublicContact[]; venueFacts: VenueFact[]; imageCandidates: ImageCandidate[]; evidenceRefs: string[]; warnings: string[] };

const RIGHTS_RANK: Record<RightsState, number> = { UNKNOWN_RIGHTS: 0, VERIFIED_REUSABLE: 1, PERMISSION_REQUIRED: 2, RIGHTS_RESERVED: 3 };
const clean = (value: unknown): string | null => typeof value === "string" ? value.trim().replace(/\s+/g, " ") || null : null;
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : value == null ? [] : [value];
const typed = (node: Record<string, unknown>, name: string) => list(node["@type"]).some((type) => String(type).toLowerCase().split(/[\/#]/).pop() === name.toLowerCase());
const ref = (doc: FetchedDocument, kind: string, value: string) => `source:${doc.sourceHash}:${kind}:${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
const bareHost = (url: string) => new URL(url).hostname.toLowerCase().replace(/^www\./, "");

/** Same site means same origin or the apex/www counterpart; structured data often names the other host. */
function sameOrigin(value: string, base: string): string | null {
  const result = canonicalHttpsUrl(value, base);
  if (!result) return null;
  const target = new URL(result); const origin = new URL(base);
  if (target.origin === origin.origin) return result;
  return target.protocol === origin.protocol && target.port === origin.port && wwwCounterpart(target.hostname.toLowerCase()) === origin.hostname.toLowerCase() ? result : null;
}
// A name confirmed by the site itself, and one that only a page title gave.
export const NAME_CONFIRMED = 0.9, NAME_UNCONFIRMED = 0.4;
const nameKey = (value: string) => value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "").replace(/^the/, "");
const nameParts = (value: string) => value.split(/\s*[|·•]\s*|\s+[-–—:]\s+/).map((part) => part.trim()).filter(Boolean);

// A kind of place is not a name, even where the domain is that word.
const GENERIC_NAME = /^(?:the\s+)?(?:club|bar|pub|venue|theatre|theater|hall|nightclub|restaurant|official(?: site| website)?|uk)$/i;

// Words that only say what kind of thing the name before them is.
const DESCRIPTION_WORD = /^(?:music|arts|festival|official|website|site|online|uk|20\d\d)$/i;
const DESCRIBES = /^(?:festival|official|website|uk|20\d\d)$/i;

/** "Lantern Festival 2027" on lantern.example gives "Lantern"; anything else gives nothing. */
function beforeDescription(part: string, domain: string): string | null {
  const words = part.split(/\s+/);
  for (let at = 1; at < words.length; at += 1) {
    const name = words.slice(0, at).join(" "), tail = words.slice(at);
    if (domain.length > 3 && nameKey(name) === domain && !isNavigationName(name) && !GENERIC_NAME.test(name)
      && tail.every((word) => DESCRIPTION_WORD.test(word)) && tail.some((word) => DESCRIBES.test(word))) return name;
  }
  return null;
}

/** The one short part of a title that holds the domain's words, leaving a tagline behind. */
function partWithDomain(title: string | null, domain: string): string | undefined {
  const parts = nameParts(title ?? "");
  if (parts.length < 2 || domain.length < 4) return undefined;
  const holding = parts.filter((part) => {
    const words = part.split(/\s+/);
    if (words.length > 6 || /^(?:welcome|tickets?|about|home)\b/i.test(part)) return false;
    return words.some((_, from) => words.slice(from).some((__, length) => nameKey(words.slice(from, from + length + 1).join(" ")) === domain));
  });
  return holding.length === 1 ? holding[0] : undefined;
}

// A year at the end of a name read from a title is the edition's, not the name's.
const withoutEdition = (name: string | null | undefined) => {
  const shorter = name?.replace(/\s+20\d\d$/, "").trim();
  return shorter && shorter.length >= 3 && !/\b(?:of|in|the|since|class)$/i.test(shorter) ? shorter : name;
};

// The registered name in a host: "harbourrooms" in events.harbourrooms.co.uk. A subdomain never names anything.
function registeredLabel(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, "").split(".");
  const listed = listedDomainLabels(parts);
  if (listed) return parts.at(-listed) ?? parts[0] ?? "";
  const second = parts.length > 2 && parts.at(-1)!.length === 2 && /^(?:co|org|com|net|ac|gov|me|ltd|plc)$/.test(parts.at(-2)!);
  return parts.at(second ? -3 : -2) ?? parts[0] ?? "";
}

/**
 * The site's own name, only on clear evidence: given by two different places on the page (site name, title, structured
 * data, heading), and either the whole of its site name or structured name, or the part that is its registered domain.
 * A title alone is enough only for the part that is that domain.
 * A general word is never a name, and a tagline is never cut on a guess.
 */
function confirmedSiteName(host: string, ogName: string | null, structuredNames: string[], title: string | null, heading: string | null): string | null {
  const domain = nameKey(registeredLabel(host));
  const places = [[ogName], [title], structuredNames, [heading]].map((values) => values.flatMap((value) => nameParts(value ?? "")));
  const stated = (name: string) => places.filter((parts) => parts.some((part) => nameKey(part) === nameKey(name))).length >= 2;
  const usable = (name: string) => Boolean(nameKey(name)) && !isNavigationName(name) && !isWebAddress(name) && !isOtherCompanyName(name) && stated(name);
  const byDomain = places.flat().find((part) => domain.length > 2 && nameKey(part) === domain && usable(part));
  if (byDomain) return byDomain;
  // A short stated name with its own dash, given whole between the title's bars, is one name.
  const bars = (title ?? "").split(/\s*\|\s*/);
  const dashed = bars.length > 1 ? [ogName, ...structuredNames].find((name): name is string => Boolean(name) && !name!.includes("|") && name!.split(/\s+/).length <= 4
    && nameParts(name!).length === 2 && !nameParts(name!).some(isNavigationName) && bars.some((bar) => bar.toLowerCase() === name!.toLowerCase())) : undefined;
  if (dashed) return dashed;
  const twice = [ogName, ...structuredNames].find((name): name is string => Boolean(name) && nameParts(name!).length === 1 && usable(name!));
  if (twice) return twice;
  const inTitle = places[1]!.find((part) => domain.length > 2 && nameKey(part) === domain && !isNavigationName(part) && !isWebAddress(part) && !GENERIC_NAME.test(part));
  if (inTitle) return inTitle;
  // The site's own name followed by words that only say what it is, or which year's edition.
  const described = places[1]!.map((part) => beforeDescription(part, domain)).find((part): part is string => Boolean(part));
  if (described) return described;
  return null;
}

function addIdentity(out: ResourceExtraction, doc: FetchedDocument, fieldName: string, value: unknown) {
  if (value == null || value === "") return;
  const evidenceRef = ref(doc, "identity", `${fieldName}:${JSON.stringify(value)}`);
  out.identityFacts.push({ fieldName, value, sourceUrl: doc.url, evidenceRef }); out.evidenceRefs.push(evidenceRef);
}

const TICKETING_DOMAINS = /(?:^|\.)(?:ticketmaster|seetickets|eventbrite|dice\.fm|skiddle|ticketweb|gigantic|axs|ticketsource|fatsoma|universe|tickettailor|ents24|stargreen|wegottickets|ticketline|quicket|computicket|webtickets|howler)\./i;

export function normalizePhone(raw: string, siteHost: string): string {
  let value = raw.replace(/^tel:/i, "").replace(/\(0\)/g, "").trim();
  try { value = decodeURIComponent(value); } catch { /* keep the raw text */ }
  const plus = value.trim().startsWith("+");
  let digits = value.replace(/[^\d]/g, "");
  if (!plus && digits.startsWith("00")) return `+${digits.slice(2)}`;
  if (plus) return `+${digits}`;
  if (/\.uk$/i.test(siteHost) && digits.startsWith("0") && digits.length >= 10 && digits.length <= 11) { digits = digits.slice(1); return `+44${digits}`; }
  return digits;
}

function classifyPurpose(type: string, context: string): ContactPurpose {
  if (type === "WHATSAPP" || type === "BUSINESS_MESSAGING") return "MESSAGING";
  if (type === "CONTACT_FORM") return "FORM";
  const text = context.toLowerCase();
  // Explicit mailbox purpose precedes incidental page terms.
  if (type === "EMAIL" && /^(?:bookings?|reservations?)@/.test(text)) return "BOOKINGS";
  if (/\b(?:corporate|business) support\b/.test(text)) return "CORPORATE_SUPPORT";
  if (/\b(?:special requests|larger groups|drop us a note|contact form)\b/.test(text)) return "ENQUIRIES";
  if (/\b(?:venue[- ]hire|private[- ](?:hire|events?|dining)|hire|functions?|sales|conference|corporate|weddings?|meetings?|events? (?:team|sales|office|enquir))\b|^(?:events|hire|sales|functions|weddings|conference)@/.test(text)) return "SALES_HIRE";
  if (/\b(?:bookings?|reservations?|book (?:the|a|your|now))\b|^(?:bookings?|reservations?|book)@/.test(text)) return "BOOKINGS";
  if (/\bbox[- ]office\b|^(?:boxoffice|tickets)@/.test(text)) return "BOX_OFFICE";
  if (/\b(?:switchboard|main (?:line|office|number)|reception desk)\b/.test(text)) return "SWITCHBOARD";
  if (/\benquir\w*|\binquir\w*|special requests|larger groups|all other enquiries|^(?:enquiries|inquiries)@/.test(text)) return "ENQUIRIES";
  return "GENERAL";
}
const PURPOSE_RANK: Record<ContactPurpose, number> = { SALES_HIRE: 0, BOOKINGS: 1, ENQUIRIES: 2, CORPORATE_SUPPORT: 3, GENERAL: 4, SWITCHBOARD: 5, BOX_OFFICE: 6, FORM: 7, MESSAGING: 8 };

function addContact(out: ResourceExtraction, doc: FetchedDocument, type: string, raw: string | null, confidence: number, reviewRequired = false, context = "") {
  if (!raw) return;
  const original = raw.trim();
  const value = original;
  if (type === "EMAIL" && !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)) return;
  if (type === "EMAIL" && !recognisedEmailDomain(value.split("@")[1] ?? "")) return;
  const webSubdomainMailbox = type === "EMAIL" && /^www\./i.test(value.split("@")[1] ?? "");
  if (type === "EMAIL") {
    const domain = value.split("@")[1]!;
    const unrelatedMailbox = TICKETING_DOMAINS.test(`.${domain}`) && registrableDomain(domain) !== registrableDomain(new URL(doc.url).hostname)
      || /^(?:unsubscribe|noreply|no-reply|donotreply)@/i.test(value);
    if (unrelatedMailbox) reviewRequired = true;
    if (webSubdomainMailbox) reviewRequired = true;
  }
  const normalized = type === "EMAIL" ? value.toLowerCase() : type === "PHONE" || type === "WHATSAPP" && !/^https?:|^whatsapp:/i.test(value) ? normalizePhone(value, new URL(doc.url).hostname) : value;
  if ((type === "PHONE") && normalized.replace(/\D/g, "").length < 7) return;
  const evidenceRef = ref(doc, "contact", `${type}:${value}`);
  const label = `${clean(context) ?? ""}${webSubdomainMailbox ? " Mailbox uses a www subdomain and is retained unchanged pending validation." : ""}`.trim().slice(-512) || null;
  out.publicContacts.push({ type, value, sourceUrl: doc.url, confidence, reviewRequired, evidenceRef, purpose: classifyPurpose(type, `${type === "EMAIL" ? value : ""} ${context} ${new URL(doc.url).pathname.replace(/[\/_-]/g, " ")}`), normalized, original, label });
  out.evidenceRefs.push(evidenceRef);
}
/**
 * A group site's "our properties" page lists every sibling property's mailbox. Those addresses belong to other
 * properties, not to the venue being enriched (2026-11-11 replay: peermont.com/our-properties/ yielded ten
 * mailboxes on nine unrelated domains, all accepted). Three or more different off-domain mailbox domains on one
 * page identify a directory of other properties, so those mailboxes are retained for review, not asserted.
 */
function flagSiblingPropertyMailboxes(doc: FetchedDocument, out: ResourceExtraction, firstIndex: number, venueName = "") {
  const site = registrableDomain(new URL(doc.url).hostname);
  const offDomain = out.publicContacts.slice(firstIndex).filter((item) => item.type === "EMAIL" && !item.reviewRequired && registrableDomain(String(item.value).split("@")[1] ?? "") !== site && !FREE_MAIL.test(String(item.value).split("@")[1] ?? ""));
  // An off-domain mailbox is accepted from the homepage and from contact, hire, event and venue pages. On any other page of
  // a group site it belongs to whatever that page is about (2026-11-11 replay: reception@montebg.co.za on
  // /casino/montecasino-bird-gardens/ was asserted for The Pivot Hotel).
  const pagePath = new URL(doc.url).pathname.toLowerCase();
  const nameTokens = venueName.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 3 && !GENERIC_NAME_WORD.test(token));
  // A path that names the venue only counts when every word in it belongs to the venue name or is a generic path word:
  // "/casino/montecasino-bird-gardens/" shares "montecasino" with "The Pivot Hotel Montecasino" but is another attraction.
  const nameWordSet = new Set(venueName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const pathWordList = pagePath.split(/[^a-z0-9]+/).filter(Boolean);
  const namesVenue = nameTokens.some((token) => pathWordList.includes(token)) && pathWordList.every((word) => nameWordSet.has(word) || GENERIC_PATH_WORD.test(word));
  const relevantPage = pagePath.replace(/\/+$/, "") === "" || PURPOSE_PAGE.test(pagePath) || namesVenue;
  if (!relevantPage && offDomain.length) {
    for (const item of offDomain) {
      item.reviewRequired = true;
      item.label = `${item.label ?? ""} Mailbox of another domain found on a page unrelated to contact or hire; retained for review.`.trim().slice(-512);
    }
    return;
  }
  const domains = new Set(offDomain.map((item) => registrableDomain(String(item.value).split("@")[1] ?? ""))).size;
  // Six or more off-domain mailboxes on one page is a staff or agent directory (2026-11-11 replay: eslondon.co.uk
  // /contact-us/ listed 19 esworld.com agent mailboxes), not a venue enquiry address.
  if (domains < 3 && offDomain.length < 6) return;
  for (const item of offDomain) {
    item.reviewRequired = true;
    item.label = `${item.label ?? ""} Page lists many mailboxes outside the venue site (other properties or staff directory); retained for review.`.trim().slice(-512);
  }
}
/**
 * A group's venue page may list several properties' role mailboxes on the group's own domain
 * (2026-11-11 replay: tsogosun.com/hotel/the-pivot-hotel listed palazzo.reservations@, piazza.reservations@ and
 * hotelperte.reservations@ beside pivot.reservations@). When two or more different property prefixes appear,
 * those that do not match the venue name belong to other properties and are retained for review.
 */
const GENERIC_PATH_WORD = /^(?:the|and|at|of|hotel|hotels|resort|lodge|inn|spa|venue|venues|bar|bars|restaurant|home|our|uk|za|en|us|gb|property|properties|location|locations|accommodation|accommodations|stay|rooms?|suites?|overview|details|gallery|photos|index|html|php|aspx)$/i;
const PURPOSE_PAGE =/contact|enquir|inquir|hire|event|wedding|function|conferenc|corporate|private|book|about|location|find-us|venue|meeting|part(?:y|ies)|celebrat|reserv|get-in-touch|sales|facilit|space|room/i;
/** A WordPress author link (`rel="author"`, vcard) carries the site builder's login e-mail as page metadata, not a venue contact. */
function withoutAuthorMetadata(html: string): string {
  return html.replace(/<a\b[^>]*\brel=["'][^"']*\bauthor\b[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, " ");
}
const PROPERTY_ROLE_MAILBOX =/^([a-z][a-z0-9-]{2,})[._-](?:reservations?|reception|bookings?|events?|info|enquiries|conferences?|banqueting|sales|stay)$/i;
const GENERIC_MAILBOX_PREFIX = /^(?:info|events?|sales|hire|bookings?|booking|enquiries|enquiry|reservations?|reception|general|admin|office|marketing|team|hello|venue|weddings?|functions?|conference|conferences|groups?|corporate|private|res|accounts?|support|manager|head)$/i;
const GENERIC_NAME_WORD = /^(?:the|and|hotel|hotels|resort|lodge|inn|venue|centre|center|hall|house|suites?|spa|bar|club|apartments?|guest|conference|convention)$/i;
function flagOtherPropertyMailboxes(out: ResourceExtraction, firstIndex: number, venueName: string) {
  const tokens = venueName.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 3 && !GENERIC_NAME_WORD.test(token));
  const squashed = venueName.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const prefixed = out.publicContacts.slice(firstIndex).flatMap((item) => {
    if (item.type !== "EMAIL" || item.reviewRequired) return [];
    const prefix = PROPERTY_ROLE_MAILBOX.exec(String(item.value).split("@")[0] ?? "")?.[1]?.toLowerCase();
    return prefix && !GENERIC_MAILBOX_PREFIX.test(prefix) ? [{ item, prefix }] : [];
  });
  if (new Set(prefixed.map((entry) => entry.prefix)).size < 2) return;
  for (const { item, prefix } of prefixed) {
    if (tokens.some((token) => prefix.includes(token) || token.includes(prefix)) || (squashed.length >= 3 && squashed.includes(prefix))) continue;
    item.reviewRequired = true;
    item.label = `${item.label ?? ""} Mailbox names a different property from this venue; retained for review.`.trim().slice(-512);
  }
}
const FREE_MAIL = /^(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|aol|btinternet|sky|mweb|telkomsa|vodamail|webmail|iafrica|absamail)\./i;
function addFact(out: ResourceExtraction, doc: FetchedDocument, fieldName: string, value: unknown, confidence = 0.8,reviewRequired=false) {
  // A heading, FAQ, package, show, bedroom or review site is never a space; its capacity is dropped with it (name-safety.ts).
  if (fieldName === "spaces" && !plausibleSpaceName(String(value))) return;
  if (fieldName === "capacity" && (value as { space: string | null }).space && !plausibleSpaceName((value as { space: string }).space)) return;
  if (fieldName === "capacity") {
    const next = value as { space: string | null; layout: string; count: number };
    const duplicate = out.venueFacts.some((item) => item.fieldName === "capacity" && item.sourceUrl === doc.url
      && (item.value as typeof next).count === next.count && (item.value as typeof next).layout === next.layout
      && ((item.value as typeof next).space ?? "").toLowerCase() === (next.space ?? "").toLowerCase());
    if (duplicate) return;
  }
  if (fieldName === "spaces" && out.venueFacts.some((item) => item.fieldName === "spaces" && item.sourceUrl === doc.url && String(item.value).toLowerCase() === String(value).toLowerCase())) return;
  const evidenceRef = ref(doc, "venue", `${fieldName}:${JSON.stringify(value)}`);
  out.venueFacts.push({ fieldName, value, sourceUrl: doc.url, confidence, reviewRequired, evidenceRef }); out.evidenceRefs.push(evidenceRef);
}
function jsonLdRoots(doc: FetchedDocument): unknown[] {
  const roots: unknown[] = [];
  for (const script of tags(doc.body, "script")) if (/application\/ld\+json/i.test(script.attrs.type ?? "")) {
    try { roots.push(JSON.parse(script.inner.trim().replace(/^<!--|-->$/g, ""))); } catch { /* bad JSON-LD cannot suppress other evidence */ }
  }
  return roots;
}
function structuredNodes(doc: FetchedDocument) {
  const nodes: Record<string, unknown>[] = [];
  const contained = new Set<Record<string, unknown>>();
  const related = new Set<Record<string, unknown>>();
  const visit = (value: unknown, depth: number, key: string, ancillary = false) => {
    if (depth > 8 || nodes.length >= 200) return;
    if (Array.isArray(value)) { value.forEach((item) => visit(item, depth + 1, key, ancillary)); return; }
    if (!value || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    // Facilities and parent operators retain their own evidence, but their
    // types cannot classify the subject (e.g. a lobby bar inside a hotel).
    ancillary ||= key === "containsPlace" || key === "parentOrganization";
    if (ancillary) related.add(node);
    if (node["@type"]) { nodes.push(node); if (key === "containsPlace") contained.add(node); }
    for (const [childKey, item] of Object.entries(node)) if (childKey !== "@context" && item && typeof item === "object") visit(item, depth + 1, childKey, ancillary);
  };
  for (const root of jsonLdRoots(doc)) visit(root, 0, "");
  return { nodes, contained, related };
}
function structuredAddress(value: unknown): string | null {
  if (typeof value === "string") return explicitPublishedAddress(value);
  const address = object(value);
  const street = clean(address.streetAddress);
  const locality = clean(address.addressLocality) ?? clean(object(address.addressLocality).name);
  // A street, region, or postcode on its own is not enough to identify the venue's address.
  if (!street || !locality) return null;
  const parts = ["streetAddress", "addressLocality", "addressRegion", "postalCode", "addressCountry"].map((key) => clean(address[key]) ?? clean(object(address[key]).name)).filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}
function explicitPublishedAddress(text:string):string|null{
  const value=clean(text);
  return value&&value.length>=8&&value.length<=500&&/[a-z]/i.test(value)&&value.includes(',')&&!/\b(?:privacy|copyright|newsletter|subscribe)\b/i.test(value)?value:null;
}
// Free page text may only supply an address when a contact, find-us or venue-name cue sits just before it, and the
// sentence it sits in is not first-person ("I live at ..."). Otherwise a visitor's home address could be read as the venue's.
const ADDRESS_CUE = /\b(?:find us|contact|visit us|visit|address|located|location|where to find|getting here|directions|our venue|come and see|postal|write to|you can find|based at|situated)\b/i;
const FIRST_PERSON = /(?:\bI\b|\bI['’](?:m|ve|d|ll)\b|\b(?:my|me|we['’]re|hello|dear|thanks|thank you)\b|^\s*hi\b)/;
// A registered-office, head-office or similar label directly before an address (same block, short gap) means the address
// belongs to the company, not the venue. A company number, VAT number or the word "invoice" elsewhere does not.
const LEGAL_LABEL_BEFORE = /(?:registered\s+(?:office|address)|head\s+office|correspondence\s+address|invoice\s+address|company\s+(?:address|details)|box\s+office|car\s+park|parking|stage\s+door|deliver(?:y|ies)|loading\s+bay)[^.\n]{0,45}$/i;
export const ledByLegalLabel = (sameBlockPrefix: string): boolean => LEGAL_LABEL_BEFORE.test(sameBlockPrefix);
const ADDRESS_PATTERN = /(?<![\d-])((?:\d{1,5}[a-z]?\s*[-–]\s*)?\d{1,5}[a-z]?\s+[a-z][a-z0-9'’.-]*(?:\s+[a-z][a-z0-9'’.-]*){0,4},\s*[a-z][a-z .'-]{1,50}?(?:,\s*[a-z][a-z .'-]{1,40}){0,2},?\s+(?:[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}|(?:England|Scotland|Wales|Northern Ireland)))\b/gi;
/** Every complete numbered UK address in the text that is not company-labelled and (for free text) cued, in page order. */
function completePublishedUkAddresses(text: string, cueVenueName?: string): string[] {
  const normalized = clean(text)?.replace(/[•·]/g, ", ") ?? "";
  // Require a numbered street, a named locality, and either a UK postcode or a UK nation.
  // A street-number range ("87-88 Bank Street") is kept whole, never cut to its last number.
  // Keep line breaks (clean() flattens them) so a heading above the sentence is not part of it.
  const lined = text.replace(/[ \t\u00a0]+/g, " ").replace(/[•·]/g, ", ");
  const found: string[] = [];
  for (const match of normalized.matchAll(ADDRESS_PATTERN)) {
    const at0 = lined.indexOf(match[1]!);
    const [source, at] = at0 >= 0 ? [lined, at0] : [normalized, match.index ?? 0];
    const window = source.slice(Math.max(0, at - 160), at);
    if (ledByLegalLabel(window.split("\n").at(-1) ?? "")) continue;
    if (cueVenueName !== undefined) {
      const sentenceStart = Math.max(window.lastIndexOf("."), window.lastIndexOf("\n"), window.lastIndexOf("!"), window.lastIndexOf("?"));
      const venue = cueVenueName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      // The cue must sit in the same sentence as the address, not merely in a heading somewhere above it.
      let sentence = window.slice(sentenceStart + 1);
      // An address that opens its own block takes its cue from the line above it (the venue heading or a "Find us" label).
      if (!sentence.trim()) sentence = window.slice(0, sentenceStart + 1).trimEnd().split("\n").at(-1)?.slice(-120) ?? "";
      const hasCue = ADDRESS_CUE.test(sentence) || (venue.length >= 4 && sentence.toLowerCase().replace(/[^a-z0-9]+/g, " ").includes(venue));
      if (!hasCue || FIRST_PERSON.test(sentence)) continue;
    }
    const value = clean(match[1] ?? null);
    if (value) found.push(value);
  }
  return found;
}
const UK_POSTCODE_END = /,?\s+[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
/**
 * A standalone block that is a comma-separated UK address ending in a full postcode, without a street
 * number: "Wyllyotts Theatre, Wyllyotts Place, Darkes Lane, Potters Bar, EN6 2HZ" (2026-12-13 second-20
 * capture: the footer address of a venue-named site was never extracted, so identity stayed unresolved).
 * Only leaf text blocks qualify, so a sentence or a navigation run is never read as an address. A block
 * that names the venue is preferred over another address on the same page.
 */
export function standalonePostcodeAddress(html: string, venueName = ""): string | null {
  return standalonePostcodeAddresses(html, venueName)[0] ?? null;
}
/** Every qualifying block, the one naming the venue first, so a refused first block does not hide a later good one. */
export function standalonePostcodeAddresses(html: string, venueName = ""): string[] {
  const blocks: string[] = [];
  for (const m of html.matchAll(/<(p|div|span|li|address|td|h[1-6])\b[^>]*>((?:(?!<\/?(?:p|div|li|address|td|section|ul|ol|table|h[1-6])\b)[\s\S]){8,400}?)<\/\1>/gi)) {
    const text = clean(visibleText(m[2]!.replace(/<br\s*\/?>/gi, ", ")).replace(/\s*,\s*(?:,\s*)+/g, ", "));
    if (!text || text.length > 200 || /@|https?:|\b(?:tel|phone|email|copyright|privacy)\b/i.test(text) || !UK_POSTCODE_END.test(text)) continue;
    const parts = text.replace(UK_POSTCODE_END, "").split(",").map((part) => part.trim()).filter(Boolean);
    // Address lines are short: "Darkes Lane", "Potters Bar". A clause of six or more words is prose.
    if (parts.length < 2 || parts.length > 6 || parts.some((part) => part.length > 60 || part.split(/\s+/).length > 5 || !/[a-z]{3}/i.test(part))) continue;
    blocks.push(text);
  }
  const target = venueName.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, " ").trim();
  const named = target ? blocks.find((text) => text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").includes(target)) : undefined;
  return named ? [named, ...blocks.filter((text) => text !== named)] : blocks;
}
const validCount = (value: unknown) => {
  const text = String(value ?? "").trim();
  return /^\d{1,6}$/.test(text) && Number(text) >= 1 && Number(text) <= 100000 ? Number(text) : null;
};
const thirdPartyVenueListing = (url: string) => /^\/venues\/venue-[^/]+-\d+\/?$/i.test(new URL(url).pathname);
// Short visible postal blocks only. Do not take a map query, a council
// footer, or neighbouring cards as the street address of a property.
function visiblePostalBlock(root: DomElement): string | null {
  const addresses = new Set<string>();
  for (const el of elements(root, e => e.tag === "p" || e.tag === "address" ||
    (e.attrs.class ?? "").split(/\s+/).includes("address"))) {
    if (closestAncestor(el, a => ["nav","aside","footer","form","template"].includes(a.tag)) || insideExcluded(el)) continue;
    const spans = (el.attrs.class ?? "").split(/\s+/).includes("address")
      ? byTag(el, "span").map(s => clean(textContent(s))).filter(Boolean) : [];
    const text = clean(spans.length >= 3 ? spans.join(", ") : textContent(el));
    if (!text || text.length > 150 || /\b(?:registered office|copyright|directions|visit|email|tel|parking)\b/i.test(text)) continue;
    if (/^[\p{L}\d][\p{L}\d'’&., -]{3,110},\s*[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}(?:,?\s+(?:United Kingdom|UK|England|Scotland|Wales|Northern Ireland))?$/iu.test(text)
      && text.split(",")[0]!.trim().split(/\s+/).length <= 7) addresses.add(text);
  }
  return addresses.size === 1 ? [...addresses][0]! : null;
}

function structured(doc: FetchedDocument, out: ResourceExtraction, extractors: SourceExtractor[], root: DomElement | null, venueName = "") {
  const { nodes, contained } = structuredNodes(doc);
  const listingPage = thirdPartyVenueListing(doc.url);
  const normalizedName = (value: unknown) => clean(value)?.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() ?? "";
  const matchesTarget = (node: Record<string, unknown>) => {
    if (!listingPage) return true;
    const name = normalizedName(node.name);
    const target = normalizedName(venueName);
    if (target && name === target) return true;
    const nodeUrl = clean(node.url) ?? clean(node["@id"]);
    if (!nodeUrl) return false;
    const resolved = sameOrigin(nodeUrl, doc.url);
    return Boolean(resolved && new URL(resolved).pathname.replace(/\/$/, "") === new URL(doc.url).pathname.replace(/\/$/, ""));
  };
  const hasLocalBusiness = nodes.some((node) => matchesTarget(node) && typed(node, "LocalBusiness") && (!clean(node.url) || sameOrigin(clean(node.url)!, doc.url)));
  for (const node of nodes) {
    // On a directory listing, JSON-LD often includes the platform publisher plus the
    // target venue. Only the target listing node can contribute venue evidence.
    if (listingPage && !matchesTarget(node)) {
      // Keep a publisher contact as observed evidence, but explicitly hold it
      // as unassociated so the product consumer cannot turn it into a venue route.
      if (extractors.includes("PUBLIC_CONTACT") && clean(node.email)) {
        addContact(out, doc, "EMAIL", clean(node.email), 0.9, true, "Third-party platform publisher contact; target venue association unresolved");
      }
      continue;
    }
    if (typed(node, "ContactPoint") && (/^\/(?:index\.html?)?$/i.test(new URL(doc.url).pathname) || /\b(?:contact|enquir\w*|book\w*|hire)\b/i.test(new URL(doc.url).pathname))
      && (!clean(node.email) || clean(node.email)!.toLowerCase().endsWith(`@${bareHost(doc.url)}`))
      && /\b(?:book\w*|enquir\w*|venue hire)\b/i.test(clean(node.contactType) ?? "")) {
      if (extractors.includes("PUBLIC_CONTACT")) { addContact(out, doc, "PHONE", clean(node.telephone), 0.9, listingPage, clean(node.contactType) ?? ""); addContact(out, doc, "EMAIL", clean(node.email), 0.9, listingPage, clean(node.contactType) ?? ""); }
      if (extractors.includes("IDENTITY")) addIdentity(out, doc, "contactType", clean(node.contactType));
      continue;
    }
    const organisation = ["Organization", "LocalBusiness"].some((name) => typed(node, name));
    // Hotel schemas can include other hotels in recommendations. A lodging
    // node must describe this exact document and its own primary heading.
    const lodging = ["Hotel","LodgingBusiness","Resort","Motel","BedAndBreakfast","Hostel"].some(t => typed(node,t));
    if (lodging) {
      const url = clean(node.url);
      const heading = normalizedName(visibleText(tags(doc.body,"h1")[0]?.inner ?? ""));
      if (!heading || heading !== normalizedName(node.name) || contained.has(node) ||
          !url || sameOrigin(url,doc.url) !== doc.url) continue;
    }
    const place = lodging || ["Place", "EventVenue", "CivicStructure", "PerformingArtsTheater", "MusicVenue"].some((name) => typed(node, name));
    const business = organisation || place;
    if (!business || (clean(node.url) && !sameOrigin(clean(node.url)!, doc.url))) continue;
    if (contained.has(node)) {
      const name = clean(node.name);
      if (extractors.includes("IDENTITY")) addIdentity(out, doc, "placeName", name);
      const count = validCount(node.maximumAttendeeCapacity);
      if (extractors.includes("VENUE_FACTS") && name) {
        addFact(out, doc, "spaces", name, 0.9);
        if (count) addFact(out, doc, "capacity", { space: name, layout: "unspecified", count, statement: `${name} maximumAttendeeCapacity ${count}` }, 0.9);
      }
      continue;
    }
    if (business && extractors.includes("IDENTITY")) {
      if (lodging) {
        const country = object(node.address).addressCountry;
        addIdentity(out, doc, "addressCountry", clean(country) ?? clean(object(country).name));
      }
      if(organisation){addIdentity(out,doc,"legalName",clean(node.legalName));for(const name of list(node.alternateName))addIdentity(out,doc,"tradingName",clean(name));}
      addIdentity(out, doc, typed(node, "Organization") && !typed(node, "LocalBusiness") && hasLocalBusiness ? "operatorName" : organisation ? "siteName" : "placeName", clean(node.name));
      const fullAddress=structuredAddress(node.address);addIdentity(out, doc, "address",fullAddress);
      if(!fullAddress){
        const partial=object(node.address);
        for(const key of ['addressLocality','addressRegion','postalCode','streetAddress'])addIdentity(out,doc,key,clean(partial[key])??clean(object(partial[key]).name));
      }
      const website = clean(node.url); if (website) addIdentity(out, doc, "website", sameOrigin(website, doc.url));
      for (const link of list(node.sameAs)) if (clean(link)) addIdentity(out, doc, "sameAs", clean(link));
    }
    if (lodging && root && extractors.includes("VENUE_FACTS")) {
      const town = normalizedName(object(node.address).addressLocality);
      // A property-specific introduction may be headed by the town instead of
      // the brand. Preserve only explicit first-person meeting-room offers.
      for (const p of byTag(root, "p")) {
        const text = clean(textContent(p));
        if (!text || text.length > 600 || !/\bour \d+ (?:flexible )?(?:meeting|function|conference) rooms? (?:cater|accommodate|offer)\b/i.test(text) ||
            /\b(?:not|other|sister|nearby|unavailable|closed|except)\b/i.test(text) ||
            closestAncestor(p, a => ["nav","aside","footer","form","template"].includes(a.tag))) continue;
        const section = precedingHeading(root,p);
        if (town && section && (" "+normalizedName(textContent(section))+" ").includes(" "+town+" ") &&
            (" "+normalizedName(node.name)+" ").includes(" "+town+" ")) addFact(out,doc,"hireSuitability",text);
      }
    }
    if (business && extractors.includes("VENUE_FACTS")) {
      const geo = object(node.geo); const latitude = Number(geo.latitude); const longitude = Number(geo.longitude);
      if (geo.latitude != null && geo.longitude != null && Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) addFact(out, doc, "geo", { latitude, longitude }, 0.9);
      const access = clean(node.accessibilityFeature) ?? clean(node.accessibilitySummary); if (access) addFact(out, doc, "accessibility", access, 0.9);
      const count = validCount(node.maximumAttendeeCapacity);
      if ((place || typed(node, "LocalBusiness")) && count) {
        addFact(out, doc, "capacity", { space: null, layout: "unspecified", count, statement: `maximumAttendeeCapacity ${count}` }, 0.9);
      }
    }
    // A directory-wide phone is not a property contact. Require the exact
    // primary hotel schema above and agreement of the labelled line and link.
    const target = normalizedName(venueName);
    const locality = normalizedName(object(node.address).addressLocality);
    if (lodging && root && extractors.includes("PUBLIC_CONTACT") && !listingPage && target &&
        (normalizedName(node.name) === target || (locality && normalizedName(node.name) === target+" "+locality)) &&
        !/\b(?:suppliers?|partners?|sponsors?|directory|search|privacy|terms)\b/i.test(new URL(doc.url).pathname)) {
      const numbers = new Set<string>();
      for (const p of byTag(root, "p")) {
        if (closestAncestor(p, a => ["nav","aside","footer","form","template","header"].includes(a.tag))) continue;
        const number = /^front desk\s*:\s*(\+\s*\d[\d ().-]{7,20}\d)$/i.exec(textContent(p).trim())?.[1];
        const links = byTag(p, "a");
        if (!number || links.length !== 1) continue;
        const href = links[0]!.attrs.href ?? "";
        if (/^tel:\+?[\d ().-]+$/i.test(href) && href.replace(/\D/g,"") === number.replace(/\D/g,""))
          numbers.add(number.replace(/[^\d+]/g,""));
      }
      if (numbers.size === 1) addContact(out,doc,"PHONE",[...numbers][0]!,0.85,false,"Front desk");
    }
    // Newly supported lodging nodes cannot promote a review-only mailbox.
    // Keep the existing visible contact and relationship checks.
    if (!lodging && extractors.includes("PUBLIC_CONTACT")) {
      addContact(out, doc, "PHONE", clean(node.telephone), 0.9); addContact(out, doc, "EMAIL", clean(node.email), 0.9);
      for (const point of list(node.contactPoint)) {
        const contact = object(point);
        addContact(out, doc, "PHONE", clean(contact.telephone), 0.9, false, clean(contact.contactType) ?? ""); addContact(out, doc, "EMAIL", clean(contact.email), 0.9, false, clean(contact.contactType) ?? "");
        if (extractors.includes("IDENTITY")) addIdentity(out, doc, "contactType", clean(contact.contactType));
      }
    }
  }
}
function firstMeta(html: string, key: string): string | null {
  for (const tag of selfClosingTags(html, "meta")) if (tag.attrs.property?.toLowerCase() === key || tag.attrs.name?.toLowerCase() === key) return clean(tag.attrs.content);
  return null;
}
function precedingText(text: string, needle: string, span = 80): string {
  const index = text.indexOf(needle);
  return index < 0 ? "" : text.slice(Math.max(0, index - span), index);
}
/** Inline tags must not split a visible address, and form controls are visitor input, not published contacts. */
function emailSurface(html: string): string {
  return visibleText(html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<textarea\b[^>]*>[\s\S]*?<\/textarea>/gi, " ")
    .replace(/<select\b[^>]*>[\s\S]*?<\/select>/gi, " ")
    .replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, " ")
    .replace(/<input\b[^>]*>/gi, " ")
    .replace(/<br\b[^>]*>/gi, " ")
    .replace(/<\/?(?:span|b|strong|em|i|small|font|u|abbr|label|sup|sub|wbr|mark)\b[^>]*>/gi, "")
    .replace(/<\/?a\b[^>]*>/gi, " "));
}
/** Decode public display markup in place so each address keeps its actual contact context. */
function cloudflareEmailHtml(html: string): string {
  const decode = (encoded: string | undefined) => {
    if (!encoded || !/^[0-9a-f]{4,200}$/i.test(encoded) || encoded.length % 2 !== 0) return null;
    const key = Number.parseInt(encoded.slice(0, 2), 16);
    let email = "";
    for (let index = 2; index < encoded.length; index += 2) email += String.fromCharCode(Number.parseInt(encoded.slice(index, index + 2), 16) ^ key);
    return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email) ? email : null;
  };
  return html.replace(/<a\b([^>]*)>[\s\S]*?<\/a>/gi, (tag: string, attrs: string) => {
    const parsed = attributes(attrs);
    const href = parsed.href;
    const encoded = href?.match(/(?:^|\/)cdn-cgi\/l\/email-protection#([0-9a-f]{4,200})$/i)?.[1];
    return decode(encoded ?? parsed['data-cfemail']) ?? tag;
  }).replace(/<span\b([^>]*\bdata-cfemail\s*=[^>]*)>[\s\S]*?<\/span>/gi, (tag: string, attrs: string) => decode(attributes(attrs)['data-cfemail']) ?? tag);
}
function publishedDescriptions(html: string): string[] {
  const descriptions: string[] = [];
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\b(?:name|property)=["'](?:description|og:description)["']/i.test(tag)) continue;
    const content = tag.match(/\bcontent=["']([^"']*)["']/i)?.[1];
    if (content) descriptions.push(decodeHtml(content));
  }
  return descriptions;
}
function aroundEmail(text: string, email: string, span = 400): string {
  const index = text.toLowerCase().indexOf(email.toLowerCase());
  if (index < 0) return "";
  const preceding=text.slice(0,index),previous=[...preceding.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)].at(-1);
  const boundary=previous?(previous.index??0)+previous[0].length:0;
  // A neighbouring mailbox's role must not qualify this one, and a later
  // designer footer must not contaminate the venue contact preceding it.
  return text.slice(Math.max(boundary,index-span),index+email.length);
}
function publishedEmailReview(email: string, pageUrl: string, context: string, venueName: string): boolean {
  const verdict = acceptVenueEmail(email, pageUrl, venueName, context);
  // A free-mail local part may match the venue name, which is only known to the acquisition caller.
  return !verdict.accepted && verdict.reason !== "PERSONAL_FREE_MAIL_ADDRESS";
}
/** The page without visitor containers; an email on the venue's own domain found inside one is kept, because it is the venue's own address. */
function keepOwnDomainMail(html: string, pageUrl: string): string {
  const cleaned = withoutVisitorText(html);
  if (cleaned === html) return html;
  let site = "";
  try { site = registrableDomain(new URL(pageUrl).hostname) ?? ""; } catch { return cleaned; }
  if (!site) return cleaned;
  const own = new Set<string>();
  for (const match of html.matchAll(/(?<![\w.@-])([a-z0-9][a-z0-9._%+-]*@([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}))(?![\w@-])/gi)) {
    if (registrableDomain(match[2]!) === site && !cleaned.toLowerCase().includes(match[1]!.toLowerCase())) own.add(match[1]!);
  }
  return own.size ? `${cleaned}<p>${[...own].join(" ")}</p>` : cleaned;
}// An address ends in a letter or digit of its domain, so punctuation typed after it in a mailto link is not part of it.
const mailtoRecipient = (href: string) => {
  let value = href.slice(7).split("?")[0] ?? "";
  try { value = decodeURIComponent(value); } catch { /* keep as written */ }
  return value.trim().replace(/[\/.,;:>]+$/, "");
};
function contacts(source: FetchedDocument, out: ResourceExtraction, venueName: string) {
  // Commented-out markup is not published on the page (2026-12-13: a retired number kept in <!-- --> beside the live one).
  // A labelled mailto can point to a different mailbox. Neither side of
  // that link proves routing. Keep independent occurrences on this or other
  // pages, and leave the original document and evidence hash untouched.
  const doc = { ...source, body: keepOwnDomainMail(source.body.replace(/<!--[\s\S]*?-->/g, " "), source.url)
    .replace(/<a\b([^>]*\bmailto:[^>]*)>([\s\S]*?)<\/a>/gi, (anchor, attrs: string, inner: string) => {
      const href = attributes(attrs).href?.trim();
      const label = visibleText(inner).trim().toLowerCase();
      if (!href || !/^mailto:/i.test(href) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(label)) return anchor;
      if (mailtoRecipient(href).toLowerCase() === label) return anchor;
      out.warnings.push("MAILTO_LABEL_CONFLICT: conflicting email link excluded from contact selection.");
      return " ";
    }) };
  const path = new URL(doc.url).pathname;
  // These paths stay out of phone, form, and messaging extraction. Email candidates are still read and classified one by one.
  const excludedNonContactPath = /\b(?:suppliers?|partners?|sponsors?|directory|search|privacy|terms)\b/i.test(path);
  const accommodationDirectory = /(?:^|\/)(?:accommodation|hotels?)(?:\/|$)/i.test(path);
  const contactPurposePath = /(?:^|\/)(?:contact(?:-us)?|meetings?|venue-hire|private-hire|enquir(?:y|ies)|conference)(?:\/|$)/i.test(path);
  const skipNonEmail = excludedNonContactPath || (accommodationDirectory && !contactPurposePath);
  const body = doc.body.replace(/<section\b([^>]*)>[\s\S]*?<\/section>/gi, (section, attrs: string) =>
    /\b(?:ticketing[\s-]*provider|third[\s-]*party|website[\s-]*designer|external[\s-]*support)\b/i.test(`${attrs} ${visibleText(section).slice(0, 100)}`) ? " " : section)
    .replace(/<form\b[^>]*(?:newsletter|subscribe|mailchimp|login|signin)[^>]*>[\s\S]*?<\/form>/gi, " ");
  const primary = visibleText(body.replace(/<footer\b[\s\S]*?<\/footer>/gi, " "));
  const emailText = [emailSurface(cloudflareEmailHtml(withoutAuthorMetadata(doc.body))),...publishedDescriptions(doc.body)].filter(Boolean).join("\n");
  const addPublishedEmail = (email: string, confidence: number, context: string) => {
    const domain = email.split("@")[1] ?? "";
    if (!registrableDomain(domain)) return;
    addContact(out, doc, "EMAIL", email, confidence, thirdPartyVenueListing(doc.url) || publishedEmailReview(email, doc.url, context, venueName), context);
  };
  for (const anchor of hrefTags(doc.body)) {
    const href = (anchor.attrs.href ?? "").trim(); const label = visibleText(anchor.inner);
    if (/^mailto:/i.test(href)) {
      const email = mailtoRecipient(href);
      const anchorIndex=doc.body.toLowerCase().indexOf(href.toLowerCase());
      const fallback=anchorIndex>=0?`${emailSurface(doc.body.slice(Math.max(0,anchorIndex-2000),anchorIndex))} ${email}`:'';
      const context = `${label} ${aroundEmail(emailText, email)||aroundEmail(fallback,email)}`.trim();
      addPublishedEmail(email, 0.95, context);
    }
    else if (skipNonEmail) continue;
    else if (/^tel:/i.test(href)) {
      let phone = href.slice(4);
      try { phone = decodeURIComponent(phone); } catch { /* keep raw */ }
      addContact(out, doc, "PHONE", phone, 0.9, false, `${label} ${precedingText(primary, label || phone)}`);
    }
    else if (/^(?:https:\/\/(?:wa\.me\/\d|(?:api\.)?whatsapp\.com\/send\?phone=)|whatsapp:\/\/send\?phone=)/i.test(href)) addContact(out, doc, "WHATSAPP", href, 0.85, false, label);
    else if (/messenger|facebook\.com\/messages/i.test(href)) addContact(out, doc, "BUSINESS_MESSAGING", href, 0.75, false, label);
    // A navigation link is a crawl lead, not evidence that a form exists.
  }
  if (!skipNonEmail) for (const form of tags(body, "form")) {
    const descriptor = `${form.attrs.action ?? ""} ${form.attrs.id ?? ""} ${form.attrs.class ?? ""} ${form.attrs.name ?? ""}`;
    if (/\b(?:search|comments?|newsletter|login|subscribe|signin|register|password)\b|wp-comments-post|wp-login/i.test(descriptor)) continue;
    if (/type=["']?password/i.test(form.inner)) continue;
    // "contactForm" has no word boundary after "contact"; match camelCase ids as well as hyphenated ones.
    if (!/(?:^|[^a-z])(?:contact|enquir|book|hire|message|sendmail)/i.test(descriptor)
      && !(/<textarea\b/i.test(form.inner) && /(?:name|id)=["']?email/i.test(form.inner))) continue;
    // A venue page whose form posts to its booking provider is still the venue's own enquiry form: the
    // observable contact route is this page, not the provider endpoint (2026-11-11: toca.social #contactForm).
    const action = form.attrs.action?.trim() ? sameOrigin(form.attrs.action, doc.url) ?? doc.url : doc.url;
    if (action) addContact(out, doc, "CONTACT_FORM", action, 0.8, false, descriptor);
  }
  // A label must be separated from the address, or "bookings@venue" would also yield "s@venue".
  // Footer text stays in emailText. Region deletion is not how unrelated addresses are rejected.
  for (const match of emailText.matchAll(/\b(?:email|e-mail|enquiries|bookings?)(?:\s*[:\-]\s*|\s+)([a-z0-9._%+-]+\s*(?:@|\[at\]|\(at\))\s*[a-z0-9.-]+\.[a-z]{2,})/gi)) {
    const value = match[1]!.replace(/\s*(?:\[at\]|\(at\)|@)\s*/i, "@");
    addPublishedEmail(value, /\[at\]|\(at\)/i.test(match[1]!) ? 0.8 : 0.9, aroundEmail(emailText, value) || match[0]);
  }
  for (const match of emailText.matchAll(/(?<![\w.@-])([a-z0-9][a-z0-9._%+-]*@([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}))(?![\w@-])/gi)) {
    addPublishedEmail(match[1]!, 0.85, aroundEmail(emailText, match[1]!));
  }
  if (skipNonEmail) return;
  // Some public institutions label a phone with a Material icon. Only
  // accept a single number in a contact row on the venue's own titled page.
  const heading = clean(visibleText(tags(body, "h1")[0]?.inner ?? ""));
  if (venueName.trim() && heading?.toLowerCase() === venueName.trim().toLowerCase() && /phone_enabled/.test(body)) {
    const rows = elements(parseHtml(body), e => /(?:^|\s)contact-row(?:\s|$)/.test(e.attrs.class ?? ""));
    const numbers = new Set<string>();
    for (const row of rows) {
      if (closestAncestor(row, a => ["nav","aside","footer","header","form","template"].includes(a.tag))) continue;
      const phone = /^phone_enabled\s*(\+?\d[\d ().-]{7,19}\d)$/.exec(textContent(row).trim())?.[1];
      if (phone) numbers.add(phone);
    }
    if (numbers.size === 1) addContact(out,doc,"PHONE",[...numbers][0]!,0.85,false,"Phone");
  }
  const labelledPhone = /\b(?:call(?: us)?|calling|ring us(?: on)?|phone|telephone|tel|box office|reservations|reception|switchboard|bookings?|enquiries)\s*(?:on\s*)?[:\-.]?\s*(\+?\d[\d\s().-]{7,}\d)/gi;
  for (const match of primary.matchAll(labelledPhone)) addContact(out, doc, "PHONE", clean(match[1]), 0.85, false, `${precedingText(primary, match[0], 60)} ${match[0]}`);
  // A labelled number in the venue's own footer ("Box Office: 01305 …") is published contact evidence too.
  const footer = [...body.matchAll(/<footer\b[\s\S]*?<\/footer>/gi)].map((m) => visibleText(m[0])).join("\n");
  for (const match of footer.matchAll(labelledPhone)) addContact(out, doc, "PHONE", clean(match[1]), 0.8, false, `${precedingText(footer, match[0], 60)} ${match[0]}`);
  for (const match of primary.matchAll(/\bwhats\s*app\s*[:\-]?\s*(\+?\d[\d\s().-]{7,}\d)/gi)) addContact(out, doc, "WHATSAPP", clean(match[1]), 0.8, false, match[0]);
}
const practical: Array<[string, RegExp]> = [
  ["accessibility", /\b(?:step[- ]free access|wheelchair access(?:ible)?|accessible toilets?|disabled access|hearing loop|induction loop|accessible entrance|lift access)\b[^.\n]{0,100}/i],
  ["parking", /\b(?:on[- ]site parking|car park|parking spaces?|park and ride)\b[^.\n]{0,100}/i],
  ["publicTransport", /\b(?:public transport(?:ation)?\s*\n[A-Z][\w '().-]{1,55} (?:station|bus stop|tram stop)\b|public transport\b|train station|bus stop|underground station|tube station|tram stop)\b[^.\n]{0,100}/i],
  ["catering", /\b(?:in[- ]house catering|external catering|catering available|choice of caterers)\b[^.\n]{0,100}/i],
  ["bar", /\b(?:licensed bar|private bar|bar service)\b[^.\n]{0,100}/i],
  ["kitchen", /\b(?:commercial kitchen|catering kitchen|kitchen facilities)\b[^.\n]{0,100}/i],
  ["avProduction", /\b(?:AV equipment|audio[- ]visual equipment|production facilities|projector|technical officer\b[^.\n]{0,40}\bsound(?:\/|\s+and\s+|\s*&\s*)lights)\b[^.\n]{0,100}/i],
  ["sound", /\b(?:sound system|PA system|sound equipment)\b[^.\n]{0,100}/i],
  ["lighting", /\b(?:stage lighting|lighting rig|production lighting)\b[^.\n]{0,100}/i],
  ["staging", /\b(?:built[- ]in stage|raised stage|stage facilities|staging available|modular staging|stage equipment)\b[^.\n]{0,100}/i],
  ["loadingAccess", /\b(?:loading bay|loading access|load[- ]?in)\b[^.\n]{0,100}/i],
  ["wifi", /\b(?:(?:free|complimentary) )?(?:wi[- ]?fi|wireless internet)\b[^.\n]{0,100}/i],
  ["power", /\b(?:three[- ]phase power|power outlets?|power supply)\b[^.\n]{0,100}/i],
  ["outdoorSpace", /\b((?:(?:sunny|heated|covered|enclosed)\s+)?(?:beer\s+)?(?:garden|terrace|courtyard|outdoor space))\b/i],
  ["accommodation", /\b(?:on[- ]site accommodation|hotel rooms?|(?:\d{1,4} (?:(?:spacious|comfortable|modern|luxury|and) ){0,4})?bedrooms?)\b[^.\n]{0,100}/i],
  ["cloakroom", /\b(?:cloakroom|coat check)\b[^.\n]{0,100}/i],
  ["hireSuitability", /\b(?:(?:available|suitable)\s+for\s+(?:weddings?|receptions?|corporate events?|conferences?|private events?|meetings?|exhibitions?)|(?:hosts?|offers?)\s+(?:(?:corporate|private|outside)\s+events?\b|full\s+venue\s+hire\b))[^.\n]{0,180}/i],
];

export const RESOURCE_PRACTICAL_FIELDS = Object.freeze(practical.map(([field])=>field));

const LAYOUTS: Array<[RegExp, string]> = [
  [/^(?:theatre|theater)(?:[- ]style)?$/i, "theatre"], [/^cabaret(?:[- ]style)?$/i, "cabaret"], [/^banquet(?:ing)?$/i, "banquet"],
  [/^(?:seated )?dinner(?: dance)?$|^dining$/i, "dinner"], [/^(?:drinks )?reception$/i, "reception"], [/^standing$/i, "standing"],
  [/^seated$/i, "seated"], [/^classroom$/i, "classroom"], [/^boardroom$/i, "boardroom"], [/^u[- ]?shape(?:d)?$/i, "u-shape"],
  [/^hollow square$/i, "hollow-square"], [/^conference$/i, "conference"], [/^cocktail$/i, "cocktail"], [/^(?:lecture|auditorium)$/i, "theatre"],
  [/^(?:capacity|max(?:imum)?(?: capacity)?|guests|people|pax|total capacity)$/i, "unspecified"],
];
const IGNORED_COLUMN = /^(?:size|area|sq\.? ?m|sqm|m2|m²|sq\.? ?ft|sqft|dimensions?|length|width|height|ceiling(?: height)?|floor|level|price|rate|cost|from)\b/i;
function layoutOf(text: string): string | null {
  const value = text.replace(/[():*]/g, " ").replace(/\s+/g, " ").trim();
  for (const [pattern, layout] of LAYOUTS) if (pattern.test(value)) return layout;
  return null;
}
function parseCount(text: string): number | null {
  const value = text.replace(/\s+/g, " ").trim();
  const match = /^(?:up to |max\.? )?(\d{1,3}(?:,\d{3})+|\d{1,6})(?: (?:guests|people|pax))?$/i.exec(value);
  if (!match) return null;
  const count = Number(match[1]!.replaceAll(",", ""));
  return Number.isSafeInteger(count) && count >= 1 && count <= 100000 ? count : null;
}
const NON_SPACE = /^(?:room|rooms|space|spaces|venue|layout|layouts|capacity|capacities|total|name|area|style|format|setup|set[- ]up|type|floor|level|size|dimensions)$/i;
function spaceName(text: string): string | null {
  const value = text.replace(/\s+/g, " ").replace(/[*:]+$/, "").trim();
  if (!value || value.length > 60 || NON_SPACE.test(value) || layoutOf(value) || !/^[A-Za-z0-9]/.test(value) || !/[A-Za-z]/.test(value)) return null;
  if (value.split(" ").length > 6 || /[.!?]$/.test(value)) return null;
  return value;
}
function headingSpace(heading: string | null, docUrl: string): string | null {
  if (!heading) return null;
  const candidate = heading.replace(/\s+(?:hire|facilities)$/i, "");
  const named = /^[\p{L}]/u.test(heading)
    && !/^(?:ideal for|capacities|capacity|our spaces|venue spaces|the space|spaces?$|rooms|facilities|venue|contact|home|gallery|events|newsletter|more at|venue hire|menu|navigation|contents|search|feedback)/i.test(heading)
    && !/^(?:space|room|venue)\s+(?:details|information|info|specifications?|features|overview)$/i.test(heading.trim())
    && !/\b(?:where|included|signup|follow|blog|homepage|experience|everything|enquiry|opening hours|opening times|information|needed|email|details)\b/i.test(heading)
    && !/^(?:private|private hire|hire)$/i.test(heading.trim())
    && !/\b(?:access(?:ible|ibility)?|step[- ]free|wheelchair|tickets?|booking|parking|toilets?|companions?|assistance|performances?)\b/i.test(heading)
    && !/\b(?:event|capacity)\b/i.test(heading)
    && !/^(?:conference|corporate|wedding)\s+venue$/i.test(heading)
    && candidate.replace(/[():/]/g, "").split(/\s+/).filter(Boolean).every((word) => /^[\p{Lu}][\p{L}0-9'&-]*$/u.test(word) || /^\d+$/.test(word))
    && heading.split(/\s+/).length <= 6 && !/[.!?]$/.test(heading)
    && !/\baccommodation\b/i.test(new URL(docUrl).pathname);
  return named ? candidate : null;
}

/** Capacity matrices: layouts as columns and spaces as rows (or transposed). Only explicit cells become facts. */
function capacityTables(doc: FetchedDocument, root: DomElement, out: ResourceExtraction) {
  for (const table of byTag(root, "table")) {
    const rows = elements(table, (element) => element.tag === "tr" && closestAncestor(element, (item) => item.tag === "table") === table)
      .map((row) => row.children.filter((cell): cell is DomElement => cell.type === "element" && (cell.tag === "td" || cell.tag === "th")).map((cell) => textContent(cell)));
    if (rows.length < 2) continue;
    const headerIndex = rows.findIndex((row) => row.filter((cell) => layoutOf(cell)).length >= 1 && row.some((cell) => !parseCount(cell)));
    if (headerIndex < 0) {
      const heading = headingSpace(textContent(precedingHeading(root, table) ?? { type: "text", text: "", parent: null }), doc.url);
      for (const row of rows) {
        if (row.length !== 2) continue;
        const layout = layoutOf(row[0]!); const count = parseCount(row[1]!);
        if (layout && count) addFact(out, doc, "capacity", { space: heading, layout, count, statement: `${row[0]} ${row[1]}` }, 0.85);
      }
      continue;
    }
    const header = rows[headerIndex]!;
    const columns = header.map((cell) => layoutOf(cell));
    const body = rows.slice(headerIndex + 1);
    const transposed = columns.filter(Boolean).length <= 1 && body.filter((row) => layoutOf(row[0] ?? "")).length >= 2;
    if (transposed) {
      for (const row of body) {
        const layout = layoutOf(row[0] ?? ""); if (!layout) continue;
        row.slice(1).forEach((cell, index) => {
          const name = spaceName(header[index + 1] ?? ""); const count = parseCount(cell);
          if (name && count) { addFact(out, doc, "spaces", name, 0.85); addFact(out, doc, "capacity", { space: name, layout, count, statement: `${name} ${row[0]} ${cell}` }, 0.9); }
        });
      }
      continue;
    }
    for (const row of body) {
      const name = spaceName(row[0] ?? "");
      if (!name) continue;
      let any = false;
      row.forEach((cell, index) => {
        const layout = columns[index]; if (!layout || index === 0) return;
        const count = parseCount(cell); if (!count) return;
        any = true;
        addFact(out, doc, "capacity", { space: name, layout, count, statement: `${name} ${header[index]} ${cell}` }, 0.9);
      });
      if (any) addFact(out, doc, "spaces", name, 0.85);
    }
  }
}

function definitionLists(doc: FetchedDocument, root: DomElement, out: ResourceExtraction) {
  for (const dl of byTag(root, "dl")) {
    const heading = precedingHeading(root, dl);
    const space = headingSpace(heading ? textContent(heading) : null, doc.url);
    let term: string | null = null;
    for (const child of dl.children) {
      if (child.type !== "element") continue;
      if (child.tag === "dt") term = textContent(child);
      else if (child.tag === "dd" && term) {
        const layout = layoutOf(term); const count = parseCount(textContent(child));
        if (layout && count) addFact(out, doc, "capacity", { space, layout, count, statement: `${term} ${textContent(child)}` }, 0.85);
        term = null;
      }
    }
  }
}

/** Text matrices (PDF text layers, preformatted blocks): a header of layout columns followed by rows with exactly matching cells. */
export function capacityMatrixLines(lines: string[]): Array<{ space: string; layout: string; count: number; statement: string }> {
  const found: Array<{ space: string; layout: string; count: number; statement: string }> = [];
  const termPattern = /(theatre|theater|cabaret|banquet(?:ing)?|dinner(?: dance)?|dining|reception|standing|seated|classroom|boardroom|u[- ]?shape(?:d)?|hollow square|cocktail|conference|capacity|size|area|sq\.? ?m|sqm|m2|m²|sq\.? ?ft|sqft|dimensions?|height|ceiling(?: height)?)/gi;
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index]!;
    const terms = [...header.matchAll(termPattern)].map((match) => match[1]!);
    const layouts = terms.map((term) => (IGNORED_COLUMN.test(term) ? null : layoutOf(term)));
    if (layouts.filter(Boolean).length < 2) continue;
    for (let rowIndex = index + 1; rowIndex < Math.min(lines.length, index + 40); rowIndex += 1) {
      const row = lines[rowIndex]!;
      if ([...row.matchAll(termPattern)].filter((match) => layoutOf(match[1]!)).length >= 2) break;
      const match = /^([A-Za-z][A-Za-z0-9'&\- ]{1,58}?)\s+((?:(?:\d{1,3}(?:,\d{3})+|\d{1,6}(?:\.\d+)?)|[-–]|n\/a)(?:\s+(?:(?:\d{1,3}(?:,\d{3})+|\d{1,6}(?:\.\d+)?)|[-–]|n\/a))*)$/i.exec(row);
      if (!match) continue;
      const name = spaceName(match[1]!);
      const cells = match[2]!.split(/\s+/);
      if (!name || cells.length !== terms.length) continue;
      cells.forEach((cell, column) => {
        const layout = layouts[column]; const count = layout ? parseCount(cell) : null;
        if (layout && count) found.push({ space: name, layout, count, statement: `${name} ${terms[column]} ${cell}` });
      });
    }
  }
  return found;
}

function offeredRooms(statement: string, venueName: string) {
  const offer = /^Our (?:meeting |function |conference )?rooms at (.{2,80}?) are available for (?:public use|(?:private )?hire)\.\s+We have (\d{1,2}) rooms[;:]\s+([^.?!]{3,300})(?:\.|$)/i.exec(statement);
  if (!offer || offer[1]!.trim().toLowerCase() !== venueName.trim().toLowerCase()) return [];
  const names = offer[3]!.split(/,\s*(?:and\s+)?|\s+and\s+/i).map(s => s.trim().replace(/^the /,""));
  if (names.length !== Number(offer[2]) || new Set(names.map(n => n.toLowerCase())).size !== names.length ||
      !names.every(n => spaceName(n) && /^(?:[A-Z][\p{L}'-]* ){0,5}(?:Room|Suite|Gallery|Studio|Hall|Theatre|Auditorium|Ballroom)$/u.test(n))) return [];
  return names;
}

function venueFacts(doc: FetchedDocument, out: ResourceExtraction, root: DomElement | null, venueName = "") {
  const body = root ? textContent(root, "\n") : visibleText(doc.body);
  for (const [field, pattern] of practical) {
    const match=body.match(pattern);let statement=clean(field==='outdoorSpace'?match?.[1]:match?.[0]);
    if(match){
      const start=match.index??0,preceding=body.slice(0,start).split(/[.!?\n]/).at(-1)??'';
      const context=(preceding+match[0]).trim();
      if(/\b(?:no|not|without|don['’]t|doesn['’]t|isn['’]t|aren['’]t|can['’]t|cannot|won['’]t)\s+(?:[a-z-]+\s+){0,4}$/i.test(preceding)||/\b(?:not (?:available|permitted|provided|allowed|accessible)|unavailable|closed)\b/i.test(match[0])){
        addFact(out,doc,field,context,.8,true);continue;
      }
    }
    // Keep access details within the same compact facility block. A ramp
    // to one named area does not establish step-free access throughout.
    if (field === "accessibility" && match && statement && /^wheelchair accessible parking spaces?:\s*\d+$/i.test(statement)) {
      const block = body.slice((match.index ?? 0) + match[0].length).split("\n").slice(1, 6);
      const details: string[] = [];
      for (const line of block) {
        if (/^(?:designated accessible parking spaces with posted signs|disabled or accessible parking)$/i.test(line)) continue;
        if (/^parking drop-off point adjacent to (?:the )?entrance$/i.test(line)) {
          details.push(line);
          break;
        }
        if (!/^ramp access to (?:the )?(?:hotel )?(?:bar(?: lounge)?|restaurant|entrance|reception|meeting rooms?|lobby)$/i.test(line)) break;
        details.push(line);
      }
      const preceding = body.slice(0,match.index).split("\n").at(-2);
      const approach = preceding && /^flat terrain between parking and (?:the )?entrance$/i.test(preceding) ? [preceding] : [];
      statement = [statement, ...approach, ...new Set(details)].join(". ");
    }
    // Prefer an explicit beneficiary over an unqualified parking mention.
    // Do not convert a resident concession into free parking for all visitors.
    if (field === "parking" && match) {
      // An accessible bay count does not establish general parking terms.
      const prefix = body.slice(0,match.index).split("\n").at(-1) ?? "";
      const bayCount = /\b(?:accessible|disabled|wheelchair)\s+$/i.test(prefix) && /^parking spaces?:?\s*\d+/i.test(match[0]);
      const concession = body.match(/^(?:complimentary|free) parking for (?:registered |hotel )?(?:residents|guests)(?: only)?[.]?$/im);
      if (!concession && bayCount) continue;
      if (concession) {
        statement = concession[0];
        // Eligibility and price are separate claims. Preserve restrictions
        // and visitor terms for reconciliation without generalising the fee.
        const terms = body.match(/^(?:parking for (?:registered |hotel )?(?:guests|residents) only|parking available for all (?:hotel )?customers(?:, (?:guests|visitors)){0,2})[.]?$/gim);
        for (const term of new Set(terms)) addFact(out,doc,field,term,.8,true);
      }
    }
    if(field==='outdoorSpace'&&match){
      const context=body.slice(Math.max(0,(match.index??0)-30),(match.index??0)+match[0].length+90);
      if(/\b(?:no|without)\s+(?:\w+\s+){0,2}(?:garden|terrace|courtyard|outdoor space)\b|\b(?:garden|terrace|courtyard|outdoor space)\b.{0,35}\b(?:not|unavailable|closed|may|might|subject to)\b/i.test(context)){
        addFact(out,doc,field,clean(context)??context,.8,true);continue;
      }
    }
    if(statement&&field!=='outdoorSpace'&&field!=='accessibility'){const trimmed=trimFactText(field,statement);if(trimmed===null)continue;statement=trimmed;}
    if(statement&&!/^no\s/i.test(statement))addFact(out,doc,field,statement);
  }
  let html = doc.body;
  if (root) {
    const before = out.venueFacts.length;
    capacityTables(doc, root, out);
    const tableYield = out.venueFacts.length > before;
    const listStart = out.venueFacts.length;
    definitionLists(doc, root, out);
    if (tableYield) html = html.replace(/<table\b[\s\S]*?<\/table>/gi, " ");
    if (out.venueFacts.length > listStart) html = html.replace(/<dl\b[\s\S]*?<\/dl>/gi, " ");
  }
  const lines = root ? textContent(root, "\n").split("\n") : doc.body.split("\n");
  for (const item of capacityMatrixLines(lines)) { addFact(out, doc, "spaces", item.space, 0.85); addFact(out, doc, "capacity", item, 0.85); }
  if (root) {
    const path = new URL(doc.url).pathname;
    const listingSpacePage = /\/(?:community-)?(?:meet[- ]?up|meeting)[- ]space(?:\/|$)/i.test(path);
    if (listingSpacePage) {
      for (const element of elements(root, (item) => item.attrs.role === "heading"
        || /(?:^|\s)[\w-]*(?:heading)[\w-]*(?:\s|$)/i.test(item.attrs.class ?? ""))) {
        const name = clean(textContent(element));
        if (!name || !/\b(?:meet[- ]?up|meeting)[ -]+space\b/i.test(name) || name.length > 60) continue;
        addFact(out, doc, "spaces", name, 0.9);
      }
    }
  }
  const headings = [...html.matchAll(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];
  const sections = headings.length ? headings.map((match, index) => ({ name: clean(visibleText(match[2]!)), body: visibleText(html.slice((match.index ?? 0) + match[0].length, headings[index + 1]?.index ?? html.length)) })) : [{ name: null, body: visibleText(html) }];
  // A single-room page ("/spaces/zodiac-gallery/" titled "Zodiac Gallery") names the room its generic
  // sections ("Space Details") describe. Only an H1 that is a valid room name and matches the URL's last
  // slug qualifies, so listing and landing pages never lend their title to unrelated figures.
  const h1 = headings.find((match) => match[1] === "1");
  const h1Name = h1 ? headingSpace(clean(visibleText(h1[2]!)), doc.url) : null;
  const lastSlug = new URL(doc.url).pathname.split("/").filter(Boolean).at(-1)?.toLowerCase() ?? "";
  const slugOf = (value: string) => value.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const pageSpace = h1Name && lastSlug && (slugOf(h1Name) === lastSlug || slugOf(h1Name.replace(/^the\s+/i, "")) === lastSlug.replace(/^the-/, "")) ? h1Name : null;
  const advicePage = isAdvicePageUrl(doc.url);
  for (const section of sections) {
    // Guides, advice, FAQ and package sections state numbers that are not this venue's or a room's capacity (name-safety.ts).
    if (advicePage || isFurnitureHeading(section.name)) continue;
    const candidateName = headingSpace(section.name, doc.url);
    const strongName = /\b(?:hall|room|suite|studio|theatre|auditorium|vault|ballroom)\b/i.test(section.name ?? "");
    const nearbyCapacity = /\b(?:capacity|standing|seated|up to)\b/i.test(section.body.slice(0, 160));
    const space = candidateName && (strongName || nearbyCapacity || candidateName === pageSpace)
      ? candidateName
      : (!candidateName && nearbyCapacity ? pageSpace : null);
    if (space && slugOf(space) !== slugOf(venueName)) addFact(out, doc, "spaces", space, 0.85);
    // A stated event guest range is a capacity observation. Preserve the
    // wording and leave both layout and room unset for venue-wide copy.
    for (const sentence of section.body.split(/[.!?]/)) {
      const range = /\bcatering from (\d{1,5}) to (\d{1,5}) (?:guests|delegates)\b/i.exec(sentence);
      if (!range || Number(range[1]) < 1 || Number(range[2]) <= Number(range[1]) ||
          !/\bour (?:meetings?|events?|function|conference) (?:rooms?|spaces?|facilities|venue)\b/i.test(sentence) ||
          /\b(?:not|never|no|cannot|can['\u2019]t|unable|unavailable|except|off[- ]site|outside|external|sister|other|bedrooms?|overnight|nearby)\b/i.test(sentence)) continue;
      addFact(out, doc, "capacity", { space: null, layout: "unspecified", count: Number(range[2]), statement: sentence.trim() }, 0.9);
    }
    const patterns = [
      /\b(banquet|reception|theatre|theater|standing|seated|seating|classroom|cabaret|dinner|conference|boardroom)\s*(?:style\s*)?(?:capacity\s*)?(?:is\s+|of\s+)?[:\-]?\s*(?:up\s+to\s+)?(\d{1,3}(?:,\d{3})+|\d{1,5})\b/gi,
      /\bcapacity\s*(?:of|is|:|-)?\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\s*(banquet|reception|theatre|theater|standing|seated|classroom|cabaret|dinner|conference|boardroom)?\b/gi,
      /\bup to\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\s*(standing|seated|guests?|people)\b/gi,
      /\b(\d{1,3}(?:,\d{3})+|\d{1,5})\s*(standing|seated)\b/gi,
      // "larger reception sets up to 450": the layout comes first, so the count is the second group, as in pattern 0.
      /\b(banquet|reception|theatre|theater|standing|seated|classroom|cabaret|dinner|conference|boardroom)\s+(?:sets?|set[- ]?ups?|layouts?)\s+(?:of\s+|up\s+)?(?:up\s+)?to\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\b/gi,
      // "host 80 people comfortably", "cater for 100 – 120 guests": a hosting verb states event capacity; a range keeps its upper bound.
      /\b(?:host|hosts|cater\s+for|caters\s+for|seat|seats|hold|holds)\s+(?:up\s+to\s+|between\s+)?(\d{1,3}(?:,\d{3})+|\d{1,5})(?:\s*(?:[-–—]|to|and)\s*(\d{1,3}(?:,\d{3})+|\d{1,5}))?\s+(?:guests?|people|delegates|persons|pax)\b/gi,
    ];
    const consumed: Array<[number, number]> = [];
    if (space) for (const match of section.body.matchAll(/\bcapacity\s+for\s+(?:a\s+)?(?:fully\s+)?(seated|standing)\s+events?(?:\s+in\s+(?:the\s+)?([^.!?;]{1,55}?))?\s+(?:is\s+)?(?:approximately\s+|about\s+|up\s+to\s+)?(\d{1,3}(?:,\d{3})+|\d{1,5})\s+(?:or|and)\s+for\s+(?:a\s+)?(seated|standing)\s+(?:non[- ]seated\s+)?events?\s+(?:is\s+)?(?:approximately\s+|about\s+|up\s+to\s+)?(\d{1,3}(?:,\d{3})+|\d{1,5})\b/gi)) {
      const [, firstLayout, namedSpace, firstCount, secondLayout, secondCount] = match;
      if (namedSpace && clean(namedSpace)?.toLowerCase() !== space.replace(/^the\s+/i, "").toLowerCase()) continue;
      if (firstLayout!.toLowerCase() === secondLayout!.toLowerCase()) continue;
      for (const [layout, value] of [[firstLayout!, firstCount!], [secondLayout!, secondCount!]]) {
        const count = Number(value.replaceAll(",", ""));
        if (count < 2 || count > 100000) continue;
        addFact(out, doc, "capacity", { space, layout: layout.toLowerCase(), count, statement: match[0].trim() }, 0.9);
      }
      consumed.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
    }
    // "up to 700 guests standing 400 theatre style": the count precedes its layout, so a layout-first
    // reading would pair "standing" with 400. Read count-first and consume the span.
    for (const match of section.body.matchAll(/\bup\s+to\s+(\d{1,3}(?:,\d{3})+|\d{1,5})\s+(?:guests?|people)\s+(standing|seated)\b(?:\s*(?:,|and|&)?\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\s+(theatre|theater|cabaret|banquet|classroom|boardroom|reception|dinner|seated|standing)(?:[- ]style)?\b)?/gi)) {
      const pairs: Array<[string, string]> = [[match[2]!, match[1]!]];
      if (match[3] && match[4]) pairs.push([match[4], match[3]]);
      for (const [layout, value] of pairs) {
        const count = Number(value.replaceAll(",", ""));
        if (count < 2 || count > 100000) continue;
        addFact(out, doc, "capacity", { space, layout: layout.toLowerCase().replace("theater", "theatre"), count, statement: match[0].trim() }, 0.9);
      }
      consumed.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
    }
    for (const match of section.body.matchAll(/\b(?:[Cc]apacit(?:y|ies)|CAPACIT(?:Y|IES))\s*[:\-–]?\s*((?:[A-Z][A-Za-z'&]*\s+){0,3}[A-Z][A-Za-z'&]*)\s*[:\-–]\s*(\d{1,3}(?:,\d{3})+|\d{2,5})\b/g)) {
      const name = spaceName(match[1]!); const count = Number(match[2]!.replaceAll(",", ""));
      if (!name || /^(?:max(?:imum)?|total|approx(?:imately)?|up)$/i.test(name) || count < 2 || count > 100000) continue;
      consumed.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
      addFact(out, doc, "spaces", name, 0.85);
      addFact(out, doc, "capacity", { space: name, layout: "unspecified", count, statement: match[0].trim() }, 0.85);
    }
    for (const [index, pattern] of patterns.entries()) {
      const hosting = index === 5;
      // Welcome copy is often set as a heading (cellar1848.co.za: "…can cater for 100 – 120 Guests…" inside an h2),
      // and heading text is otherwise only a section name.
      const text = hosting ? `${section.name ?? ""}. ${section.body}` : section.body;
      for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0; const end = start + match[0].length;
      if (!hosting && consumed.some(([from, to]) => start < to && end > from)) continue;
      if (/^\s*x\b/i.test(text.slice(end, end + 4))) continue;
      // "Exhibition: Up to 15 people" counts stands, not an event layout; only layout labels carry a figure.
      if (index === 2) {
        const label = /([A-Za-z][A-Za-z /-]{1,24}?)\s*:\s*$/.exec(text.slice(Math.max(0, start - 30), start))?.[1];
        if (label && !layoutOf(label)) continue;
      }
      const layoutFirst = index === 0 || index === 4;
      // Beds are not event capacity ("hold 22 guests in self-catering cottages").
      if (hosting && /\b(?:cottages?|bedrooms?|overnight|sleeps?|beds?|tents?|glamping|accommodation|rooms? (?:are|is)? ?available)\b/i.test(text.slice(Math.max(0, start - 60), end + 80))) continue;
      const count = Number((layoutFirst ? match[2] : hosting ? match[2] ?? match[1] : match[1])?.replaceAll(",", ""));
      if (!Number.isSafeInteger(count) || count < (index === 3 ? 10 : 2) || count > 100000) continue;
      if (!hosting) consumed.push([start, end]);
      const rawLayout = hosting ? null : layoutFirst ? match[1] : match[2];
      const layout = rawLayout ? /^(?:guests?|people)$/i.test(rawLayout) ? "unspecified" : rawLayout.toLowerCase().replace("theater", "theatre").replace(/^seating$/, "seated") : "unspecified";
      addFact(out, doc, "capacity", { space, layout, count, statement: match[0].trim() }, 0.9);
      }
    }
    if (/\b(?:room|space|venue)\s+capacit(?:y|ies)\b/i.test(section.body)) {
      const listed = [...section.body.matchAll(/\b([A-Z][\w'&-]*(?:\s+[A-Z][\w'&-]*){0,3})\s*[–—-]\s*(\d{2,5})\b/g)];
      if (listed.length >= 2) for (const match of listed) {
        const name = match[1]!.replace(/^(?:(?:Room|Space|Venue)\s+)?Capacit(?:y|ies)\s+/i, "").trim();
        const namedSpace = /^(?:venue|room|space)\s+capacity$/i.test(name) ? null : name;
        if (namedSpace) addFact(out, doc, "spaces", namedSpace, 0.85);
        addFact(out, doc, "capacity", { space: namedSpace, layout: "unspecified", count: Number(match[2]), statement: match[0].trim() }, 0.85);
      }
    }
  }
}
type ImageRights = Pick<ImageCandidate, "rightsState" | "rightsEvidence">;
const UNKNOWN_IMAGE_RIGHTS: ImageRights = { rightsState: "UNKNOWN_RIGHTS", rightsEvidence: null };
const PAGE_PHOTOS = /^(?:(?:all|our|these|the)\s+)?(?:images|photos|photographs)\s+on this page(?:\s*:\s*|\s+)/i;
const WEBSITE_PHOTOS = /^(?:all\s+)?(?:(?:website|site)\s+(?:images|photos|photographs)|(?:images|photos|photographs)\s+on\s+(?:this|our)\s+(?:website|site))(?:\s*:\s*|\s+)/i;
const PHOTO_SUBJECT = /^(?:(?:all|our|these|the)\s+)?(?:(?:website|gallery)\s+)?(?:images|photos|photographs)(?:\s+on\s+(?:this page|(?:this|our)\s+(?:website|site)))?(?:\s*:\s*|\s+)/i;
const PHOTO_USE = /^(?:photo\s+use|(?:the\s+)?(?:reuse|use|reproduction|copying)\s+(?:of\s+)?(?:(?:these|the|any|our|all)\s+)?(?:images|photos|photographs))(?:\s*:\s*|\s+)/i;
const CAPTION_PHOTO = /^(?:this|the)\s+(?:image|photo|photograph)(?:\s*:\s*|\s+)/i;
const PHOTO_PROHIBITION = /^(?:please\s+)?(?:do not\s+(?:reuse|use|copy|reproduce|publish|redistribute)|no\s+(?:reuse|use|copying|reproduction|publication|redistribution)\s+of)\s+(?:(?:these|the|any|our|all)\s+)?(?:images|photos|photographs)(?:\s+without\s+(?:(?:prior|written)\s+)*permission)?[.!]?$/i;
const PERMISSION_PREDICATE = /^(?:requires?\s+(?:(?:prior|written)\s+)*permission|(?:(?:prior|written)\s+)*permission\s+(?:is\s+)?required|authori[sz]ation\s+(?:is\s+)?required)\b/i;
const NEGATED_PHOTO_USE = /^(?:(?:do|may|must) not|cannot)\s+(?:be\s+)?(?:use[ds]?|reuse[ds]?|cop(?:y|ied)|reproduc(?:e|ed)|redistribut(?:e|ed)|publish(?:ed)?)\b/i;
const RESTRICTED_PHOTO_USE = /^(?:all rights reserved|prohibited|forbidden|not permitted|non[- ]commercial(?:\s+use)?\s+only|(?:licensed|released)\s+(?:under\s+)?CC\s*BY[- ](?:NC|ND))\b/i;
const CONDITIONAL_PERMISSION = /\bwithout\s+(?:(?:prior|written)\s+)*permission\b/i;
const TEXT_PHOTO_GRANT = /^(?:(?:licensed|released)\s+(?:under\s+)?(CC\s*BY(?:[- ]SA)?\s*4\.0|CC0(?:\s*1\.0)?)|(in the public domain|commercial reuse (?:is )?permitted|free for commercial use))(?:\s+for commercial (?:use|reuse))?(?:,?\s+with attribution)?[.!]?$/i;

type ImageRightsClause = { statement: string; predicate: string };

function rightsStatements(text: string): string[] {
  return text.split(/\n+|(?<=[.!?])\s+(?=[A-Z])/).filter(Boolean);
}

function photoRightsClauses(statements: string[], subject: RegExp): ImageRightsClause[] {
  return statements.flatMap((statement) => {
    const match = statement.match(subject);
    return match ? [{ statement, predicate: statement.slice(match[0].length) }] : [];
  });
}

function rightsFromStatements(doc: FetchedDocument, clauses: ImageRightsClause[], allowGrant: boolean): ImageRights {
  let strongest = UNKNOWN_IMAGE_RIGHTS;
  for (const clause of clauses) {
    const statement = clean(clause.statement);
    const predicate = clean(clause.predicate)?.replace(/^(?:are|is|were|was)\s+/i, "");
    if (!statement || !predicate) continue;
    let rightsState: RightsState = "UNKNOWN_RIGHTS";
    let basis: string | null = null;
    const negatedUse = NEGATED_PHOTO_USE.test(predicate) || PHOTO_PROHIBITION.test(predicate);
    if (PERMISSION_PREDICATE.test(predicate) || (negatedUse && CONDITIONAL_PERMISSION.test(predicate))) {
      rightsState = "PERMISSION_REQUIRED"; basis = "EXPLICIT_PERMISSION_REQUIRED";
    } else if (negatedUse || RESTRICTED_PHOTO_USE.test(predicate) || /^https:\/\/(?:www\.)?creativecommons\.org\/licenses\/by-(?:nc(?:-sa|-nd)?|nd)\//i.test(predicate)) {
      rightsState = "RIGHTS_RESERVED"; basis = "EXPLICIT_RIGHTS_RESERVED";
    } else if (allowGrant) {
      const grant = predicate.match(TEXT_PHOTO_GRANT);
      const licence = grant?.[1] ?? predicate;
      if (/^(?:https:\/\/(?:www\.)?creativecommons\.org\/licenses\/by-sa\/4\.0\/?|CC\s*BY[- ]SA\s*4\.0)$/i.test(licence)) basis = "CC_BY_SA";
      else if (/^(?:https:\/\/(?:www\.)?creativecommons\.org\/licenses\/by\/4\.0\/?|CC\s*BY\s*4\.0)$/i.test(licence)) basis = "CC_BY";
      else if (/^(?:https:\/\/(?:www\.)?creativecommons\.org\/publicdomain\/zero\/1\.0\/?|CC0(?:\s*1\.0)?)$/i.test(licence)) basis = "CC0";
      else if (/^https:\/\/(?:www\.)?creativecommons\.org\/publicdomain\/mark\/1\.0\/?$/i.test(licence) || grant?.[2]?.toLowerCase() === "in the public domain") basis = "PUBLIC_DOMAIN";
      else if (grant?.[2]) basis = "EXPLICIT_COMMERCIAL_REUSE_PERMISSION";
      if (basis) rightsState = "VERIFIED_REUSABLE";
    }
    if (basis && RIGHTS_RANK[rightsState] > RIGHTS_RANK[strongest.rightsState]) {
      strongest = { rightsState, rightsEvidence: { basis, sourceUrl: doc.url, evidenceRef: ref(doc, "rights", statement), statement: statement.slice(0, 512) } };
    }
  }
  return strongest;
}

function sitewidePhotoRestriction(doc: FetchedDocument): ImageRights {
  const text = visibleText(doc.body);
  if (!/\b(?:(?:website|site)\s+(?:images|photos|photographs)|(?:images|photos|photographs)\s+on\s+(?:this|our)\s+(?:website|site))\b/i.test(text)) return UNKNOWN_IMAGE_RIGHTS;
  const statements = rightsStatements(textContent(parseHtml(doc.body), "\n"));
  return rightsFromStatements(doc, photoRightsClauses(statements, WEBSITE_PHOTOS), false);
}
type ImageSource = { url: string; width: number | null; height: number | null };
function srcsetBest(value: string | undefined, base: string): ImageSource | null {
  if (!value) return null;
  let best: ImageSource | null = null; let bestScore = -1;
  for (const part of value.split(/,\s+(?=[^\s])/)) {
    const [raw, descriptor] = part.trim().split(/\s+/);
    const url = raw && !/^data:/i.test(raw) ? canonicalHttpsUrl(raw, base) : null;
    if (!url) continue;
    const width = /^(\d+)w$/.exec(descriptor ?? "")?.[1]; const density = /^(\d+(?:\.\d+)?)x$/.exec(descriptor ?? "")?.[1];
    const score = width ? Number(width) : density ? Number(density) * 1000 : 1;
    if (score > bestScore) { bestScore = score; best = { url, width: width ? Number(width) : null, height: null }; }
  }
  return best;
}
const PLACEHOLDER = /(?:^data:|blank\.gif|spacer\.gif|placeholder|lazy[-_]?load|transparent\.png|1x1)/i;
const TRACKER = /(?:facebook\.com\/tr|google-analytics|doubleclick|googletagmanager|pixel\.|\/pixel\b|analytics\.)/i;
const IMAGE_TRANSFORM_PARAM = /^(?:auto|w|width|h|height|fit|crop|position|q|quality|format|fm|dpr|resize|ixid|ixlib)$/i;

export function imageVariantKey(value: string): string {
  const url = new URL(value);
  for (const key of [...url.searchParams.keys()]) if (IMAGE_TRANSFORM_PARAM.test(key)) url.searchParams.delete(key);
  url.hash = "";
  let path = url.pathname
    .replace(/-\d{2,5}x\d{2,5}(?=\.(?:jpe?g|png|webp|avif)$)/i, "")
    .replace(/\/media\/([^/]+)\/v1\/[^/]+(?:\/[^/]+)*\/([^/]+)$/i, "/media/$1/$2");
  path = path.replace(/\/+$/, "");
  return `${url.hostname.toLowerCase()}${path}${url.search ? `?${url.searchParams.toString()}` : ""}`;
}

function mergeImageCandidates(left: ImageCandidate, right: ImageCandidate): ImageCandidate {
  const pixels = (item: ImageCandidate) => (item.width ?? 0) * (item.height ?? 0);
  const preferred = pixels(right) > pixels(left) ? right : left;
  const restrictive = RIGHTS_RANK[right.rightsState] > RIGHTS_RANK[left.rightsState] ? right : left;
  return {
    ...preferred,
    alt: preferred.alt ?? (preferred === right ? left.alt : right.alt),
    title: preferred.title ?? (preferred === right ? left.title : right.title),
    caption: preferred.caption ?? (preferred === right ? left.caption : right.caption),
    exactVenue: left.exactVenue === true || right.exactVenue === true ? true
      : left.exactVenue === false || right.exactVenue === false ? false : null,
    rightsState: restrictive.rightsState,
    rightsEvidence: restrictive.rightsEvidence,
  };
}

function imageRole(filename: string | null, alt: string | null, element: DomElement | null, docUrl: string, og: boolean): string {
  const context = `${filename ?? ""} ${alt ?? ""} ${element?.attrs.class ?? ""} ${element?.attrs.id ?? ""}`;
  const logoMarker = /(?:^|[\s_])(?:custom-logo|site-logo|navbar-brand|logo)(?:$|[\s_])/i;
  if (/logo/i.test(context) || (element && closestAncestor(element, (item) => item.tag !== "body" && item.tag !== "html" && logoMarker.test(`${item.attrs.class ?? ""} ${item.attrs.id ?? ""}`)))) return "LOGO";
  if (og) return "HERO";
  if (element && closestAncestor(element, (item) => /\b(?:hero|banner|masthead)\b/i.test(`${item.attrs.class ?? ""} ${item.attrs.id ?? ""}`))) return "HERO";
  if (/\b(?:exterior|outside|facade|façade|building front)\b/i.test(alt ?? "")) return "EXTERIOR";
  if (/\b(?:interior|inside)\b/i.test(alt ?? "")) return "INTERIOR";
  if (/\b(?:room|hall|suite|space|studio|auditorium|ballroom|theatre|terrace|bar|lounge)\b/i.test(alt ?? "")) return "SPACE";
  if (/gallery|photos/i.test(new URL(docUrl).pathname) || (element && closestAncestor(element, (item) => /gallery|carousel|slider|swiper|lightbox/i.test(`${item.attrs.class ?? ""} ${item.attrs.id ?? ""}`)))) return "GALLERY";
  return "OTHER";
}
function images(doc: FetchedDocument, out: ResourceExtraction, root: DomElement | null, venueName = "") {
  const listingPage = thirdPartyVenueListing(doc.url);
  const normalizedName = (value: string) => value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const targetName = normalizedName(venueName);
  const explicitlyNamesTarget = (...values: Array<string | null>) => Boolean(targetName && values.some((value) => value && normalizedName(value).includes(targetName)));
  const statements = rightsStatements(root ? textContent(root, "\n") : visibleText(doc.body));
  const notice = statements.find((statement) => /(?:©|\bcopyright\b|\ball rights reserved\b)/i.test(statement));
  // Keep unscoped wording findable in the retained page without elevating it to an asset fact.
  if (notice) out.evidenceRefs.push(ref(doc, "page-rights-notice", notice.slice(0, 512)));
  const pageRestriction = rightsFromStatements(doc, [
    ...photoRightsClauses(statements, PHOTO_SUBJECT),
    ...photoRightsClauses(statements, PHOTO_USE),
    ...statements.filter((statement) => PHOTO_PROHIBITION.test(statement)).map((statement) => ({ statement, predicate: statement })),
  ], false);
  const pageGrant = rightsFromStatements(doc, photoRightsClauses(statements, PAGE_PHOTOS), true);

  const { nodes, contained } = structuredNodes(doc);
  const declaredImageRights = new Map<string, string[]>();
  for (const node of nodes.filter((item) => typed(item, "ImageObject"))) {
    const link = clean(node.contentUrl) ?? clean(node.url);
    const url = link ? canonicalHttpsUrl(link, doc.url) : null;
    if (!url) continue;
    const key = imageVariantKey(url);
    const values = [clean(node.license), clean(node.copyrightNotice)].filter((value): value is string => value !== null);
    if (values.length) declaredImageRights.set(key, [...(declaredImageRights.get(key) ?? []), ...values]);
  }
  const push = (source: ImageSource, alt: string | null, title: string | null, caption: string | null, element: DomElement | null, options: { og?: boolean; exactVenue?: boolean | null; role?: string } = {}) => {
    if (TRACKER.test(source.url)) return;
    if ((source.width !== null && source.width < 50) || (source.height !== null && source.height < 50)) return;
    const image = new URL(source.url); const filename = decodeURIComponent(image.pathname.split("/").pop() || "") || null;
    const likelyRole = options.role ?? imageRole(filename, alt, element, doc.url, Boolean(options.og));
    const figure = element && closestAncestor(element, (ancestor) => ancestor.tag === "figure");
    const captionStatements = figure && caption && byTag(figure, "img").length === 1 ? rightsStatements(caption) : [];
    const assetStatements = [...(declaredImageRights.get(imageVariantKey(source.url)) ?? []), ...captionStatements];
    const assetRights = rightsFromStatements(doc, assetStatements.map((statement) => ({
      statement, predicate: statement.replace(CAPTION_PHOTO, ""),
    })), true);
    const imageRights = likelyRole === "LOGO" ? assetRights
      : [assetRights, pageRestriction, pageGrant].reduce((strongest, next) =>
        RIGHTS_RANK[next.rightsState] > RIGHTS_RANK[strongest.rightsState] ? next : strongest);
    if (imageRights.rightsEvidence) out.evidenceRefs.push(imageRights.rightsEvidence.evidenceRef);
    const mime = /\.(jpe?g)$/i.test(filename ?? "") ? "image/jpeg" : /\.png$/i.test(filename ?? "") ? "image/png" : /\.webp$/i.test(filename ?? "") ? "image/webp" : /\.avif$/i.test(filename ?? "") ? "image/avif" : /\.svg$/i.test(filename ?? "") ? "image/svg+xml" : /\.gif$/i.test(filename ?? "") ? "image/gif" : null;
    const candidate: ImageCandidate = { sourceImageUrl: source.url, sourcePageUrl: doc.url, filename, alt, title, caption, width: source.width, height: source.height, mime,
      likelyRole, exactVenue: options.exactVenue ?? null, discoveredAt: doc.observedAt, originDomain: image.hostname, ...imageRights, operatorConfirmed: false };
    const duplicate = out.imageCandidates.findIndex((item) => imageVariantKey(item.sourceImageUrl) === imageVariantKey(candidate.sourceImageUrl));
    if (duplicate < 0) out.imageCandidates.push(candidate);
    else out.imageCandidates[duplicate] = mergeImageCandidates(out.imageCandidates[duplicate]!, candidate);
  };
  const dimension = (value: string | undefined) => { const number = Number(value); return Number.isFinite(number) && number > 0 ? Math.round(number) : null; };
  if (root) {
    for (const img of byTag(root, "img")) {
      const attrs = img.attrs;
      const picture = closestAncestor(img, (item) => item.tag === "picture");
      const sourceSets = picture ? byTag(picture, "source").map((source) => srcsetBest(source.attrs.srcset ?? source.attrs["data-srcset"], doc.url)) : [];
      const candidates = [srcsetBest(attrs["data-srcset"] ?? attrs["data-lazy-srcset"], doc.url), srcsetBest(attrs.srcset, doc.url), ...sourceSets].filter((item): item is ImageSource => Boolean(item));
      const lazy = ["data-src", "data-lazy-src", "data-original", "data-lazy", "data-full", "data-large_image"].map((key) => attrs[key]).find((value) => value && !/^data:/i.test(value));
      const direct = lazy ?? (attrs.src && !PLACEHOLDER.test(attrs.src) ? attrs.src : undefined);
      const best = candidates.sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
      const url = best?.url ?? (direct ? canonicalHttpsUrl(direct, doc.url) : null);
      if (!url) continue;
      const figure = closestAncestor(img, (item) => item.tag === "figure");
      const caption = figure ? clean(textContent(byTag(figure, "figcaption")[0] ?? { type: "text", text: "", parent: null })) : null;
      if (listingPage && !explicitlyNamesTarget(clean(attrs.alt), clean(attrs.title), caption)) continue;
      push({ url, width: best?.width ?? dimension(attrs.width), height: best?.width ? null : dimension(attrs.height) }, clean(attrs.alt), clean(attrs.title), caption, img);
    }
  } else {
    for (const tag of selfClosingTags(doc.body, "img")) {
      const url = canonicalHttpsUrl(tag.attrs.src ?? "", doc.url); if (!url) continue;
      if (!listingPage || explicitlyNamesTarget(clean(tag.attrs.alt), clean(tag.attrs.title))) push({ url, width: dimension(tag.attrs.width), height: dimension(tag.attrs.height) }, clean(tag.attrs.alt), clean(tag.attrs.title), null, null);
    }
  }
  const og = firstMeta(doc.body, "og:image") ?? firstMeta(doc.body, "og:image:secure_url") ?? firstMeta(doc.body, "twitter:image");
  const ogUrl = og ? canonicalHttpsUrl(og, doc.url) : null;
  if (ogUrl && (!listingPage || explicitlyNamesTarget(clean(firstMeta(doc.body, "og:image:alt"))))) push({ url: ogUrl, width: dimension(firstMeta(doc.body, "og:image:width") ?? undefined), height: dimension(firstMeta(doc.body, "og:image:height") ?? undefined) }, clean(firstMeta(doc.body, "og:image:alt")), null, null, null, { og: true });

  for (const node of nodes) {
    if (listingPage && (!targetName || normalizedName(clean(node.name) ?? "") !== targetName)) continue;
    const subject = ["Place", "EventVenue", "LocalBusiness", "Organization", "CivicStructure", "PerformingArtsTheater", "MusicVenue"].some((name) => typed(node, name));
    if (!subject || (clean(node.url) && !sameOrigin(clean(node.url)!, doc.url))) continue;
    for (const [key, role] of [["logo", "LOGO"], ["image", null], ["photo", null]] as const) {
      for (const item of list(node[key])) {
        const value = typeof item === "string" ? item : clean(object(item).url) ?? clean(object(item).contentUrl);
        const url = value ? canonicalHttpsUrl(value, doc.url) : null;
        if (!url) continue;
        const venueImage = role === null && typed(node, "Organization") === false;
        push({ url, width: dimension(String(object(item).width ?? "")), height: dimension(String(object(item).height ?? "")) }, clean(object(item).caption) ?? clean(node.name), null, clean(object(item).caption), null,
          { role: role ?? (contained.has(node) ? "SPACE" : undefined), exactVenue: venueImage ? true : null });
      }
    }
  }
}
function classificationEvidence(doc: FetchedDocument, out: ResourceExtraction) {
  const { nodes, related } = structuredNodes(doc);
  const types = [...new Set(nodes.filter(node => !related.has(node)).flatMap((node) => list(node["@type"]).map((type) => (String(type).split(/[\/#]/).pop() ?? "").trim())).filter(Boolean))].slice(0, 24);
  if (types.length) addIdentity(out, doc, "schemaOrgTypes", types);
  const title = clean(visibleText(tags(doc.body, "title")[0]?.inner ?? "")) ?? firstMeta(doc.body, "og:title");
  const description = firstMeta(doc.body, "description") ?? firstMeta(doc.body, "og:description");
  if (title) addIdentity(out, doc, "pageTitle", title);
  if (description) addIdentity(out, doc, "metaDescription", description);
  const text = `${title ?? ""} ${description ?? ""} ${visibleText(doc.body).slice(0, 4000)}`;
  const signals: string[] = [];
  if (types.some((type) => /^(?:eventvenue|place|civicstructure|performingartsvenue)$/i.test(type))) signals.push("SCHEMA_PLACE_OR_VENUE");
  if (types.some((type) => /^(?:organization|localbusiness|corporation|ngo)$/i.test(type))) signals.push("SCHEMA_ORGANISATION");
  if (/\b(?:festival|fest)\b/i.test(text)) signals.push("FESTIVAL_OR_SERIES_LANGUAGE");
  if (/\b(?:promot(?:er|ing|es)|presents)\b/i.test(text)) signals.push("PROMOTER_LANGUAGE");
  if (/\b(?:tickets?|box office|ticketmaster|dice\.fm)\b/i.test(text)) signals.push("TICKETING_OR_MEDIA_LANGUAGE");
  if (/\b(?:capacity|seating|function rooms?|venue hire|banquet|auditorium)\b/i.test(text)) signals.push("FACILITY_LANGUAGE");
  if (signals.includes("SCHEMA_ORGANISATION") && (signals.includes("SCHEMA_PLACE_OR_VENUE") || signals.includes("FACILITY_LANGUAGE"))) signals.push("ORGANISATION_VENUE_CONFLICT");
  if (signals.includes("FESTIVAL_OR_SERIES_LANGUAGE") && (signals.includes("SCHEMA_PLACE_OR_VENUE") || signals.includes("FACILITY_LANGUAGE"))) signals.push("FESTIVAL_PLACE_CONFLICT");
  if (signals.length) addIdentity(out, doc, "classificationSignals", signals);
}

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A PDF page is presented to the text-based extractors as its own pseudo-document so every fact keeps the PDF URL
 * and a page-qualified evidence ref (`source:<pdf sha256>#page=N:...`).
 */
function pdfPageDocuments(doc: FetchedDocument): FetchedDocument[] {
  return (doc.pdfPages ?? []).map((text, index) => ({
    ...doc, url: `${doc.url.split("#")[0]}#page=${index + 1}`, kind: "HTML" as const, pdfPages: undefined, sourceHash: `${doc.sourceHash}#page=${index + 1}`,
    body: text.split("\n").map((line) => `<p>${escapeHtml(line)}</p>`).join("\n"),
  })).filter((page) => page.body.length > 0);
}

/** Body copy is a description candidate only when it describes this page's venue, not interface or sibling marketing. */
function venueDescriptionParagraph(text: string, venueName: string, pageIdentity: string, localHeading: string): boolean {
  if (/^(?:please\s+)?(?:select|choose|enter|click|submit|search|subscribe)\b|\b(?:read more|find out more|book now|sign up|send message)\b/i.test(text)) return false;
  if (/\b(?:sister|partner|another|other)\s+(?:venue|property|location|hotel|bar|pub|restaurant)\b|\bacross (?:our|all) (?:venues|properties|locations)\b/i.test(text)) return false;
  const normalized = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = normalized(venueName).replace(/^the /,''), distinctive = distinctiveNameTokens(venueName);
  const matchesTarget = (value: string) => {
    const words = normalized(value), tokens = new Set(words.split(' '));
    return Boolean(target && (distinctive.length ? distinctive.every(token=>tokens.has(token)) : words.includes(target)));
  };
  const namedSubject = text.match(/^([A-Z][\p{L}'-]*(?:\s+[A-Z][\p{L}'-]*){1,5})(?=\s*(?:,|\b(?:is|has|offers|hosts|provides|features|boasts)\b))/u)?.[1];
  if (target && namedSubject && !/^(?:Our|The Venue|This Venue)\b/.test(namedSubject) && !matchesTarget(namedSubject)) return false;
  // A page title cannot lend the target's identity to a separately named property card.
  const sectionWords=new Set(['about','hire','welcome','discover','explore','information','details','history','story','facilities','amenities','private','corporate','wedding','weddings','contact','gallery','photos','images','accessibility','accommodation','our','the','this','why','choose','and']);
  // Property names need not contain a venue noun (for example The Old Bank).
  // Unknown named sections cannot inherit the page title's identity; only the
  // target's own heading or a generic section label may lend that context.
  // Independently target-named subject prose does not borrow heading identity;
  // a passing mention in a comparison or sibling card is not enough.
  const namedSection = distinctiveNameTokens(localHeading).some(token=>!sectionWords.has(token));
  const normalizedSubjectText=normalized(text).replace(/^the /,'');
  const exactTargetSubject=Boolean(target && normalizedSubjectText.startsWith(target+' ')
    && /^(?:is|has|offers|hosts|provides|features|boasts)\b/.test(normalizedSubjectText.slice(target.length+1)));
  if (target && namedSection && !matchesTarget(localHeading) && !exactTargetSubject) return false;
  if (target) return matchesTarget(text) || matchesTarget(pageIdentity);
  // Unscoped extraction retains clearly descriptive venue copy only; it grants no identity authority.
  return /\b(?:venue|hall|pub|bar|theatre|theater|restaurant|hotel|museum|gallery|chapel|church|stadium|auditorium|room|space|garden|courtyard|terrace|tap\s*room|food|dining|entertainment|heritage|historic|brickwork|riverside|waterfront)\b/i.test(text);
}

function extractDocument(source: FetchedDocument, extractors: SourceExtractor[], venueName: string): ResourceExtraction {
  const out: ResourceExtraction = { identityFacts: [], publicContacts: [], venueFacts: [], imageCandidates: [], evidenceRefs: [], warnings: [] };
  if (source.kind === "PDF") {
    for (const page of pdfPageDocuments(source)) {
      const root = parseHtml(page.body);
      if (extractors.includes("PUBLIC_CONTACT")) contacts(page, out, venueName);
      if (extractors.includes("VENUE_FACTS")) venueFacts(page, out, root);
    }
    return out;
  }
  const doc = source.derivedMarkup ? { ...source, body: `${source.body}\n${source.derivedMarkup}` } : source;
  const root = extractors.some(e=>["IDENTITY","VENUE_FACTS","IMAGE_CANDIDATES"].includes(e)) ? parseHtml(doc.body) : null;
  structured(doc, out, extractors, root, venueName);
  if (extractors.includes("IDENTITY")) {
    const parsedDocUrl = new URL(doc.url);
    const isWixSiteRoot = parsedDocUrl.hostname.toLowerCase().endsWith(".wixsite.com") && /^\/[^/]+\/?$/i.test(parsedDocUrl.pathname);
    const landingPage = isWixSiteRoot || /^\/(?:(?:index|default)\.(?:html?|php|aspx?)|(?:en|af|za|uk|gb|home|welcome)\/?)?$/i.test(parsedDocUrl.pathname);
    const title = clean(visibleText(tags(doc.body, "title")[0]?.inner ?? "")) ?? firstMeta(doc.body, "og:site_name");
    const heading = clean(visibleText(tags(doc.body, "h1")[0]?.inner ?? ""));
    // Address text never comes from comments, forms, scripts, hidden text or visitor comment sections (address-safety.ts).
    const commentFree = doc.body.replace(/<!--[\s\S]*?-->/g, " ");
    const footerText = root ? byTag(root, "footer").filter((el) => !insideExcluded(el)).map((el) => addressSourceText(el)).join("\n") : visibleText(tags(commentFree, "footer").map((tag) => tag.inner).join(" "));
    const pageText = root ? addressSourceText(root) : visibleText(commentFree);
    const addressElements = root ? elements(root, (el) => el.tag === "address" || (el.attrs.class ?? "").split(/\s+/).includes("address")).filter((el) => !insideExcluded(el)) : [];
    const publishedBody = commentFree.replace(/<(form|script|style|textarea|select|noscript|template)\b[\s\S]*?<\/\1>/gi, " ");
    // Visible text, even inside an <address> tag, is never "structured data": it must pass the postcode test (address-safety.ts).
    // One rule for every reader, applied to EACH candidate (a refused candidate never stops the search): it must appear in the
    // cleaned page text (so comment, review, testimonial, blockquote and form containers cannot supply it), and at least one
    // occurrence must not be introduced by a registered-office or head-office label in its own block.
    const published = (candidate: string | null): string | null => {
      if (!candidate) return null;
      const words = candidate.toLowerCase().match(/[a-z0-9]+/g)?.slice(0, 3) ?? [];
      if (!root || words.join("").length < 6) return candidate;
      // Adjacent spans join without a separator in the page text, so the gap between words may be empty.
      const find = new RegExp(words.join("[^a-z0-9]*"), "gi");
      let present = false;
      for (const hit of pageText.matchAll(find)) {
        present = true;
        const prefix = pageText.slice(Math.max(0, (hit.index ?? 0) - 120), hit.index ?? 0).split("\n").at(-1) ?? "";
        if (!ledByLegalLabel(prefix)) return candidate;
      }
      void present;
      return null;
    };
    const labelled = [...pageText.matchAll(/\b(?:(?:physical|street|postal|our|venue)\s+)?address\b\s*[:\-–]?\s+(.{5,240}?)(?=\b(?:contact(?:\s+us)?|phone|tel(?:ephone)?|mobile|cell|email|e-mail|company|opening|hours|copyright|gps)\b|\n|$)/gi)].map((hit) => hit[1] ?? "");
    const readers: Array<() => Array<[string | null, { numberedStreet?: boolean }]>> = [
      () => [[root ? visiblePostalBlock(root) : null, {}]],
      () => addressElements.map((el): [string, { numberedStreet: boolean }] => [addressSourceText(el), { numberedStreet: true }]),
      () => labelled.map((value): [string, {}] => [value, {}]),
      () => completePublishedUkAddresses(pageText, venueName).map((value): [string, {}] => [value, {}]),
      () => completePublishedUkAddresses(footerText).map((value): [string, {}] => [value, {}]),
      () => standalonePostcodeAddresses(publishedBody, venueName).map((value): [string, {}] => [value, {}]),
      () => [[clean(footerText.match(/\b(\d{1,5}[a-z]?\s+[a-z][a-z .'-]{2,70},\s*[a-z][a-z .'-]{2,60},\s*\d{4})\b/i)?.[1]), {}]],
    ];
    let address: string | null = null;
    for (const read of readers) {
      for (const [candidate, options] of read()) { address = published(vetAddress(candidate, { venueName, ...options })); if (address) break; }
      if (address) break;
    }
    // The follow-up venue contract requests IDENTITY without necessarily
    // requesting classification. Keep title provenance on that path too.
    if (venueName && extractors.includes("VENUE_FACTS") && !extractors.includes("SOURCE_CLASSIFICATION")) {
      const pageTitle = clean(visibleText(tags(doc.body, "title")[0]?.inner ?? "")) ?? firstMeta(doc.body, "og:title");
      if (pageTitle) addIdentity(out,doc,"pageTitle",pageTitle);
    }
    if (landingPage && !out.identityFacts.some((item) => item.fieldName === "siteName")) {
      // A tagline, welcome line or banner is not a name (name-safety.ts). The raw title stays as pageTitle evidence.
      // The part of the title that is the site's domain is the best reading of it, still only one statement.
      const domain = nameKey(registeredLabel(parsedDocUrl.hostname));
      const titleName = nameParts(title ?? "").find((part) => domain.length > 2 && nameKey(part) === domain) ?? partWithDomain(title, domain) ?? withoutEdition(cleanVenueNameCandidate(title, venueName));
      if (title && titleName && !isNavigationName(titleName)) {
        addIdentity(out, doc, "siteName", titleName);
        out.identityFacts.at(-1)!.confidence = NAME_UNCONFIRMED;
      }
      if (title && titleName !== title && !out.identityFacts.some((item) => item.fieldName === "pageTitle")) addIdentity(out, doc, "pageTitle", title);
    }
    // Keep the heading even when structured data already supplied the same site name.
    const exactSubject = Boolean(venueName && heading && heading.toLowerCase() === venueName.toLowerCase().trim());
    const headingName = exactSubject ? heading : cleanVenueNameCandidate(heading, venueName);
    if (landingPage) {
      const structuredNames = out.identityFacts.filter((item) => item.sourceUrl === doc.url && (item.fieldName === "siteName" || item.fieldName === "placeName") && item.confidence === undefined).map((item) => String(item.value));
      const confirmed = confirmedSiteName(parsedDocUrl.hostname, clean(firstMeta(doc.body, "og:site_name")), structuredNames, title, heading);
      if (confirmed) {
        const at = out.identityFacts.findIndex((item) => item.fieldName === "siteName" && item.value === confirmed);
        if (at < 0) addIdentity(out, doc, "siteName", confirmed);
        // Marked, and first, so it is the site name every reader takes.
        const [fact] = out.identityFacts.splice(at < 0 ? out.identityFacts.length - 1 : at, 1);
        out.identityFacts.unshift({ ...fact!, confidence: NAME_CONFIRMED });
        // Duplicates are removed later and the last one stands, so every copy carries the mark.
        for (const item of out.identityFacts) if (item.fieldName === "siteName" && item.value === confirmed && item.sourceUrl === doc.url) item.confidence = NAME_CONFIRMED;
      }
    }
    // What the site says it is called goes before a heading: a slogan is not recorded as a second name.
    const ogStated = landingPage ? clean(firstMeta(doc.body, "og:site_name")) : null;
    const ownName = landingPage ? out.identityFacts.find((item) => item.fieldName === "siteName" && item.sourceUrl === doc.url && item.confidence === NAME_CONFIRMED)?.value
      ?? (ogStated && !isNavigationName(ogStated) && !isWebAddress(ogStated) && !isOtherCompanyName(ogStated) && nameParts(ogStated).length === 1 ? ogStated : undefined) : undefined;
    if (ownName && !out.identityFacts.some((item) => item.fieldName === "siteName" && item.value === ownName)) addIdentity(out, doc, "siteName", ownName);
    const shares = (a: string, b: string) => Boolean(nameKey(b)) && (nameKey(a).includes(nameKey(b)) || nameKey(b).includes(nameKey(a)));
    if ((landingPage || exactSubject) && heading && headingName && !/^(?:home|welcome|contact us)$/i.test(heading)) {
      const slogan = !exactSubject && ownName !== undefined && !shares(heading, String(ownName)) && !(venueName && shares(heading, venueName));
      addIdentity(out, doc, slogan ? "pageHeading" : "explicitVenueName", headingName);
    }
    const existingAddresses = out.identityFacts.filter((item) => item.fieldName === "address").map((item) => String(item.value).replace(/\s+/g, " ").trim().toLowerCase());
    if (address && !existingAddresses.includes(address.replace(/\s+/g, " ").trim().toLowerCase())) addIdentity(out, doc, "address", address);
    // Retain source paragraphs verbatim, before meta, with the same page/hash
    // lineage. Navigation, forms and unrelated news are not venue descriptions.
    if(root&&!/\/(?:news|blogs?|press|events?|gigs?|shows?|tickets?|privacy|terms)(?:\/|$)/i.test(new URL(doc.url).pathname)){
      const descriptions=elements(root,e=>e.tag==='p'||e.attrs.itemprop==='description'
        || (e.tag === 'h2' && textContent(e).trim().length >= 40
          && /\b(?:venue|nightclub|club|theatre|theater|restaurant|hotel|hall|event space|private hire)\b/i.test(textContent(e)))).filter(e=>
          !closestAncestor(e,a=>['nav','footer','header','form','aside','script','style','template'].includes(a.tag)
            || !["html","body","#root"].includes(a.tag) && /cookie|newsletter|subscribe|navigation|social-links/i.test(`${a.attrs.id??''} ${a.attrs.class??''}`)))
        .map(e=>({text:clean(textContent(e)),heading:precedingHeading(root,e)})).filter(row=>Boolean(row.text&&/[a-z]/i.test(row.text)
          && !/@|\b(?:subscribe|cookie consent|privacy policy|all rights reserved|send message)\b/i.test(row.text)
          && venueDescriptionParagraph(row.text,venueName,`${title??''} ${heading??''} ${out.identityFacts.filter(f=>['siteName','placeName','explicitVenueName'].includes(f.fieldName)).map(f=>String(f.value)).join(' ')}`,row.heading?textContent(row.heading):''))).map(row=>row.text!);
      for(const text of [...new Set(descriptions)].slice(0,20)){
        if(text.length>10000){out.warnings.push('Source description paragraph exceeded the bounded text payload; retained page evidence requires review.');continue;}
        addIdentity(out,doc,'siteDescription',text);
        // Keep the site's own availability statement with its page and evidence
        // locator. Room counts are never people capacities or booking approval.
        if (extractors.includes("VENUE_FACTS") && text.length <= 600 &&
            !/\b(?:not|no longer|unavailable|closed|cannot|members only|except)\b/i.test(text) &&
            /\b(?:our (?:meeting |function |conference )?rooms?(?: at [^.!?]{2,80})? (?:are|is) available for (?:public use|(?:private )?hire)|our \d+ (?:flexible )?(?:meeting|function|conference) rooms? (?:cater|accommodate|offer))\b/i.test(text)) {
          addFact(out, doc, "hireSuitability", text);
          // A generic navigation label can be a genuine room name in a
          // list. Retain it for review, without creating a product space.
          for (const name of offeredRooms(text, venueName)) {
            const bare = name.replace(/^the /i, "");
            // A generic label requires both an attributed, counted list
            // and a property-specific room heading on this same page.
            const title = heading?.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() ?? "";
            const subject = venueName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
            const section = subject && title.startsWith(subject + " ") ? title.slice(subject.length + 1) : "";
            const corroborated = section.split(" ").includes(bare.toLowerCase()) &&
              /\b(?:meeting|conference|function) rooms?\b/.test(section) &&
              !/\b(?:photo|image|pictures?|news|closed|former)\b/.test(section);
            const ambiguous = !headingSpace(bare, doc.url) && !corroborated;
            addFact(out, doc, "spaces", name, 0.85, ambiguous);
          }
        }
      }
    }
    addIdentity(out, doc, "siteDescription", firstMeta(doc.body, "description") ?? firstMeta(doc.body, "og:description"));
    const canonical = selfClosingTags(doc.body, "link").map((tag) => tag.attrs).find((attrs) => /\bcanonical\b/i.test(attrs.rel ?? ""))?.href;
    const canonicalUrl = canonical ? sameOrigin(canonical, doc.url) : null;
    if (landingPage && canonicalUrl) addIdentity(out, doc, "canonicalUrl", canonicalUrl);
  }
  if (extractors.includes("PUBLIC_CONTACT")) { const first = out.publicContacts.length; contacts(doc, out, venueName); flagSiblingPropertyMailboxes(doc, out, first, venueName); flagOtherPropertyMailboxes(out, first, venueName); }
  if (extractors.includes("VENUE_FACTS")) { const safeBody = withoutVisitorText(doc.body); venueFacts(safeBody === doc.body ? doc : { ...doc, body: safeBody }, out, root && safeBody !== doc.body ? parseHtml(safeBody) : root, venueName); }
  if (extractors.includes("SOURCE_CLASSIFICATION")) classificationEvidence(doc, out);
  if (extractors.includes("IMAGE_CANDIDATES")) images(doc, out, root, venueName);
  return out;
}
export function extractResourcesFromDocuments(documents: FetchedDocument[], extractors: SourceExtractor[], venueName = ""): ResourceExtraction {
  const merged: ResourceExtraction = { identityFacts: [], publicContacts: [], venueFacts: [], imageCandidates: [], evidenceRefs: [], warnings: [] };
  const seenSources = new Set<string>();
  for (const doc of documents) {
    const key = `${doc.url}:${doc.sourceHash}`;
    if (seenSources.has(key)) continue;
    seenSources.add(key);
    const item = extractDocument(doc, extractors, venueName);
    merged.identityFacts.push(...item.identityFacts); merged.publicContacts.push(...item.publicContacts);
    merged.venueFacts.push(...item.venueFacts); merged.imageCandidates.push(...item.imageCandidates); merged.evidenceRefs.push(...item.evidenceRefs); merged.warnings.push(...item.warnings);
  }
  const unique = <T>(items: T[], key: (item: T) => string) => [...new Map(items.map((item) => [key(item), item])).values()];
  const identityFacts = unique(merged.identityFacts, (item) => `${item.fieldName}:${JSON.stringify(item.value)}:${item.sourceUrl}`);
  const firstByKey = new Map<string, PublicContact>();
  for (const item of merged.publicContacts) {
    const key = `${item.type}:${item.normalized}`;
    const existing = firstByKey.get(key);
    if (!existing || (existing.reviewRequired && !item.reviewRequired) || (existing.reviewRequired === item.reviewRequired && (item.confidence ?? 0) > (existing.confidence ?? 0))) firstByKey.set(key, item);
  }
  const publicContacts = [...firstByKey.values()].map((item, order) => ({ item, order }))
    .sort((a, b) => PURPOSE_RANK[a.item.purpose] - PURPOSE_RANK[b.item.purpose] || a.order - b.order).map(({ item }) => item);
  const venueFacts = unique(merged.venueFacts, (item) => `${item.fieldName}:${JSON.stringify(item.value)}:${item.sourceUrl}`);
  const imagesByUrl = new Map<string, ImageCandidate>();
  for (const item of merged.imageCandidates) {
    const key = imageVariantKey(item.sourceImageUrl);
    const previous = imagesByUrl.get(key);
    imagesByUrl.set(key, previous ? mergeImageCandidates(previous, item) : item);
  }
  const imageCandidates = [...imagesByUrl.values()];
  for (const doc of documents) {
    if (doc.kind === "PDF") continue;
    const restriction = sitewidePhotoRestriction(doc);
    if (!restriction.rightsEvidence) continue;
    for (const candidate of imageCandidates) {
      if (candidate.likelyRole === "LOGO" || !sameOrigin(candidate.sourcePageUrl, doc.url)) continue;
      if (RIGHTS_RANK[restriction.rightsState] <= RIGHTS_RANK[candidate.rightsState]) continue;
      candidate.rightsState = restriction.rightsState;
      candidate.rightsEvidence = restriction.rightsEvidence;
      merged.evidenceRefs.push(restriction.rightsEvidence.evidenceRef);
    }
  }
  // Different genuine contacts are independent contact routes, not conflicting
  // assertions about a single venue field. Keep telephone conflict policy intact.
  for (const type of ["PHONE"]) {
    const items = publicContacts.filter((item) => item.type === type);
    const valuesByPage = new Map<string, Set<string>>();
    for (const item of merged.publicContacts.filter((contact) => contact.type === type && (type !== "EMAIL" || !contact.reviewRequired))) {
      const values = valuesByPage.get(item.sourceUrl) ?? new Set<string>(); values.add(item.normalized); valuesByPage.set(item.sourceUrl, values);
    }
    const soleValues = [...valuesByPage.values()].filter((values) => values.size === 1).map((values) => [...values][0]);
    if (new Set(soleValues).size > 1) { items.forEach((item) => { item.reviewRequired = true; }); merged.warnings.push(`Conflicting first-party ${type.toLowerCase()} contacts require review.`); }
  }
  const groups = new Map<string, VenueFact[]>();
  for (const item of venueFacts.filter((fact) => fact.fieldName === "capacity")) {
    const value = item.value as { space: string | null; layout: string };
    const key = `${value.space ?? ""}:${value.layout}`.toLowerCase(); groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const [key, items] of groups) {
    const counts = new Set(items.map((item) => (item.value as { count: number }).count));
    const named = Boolean((items[0]!.value as { space: string | null }).space);
    if (counts.size > 1 && (new Set(items.map((item) => item.sourceUrl)).size > 1 || named)) {
      items.forEach((item) => { item.reviewRequired = true; }); merged.warnings.push(`Conflicting first-party capacity evidence for ${key} requires review.`);
    }
  }
  for (const field of ["address", "siteName", "explicitVenueName"]) {
    const values = identityFacts.filter((item) => item.fieldName === field).map((item) => {
      const value = String(item.value).toLowerCase();
      return field === "address" ? value.replace(/,\s*/g," ").replace(/\s+/g," ").trim() : value;
    });
    if (new Set(values).size > 1) merged.warnings.push(`Conflicting first-party ${field} evidence requires review.`);
  }
  return { identityFacts, publicContacts, venueFacts, imageCandidates, evidenceRefs: [...new Set(merged.evidenceRefs)], warnings: merged.warnings };
}
