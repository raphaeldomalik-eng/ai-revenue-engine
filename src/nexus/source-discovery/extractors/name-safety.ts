/**
 * A venue name taken from a page title or heading must look like a name, not a welcome line, a tagline, a menu label,
 * a season banner, a browser notice or a clipped fragment. When unsure the reader returns nothing: a missing name is
 * safe, a slogan or a half name stored as the venue's identity is not.
 *
 * Words such as gallery, events, ticket or contact are ordinary parts of real venue names ("Whitechapel Gallery",
 * "Royal Events Centre", "The Ticket Hall", "Contact Theatre"). They only disqualify a segment that is nothing but that
 * menu label ("Events", "Contact us").
 */
const LEAD_IN = /^(?:welcome\s+(?:to|back\s+to)\s+|about\s+(?=the\b)|about\s+us\b[\s:\-–—|]*|home(?:page)?\b[\s:\-–—|]*|contact\s+us\b[\s:\-–—|]*)/i;
const SEPARATOR = /\s+[|–—·•]\s+|\s+-\s+|\s*::\s*/;
/** A segment that is only a navigation label. */
const MENU_LABEL = /^(?:events?|what['’]?s on|gallery|contact(?: us)?|tickets?|menus?|food\s*(?:&|and)\s*drink|book(?:ing)?(?: now)?|about(?: us)?|home|news|blog|shop|visit(?: us)?|hire|private hire|whats on|eat,? drink(?: &| and)? \w+)$/i;
/** A segment that describes or advertises rather than names. */
const TAGLINE = /(?:\b(?:premier|largest|biggest|best|finest|leading|true independent|award[- ]winning|out of date|browser|javascript|cookies?|season|opening (?:hours|times)|find us|privacy|terms)\b|\b20\d\d\s*[/-]\s*\d{2,4}\b|[.?]\s*$|^["“'‘]|["”]$)/i;
/** Generic descriptors that follow the real name after a separator ("Club", "Maidstone, UK"). */
const GENERIC_SEGMENT = /^(?:home|club|bar|pub|venue|theatre|theater|hall|nightclub|restaurant|official(?: site| website)?|uk|united kingdom|[a-z .'-]+,\s*(?:uk|england|scotland|wales|united kingdom))$/i;
/** A name that ends here is clipped ("OXFORD BELFRY HOTEL AND"). */
const CLIPPED_END = /(?:^|\s)(?:and|&|of|the|at|for|with|in|to|a|an)\s*$/i;

/** A general word or menu label: never a name or an alias on its own. */
const GENERAL_WORDS = /^\W*(?:home(?: ?page)?|welcome(?: to(?: the| our)?)?|about(?: us)?|contact(?: us)?|(?:our |upcoming |latest )?(?:events?|gigs?|shows?|news|releases|artists|roster)|tickets?|box office|shop|store|online (?:shop|store)|merch|blog|music|live(?: music| events)?|menu|gallery|venues?|what[\u2019']?s on|book(?:ing)?s?(?: now)?|info(?:rmation)?|official (?:web)?site|(?:web)?site)\W*$/i;
export const isNavigationName = (value: string): boolean => GENERAL_WORDS.test(value.trim());
export const isWebAddress = (value: string): boolean => /^(?:https?:\/\/\S+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?)$/i.test(value.trim()) && !/\s/.test(value.trim()) && value.trim() === value.trim().toLowerCase();

/** A website builder, theme default or ticket seller: named on a page, but never the site's own name. */
const OTHER_COMPANY = /^(?:wix(?:\.com)?|wordpress(?:\.com|\.org)?|squarespace|shopify|godaddy|weebly|webflow|elementor|divi|astra|avada|my (?:site|website|wordpress(?: blog| site)?)|just another wordpress site|eventbrite|ticketmaster|see tickets|skiddle|dice|ticketweb|ticketsource|fatsoma|ticket tailor|ents24|gigantic|bandsintown|songkick)$/i;
export const isOtherCompanyName = (value: string): boolean => OTHER_COMPANY.test(value.trim());

const squash = (value: string) => value.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

export function cleanVenueNameCandidate(raw: string | null | undefined, venueName?: string): string | null {
  if (!raw) return null;
  let text = raw.replace(/\s+/g, " ").trim();
  for (let pass = 0; pass < 2; pass += 1) text = text.replace(LEAD_IN, "").trim();
  const held = venueName ? squash(venueName) : "";
  const segments = text.split(SEPARATOR).map((part) => part.trim()).filter(Boolean);
  const real = segments.filter((part) => !GENERIC_SEGMENT.test(part));
  const wellFormed = (part: string) => part.length >= 3 && part.length <= 70 && /[a-z]{2}/i.test(part) && !CLIPPED_END.test(part);
  // A segment that is the venue name we already hold is kept as it is.
  const matchesHeld = (part: string) => held.length >= 4 && (squash(part) === held || squash(part).includes(held) || (held.includes(squash(part)) && squash(part).length >= 6));
  const names = real.filter((part) => wellFormed(part) && (matchesHeld(part) || (part.split(/\s+/).length <= 7 && !MENU_LABEL.test(part) && !TAGLINE.test(part))));
  const unique = names.filter((part, index) => names.findIndex((other) => other.toLowerCase() === part.toLowerCase()) === index);
  const joined = unique.join(" | ").replace(/^the\b/, "The");
  return joined || null;
}

/** A button or link: its words in front make it a request to the reader, not the name of a room. */
const CALL_TO_ACTION = /^(?:read more\b|find out\b|click here\b|enquir\w*|(?:book|reserve) (?:a|an|the|your|our|now|online|today|this)\b|(?:view|see|discover|explore) (?:a|an|the|your|our|all|more|this)\b)/i;
/** An event held at a place: its heading names the event, not a room. */
const EVENT_HEADING = /\b(?:open (?:evenings?|days?|weekends?)|(?:bridal|wedding|christmas) (?:fair|fayre)s?|fayres?(?!\s+(?:room|suite|hall|lounge|barn)\b)|show[- ]?rounds?|wedding showcases?|viewing (?:evenings?|days?))\b/i;
/** A space or room name must be a name: not a heading, FAQ, package, show, bedroom, review site or sentence. */
const NOT_A_SPACE = /\b(?:frequently asked|faqs?|tripadvisor|google|facebook|instagram|trustpilot|reviews?|testimonials?|step\s*\d+|check the|package|packages|includes?|included|tailored|need to know|bed(?:room)?s?|double room|twin room|single room|accommodation|ensuite|en-suite|shows?|tickets?|menus?|offers?|deals?|terms|policy|contact|cookies?|newsletter|book(?:ing)? now|enquir\w*|news|blog|about us|how to|what(?:'s|’s)?|why|where|when|capacity|capacities|layouts?|prices?|pricing|hire|facilities|features|overview|introduction|welcome|programme|rates?|exclusive|parties)\b|[?!:]\s*$|^\d+$/i;
export function plausibleSpaceName(name: string | null | undefined): boolean {
  if (!name) return false;
  const text = name.replace(/\s+/g, " ").trim();
  return text.length >= 3 && text.length <= 60 && text.split(/\s+/).length <= 6 && /[a-z]{3}/i.test(text) && !NOT_A_SPACE.test(text) && !CALL_TO_ACTION.test(text) && !EVENT_HEADING.test(text);
}

/**
 * A heading whose section is page furniture, advice or a package: capacity-looking numbers under it are not the venue's
 * (or a room's) capacity. Ordinary section headings ("Venue Hire", "Capacity", "Weddings") are not listed here.
 */
const FURNITURE_HEADING = /\b(?:frequently asked|faqs?|tripadvisor|google|facebook|instagram|trustpilot|reviews?|testimonials?|step\s*\d+|check the|packages?|includes?|tailored|need to know|tips?|checklist|how to|guide|advice)\b/i;
export function isFurnitureHeading(heading: string | null | undefined): boolean {
  return Boolean(heading && FURNITURE_HEADING.test(heading));
}
/** A page that is an article, guide or FAQ: its numbers describe advice, not the venue. */
export function isAdvicePageUrl(url: string): boolean {
  try { return /(?:^|\/)(?:guides?|faqs?|blogs?|news|articles?|advice|how-to|tips|insights?)(?:\/|-|$)|capacity-guide/i.test(new URL(url).pathname); } catch { return false; }
}
