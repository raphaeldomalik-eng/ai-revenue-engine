// Score AIRE venue enrichment against independently inspected official-website
// facts (UK-20 benchmark). Offline: it re-runs the current extractor over stored,
// hash-verified page bodies and never fetches.
// Usage:
//   node --experimental-strip-types scripts/uk20/website-truth-benchmark.ts \
//     <ground-truth.json> <receipt-dir> <out.json> [--targeted=<dir>] [--captured=<dir>]
// --captured=<dir> scores NN-captured.json crawl captures instead of the 20 Nov receipts.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractFromFetchedDocuments } from "../../src/nexus/source-discovery/crawler.ts";
import type { FetchedDocument } from "../../src/nexus/source-discovery/types.ts";
import { selectVenueProfile, type VenueProfile } from "../../src/nexus/source-discovery/venue/profile-synthesis.ts";
import { descriptiveSourcePage } from "./retained-handoff.ts";

/** The engine as it stood before this change: handoff rules, raw facts, extractor purposes. */
export function baselineProfile(documents: FetchedDocument[], ex: ReturnType<typeof extractFromFetchedDocuments>, venueName: string, recordedDescription: string | null): VenueProfile {
  const ok = (u: string) => descriptiveSourcePage(u, venueName);
  const generic = /^(?:spaces?|rooms?|venues?|our (?:spaces|rooms|venue)|the venue|hire|private hire)$/i;
  const spaces = ex.venueFacts.filter((f) => f.fieldName === "spaces" && typeof f.value === "string" && ok(f.sourceUrl) && !generic.test((f.value as string).trim()) && (f.value as string).trim().toLowerCase() !== venueName.toLowerCase()).map((f) => ({ name: (f.value as string).trim(), sourceUrl: f.sourceUrl }));
  const capacities = ex.venueFacts.filter((f) => f.fieldName === "capacity" && ok(f.sourceUrl)).map((f) => { const v = f.value as { space?: string | null; layout: string; count: number; statement: string }; return { space: v.space ?? null, layout: v.layout, count: v.count, statement: v.statement, sourceUrl: f.sourceUrl, level: (v.space ? "ROOM" : "VENUE") as "ROOM" | "VENUE" }; });
  const facts = ex.venueFacts.filter((f) => !["spaces", "capacity", "geo", "hireSuitability"].includes(f.fieldName) && typeof f.value === "string" && ok(f.sourceUrl)).map((f) => ({ field: f.fieldName, value: f.value as string, polarity: "POSITIVE" as const, quote: f.value as string, sourceUrl: f.sourceUrl }));
  const role = (p: string) => (p === "SALES_HIRE" ? "EVENTS_HIRE" : p === "BOX_OFFICE" ? "BOX_OFFICE" : p === "BOOKINGS" ? "TABLE_BOOKINGS" : "GENERAL") as VenueProfile["contacts"][number]["role"];
  const contacts = ex.publicContacts.filter((c) => c.type === "EMAIL" || c.type === "PHONE").map((c) => ({ type: c.type, value: c.value, role: role(c.purpose), context: "", sourceUrl: c.sourceUrl, offSite: false }));
  const images = ex.imageCandidates.filter((i) => i.likelyRole !== "LOGO").length;
  return { description: recordedDescription ? { text: recordedDescription, sources: [], method: "COMPOSED_FROM_STATED_FACTS" } : null, venueType: null, spaces, capacities, capacityConflicts: [], eventUses: [], facts, contacts, photos: { discovered: images, relevant: images, adequateSize: 0, rightsCleared: 0, rightsStated: 0 }, missing: [] };
}

type TruthSpace = { name: string; capacities: Record<string, number | string> };
type TruthContact = { type: string; value: string; purpose: string };
export type TruthVenue = {
  ordinal: number; name: string; held?: boolean; site: string; hirePages: string[]; description: string;
  spaces: TruthSpace[]; facilities: string[]; accessibility: string[]; parking: string[];
  contacts: TruthContact[]; photos: { venueImages: boolean }; documents: Array<{ label: string; url: string }>;
};

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const norm = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\bmeet ?up\b/g, "meetup").replace(/&/g, "and").replace(/[’']/g, "").replace(/\([^)]*\)/g, " ")
  .replace(/\b(?:the|room|suite)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
const urlKey = (u: string) => { try { const x = new URL(u); return `${x.host.replace(/^www\./, "")}${decodeURIComponent(x.pathname).replace(/\/+$/, "").toLowerCase()}`; } catch { return u; } };
const digits = (s: string) => s.replace(/\D/g, "").replace(/^44/, "0");
const ratio = (hit: number, of: number) => (of ? hit / of : null);

function numbersOf(v: number | string): number[] {
  return typeof v === "number" ? [v] : (String(v).match(/\d[\d,]*/g) ?? []).map((n) => Number(n.replace(/,/g, ""))).filter((n) => n >= 2);
}
// Names match when equal, or when the longer only adds generic qualifiers ("Main Theatre" ~ "Theatre",
// "Rowood Suite Room" ~ "Rowood Suite"). "Youth Theatre" is not "Theatre": "youth" is not a qualifier.
const QUALIFIERS = new Set(["main", "the", "room", "suite", "space", "area", "hall", "venue", "full", "whole", "exclusive", "hire", "private", "bar"]);
const sameSpace = (a: string, b: string) => {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (!long.includes(short)) return false;
  const shortWords = new Set(short.split(" "));
  return long.split(" ").filter((w) => !shortWords.has(w)).every((w) => QUALIFIERS.has(w));
};

const HIRE_PURPOSE = /hire|event|wedding|conferenc|occasion|function|venue booking|private|vip|room/i;
const FAMILY: Array<[string, RegExp, string[]]> = [
  ["catering", /cater|kitchen|food|menu|buffet|dining|chef/i, ["catering", "kitchen"]],
  ["bar", /\bbar|licen[cs]ed|drinks|beers?/i, ["bar"]],
  ["av", /\bav\b|audio|projector|screen|sound|pa system|\bpa\b|microphone|lighting|tvs?\b|dj/i, ["avProduction", "sound", "lighting"]],
  ["stage", /stage|dance floor|dressing/i, ["staging"]],
  ["wifi", /wi-?fi/i, ["wifi"]],
  ["parking", /parking|car park/i, ["parking"]],
  ["accessibility", /access|wheelchair|lift|step-free|induction loop|ramp|toilet/i, ["accessibility"]],
];
const NEGATIVE_PARKING = /\bno\b|limited|not|only|after \d|pre-?book|permit|clamp|nearby|short walk|blue badge/i;

export function scoreVenue(truth: TruthVenue, documents: FetchedDocument[], venueName: string, mode: "baseline" | "improved" = "improved", extra: { locality?: string | null; recordedDescription?: string | null } = {}) {
  const ex = extractFromFetchedDocuments(documents, ["IDENTITY", "PUBLIC_CONTACT", "VENUE_FACTS", "IMAGE_CANDIDATES"], venueName);
  const profile = mode === "baseline" ? baselineProfile(documents, ex, venueName, extra.recordedDescription ?? null) : selectVenueProfile(documents, ex, venueName, { locality: extra.locality ?? null });
  const fetched = new Set(documents.map((d) => urlKey(d.url)));
  const bodies = documents.map((d) => d.body ?? "").join("\n");

  // Discovery: the hire/room pages that exist on the official site.
  const hireHit = truth.hirePages.filter((u) => fetched.has(urlKey(u))).length;
  const docsKnown = truth.documents.filter((d) => /\.pdf|\.docx?/i.test(d.url));
  const docsLinked = docsKnown.filter((d) => fetched.has(urlKey(d.url)) || bodies.includes(new URL(d.url).pathname.split("/").pop()!)).length;

  // Spaces.
  const spaces = profile.spaces.map((s) => s.name);
  const truthSpaces = truth.spaces.map((s) => s.name);
  const spaceHit = truthSpaces.filter((t) => spaces.some((s) => sameSpace(s, t))).length;
  const spaceCorrect = spaces.filter((s) => truthSpaces.some((t) => sameSpace(s, t))).length;

  // Capacities: every published (space, figure) pair.
  const truthCaps = truth.spaces.flatMap((s) => Object.values(s.capacities).flatMap((v) => numbersOf(v).map((n) => ({ space: s.name, n }))));
  const caps = profile.capacities;
  const capHit = truthCaps.filter((t) => caps.some((c) => c.count === t.n && c.space && sameSpace(c.space, t.space))).length;
  const capCorrect = caps.filter((c) => truthCaps.some((t) => t.n === c.count && (c.space ? sameSpace(c.space, t.space) : truth.spaces.length <= 1))).length;

  // Facility families (venue facts + accessibility + parking).
  const truthText = [...truth.facilities, ...truth.accessibility, ...truth.parking];
  const truthFamilies = FAMILY.filter(([, re]) => truthText.some((t) => re.test(t))).map(([f]) => f);
  const got = new Set(profile.facts.map((f) => f.field));
  const familyHit = truthFamilies.filter((f) => FAMILY.find(([k]) => k === f)![2].some((field) => got.has(field))).length;
  const parkingTruthNegative = truth.parking.some((p) => NEGATIVE_PARKING.test(p));
  const parkingFact = profile.facts.find((f) => f.field === "parking");
  const parkingCorrect = parkingFact ? (!parkingTruthNegative || NEGATIVE_PARKING.test(parkingFact.value)) : null;
  const truncated = profile.facts.filter((f) => /\w$/.test(f.value) && !/[.!?)]$/.test(f.value) && f.value.length >= 80).length;

  // Contacts.
  const contacts = (ex.publicContacts ?? []).filter((c) => c.type === "EMAIL" || c.type === "PHONE");
  const truthDirect = truth.contacts.filter((c) => c.type === "email" || c.type === "phone");
  const found = (c: TruthContact) => contacts.find((x) => (c.type === "email" ? x.value.toLowerCase() === c.value.toLowerCase() : digits(x.value) === digits(c.value)));
  const contactHit = truthDirect.filter((c) => found(c)).length;
  const hireTruth = truthDirect.filter((c) => HIRE_PURPOSE.test(c.purpose));
  const hireFound = hireTruth.filter((c) => found(c)).length;
  const routed = profile.contacts.filter((c) => c.role === "EVENTS_HIRE");
  const roles = profile.contacts.map((c) => `${c.value}=${c.role}`);
  const routingCorrect = routed.length ? routed.filter((r) => hireTruth.some((h) => (h.type === "email" ? h.value.toLowerCase() === r.value.toLowerCase() : digits(h.value) === digits(r.value)))).length / routed.length : (hireTruth.length ? 0 : null);

  // Description and photos.
  const description = profile.description?.text ?? null;
  const promotional = description ? /!|sure to impress|no\.?\s?1|ultimate|best\b|unforgettable|you['’]?ll|we['’]?re|our\b/i.test(description) : false;
  const descriptionScore = description ? (promotional ? 0.5 : 1) : 0;
  const images = (ex.imageCandidates ?? []).filter((i) => i.likelyRole !== "LOGO").length;
  const photoScore = truth.photos.venueImages ? (images ? 1 : 0) : null;

  const completeness = [ratio(hireHit, truth.hirePages.length), ratio(spaceHit, truthSpaces.length), ratio(capHit, truthCaps.length),
    ratio(familyHit, truthFamilies.length), ratio(contactHit, truthDirect.length), ratio(hireFound, hireTruth.length), descriptionScore, photoScore,
    ratio(docsLinked, docsKnown.length)].filter((v): v is number => v !== null);
  const accuracy = [ratio(spaceCorrect, spaces.length), ratio(capCorrect, caps.length), parkingCorrect === null ? null : Number(parkingCorrect),
    routingCorrect, description ? (promotional ? 0.5 : 1) : null, profile.facts.length ? 1 - truncated / profile.facts.length : null]
    .filter((v): v is number => v !== null);
  const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) : null);

  return {
    ordinal: truth.ordinal, venue: truth.name, held: Boolean(truth.held), pagesRead: documents.length,
    discovery: { hirePages: truth.hirePages.length, hirePagesRead: hireHit, missedHirePages: truth.hirePages.filter((u) => !fetched.has(urlKey(u))), documents: docsKnown.length, documentsSeen: docsLinked },
    spaces: { truth: truthSpaces, extracted: spaces, recalled: spaceHit, correct: spaceCorrect },
    capacities: { truth: truthCaps.length, extracted: caps.map((c) => `${c.space ?? "(venue)"}:${c.layout}:${c.count}`), recalled: capHit, correct: capCorrect },
    facilities: { truthFamilies, extracted: profile.facts.map((f) => `${f.field}: ${f.value}`), recalled: familyHit, truncated, parkingCorrect },
    contacts: { truth: truthDirect.length, found: contactHit, hireTruth: hireTruth.length, hireFound, routed: routed.map((r) => r.value), roles, routingCorrect },
    description: { text: description, promotional, score: descriptionScore },
    photos: { images, ...profile.photos, score: photoScore },
    missingReasons: profile.missing,
    fields: scoreFields(truth, profile, mode),
    completeness: mean(completeness), accuracy: mean(accuracy),
  };
}

// ---------------------------------------------------------------------------------------------
// Per-field scoring (v2). Completeness = published items found correctly / published items.
// Accuracy = correct assertions / (correct + incorrect). "Missing" (published, not found) and
// "incorrect" (asserted, contradicted or unsupported by the site) are counted apart; assertions
// consistent with the site but outside the ground truth's scope are "unverified" and excluded.
// ---------------------------------------------------------------------------------------------
export type FieldName = "description" | "rooms" | "capacities" | "facilities" | "contacts" | "photos";
export type FieldScore = {
  available: number; found: number; missing: number; correct: number; incorrect: number; unverified: number;
  completeness: number | null; accuracy: number | null; incorrectItems: string[]; missingItems: string[];
};
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : null);
function field(available: number, found: number, correct: number, incorrectItems: string[], unverified: number, missingItems: string[]): FieldScore {
  return { available, found, missing: Math.max(0, available - found), correct, incorrect: incorrectItems.length, unverified,
    completeness: pct(found, available), accuracy: pct(correct, correct + incorrectItems.length), incorrectItems, missingItems };
}

/** Engine layouts each published layout word is compatible with ("guests", "venue" accept any). */
const LAYOUT_FAMILY: Array<[RegExp, string[]]> = [
  [/^(?:guests?|venue|capacity|people|meeting|meetings|total)$/, ["*"]],
  [/reception|standing/, ["standing"]], [/stalls|circle|seated at tables|seated|seats|workspace/, ["seated", "dinner"]],
  [/dinner dance|dinner|dining|banquet/, ["dinner", "seated"]], [/theatre|theater/, ["theatre", "seated"]],
  [/cabaret/, ["cabaret"]], [/boardroom/, ["boardroom"]], [/classroom/, ["classroom"]], [/u-?shape/, ["u-shape"]], [/buffet/, ["buffet", "standing"]],
];
function layoutCompatible(truthLayout: string, engineLayout: string) {
  if (engineLayout === "unspecified") return true;
  const family = LAYOUT_FAMILY.find(([re]) => re.test(truthLayout.toLowerCase()))?.[1] ?? ["*"];
  return family.includes("*") || family.includes(engineLayout);
}

function purposeRoles(purpose: string): Set<string> {
  const p = purpose.toLowerCase();
  const roles = new Set<string>();
  if (/hire|event|wedding|conferenc|occasion|function|venue booking|private|vip|group bookings|catering/.test(p)) roles.add("EVENTS_HIRE");
  if (/box office|ticket/.test(p)) roles.add("BOX_OFFICE");
  if (/table|reservation/.test(p)) roles.add("TABLE_BOOKINGS");
  if (/membership|technical|accommodation|bunkhouse|head office|finance|band/.test(p)) roles.add("OTHER_PURPOSE");
  if (/general|unstated|location|information|enquir|bookings?\b/.test(p) || !roles.size) roles.add("GENERAL");
  return roles;
}

const PROMOTIONAL = /!|sure to impress|no\.?\s?1|ultimate|best\b|unforgettable|you['’]?ll|we['’]?re|our\b/i;

export function scoreFields(truth: TruthVenue, profile: VenueProfile, mode: "baseline" | "improved"): Record<FieldName, FieldScore> {
  // Rooms. A duplicate of a room already listed is an output error.
  const truthRooms = truth.spaces.map((s) => s.name);
  const seen: string[] = [];
  let roomCorrect = 0; const roomWrong: string[] = [];
  for (const s of profile.spaces) {
    if (seen.some((x) => sameSpace(x, s.name) && norm(x) === norm(s.name))) { roomWrong.push(`${s.name} (duplicate)`); continue; }
    seen.push(s.name);
    if (truthRooms.some((t) => sameSpace(s.name, t))) roomCorrect += 1; else roomWrong.push(s.name);
  }
  const roomsFound = truthRooms.filter((t) => profile.spaces.some((s) => sameSpace(s.name, t)));
  const rooms = field(truthRooms.length, roomsFound.length, roomCorrect, roomWrong, 0, truthRooms.filter((t) => !roomsFound.includes(t)));

  // Capacities: (room, figure, layout). A figure inside a published range is correct but only endpoints count as available.
  type T = { space: string; n: number; layout: string; lo: number; hi: number };
  const truthCaps: T[] = truth.spaces.flatMap((s) => Object.entries(s.capacities).flatMap(([layout, v]) => {
    const ns = numbersOf(v); const lo = Math.min(...ns), hi = Math.max(...ns);
    return ns.map((n) => ({ space: s.name, n, layout, lo, hi }));
  }));
  const capFound = truthCaps.filter((t) => profile.capacities.some((c) => c.count === t.n && c.space && sameSpace(c.space, t.space) && layoutCompatible(t.layout, c.layout)));
  let capCorrect = 0; const capWrong: string[] = [];
  for (const c of profile.capacities) {
    const label = `${c.space ?? "(venue)"}:${c.layout}:${c.count}`;
    const ok = truthCaps.some((t) => (c.count === t.n || (t.lo < t.hi && c.count >= t.lo && c.count <= t.hi))
      && (c.space ? sameSpace(c.space, t.space) : truth.spaces.length <= 1 || t.layout === "venue") && layoutCompatible(t.layout, c.layout));
    if (ok) capCorrect += 1; else capWrong.push(label);
  }
  const capacities = field(truthCaps.length, capFound.length, capCorrect, capWrong, 0, truthCaps.filter((t) => !capFound.includes(t)).map((t) => `${t.space}:${t.layout}:${t.n}`));

  // Facilities: published families found; each asserted fact is correct (its family is published),
  // incorrect (contradicts a published negative/limited statement, or is a truncated fragment), or unverified.
  const truthText = [...truth.facilities, ...truth.accessibility, ...truth.parking];
  const truthFamilies = FAMILY.filter(([, re]) => truthText.some((t) => re.test(t))).map(([f]) => f);
  const familyOf = (fieldName: string) => FAMILY.find(([, , fields]) => fields.includes(fieldName))?.[0] ?? null;
  const parkingNegative = truth.parking.some((p) => NEGATIVE_PARKING.test(p));
  let factCorrect = 0, factUnverified = 0; const factWrong: string[] = [];
  for (const f of profile.facts) {
    const label = `${f.field}: ${f.value}`;
    const negative = f.polarity !== "POSITIVE" || NEGATIVE_PARKING.test(f.value);
    const truncatedFragment = /\w$/.test(f.value) && !/[.!?)]$/.test(f.value) && f.value.length >= 80;
    if (truncatedFragment) { factWrong.push(`${label} (truncated fragment)`); continue; }
    if (f.field === "parking" && truth.parking.length && parkingNegative && !negative) { factWrong.push(`${label} (site restricts parking)`); continue; }
    const fam = familyOf(f.field);
    if (fam && truthFamilies.includes(fam)) factCorrect += 1; else factUnverified += 1;
  }
  const familiesFound = truthFamilies.filter((fam) => FAMILY.find(([k]) => k === fam)![2].some((x) => profile.facts.some((f) => f.field === x)));
  const facilities = field(truthFamilies.length, familiesFound.length, factCorrect, factWrong, factUnverified, truthFamilies.filter((f) => !familiesFound.includes(f)));

  // Contacts: published email/phone found, with a role the site supports. A contact the site does not
  // publish as a hire contact but the engine routes to hire is incorrect; other roles outside the truth are unverified.
  const truthDirect = truth.contacts.filter((c) => c.type === "email" || c.type === "phone");
  const same = (t: TruthContact, value: string) => (t.type === "email" ? t.value.toLowerCase() === value.toLowerCase() : digits(t.value) === digits(value));
  let contactCorrect = 0, contactUnverified = 0; const contactWrong: string[] = []; const contactFound: TruthContact[] = [];
  for (const c of profile.contacts) {
    const t = truthDirect.find((x) => same(x, c.value));
    if (t) {
      if (!contactFound.includes(t)) contactFound.push(t);
      // A withheld (UNCLASSIFIED) role asserts no purpose: found, but outside accuracy.
      if (c.role === "UNCLASSIFIED") contactUnverified += 1;
      else if (purposeRoles(t.purpose).has(c.role)) contactCorrect += 1; else contactWrong.push(`${c.value}=${c.role} (site: ${t.purpose})`);
    } else if (c.role === "EVENTS_HIRE") contactWrong.push(`${c.value}=EVENTS_HIRE (not published as a hire contact)`);
    else contactUnverified += 1;
  }
  const contacts = field(truthDirect.length, contactFound.length, contactCorrect, contactWrong, contactUnverified, truthDirect.filter((t) => !contactFound.includes(t)).map((t) => `${t.value} (${t.purpose})`));

  // Description: one available item. Claims: the text itself (factual, not promotional), each room it names, each figure it gives.
  const text = profile.description?.text ?? null;
  let descCorrect = 0; const descWrong: string[] = [];
  if (text) {
    if (PROMOTIONAL.test(text)) descWrong.push("promotional wording"); else descCorrect += 1;
    if (mode === "improved") for (const s of profile.spaces) if (text.includes(s.name)) { if (truthRooms.some((t) => sameSpace(s.name, t))) descCorrect += 1; else descWrong.push(`names "${s.name}"`); }
    for (const m of text.matchAll(/up to ([\d,]+)/g)) {
      const n = Number(m[1]!.replace(/,/g, ""));
      if (truthCaps.some((t) => t.n === n || (n >= t.lo && n <= t.hi))) descCorrect += 1; else descWrong.push(`figure ${n}`);
    }
  }
  const description = field(1, text && !PROMOTIONAL.test(text) ? 1 : 0, descCorrect, descWrong, 0, text ? [] : ["description"]);

  // Photos: completeness = venue images found where the site has them. Accuracy covers the reuse-rights claim only:
  // an image marked reusable without rights evidence is incorrect. Image-level relevance is not labelled in the ground truth.
  const p = profile.photos;
  const photosAvailable = truth.photos.venueImages ? 1 : 0;
  const unevidencedReusable = p.rightsCleared > p.rightsStated ? ["image marked reusable without rights evidence"] : [];
  const photos = field(photosAvailable, photosAvailable && p.relevant > 0 ? 1 : 0, p.discovered ? 1 - unevidencedReusable.length : 0, unevidencedReusable, 0, photosAvailable && !p.relevant ? ["venue photographs"] : []);

  return { description, rooms, capacities, facilities, contacts, photos };
}

function verified(docs: FetchedDocument[], label: string) {
  // A PDF's sourceHash covers its raw bytes; its stored body is the extracted text, so only HTML bodies are re-hashed.
  for (const d of docs) if (d.kind !== "PDF" && sha(d.body) !== d.sourceHash) throw new Error(`BODY_HASH_MISMATCH:${label}:${d.url}`);
  return docs;
}

if (import.meta.url === `file:///${process.argv[1]!.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("website-truth-benchmark.ts")) {
  const argv = process.argv.slice(2);
  const opt = (k: string) => argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
  const [truthPath, receiptDir, outPath] = argv.filter((a) => !a.startsWith("--"));
  if (!truthPath || !receiptDir || !outPath) throw new Error("usage: <ground-truth.json> <receipt-dir> <out.json> [--targeted=dir] [--captured=dir]");
  const truth = JSON.parse(readFileSync(truthPath, "utf8")) as { venues: TruthVenue[] };
  // Verified additions (source URL + quote) are applied on top; ground-truth.json itself stays the preserved benchmark.
  const amendmentsPath = opt("amendments");
  const amendments = amendmentsPath ? (JSON.parse(readFileSync(amendmentsPath, "utf8")).amendments as Array<{ ordinal: number; space?: string; capacities?: Record<string, number>; contact?: TruthContact }>) : [];
  for (const a of amendments) {
    const venue = truth.venues.find((v) => v.ordinal === a.ordinal);
    if (a.contact) {
      if (!venue) continue;
      const existing = venue.contacts.find((c) => c.value.toLowerCase() === a.contact!.value.toLowerCase());
      if (existing) existing.purpose = a.contact.purpose; else venue.contacts.push(a.contact);
      continue;
    }
    const spaceName = a.space, figures = a.capacities;
    if (!spaceName || !figures) continue;
    const space = venue?.spaces.find((s) => sameSpace(s.name, spaceName));
    if (space) Object.assign(space.capacities, figures); else venue?.spaces.push({ name: spaceName, capacities: { ...figures } });
  }
  const mode = (opt("mode") ?? "improved") as "baseline" | "improved";
  const projection = opt("projection") ? JSON.parse(readFileSync(opt("projection")!, "utf8")) as Array<{ ordinal: number; description: string | null }> : [];
  const rows = truth.venues.map((venue) => {
    const nn = String(venue.ordinal).padStart(2, "0");
    const receipt = JSON.parse(readFileSync(join(receiptDir, `${nn}.json`), "utf8"));
    // --captured=newer,older: the first folder holding this venue's write-once capture wins.
    const captured = (opt("captured")?.split(",") ?? []).map((dir) => join(dir, `${nn}-captured.json`)).find((p) => existsSync(p)) ?? null;
    let docs: FetchedDocument[];
    if (captured && existsSync(captured)) docs = verified(JSON.parse(readFileSync(captured, "utf8")).documents, nn);
    else {
      docs = verified(receipt.source.documents, nn);
      const t = opt("targeted") ? join(opt("targeted")!, `${nn}-targeted.json`) : null;
      if (t && existsSync(t)) docs = [...docs, ...verified(JSON.parse(readFileSync(t, "utf8")).documents ?? [], `${nn}-targeted`).filter((d) => !docs.some((x) => x.url === d.url))];
    }
    const recorded = projection.find((p) => p.ordinal === venue.ordinal)?.description ?? null;
    return scoreVenue(venue, docs, receipt.venueName, mode, { locality: receipt.locality ?? null, recordedDescription: recorded });
  });
  // Legacy composite (v1): kept for continuity with the first comparison; it counted an unscorable accuracy as 0.
  const avg = (k: "completeness" | "accuracy") => Math.round(rows.reduce((a, r) => a + (r[k] ?? 0), 0) / rows.length);
  // v2: per field, cohort totals (every published item weighs the same) and the mean of venue scores.
  const names: FieldName[] = ["description", "rooms", "capacities", "facilities", "contacts", "photos"];
  const cohort = Object.fromEntries(names.map((n) => {
    const fs = rows.map((r) => r.fields[n]);
    const sum = (k: "available" | "found" | "correct" | "incorrect" | "unverified" | "missing") => fs.reduce((a, f) => a + f[k], 0);
    return [n, { available: sum("available"), found: sum("found"), missing: sum("missing"), correct: sum("correct"), incorrect: sum("incorrect"), unverified: sum("unverified"),
      completeness: pct(sum("found"), sum("available")), accuracy: pct(sum("correct"), sum("correct") + sum("incorrect")) }];
  })) as Record<FieldName, { completeness: number | null; accuracy: number | null; available: number; found: number; missing: number; correct: number; incorrect: number; unverified: number }>;
  const overall = {
    completeness: pct(names.reduce((a, n) => a + cohort[n].found, 0), names.reduce((a, n) => a + cohort[n].available, 0)),
    accuracy: pct(names.reduce((a, n) => a + cohort[n].correct, 0), names.reduce((a, n) => a + cohort[n].correct + cohort[n].incorrect, 0)),
  };
  writeFileSync(outPath, JSON.stringify({ generatedBy: "website-truth-benchmark", scoring: "v2-per-field", mode, networkCalls: 0, amendments: amendments.length,
    overall, cohort, legacy: { completeness: avg("completeness"), accuracy: avg("accuracy") }, completeness: avg("completeness"), accuracy: avg("accuracy"), rows }, null, 2) + "\n");
  const cell = (f: FieldScore) => `${String(f.completeness ?? "-").padStart(3)}/${String(f.accuracy ?? "-").padStart(3)}`;
  console.log(`   ${"venue".padEnd(30)} ${names.map((n) => n.slice(0, 7).padStart(8)).join("")}   (completeness/accuracy)`);
  console.log(rows.map((r) => `${String(r.ordinal).padStart(2)} ${r.venue.slice(0, 30).padEnd(30)} ${names.map((n) => cell(r.fields[n]).padStart(8)).join("")}  pages=${r.pagesRead} hire=${r.discovery.hirePagesRead}/${r.discovery.hirePages}`).join("\n"));
  console.log(`COHORT ${names.map((n) => `${n}=${cohort[n].completeness}/${cohort[n].accuracy} (missing ${cohort[n].missing}, incorrect ${cohort[n].incorrect})`).join("  ")}`);
  console.log(`OVERALL completeness=${overall.completeness} accuracy=${overall.accuracy}   legacy v1 completeness=${avg("completeness")} accuracy=${avg("accuracy")}`);
}
