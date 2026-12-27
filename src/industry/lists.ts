// Reads repeated lists (cards, list items, headed blocks) on a page whose address or one main heading says what the
// list is: a roster, a line-up or a releases page. A listed name asserts no relationship: it only says "this page
// lists this". Whether the site's organisation manages, books or releases the name is decided elsewhere, and only
// from a stated role.
//
// The one safe case is read: entries that link to their own page on the same site. When unsure the reader returns
// nothing. A page is untrusted input, so work is bounded and the whole read has a hard time limit.
//
// KNOWN LIMIT, accepted: a line-up, roster or release list whose entries do not link to pages of their own on the
// same site (plain text, or links only to other sites) is not read.
import vm from "node:vm";
import { elements, parseHtml, type DomElement, type DomNode } from "../nexus/source-discovery/dom.ts";
import { decodeHtml } from "../nexus/source-discovery/html.ts";

export type ListKind = "roster" | "lineup" | "releases";
export type ListedName = { kind: ListKind; name: string; url: string | null; sourceUrl: string };

export const MAX_LISTED_NAMES = 500;
/** Raise when the reading of list pages changes, so names read by an older reader can be found and checked again. */
export const LISTED_NAMES_VERSION = "listed-names@1";
// Fewer repeats than this is as likely a few teaser cards or buttons as a list.
const MIN_ITEMS = 4;
const MAX_GROUP = 1_500;
const MAX_BODY = 3_000_000;
// Nodes looked at across all entries of one page. A page that needs more is not a readable list.
const MAX_WORK = 600_000;
const MAX_TEXT = 300;
// Raw characters looked at before white space is collapsed: an indented page is mostly white space.
const MAX_RAW_TEXT = 20_000;
const squeeze = (text: string) => text.slice(0, MAX_RAW_TEXT).replace(/\s+/g, " ");
const MAX_ATTRIBUTE = 300;
// The longest one page may take. Real pages take milliseconds.
export const PAGE_TIME_LIMIT_MS = 1_500;
// A link to "/their-name" alone proves a page of its own only in a long list; a short strip of such links is a menu.
const MIN_FLAT_LIST = 10;

const PATHS: Array<[ListKind, RegExp]> = [
  ["roster", /^(?:(?:our|the)-)?(?:roster|artists?|acts|clients|talent)(?:-roster)?$/i],
  ["lineup", /^(?:line-?up|(?:festival|20\d\d)-line-?up|line-?up-20\d\d)$/i],
  ["releases", /^(?:(?:our-|latest-)?releases|discography|catalogue|catalog)$/i],
];

/** The list a page's address announces, from any one path segment ("/our-artists/", "/line-up/friday"). */
export function listPageKind(url: string): ListKind | null {
  let segments: string[];
  try { segments = new URL(url).pathname.split("/").filter(Boolean); } catch { return null; }
  // "/blog/catalogue" and "/for/artists" are about something else.
  if (segments.slice(0, -1).some((part) => /^(?:blog|news|latest|people|team|for|category|tag|genre|shop|store)$/i.test(part))) return null;
  // A single item's own page under a list ("/artists/some-act") lists other things, not the list.
  if (segments.length > 1 && segments.slice(0, -1).some((part) => PATHS.some(([, re]) => re.test(part)))) {
    const last = segments[segments.length - 1]!;
    if (!/^(?:\d{1,3}|[a-z]|a-z|all|current|20\d\d|friday|saturday|sunday)$/i.test(last)) return null;
  }
  for (const segment of segments) for (const [kind, re] of PATHS) if (re.test(segment.replace(/\.(?:html?|php|aspx)$/i, ""))) return kind;
  return null;
}

// The one main heading that names a list. A headline that merely mentions artists or a line-up does not.
const HEADINGS: Array<[ListKind, RegExp]> = [
  ["roster", /^(?:our |the )?(?:roster|artists|acts|clients|artist roster|dj roster)$/i],
  ["lineup", /^(?:(?:the |our |20\d\d |full )?line[- ]?up(?: 20\d\d)?)$/i],
  ["releases", /^(?:our |latest )?(?:releases|discography)$/i],
];
// Controls and drawings repeat like lists too: filter buttons, drop-down options and icon sprites are not names.
const CHROME_TAGS = new Set(["nav", "header", "footer", "aside", "form", "select", "option", "label", "button", "svg", "script", "style", "template", "noscript", "head"]);
const CHROME_HINT = /\b(?:nav|navbar|menu|breadcrumbs?|footer|cookie\w*|staff|team|accessibility|a11y|toolbar|filters?|facets?|social|share|pagination|sponsors?|partners?)\b|(?:^|[-_ ])(?:nav|menu)(?:[-_ ]|$)/i;
// A side panel is one that says so itself. Page builders wrap ordinary content in "…-widget" and "has-sidebar" classes.
const SIDE_PANEL = /^(?:sidebar|side-bar|side-panel|widget|widget-area)$/i;
const OTHER_SECTION = /\b(?:sponsors?|partners?|supported by|news|blog|latest (?:news|stories|posts)|you may also|related|follow us|our team|meet the team|staff)\b|^contact\b/i;
// People who work for the organisation are not its acts, whatever the page is called.
const PEOPLE_SECTION = /^(?:(?:our|the|meet(?: the| our)?)\s+)?(?:(?:booking )?agents?|team|staff|contacts?|people|management team)\b|\b(?:team|contacts?)$/i;
const JOB_TITLE = /\b(?:agent|booker|bookings|manager|director|assistant|co-?ordinator|founder|owner|partner|head of|publicist|accounts|accountant|administrator|executive|intern|associate|ceo|md)\b/i;
// Run on capped text only. Dates are removed before looking for a telephone number.
const DATE = /\b\d{1,2}[./-]\d{1,2}[./-](?:\d{4}|\d{2})\b/g;
const EMAIL = /[\w.+-]{1,64}@[\w-]{1,63}\.\w/;
const TELEPHONE = /(?:\+|(?<![\d./-])0)(?:[\s().-]{0,2}\d){9,14}/;
const NOT_A_NAME = /^(?:home|about(?: us)?|contact(?: us)?|news|blog|shop|store|events?|tickets?|buy(?: now| tickets)?|book(?: now)?|read more|learn more|find out more|more info|view(?: all| profile| artist| release)?|see (?:all|more)|load more|next|previous|back|listen(?: now)?|watch|play|follow|subscribe|sign up|log ?in|menu|search|privacy(?: policy)?|terms|cookies?|roster|artists?|our artists|clients|releases|discography|catalogue|line-?up|tour dates|gallery|videos?|music|press|merch|facebook|instagram|twitter|x|youtube|spotify|tiktok|soundcloud|bandcamp|apple music|all|a-z|various artists|tba|tbc|and more|more (?:acts )?(?:tba|soon|to be announced))$/i;
const DATE_ONLY = /^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*[ ,]*)?\d{1,2}(?:st|nd|rd|th)?[ ./-](?:\d{1,2}|[a-z]{3,9})(?:[ ./-]\d{2,4})?$|^(?:19|20)\d\d$|^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day)$|^\d{1,2}(?:[:.]\d{2})? ?(?:am|pm)$|^\d{1,2}[:.]\d{2}(?: ?[-\u2013] ?\d{1,2}[:.]\d{2})?$|^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]{0,6}\.? (?:\d{1,2}(?:st|nd|rd|th)?,? )?(?:19|20)\d\d$/i;
// A block of records for sale, news or dates is not a list of acts, whatever the page is called.
// Events, gigs, shows and the format words count only as the whole heading: "Events Bands" heads a list of acts.
export const NOT_ACT_SECTION = /^(?:(?:our|the|latest|new|recent|upcoming|all|featured)\s+)*(?:(?:releases?|discography|catalogue|out now|now available|shop|store|merch(?:andise)?|news)\b|(?:events|gigs|shows|singles|albums|eps|vinyl|records|tracks)\s*$)|^(?:our\s+)?new music$|\b(?:releases|discography)$/i;
export const NOT_ACT_PATH = /\/(?:releases?(?:[-_][a-z]+)?|albums?|singles?|tracks?|discography|catalogue|catalog|shop|store|merch|products?|news|blog|events?)(?:\/|$)/i;
// Addresses that are never an act's own page.
const NOT_OWN_PAGE = /^(?:genres?|category|categories|tag|tags|products?|shop|store|merch|tickets?|news|latest|blog|people|events?|about|about-us|contact|contact-us|team|staff|page|services?)$/i;
const LIST_SEGMENT = /^(?:artists?|our-artists|roster|acts?|talent|clients?|line-?up|releases?|music)$/i;

// Accented and Greek letters and common marks written as named codes that the page parser leaves as written.
const ACCENTS: Record<string, string> = { grave: "\u0300", acute: "\u0301", circ: "\u0302", tilde: "\u0303", uml: "\u0308", ring: "\u030a", cedil: "\u0327", caron: "\u030c" };
const GREEK = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta", "Theta", "Iota", "Kappa", "Lambda", "Mu", "Nu", "Xi", "Omicron", "Pi", "Rho", "", "Sigma", "Tau", "Upsilon", "Phi", "Chi", "Psi", "Omega"];
const NAMED: Record<string, string> = {
  amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">", nbsp: " ", ndash: "\u2013", mdash: "\u2014", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d",
  hellip: "\u2026", aelig: "\u00e6", AElig: "\u00c6", oslash: "\u00f8", Oslash: "\u00d8", szlig: "\u00df", eth: "\u00f0", thorn: "\u00fe", deg: "\u00b0", middot: "\u00b7",
  ...Object.fromEntries(GREEK.flatMap((letter, i) => letter ? [[letter, String.fromCharCode(0x391 + i)], [letter.toLowerCase(), String.fromCharCode(0x3b1 + i)]] : [])),
};
function decodeNames(text: string): string {
  return decodeHtml(text)
    .replace(/&([a-z])(grave|acute|circ|tilde|uml|ring|cedil|caron);/gi, (_, letter: string, accent: string) => `${letter}${ACCENTS[accent.toLowerCase()]}`.normalize("NFC"))
    .replace(/&([a-z]{2,8});/gi, (code, name: string) => NAMED[name] ?? code);
}

/** Capped, decoded, with a tour or stage note after an act removed. */
function tidy(text: string): string {
  const value = decodeNames(squeeze(text).trim().slice(0, MAX_TEXT)).replace(/\s+/g, " ").trim();
  const note = /\(([^()]{0,80})\)$/.exec(value);
  const bare = note && /\b(?:tour|stage|set|dj set|solo)\b/i.test(note[1]!) ? value.slice(0, note.index).trim() : value;
  // Control characters and half a surrogate pair cannot be stored.
  return bare.replace(/[\u0000-\u001f\u007f]|\p{Surrogate}/gu, "").trim();
}

// What a camera or a design tool calls a picture. It is never the name of anyone, wherever it is written.
const FILE_NAME = /\.(?:jpe?g|png|gif|webp|svg|heic|avif|tiff?|bmp)$|^(?:img|dsc[fn]?|dcim|pxl|mvimg)[-_ ]?\d|^(?:photo|image|picture|artboard|asset|layer|frame|screenshot|screen shot|whatsapp image)[-_ ]*\(?\d|^untitled(?: design)?(?:[-_ ]*\(?\d+\)?)?$/i;

// Names a camera, an editor or a web build gives a file: never an act. The lower-case asset rule is case-sensitive.
const CAMERA_NAME = /^(?:_mg[-_ ]?\d|(?:press|promo)[-_ ]*(?:shot|photo|image|pic)(?:[-_ ]*\(?\d+\)?)?$|final[-_ ]?v?\d+$)|_(?:v\d+|final)$/i;
const ASSET_NAME = /^(?=.*(?:^|[-_])(?:banner|header|hero|thumb(?:nail)?|slider?|bg|background|logo|final)(?:[-_]|$))[a-z0-9]+(?:[-_][a-z0-9]+)+$/;
const HASH_NAME = /^(?=[a-f0-9-]*\d)(?=[a-f0-9-]*[a-f])[a-f0-9-]{12,}$/i;

function plausibleName(value: string): boolean {
  if (CAMERA_NAME.test(value) || ASSET_NAME.test(value) || HASH_NAME.test(value)) return false;
  if (value.length < 2 || value.length > 60 || !/[\p{L}\p{N}]/u.test(value)) return false;
  if (value.split(" ").length > 6) return false;
  // A code left undecoded means the name is not known.
  if (/&#?\w+;/.test(value) || /[@]|https?:|www\./i.test(value) || /(?:\+?\d[\s().-]*){7,}/.test(value)) return false;
  if (/[?:]$|\.\s+\S|…|\.\.\./.test(value)) return false;
  return !NOT_A_NAME.test(value) && !DATE_ONLY.test(value) && !FILE_NAME.test(value);
}

type Entry = { headings: string[]; links: Array<{ href: string; text: string; labels: string[] }>; images: string[]; text: string; contactLink: boolean };
type Budget = { left: number };

/** The first few hundred characters of visible text under a node. */
function shortText(node: DomNode, budget: Budget): string {
  let out = "";
  // White space is collapsed as the text is gathered, so the limit counts only what a reader sees.
  const add = (text: string) => { const next = squeeze(text); out += !out || out.endsWith(" ") ? next.replace(/^ /, "") : next; };
  const visit = (part: DomNode) => {
    if (out.length > MAX_TEXT || budget.left <= 0) return;
    budget.left -= 1;
    if (part.type === "text") { add(part.text); return; }
    if (["script", "style", "template", "noscript"].includes(part.tag) || "hidden" in part.attrs || part.attrs["aria-hidden"] === "true") return;
    add(" ");
    for (const child of part.children) visit(child);
    add(" ");
  };
  visit(node);
  return out.slice(0, MAX_TEXT).trim();
}

/** One bounded walk over an entry. */
function scan(item: DomElement, budget: Budget): Entry {
  const entry: Entry = { headings: [], links: [], images: [], text: "", contactLink: false };
  const short = (node: DomNode) => shortText(node, budget);
  const visit = (node: DomElement, depth: number) => {
    if (budget.left <= 0 || depth > 40) return;
    budget.left -= 1;
    if (/^h[1-6]$/.test(node.tag)) entry.headings.push(short(node));
    if (node.tag === "img" && node.attrs.alt) entry.images.push(squeeze(node.attrs.alt).trim().slice(0, MAX_TEXT));
    if (node.tag === "a" && node.attrs.href) {
      const href = node.attrs.href.slice(0, 2_000);
      if (/^(?:mailto|tel):/i.test(href)) entry.contactLink = true;
      else entry.links.push({ href, text: short(node), labels: [node.attrs.title, node.attrs["aria-label"]].filter((v): v is string => Boolean(v)) });
    }
    for (const child of node.children) if (child.type === "element") visit(child, depth + 1);
  };
  visit(item, 0);
  entry.text = short(item);
  return entry;
}

// A stage or room heading over its own acts is a subheading, not an act.
function isSubheading(item: { name: string; entry: Entry }, page: URL): boolean {
  if (!/\b(?:stage|tent|arena|room)(?: \d{1,2})?$/i.test(item.name)) return false;
  return new Set(item.entry.links.map((link) => resolved(link.href, page.href)?.href).filter(Boolean)).size > 1;
}

// One name for one entry: its heading, else its link text, else its own short text. A picture's description is never
// enough by itself: it counts only when the entry's own link address spells the same name.
// A name the page cuts short is taken in full from the entry's own title, label or picture text, or not at all.
function entryName(item: DomElement, entry: Entry): string | null {
  const full = [item.attrs.title, item.attrs["aria-label"], ...entry.links.flatMap((link) => link.labels), ...entry.images].filter((v): v is string => Boolean(v)).map(tidy);
  const linked = new Set(entry.links.map((link) => slug(lastPart(link.href).replace(/\.(?:html?|php|aspx?)$/i, ""))).filter((part) => part.length > 1));
  const pictured = entry.images.map((alt) => tidy(alt.trim().replace(/ (?:photo|image|logo|artwork|cover)$/i, ""))).filter((name) => linked.has(slug(name)));
  const candidates = [...[...entry.headings, ...entry.links.map((link) => link.text)].map(tidy), ...pictured, tidy(entry.text)];
  for (const candidate of candidates) {
    const cut = /(?:…|\.\.\.)$/.exec(candidate);
    if (!cut) { if (plausibleName(candidate)) return candidate; continue; }
    const start = candidate.slice(0, cut.index).trim().toLowerCase();
    if (!start) continue;
    return full.find((value) => value.toLowerCase().startsWith(start) && plausibleName(value)) ?? null;
  }
  return null;
}

// An entry with its own e-mail, telephone number or job title is a person to contact. The title is looked for in the
// short text left beside the name, so a long act biography that mentions a manager is not read as one.
function isContactEntry(entry: Entry, name: string): boolean {
  if (entry.contactLink) return true;
  const text = entry.text.replace(DATE, " ");
  if (EMAIL.test(text) || TELEPHONE.test(text)) return true;
  const beside = tidy(entry.text).replace(name, " ").trim();
  return beside.length > 0 && beside.length <= 80 && JOB_TITLE.test(beside);
}

function resolved(href: string | null, base: string): URL | null {
  if (!href || href.startsWith("#")) return null;
  try {
    const url = new URL(href, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch { return null; }
}

const slug = (value: string) => value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, "and").replace(/[^\p{L}\p{N}]/gu, "");
const hostOf = (url: URL) => url.hostname.replace(/^www\./, "");
/** The last part of a link's address, as written words. */
function lastPart(href: string): string {
  const part = href.split(/[?#]/)[0]!.split("/").filter(Boolean).at(-1) ?? "";
  try { return decodeURIComponent(part); } catch { return part; }
}

/** Does this link open the entry's own page on the same site? */
function opensOwnPage(url: URL, page: URL, name: string, groupSize: number): boolean {
  if (hostOf(url) !== hostOf(page) || url.pathname === page.pathname) return false;
  const parts = url.pathname.split("/").filter(Boolean);
  if (!parts.length || parts.some((part) => NOT_OWN_PAGE.test(part))) return false;
  if (parts.slice(0, -1).some((part) => LIST_SEGMENT.test(part))) return true;
  let last = parts.at(-1)!;
  try { last = decodeURIComponent(last); } catch { /* keep as written */ }
  return slug(last) === slug(name) && slug(name).length > 1 && (parts.length > 1 || groupSize >= MIN_FLAT_LIST);
}

const capped = (value: string | undefined) => (value ?? "").slice(0, MAX_ATTRIBUTE);

/** Is the element part of the site's menus, controls or side panels? Worked out once for each element. */
function chromeCheck(): (element: DomElement) => boolean {
  const known = new Map<DomElement, boolean>();
  const own = (node: DomElement) => {
    if (CHROME_TAGS.has(node.tag)) return true;
    if (node.tag === "body" || node.tag === "html") return false;
    const className = capped(node.attrs.class), id = capped(node.attrs.id), role = capped(node.attrs.role);
    return CHROME_HINT.test(`${className} ${id} ${role}`) || role === "complementary" || SIDE_PANEL.test(id) || className.split(/\s+/).some((c) => SIDE_PANEL.test(c));
  };
  const check = (node: DomElement): boolean => {
    let result = known.get(node);
    if (result === undefined) known.set(node, result = own(node) || (node.parent ? check(node.parent) : false));
    return result;
  };
  return check;
}
// Cards of one list often carry their own tags as extra classes ("artist-item folk england"): the first class says what
// the element is.
const signature = (element: DomElement) => `${element.tag}.${capped(element.attrs.class).split(/\s+/).find((c) => c && !/\d|first|last|odd|even|active/i.test(c)) ?? ""}`;

/** The nearest h1-h4 before each element, found in one pass. Only a heading in the site's own menus is passed over. */
function headingsBefore(root: DomElement): Map<DomElement, DomElement> {
  const before = new Map<DomElement, DomElement>();
  let current: DomElement | null = null;
  const visit = (node: DomElement, inMenu: boolean) => {
    if (current) before.set(node, current);
    // A class on the page body describes the page, not a menu: it must not switch the heading checks off.
    const menu = inMenu || node.tag === "nav" || (node.tag !== "body" && node.tag !== "html" && /\b(?:menu|filters?|facets?)\b/i.test(capped(node.attrs.class)));
    if (/^h[1-4]$/.test(node.tag) && !menu) current = node;
    for (const child of node.children) if (child.type === "element") visit(child, menu);
  };
  visit(root, false);
  return before;
}

let limiter: { context: vm.Context; script: vm.Script } | null = null;
/** Runs synchronous work with a hard time limit, which also stops a pattern part way through. */
export function withTimeLimit<T>(work: () => T, fallback: T, limitMs: number): T {
  limiter ??= { context: vm.createContext({}), script: new vm.Script("run()") };
  let result = fallback;
  limiter.context.run = () => { result = work(); };
  try { limiter.script.runInContext(limiter.context, { timeout: limitMs }); } catch (error) {
    if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
    return fallback;
  }
  return result;
}
export function readListedNames(document: { url: string; body?: string | null }, limitMs = PAGE_TIME_LIMIT_MS): ListedName[] {
  return withTimeLimit(() => readPage(document), [], limitMs);
}

/** All the pages of one job share one time limit. Once it is spent the remaining pages give no list. */
export const JOB_TIME_LIMIT_MS = 5_000;
export function readListedNamesFromPages(pages: Array<{ url: string; body?: string | null }>, now: () => number = Date.now, read = readListedNames): ListedName[] {
  const deadline = now() + JOB_TIME_LIMIT_MS;
  const found: ListedName[] = [];
  for (const page of pages) {
    const left = Math.floor(deadline - now());
    if (left < 1) break;
    found.push(...read(page, Math.min(left, PAGE_TIME_LIMIT_MS)));
  }
  return found;
}

function readPage(document: { url: string; body?: string | null }): ListedName[] {
  if (!document.body || document.body.length > MAX_BODY) return [];
  let page: URL;
  try { page = new URL(document.url); } catch { return []; }
  const root = parseHtml(document.body);
  const budget: Budget = { left: MAX_WORK };
  // Main headings are counted before any is read.
  const main = elements(root, (e) => e.tag === "h1");
  const title = main.length === 1 ? shortText(main[0]!, budget) : "";
  const kind = listPageKind(document.url) ?? HEADINGS.find(([, re]) => re.test(title))?.[0] ?? null;
  if (!kind) return [];
  const headings = headingsBefore(root);
  const headingText = new Map<DomElement, string>();
  const textOf = (heading: DomElement) => headingText.get(heading) ?? headingText.set(heading, shortText(heading, budget)).get(heading)!;
  const inChrome = chromeCheck();
  const found = new Map<string, ListedName>();
  for (const container of [root, ...elements(root, () => true)]) {
    const groups = new Map<string, DomElement[]>();
    for (const child of container.children) {
      if (child.type !== "element" || CHROME_TAGS.has(child.tag)) continue;
      const key = signature(child);
      const group = groups.get(key);
      if (group) group.push(child); else groups.set(key, [child]);
    }
    for (const group of groups.values()) {
      if (group.length < MIN_ITEMS || group.length > MAX_GROUP || inChrome(group[0]!)) continue;
      const heading = headings.get(group[0]!);
      const above = heading ? textOf(heading) : "";
      if (heading && OTHER_SECTION.test(above)) continue;
      if (heading && PEOPLE_SECTION.test(above)) continue;
      if (kind !== "releases" && heading && NOT_ACT_SECTION.test(above)) continue;
      const entries = group.map((item) => scan(item, budget));
      // Out of budget: the page was not fully read, so nothing from it is trusted.
      if (budget.left <= 0) return [];
      // Paragraphs and headings of running text repeat too; they are a list only when each one is a link.
      if (/^(?:p|h[1-6]|br|span)$/.test(group[0]!.tag) && !entries.every((entry, i) => entry.links.length || group[i]!.tag === "a")) continue;
      const named = group.flatMap((item, i) => {
        const name = entryName(item, entries[i]!);
        const href = item.tag === "a" ? item.attrs.href : entries[i]!.links[0]?.href;
        return name ? [{ name, href, entry: entries[i]! }] : [];
      });
      // Most members of a real list carry a name; layout rows and filter buttons mostly do not.
      if (named.length < MIN_ITEMS || named.length * 2 < group.length) continue;
      // Where any sizeable share of a group are contacts it is a staff list, and none of it is taken.
      const acts = named.filter((item) => !isContactEntry(item.entry, item.name));
      if ((named.length - acts.length) * 4 >= named.length) continue;
      // Most of the block must link to pages of their own, or it is not the list; and only those entries are taken.
      const ownPage = (item: (typeof named)[number]) => { const url = resolved(item.href ?? null, document.url); return Boolean(url) && opensOwnPage(url!, page, item.name, group.length) && !isSubheading(item, page); };
      if (named.filter(ownPage).length * 2 <= named.length) continue;
      const newsLinks = named.filter((item) => item.href && /\/(?:news|blog|posts?|articles?|20\d\d\/\d\d)\//i.test(item.href)).length;
      if (newsLinks * 2 >= named.length) continue;
      const sold = (item: (typeof named)[number]) => kind !== "releases" && item.entry.links.some((link) => NOT_ACT_PATH.test(resolved(link.href, document.url)?.pathname ?? ""));
      for (const item of acts.filter((item) => ownPage(item) && !sold(item))) {
        const key = item.name.toLowerCase();
        if (found.has(key)) continue;
        // One past the limit is kept, so that the caller can say the list was cut.
        if (found.size > MAX_LISTED_NAMES) return [...found.values()];
        const url = resolved(item.href ?? null, document.url);
        found.set(key, { kind, name: item.name, url: url!.href, sourceUrl: document.url });
      }
    }
  }
  return [...found.values()];
}
