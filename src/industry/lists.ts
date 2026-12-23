// Reads repeated lists (cards, list items, headed blocks) on a page whose address says what the list is:
// a roster, a line-up or a releases page. A listed name asserts no relationship: it only says "this page
// lists this". Whether the site's organisation manages, books or releases the name is decided elsewhere,
// and only from a stated role. When unsure the reader returns nothing.
import { elements, parseHtml, precedingHeading, textContent, type DomElement } from "../nexus/source-discovery/dom.ts";

export type ListKind = "roster" | "lineup" | "releases";
export type ListedName = { kind: ListKind; name: string; url: string | null; sourceUrl: string };

export const MAX_LISTED_NAMES = 500;
// Fewer repeats than this is as likely a few teaser cards or buttons as a list.
const MIN_ITEMS = 4;

const PATHS: Array<[ListKind, RegExp]> = [
  ["roster", /^(?:(?:our|the)-)?(?:roster|artists?|acts|clients|talent)(?:-roster)?$/i],
  ["lineup", /^(?:line-?up|(?:festival|20\d\d)-line-?up|line-?up-20\d\d)$/i],
  ["releases", /^(?:(?:our-|latest-)?releases|discography|catalogue|catalog)$/i],
];

/** The list a page's address announces, from any one path segment ("/our-artists/", "/line-up/friday"). */
export function listPageKind(url: string): ListKind | null {
  let segments: string[];
  try { segments = new URL(url).pathname.split("/").filter(Boolean); } catch { return null; }
  // A single item's own page under a list ("/artists/some-act") lists other things, not the list.
  if (segments.length > 1 && segments.slice(0, -1).some((part) => PATHS.some(([, re]) => re.test(part)))) {
    const last = segments[segments.length - 1]!;
    if (!/^(?:\d{1,3}|[a-z]|a-z|all|current|20\d\d|friday|saturday|sunday)$/i.test(last)) return null;
  }
  for (const segment of segments) for (const [kind, re] of PATHS) if (re.test(segment.replace(/\.(?:html?|php|aspx)$/i, ""))) return kind;
  return null;
}

// Controls and drawings repeat like lists too: filter buttons, drop-down options and icon sprites are not names.
const CHROME_TAGS = new Set(["nav", "header", "footer", "aside", "form", "select", "option", "label", "button", "svg", "script", "style", "template", "noscript", "head"]);
const CHROME_HINT = /\b(?:nav|navbar|menu|breadcrumbs?|footer|cookie\w*|agents?[-_ ]?list|staff|team|accessibility|a11y|toolbar|filters?|facets?|social|share|sidebar|widget|pagination|sponsors?|partners?)\b|(?:^|[-_ ])(?:nav|menu)(?:[-_ ]|$)/i;
const OTHER_SECTION = /\b(?:sponsors?|partners?|supported by|news|blog|latest (?:news|stories|posts)|you may also|related|follow us|our team|meet the team|staff)\b|^contact\b/i;
// People who work for the organisation are not its acts, whatever the page is called.
const PEOPLE_SECTION = /^(?:(?:our|the|meet(?: the| our)?)\s+)?(?:(?:booking )?agents?|team|staff|contacts?|people|management team)\b|\b(?:team|contacts?)$/i;
const JOB_TITLE = /\b(?:agent|booker|bookings|manager|director|assistant|co-?ordinator|founder|owner|partner|head of|publicist|accounts|accountant|administrator|executive|intern|associate|ceo|md)\b/i;
const CONTACT_DETAIL = /[\w.+-]+@[\w-]+\.\w|(?:\+?\d[\s().-]*){9,}/;
const NOT_A_NAME = /^(?:home|about(?: us)?|contact(?: us)?|news|blog|shop|store|events?|tickets?|buy(?: now| tickets)?|book(?: now)?|read more|learn more|find out more|more info|view(?: all| profile| artist| release)?|see (?:all|more)|load more|next|previous|back|listen(?: now)?|watch|play|follow|subscribe|sign up|log ?in|menu|search|privacy(?: policy)?|terms|cookies?|roster|artists?|our artists|clients|releases|discography|catalogue|line-?up|tour dates|gallery|videos?|music|press|merch|facebook|instagram|twitter|x|youtube|spotify|tiktok|soundcloud|bandcamp|apple music|all|a-z|various artists|tba|tbc|and more|more (?:acts )?(?:tba|soon|to be announced))$/i;
const DATE_ONLY = /^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*[ ,]*)?\d{1,2}(?:st|nd|rd|th)?[ ./-](?:\d{1,2}|[a-z]{3,9})(?:[ ./-]\d{2,4})?$|^(?:19|20)\d\d$|^(?:friday|saturday|sunday)$/i;
const SOCIAL_HOST = /(?:^|\.)(?:instagram|facebook|twitter|x|tiktok|youtube)\.com$/i;

function inChrome(element: DomElement): boolean {
  for (let node: DomElement | null = element; node; node = node.parent) {
    if (CHROME_TAGS.has(node.tag)) return true;
    if (node.tag !== "body" && node.tag !== "html" && CHROME_HINT.test(`${node.attrs.class ?? ""} ${node.attrs.id ?? ""} ${node.attrs.role ?? ""}`)) return true;
  }
  return false;
}

function plausibleName(value: string): boolean {
  const name = value.trim();
  if (name.length < 2 || name.length > 60 || !/[\p{L}\p{N}]/u.test(name)) return false;
  if (name.split(/\s+/).length > 6) return false;
  if (/[@]|https?:|www\./i.test(name) || /(?:\+?\d[\s().-]*){7,}/.test(name)) return false;
  if (/[?:]$|\.\s+\S|…$/.test(name)) return false;
  return !NOT_A_NAME.test(name) && !DATE_ONLY.test(name);
}

// Accented letters written as named entities ("&ograve;") that the page parser leaves as written.
const ACCENTS: Record<string, string> = { grave: "\u0300", acute: "\u0301", circ: "\u0302", tilde: "\u0303", uml: "\u0308", ring: "\u030a", cedil: "\u0327", caron: "\u030c" };
const tidy = (text: string) => text
  .replace(/&([a-z])(grave|acute|circ|tilde|uml|ring|cedil|caron);/gi, (_, letter: string, accent: string) => `${letter}${ACCENTS[accent.toLowerCase()]}`.normalize("NFC"))
  // A tour or stage note after an act is not part of its name.
  .replace(/\s*\([^()]*\b(?:tour|stage|set|dj set|solo)\b[^()]*\)\s*$/i, "")
  .replace(/\s+/g, " ").trim();

// An entry with its own e-mail, telephone number or job title is a person to contact. The title is looked for in the
// short text left beside the name, so a long act biography that mentions a manager is not read as one.
function isContactEntry(item: DomElement, name: string): boolean {
  if (elements(item, (e) => e.tag === "a" && /^(?:mailto|tel):/i.test(e.attrs.href ?? "")).length) return true;
  if (/^(?:mailto|tel):/i.test(item.attrs.href ?? "")) return true;
  const text = textContent(item);
  if (CONTACT_DETAIL.test(text)) return true;
  const beside = tidy(text).replace(name, " ").trim();
  return beside.length > 0 && beside.length <= 80 && JOB_TITLE.test(beside);
}

// One name for one item: its heading, else its link text, else its picture's description, else its own short text.
function itemName(item: DomElement): { name: string; href: string | null } | null {
  const links = elements(item, (e) => e.tag === "a" && Boolean(e.attrs.href));
  if (item.tag === "a" && item.attrs.href) links.unshift(item);
  const candidates = [
    ...elements(item, (e) => /^h[1-6]$/.test(e.tag)).map((e) => textContent(e)),
    ...links.map((e) => textContent(e)),
    ...elements(item, (e) => e.tag === "img").map((e) => (e.attrs.alt ?? "").replace(/\s+(?:photo|image|logo|artwork|cover)$/i, "").trim()),
    textContent(item),
  ];
  const name = candidates.map(tidy).find(plausibleName);
  return name ? { name, href: links[0]?.attrs.href ?? null } : null;
}

function resolved(href: string | null, base: string): string | null {
  if (!href || href.startsWith("#")) return null;
  try {
    const url = new URL(href, base);
    return (url.protocol === "https:" || url.protocol === "http:") && !SOCIAL_HOST.test(url.hostname) ? url.href : null;
  } catch { return null; }
}

// Cards of one list often carry their own tags as extra classes ("artist-item folk england"): the first class says what
// the element is.
const signature = (element: DomElement) => `${element.tag}.${(element.attrs.class ?? "").split(/\s+/).find((c) => c && !/\d|first|last|odd|even|active/i.test(c)) ?? ""}`;

// A page whose address says nothing may still say what it is in its one main heading ("Our artists"). Only an exact
// list heading counts: a headline that merely mentions artists or a line-up does not.
const HEADINGS: Array<[ListKind, RegExp]> = [
  ["roster", /^(?:our |the )?(?:roster|artists|acts|clients|artist roster)$/i],
  ["lineup", /^(?:(?:the |our |20\d\d |full )?line[- ]?up(?: 20\d\d)?)$/i],
  ["releases", /^(?:our |latest )?(?:releases|discography)$/i],
];
function headingKind(root: DomElement): ListKind | null {
  const main = elements(root, (e) => e.tag === "h1").map((e) => textContent(e).trim());
  if (main.length !== 1) return null;
  return HEADINGS.find(([, re]) => re.test(main[0]!))?.[0] ?? null;
}

export function readListedNames(document: { url: string; body?: string | null }): ListedName[] {
  if (!document.body) return [];
  const root = parseHtml(document.body);
  const kind = listPageKind(document.url) ?? headingKind(root);
  if (!kind) return [];
  const found = new Map<string, ListedName>();
  for (const container of [root, ...elements(root, () => true)]) {
    const groups = new Map<string, DomElement[]>();
    for (const child of container.children) {
      if (child.type !== "element" || CHROME_TAGS.has(child.tag)) continue;
      const key = signature(child);
      groups.set(key, [...(groups.get(key) ?? []), child]);
    }
    for (const group of groups.values()) {
      if (group.length < MIN_ITEMS || inChrome(group[0]!)) continue;
      // Paragraphs and headings of running text repeat too; they are a list only when each one is a link.
      if (/^(?:p|h[1-6]|br|span)$/.test(group[0]!.tag) && !group.every((item) => elements(item, (e) => e.tag === "a").length)) continue;
      const heading = precedingHeading(root, group[0]!);
      if (heading && OTHER_SECTION.test(textContent(heading))) continue;
      // A heading inside a filter panel or menu labels that control, not this list.
      if (heading && !inChrome(heading) && PEOPLE_SECTION.test(textContent(heading).trim())) continue;
      const items = group.map(itemName);
      const named = items.filter((item): item is NonNullable<typeof item> => Boolean(item));
      // Most members of a real list carry a name; layout rows and filter buttons mostly do not.
      if (named.length < MIN_ITEMS || named.length * 2 < group.length) continue;
      // Where any sizeable share of a group are contacts it is a staff list, and none of it is taken.
      const contacts = group.filter((item, i) => items[i] && isContactEntry(item, items[i]!.name)).length;
      if (contacts * 4 >= named.length) continue;
      const newsLinks = named.filter((item) => item.href && /\/(?:news|blog|posts?|articles?|20\d\d\/\d\d)\//i.test(item.href)).length;
      if (newsLinks * 2 >= named.length) continue;
      for (const item of named.filter((entry) => !isContactEntry(group[items.indexOf(entry)]!, entry.name))) {
        const key = item.name.toLowerCase();
        if (found.has(key)) continue;
        if (found.size >= MAX_LISTED_NAMES) return [...found.values()];
        found.set(key, { kind, name: item.name, url: resolved(item.href, document.url), sourceUrl: document.url });
      }
    }
  }
  return [...found.values()];
}
