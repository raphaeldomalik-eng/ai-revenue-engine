// Deterministic industry extraction (Slice 5). Reads pages the existing crawler already fetched from
// a verified official site, plus the stored source-discovery result, and returns evidenced statements:
//   * an artist site naming its management, booking agent, label, publisher or PR;
//   * an agency, management or label site listing its roster and staff;
//   * a venue site naming its operator, promoters, talent buyer and production/sound/lighting suppliers;
//   * a festival site naming its organiser;
//   * event listings: performers and organisers at a venue.
// No AI, no provider call, no new request. Contact values are never captured: a bookings mailbox
// contributes its business domain only, and only as weak evidence.
import type { validateSourceDiscoveryResult } from "../nexus/contracts.ts";
import type { FetchedDocument } from "../nexus/source-discovery/types.ts";
import { isStreetAddress } from "../discovery/contracts.ts";
import { isNavigationName } from "../nexus/source-discovery/extractors/name-safety.ts";
import { statedNewDate } from "../nexus/source-discovery/extractors/events.ts";
import { inferPerformersFromEventTitle, namedPerformers } from "../discovery/first-party.ts";
import { domainKeyFor } from "../pipeline/identity.ts";
import {
  looksLikeOrganisation, MAX_MENTIONS_PER_RESULT, MAX_ROSTER_ENTRIES, sha,
  type Assertion, type ExtractionResult, type IndustryKind, type IndustryMention, type IndustryRole, type PartyRef, type Relation, type Strength,
} from "./contracts.ts";
import { listeningIdentifiersFrom } from "./listening.ts";
import { LISTED_NAMES_VERSION, MAX_LISTED_NAMES, readListedNamesFromPages, NOT_ACT_PATH, NOT_ACT_SECTION } from "./lists.ts";

type DiscoveryResult = ReturnType<typeof validateSourceDiscoveryResult>;
export type SourceSubject = { subjectKey: string; entityType: string; label: string | null; sourceUrl: string; locality: string | null; declaredType?: string | null };
// Declared organisation types whose own listings may show that they promote. Anyone else listing shows
// (a label, a radio station, a festival) is not thereby a promoter.
const MAY_PROMOTE = new Set(["PROMOTER", "ORGANISATION"]);

const ENTITIES: Record<string, string> = { amp: "&", nbsp: " ", quot: '"', apos: "'", "#39": "'", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘" };

export function htmlToLines(html: string): string[] {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|li|h[1-6]|div|dt|dd|tr|section|article|header|footer|address)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#?\w+);/g, (match, name: string) => ENTITIES[name.toLowerCase()] ?? match)
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= 2 && line.length <= 400);
}

const SITE = /(?<![@\w.-])(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+(?:example|com|org|net|io|music|live|fm|co\.uk|org\.uk|uk|co\.za|za|ie))\b\/?/i;

// The organisation's own site when the statement names one ("Lantern Live Agency — lanternlive.example").
function siteIn(value: string): string | null {
  const match = SITE.exec(value);
  return match ? `https://${match[1]!.toLowerCase()}/` : null;
}

// Remove anything that is contact data rather than a name.
function cleanName(value: string): string {
  return value
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(new RegExp(SITE.source, "gi"), " ")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, " ")
    .replace(/\b(e-?mail|email|tel|phone|call|contact)\b\s*:?/gi, " ")
    .replace(/[|•·]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,;:–—-]+|[\s,;:–—.-]+$/g, "")
    .trim();
}

const PERSON_NAME = /^[A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){1,3}$/;
const NAV_WORDS = new Set(["home", "about", "about us", "contact", "news", "roster", "artists", "our artists", "clients", "privacy", "privacy policy", "terms", "team", "events", "tickets", "shop", "menu", "more", "read more", "listen", "watch", "instagram", "facebook", "twitter", "x", "tiktok", "youtube", "spotify", "back", "next", "previous", "login", "sign in", "cookies"]);

// Stored event listings put schema.org type names, ticket wording and whole event titles where a
// performer or organiser name belongs, and venues often list themselves as the organiser. Those are
// not parties: dropping them keeps the catalogue to names a listing actually gives.
const SCHEMA_TYPE = /^(organi[sz]ation|person|performer|performing ?group|music ?group|event|music ?event|place|thing|local ?business|various( artists)?|tba|tbc|support|special guests?|guests?)$/i;
const NOT_A_NAME = /\b(free|tickets?|open mic|meet ?up|in concert|club night|sessions|an evening with|orchestra concert|film)\b|\+|\b(19|20)\d\d\b/i;
const comparable = (value: string) => value.toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");

function listedName(raw: string, sourceLabel: string): string | null {
  const name = cleanName(raw);
  if (name.length < 2 || name.length > 60 || name.split(" ").length > 6 || !/[a-z]/i.test(name)) return null;
  if (SCHEMA_TYPE.test(name) || NOT_A_NAME.test(name)) return null;
  return comparable(name) === comparable(sourceLabel) ? null : name;
}

// A source is often labelled with its home page title ("Home - Cocomo", "Welcome to", "Christmas").
const PAGE_WORDS = /^(?:(?:home ?)+(?:page)?|welcome(?: back| visitor)?|about(?: us)?|contact(?: us)?|menus?|events?(?: details| management| specialists)?|what['’]?s on|food(?: (?:&|and) drinks?)?|venue hire|hire our venue|private hire|wedding venue|christmas|gigs|live music|tickets|news|gallery|bookings?)$/i;
const trimTitle = (value: string) => value.replace(/^[\s|,:;.…–—-]+|[\s|,:;.…–—-]+$/g, "");

/**
 * The name to record for a crawled source. Page-title wording is removed; where nothing else is left the
 * website's host stands in, which identifies the source without inventing a name for it.
 */
export function sourceName(label: string | null, sourceUrl: string): string | null {
  const title = label?.trim();
  if (!title) return null;
  if (isNavigationName(title)) return hostOf(sourceUrl) ?? null;
  const parts = title.split(/\s*[|–—]\s*|\s+-(?:\s+|$)/).map(trimTitle).filter(Boolean);
  // A name starts with a capital or a digit; lower case after "Welcome" is a greeting, not a name.
  const named = parts.map((part) => trimTitle(part.replace(/^welcome to\b/i, ""))).filter((part) => /^[\p{Lu}\p{N}]/u.test(part) && !PAGE_WORDS.test(part));
  if (named.length === parts.length && named.every((part, i) => part === parts[i])) return title;
  return named[0] ?? hostOf(sourceUrl) ?? title;
}

type Party = Exclude<PartyRef, { ref: "SOURCE" }>;

// Promoter listings can be long (a national promoter's tour calendar); they are bounded separately
// from page statements so one listing page cannot crowd out the rest.
export const MAX_PROMOTER_LISTINGS = 150;
export const MAX_LISTING_MENTIONS = 300;
const WITHDRAWN_EVENT = /cancel|postpon/i;

// Also a moved listing still on a date its own words replaced, as an earlier reading may have stored it.
function notHappeningAsListed(event: { eventStatus?: string | null; description?: string | null; startAt?: string | null }): boolean {
  if (WITHDRAWN_EVENT.test(event.eventStatus ?? "")) return true;
  const moved = /reschedul/i.test(event.eventStatus ?? "") ? statedNewDate(event.description) : null;
  return Boolean(moved && event.startAt) && moved !== new Date(event.startAt!).toISOString().slice(0, 10);
}

// "The Garage, London" or "Blue Note, London (Late Show)" -> venue "The Garage" in London. The city is
// kept so venues sharing a name in different cities stay separate records.
function venueFromListing(raw: string, sourceLabel: string): Party | null {
  const text = raw.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const parts = text.split(/\s*,\s*/).filter(Boolean);
  const city = parts.length > 1 && /^[A-Za-z][A-Za-z .'’-]{1,40}$/.test(parts[parts.length - 1]!) ? parts.pop()! : null;
  const name = listedName(parts.join(", "), sourceLabel);
  if (!name || name.length < 3) return null;
  return party(name, "VENUE", ["VENUE"], { locality: city });
}

function party(name: string, kind: IndustryKind, roles: IndustryRole[], extra: Partial<Party> = {}): Party {
  return { name: name.slice(0, 200), kind, roles, officialUrl: null, locality: null, ...extra };
}

const ORG_ONLY_ROLES = new Set<IndustryRole>(["RECORD_LABEL", "PUBLISHER", "DISTRIBUTOR"]);

// "Jane Hale @ North Star Management", "Jane Hale (North Star)", "North Star Management", "Jane Hale".
function partiesFromValue(raw: string, orgRole: IndustryRole, personRole: IndustryRole, context: string): Party[] {
  const officialUrl = siteIn(raw);
  const value = cleanName(raw);
  if (value.length < 2 || value.length > 120) return [];
  const split = /^(.+?)\s+(?:@|at)\s+(.+)$/i.exec(value) ?? /^(.+?)\s*\((.+)\)$/.exec(value) ?? /^(.+?),\s+(.+)$/.exec(value);
  if (split) {
    const [first, second] = [cleanName(split[1]!), cleanName(split[2]!)];
    if (PERSON_NAME.test(first) && !looksLikeOrganisation(first) && second.length >= 2) {
      return [party(second, "ORGANISATION", [orgRole], { officialUrl }), party(first, "PERSON", [personRole], { worksFor: second })];
    }
  }
  if (ORG_ONLY_ROLES.has(orgRole) || looksLikeOrganisation(value) || !PERSON_NAME.test(value)) return [party(value, "ORGANISATION", [orgRole], { officialUrl })];
  return [party(value, "PERSON", [personRole], { worksFor: `for ${context}` })];
}

type LabelRule = { re: RegExp; relation: Relation; orgRole: IndustryRole; personRole: IndustryRole; direction: "PARTY_TO_SOURCE" | "SOURCE_TO_PARTY"; sources: string[] };

const SEP = String.raw`\s*(?:\(([^)]{2,40})\))?\s*[:\-–—|]\s*`;
const LABEL_RULES: LabelRule[] = [
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:artist\s+)?(?:management|manager|mgmt)${SEP}(.+)$`, "i"), relation: "MANAGES", orgRole: "MANAGEMENT_COMPANY", personRole: "MANAGER", direction: "PARTY_TO_SOURCE", sources: ["CREATIVE_ENTITY"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:bookings?(?:\s+agent|\s+agency)?|live\s+agent|agent)${SEP}(.+)$`, "i"), relation: "BOOKS", orgRole: "BOOKING_AGENCY", personRole: "BOOKING_AGENT", direction: "PARTY_TO_SOURCE", sources: ["CREATIVE_ENTITY"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:press|pr|publicity|publicist)${SEP}(.+)$`, "i"), relation: "REPRESENTS_PR", orgRole: "PR_AGENCY", personRole: "PUBLICIST", direction: "PARTY_TO_SOURCE", sources: ["CREATIVE_ENTITY"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:record\s+)?label${SEP}(.+)$`, "i"), relation: "SIGNED_TO", orgRole: "RECORD_LABEL", personRole: "RECORD_LABEL", direction: "SOURCE_TO_PARTY", sources: ["CREATIVE_ENTITY"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:publishing|publisher)${SEP}(.+)$`, "i"), relation: "PUBLISHED_BY", orgRole: "PUBLISHER", personRole: "PUBLISHER", direction: "SOURCE_TO_PARTY", sources: ["CREATIVE_ENTITY"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:distribution|distributor)${SEP}(.+)$`, "i"), relation: "DISTRIBUTED_BY", orgRole: "DISTRIBUTOR", personRole: "DISTRIBUTOR", direction: "SOURCE_TO_PARTY", sources: ["CREATIVE_ENTITY", "ORGANISATION"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:producer|produced\s+by)${SEP}(.+)$`, "i"), relation: "PRODUCED_BY", orgRole: "PRODUCER", personRole: "PRODUCER", direction: "SOURCE_TO_PARTY", sources: ["CREATIVE_ENTITY"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:promoted|presented|promoter)(?:\s+by)?${SEP}(.+)$`, "i"), relation: "PROMOTES_AT", orgRole: "PROMOTER", personRole: "PROMOTER", direction: "PARTY_TO_SOURCE", sources: ["VENUE"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:operated|owned|run|managed)\s+by${SEP}(.+)$`, "i"), relation: "OPERATES", orgRole: "VENUE_OPERATOR", personRole: "VENUE_OPERATOR", direction: "PARTY_TO_SOURCE", sources: ["VENUE", "ORGANISATION"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:organised|organized)\s+by${SEP}(.+)$`, "i"), relation: "ORGANISES", orgRole: "EVENT_ORGANISER", personRole: "EVENT_ORGANISER", direction: "PARTY_TO_SOURCE", sources: ["ORGANISATION", "VENUE"] },
  { re: new RegExp(String.raw`^(former\s+|previous\s+)?(?:talent\s+buyer|programmer|booker)${SEP}(.+)$`, "i"), relation: "BOOKS_TALENT_FOR", orgRole: "TALENT_BUYER", personRole: "TALENT_BUYER", direction: "PARTY_TO_SOURCE", sources: ["VENUE", "ORGANISATION"] },
];

const SUPPLIER_LABEL = /^(sound|pa|audio|lighting|lights|staging|stage|production|technical\s+production|event\s+services|marketing|pr\s+partner)(?:\s+(?:by|partner|supplier|provided\s+by))?\s*[:\-–—]\s*(.+)$/i;
const SUPPLIER_LIST = /^(?:our\s+)?(?:suppliers|production\s+partners|technical\s+partners|official\s+suppliers)\s*[:\-–—]\s*(.+)$/i;
const SUPPLIER_ROLE: Record<string, IndustryRole> = { sound: "SOUND_SUPPLIER", pa: "SOUND_SUPPLIER", audio: "SOUND_SUPPLIER", lighting: "LIGHTING_SUPPLIER", lights: "LIGHTING_SUPPLIER", staging: "STAGING_SUPPLIER", stage: "STAGING_SUPPLIER", production: "PRODUCTION_SUPPLIER", "technical production": "PRODUCTION_SUPPLIER", "event services": "EVENT_SERVICES", marketing: "MARKETING_SERVICE", "pr partner": "PR_AGENCY" };

const PROSE: Array<{ re: RegExp; relation: Relation; orgRole: IndustryRole; personRole: IndustryRole; assertion: Assertion; direction: LabelRule["direction"] }> = [
  { re: /\b(?:formerly|previously)\s+managed\s+by\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;]|$)/, relation: "MANAGES", orgRole: "MANAGEMENT_COMPANY", personRole: "MANAGER", assertion: "ENDED", direction: "PARTY_TO_SOURCE" },
  { re: /\bno\s+longer\s+(?:managed|represented)\s+by\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;]|$)/, relation: "MANAGES", orgRole: "MANAGEMENT_COMPANY", personRole: "MANAGER", assertion: "ENDED", direction: "PARTY_TO_SOURCE" },
  { re: /\b(?:formerly|previously)\s+booked\s+by\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;]|$)/, relation: "BOOKS", orgRole: "BOOKING_AGENCY", personRole: "BOOKING_AGENT", assertion: "ENDED", direction: "PARTY_TO_SOURCE" },
  { re: /\b(?:not|never\s+been)\s+(?:managed|represented)\s+by\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;]|$)/, relation: "MANAGES", orgRole: "MANAGEMENT_COMPANY", personRole: "MANAGER", assertion: "DENIED", direction: "PARTY_TO_SOURCE" },
  { re: /\b(?:is|are)\s+(?:now\s+)?managed\s+by\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;]|$)/, relation: "MANAGES", orgRole: "MANAGEMENT_COMPANY", personRole: "MANAGER", assertion: "CURRENT", direction: "PARTY_TO_SOURCE" },
  { re: /\b(?:is|are)\s+(?:now\s+)?signed\s+to\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;!]|$)/, relation: "SIGNED_TO", orgRole: "RECORD_LABEL", personRole: "RECORD_LABEL", assertion: "CURRENT", direction: "SOURCE_TO_PARTY" },
  { re: /\b(?:out\s+now|released|available\s+now)\s+(?:via|on|through)\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;!]|$)/i, relation: "SIGNED_TO", orgRole: "RECORD_LABEL", personRole: "RECORD_LABEL", assertion: "CURRENT", direction: "SOURCE_TO_PARTY" },
  { re: /\bunder\s+exclusive\s+licen[cs]e\s+to\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;!]|$)/i, relation: "SIGNED_TO", orgRole: "RECORD_LABEL", personRole: "RECORD_LABEL", assertion: "CURRENT", direction: "SOURCE_TO_PARTY" },
  { re: /\bpublished\s+by\s+([A-Z][\w&'’. -]{2,60}?)(?=[.,;!]|$)/i, relation: "PUBLISHED_BY", orgRole: "PUBLISHER", personRole: "PUBLISHER", assertion: "CURRENT", direction: "SOURCE_TO_PARTY" },
];

const HEADING_ROLE_RULES: Array<{ re: RegExp; relation: Relation; orgRole: IndustryRole; personRole: IndustryRole; direction: LabelRule["direction"]; sources: string[] }> = [
  { re: /^(?:artist\s+)?(?:management|manager|mgmt)$/i, relation: "MANAGES", orgRole: "MANAGEMENT_COMPANY", personRole: "MANAGER", direction: "PARTY_TO_SOURCE", sources: ["CREATIVE_ENTITY"] },
  { re: /^(?:bookings?(?:\s+agent|\s+agency)?|live\s+agent|booking\s+enquiries)$/i, relation: "BOOKS", orgRole: "BOOKING_AGENCY", personRole: "BOOKING_AGENT", direction: "PARTY_TO_SOURCE", sources: ["CREATIVE_ENTITY"] },
  { re: /^(?:press|pr|publicity|publicist|press\s+enquiries)$/i, relation: "REPRESENTS_PR", orgRole: "PR_AGENCY", personRole: "PUBLICIST", direction: "PARTY_TO_SOURCE", sources: ["CREATIVE_ENTITY"] },
  { re: /^(?:record\s+)?label$/i, relation: "SIGNED_TO", orgRole: "RECORD_LABEL", personRole: "RECORD_LABEL", direction: "SOURCE_TO_PARTY", sources: ["CREATIVE_ENTITY"] },
  { re: /^(?:publishing|publisher)$/i, relation: "PUBLISHED_BY", orgRole: "PUBLISHER", personRole: "PUBLISHER", direction: "SOURCE_TO_PARTY", sources: ["CREATIVE_ENTITY"] },
];

function metaDescriptionLines(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<meta\b[^>]*?(?:name|property)\s*=\s*["'](?:description|og:description)["'][^>]*?content\s*=\s*["']([^"']{10,500})["'][^>]*>/gi)) {
    const cleaned = m[1]!.replace(/&(#?\w+);/g, (match, name: string) => ENTITIES[name.toLowerCase()] ?? match).replace(/\s+/g, " ").trim();
    if (cleaned) out.push(cleaned);
  }
  for (const m of html.matchAll(/<meta\b[^>]*?content\s*=\s*["']([^"']{10,500})["'][^>]*?(?:name|property)\s*=\s*["'](?:description|og:description)["'][^>]*>/gi)) {
    const cleaned = m[1]!.replace(/&(#?\w+);/g, (match, name: string) => ENTITIES[name.toLowerCase()] ?? match).replace(/\s+/g, " ").trim();
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
  }
  return out;
}

const STAFF = /^([A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){1,3})\s*[,\-–—|]\s*(?:senior\s+|head\s+of\s+|lead\s+)?(booking\s+agent|agent|artist\s+manager|manager|talent\s+buyer|publicist|promoter|producer)\b/i;
const STAFF_ROLE: Record<string, IndustryRole> = { "booking agent": "BOOKING_AGENT", agent: "BOOKING_AGENT", "artist manager": "MANAGER", manager: "MANAGER", "talent buyer": "TALENT_BUYER", publicist: "PUBLICIST", promoter: "PROMOTER", producer: "PRODUCER" };

const SELF_ROLE_SIGNALS: Array<[RegExp, IndustryRole]> = [
  [/\bbooking\s+agency\b|\blive\s+agency\b|\btalent\s+agency\b/i, "BOOKING_AGENCY"],
  [/\b(?:artist\s+)?management\s+(?:company|agency)\b|\bwe\s+manage\b/i, "MANAGEMENT_COMPANY"],
  [/\brecord\s+label\b|\bindependent\s+label\b/i, "RECORD_LABEL"],
  [/\bmusic\s+publish(?:er|ing)\b/i, "PUBLISHER"],
  [/\bmusic\s+distribution\b|\bdigital\s+distributor\b/i, "DISTRIBUTOR"],
  [/\b(?:concert|gig|live\s+music)\s+promoters?\b|\bwe\s+promote\b/i, "PROMOTER"],
  [/\bfestival\b.*\b(?:line-?up|tickets|site)\b|\b(?:line-?up|tickets)\b.*\bfestival\b/i, "FESTIVAL"],
  [/\bevent\s+organisers?\b|\bevent\s+organizers?\b|\bwe\s+organise\b/i, "EVENT_ORGANISER"],
  [/\b(?:pa|sound)\s+hire\b|\baudio\s+hire\b/i, "SOUND_SUPPLIER"],
  [/\blighting\s+hire\b|\blighting\s+design\b/i, "LIGHTING_SUPPLIER"],
  [/\bstaging\s+hire\b|\bstage\s+hire\b/i, "STAGING_SUPPLIER"],
  [/\bevent\s+production\b|\btechnical\s+production\b/i, "PRODUCTION_SUPPLIER"],
  [/\bmusic\s+pr\b|\bpublicity\s+agency\b|\bpr\s+agency\b/i, "PR_AGENCY"],
];

const ROSTER_PATH = /\/(roster|artists|our-artists|clients|acts|line-?up)(\/|$)/i;

function anchors(html: string): Array<{ href: string; text: string; at: number }> {
  const out: Array<{ href: string; text: string; at: number }> = [];
  for (const match of html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const text = htmlToLines(match[2]!).join(" ").trim();
    if (text) out.push({ href: match[1]!, text, at: match.index });
  }
  return out;
}

function hostOf(url: string) { try { return new URL(url).hostname.replace(/^www\./, "").toLowerCase(); } catch { return null; } }

function genresFrom(html: string, lines: string[]): string[] {
  const genres = new Set<string>();
  for (const match of html.matchAll(/"genre"\s*:\s*(\[[^\]]{0,300}\]|"[^"]{1,40}")/g)) {
    try { const value = JSON.parse(match[1]!); for (const genre of Array.isArray(value) ? value : [value]) if (typeof genre === "string") genres.add(genre); } catch { /* malformed JSON-LD is ignored */ }
  }
  for (const line of lines) {
    const label = /^genres?\s*[:\-–—]\s*(.+)$/i.exec(line);
    if (label) for (const genre of label[1]!.split(/[,/;]|\band\b/)) genres.add(genre);
  }
  return [...genres].map((genre) => genre.trim().toLowerCase()).filter((genre) => /^[a-z][a-z &'-]{1,29}$/.test(genre)).slice(0, 8);
}

export function extractIndustryMentions(params: {
  documents: FetchedDocument[];
  result: Pick<DiscoveryResult, "eventCandidates" | "publicContacts">;
  source: SourceSubject;
  resultRef: string;
  observedAt: string;
}): ExtractionResult {
  const { source } = params;
  const sourceHost = hostOf(source.sourceUrl);
  const sourceLabel = source.label ?? sourceHost ?? "source";
  const mentions: IndustryMention[] = [];
  const seen = new Set<string>();
  let truncated = 0;
  const sourceRoles = new Set<IndustryRole>();
  const genres = new Set<string>();
  let roleEvidence: string | null = null;

  const partyId = (p: PartyRef) => p.ref ?? `${(p as Party).name.toLowerCase()}${(p as Party).locality ? `@${(p as Party).locality!.toLowerCase()}` : ""}`;
  const add = (mention: Omit<IndustryMention, "evidenceRef" | "observedAt"> & { observedAt?: string }, cap = MAX_MENTIONS_PER_RESULT) => {
    const otherName = mention.from.ref === "SOURCE" ? (mention.to as Party).name : (mention.from as Party).name;
    const dedupe = `${mention.relation}:${partyId(mention.from)}:${partyId(mention.to)}:${mention.assertion}`;
    // A menu label is never anyone's name.
    if (seen.has(dedupe) || !otherName || isNavigationName(otherName)) return;
    seen.add(dedupe);
    if (mentions.length >= cap) { truncated += 1; return; }
    mentions.push({ ...mention, observedAt: mention.observedAt ?? params.observedAt, evidenceRef: `${params.resultRef}#industry:${sha(`${dedupe}:${mention.sourceUrl}`, 24)}` });
  };
  const link = (p: Party, relation: Relation, direction: LabelRule["direction"], assertion: Assertion, strength: Strength, confidence: number, sourceUrl: string, excerpt: string, cap?: number) => {
    const [from, to]: [PartyRef, PartyRef] = direction === "PARTY_TO_SOURCE" ? [p, { ref: "SOURCE" }] : [{ ref: "SOURCE" }, p];
    add({ from, relation, to, assertion, strength, confidence, sourceUrl, excerpt: excerpt.slice(0, 280) }, cap);
  };

  const sourceKind = source.entityType;
  // A declared festival is read as one (line-up, organiser) even when no line on its pages says "festival".
  if (sourceKind === "ORGANISATION" && source.declaredType === "FESTIVAL") {
    sourceRoles.add("FESTIVAL");
    roleEvidence = `${params.resultRef}#industry-role:declared`;
  }
  for (const document of params.documents.slice(0, 30)) {
    if (document.kind === "PDF" || !/html|^$/i.test(document.contentType ?? "")) continue;
    const html = document.body ?? "";
    const bodyLines = htmlToLines(html);
    const metaLines = metaDescriptionLines(html);
    const lines = [...bodyLines, ...metaLines];
    const onSourceSite = hostOf(document.url) === sourceHost;
    // Statements on the subject's own verified site are strong; elsewhere they are weak.
    const labelled: [Strength, number] = onSourceSite ? ["STRONG", 0.85] : ["WEAK", 0.3];
    const prose: [Strength, number] = onSourceSite ? ["MODERATE", 0.65] : ["WEAK", 0.3];
    for (const genre of genresFrom(html, lines)) genres.add(genre);

    for (const [signal, role] of SELF_ROLE_SIGNALS) {
      if (sourceKind === "ORGANISATION" && onSourceSite && lines.some((line) => signal.test(line))) { sourceRoles.add(role); roleEvidence ??= `${params.resultRef}#industry-role:${sha(document.url, 16)}`; }
    }
    if (sourceKind === "VENUE" && /festival/i.test(sourceLabel) && lines.some((line) => /line-?up/i.test(line))) sourceRoles.add("FESTIVAL");

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      let matchedLabel = false;
      for (const rule of LABEL_RULES) {
        if (!rule.sources.includes(sourceKind)) continue;
        const match = rule.re.exec(line);
        if (!match) continue;
        matchedLabel = true;
        const ended = Boolean(match[1]);
        const territory = match[2] ? ` (${match[2]})` : "";
        for (const value of match[3]!.split(/\s*;\s*|\s+&\s+(?=[A-Z])/).slice(0, 3)) {
          const parties = partiesFromValue(value, rule.orgRole, rule.personRole, sourceLabel);
          const org = parties.find((p) => p.kind === "ORGANISATION");
          for (const p of parties) {
            link(p, rule.relation, rule.direction, ended ? "ENDED" : "CURRENT", labelled[0], labelled[1], document.url, `${line}${territory && !line.includes(territory) ? territory : ""}`);
            if (p.kind === "PERSON" && org) add({ from: p, relation: "EMPLOYED_BY", to: org, assertion: "CURRENT", strength: "MODERATE", confidence: 0.6, sourceUrl: document.url, excerpt: line.slice(0, 280) });
          }
        }
        break;
      }
      if (!matchedLabel && idx + 1 < bodyLines.length) {
        for (const hRule of HEADING_ROLE_RULES) {
          if (!hRule.sources.includes(sourceKind) || !hRule.re.test(line)) continue;
          const nextLine = bodyLines[idx + 1]!;
          if (nextLine.length >= 2 && nextLine.length <= 100 && !NAV_WORDS.has(nextLine.toLowerCase()) && !HEADING_ROLE_RULES.some((r) => r.re.test(nextLine))) {
            const parties = partiesFromValue(nextLine, hRule.orgRole, hRule.personRole, sourceLabel);
            const org = parties.find((p) => p.kind === "ORGANISATION");
            for (const p of parties) {
              link(p, hRule.relation, hRule.direction, "CURRENT", labelled[0], labelled[1], document.url, `${line}: ${nextLine}`);
              if (p.kind === "PERSON" && org) add({ from: p, relation: "EMPLOYED_BY", to: org, assertion: "CURRENT", strength: "MODERATE", confidence: 0.6, sourceUrl: document.url, excerpt: `${line}: ${nextLine}`.slice(0, 280) });
            }
          }
          break;
        }
      }
      for (const rule of PROSE) {
        if (sourceKind !== "CREATIVE_ENTITY") continue;
        const match = rule.re.exec(line);
        if (!match) continue;
        for (const p of partiesFromValue(match[1]!, rule.orgRole, rule.personRole, sourceLabel)) {
          link(p, rule.relation, rule.direction, rule.assertion, prose[0], prose[1], document.url, line);
        }
      }
      if (sourceKind === "VENUE" || (sourceKind === "ORGANISATION" && sourceRoles.has("FESTIVAL"))) {
        const supplier = SUPPLIER_LABEL.exec(line);
        const list = SUPPLIER_LIST.exec(line);
        const entries: Array<[string, IndustryRole]> = supplier
          ? [[supplier[2]!, SUPPLIER_ROLE[supplier[1]!.toLowerCase().replace(/\s+/g, " ")] ?? "PRODUCTION_SUPPLIER"]]
          : list ? list[1]!.split(/\s*[,;]\s*|\s+and\s+/).map((name): [string, IndustryRole] => [name, "PRODUCTION_SUPPLIER"]) : [];
        for (const [name, role] of entries.slice(0, 8)) {
          const value = cleanName(name);
          if (value.length >= 2) link(party(value, "ORGANISATION", [role], { officialUrl: siteIn(name) }), "SUPPLIES", "PARTY_TO_SOURCE", "CURRENT", "MODERATE", 0.65, document.url, line);
        }
      }
      if (sourceKind === "ORGANISATION" && onSourceSite) {
        const staff = STAFF.exec(line);
        if (staff && !looksLikeOrganisation(staff[1]!)) {
          const role = STAFF_ROLE[staff[2]!.toLowerCase()] ?? "MANAGER";
          link(party(staff[1]!, "PERSON", [role], { worksFor: sourceLabel }), "EMPLOYED_BY", "PARTY_TO_SOURCE", "CURRENT", "STRONG", 0.8, document.url, line);
        }
      }
    }

    // A roster page on an agency, management or label site is that organisation's own claim.
    if (sourceKind === "ORGANISATION" && onSourceSite && ROSTER_PATH.test(new URL(document.url).pathname)) {
      const relation: Relation | null = sourceRoles.has("BOOKING_AGENCY") ? "BOOKS" : sourceRoles.has("MANAGEMENT_COMPANY") ? "MANAGES"
        : sourceRoles.has("RECORD_LABEL") ? "SIGNED_TO" : sourceRoles.has("FESTIVAL") ? "PERFORMS_AT" : null;
      if (relation) {
        let count = 0;
        // The section a link sits in is named by the last main heading before it.
        const sections = [...html.matchAll(/<h([123])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map((match) => ({ at: match.index, level: Number(match[1]), title: htmlToLines(match[2]!).join(" ").trim() }));
        for (const anchor of anchors(html)) {
          // The section (h1 or h2) and any h3 block inside it, so a card heading never hides the section it sits in.
          const section = sections.findLast((item) => item.level < 3 && item.at < anchor.at);
          const block = sections.findLast((item) => item.level === 3 && item.at < anchor.at && item.at > (section?.at ?? -1));
          if (NOT_ACT_SECTION.test(section?.title ?? "") || NOT_ACT_SECTION.test(block?.title ?? "")) continue;
          const name = cleanName(anchor.text);
          if (name.length < 2 || name.length > 60 || name.split(" ").length > 5 || NAV_WORDS.has(name.toLowerCase()) || !/[a-z]/i.test(name)) continue;
          let href: URL;
          try { href = new URL(anchor.href, document.url); } catch { continue; }
          if (href.protocol !== "https:" && href.protocol !== "http:") continue;
          if (NOT_ACT_PATH.test(href.pathname)) continue;
          const external = hostOf(href.href) !== sourceHost && !/(instagram|facebook|twitter|x|tiktok|youtube|spotify|soundcloud|bandcamp|apple)\.com$/.test(hostOf(href.href) ?? "");
          if (!external && !ROSTER_PATH.test(href.pathname)) continue;
          if (++count > MAX_ROSTER_ENTRIES) { truncated += 1; continue; }
          const artist = party(name, "CREATIVE_ENTITY", ["ARTIST"], { officialUrl: external && href.protocol === "https:" ? `${href.origin}/` : null });
          const direction = relation === "SIGNED_TO" || relation === "PERFORMS_AT" ? "PARTY_TO_SOURCE" : "SOURCE_TO_PARTY";
          link(artist, relation, direction, "CURRENT", "STRONG", 0.8, document.url, `Roster entry on ${sourceLabel}: ${name}`);
        }
      }
    }
  }

  // Event listings already in the stored result: performers and organisers at the venue.
  const matchOutboundArtistUrl = (performerName: string, urls: readonly string[] | undefined, performerCount: number): string | null => {
    if (!urls?.length) return null;
    const key = comparable(performerName);
    if (!key) return null;
    for (const candidate of urls) {
      try {
        const host = new URL(candidate).hostname.replace(/^www\./, "").toLowerCase();
        const hostSlug = host.split(".")[0]?.replace(/[^a-z0-9]+/g, "") ?? "";
        if (hostSlug && (hostSlug === key || hostSlug.includes(key) || key.includes(hostSlug))) return candidate;
      } catch { /* ignore malformed URL */ }
    }
    return performerCount === 1 && urls.length === 1 ? urls[0]! : null;
  };
  for (const event of params.result.eventCandidates.slice(0, MAX_MENTIONS_PER_RESULT)) {
    const url = event.sourceEventUrl;
    if (notHappeningAsListed(event)) continue;
    if (sourceKind === "VENUE" || sourceRoles.has("FESTIVAL")) {
      const listedPerformers = namedPerformers(event.performers);
      const candidatePerformers = listedPerformers.length
        ? listedPerformers
        : inferPerformersFromEventTitle(event.title, sourceLabel);
      const outboundUrls = event.outboundArtistUrls ?? [];
      for (const performer of candidatePerformers.slice(0, 6)) {
        const name = listedName(performer, sourceLabel);
        if (!name) continue;
        const matchedRef = matchOutboundArtistUrl(name, outboundUrls, candidatePerformers.length);
        const refNote = matchedRef ? ` [artist ref: ${matchedRef}]` : "";
        const isFirstPartySite = Boolean(matchedRef && !/(bandcamp|spotify|soundcloud|apple|instagram|facebook|twitter|x|tiktok|youtube)\.com$/i.test(hostOf(matchedRef) ?? ""));
        link(
          party(name, "CREATIVE_ENTITY", ["ARTIST"], { officialUrl: isFirstPartySite ? matchedRef : null }),
          "PERFORMS_AT", "PARTY_TO_SOURCE", "CURRENT", "MODERATE", 0.6, url,
          `Listed performer: ${event.title}${refNote}`,
        );
      }
      const organiser = event.organiser ? listedName(event.organiser, sourceLabel) : null;
      if (organiser && organiser.length >= 3) {
        link(party(organiser, "ORGANISATION", [sourceKind === "ORGANISATION" ? "EVENT_ORGANISER" : "PROMOTER"]), sourceRoles.has("FESTIVAL") ? "ORGANISES" : "PROMOTES_AT", "PARTY_TO_SOURCE", "CURRENT", "MODERATE", 0.6, url, `Event organiser on listing: ${event.title}`);
      }
    } else if (sourceKind === "CREATIVE_ENTITY" && event.venueText && cleanName(event.venueText).length >= 3 && !isStreetAddress(event.venueText)) {
      link(party(cleanName(event.venueText), "VENUE", ["VENUE"], { locality: event.venueLocality ?? null }), "PERFORMS_AT", "SOURCE_TO_PARTY", "CURRENT", "MODERATE", 0.6, url, `Tour date: ${event.title}`);
    }
  }

  // A promoter's own listings: an organisation (not a venue or festival) advertising shows at named
  // third-party venues. The listing is the promoter's first-party claim that it promotes the show
  // there, and a third-party claim that the act is advertised to play that venue. These are
  // advertised appearances, never completed performances: the excerpt says so and the evidence
  // keeps the crawl's observation date, not the show date. Promoter, act and venue stay three
  // separate identities; a venue is keyed by name and city, so same-named venues in different
  // cities never merge. Withdrawn (cancelled or postponed) listings are not evidence.
  if (sourceKind === "ORGANISATION" && !sourceRoles.has("FESTIVAL") && (!source.declaredType || MAY_PROMOTE.has(source.declaredType))) {
    let listings = 0;
    for (const event of params.result.eventCandidates.slice(0, MAX_PROMOTER_LISTINGS)) {
      if (notHappeningAsListed(event)) continue;
      const venue = event.venueText && !isStreetAddress(event.venueText) ? venueFromListing(event.venueText, sourceLabel) : null;
      if (!venue) continue;
      const url = event.sourceEventUrl || event.sourcePageUrl || source.sourceUrl;
      const when = typeof event.startAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(event.startAt) ? ` on ${event.startAt.slice(0, 10)}` : "";
      const at = `${venue.name}${venue.locality ? `, ${venue.locality}` : ""}`;
      const before = mentions.length;
      link(venue, "PROMOTES_AT", "SOURCE_TO_PARTY", "CURRENT", "MODERATE", 0.6, url, `Advertised listing by ${sourceLabel}: ${event.title} at ${at}${when}`, MAX_LISTING_MENTIONS);
      for (const performer of event.performers.slice(0, 6)) {
        const name = listedName(performer, sourceLabel);
        if (!name || comparable(name) === comparable(venue.name)) continue;
        add({ from: party(name, "CREATIVE_ENTITY", ["ARTIST"]), relation: "PERFORMS_AT", to: venue, assertion: "CURRENT", strength: "MODERATE", confidence: 0.6,
          sourceUrl: url, excerpt: `Advertised to perform at ${at}${when} (listing by ${sourceLabel}: ${event.title})`.slice(0, 280) }, MAX_LISTING_MENTIONS);
      }
      if (mentions.length > before) listings += 1;
    }
    if (listings > 0) {
      sourceRoles.add("PROMOTER");
      roleEvidence ??= `${params.resultRef}#industry-role:promoter-listings`;
    }
  }

  // A bookings/management/press mailbox on another organisation's domain hints at representation.
  // That is weak evidence only, and only the business domain is kept, never the email address.
  if (sourceKind === "CREATIVE_ENTITY") {
    for (const contact of params.result.publicContacts) {
      if (contact.type !== "EMAIL") continue;
      const domain = contact.value.split("@")[1]?.toLowerCase();
      if (!domain || domain === sourceHost || /gmail|hotmail|outlook|yahoo|icloud|proton|live\.co|me\.com/.test(domain)) continue;
      const labelText = `${contact.purpose ?? ""} ${contact.label ?? ""}`.toUpperCase();
      const mapping: [IndustryRole, Relation, LabelRule["direction"], string] | null =
        contact.purpose === "BOOKINGS" || /\bBOOKING|AGENT|LIVE\b/.test(labelText)
          ? ["BOOKING_AGENCY", "BOOKS", "PARTY_TO_SOURCE", "Bookings"]
          : /\bMANAGEMENT|MGMT|MANAGER\b/.test(labelText)
            ? ["MANAGEMENT_COMPANY", "MANAGES", "PARTY_TO_SOURCE", "Management"]
            : /\bPRESS|PR\b|PUBLICITY/.test(labelText)
              ? ["PR_AGENCY", "REPRESENTS_PR", "PARTY_TO_SOURCE", "Press"]
              : /\bLABEL|RECORD/.test(labelText)
                ? ["RECORD_LABEL", "SIGNED_TO", "SOURCE_TO_PARTY", "Label"]
                : null;
      if (!mapping) continue;
      const [orgRole, relation, direction, kindLabel] = mapping;
      const label = domain.split(".")[0]!.replace(/-/g, " ");
      link(party(label.replace(/\b\w/g, (c) => c.toUpperCase()), "ORGANISATION", [orgRole], { officialUrl: `https://${domain}/` }), relation, direction, "CURRENT", "WEAK", 0.3, contact.sourceUrl, `${kindLabel} contact uses a ${domain} mailbox`);
    }
  }

  if (sourceKind === "VENUE") sourceRoles.add("VENUE");
  if (sourceKind === "CREATIVE_ENTITY") sourceRoles.add("ARTIST");
  const ownPages = sourceKind === "CREATIVE_ENTITY"
    ? params.documents.slice(0, 30).filter((d) => d.kind !== "PDF" && hostOf(d.url) === sourceHost).map((d) => ({ url: d.url, body: d.body ?? "" }))
    : [];
  const listening = listeningIdentifiersFrom(ownPages);
  const read = sourceKind === "VENUE" ? [] : readListedNamesFromPages(params.documents.slice(0, 30)
    .filter((d) => d.kind !== "PDF" && hostOf(d.url) === sourceHost)
    .map((d) => ({ url: d.url, body: d.body })));
  const profile = { roles: [...sourceRoles], genres: [...genres], evidenceRef: roleEvidence, ...(listening.length ? { listening } : {}) };
  // The stored extraction has a hard size limit in the database. Listed names take only the room that is left, so
  // adding them can never make a record that would have been stored fail to store. Indented JSON over-counts.
  const listedBy = sourceLabel.slice(0, 200);
  const pageReadAt = Object.fromEntries([...new Set(read.map((item) => item.sourceUrl))]
    .map((url) => [url, params.documents.find((document) => document.url === url)?.observedAt ?? params.observedAt]));
  let room = RETAINED_EXTRACTION_ROOM - JSON.stringify({ source: { ...profile, listedBy, listedVersion: LISTED_NAMES_VERSION, listedPageReadAt: pageReadAt }, mentions, truncated }, null, 1).length;
  const listed = read.slice(0, MAX_LISTED_NAMES).filter((item) => (room -= JSON.stringify(item, null, 1).length + 8) >= 0);
  const listedDropped = read.length - listed.length;
  return { source: { ...profile, ...(listed.length ? { listed, listedBy, listedVersion: LISTED_NAMES_VERSION, listedPageReadAt: pageReadAt } : {}), ...(listedDropped ? { listedDropped } : {}) }, mentions, truncated };
}

// The table refuses an extraction over 200,000 characters.
const RETAINED_EXTRACTION_ROOM = 180_000;

export function domainOf(url: string | null) { return domainKeyFor(url); }
