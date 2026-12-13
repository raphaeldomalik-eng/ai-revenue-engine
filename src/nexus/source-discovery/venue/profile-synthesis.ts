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
export type ContactRole = "EVENTS_HIRE" | "GENERAL" | "BOX_OFFICE" | "TABLE_BOOKINGS" | "OTHER_PURPOSE";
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

const LAYOUT_WORD = String.raw`exhibition|standing|stand-up|seated|seating|seats|theatre(?:[- ]style)?|theater|cabaret|reception|dinner dance|dinner|dining|banquet|boardroom|board room|classroom|u-?shape|buffet|interview`;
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
  const clean = text.replace(/£\s?\d[\d,.]*/g, " ").replace(/\b\d+(?:\.\d+)?\s?(?:x\s?\d+(?:\.\d+)?\s?)?(?:m2|m²|m|ft|sq\.? ?m|metres?|amps?|lumens|%|cm|mm|hours?|hrs|mins?|pm|am)\b/gi, " ")
    .replace(/\b0\d{3,4}[\s\d]{5,}/g, " ");
  const layoutOf = (word: string) => LAYOUTS.find(([, re]) => re.test(word))?.[0] ?? (/seating/i.test(word) ? "seated" : /interview/i.test(word) ? "boardroom" : "unspecified");
  // Label-first lists ("Reception 200 Theatre 150") read each figure with the label before it.
  const firstNum = clean.search(/\d/);
  const labelFirst = firstNum > 0 && new RegExp(String.raw`(?:${LAYOUT_WORD})\s*(?:style)?\s*[:–-]?\s*(?:up to)?\s*$`, "i").test(clean.slice(Math.max(0, firstNum - 40), firstNum));
  for (const m of clean.matchAll(new RegExp(NUM, "g"))) {
    const count = toNum(m[1]!);
    const at = m.index!;
    if (!(count >= 2 && count <= 20000) || /^(?:19|20)\d{2}$/.test(m[1]!) || /[\d,.:/-]$/.test(clean.slice(at - 1, at)) && !/[\s:–-]$/.test(clean.slice(at - 1, at))) continue;
    const after = clean.slice(at + m[0]!.length, at + m[0]!.length + 40);
    const before = clean.slice(Math.max(0, at - 60), at);
    const ahead = after.match(new RegExp(String.raw`^\+?\s*(?:(?:-|–|to)\s*\d[\d,]*\s*)?(?:${PEOPLE}\s+)?(${LAYOUT_WORD})(\s*(?:style)?\s*[:–•|])?`, "i"));
    const behind = before.match(new RegExp(String.raw`(${LAYOUT_WORD})\s*(?:style|capacity)?\s*(?:[:–•|-]|is|of)?\s*(?:up to|max(?:imum)?|approx(?:imately)?|around|c\.)?\s*$`, "i"));
    // In a bulleted list under a layout label ("Theatre style • 830 (…) • 802 (…)") each figure keeps that label.
    const wider = clean.slice(Math.max(0, at - 160), at);
    const labels = [...wider.matchAll(new RegExp(String.raw`(${LAYOUT_WORD})\s*(?:style)?\s*[:–•]`, "gi"))];
    const listLabel = labels.length && /[•(]/.test(wider.slice(labels.at(-1)!.index! + labels.at(-1)![0]!.length)) ? labels.at(-1)![1]! : null;
    const capacityWord = /capacit\w*(?: of| is)?\s*[:–-]?\s*(?:for\s+)?(?:up to|approx(?:imately)?|around|max(?:imum)?|of)?\s*$/i.test(before)
      || /\b(?:up to|holds|accommodat\w*|maximum of|for)\s*(?:approximately\s*)?$/i.test(before) && new RegExp(String.raw`^\s*(?:(?:-|–|to)\s*\d[\d,]*\s*)?${PEOPLE}`, "i").test(after);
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
const plausibleRoom = (heading: string, venueName: string) => {
  const h = titleCase(heading.replace(/^(?:hire|book|discover|explore)\s+(?:our\s+)?/i, "").replace(/\s+(?:hire|for hire)$/i, "").replace(/[:!]+$/, "").trim());
  if (venueName && (h.toLowerCase().startsWith(venueName.toLowerCase().replace(/^the /, "")) || venueName.toLowerCase().includes(h.toLowerCase()))) return null;
  if (!h || h.length > 50 || NOT_A_ROOM.test(h) || /\d{3,}|£|@|\?/.test(h) || h.split(" ").length > 6) return null;
  if (venueName && h.toLowerCase() === venueName.toLowerCase()) return null;
  return classifyVenueSpace(h, { listingContext: true }) === "reject" ? null : h;
};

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

const GENERIC_TYPES = new Set(["pub", "bar", "restaurant", "hall"]);
const PROPER = new Map([["irish pub", "Irish pub"], ["pre club bar", "pre-club bar"]]);
/** Generic words (pub, bar, hall) count only in an "is a …" statement, never as a stray mention. */
function venueTypeFrom(texts: string[], venueName: string): string | null {
  const self = venueName.toLowerCase().replace(/^the /, "");
  for (const phrase of TYPE_PHRASES) {
    if (self.includes(phrase)) continue;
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

function contactRole(contact: PublicContact, context: string, onHirePage: boolean): ContactRole {
  const local = contact.type === "EMAIL" ? contact.value.split("@")[0]!.toLowerCase() : "";
  if (/^(?:events?|hire|venuehire|weddings?|functions?|conferenc\w*|sales|privatehire|bookings?events?)$/.test(local)) return "EVENTS_HIRE";
  if (/^box-?office$/.test(local)) return "BOX_OFFICE";
  if (/^(?:jobs|careers|cv|productions?|members?|press|volunteers?|marketing|finance|tech\w*|schools?|lostproperty)$/.test(local)) return "OTHER_PURPOSE";
  const c = context.toLowerCase().slice(-260);
  if (/venue hire|room hire|private hire|hire (?:enquir|request)|events? (?:team|manager)|business development|for venue booking|wedding|conferenc|function|occasion|corporate|private functions?/.test(c)) return "EVENTS_HIRE";
  if (/box office|tickets?\b/.test(c)) return "BOX_OFFICE";
  if (/film|suggestion|band|artist|\bgig\b|demo|\bjobs?\b|\bcv\b|lost property|membership|complain|volunteer|quiz|team of/.test(c)) return "OTHER_PURPOSE";
  if (/table|reservation|book a table|room and table/.test(c)) return "TABLE_BOOKINGS";
  return onHirePage ? "EVENTS_HIRE" : "GENERAL";
}

/** Visible text before a contact value in a page (mailto/tel links included), menus excluded. */
function contextOf(doc: FetchedDocument | undefined, value: string): string {
  if (!doc) return "";
  const html = doc.body.replace(/<(script|style|noscript|nav|svg)\b[\s\S]*?<\/\1>/gi, " ");
  let i = value.includes("@") ? html.toLowerCase().indexOf(value.toLowerCase()) : -1;
  if (i < 0 && /\d/.test(value)) {
    const digits = value.replace(/\D/g, "").replace(/^44/, "").replace(/^0/, "");
    i = html.search(new RegExp(digits.split("").join(String.raw`[\s()+.-]*`)));
  }
  if (i < 0) return "";
  return visibleText(html.slice(Math.max(0, i - 700), i + 120)).replace(/\s+/g, " ").slice(-300);
}

const ROLE_RANK: Record<ContactRole, number> = { EVENTS_HIRE: 0, BOX_OFFICE: 1, TABLE_BOOKINGS: 2, GENERAL: 3, OTHER_PURPOSE: 4 };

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
  const hireLike = new Set(html.filter((d) => hireSignals(d) >= 3).map((d) => d.url));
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
    const titleHead = tidy(doc.body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").split(/\s+[|–—-]\s+/)[0] ?? "";
    const h1 = [rawH1, titleHead, sections.find((s) => s.level === 1)?.heading ?? ""].find((t) => t && plausibleRoom(t, venueName)) ?? "";
    const slugMatch = h1 && slug && h1.toLowerCase().replace(/^the /, "").includes(slug.toLowerCase().replace(/^the /, ""));
    const pageRoom = h1 && (slugMatch || SPACE_CHILD.test(pathOf(doc.url))) ? plausibleRoom(h1, venueName) : null;
    if (pageRoom && onHire) spaces.set(pageRoom.toLowerCase(), { name: pageRoom, sourceUrl: doc.url });
    // Group pages list several branches under location headings: keep only this venue's branch.
    const branch = sections.find((s) => s.level > 1 && s.heading.length >= 4 && selfName.includes(s.heading.toLowerCase()) && !selfName.startsWith(s.heading.toLowerCase()));
    if (branch) for (const s of sections) if (s.level === branch.level) otherBranches.add(s.heading.toLowerCase());
    for (const section of sections) {
      if (branch && section !== branch && section.level === branch.level) continue;
      const caps = capacityStatements(section.text.slice(0, 1200));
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
          spaces.set(owner.toLowerCase(), spaces.get(owner.toLowerCase()) ?? { name: owner, sourceUrl: doc.url });
          for (const c of sentenceCaps) sectionCaps.push({ space: owner, ...c, sourceUrl: doc.url, level: "ROOM" });
          sectionBoundPages.add(doc.url);
        }
        continue;
      }
      const room = plausibleRoom(section.heading, venueName);
      const owner = room ?? (pageRoom && /space details|capacity|features/i.test(section.heading) ? pageRoom : null);
      if (!owner) continue;
      spaces.set(owner.toLowerCase(), spaces.get(owner.toLowerCase()) ?? { name: owner, sourceUrl: doc.url });
      for (const c of caps) sectionCaps.push({ space: owner, ...c, sourceUrl: doc.url, level: "ROOM" });
      sectionBoundPages.add(doc.url);
    }
    if (pageRoom && onHire) {
      for (const c of evidence.capacities) if (c.sourceUrl === doc.url && !c.space) c.space = pageRoom;
    }
  }
  for (const s of evidence.spaces) {
    if (!isDescriptive(s.sourceUrl) || NOT_A_ROOM.test(s.name) || selfName.includes(s.name.toLowerCase()) || otherBranches.has(s.name.toLowerCase())) continue;
    if (![...spaces.values()].some((x) => x.name.toLowerCase().replace(/^the /, "") === s.name.toLowerCase().replace(/^the /, ""))) spaces.set(s.name.toLowerCase(), { name: s.name, sourceUrl: s.sourceUrl });
  }
  for (const c of evidence.capacities) {
    if (!isDescriptive(c.sourceUrl) || c.reviewRequired && !c.space || sectionBoundPages.has(c.sourceUrl) && !c.space) continue;
    if (c.space && sectionBoundPages.has(c.sourceUrl)) continue;
    const roomBound = c.space && [...spaces.values()].find((s) => s.name.toLowerCase().replace(/^the /, "") === c.space!.toLowerCase().replace(/^the /, ""));
    if (roomBound) addCap({ space: roomBound.name, layout: c.layout, count: c.count, statement: c.statement, sourceUrl: c.sourceUrl, level: "ROOM" });
    else if (!c.space && !capacities.some((x) => x.count === c.count && x.sourceUrl === c.sourceUrl)) {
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
    for (const m of fact.value.matchAll(/\b(\d{2,5})[- ]capacity\b|\b(\d{2,5})-person\b/gi)) {
      addCap({ space: null, layout: "unspecified", count: toNum(m[1] ?? m[2]!), statement: m[0]!, sourceUrl: fact.sourceUrl, level: "VENUE" });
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
    // Judged on every page the value appears on; an explicit events/hire context wins,
    // and a purpose-named mailbox (events@, boxoffice@, jobs@) keeps its purpose.
    const judged = html.map((doc) => ({ doc, context: contextOf(doc, c.value) })).filter((x) => x.context)
      .map((x) => ({ role: contactRole(c, x.context, hireUrls.has(x.doc.url)), context: x.context, url: x.doc.url }))
      .sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role]);
    const mailbox = c.type === "EMAIL" ? contactRole(c, "", false) : "GENERAL";
    const best = mailbox !== "GENERAL" ? { role: mailbox, context: judged[0]?.context ?? "", url: judged[0]?.url ?? c.sourceUrl }
      : judged[0] ?? { role: "GENERAL" as ContactRole, context: "", url: c.sourceUrl };
    const offSite = c.type === "EMAIL" && !!site && !c.value.toLowerCase().endsWith(site);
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
  const venueType = venueTypeFrom(identityTexts, venueName);
  const locality = options.locality ?? null;
  const roomList = [...spaces.values()].slice(0, 6).map((s) => {
    const caps = capacities.filter((c) => c.space === s.name);
    const top = caps.length ? Math.max(...caps.map((c) => c.count)) : null;
    return top ? `${s.name} (up to ${top.toLocaleString("en-GB")})` : s.name;
  });
  const parts: string[] = [];
  const sources = new Set<string>();
  if (venueType) parts.push(`${venueName} is ${article(venueType)} ${venueType}${locality ? ` in ${locality}` : ""}.`);
  if (roomList.length) { parts.push(`${spaces.size > 1 ? "Spaces for hire include" : "Its hire space is"} ${joinList(roomList)}.`); [...spaces.values()].forEach((s) => sources.add(s.sourceUrl)); }
  else if (!conflicts.length) {
    const v = capacities.filter((c) => c.level === "VENUE").sort((a, b) => b.count - a.count)[0];
    if (v && parts.length) { parts.push(`The venue states a capacity of ${v.count.toLocaleString("en-GB")}${v.layout !== "unspecified" ? ` ${v.layout}` : ""}.`); sources.add(v.sourceUrl); }
  }
  const uses = eventUses.slice(0, 5);
  if (uses.length && parts.length) { parts.push(`Its website lists it for ${joinList(uses.map((u) => u.use))}.`); uses.forEach((u) => sources.add(u.sourceUrl)); }
  const positives = [...new Set(filteredFacts.filter((f) => f.polarity === "POSITIVE" && f.field !== "accessibility" && f.field !== "parking").map((f) => f.value.toLowerCase()))].slice(0, 5);
  if (positives.length && parts.length) parts.push(`Facilities include ${joinList(positives)}.`);
  const description = venueType && parts.length >= 2 ? { text: parts.join(" "), sources: [...sources], method: "COMPOSED_FROM_STATED_FACTS" as const } : null;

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
