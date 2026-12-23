/**
 * A venue name taken from a page title or heading must look like a name, not a welcome line, a tagline, a menu label,
 * a season banner or a browser notice. When unsure the reader returns nothing: a missing name is safe, a slogan stored as
 * the venue's identity is not.
 */
const LEAD_IN = /^(?:welcome\s+(?:to|back\s+to)|about(?:\s+us)?|home(?:page)?|contact(?:\s+us)?)\s*[:\-–—|]?\s+/i;
const SEPARATOR = /\s+[|–—·•]\s+|\s+-\s+|\s*::\s*/;
/** A segment that describes or navigates rather than names. */
const NOT_A_NAME = /(?:\b(?:premier|largest|biggest|best|finest|leading|true independent|award[- ]winning|out of date|browser|javascript|cookies?|season|what['’]s on|welcome|book(?:ing)?s?|tickets?|menus?|gallery|events?|food\s*(?:&|and)\s*drink|eat,|drink\s*&|opening (?:hours|times)|find us|contact|privacy|terms)\b|\b20\d\d\s*[/-]\s*\d{2,4}\b|[.!?]\s*$|^["“'‘]|["”]$)/i;
/** Generic descriptors that follow the real name after a separator ("Club", "Maidstone, UK"). */
const GENERIC_SEGMENT = /^(?:home|club|bar|pub|venue|theatre|theater|hall|nightclub|restaurant|official(?: site| website)?|uk|united kingdom|[a-z .'-]+,\s*(?:uk|england|scotland|wales|united kingdom))$/i;

export function cleanVenueNameCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let text = raw.replace(/\s+/g, " ").trim();
  for (let pass = 0; pass < 2; pass += 1) text = text.replace(LEAD_IN, "").trim();
  const segments = text.split(SEPARATOR).map((part) => part.trim()).filter(Boolean);
  const real = segments.filter((part) => !GENERIC_SEGMENT.test(part));
  // Keep every segment that reads as a name ("Sports Science Institute | SSISA" keeps its abbreviation); drop the rest.
  const names = real.filter((part) => part.length >= 3 && part.length <= 70 && part.split(/\s+/).length <= 7 && !NOT_A_NAME.test(part) && /[a-z]{2}/i.test(part));
  const unique = names.filter((part, index) => names.findIndex((other) => other.toLowerCase() === part.toLowerCase()) === index);
  const joined = unique.join(" | ").replace(/^the\b/, "The");
  return joined || null;
}

/** A space or room name must be a name: not a heading, FAQ, package, show, bedroom, review site or sentence. */
const NOT_A_SPACE = /\b(?:frequently asked|faqs?|tripadvisor|google|facebook|instagram|trustpilot|reviews?|testimonials?|step\s*\d+|check the|package|packages|includes?|included|tailored|need to know|bed(?:room)?s?|double room|twin room|single room|accommodation|ensuite|en-suite|shows?|tickets?|menus?|offers?|deals?|terms|policy|contact|cookies?|newsletter|book(?:ing)? now|enquir\w*|news|blog|about us|how to|what(?:'s|’s)?|why|where|when|capacity|capacities|layouts?|prices?|pricing|hire|facilities|features|overview|introduction|welcome)\b|[?!:]\s*$|^\d+$/i;
export function plausibleSpaceName(name: string | null | undefined): boolean {
  if (!name) return false;
  const text = name.replace(/\s+/g, " ").trim();
  return text.length >= 3 && text.length <= 60 && text.split(/\s+/).length <= 6 && /[a-z]{3}/i.test(text) && !NOT_A_SPACE.test(text);
}
