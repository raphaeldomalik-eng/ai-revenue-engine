import { createHash } from "node:crypto";
import { tags, visibleText } from "../html.ts";
import { canonicalHttpsUrl } from "../network.ts";
import type { FetchedDocument } from "../types.ts";
import {
  extractHCalendarIndexSummaries,
  extractHtmlCardEvents,
  extractHtmlConcrete5EventDetail,
  extractHtmlEventFacts,
  extractHtmlTourScheduleEvents,
  type ArtistPageObservation,
  type HCalendarIndexSummary,
  type HtmlEventFacts,
  type PerformerBillingObservation,
} from "./event-html.ts";
import { parseCalendarDocument, type CalendarEventFacts } from "./event-ics.ts";

function text(value: unknown): string | null {
  if (typeof value === "string") return value.trim().replace(/\s+/g, " ") || null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function names(value: unknown): string[] {
  return (Array.isArray(value) ? value : value ? [value] : [])
    .map((item) => typeof item === "string" ? text(item) : text(record(item).name))
    .filter((item): item is string => Boolean(item));
}

function jsonUrl(value: unknown, base: string): string | null {
  const item = Array.isArray(value) ? value[0] : value;
  const candidate = typeof item === "string" ? text(item) : text(record(item).url);
  return candidate ? canonicalHttpsUrl(candidate, base) : null;
}

function collectJsonLdNodes(value: unknown, output: Record<string, unknown>[]) {
  if (Array.isArray(value)) return value.forEach((item) => collectJsonLdNodes(item, output));
  if (!value || typeof value !== "object") return;
  const item = value as Record<string, unknown>;
  const types = Array.isArray(item["@type"]) ? item["@type"] : [item["@type"]];
  if (types.some((type) => ["event", "musicevent"].includes(String(type).toLowerCase()))) output.push(item);
  Object.values(item).forEach((nested) => {
    if (nested && typeof nested === "object") collectJsonLdNodes(nested, output);
  });
}

function normalizeComparable(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function validInstant(value: string | null): value is string {
  return value !== null && Number.isFinite(new Date(value).getTime());
}

export type EventEvidence = {
  title: string;
  sourceEventUrl: string;
  sourcePageUrl: string;
  venueText: string | null;
  venueLocality?: string | null;
  /** ISO-2 of the venue, or null when no evidence names it. Never taken from the market or scope. */
  venueCountryCode: string | null;
  startAt: string;
  endAt: string | null;
  timezone: string | null;
  eventStatus: string | null;
  description: string | null;
  organiser: string | null;
  performers: string[];
  sourceCategory: string | null;
  ticketUrl: string | null;
  ticketDomain: string | null;
  priceText: string | null;
  ageRestriction: string | null;
  eventImageUrl: string | null;
  sourceFingerprint: string;
  observedAt: string;
  state: "DISCOVERED" | "REVIEW_REQUIRED";
  confidence: number | null;
  sourceExternalId?: string;
  sourceIdentityEvidenceRef?: string;
  timePrecision?: "EXPLICIT_INSTANT" | "DATE_ONLY";
  timeMeaning?: "DOORS_OPEN" | "SHOW_WINDOW" | "DOORS_OR_START" | "DATE_ONLY_DEFAULTED";
  /** Rescheduled with the new date listed and no old date given. */
  previousDateNotGiven?: boolean;
  seriesTitle?: string | null;
  performerBillings?: PerformerBillingObservation[];
  outboundArtistUrls?: string[];
  artistObservations?: ArtistPageObservation[];
};

type NormalizedEvent = { event: EventEvidence; identity: string };

const COUNTRY_NAME_TO_ISO: Record<string, string> = {
  "united kingdom": "GB", uk: "GB", gb: "GB", "great britain": "GB", england: "GB", scotland: "GB", wales: "GB", "northern ireland": "GB",
  ireland: "IE", "united states": "US", usa: "US", us: "US", canada: "CA", australia: "AU", "new zealand": "NZ",
  france: "FR", germany: "DE", netherlands: "NL", belgium: "BE", spain: "ES", italy: "IT", switzerland: "CH",
  austria: "AT", sweden: "SE", norway: "NO", denmark: "DK", poland: "PL", japan: "JP", "south africa": "ZA",
  mexico: "MX", brazil: "BR", argentina: "AR", chile: "CL", portugal: "PT", "czech republic": "CZ", czechia: "CZ",
};

function normaliseCountryCode(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase() === "UK" ? "GB" : trimmed.toUpperCase();
  return COUNTRY_NAME_TO_ISO[trimmed.toLowerCase()] ?? null;
}

/** A real UK postcode: an existing postcode area (so not JE, GY or IM), capitals only, and no C, I, K, M, O or V in the last two letters. */
const UK_POSTCODE = /\b(?:AB|AL|B|BA|BB|BD|BH|BL|BN|BR|BS|BT|CA|CB|CF|CH|CM|CO|CR|CT|CV|CW|DA|DD|DE|DG|DH|DL|DN|DT|DY|E|EC|EH|EN|EX|FK|FY|G|GL|GU|HA|HD|HG|HP|HR|HS|HU|HX|IG|IP|IV|KA|KT|KW|KY|L|LA|LD|LE|LL|LN|LS|LU|M|ME|MK|ML|N|NE|NG|NN|NP|NR|NW|OL|OX|PA|PE|PH|PL|PO|PR|RG|RH|RM|S|SA|SE|SG|SK|SL|SM|SN|SO|SP|SR|SS|ST|SW|SY|TA|TD|TF|TN|TQ|TR|TS|TW|UB|W|WA|WC|WD|WF|WN|WR|WS|WV|YO|ZE)\d[A-Z\d]?[ ]?\d[ABD-HJLNP-UW-Z]{2}\b/;

/** A country the venue text itself names: a UK postcode, or a final ", Country" segment from the known list. Otherwise null. */
function countryFromVenueText(raw: string | null): string | null {
  if (!raw) return null;
  if (UK_POSTCODE.test(raw)) return "GB";
  const last = raw.split(",").at(-1)?.trim().toLowerCase();
  return raw.includes(",") && last ? COUNTRY_NAME_TO_ISO[last] ?? null : null;
}

/** GB when the page itself shows a UK postal address. Used only for a venue's own site and an event that inherits that venue. */
function ukAddressOnPage(document: FetchedDocument | undefined): string | null {
  if (!document || (document.kind && document.kind !== "HTML")) return null;
  return UK_POSTCODE.test(visibleText(document.body)) ? "GB" : null;
}

function cleanLocality(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120) return null;
  // Never treat a country name or 2-letter country code as a city/locality.
  if (COUNTRY_NAME_TO_ISO[trimmed.toLowerCase()]) return null;
  return trimmed;
}

function normalizeEvent(node: Record<string, unknown>, document: FetchedDocument): NormalizedEvent | null {
  const title = text(node.name);
  const startAt = text(node.startDate);
  if (!title || !validInstant(startAt)) return null;
  const rawEndAt = text(node.endDate);
  const endAt = validInstant(rawEndAt) ? rawEndAt : null;
  const location = record(node.location);
  const address = typeof location.address === "string" ? null : record(location.address);
  const venueLocality = cleanLocality(text(address?.addressLocality));
  const rawCountry = address
    ? (typeof address.addressCountry === "string" ? text(address.addressCountry) : text(record(address.addressCountry).name))
    : null;
  const venueCountryCode = normaliseCountryCode(rawCountry);
  const offers = Array.isArray(node.offers) ? record(node.offers[0]) : record(node.offers);
  const explicitEventUrl = jsonUrl(node.url ?? node["@id"], document.url);
  const sourceEventUrl = explicitEventUrl ?? document.url;
  const ticketUrl = jsonUrl(offers.url, document.url);
  const stable = {
    title,
    startAt,
    endAt,
    canonicalUrl: explicitEventUrl,
    ticketUrl,
    eventStatus: text(node.eventStatus),
    venueText: text(location.name),
    performers: [...new Set([...names(node.performer), ...names(node.performers)])],
    eventImageUrl: jsonUrl(node.image, document.url),
  };
  const event: EventEvidence = {
    title,
    sourceEventUrl,
    sourcePageUrl: document.url,
    venueText: stable.venueText,
    ...(venueLocality ? { venueLocality } : {}),
    venueCountryCode,
    startAt,
    endAt: stable.endAt,
    timezone: text(node.timezone),
    eventStatus: stable.eventStatus,
    description: text(node.description)?.slice(0, 10_000) ?? null,
    organiser: text(record(node.organizer).name) ?? text(node.organizer),
    performers: stable.performers,
    sourceCategory: text(node.eventType),
    ticketUrl,
    ticketDomain: ticketUrl ? new URL(ticketUrl).hostname : null,
    priceText: text(record(offers.price).price) ?? text(offers.price),
    ageRestriction: text(node.typicalAgeRange) ?? text(node.ageRange),
    eventImageUrl: stable.eventImageUrl,
    sourceFingerprint: createHash("sha256").update(JSON.stringify(stable)).digest("hex"),
    observedAt: document.observedAt,
    state: "DISCOVERED",
    confidence: null,
  };
  if (text(node.previousStartDate)) movedFromElsewhere.add(event);
  const identity = explicitEventUrl ?? [normalizeComparable(title), startAt.slice(0, 10), normalizeComparable(event.venueText)].join("|");
  return { event, identity };
}

export function extractEventsFromDocuments(documents: FetchedDocument[], options: { venueName?: string } = {}): { eventCandidates: EventEvidence[]; warnings: string[]; evidenceRefs: string[] } {
  const candidates: EventEvidence[] = [];
  const warnings: string[] = [];
  const evidenceRefs: string[] = [];
  const htmlFacts = new Map<string, { facts: HtmlEventFacts; document: FetchedDocument }>();
  const hcalendarByUrl = new Map<string, HCalendarIndexSummary>();
  const calendarFacts: CalendarEventFacts[] = [];
  for (const document of documents) {
    if (/text\/calendar|\.ics(?:$|\?)/i.test(document.contentType ?? "") || /(?:\.ics|[?&]format=ical)(?:$|&)/i.test(document.url)) {
      const calendar = parseCalendarDocument(document);
      calendarFacts.push(...calendar.events);
      if (calendar.warning) warnings.push(calendar.warning);
      for (const event of calendar.events) evidenceRefs.push(identityRef(event.sourceHash, "ics", event.sourceExternalId));
      continue;
    }
    for (const summary of extractHCalendarIndexSummaries(document)) {
      if (!hcalendarByUrl.has(summary.sourceEventUrl)) hcalendarByUrl.set(summary.sourceEventUrl, summary);
    }
    const html = extractHtmlEventFacts(document);
    if (html) htmlFacts.set(html.sourceEventUrl, { facts: html, document });
    const concrete5 = extractHtmlConcrete5EventDetail(document);
    if (concrete5 && !htmlFacts.has(concrete5.sourceEventUrl)) {
      htmlFacts.set(concrete5.sourceEventUrl, { facts: concrete5, document });
    }
    for (const card of extractHtmlCardEvents(document)) {
      if (!htmlFacts.has(card.sourceEventUrl)) htmlFacts.set(card.sourceEventUrl, { facts: card, document });
    }
    for (const tourStop of extractHtmlTourScheduleEvents(document)) {
      if (!htmlFacts.has(tourStop.sourceEventUrl)) htmlFacts.set(tourStop.sourceEventUrl, { facts: tourStop, document });
    }
    const nodes: Record<string, unknown>[] = [];
    for (const script of tags(document.body, "script")) {
      if ((script.attrs.type ?? "").toLowerCase() !== "application/ld+json" || !script.inner.trim()) continue;
      try {
        collectJsonLdNodes(JSON.parse(script.inner.trim()), nodes);
      } catch {
        warnings.push(`${document.url}: malformed JSON-LD was ignored.`);
      }
    }
    for (const node of nodes) {
      const structuredStart = text(node.startDate);
      const structuredEnd = text(node.endDate);
      if ((structuredStart && !validInstant(structuredStart)) || (structuredEnd && !validInstant(structuredEnd))) {
        warnings.push(`${document.url}: invalid structured event date was ignored.`);
      }
      const normalized = normalizeEvent(node, document);
      if (!normalized) continue;
      candidates.push(normalized.event);
    }
  }
  for (const facts of calendarFacts) {
    const calendarInstant = new Date(facts.startAt).getTime();
    let candidate = candidates.find((event) =>
      (event.sourceEventUrl === facts.sourceEventUrl || (facts.sourceEventUrl === facts.sourcePageUrl && event.sourcePageUrl === facts.sourcePageUrl))
      && new Date(event.startAt).getTime() === calendarInstant
      && (!event.sourceIdentityEvidenceRef?.includes(":ics:") || event.sourceExternalId === facts.sourceExternalId));
    if (!candidate) {
      const source = documents.find((document) => document.url === facts.sourcePageUrl) ?? documents.find((document) => document.sourceHash === facts.sourceHash);
      if (!source) continue;
      candidate = blankEvent(facts.title, facts.startAt, facts.sourceEventUrl, source);
      candidate.sourcePageUrl = facts.sourcePageUrl;
      candidates.push(candidate);
    }
    candidate.title ||= facts.title;
    candidate.startAt ||= facts.startAt;
    candidate.endAt ??= facts.endAt;
    candidate.timezone ??= facts.timezone;
    candidate.venueText ??= facts.venueText;
    candidate.description ??= facts.description;
    candidate.sourceExternalId = facts.sourceExternalId;
    candidate.sourceIdentityEvidenceRef = identityRef(facts.sourceHash, "ics", facts.sourceExternalId);
  }
  for (const [eventUrl, { facts, document }] of htmlFacts) {
    const hcal = hcalendarByUrl.get(eventUrl);
    if (hcal) {
      facts.sourceExternalId ??= hcal.sourceExternalId;
      if (!facts.startAt || facts.timePrecision === "DATE_ONLY") {
        facts.startAt = hcal.startAt;
        facts.timezone ??= hcal.timezone;
        facts.timePrecision = hcal.timePrecision;
        facts.timeMeaning = hcal.timeMeaning;
      }
      evidenceRefs.push(identityRef(hcal.sourceHash, "html", hcal.sourceExternalId));
    }
    let candidate = candidates.find((event) => event.sourceEventUrl === eventUrl && event.sourcePageUrl === document.url);
    if (!candidate && facts.startAt) {
      candidate = blankEvent(facts.title, facts.startAt, eventUrl, document);
      candidates.push(candidate);
    }
    if (!candidate) continue;
    const siteName = document.body.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)/i)?.[1] ?? null;
    if (siteName && candidate.title !== facts.title && candidate.title.toLowerCase() === `${facts.title} — ${siteName}`.toLowerCase()) candidate.title = facts.title;
    candidate.startAt ||= facts.startAt ?? "";
    candidate.endAt ??= facts.endAt;
    candidate.timezone ??= facts.timezone;
    candidate.venueText ??= facts.venueText;
    candidate.description ??= facts.description;
    candidate.organiser ??= facts.organiser ?? null;
    candidate.ageRestriction ??= facts.ageRestriction ?? null;
    candidate.eventStatus ??= facts.eventStatus ?? null;
    if (facts.timePrecision) candidate.timePrecision ??= facts.timePrecision;
    if (facts.timeMeaning) candidate.timeMeaning ??= facts.timeMeaning;
    if (facts.seriesTitle) candidate.seriesTitle ??= facts.seriesTitle;
    if (!candidate.performers.length) candidate.performers = facts.performers;
    if (facts.performerBillings?.length && !candidate.performerBillings?.length) candidate.performerBillings = facts.performerBillings;
    if (facts.outboundArtistUrls?.length && !candidate.outboundArtistUrls?.length) candidate.outboundArtistUrls = facts.outboundArtistUrls;
    if (facts.artistObservations?.length && !candidate.artistObservations?.length) candidate.artistObservations = facts.artistObservations;
    candidate.ticketUrl ??= facts.ticketUrl;
    candidate.ticketDomain ??= candidate.ticketUrl ? new URL(candidate.ticketUrl).hostname : null;
    candidate.eventImageUrl ??= facts.eventImageUrl;
    if (facts.sourceExternalId && !candidate.sourceExternalId) {
      candidate.sourceExternalId = facts.sourceExternalId;
      candidate.sourceIdentityEvidenceRef = identityRef(hcal ? hcal.sourceHash : document.sourceHash, "html", facts.sourceExternalId);
      evidenceRefs.push(candidate.sourceIdentityEvidenceRef);
    }
    evidenceRefs.push(`source:${document.sourceHash}:html:${createHash("sha256").update(eventUrl).digest("hex").slice(0, 16)}`);
  }
  const unique = new Map<string, EventEvidence>();
  for (const candidate of candidates) {
    if (!validInstant(candidate.startAt)) {
      warnings.push(`${candidate.sourcePageUrl}: invalid event start date was ignored.`);
      continue;
    }
    if (candidate.endAt && !validInstant(candidate.endAt)) {
      warnings.push(`${candidate.sourcePageUrl}: invalid event end date was ignored.`);
      candidate.endAt = null;
    }
    const instant = new Date(candidate.startAt);
    const isoStart = Number.isNaN(instant.getTime()) ? candidate.startAt : instant.toISOString();
    const identity = `${candidate.sourceEventUrl}|${isoStart}`;
    const fallbackIdentity = `${normalizeComparable(candidate.title)}|${isoStart}|${normalizeComparable(candidate.venueText)}`;
    const prior = unique.get(identity) ?? unique.get(fallbackIdentity);
    if (prior) {
      prior.sourceExternalId ??= candidate.sourceExternalId;
      prior.sourceIdentityEvidenceRef ??= candidate.sourceIdentityEvidenceRef;
      prior.timezone ??= candidate.timezone;
      prior.endAt ??= candidate.endAt;
      prior.venueText ??= candidate.venueText;
      prior.venueCountryCode ??= candidate.venueCountryCode;
      if (!prior.performers.length) prior.performers = candidate.performers;
      prior.ticketUrl ??= candidate.ticketUrl;
      prior.ticketDomain ??= candidate.ticketDomain;
      prior.eventImageUrl ??= candidate.eventImageUrl;
      continue;
    }
    unique.set(candidate.sourceEventUrl === candidate.sourcePageUrl ? fallbackIdentity : identity, candidate);
  }
  const ownVenue = options.venueName ? normalizeComparable(options.venueName) : "";
  for (const event of unique.values()) {
    const inheritsOwnVenue = Boolean(ownVenue) && (!event.venueText || normalizeComparable(event.venueText) === ownVenue);
    event.venueCountryCode ??= countryFromVenueText(event.venueText)
      ?? (inheritsOwnVenue ? ukAddressOnPage(documents.find((document) => document.url === event.sourcePageUrl)) : null);
    // RESCHEDULED means the date on the record is the new one. Moved with no new date stated is POSTPONED.
    if (/reschedul|postpon/i.test(event.eventStatus ?? "")) {
      const moved = statedNewDate(event.description);
      if (moved && moved !== new Date(event.startAt).toISOString().slice(0, 10)) {
        event.startAt = `${moved}T00:00:00.000Z`;
        event.endAt = null;
        event.timePrecision = "DATE_ONLY";
      }
      if (moved || movedFromElsewhere.has(event)) event.eventStatus = "https://schema.org/EventRescheduled";
      // Rescheduled means the listed date is the new one; only the page's own words say otherwise.
      else if (/reschedul/i.test(event.eventStatus ?? "")) {
        if (dateInDoubt(event.description, event.startAt)) event.eventStatus = "https://schema.org/EventPostponed";
        else event.previousDateNotGiven = true;
      }
    }
    event.sourceFingerprint = createHash("sha256").update(JSON.stringify({
      sourceEventUrl: event.sourceEventUrl, sourceExternalId: event.sourceExternalId ?? null,
      title: normalizeComparable(event.title), startAt: new Date(event.startAt).toISOString(),
      endAt: event.endAt ? new Date(event.endAt).toISOString() : null, timezone: event.timezone,
      venue: normalizeComparable(event.venueText), performers: event.performers.map(normalizeComparable),
      ticketUrl: event.ticketUrl, eventImageUrl: event.eventImageUrl,
    })).digest("hex");
    const source = documents.find((document) => document.url === event.sourcePageUrl);
    if (source) evidenceRefs.push(`source:${source.sourceHash}:event:${event.sourceFingerprint.slice(0, 16)}`);
  }
  return { eventCandidates: [...unique.values()], warnings: [...new Set(warnings)], evidenceRefs: [...new Set(evidenceRefs)] };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAY = "(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?";
const A_DATE = `${WEEKDAY}(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?([a-z]{3,9})\\.?,?\\s+(\\d{4})\\b`;
// Only words that give this event's new date: the date follows them directly.
const NEW_DATE = [
  `\\b(?:re-?scheduled|moved|postponed)\\s+(?:from\\s+[^.!?]{4,40}?\\s+)?(?:to|for|until)\\s+(?:the\\s+)?${A_DATE}`,
  `\\bnew date(?:\\s+is)?\\s*[:\\-–]?\\s*(?:the\\s+)?${A_DATE}`,
  `\\b(?:re-?scheduled|moved|postponed)\\b[^.!?]{0,40}?\\b(?:and is )?now (?:taking place |happening )?on\\s+(?:the\\s+)?${A_DATE}`,
].map((pattern) => new RegExp(pattern, "i"));
// Words that leave the listed date in doubt: postponed, a new date still to come, or one given without its year.
const DATE_IN_DOUBT = /\bpostponed\b|\bnew date\s*(?:is\s+)?(?:still\s+)?(?:to be|tba|tbc)\b/i;
const YEARLESS_DATE = /\b(?:re-?scheduled|moved)\s+(?:to|for|until)\s+(?:the\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3,9})\b(?!\.?,?\s+\d{4})/i;
function dateInDoubt(description: string | null | undefined, startAt: string): boolean {
  if (DATE_IN_DOUBT.test(description ?? "")) return true;
  const other = YEARLESS_DATE.exec(description ?? "");
  if (!other) return false;
  const month = MONTHS.findIndex((name) => name.startsWith(other[2]!.toLowerCase().slice(0, 3)));
  const listed = new Date(startAt);
  return month >= 0 && (listed.getUTCMonth() !== month || listed.getUTCDate() !== Number(other[1]));
}

// A date in a sentence about these is theirs, not the event's.
const OTHER_DATE = /\b(?:tickets?|refunds?|sales?|doors|vouchers?|published|posted|updated)\b/i;

/** The new date a moved event's own words give, day and year included; otherwise nothing. */
export function statedNewDate(description: string | null | undefined): string | null {
  for (const sentence of (description ?? "").split(/(?<=[.!?])\s+/)) {
    for (const pattern of NEW_DATE) {
      const match = pattern.exec(sentence);
      if (!match || OTHER_DATE.test(sentence.slice(0, match.index))) continue;
      const word = match[2]!.toLowerCase();
      const month = MONTHS.findIndex((name) => name === word || name.slice(0, 3) === word || (word === "sept" && name === "september"));
      const date = new Date(Date.UTC(Number(match[3]), month, Number(match[1])));
      if (month >= 0 && date.getUTCDate() === Number(match[1])) return date.toISOString().slice(0, 10);
    }
  }
  return null;
}

// Listings whose own data names the date they were moved from: their start date is already the new one.
const movedFromElsewhere = new WeakSet<object>();

function blankEvent(title: string, startAt: string, eventUrl: string, document: FetchedDocument): EventEvidence {
  return {
    title, sourceEventUrl: eventUrl, sourcePageUrl: document.url, venueText: null, venueCountryCode: null,
    startAt, endAt: null, timezone: null, eventStatus: null, description: null,
    organiser: null, performers: [], sourceCategory: null, ticketUrl: null,
    ticketDomain: null, priceText: null, ageRestriction: null, eventImageUrl: null,
    sourceFingerprint: "", observedAt: document.observedAt, state: "DISCOVERED", confidence: null,
  };
}

function identityRef(sourceHash: string, kind: "html" | "ics", identity: string) {
  return `source:${sourceHash}:${kind}:${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
}
