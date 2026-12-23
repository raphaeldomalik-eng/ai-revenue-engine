// First-party event evidence: event candidates the existing deterministic crawler extracted from a
// verified official website (JSON-LD, ICS, HTML event extractors). Normalised into the same shape
// as provider evidence so both meet in the shared event register.
import type { validateSourceDiscoveryResult } from "../nexus/contracts.ts";
import { eventStatus, sha, type DiscoveryContext, type NormalisedEvent, type PerformerRef } from "./contracts.ts";

type DiscoveryResult = ReturnType<typeof validateSourceDiscoveryResult>;
type EventCandidate = DiscoveryResult["eventCandidates"][number];

const URL_SLASH_DATE = /\/(20\d{2})\/(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])(?:\/|$)/;
const URL_ISO_DATE = /(?:^|[\/_-])(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[\/_.-]|$)/;

export function extractDateFromEventUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let pathname: string;
  try { pathname = new URL(url).pathname; } catch { return null; }
  const slash = URL_SLASH_DATE.exec(pathname);
  if (slash) return `${slash[1]}-${slash[2]!.padStart(2, "0")}-${slash[3]!.padStart(2, "0")}`;
  const iso = URL_ISO_DATE.exec(pathname);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  return null;
}

const NON_PERFORMER_TITLE = /\b(?:open mic|retro gaming|gaming|quiz|trivia|poetry|spoken word|comedy|stand-?up|karaoke|bingo|club night|disco|workshop|masterclass|jam\b|guitar club|book club|film|cinema|screening|market|fair|brunch|lunch|dinner|menu|matinee|private hire|christmas special|new year'?s|party|fundraiser|reunion|networking|meet ?up|tribute|sessions?|showcase|night\b|festival\b)\b/i;
const comparableTitle = (value: string) => value.toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");

/**
 * Safeguarded performer extraction from a venue event title when structured `performers[]` is empty.
 * Rejects community/non-music/format titles, venue-prefixed titles, and ambiguous single-word titles
 * so only plausible multi-word act names or explicit multi-act bills (`+` / `with`) are proposed as
 * unverified advertised performers.
 */
// Some venue calendars (WordPress event plugins) publish the JSON-LD performer as a bare schema type
// ("performer": "Organization") rather than a name. Such a token names nobody, so it must not count as
// a structured performer, or it suppresses the title fallback and the venue yields no artists.
const PERFORMER_PLACEHOLDER = /^(?:organi[sz]ation|person|performer|performing ?group|music ?group|thing|tba|tbc)$/i;
export function namedPerformers(performers: readonly string[]): string[] {
  return performers.filter((p) => !PERFORMER_PLACEHOLDER.test(p.replace(/\s+/g, " ").trim()));
}

// A music night or season billed "<series> with <act>" ("Monday Jam Session with Ken Woods"): only the act is named.
const MUSIC_SERIES = /(?:\bjam(?: session)?|\bsessions?|\bnight live|\blive|\bacoustic|\bchristmas|\bnew year'?s?(?: eve)?)$/i;
const NON_MUSIC_SERIES = /\b(?:open mic|gaming|quiz|trivia|poetry|spoken word|comedy|stand-?up|karaoke|bingo|workshop|masterclass|book|film|cinema|screening|market|yoga)\b/i;
const GUEST_SUFFIX = /\s*(?:(?:&|\+|\band\b|\bplus\b)\s*(?:(?:very )?special )?(?:guests?|support)|(?:very )?special guests?)(?: (?:tba|tbc))?$/i;
const UNNAMED = /^(?:guests?|support|friends|band|hosts?|live (?:music|entertainment)|tba|tbc)$/i;

// "The Earl Haig Club", "The Earl Haig Club Bar" and "The Earl Haig" are one house.
const ROOM_WORDS = /(?:\s+(?:memorial|social|club|bar|lounge|room|rooms|hall|venue|theatre|arms|inn|pub|concert))+$/i;
const venueStem = (name: string) => comparableTitle(name.trim().replace(ROOM_WORDS, ""));

// "Man (Wales)": a country qualifier after a name is how listings tell two acts apart, so it marks an act.
const ACT_QUALIFIER = /\((?:wales|scotland|england|ireland|uk|usa|us|canada|australia)\)\s*$/i;
// "The Jedis, Christmas Eve" bills "The Jedis" on a date; the date is not part of the name.
const OCCASION_SUFFIX = /[\s,;:–—-]+(?:on\s+)?(?:christmas(?: eve| day)?|boxing day|new year'?s(?: eve| day)?|halloween)$/i;

// Words that name part of a building, and words that name what kind of place it is.
const PART_WORDS = new Set("main upstairs downstairs back front function room rooms bar lounge stage cellar basement loft garden suite studio auditorium at in the".split(" "));
const PLACE_WORDS = new Set("memorial social club hall venue theatre arms inn pub concert".split(" "));
const STREET_WORD = /\b(?:street|road|lane|avenue|way|place|square|drive|close|terrace|row|hill|gate|quay|parade|crescent|court|walk)\b/i;
const venueWords = (name: string) => name.toLowerCase().replace(/['\u2018\u2019`]/g, "").replace(/&/g, " and ").split(/[^\p{L}\p{N}]+/u).filter(Boolean).filter((word, i) => i > 0 || word !== "the");

/**
 * Is the venue a listing names the venue whose site it is on? Only then may it take that site as its official address,
 * so anything unclear is "no": the same name however it is spaced or punctuated, or that name with a room of it.
 */
export function isSameVenue(named: string, siteName: string, siteLocality: string | null = null): boolean {
  const own = venueWords(siteName.split(",")[0]!);
  const parts = named.split(/,|\s[-–—|]\s|\|/).map((text) => ({ text, words: venueWords(text) }));
  const onlyRoom = (words: string[]) => words.every((word) => PART_WORDS.has(word));
  const exact = (words: string[]) => words.join("") === own.join("");
  // The venue's own name comes first, so one called "The Cellar" is itself. Then leading segments that only name a room
  // are passed over: "Upstairs, Harbour Rooms".
  const index = parts.findIndex(({ words }) => words.length > 0 && (exact(words) || !onlyRoom(words)));
  const segment = parts[index]?.words;
  if (!own.length || !segment) return false;
  // Anything after the name that is not a room, a street, a postcode or this venue's town may be another place.
  const town = venueWords(siteLocality ?? "").join("");
  const elsewhere = parts.slice(index + 1).some(({ text, words }) => !onlyRoom(words) && !STREET_WORD.test(text)
    && !words.every((word) => /\d/.test(word)) && !(town && words.join("").includes(town)));
  if (elsewhere) return false;
  if (exact(segment)) return true;
  const [short, long] = segment.length < own.length ? [segment, own] : [own, segment];
  const at = long.findIndex((_, i) => short.every((word, j) => long[i + j] === word));
  // One word in common is not enough: "Harbour" is not "Harbour Rooms", nor "The Crown" its "Crown Stage".
  if (at < 0 || short.length < 2) return false;
  const extra = [...long.slice(0, at), ...long.slice(at + short.length)];
  return extra.every((word) => PART_WORDS.has(word) || PLACE_WORDS.has(word));
}

/** "The Act at The Venue Concert Room" bills "The Act": the tail names a room of the venue already known. */
function withoutVenueSuffix(title: string, venueNames: readonly string[]): string {
  const match = /^(.+?)\s+(?:at|@)\s+(.+)$/i.exec(title);
  if (!match) return title;
  const [, act, tail] = match;
  const stem = venueStem(tail!.split(",")[0]!);
  return venueNames.some((name) => comparableTitle(tail!).startsWith(comparableTitle(name)) || stem === venueStem(name)) ? act! : title;
}

/**
 * `siteName` is the name of the venue whose own calendar this is. It is needed because a listing may give the
 * venue as a street address, which never matches the "at <venue>" wording in its title.
 */
export function inferPerformersFromEventTitle(title: string, venueLabel: string | null, siteName: string | null = null): string[] {
  const qualified = ACT_QUALIFIER.test(title.trim());
  const whole = title.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  if (!whole || whole.length < 3 || whole.length > 120) return [];
  const venueNames = [venueLabel, siteName].map((name) => name?.split(",")[0]?.trim() ?? "").filter((name) => comparableTitle(name));
  const venueKeys = venueNames.map(comparableTitle);
  const billed = withoutVenueSuffix(whole, venueNames);
  const series = /^(.+?)\s+with\s+(.+)$/i.exec(billed);
  const inSeries = Boolean(series && MUSIC_SERIES.test(series[1]!) && !NON_MUSIC_SERIES.test(series[1]!));
  const cleaned = inSeries ? series![2]! : billed;
  if (!inSeries && NON_PERFORMER_TITLE.test(cleaned)) return [];
  if (venueKeys.some((key) => comparableTitle(cleaned).startsWith(key))) return [];
  const segments = cleaned.split(/\s*(?:\+|&amp;|\bwith\b|\bsupport(?:ed)? by\b|\bfeat\.?\b)\s*/i)
    // A closing full stop is sentence punctuation unless the name is initials ("R.E.M.").
    .map((s) => s.replace(GUEST_SUFFIX, "").replace(/(?<=[a-z])\.+$/, "").replace(OCCASION_SUFFIX, "")
      .replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, "").replace(/^the\s/, "The ").trim())
    .filter((s) => s && !UNNAMED.test(s));
  const explicit = inSeries || qualified || segments.length > 1;
  const out: string[] = [];
  for (const seg of segments) {
    if (seg.length < 3 || seg.length > 60) continue;
    if (NON_PERFORMER_TITLE.test(seg)) continue;
    if (venueKeys.includes(comparableTitle(seg))) continue;
    const words = seg.split(/\s+/);
    // Require 2–6 words for a standalone title (avoids ambiguous single-word titles like "Entity" or "Independance"),
    // or 1–6 words when the bill names the act explicitly ("A + B", "<series> with A").
    if (words.length > 6 || (!explicit && words.length < 2)) continue;
    if (!/^[A-Z0-9]/.test(seg) || !/[a-zA-Z]{2}/.test(seg)) continue;
    out.push(seg);
  }
  return out.slice(0, 6);
}

function localDateOf(candidate: EventCandidate, timezone: string | null): string | null {
  if (!candidate.startAt) return extractDateFromEventUrl(candidate.sourceEventUrl);
  const instant = new Date(candidate.startAt);
  if (Number.isNaN(instant.getTime())) return extractDateFromEventUrl(candidate.sourceEventUrl);
  if (candidate.timePrecision === "DATE_ONLY") return candidate.startAt.slice(0, 10);
  try {
    // The local calendar date at the venue, so a 23:30 show is not filed under the next UTC day.
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
  } catch {
    return candidate.startAt.slice(0, 10);
  }
}

export function normaliseFirstPartyEvents(result: DiscoveryResult, context: DiscoveryContext, fallbackTimezone: string | null): { events: NormalisedEvent[]; undated: number } {
  const subject = context.sourceSubject;
  const venueSite = subject?.entityType === "VENUE";
  const artistSite = subject?.entityType === "CREATIVE_ENTITY";
  const events: NormalisedEvent[] = [];
  let undated = 0;
  for (const candidate of result.eventCandidates) {
    const timezone = candidate.timezone ?? fallbackTimezone;
    const localDate = localDateOf(candidate, timezone);
    if (!localDate) { undated += 1; continue; }
    // A venue's own site inherits the venue; an artist's own site inherits the performer
    // (nexus.source-entity-classification.v1 inheritance directives). Nothing else is inherited.
    const venueLabel = candidate.venueText ?? (venueSite ? subject?.label ?? null : null);
    const listed = namedPerformers(candidate.performers);
    const inferredFromTitle = !listed.length && venueSite
      ? inferPerformersFromEventTitle(candidate.title, venueLabel, subject?.label ?? null)
      : [];
    const performerNames = listed.length ? listed : inferredFromTitle;
    const performers: PerformerRef[] = performerNames.length
      ? performerNames.slice(0, 20).map((name) => ({ name: name.slice(0, 200), provider: null, providerId: null, officialUrl: null, genres: [] }))
      : artistSite && subject?.label ? [{ name: subject.label, provider: null, providerId: null, officialUrl: subject.sourceUrl, genres: [] }] : [];
    if (artistSite && subject?.label && performers[0] && performers[0].name === subject.label) performers[0].officialUrl = subject.sourceUrl;
    // A venue named on this site is this venue only when the name says so and the town does not say otherwise.
    const townDiffers = Boolean(candidate.venueLocality && subject?.locality && venueWords(candidate.venueLocality).join("") !== venueWords(subject.locality).join(""));
    const ownVenue = venueSite && (!candidate.venueText || (Boolean(subject?.label) && isSameVenue(candidate.venueText, subject!.label!, subject!.locality) && !townDiffers));
    events.push({
      sourceKind: "FIRST_PARTY",
      provider: "PUBLIC_WEB",
      externalId: candidate.sourceExternalId ?? null,
      title: candidate.title.slice(0, 300),
      localDate,
      startAt: candidate.timePrecision === "DATE_ONLY" ? null : candidate.startAt,
      timezone,
      status: eventStatus(candidate.eventStatus),
      venue: venueLabel ? {
        label: venueLabel.slice(0, 300),
        subjectKey: venueSite && (!candidate.venueText || candidate.venueText === subject?.label) ? subject!.subjectKey : null,
        // A place is never inferred: another venue named here gets only the town the listing states.
        locality: candidate.venueLocality ?? (ownVenue ? subject?.locality ?? null : null),
        // Only what the page named; the scope market is where we looked, not where the venue is.
        countryCode: candidate.venueCountryCode ?? null,
        postalCode: null,
        latitude: null,
        longitude: null,
        provider: null,
        providerId: null,
        officialUrl: ownVenue ? subject?.sourceUrl ?? null : null,
      } : null,
      performers,
      organisers: candidate.organiser ? [{ name: candidate.organiser.slice(0, 200), provider: null, providerId: null }] : [],
      ticketUrl: candidate.ticketUrl ?? null,
      sourceUrl: candidate.sourceEventUrl,
      evidenceRef: `${context.resultRef}#event:${sha(candidate.sourceEventUrl)}`,
      fingerprint: sha(`first-party:${candidate.sourceFingerprint}:${candidate.startAt ?? ""}:${candidate.eventStatus ?? ""}`, 48),
      market: candidate.venueCountryCode ?? (venueSite ? context.market : context.market),
      observedAt: candidate.observedAt,
    });
  }
  return { events, undated };
}
