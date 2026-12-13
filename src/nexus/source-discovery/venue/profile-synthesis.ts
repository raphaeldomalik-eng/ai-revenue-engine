// Venue profile synthesis: turns the hash-anchored venue evidence package into the
// fields a commercially useful Venue Guide entry needs, without AI and without
// inventing anything. Every value carries its source URL; every empty field carries
// the reason it is empty.
//
//  - description: composed from stated facts (type, place, spaces, uses, facilities),
//    never a copied promotional paragraph;
//  - spaces/capacities: room-level figures are bound to the heading they sit under;
//    unbound figures stay venue-level and never become rooms;
//  - facts: structured labels with polarity (a "no parking" sentence is a negative),
//    with the full source sentence kept as the quote;
//  - contacts: general, events/hire, box-office, table-booking and other-purpose roles;
//  - photos: discovery, relevance, quality and reuse rights are separate counts.
import type { FetchedDocument } from "../types.ts";
import type { ImageCandidate, PublicContact, ResourceExtraction } from "../extractors/resources.ts";
import { decodeHtml, visibleText } from "../html.ts";
import { buildVenueEvidencePackage, classifyVenueSpace } from "./evidence.ts";

export type Polarity = "POSITIVE" | "NEGATIVE" | "LIMITED";
/** UNCLASSIFIED: the contact is published but nothing on the pages read says what it is for; no purpose is asserted. */
export type ContactRole = "EVENTS_HIRE" | "GENERAL" | "BOX_OFFICE" | "TABLE_BOOKINGS" | "OTHER_PURPOSE" | "UNCLASSIFIED";
export type MissingReason =
  | "NOT_PUBLISHED_ON_PAGES_READ" | "LINKED_PAGE_NOT_READ" | "DOCUMENT_NOT_READ" | "CONFLICTING_SOURCES"
  | "ROUTING_NOT_CONFIRMED" | "RIGHTS_NOT_CLEARED";

export type VenueProfile = {
  description: { text: string; sources: string[]; method: "COMPOSED_FROM_STATED_FACTS" } | null;
  venueType: string | null;
  spaces: Array<{ name: string; sourceUrl: string }>;
  capacities: Array<{ space: string | null; layout: string; count: number; statement: string; sourceUrl: string; level: "ROOM" | "VENUE" }>;
  capacityConflicts: Array<{ space: string | null; layout: string; counts: number[] }>;
  eventUses: Array<{ use: string; sourceUrl: string }>;
  facts: Array<{ field: string; value: string; polarity: Polarity; quote: string; sourceUrl: string }>;
  contacts: Array<{ type: string; value: string; role: ContactRole; context: string; sourceUrl: string; offSite: boolean }>;
  photos: { discovered: number; relevant: number; adequateSize: number; rightsCleared: number; rightsStated: number };
  missing: Array<{ field: string; reason: MissingReason; detail: string }>;
};

const PROGRAMME = /(?:^|[\/_-])(?:events?|whats-?on|live-music|gigs?|listings?|programme|tickets?|blog|news|menus?)(?:[\/_-]|$)/i;
const HIRE = /(?:^|[\/_&%-])(?:hire|weddings?|functions?|function-room|conferenc\w*|meetings?|meeting-rooms?|corporate|private|vip|occasions?|room-hire|community-meetup-space|catering)(?:[\/_&%\d-]|$)|\/(?:spaces|rooms|our-spaces|our-rooms|venues?)\/[^/]+/i;
/** A child page of a hire or space listing names one space ("/private-hire/the-sports-bar"). */
const SPACE_CHILD = /\/(?:spaces|rooms|room-hire|private-hire(?:-1)?|venue-hire|weddings-events|function-rooms?|hire(?:-us)?|our-spaces|meeting-rooms)\/[^/]+\/?$/i;
const ACCOMMODATION = /(?:^|\/)(?:stay|accommodation|bedrooms?|rooms?-\d+|bunkhouse)(?:\/|$)/i;
const NOT_A_ROOM = /^(?:private dining|accessibility|access|facilities|parking|getting here|how to find us|faqs?|shows and events|our venue|venue information|venue info|room hire information|hire information|technical information|.*\b(?:information|needed|email|enquir\w*|booking form|newsletter|tour)\b.*|bookings?|book now|enquire(?: now)?|contact(?: us)?|events?|gallery|menu|home|about(?: us)?|find us|news|faqs?|tickets|what'?s on|capacity|space details|features|images of .*|virtual tour|our spaces|spaces|location|opening (?:hours|times)|private hire|venue hire|room hire|hire|the venue|catering|weddings?|conferenc\w*|meetings|parties|corporate|terms.*|technical spec.*)$/i;
const LAYOUTS: Array<[string, RegExp]> = [
  ["standing", /standing|stand-up|reception/i], ["seated", /seated|seats?\b|sit-?down/i], ["theatre", /theat(?:re|er)(?:[- ]style)?/i],
  ["cabaret", /cabaret/i], ["dinner", /dinner|dining|banquet/i], ["boardroom", /board ?room/i], ["classroom", /classroom/i],
  ["u-shape", /u-?shape/i], ["buffet", /buffet/i], ["exhibition", /exhibition/i],
];
const NUM = String.raw`(\d{1,2},\d{3}|\d{1,5})`;

const sentencesOf = (text: string) => text.replace(/\s+/g, " ").split(/(?<=[.!?])\s+(?=[A-Z0-9“"])/).map((s) => s.trim()).filter(Boolean);
const toNum = (s: string) => Number(s.replace(/,/g, ""));
const pathOf = (url: string) => { try { return decodeURIComponent(new URL(url).pathname); } catch { return ""; } };
const descriptive = (url: string) => { const p = pathOf(url); return !(PROGRAMME.test(p) && !HIRE.test(p)) && !ACCOMMODATION.test(p); };
const hirePage = (url: string) => HIRE.test(pathOf(url));
const tidy = (s: string) => decodeHtml(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** Strip navigation, header and footer so link menus never become context. */
function mainHtml(body: string): string {
  return body.replace(/<(script|style|noscript|nav|header|footer|svg)\b[\s\S]*?<\/\1>/gi, " ");
}

/** Heading sections of a page: each h1-h4 with the text that follows it until the next heading. */
export function headingSections(body: string): Array<{ heading: string; level: number; text: string }> {
  const html = mainHtml(body);
  const re = /<h([1-5])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  const marks: Array<{ index: number; end: number; level: number; heading: string }> = [];
  for (let m; (m = re.exec(html));) marks.push({ index: m.index, end: re.lastIndex, level: Number(m[1]), heading: tidy(m[2]!) });
  // Many venue sites style room names as headline <div>s or <span>s rather than headings.
  const styled = /<(div|span|p)\b[^>]*class\s*=\s*["'][^"']*\b(?:[\w-]*headline[\w-]*|[\w-]*heading[\w-]*|[\w-]*title[\w-]*)\b[^"']*["'][^>]*>([^<]{2,60})<\/\1>/gi;
  for (let m; (m = styled.exec(html));) marks.push({ index: m.index, end: styled.lastIndex, level: 5, heading: tidy(m[2]!) });
  marks.sort((a, b) => a.index - b.index);
  return marks.map((mark, i) => ({
    heading: mark.heading, level: mark.level,
    text: visibleText(html.slice(mark.end, marks[i + 1]?.index ?? html.length)).replace(/\s+/g, " ").trim(),
  })).filter((s) => s.heading);
}

const LAYOUT_WORD = String.raw`exhibition|standing|stand-up|seated|seating|seats|seat|theatre(?:[- ]style)?|theater|cabaret|reception|dinner dance|dinner|dining|banquet|boardroom|board room|classroom|u-?shape|buffet|interview`;
const PEOPLE = String.raw`(?:guests|people|persons|delegates|covers)`;

/**
 * Capacity statements in a short span of text, decided per number. A layout written
 * right after a figure ("350 seated", "400 theatre style") belongs to it unless that
 * layout is itself a label for the next figure ("200 Cabaret style: 130"); otherwise
 * a layout label just before the figure ("Theatre style: Up to 200") applies.
 * Years, prices, dimensions and phone fragments are refused.
 */
export function capacityStatements(text: string): Array<{ layout: string; count: number; statement: string }> {
  const out: Array<{ layout: string; count: number; statement: string }> = [];
  // Opening times ("Dinner: 5–8.30pm") go first, before units strip the "pm" that marks them.
  const clean = text.replace(/\b\d{1,2}(?:[:.]\d\d)?\s*(?:am|pm)?\s*(?:-|–|to|until)\s*\d{1,2}(?:[:.]\d\d)?\s*(?:am|pm)\b/gi, " ").replace(/£\s?\d[\d,.]*/g, " ").replace(/\b\d+(?:\.\d+)?\s?(?:x\s?\d+(?:\.\d+)?\s?)?(?:m2|m²|m|ft|sq\.? ?m|metres?|amps?|lumens|%|cm|mm|hours?|hrs|mins?|pm|am)\b/gi, " ")
    .replace(/\b0\d{3,4}[\s\d]{5,}/g, " ");
  const layoutOf = (word: string) => LAYOUTS.find(([, re]) => re.test(word))?.[0] ?? (/seating/i.test(word) ? "seated" : /interview/i.test(word) ? "boardroom" : "unspecified");
  // Label-first lists ("Reception 200 Theatre 150") read each figure with the label before it.
  const firstNum = clean.search(/\d/);
  const labelFirst = firstNum > 0 && new RegExp(String.raw`(?:${LAYOUT_WORD})\s*(?:style)?\s*[:–-]?\s*(?:up to)?\s*$`, "i").test(clean.slice(Math.max(0, firstNum - 40), firstNum));
  for (const m of clean.matchAll(new RegExp(NUM, "g"))) {
    const count = toNum(m[1]!);
    const at = m.index!;
    if (!(count >= 2 && count <= 20000) || /^0/.test(m[1]!) || /^(?:19|20)\d{2}$/.test(m[1]!) || /[\d,.:/-]$/.test(clean.slice(at - 1, at)) && !/[\s:–-]$/.test(clean.slice(at - 1, at))) continue;
    const after = clean.slice(at + m[0]!.length, at + m[0]!.length + 40);
    const before = clean.slice(Math.max(0, at - 60), at);
    // "446-seat theatre" / "a 120-seater": the hyphenated seat count is a seated capacity.
    const ahead = after.match(new RegExp(String.raw`^\+?\s*(?:(?:-|–|to)\s*\d[\d,]*\s*|-(?=seat))?(?:${PEOPLE}\s+)?(${LAYOUT_WORD})(\s*(?:style)?\s*(?:[:–]|[•|](?=\s*(?:up to\s*)?\d)))?`, "i"));
    const behind = before.match(new RegExp(String.raw`(${LAYOUT_WORD})\s*(?:style|capacity)?\s*(?:[:–•|-]|is|of)?\s*(?:up to|max(?:imum)?|approx(?:imately)?|around|c\.)?\s*$`, "i"));
    // In a bulleted list under a layout label ("Theatre style • 830 (…) • 802 (…)") each figure keeps that label.
    const wider = clean.slice(Math.max(0, at - 160), at);
    const labels = [...wider.matchAll(new RegExp(String.raw`(${LAYOUT_WORD})\s*(?:style)?\s*[:–•]`, "gi"))];
    const listLabel = labels.length && /[•(]/.test(wider.slice(labels.at(-1)!.index! + labels.at(-1)![0]!.length)) ? labels.at(-1)![1]! : null;
    const capacityWord = /capacit\w*(?: of| is)?\s*[:–-]?\s*(?:for\s+)?(?:up to|approx(?:imately)?|around|max(?:imum)?|of)?\s*$/i.test(before)
      || /\b(?:up to|holds|accommodat\w*|maximum of|for)\s*(?:approximately\s*)?$/i.test(before) && new RegExp(String.raw`^\s*(?:(?:-|–|to)\s*\d[\d,]*\s*)?${PEOPLE}`, "i").test(after);
    // Beds are not event capacity ("seven rooms sleeping up to 31 guests").
    if (/\bsleep(?:s|ing)?\s*(?:up to|a maximum of)?\s*$/i.test(before)) continue;
    let layout: string | null = null;
    // The upper end of a range ("seating 10 – 14 guests") takes the layout of its lower end.
    const rangeTail = /\d\s*(?:-|–|to)\s*$/.test(before) ? out.at(-1) : undefined;
    if (rangeTail) layout = rangeTail.layout;
    else if (labelFirst && behind) layout = layoutOf(behind[1]!);
    else if (ahead && !ahead[2]) layout = layoutOf(ahead[1]!);
    else if (behind) layout = layoutOf(behind[1]!);
    else if (listLabel) layout = layoutOf(listLabel);
    else if (capacityWord) layout = "unspecified";
    if (!layout) continue;
    const statement = `${before.slice(-30)}${m[0]}${after.slice(0, 20)}`.replace(/\s+/g, " ").trim();
    if (!out.some((o) => o.count === count && o.layout === layout)) out.push({ layout, count, statement });
  }
  return out;
}
const titleCase = (s: string) => (s === s.toUpperCase() && /[A-Z]{3}/.test(s) ? s.toLowerCase().replace(/\b[a-z]/g, (x) => x.toUpperCase()).replace(/\b(And|Of|The|At|In)\b/g, (w, _x, i) => (i ? w.toLowerCase() : w)) : s);
/** One key per room however a page spells it ("COMMUNITY MEET UP SPACE" / "Community Meetup Space", "Café" / "Cafe"). */
const roomKey = (name: string) => name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");
const plausibleRoom = (heading: string, venueName: string) => {
  const h = titleCase(heading.replace(/[\s\-–—>»›→|:!]+$/, "").replace(/^(?:hire|book|discover|explore)\s+(?:our\s+)?/i, "").replace(/\s+(?:hire|for hire)$/i, "").replace(/[:!]+$/, "").trim());
  if (venueName && (h.toLowerCase().startsWith(venueName.toLowerCase().replace(/^the /, "")) || venueName.toLowerCase().includes(h.toLowerCase()))) return null;
  if (!h || h.length > 50 || NOT_A_ROOM.test(h) || /\d{3,}|£|@|\?/.test(h) || h.split(" ").length > 6) return null;
  if (venueName && h.toLowerCase() === venueName.toLowerCase()) return null;
  if (HEADLINE_NOT_ROOM.test(h) || pageNotRoom(h)) return null;
  // "Bespoke Weddings at Cary Arms" is a page about the venue, not a room; "The Cary Suite" is a room.
  const core = venueCore(venueName);
  if (core && h.toLowerCase().includes(core) && !ROOM_NOUN_END.test(h)) return null;
  return classifyVenueSpace(h, { listingContext: true }) === "reject" ? null : h;
};
/** Page and offer headings that are not rooms: FAQs, exclusive use, bedrooms, facilities lists, "Devon Private Dining", "Dining Spaces". */
const PAGE_NOT_ROOM = /\bfaqs?\b|\bexclusive\b|\baccommodation\b|\bbedrooms?\b|\bfacilities\b|\bcar ?park\b|\bparking\b|\b(?:manor|bed|guest|hotel|double|twin|king|queen|family)\s+room\s+\d+$|\bceremon(?:y|ies)$|\bbreakfast$|\breception$|\byour (?:day|wedding)\b|\b(?:spaces|venues|packages|options|menus|offers|experiences)$/i;
const OFFER_WORDS = /\bprivate dining\b|\b(?:weddings|events|parties|celebrations|conferences|meetings|restaurant|funerals|wakes|christenings|birthdays)\b/i;
/** A one-word heading that is an adjective ("Artistic", "Versatile") describes, it does not name a room. */
const ADJECTIVE_WORD = /^(?:[A-Za-z]+(?:ic|al|ive|ous|ful|ing|able|ible))$/;
/** A heading naming an offer ("Bespoke weddings in Devon", "Devon private dining restaurant") is not a room unless it ends in a room noun ("Events Room"). */
const pageNotRoom = (h: string) => PAGE_NOT_ROOM.test(h) || OFFER_WORDS.test(h) && !ROOM_NOUN_END.test(h) || ADJECTIVE_WORD.test(h.trim()) && !ROOM_NOUN_END.test(h);
const ROOM_NOUN_END = /\b(?:room|suite|hall|lounge|bar|terrace|library|studio|gallery|garden|barn|marquee|pavilion|house|chamber|ballroom|conservatory|deck)s?$/i;
/** The page's own path names a kind of room ("/hire-us/meeting-rooms-for-hire/", "/the-studio"). */
const roomTypePath = (url: string) => { try { const last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? ""; return /(?:^|-)(?:meeting-)?(?:rooms?|suites?|studios?|lounges?|boardroom)(?:-|$)/i.test(last); } catch { return false; } };
const GENERIC_NAME_WORDS = new Set(["the", "and", "&", "at", "of", "hotel", "spa", "venue", "restaurant", "bar", "pub", "club", "inn", "house", "hall", "theatre", "ltd", "limited", "luxury", "boutique", "wedding", "weddings", "music"]);
/** The venue's distinctive name words ("cary arms" for "CARY ARMS AND SPA"), or "" when too generic to match on. */
function venueCore(venueName: string): string {
  const words = displayVenueName(venueName).toLowerCase().replace(/[^a-z0-9&'’ ]+/g, " ").split(/\s+/).filter(Boolean);
  const start = words.findIndex((w) => !GENERIC_NAME_WORDS.has(w));
  if (start < 0) return "";
  const core: string[] = [];
  for (const w of words.slice(start)) { if (GENERIC_NAME_WORDS.has(w)) break; core.push(w); }
  const phrase = core.join(" ");
  return phrase.length >= 4 ? phrase : "";
}
/**
 * The name a reader would use: inventory descriptors after " : " or " - " dropped
 * ("ANRÁN : Luxury Boutique Wedding Venue" → "ANRÁN") and all-capitals names title-cased.
 */
export function displayVenueName(venueName: string): string {
  const base = venueName.split(/\s+[:|–—-]\s+/)[0]!.replace(/`/g, "'").trim() || venueName.trim();
  return base.split(/\s+/).length >= 2 || base.length > 6 ? titleCase(base) : base;
}
/**
 * Page and marketing headings that name no room: pronouns ("Hire us"), visitor/navigation sections
 * ("Your Visit", "About Marine Hall", "Contact Us - Opening Times") and headlines built on an article
 * or plural event types ("A First-Class Auditorium Experience", "Gala Dinners and Parties", "Exhibitions").
 */
/** The text under a room card describes a room: what it is, holds or is used for. */
const ROOM_DESCRIPTION = /\b(?:room|space|suite|hall|lounge|studio|seats?|seating|capacity|guests|holds|accommodates)\b/i;
/** A room card's name: title case, one to four words, no figures ("Chapter House", "Pop-Up Shop"). */
const CARD_ROOM_NAME = /^[A-Z][\w'’-]*(?: (?:[A-Z][\w'’-]*|of|the|and))*$/;
const CARD_NOT_ROOM = /\d|charges?|consideration|cancellation|access|security|stewarding|system|lighting|sound|consent|catering|bars\b|times?\b|terms|polic|pricing|rates?\b|requirements?|equipment|specification|downloads?|gallery images/i;
const OTHER_SPACE_NOUN = /\bthe (theatre|cinema|auditorium|studio|ballroom|bar|caf[eé]|gallery|lounge|terrace|garden|hall)\b/gi;
const HEADLINE_NOT_ROOM = /^(?:us|our|me|you|it|them)$|^(?:a|an|your|about|why|what|how|welcome|plan|visit|meet|discover|explore|find|contact|follow|join|sign|subscribe|get|book|stay|opening|youth|kids|junior|children['’]?s|young)\b|\bcontact us\b|opening (?:hours|times)|\b(?:experiences?|dinners|parties|exhibitions|weddings|conferences|celebrations|events|occasions|packages|offers|services?)$/i;

const EVENT_USES: Array<[string, RegExp]> = [
  ["weddings", /\bweddings?\b|wedding (?:ceremon|reception|breakfast)/i], ["conferences", /\bconferenc\w*/i], ["meetings", /\bmeetings?\b/i],
  ["private parties", /\bparties\b|\bparty\b|celebrations?/i], ["birthdays", /birthdays?/i], ["private dining", /private dining|group dining/i],
  ["corporate events", /corporate|team building|networking|product launch|brand activation/i], ["exhibitions", /exhibitions?/i],
  ["live music", /live music|\bgigs?\b|concerts?/i], ["comedy", /\bcomedy\b/i], ["screenings", /screenings?|cinema/i], ["workshops and classes", /workshops?|classes|training/i],
  ["Christmas parties", /christmas part/i], ["funerals and wakes", /funerals?|wakes?\b/i], ["proms", /\bproms?\b/i], ["sports screenings", /sports? screenings|live sport/i],
];

type FactRule = { field: string; label: string; polarity: Polarity; re: RegExp };
const FACT_RULES: FactRule[] = [
  { field: "parking", label: "No on-site or designated parking", polarity: "NEGATIVE", re: /\b(?:no|not have|don['’]t have)\b[^.]{0,30}\b(?:designated |on-?site |blue badge |dedicated )?parking\b|parking[^.]{0,20}\bnot available/i },
  { field: "parking", label: "Limited parking", polarity: "LIMITED", re: /limited (?:on-?site )?parking|parking[^.]{0,40}\blimited|we are limited/i },
  { field: "parking", label: "Parking restrictions apply", polarity: "LIMITED", re: /permit[- ]controlled|clamped|towed|two hours|2 hours|pay and display|book your parking|free (?:parking )?after \dpm|parking is free after/i },
  { field: "parking", label: "Blue Badge parking", polarity: "POSITIVE", re: /blue badge (?:parking|spaces|holders)|disabled badge holders|dedicated parking spaces/i },
  { field: "parking", label: "Nearby public car parks", polarity: "LIMITED", re: /parking available nearby|car parks?[^.]{0,30}(?:short walk|nearby|opposite)|following car parks/i },
  { field: "parking", label: "Free parking", polarity: "POSITIVE", re: /\b(?:large )?free parking\b|offers free parking/i },
  { field: "parking", label: "On-site car park", polarity: "POSITIVE", re: /\b(?:large|on-?site|our own) (?:free )?(?:car park|parking (?:area|facilities))|has parking facilities/i },
  { field: "wifi", label: "Wi-Fi", polarity: "POSITIVE", re: /\bwi-?fi\b/i },
  { field: "catering", label: "No outside food", polarity: "NEGATIVE", re: /personal catering is not allowed|no outside food|food and drink cannot be brought|not allow any guests to bring/i },
  { field: "catering", label: "In-house catering", polarity: "POSITIVE", re: /in[- ]house cater|our own (?:in house )?caterers|event catering team|on-?site catering|we can provide a range of catering|cater for (?:it|your|all)|able to cater/i },
  { field: "catering", label: "Approved or local caterers", polarity: "POSITIVE", re: /approved (?:outside )?caterers|local caterers|choice of caterers/i },
  { field: "catering", label: "Own catering permitted", polarity: "POSITIVE", re: /(?:provide|bring|arrange) your own (?:food|catering)/i },
  { field: "kitchen", label: "Kitchen", polarity: "POSITIVE", re: /\bkitchen\b/i },
  { field: "catering", label: "Buffets", polarity: "POSITIVE", re: /\bbuffets?\b/i },
  { field: "catering", label: "Sit-down dinners", polarity: "POSITIVE", re: /sit[- ]down (?:meals|dinners)|formal (?:sit-down )?dinners|private dining/i },
  { field: "bar", label: "No outside alcohol (corkage may apply)", polarity: "NEGATIVE", re: /corkage|not allow any guests to bring in alcohol/i },
  { field: "bar", label: "Licensed bar", polarity: "POSITIVE", re: /licensed bar|fully licensed|licensed premises/i },
  { field: "bar", label: "Private bar", polarity: "POSITIVE", re: /(?:private|own|exclusive) bar/i },
  { field: "bar", label: "Bar", polarity: "POSITIVE", re: /\b(?:the|our|a|main|full|cocktail|sports|well[- ]stocked|fully[- ]stocked) bars?\b(?![- ](?:menu|snacks|food|stool))/i },
  { field: "avProduction", label: "Projector", polarity: "POSITIVE", re: /projectors?\b/i },
  { field: "avProduction", label: "Screens", polarity: "POSITIVE", re: /\bscreens?\b|\btvs?\b/i },
  { field: "sound", label: "PA / sound system", polarity: "POSITIVE", re: /\bpa (?:system)?\b|sound system|music system|sound desk|dolby/i },
  { field: "avProduction", label: "Microphones", polarity: "POSITIVE", re: /microphones?/i },
  { field: "lighting", label: "Lighting", polarity: "POSITIVE", re: /\blighting\b/i },
  { field: "avProduction", label: "Technician available", polarity: "POSITIVE", re: /technician|technical (?:support|officer)/i },
  { field: "avProduction", label: "DJ", polarity: "POSITIVE", re: /\bdjs?\b|dj box/i },
  { field: "staging", label: "Stage", polarity: "POSITIVE", re: /\bstage\b/i },
  { field: "staging", label: "Dance floor", polarity: "POSITIVE", re: /dance ?floor/i },
  { field: "staging", label: "Dressing rooms", polarity: "POSITIVE", re: /dressing rooms?/i },
  { field: "accessibility", label: "No lift; some areas not accessible", polarity: "NEGATIVE", re: /no lift|does not have wheelchair access|not wheelchair accessible|accessed via \d+ steps/i },
  { field: "accessibility", label: "Step-free / level access", polarity: "POSITIVE", re: /step[- ]free|level access|street level|gentle slope|ramp(?: access)?\b/i },
  { field: "accessibility", label: "Lift", polarity: "POSITIVE", re: /(?<!no )\blift\b(?! access is)/i },
  { field: "accessibility", label: "Accessible toilet", polarity: "POSITIVE", re: /accessible toilets?|disabled toilets?|changing places/i },
  { field: "accessibility", label: "Hearing loop", polarity: "POSITIVE", re: /induction loop|hearing loop/i },
  { field: "accessibility", label: "Wheelchair spaces", polarity: "POSITIVE", re: /wheelchair (?:spaces|accessible|users)|fully accessible|dda compliant/i },
  { field: "accessibility", label: "Assistance dogs welcome", polarity: "POSITIVE", re: /assistance dogs/i },
];

const TYPE_PHRASES = [
  "grassroots music venue", "live music venue", "music venue", "arts centre", "village hall", "community hub", "community hall",
  "sports and social club", "social club", "nightclub", "events venue", "event venue", "social venue", "conference venue", "theatre",
  "country pub", "irish pub", "music bar", "pre club bar", "pub and restaurant", "restaurant and bar", "multi-purpose venue", "pub", "restaurant", "bar", "hall",
];

// "theatre" alone also appears as a layout ("theatre style"), so it needs an "is a … theatre" statement too.
const GENERIC_TYPES = new Set(["pub", "bar", "restaurant", "hall", "theatre"]);
const PROPER = new Map([["irish pub", "Irish pub"], ["pre club bar", "pre-club bar"]]);
/** Generic words (pub, bar, hall) count only in an "is a …" statement, never as a stray mention. */
function venueTypeFrom(texts: string[], venueName: string): string | null {
  const self = venueName.toLowerCase().replace(/^the /, "");
  // A name that already states its type ("Gulbenkian Arts Centre", "Sports and Social Club") needs no type sentence.
  if (TYPE_PHRASES.some((phrase) => !GENERIC_TYPES.has(phrase) && self.includes(phrase))) return null;
  // A generic type word in the name ("The Shaw Theatre", "Hall Example") allows only a more specific type of that
  // same thing ("village hall"); a hotel bar elsewhere on the site does not make a theatre "a restaurant and bar".
  const nameTypes = [...GENERIC_TYPES].filter((g) => new RegExp(`\\b${g}\\b`).test(self));
  for (const phrase of TYPE_PHRASES) {
    if (self.includes(phrase)) continue;
    if (nameTypes.length && !nameTypes.some((g) => phrase !== g && phrase.endsWith(` ${g}`))) continue;
    const generic = GENERIC_TYPES.has(phrase);
    const words = phrase.replace(/ /g, "[\\s-]+");
    const pattern = generic
      ? String.raw`\b(?:is|as) (?:a|an|the)\s+(?:[a-z'’-]+\s+){0,2}${words}\b`
      : String.raw`\b(?:(?:independent|award-winning|multi-purpose|seafront|vegetarian|community)\s+)?${words}\b`;
    for (const text of texts) {
      const m = text.match(new RegExp(pattern, "i"));
      if (!m) continue;
      const found = generic ? phrase : m[0]!.toLowerCase().replace(/\s+/g, " ").replace(/-/g, " ");
      return PROPER.get(found) ?? PROPER.get(phrase) ?? found;
    }
  }
  return null;
}

const joinList = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const article = (phrase: string) => (/^[aeiou]/i.test(phrase) ? "an" : "a");

/** A purpose-named mailbox keeps its purpose wherever it appears. */
function mailboxRole(local: string): ContactRole | null {
  if (/^(?:events?|hire|venuehire|weddings?|functions?|conferenc\w*|sales|privatehire|privateevents?|bookings?events?)$/.test(local)) return "EVENTS_HIRE";
  if (/^box-?office$/.test(local)) return "BOX_OFFICE";
  if (/^(?:jobs|careers|cv|productions?|members?(?:hip)?|press|volunteers?|schools?|lostproperty|programming)$/.test(local)
    || /tech|financ|marketing|accounts|foh/.test(local)) return "OTHER_PURPOSE";
  if (/^(?:reservations?|tables?|dining)$/.test(local)) return "TABLE_BOOKINGS";
  return null;
}

/** first.last@, f.last@ or firstname@: a named person's mailbox, never a team inbox. */
function personalMailbox(local: string, venueName: string): boolean {
  const venueWords = venueName.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter((w) => w.length > 2);
  const team = /^(?:info|hello|sayhello|enquir\w*|contact|admin|office|reception|mail|bookings?|general|team|venue|manager|events?|hire)$/;
  if (team.test(local) || venueWords.some((w) => local.replace(/[._-]/g, "").includes(w))) return false;
  return /^[a-z]{2,12}(?:[._-][a-z]{1,3})?$|^[a-z](?:\.[a-z])*\.[a-z-]{2,}$|^[a-z]{2,12}[._-][a-z-]{2,20}$/.test(local);
}

const LABELS: Array<[ContactRole, RegExp]> = [
  ["GENERAL", /reception|contact (?:info|details)|general enquir|head office|switchboard|main office|speak to (?:a member of )?(?:our|the) team/g],
  ["EVENTS_HIRE", /venue hire|room hire|private hire|\bhire\b|hiring|events? (?:team|manager|enquir|sales)|business development|venue booking|weddings?|conferenc|functions?\b|occasions?|corporate (?:event|hospitalit|hire|function)|private (?:events?|parties|party|dining)|meetings and events/g],
  ["BOX_OFFICE", /box office|tickets?\b/g],
  ["TABLE_BOOKINGS", /book a table|table bookings?|reservations?/g],
  ["OTHER_PURPOSE", /\bfilms?\b|suggestion|\bbands?\b|artists?|\bgigs?\b|\bdemo\b|\bjobs?\b|careers|\bcv\b|lost property|membership|members\b|complain|feedback|volunteer|\bquiz|programm(?:e|ing)|schools?\b|learning|get involved|support us|giving|donat|fundrais|marketing|financ|technical|\btech\b|\bpress\b|media|accounts|heritage|engagement|front of house|duty manager|director/g],
];

/** The label nearest a contact: the last role word before it wins; a "(contact for …)" note right after it overrides. */
function labelRole(label: string, note: string): ContactRole | null {
  const lastOf = (text: string) => {
    let best: { role: ContactRole; at: number } | null = null;
    for (const [role, re] of LABELS) for (const m of text.toLowerCase().matchAll(re)) if (!best || m.index! >= best.at) best = { role, at: m.index! };
    return best?.role ?? null;
  };
  return (note && lastOf(note)) || lastOf(label);
}

const CONTACT_VALUE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\+?\d[\d ()-]{8,}\d/g;

/** The visible label before a contact value and any parenthetical note after it, bounded by the neighbouring contacts. */
function contextOf(doc: FetchedDocument | undefined, value: string): { label: string; note: string } | null {
  if (!doc) return null;
  const html = doc.body.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript|nav|svg)\b[\s\S]*?<\/\1>/gi, " ");
  let i = value.includes("@") ? html.toLowerCase().indexOf(value.toLowerCase()) : -1;
  if (i < 0 && /\d/.test(value)) {
    const digits = value.replace(/\D/g, "").replace(/^44/, "").replace(/^0/, "");
    i = html.search(new RegExp(digits.split("").join(String.raw`[\s()+.-]*`)));
  }
  if (i < 0) return null;
  const tidy = (s: string) => visibleText(s).replace(/\s+/g, " ").trim();
  const before = tidy(html.slice(Math.max(0, i - 700), i).replace(/<[^>]*$/, "").replace(/^[^<]*>/, ""));
  // Segment since the previous contact; a note in brackets at its start belongs to that contact.
  const cut = (text: string) => {
    const hits = [...text.matchAll(CONTACT_VALUE)];
    const last = hits.at(-1);
    return last ? { tail: text.slice(last.index! + last[0].length), head: text.slice(0, last.index!) } : { tail: text, head: "" };
  };
  let { tail, head } = cut(before);
  tail = tail.replace(/^\s*\([^)]{0,120}\)\s*/, "");
  // A contact directly after another (e.g. "Programming: 0208 / name@") shares that contact's label.
  if (!/[a-z]{3}/i.test(tail.replace(/\b(?:e-?mail|tel|phone|call|or)\b/gi, ""))) tail = cut(head).tail.replace(/^\s*\([^)]{0,120}\)\s*/, "") + " " + tail;
  const after = tidy(html.slice(i, i + 400)).replace(/^[^\s<>]*/, "");
  const nextValue = after.search(CONTACT_VALUE);
  const note = (nextValue < 0 ? after : after.slice(0, nextValue)).match(/^[^()]{0,60}?\((?:contact )?(?:for )?([^)]{3,100})\)/i)?.[1] ?? "";
  return { label: tail.slice(-160), note };
}

/** A value that appears only inside HTML comments is not published on the page. */
function onlyInComments(documents: FetchedDocument[], value: string): boolean {
  const pattern = value.includes("@") ? new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
    : new RegExp(value.replace(/\D/g, "").replace(/^44/, "").replace(/^0/, "").split("").join(String.raw`[\s()+.-]*`));
  const anywhere = documents.some((d) => pattern.test(d.body));
  return anywhere && !documents.some((d) => pattern.test(d.body.replace(/<!--[\s\S]*?-->/g, " ")));
}

const ROLE_RANK: Record<ContactRole, number> = { EVENTS_HIRE: 0, BOX_OFFICE: 1, TABLE_BOOKINGS: 2, GENERAL: 3, OTHER_PURPOSE: 4, UNCLASSIFIED: 5 };

export function selectVenueProfile(
  documents: FetchedDocument[], extraction: ResourceExtraction, venueName: string, options: { locality?: string | null } = {},
): VenueProfile {
  const evidence = buildVenueEvidencePackage(extraction);
  const byUrl = new Map(documents.map((d) => [d.url, d]));
  const html = documents.filter((d) => d.kind !== "PDF" && d.kind !== "CALENDAR");
  const missing: VenueProfile["missing"] = [];
  const pagesRead = html.map((d) => pathOf(d.url) || "/");
  // A page under /events/ can still be the private-hire page: judge it by what it says, not only its path.
  const hireSignals = (doc: FetchedDocument) =>
    (visibleText(mainHtml(doc.body)).match(/private (?:dining|hire|events?|parties)|exclusive hire|venue hire|room hire|group menus|events? pack/gi) ?? []).length;
  // A page named for one room (title or H1 matching its slug) that states event uses and a capacity is that room's hire page
  // ("/spheralounge": "BALLIN' | SPHERA LOUNGE … corporate events, birthdays, weddings … a capacity of up to 150 guests").
  const roomPage = (doc: FetchedDocument) => {
    const slug = roomKey(pathOf(doc.url).split("/").filter(Boolean).pop() ?? "");
    if (slug.length < 4) return false;
    const titles = [tidy(doc.body.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? ""), ...tidy(doc.body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").split(/\s+[|–—-]\s+/)];
    if (!titles.some((t) => t && plausibleRoom(t, venueName) && roomKey(t).includes(slug))) return false;
    const text = visibleText(mainHtml(doc.body));
    return (text.match(/corporate events?|birthdays?|weddings?|baby showers?|engagements?|celebrations?|parties|meetings?|conferences?|private (?:dining|hire|events?)/gi) ?? []).length >= 2
      && capacityStatements(text).length > 0;
  };
  const hireLike = new Set(html.filter((d) => hireSignals(d) >= 3 || roomPage(d)).map((d) => d.url));
  const isDescriptive = (url: string) => descriptive(url) || hireLike.has(url);
  const hireUrls = new Set(html.filter((d) => hirePage(d.url) || hireLike.has(d.url)).map((d) => d.url));

  // Rooms and capacities: bind figures to the heading they sit under on hire/space pages.
  const spaces = new Map<string, { name: string; sourceUrl: string }>();
  const capacities: VenueProfile["capacities"] = [];
  const addCap = (c: VenueProfile["capacities"][number]) => {
    if (!capacities.some((x) => x.count === c.count && x.layout === c.layout && (x.space ?? "") === (c.space ?? ""))) capacities.push(c);
  };
  const sectionCaps: VenueProfile["capacities"] = [];
  const sectionBoundPages = new Set<string>();
  const otherBranches = new Set<string>();
  const selfName = venueName.toLowerCase();
  for (const doc of html) {
    if (!isDescriptive(doc.url)) continue;
    const onHire = hireUrls.has(doc.url);
    const sections = headingSections(doc.body);
    const slug = pathOf(doc.url).split("/").filter(Boolean).pop()?.replace(/[-_]+/g, " ") ?? "";
    // A single-space page names the space in its first H1 (often inside the page header) or its <title>.
    const rawH1 = tidy(doc.body.replace(/<(script|style|noscript|nav)\b[\s\S]*?<\/\1>/gi, " ").match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "");
    // "BALLIN' | SPHERA LOUNGE": the room may be any title segment other than the venue's own name.
    const titleParts = tidy(doc.body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").split(/\s+[|–—-]\s+/);
    const h1 = [rawH1, ...titleParts, sections.find((s) => s.level === 1)?.heading ?? ""].find((t) => t && plausibleRoom(t, venueName)) ?? "";
    const slugMatch = h1 && slug && roomKey(h1).includes(roomKey(slug));
    const pageRoom = h1 && (slugMatch || SPACE_CHILD.test(pathOf(doc.url))) ? plausibleRoom(h1, venueName) : null;
    if (pageRoom && onHire) spaces.set(roomKey(pageRoom), { name: pageRoom, sourceUrl: doc.url });
    // Group pages list several branches under location headings: keep only this venue's branch.
    const branch = sections.find((s) => s.level > 1 && s.heading.length >= 4 && selfName.includes(s.heading.toLowerCase()) && !selfName.startsWith(s.heading.toLowerCase()));
    if (branch) for (const s of sections) if (s.level === branch.level) otherBranches.add(s.heading.toLowerCase());
    // A hire page that lists its rooms as cards ("Sanctuary", "Chapter House", …) names them even without figures.
    const cardRooms: string[] = [];
    for (const section of sections) {
      if (branch && section !== branch && section.level === branch.level) continue;
      const caps = capacityStatements(section.text.slice(0, 1200));
      if (!caps.length && onHire && hirePage(doc.url) && section.level >= 2) {
        const room = plausibleRoom(section.heading, venueName);
        const distinctive = venueName.split(/\s+/).find((w) => w.length > 3 && !/^the$/i.test(w))?.toLowerCase() ?? "";
        if (room && CARD_ROOM_NAME.test(room) && !CARD_NOT_ROOM.test(room) && !(distinctive && room.toLowerCase().includes(distinctive))
          && ROOM_DESCRIPTION.test(section.text.slice(0, 300))) cardRooms.push(room);
      }
      if (!caps.length || !onHire) continue;
      if (section === branch) {
        // Prose about one branch: bind each figure to the space named just before it in the same sentence.
        for (const sentence of sentencesOf(section.text)) {
          const sentenceCaps = capacityStatements(sentence);
          if (!sentenceCaps.length) continue;
          const names = [...sentence.matchAll(/\b([A-Z][\w'’]+(?: [A-Z][\w'’]+){1,3})\b/g)]
            .map((m) => plausibleRoom(m[1]!, venueName))
            .filter((n): n is string => Boolean(n) && !selfName.includes(n!.toLowerCase()) && !/^(?:Casa|The) /.test(n!) || false);
          const owner = names.at(-1);
          if (!owner) continue;
          spaces.set(roomKey(owner), spaces.get(roomKey(owner)) ?? { name: owner, sourceUrl: doc.url });
          for (const c of sentenceCaps) sectionCaps.push({ space: owner, ...c, sourceUrl: doc.url, level: "ROOM" });
          sectionBoundPages.add(doc.url);
        }
        continue;
      }
      const room = plausibleRoom(section.heading, venueName);
      const owner = room ?? (pageRoom && /space details|capacity|features/i.test(section.heading) ? pageRoom : null);
      if (!owner) continue;
      spaces.set(roomKey(owner), spaces.get(roomKey(owner)) ?? { name: owner, sourceUrl: doc.url });
      // A sentence under this heading that is about another space ("…the theatre has…") does not give this room a figure.
      const sentences = sentencesOf(section.text.slice(0, 1200));
      const aboutOther = (count: number) => {
        const sentence = sentences.find((s) => new RegExp(String.raw`(?<![\d,])${count}(?![\d,])`).test(s)) ?? "";
        return [...sentence.matchAll(OTHER_SPACE_NOUN)].some((m) => !owner.toLowerCase().includes(m[1]!.toLowerCase()));
      };
      for (const c of caps) if (!aboutOther(c.count)) sectionCaps.push({ space: owner, ...c, sourceUrl: doc.url, level: "ROOM" });
      sectionBoundPages.add(doc.url);
    }
    if (cardRooms.length >= 2) for (const room of cardRooms) spaces.set(roomKey(room), spaces.get(roomKey(room)) ?? { name: room, sourceUrl: doc.url });
    if (pageRoom && onHire) {
      // A page about one room may repeat a sibling's figure ("the theatre has a capacity of 340" on the cinema page).
      // A figure whose own sentence names another space is not this room's; it is held for review instead.
      const pageSentences = sentencesOf(visibleText(mainHtml(doc.body)));
      for (const c of evidence.capacities) {
        if (c.sourceUrl !== doc.url || c.space) continue;
        const sentence = pageSentences.find((s) => new RegExp(String.raw`(?<![\d,])${c.count}(?![\d,])`).test(s)) ?? "";
        const other = [...sentence.matchAll(OTHER_SPACE_NOUN)].map((m) => m[1]!.toLowerCase()).find((noun) => !pageRoom.toLowerCase().includes(noun));
        if (other) c.reviewRequired = true; else c.space = pageRoom;
      }
      // A room page with no heading-bound or extracted figure: its stated capacity sentences belong to this room.
      if (!sectionBoundPages.has(doc.url) && !evidence.capacities.some((c) => c.sourceUrl === doc.url)) {
        for (const sentence of pageSentences) {
          const found = capacityStatements(sentence);
          if (!found.length || [...sentence.matchAll(OTHER_SPACE_NOUN)].some((m) => !pageRoom.toLowerCase().includes(m[1]!.toLowerCase()))) continue;
          for (const c of found) sectionCaps.push({ space: pageRoom, ...c, sourceUrl: doc.url, level: "ROOM" });
        }
      }
    }
  }
  for (const s of evidence.spaces) {
    if (!isDescriptive(s.sourceUrl) || NOT_A_ROOM.test(s.name) || HEADLINE_NOT_ROOM.test(s.name) || pageNotRoom(s.name) || selfName.includes(s.name.toLowerCase()) || otherBranches.has(s.name.toLowerCase())) continue;
    const core = venueCore(venueName);
    if (core && s.name.toLowerCase().includes(core) && !ROOM_NOUN_END.test(s.name)) continue;
    if (!spaces.has(roomKey(s.name))) spaces.set(roomKey(s.name), { name: s.name, sourceUrl: s.sourceUrl });
  }
  // The extractor's figures are re-read in their page text: one the capacity reader refuses there
  // (an opening time "Dinner: 5–8.30pm", a dialling code "0121", beds "sleeping up to 31") is dropped.
  const pageTextOf = new Map(html.map((d) => [d.url, visibleText(d.body.replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ")).replace(/\s+/g, " ")]));
  const confirmedInPage = (c: { count: number; statement: string; sourceUrl: string }) => {
    const text = pageTextOf.get(c.sourceUrl);
    const core = c.statement.replace(/\s+/g, " ").trim();
    const at = text && core ? text.indexOf(core) : -1;
    if (!text || at < 0) return true;
    return capacityStatements(text.slice(Math.max(0, at - 80), at + core.length + 60)).some((x) => x.count === c.count);
  };
  for (const c of evidence.capacities) {
    if (!isDescriptive(c.sourceUrl) || c.reviewRequired && !c.space || sectionBoundPages.has(c.sourceUrl) && !c.space) continue;
    if (!confirmedInPage(c)) continue;
    if (c.space && sectionBoundPages.has(c.sourceUrl)) continue;
    const roomBound = c.space && [...spaces.values()].find((s) => s.name.toLowerCase().replace(/^the /, "") === c.space!.toLowerCase().replace(/^the /, ""));
    if (roomBound) addCap({ space: roomBound.name, layout: c.layout, count: c.count, statement: c.statement, sourceUrl: c.sourceUrl, level: "ROOM" });
    else if (!c.space && !roomTypePath(c.sourceUrl) && !capacities.some((x) => x.count === c.count && x.sourceUrl === c.sourceUrl)) {
      // A figure on a page about one kind of room ("/meeting-rooms-for-hire/") describes those rooms, not the whole venue.
      addCap({ space: null, layout: c.layout, count: c.count, statement: c.statement, sourceUrl: c.sourceUrl, level: "VENUE" });
    }
  }
  // Heading-bound figures fill (space, figure) pairs the extractor did not already bind.
  for (const c of sectionCaps) {
    if (capacities.some((x) => x.space === c.space && x.count === c.count && (x.layout === c.layout || x.layout === "unspecified" || c.layout === "unspecified"))) continue;
    addCap(c);
  }
  // A figure bound to a room is not also a venue-wide figure, and a labelled layout beats "unspecified".
  for (let i = capacities.length - 1; i >= 0; i -= 1) {
    const c = capacities[i]!;
    if (c.level === "VENUE" && capacities.some((x) => x.level === "ROOM" && x.count === c.count)) capacities.splice(i, 1);
    else if (c.layout === "unspecified" && capacities.some((x) => x !== c && x.space === c.space && x.count === c.count && x.layout !== "unspecified")) capacities.splice(i, 1);
  }
  // Venue-wide figures stated in descriptions ("our 600-capacity space") stay venue-level.
  for (const fact of extraction.identityFacts) {
    if (typeof fact.value !== "string" || !isDescriptive(fact.sourceUrl)) continue;
    for (const m of fact.value.matchAll(/\b(\d{2,5})[- ]capacity\b|\b(\d{2,5})-person\b|\b(\d{2,5})-seat(?:er)?\b/gi)) {
      addCap({ space: null, layout: m[3] ? "seated" : "unspecified", count: toNum(m[1] ?? m[2] ?? m[3]!), statement: m[0]!, sourceUrl: fact.sourceUrl, level: "VENUE" });
    }
  }
  const conflicts: VenueProfile["capacityConflicts"] = [];
  const venueUnspecified = capacities.filter((c) => c.level === "VENUE" && c.layout === "unspecified").map((c) => c.count);
  if (new Set(venueUnspecified).size > 1 && !spaces.size) conflicts.push({ space: null, layout: "unspecified", counts: [...new Set(venueUnspecified)].sort((a, b) => a - b) });

  // Structured facts with polarity, from sentences on descriptive pages.
  const facts: VenueProfile["facts"] = [];
  const eventUses: VenueProfile["eventUses"] = [];
  for (const doc of html) {
    if (!isDescriptive(doc.url)) continue;
    for (const sentence of sentencesOf(visibleText(mainHtml(doc.body)))) {
      if (sentence.length > 400 || /testimonial|review|“[^”]{40,}”/.test(sentence)) continue;
      const claimed = new Set<string>();
      for (const rule of FACT_RULES) {
        if (!rule.re.test(sentence) || claimed.has(rule.field + rule.polarity) && rule.polarity !== "POSITIVE") continue;
        if (rule.polarity === "POSITIVE" && facts.some((f) => f.field === rule.field && f.polarity === "NEGATIVE" && f.quote === sentence)) continue;
        claimed.add(rule.field + rule.polarity);
        if (!facts.some((f) => f.field === rule.field && f.value === rule.label)) facts.push({ field: rule.field, value: rule.label, polarity: rule.polarity, quote: sentence.slice(0, 300), sourceUrl: doc.url });
      }
      if (hireUrls.has(doc.url) || /\bhire|host|suitable|perfect for|ideal for|available for|cater for/i.test(sentence)) {
        for (const [use, re] of EVENT_USES) if (re.test(sentence) && !eventUses.some((e) => e.use === use)) eventUses.push({ use, sourceUrl: doc.url });
      }
    }
  }
  // A negative statement overrides a positive one for the same parking claim.
  const negativeParking = facts.some((f) => f.field === "parking" && f.polarity !== "POSITIVE");
  const filteredFacts = facts.filter((f) => !(negativeParking && f.field === "parking" && f.value === "On-site car park"));

  // Contacts by role, from the sentence around each value (navigation excluded).
  const site = (() => { try { return new URL(html[0]?.url ?? "").hostname.replace(/^www\./, ""); } catch { return ""; } })();
  const contacts: VenueProfile["contacts"] = [];
  for (const c of extraction.publicContacts) {
    if (c.type !== "EMAIL" && c.type !== "PHONE") continue;
    const key = c.type === "EMAIL" ? c.value.toLowerCase() : c.value.replace(/\D/g, "");
    if (contacts.some((x) => (x.type === "EMAIL" ? x.value.toLowerCase() : x.value.replace(/\D/g, "")) === key)) continue;
    if (onlyInComments(html, c.value)) continue;
    // Judged on every page the value appears on, from its own label (not the page around it).
    // A purpose-named mailbox (events@, boxoffice@, jobs@) keeps its purpose. A number or team inbox
    // seen only on hire pages is the hire contact; one that also appears site-wide is general unless labelled.
    // A named person's mailbox is a hire contact only when its own label says so.
    const local = c.type === "EMAIL" ? c.value.split("@")[0]!.toLowerCase() : "";
    const personal = c.type === "EMAIL" && personalMailbox(local, venueName);
    const seen = html.map((doc) => ({ doc, context: contextOf(doc, c.value) })).filter((x): x is { doc: FetchedDocument; context: { label: string; note: string } } => !!x.context);
    const hireOnly = seen.length > 0 && seen.every((x) => hirePage(x.doc.url));
    const offSite = c.type === "EMAIL" && !!site && !c.value.toLowerCase().endsWith(site);
    const labelled = seen.map((x) => ({ role: labelRole(x.context.label, x.context.note), context: `${x.context.label}${x.context.note ? ` (${x.context.note})` : ""}`, url: x.doc.url, hire: hirePage(x.doc.url) }));
    // A mailbox on another domain with no label of its own (a DJ's or a sister business's inbox) is withheld from routing.
    const fallback: ContactRole = offSite && !labelled.some((x) => x.role) ? "UNCLASSIFIED" : hireOnly && !personal ? "EVENTS_HIRE" : "GENERAL";
    // A contact that is also the published contact on the hire page is not narrowed to tickets or tables by another page's wording.
    const narrowedElsewhere = (x: { role: ContactRole | null; hire: boolean }) => (x.role === "BOX_OFFICE" || x.role === "TABLE_BOOKINGS") && !x.hire
      && labelled.some((y) => y.hire && !y.role);
    const judged = labelled.map((x) => ({ ...x, role: (narrowedElsewhere(x) ? "GENERAL" : x.role ?? fallback) as ContactRole }))
      .sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role]);
    const mailbox = c.type === "EMAIL" ? mailboxRole(local) : null;
    const best = mailbox ? { role: mailbox, context: judged[0]?.context ?? "", url: judged[0]?.url ?? c.sourceUrl }
      : judged[0] ?? { role: fallback, context: "", url: c.sourceUrl };
    contacts.push({ type: c.type, value: c.value, role: best.role, context: best.context.slice(-200), sourceUrl: best.url, offSite });
  }

  // Photos: discovery, relevance, quality and rights are separate questions.
  const discovered = extraction.imageCandidates.filter((i: ImageCandidate) => i.likelyRole !== "LOGO");
  const relevant = discovered.filter((i) => isDescriptive(i.sourcePageUrl) && !/icon|sprite|avatar|badge|award|logo|banner-?ad|placeholder/i.test(`${i.filename ?? ""} ${i.alt ?? ""}`));
  const photos = {
    discovered: discovered.length, relevant: relevant.length,
    adequateSize: relevant.filter((i) => (i.width ?? 0) >= 800 || /w[=:_-]?(?:1[0-9]{3}|[89]\d{2})\b|\d{3,4}x\d{3,4}/i.test(i.sourceImageUrl)).length,
    rightsCleared: relevant.filter((i) => i.rightsState === "VERIFIED_REUSABLE").length,
    rightsStated: relevant.filter((i) => i.rightsEvidence).length,
  };

  // Description composed from stated facts only.
  const identityTexts = extraction.identityFacts.filter((f) => typeof f.value === "string" && isDescriptive(f.sourceUrl) && ["siteDescription", "explicitVenueName", "siteName", "metaDescription"].includes(f.fieldName)).map((f) => f.value as string);
  // The site's own name ("Tower of Song", "Cary Arms & Spa") when every word of it is in the
  // inventory name; otherwise the inventory name without descriptors.
  const tokens = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ").split(/[^a-z0-9]+/).filter((w) => w && w !== "and");
  const inventoryTokens = new Set(tokens(venueName));
  const siteNames = extraction.identityFacts.filter((f) => ["siteName", "operatorName"].includes(f.fieldName) && typeof f.value === "string").map((f) => (f.value as string).trim())
    .filter((v) => v.length >= 3 && v.length <= 60 && tokens(v).length >= 1 && tokens(v).every((w) => inventoryTokens.has(w)) && !/^[^a-z]*$/.test(v));
  const counts = new Map<string, number>(); for (const v of siteNames) counts.set(v, (counts.get(v) ?? 0) + 1);
  const siteName = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]?.[0];
  const name = siteName ?? displayVenueName(venueName);
  const venueType = venueTypeFrom(identityTexts, name);
  const locality = options.locality ?? null;
  // Each sentence is a plain statement of one stated fact, short enough (at most 32 words) for
  // Product's description gate, led by a verb that gate accepts (is, has, include).
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const roomLabel = (s: { name: string }) => {
    const caps = capacities.filter((c) => c.space === s.name);
    const top = caps.length ? Math.max(...caps.map((c) => c.count)) : null;
    return top ? `${s.name} (up to ${top.toLocaleString("en-GB")} guests)` : s.name;
  };
  const parts: string[] = [];
  const sources = new Set<string>();
  const where = locality ? ` in ${locality}` : "";
  // With no stated venue type, the first sentence names the venue by its stated rooms or figure instead; no type is inferred.
  if (venueType) parts.push(`${name} is ${article(venueType)} ${venueType}${where}.`);
  const rooms = [...spaces.values()].slice(0, 6);
  if (rooms.length) {
    const sentence = (list: string[]) => venueType
      ? (list.length > 1 ? `Spaces for hire include ${joinList(list)}.` : `Its hire space is ${list[0]}.`)
      : (list.length > 1 ? `${name}${where} has spaces for hire including ${joinList(list)}.` : `${name}${where} has a hire space, ${list[0]}.`);
    let used = rooms;
    while (used.length > 1 && words(sentence(used.map(roomLabel))) > 32) used = used.slice(0, -1);
    parts.push(sentence(used.map(roomLabel))); used.forEach((s) => sources.add(s.sourceUrl));
  } else if (!conflicts.length) {
    const v = capacities.filter((c) => c.level === "VENUE").sort((a, b) => b.count - a.count)[0];
    if (v) { parts.push(`${venueType ? "The venue" : `${name}${where}`} has a stated capacity of ${v.count.toLocaleString("en-GB")} ${v.layout === "unspecified" ? "guests" : v.layout === "theatre" ? "guests theatre-style" : `${v.layout} guests`}.`); sources.add(v.sourceUrl); }
  }
  const uses = eventUses.slice(0, 5);
  if (uses.length && parts.length) { parts.push(`Event uses listed on its website include ${joinList(uses.map((u) => u.use))}.`); uses.forEach((u) => sources.add(u.sourceUrl)); }
  const positives = [...new Set(filteredFacts.filter((f) => f.polarity === "POSITIVE" && f.field !== "accessibility" && f.field !== "parking").map((f) => f.value.toLowerCase()))].slice(0, 5);
  if (positives.length && parts.length) parts.push(`Facilities include ${joinList(positives)}.`);
  const description = parts.length >= 2 ? { text: parts.join(" "), sources: [...sources], method: "COMPOSED_FROM_STATED_FACTS" as const } : null;

  // Why each empty field is empty.
  const unreadHire = new Set<string>();
  const unreadDocs = new Set<string>();
  const readKeys = new Set(documents.map((d) => d.url.replace(/\/+$/, "")));
  for (const doc of html) {
    for (const m of doc.body.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)) {
      let url: URL; try { url = new URL(decodeHtml(m[1]!), doc.url); } catch { continue; }
      if (url.hostname.replace(/^www\./, "") !== site) continue;
      const key = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
      if (readKeys.has(key)) continue;
      if (/\.(?:pdf|docx?)$/i.test(url.pathname)) { if (/hire|spec|brochure|pack|access|floor|capacit|wedding|conferenc|room|space/i.test(url.pathname)) unreadDocs.add(key); }
      else if (HIRE.test(url.pathname) && !PROGRAMME.test(url.pathname)) unreadHire.add(key);
    }
  }
  const why = (field: string, has: boolean, linkedReason: boolean) => {
    if (has) return;
    if (linkedReason && unreadHire.size) missing.push({ field, reason: "LINKED_PAGE_NOT_READ", detail: [...unreadHire].slice(0, 6).join(" ") });
    else if (linkedReason && unreadDocs.size) missing.push({ field, reason: "DOCUMENT_NOT_READ", detail: [...unreadDocs].slice(0, 4).join(" ") });
    else missing.push({ field, reason: "NOT_PUBLISHED_ON_PAGES_READ", detail: pagesRead.join(" ") });
  };
  why("spaces", spaces.size > 0, true);
  why("capacity", capacities.length > 0, true);
  if (conflicts.length) missing.push({ field: "capacity", reason: "CONFLICTING_SOURCES", detail: conflicts.map((c) => c.counts.join(" vs ")).join("; ") });
  why("description", Boolean(description), false);
  why("parking", filteredFacts.some((f) => f.field === "parking"), false);
  why("accessibility", filteredFacts.some((f) => f.field === "accessibility"), false);
  if (!contacts.some((c) => c.role === "EVENTS_HIRE")) missing.push({ field: "eventsContact", reason: contacts.length ? "ROUTING_NOT_CONFIRMED" : "NOT_PUBLISHED_ON_PAGES_READ", detail: contacts.map((c) => `${c.value}=${c.role}`).join(" ") });
  if (photos.relevant && !photos.rightsCleared) missing.push({ field: "photos", reason: "RIGHTS_NOT_CLEARED", detail: `${photos.relevant} relevant image(s); reuse permission not established` });

  return {
    description, venueType, spaces: [...spaces.values()], capacities, capacityConflicts: conflicts, eventUses,
    facts: filteredFacts, contacts, photos, missing,
  };
}

/** Operator-entered and verified values always win; source evidence only fills empty fields. */
export function mergeProtectedVenueFields<T extends Record<string, unknown>>(
  current: T, protectedFields: ReadonlySet<keyof T>, proposed: Partial<T>,
): { merged: T; preserved: Array<keyof T> } {
  const merged = { ...current };
  const preserved: Array<keyof T> = [];
  for (const key of Object.keys(proposed) as Array<keyof T>) {
    const value = proposed[key];
    if (value === undefined || value === null) continue;
    if (protectedFields.has(key) && current[key] !== undefined && current[key] !== null && current[key] !== "") { preserved.push(key); continue; }
    merged[key] = value as T[keyof T];
  }
  return { merged, preserved };
}
