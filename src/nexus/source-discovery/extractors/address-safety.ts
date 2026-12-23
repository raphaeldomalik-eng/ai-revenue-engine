import { decodeHtml } from "../html.ts";
import { elements, parseHtml, type DomElement, type DomNode } from "../dom.ts";

/**
 * A venue address must look like an address and come from published venue markup. It must never come from visitor
 * comments, forms, scripts, hidden text or legal footers. When unsure the reader returns nothing (a blank address is
 * safe; a private person's name or a form label stored as a street address is not).
 */

const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi;
const SA_POSTAL_END = /,?\s+\d{4}(?:\s+South Africa)?\s*$/i;
const NATION_END = /,\s*(?:England|Scotland|Wales|Northern Ireland|United Kingdom)\s*$/i;
const COUNTRY_TAIL = /^(?:[,\s]+(?:United Kingdom|UK|England|Scotland|Wales|Northern Ireland|GB|Great Britain))?/i;
const NOT_AN_ADDRESS = /\b(?:first name|last name|surname|sign up|subscribe|mailing list|newsletter|enter your|submit|your (?:name|email|comment)|leave a (?:reply|comment)|posted by|says:|reply|comments?|opening (?:hours|times)|box office|mon(?:day)?\s*[-–]|am\s*[-–]|pm\b|cookie|privacy|terms|copyright|all rights|registered (?:office|address|in)|company (?:no|number)|charity|vat\b|©)/i;
/** Containers whose text is visitor-supplied or machine-facing, so never a venue's own published address. */
const EXCLUDED_TAGS = new Set(["form", "textarea", "select", "option", "input", "button", "script", "style", "template", "noscript", "title", "meta", "link", "iframe", "svg", "blockquote", "q"]);
// Class and id names are read by word ("comment__body", "commentBody", "wp-block-latest-comments", "google-reviews",
// "testimonial__quote", "elementor-widget-testimonial"). A wrapper that only mentions the word ("review-page",
// "comments-closed", "newsletter-popup-enabled") is not a visitor-text container, and neither is any element that
// holds the page's main content (the h1 or a main). A footer does not count: WordPress puts <footer class="comment-meta"> inside every comment.
const TRIGGER_PART = /^(?:comments?|reviews?|testimonials?|feedback|guestbook|respond|replies|reply|disqus|ratings?)$/;
const NEUTRAL_PART = /^(?:page|closed|disabled|off|no|archive)$/;
const WHOLE_TOKEN = /^(?:cookies?|newsletter|subscribe|widget-recent|recent-posts)$/i;
const nameParts = (token: string) => token.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const holdsMainContent = (element: DomElement) => element.tag === "main" || elements(element, (el) => el.tag === "h1" || el.tag === "main").length > 0;

/** A comment, review, testimonial, feedback or reply container (by name part or schema type) that does not hold the page's main content. */
export function visitorContainer(element: DomElement): boolean {
  if (element.tag === "html" || element.tag === "body" || element.tag === "main") return false;
  const marker = `${element.attrs.itemprop ?? ""} ${element.attrs.itemtype ?? ""}`;
  const tokens = `${element.attrs.id ?? ""} ${element.attrs.class ?? ""}`.split(/\s+/).filter(Boolean);
  const named = /\b(?:review|comment)\b|schema\.org\/(?:review|comment|usercomments)/i.test(marker) || tokens.some((token) => WHOLE_TOKEN.test(token)) ||
    tokens.some((token) => { const parts = nameParts(token); const triggered = parts.some((part) => TRIGGER_PART.test(part)); const isComment = parts.some((part) => /^comments?$/.test(part)); return triggered && !parts.some((part) => NEUTRAL_PART.test(part) || (part === "template" && !isComment)); });
  return named && !holdsMainContent(element);
}

export function excludedFromAddress(element: DomElement): boolean {
  if (EXCLUDED_TAGS.has(element.tag) || "hidden" in element.attrs || element.attrs["aria-hidden"] === "true") return true;
  return visitorContainer(element);
}

export function insideExcluded(element: DomElement): boolean {
  for (let node: DomElement | null = element; node; node = node.parent) if (excludedFromAddress(node)) return true;
  return false;
}

const BLOCKS = new Set(["div", "p", "li", "ul", "ol", "tr", "td", "th", "table", "section", "article", "address", "header", "footer", "main", "aside", "h1", "h2", "h3", "h4", "h5", "h6", "dt", "dd", "hr"]);

/** Page text with comments, forms, scripts, hidden text and comment sections removed. Block ends become separators. */
export function addressSourceText(root: DomElement, includeFooter = true): string {
  const parts: string[] = [];
  const visit = (node: DomNode) => {
    if (node.type === "text") { parts.push(decodeHtml(node.text)); return; }
    if (excludedFromAddress(node) || (!includeFooter && node.tag === "footer")) return;
    if (node.tag === "br") { parts.push(", "); return; }
    const block = BLOCKS.has(node.tag);
    if (block) parts.push(" \n ");
    for (const child of node.children) visit(child);
    // Spans inside an address are its lines ("<span>1 High Street</span><span>Leeds</span>"): keep them apart.
    if (node.tag === "span" && node.parent && (node.parent.tag === "address" || /\baddress\b/i.test(node.parent.attrs.class ?? ""))) parts.push(", ");
    if (block) parts.push(" \n ");
  };
  visit(root);
  return parts.join("").replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n");
}

/**
 * Normalise and vet one address candidate. Returns null when it is not clearly an address.
 * - cut at the first postcode (plus an optional country word), so appended form or hours text is dropped;
 * - remove an "Address:" label and a leading phone number or bullet;
 * - because the cut is at the first postcode, an address repeated after it is dropped;
 * - require a UK postcode (or, for non-UK venues, a trailing four-digit code) unless the source is structured data;
 * - refuse form, comment, hours and legal-footer text, and prose-length segments.
 */
const PHONE_INSIDE = /(?:\+\s?44|\(?0\d{2,4}\)?)[\s-]?\d{3,4}[\s-]?\d{3,4}\b/;
const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** First-person, conversational or authorship wording: a visitor's sentence or a byline, never a venue's published address. */
const PERSONAL = /(?:\bI\b|\bI['’](?:m|ve|d|ll)\b|\b(?:my|me|we|we['’]re|our|ours|you|your|yours|please|hello|dear|thanks|thank you|written by|posted by|submitted by|regards)\b|^\s*hi\b)/;
/** A job title or byline role: the text names a person, not a place. */
const ROLE_WORD = /\b(?:editor|writer|author|journalist|reporter|correspondent|contributor|reviewer|photographer|columnist|blogger|founder|owner|manager|director|producer|presenter|by)\b/i;
const CONTACT_CTA = /\b(?:get in touch|email us|e-mail us|call us|ring us|contact us|find us|send us|follow us|click here|read more)\b/i;
const PHONE_NUMBER = /(?:\+\s?\d{1,3}[\s-]?\(?0?\)?|\(?0)\d{2,4}\)?[\s-]?\d{3,4}[\s-]?\d{3,4}\b/;
const CONTACT_TOKEN = new RegExp(`(?:[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+|${PHONE_NUMBER.source}|\\b(?:get in touch|email us|e-mail us|call us|ring us|contact us|find us|get directions|view in maps|message send|send us)\\b)`, "gi");
/** Wording that makes the text a visitor, byline or company line: if the part cut away holds any, the whole text is refused. */
const REFUSE_IF_CUT = /\b(?:says?|said|wrote|posted|written|comments?|repl(?:y|ies)|registered|company|charity|vat|opening|hours)\b/i;
const STREET_WORD = /\b(?:street|st|road|rd|lane|ln|avenue|ave|square|place|drive|close|way|green|hill|park|court|row|terrace|gardens|mews|esplanade|crescent|parade|walk|yard|mill|mills|hall|house|centre|center|quay|wharf|bridge|market|promenade|broadway|boulevard|arcade|gate|rise|view|fields?|common|circus|embankment|wynd|brae|street\.)\b/i;

/**
 * Only real structured data (JSON-LD or microdata PostalAddress) may pass `structured: true`; the text of an <address>
 * tag or a class="address" element is visible page text and must pass the postcode test like any other text.
 */
export function vetAddress(raw: string | null | undefined, options: { structured?: boolean; numberedStreet?: boolean; venueName?: string; stripVenueName?: boolean } = {}): string | null {
  if (!raw) return null;
  let text = raw.replace(/[•·|]/g, ", ").replace(/\s+/g, " ").trim();
  text = text.replace(/^(?:(?:physical|street|postal|our|venue)\s+)?address\s*(?:is\s+|[:\-–]\s*)?/i, "").replace(/^(?:is|at|:)\s+/i, "");
  text = text.replace(new RegExp(String.raw`^(?:tel(?:ephone)?|phone|call)?\s*[:.]?\s*${PHONE_NUMBER.source}\s*,?\s*`, "i"), "");
  // Contact furniture before the address ("* Get in Touch 01584 878 141 admin@x.test Assembly Rooms, 1 Mill Street ...",
  // "564 email us Carnegie Drive ...", "get directions 42 Jamaica Street ..."): keep only what follows the last such token.
  UK_POSTCODE.lastIndex = 0;
  const firstPostcode = UK_POSTCODE.exec(text);
  const limit = firstPostcode ? firstPostcode.index : text.length;
  let afterContact = 0;
  for (const token of text.slice(0, limit).matchAll(CONTACT_TOKEN)) afterContact = Math.max(afterContact, (token.index ?? 0) + token[0].length);
  if (afterContact > 0) {
    // Only plain contact furniture may be cut: if the discarded part is personal, a comment, a byline or company wording, refuse it all.
    const cut0 = text.slice(0, afterContact).replace(CONTACT_TOKEN, " ");
    if (!options.structured && (PERSONAL.test(cut0) || REFUSE_IF_CUT.test(cut0))) return null;
    text = text.slice(afterContact).replace(/^[\s,:;.\-–*]+/, "");
  }
  UK_POSTCODE.lastIndex = 0;
  const first = UK_POSTCODE.exec(text);
  if (first) {
    // "to find us or send us donuts : 77-79 Commercial Rd, Town AB1 2CD": only what follows the last colon is the address.
    const colon = text.lastIndexOf(":", first.index);
    if (colon > 0 && /\d|[A-Z]/.test(text.slice(colon + 1, first.index))) { text = text.slice(colon + 1).trim(); UK_POSTCODE.lastIndex = 0; }
  }
  UK_POSTCODE.lastIndex = 0;
  const cut = UK_POSTCODE.exec(text);
  if (cut) {
    const end = cut.index + cut[0].length;
    const tail = COUNTRY_TAIL.exec(text.slice(end))?.[0] ?? "";
    text = text.slice(0, end + tail.length);
  } else if (!options.structured && !SA_POSTAL_END.test(text) && !NATION_END.test(text)
    // The text of a real <address> tag may omit the postcode only when it is a numbered street plus a town ("1 High Street, London").
    && !(options.numberedStreet && /^\d{1,5}[a-z]?(?:\s*[-–]\s*\d{1,5})?\s+[^,]{2,50},\s*[^,]{2,40}$/i.test(text) && STREET_WORD.test(text))) return null;
  text = text.replace(/\s*,\s*(?:,\s*)+/g, ", ").replace(/^[,\s]+|[,\s]+$/g, "");
  // The venue's own name is not part of the street address ("Venue Name, 12 High Street, Town, AB1 2CD").
  // Off by default: identity verification reads the venue name inside the stored address (same-sector footer address),
  // so stripping it here would break verification. Callers that only display an address may opt in.
  if (options.venueName && options.stripVenueName) {
    const parts = text.split(",").map((part) => part.trim());
    const lead = squash(parts[0] ?? ""), venue = squash(options.venueName);
    if (parts.length >= 3 && lead.length >= 4 && (venue === lead || venue.startsWith(`${lead} `) || lead.startsWith(`${venue} `)) && !/^\d/.test(parts[0]!)) text = parts.slice(1).join(", ");
  }
  // First-person or conversational wording, checked on the candidate itself (after the postcode cut drops trailing form text).
  if (!options.structured && PERSONAL.test(text)) return null;
  if (text.length < 8 || text.length > 200 || NOT_AN_ADDRESS.test(text) || /@|https?:|www\./i.test(text) || PHONE_INSIDE.test(text.replace(UK_POSTCODE, " "))) return null;
  const segments = text.replace(UK_POSTCODE, "").split(",").map((part) => part.trim()).filter(Boolean);
  if (!segments.length || segments.length > 8 || segments.some((part) => part.length > 70 || part.split(/\s+/).length > 11)) return null;
  if (!/[a-z]{3}/i.test(text)) return null;
  if (!options.structured) {
    // An address starts with a number or a capitalised name, never mid-sentence lowercase prose.
    if (/^[a-z]/.test(text) && !/^(?:the|st|mc|de|van|von|la|le)\b/.test(text)) return null;
    // It must name a street or place: a number, a street word, or at least three parts.
    const before = text.replace(UK_POSTCODE, "").replace(NATION_END, "");
    if (ROLE_WORD.test(before)) return null;
    const wordCount = before.split(/[\s,]+/).filter(Boolean).length;
    if (!(/\d/.test(before) || STREET_WORD.test(before) || before.split(",").filter((part) => part.trim()).length >= 2 || wordCount >= 3)) return null;
    if (CONTACT_CTA.test(text)) return null;
  }
  return text;
}

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const escapeAttr = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/**
 * The page with visitor containers (comments, reviews, testimonials, replies) removed, as HTML. Forms, scripts and
 * the rest stay, because other readers still need them. A page with no visitor container is returned unchanged,
 * byte for byte.
 */
export function withoutVisitorText(html: string): string {
  if (!/comment|review|testimonial|feedback|guestbook|respond|repl(?:y|ies)|disqus|rating/i.test(html)) return html;
  const root = parseHtml(html);
  if (!elements(root, visitorContainer).length) return html;
  const out: string[] = [];
  const visit = (node: DomNode) => {
    if (node.type === "text") { out.push(node.text); return; }
    if (visitorContainer(node)) return;
    const attrs = Object.entries(node.attrs).map(([key, value]) => ` ${key}="${escapeAttr(value)}"`).join("");
    out.push(`<${node.tag}${attrs}>`);
    if (VOID_TAGS.has(node.tag)) return;
    for (const child of node.children) visit(child);
    out.push(`</${node.tag}>`);
  };
  for (const child of root.children) visit(child);
  return out.join("");
}

/** Contact furniture that ends a facility fact: it is where the facility text stops and the page's contact block starts. */
const FACT_STOP = /(?:[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?:\+\d|\b0\d)[\d ()-]{7,}\d|\b(?:find us|call us|ring us|email us|e-mail us|contact us|get in touch|find out more|learn more|read more|get directions|view in maps)\b|\b(?:address|tel|telephone|phone|email)\s*:)/i;
/** A UK postcode: upper case only, with the letters a real incode can end in (C, I, K, M, O and V never do). */
const FACT_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[ABD-HJLNP-UW-Z]{2}\b/;
const TRANSPORT_WORD = /\b(?:station|stop|tram|train|trains|tube|underground|bus(?:es)?|route|routes|minutes?|mins?|walk|metro|rail|coach|taxi|links?|line|lines|dlr|ferry|pier|airport|overground|miles?|metres?|services?|[A-Z]{1,2}\d{1,3})\b/i;
const PROVIDER_WORD = /\b(?:traveline|arriva|stagecoach|first(?: bus)?|national express|council|tfl|call|phone|tel|on|helpline|enquiries|info|information)\b/gi;
const DANGLING = /[\s,;:|\-–/]*\b(?:please|for|to|or|and|by|at|on|via)$/i;
const REFUSAL = /^\s*(?:no\b|not\b|sorry|unfortunately|sadly|unavailable|none\b|n\/a)/i;

/**
 * A facility fact's text stops at contact furniture (find us, call us, an email, a phone number, a postcode). A
 * question answered with a refusal ("On-site parking? No, sorry") records no positive fact; a question answered
 * with something else keeps its answer. Returns null when what is left is not a fact: "public transport" followed
 * only by a phone list or a provider name states nothing about transport.
 */
export function trimFactText(field: string, statement: string): string | null {
  let text = statement;
  const stops = [FACT_STOP.exec(text)?.index, FACT_POSTCODE.exec(text)?.index].filter((index): index is number => index !== undefined);
  if (stops.length) {
    const cut = Math.min(...stops);
    if (cut === 0) return null;
    text = text.slice(0, cut);
  }
  const mark = /[?!]/.exec(text);
  if (mark && REFUSAL.test(text.slice((mark.index ?? 0) + 1))) return null;
  text = text.replace(/[\s,;:|\-–/?!]+$/, "").trim();
  for (let previous = ""; previous !== text;) { previous = text; text = text.replace(DANGLING, "").replace(/[\s,;:|\-–/]+$/, "").trim(); }
  if (!text) return null;
  if (field === "publicTransport") {
    const rest = text.replace(/^public transport(?:ation)?\b/i, "").replace(PROVIDER_WORD, " ").replace(/[^A-Za-z0-9 ]+/g, " ").trim();
    if (!rest || !TRANSPORT_WORD.test(rest)) return null;
  }
  return text;
}