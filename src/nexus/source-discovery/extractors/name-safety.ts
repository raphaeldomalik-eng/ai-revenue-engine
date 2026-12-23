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

/** A space or room name must be a name: not a heading, FAQ, package, show, bedroom, review site or sentence. */
const NOT_A_SPACE = /\b(?:frequently asked|faqs?|tripadvisor|google|facebook|instagram|trustpilot|reviews?|testimonials?|step\s*\d+|check the|package|packages|includes?|included|tailored|need to know|bed(?:room)?s?|double room|twin room|single room|accommodation|ensuite|en-suite|shows?|tickets?|menus?|offers?|deals?|terms|policy|contact|cookies?|newsletter|book(?:ing)? now|enquir\w*|news|blog|about us|how to|what(?:'s|’s)?|why|where|when|capacity|capacities|layouts?|prices?|pricing|hire|facilities|features|overview|introduction|welcome|programme|rates?|exclusive|parties)\b|[?!:]\s*$|^\d+$/i;
export function plausibleSpaceName(name: string | null | undefined): boolean {
  if (!name) return false;
  const text = name.replace(/\s+/g, " ").trim();
  return text.length >= 3 && text.length <= 60 && text.split(/\s+/).length <= 6 && /[a-z]{3}/i.test(text) && !NOT_A_SPACE.test(text);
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

/** Words that a headline, a status page and a site title share without naming anyone. */
const EMPTY_WORDS = new Set("the and for with from our your new all home homepage welcome about contact us news blog official website site page music live events under maintenance coming soon".split(" "));
const nameWords = (value: string) => value.toLowerCase().replace(/['’]/g, "").split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3 && !EMPTY_WORDS.has(word));

/**
 * Where no subject name is held, a page heading is kept as a name only if the site's own title or web address
 * bears it out: it shares a real word with the title, or the address contains it ("Lantern Live" on lanternlive.example).
 */
export function headingNamesSite(heading: string, title: string | null | undefined, url: string): boolean {
  // With no title there is nothing to contradict the heading: it is the only name the page offers.
  if (!title?.trim()) return true;
  const words = nameWords(heading);
  if (!words.length) return false;
  const titled = new Set(nameWords(title ?? ""));
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, "").split(".")[0]!.replace(/[^a-z0-9]/g, ""); } catch { /* no address to compare */ }
  return words.some((word) => titled.has(word) || (word.length >= 4 && host.includes(word)));
}

// Words that say what a business does. Only a title part carrying one may be dropped from beside the name.
const BUSINESS_WORD = /\b(?:agency|agents?|bookings?|management|records?|recordings|label|pr|publicity|promoters?|promotions?|touring|publishing|consultancy|company|studios?|magazine|radio)\b/i;

/**
 * A title often joins the name to what the business does ("Lantern Live | Booking Agents"). With no held subject name,
 * the first part is the name when the web address bears out that part and no other, and every part after it says what
 * the business does. Anything less certain (a place, a second word of the name) keeps the whole title.
 */
export function titlePartNamingSite(titleName: string, url: string): string {
  const [first, ...rest] = titleName.split(/\s*\|\s*/).filter(Boolean);
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, "").split(".")[0]!.replace(/[^a-z0-9]/g, ""); } catch { return titleName; }
  const borne = (part: string) => {
    const compact = part.toLowerCase().replace(/[^a-z0-9]/g, "");
    return compact.length >= 4 && host.length >= 4 && (host.includes(compact) || compact.includes(host));
  };
  return first && rest.length && borne(first) && rest.every((part) => BUSINESS_WORD.test(part) && !borne(part)) ? first : titleName;
}
