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
const norm = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[’']/g, "").replace(/\([^)]*\)/g, " ")
  .replace(/\b(?:the|room|suite)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
const urlKey = (u: string) => { try { const x = new URL(u); return `${x.host.replace(/^www\./, "")}${decodeURIComponent(x.pathname).replace(/\/+$/, "").toLowerCase()}`; } catch { return u; } };
const digits = (s: string) => s.replace(/\D/g, "").replace(/^44/, "0");
const ratio = (hit: number, of: number) => (of ? hit / of : null);

function numbersOf(v: number | string): number[] {
  return typeof v === "number" ? [v] : (String(v).match(/\d[\d,]*/g) ?? []).map((n) => Number(n.replace(/,/g, ""))).filter((n) => n >= 2);
}
const sameSpace = (a: string, b: string) => { const x = norm(a), y = norm(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };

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
    completeness: mean(completeness), accuracy: mean(accuracy),
  };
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
  const mode = (opt("mode") ?? "improved") as "baseline" | "improved";
  const projection = opt("projection") ? JSON.parse(readFileSync(opt("projection")!, "utf8")) as Array<{ ordinal: number; description: string | null }> : [];
  const rows = truth.venues.map((venue) => {
    const nn = String(venue.ordinal).padStart(2, "0");
    const receipt = JSON.parse(readFileSync(join(receiptDir, `${nn}.json`), "utf8"));
    const captured = opt("captured") ? join(opt("captured")!, `${nn}-captured.json`) : null;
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
  const avg = (k: "completeness" | "accuracy") => Math.round(rows.reduce((a, r) => a + (r[k] ?? 0), 0) / rows.length);
  writeFileSync(outPath, JSON.stringify({ generatedBy: "website-truth-benchmark", mode, networkCalls: 0, completeness: avg("completeness"), accuracy: avg("accuracy"), rows }, null, 2) + "\n");
  console.log(rows.map((r) => `${String(r.ordinal).padStart(2)} ${r.venue.padEnd(36)} pages=${r.pagesRead} hire=${r.discovery.hirePagesRead}/${r.discovery.hirePages} spaces=${r.spaces.recalled}/${r.spaces.truth.length} caps=${r.capacities.recalled}/${r.capacities.truth} C=${r.completeness} A=${r.accuracy}`).join("\n"));
  console.log(`MEAN completeness=${avg("completeness")} accuracy=${avg("accuracy")}`);
}
