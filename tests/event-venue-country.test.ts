import assert from "node:assert/strict";
import test from "node:test";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";
import { normaliseFirstPartyEvents } from "../src/discovery/first-party.ts";
import { mapTicketmasterEvent } from "../src/discovery/ticketmaster.ts";
import type { FetchedDocument } from "../src/nexus/source-discovery/types.ts";

const observedAt = "2026-12-22T12:00:00.000Z";
const doc = (url: string, body: string): FetchedDocument => ({ url, body, contentType: "text/html", bytes: Buffer.byteLength(body), sourceHash: `hash:${url}`, observedAt, kind: "HTML" });

const ld = (event: Record<string, unknown>) => `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "MusicEvent", startDate: "2027-03-05T20:00:00+00:00", ...event })}</script>`;
const footer = "<footer>Westside Cowboy, 12 Quay Street, Galway H91 AB12, Ireland</footer>";
const ukFooter = "<footer>The Hall, 1 High Street, Leeds LS1 4AB</footer>";

test("venueCountryCode is present on every event: ISO-2 from the page, or null", () => {
  const named = extractFromFetchedDocuments([doc("https://x.example/gigs", ld({ name: "A", url: "https://x.example/a", location: { name: "Stage", address: { addressCountry: "Ireland" } } }))], ["EVENTS"]);
  assert.equal(named.eventCandidates[0]!.venueCountryCode, "IE");
  const silent = extractFromFetchedDocuments([doc("https://x.example/gigs", ld({ name: "B", url: "https://x.example/b", location: { name: "Stage" } }))], ["EVENTS"]);
  assert.ok("venueCountryCode" in silent.eventCandidates[0]!);
  assert.equal(silent.eventCandidates[0]!.venueCountryCode, null);
});

test("an overseas gig on a UK venue's page is not filed as GB (Westside Cowboy case)", () => {
  const body = ld({ name: "Folk Night", url: "https://uk.example/folk", location: { name: "Westside Cowboy, Galway, Ireland" } }) + ukFooter;
  const [event] = extractFromFetchedDocuments([doc("https://uk.example/gigs", body)], ["EVENTS"], "The Hall").eventCandidates;
  assert.equal(event!.venueCountryCode, "IE");
});

test("a venue's own site with a UK address on the page gives GB only to an event that inherits that venue", () => {
  const inherited = ld({ name: "Own Night", url: "https://uk.example/own" }) + ukFooter;
  assert.equal(extractFromFetchedDocuments([doc("https://uk.example/gigs", inherited)], ["EVENTS"], "The Hall").eventCandidates[0]!.venueCountryCode, "GB");
  const other = ld({ name: "Away Night", url: "https://uk.example/away", location: { name: "Somewhere Else" } }) + ukFooter;
  assert.equal(extractFromFetchedDocuments([doc("https://uk.example/gigs2", other)], ["EVENTS"], "The Hall").eventCandidates[0]!.venueCountryCode, null);
  assert.equal(extractFromFetchedDocuments([doc("https://uk.example/gigs3", inherited)], ["EVENTS"]).eventCandidates[0]!.venueCountryCode, null, "not a venue site: nothing inferred");
});

test("a non-UK address on a venue's page does not become GB", () => {
  const body = ld({ name: "Own Night", url: "https://ie.example/own" }) + footer;
  assert.equal(extractFromFetchedDocuments([doc("https://ie.example/gigs", body)], ["EVENTS"], "Westside Cowboy").eventCandidates[0]!.venueCountryCode, null);
});

test("first-party events do not fall back to the scope market for the venue country", () => {
  const candidate = { title: "T", sourceEventUrl: "https://x.example/e", sourcePageUrl: "https://x.example/", venueText: "Stage", startAt: "2027-03-05T20:00:00Z", timePrecision: "EXPLICIT_INSTANT", performers: [], sourceFingerprint: "f", observedAt, venueCountryCode: null };
  const context = { market: "GB", resultRef: "r", sourceSubject: { subjectKey: "s", entityType: "VENUE", label: "Stage", locality: null, sourceUrl: "https://x.example/" } };
  const { events } = normaliseFirstPartyEvents({ eventCandidates: [candidate] } as never, context as never, "Europe/London");
  assert.equal(events[0]!.venue!.countryCode, null);
  assert.equal(events[0]!.market, "GB", "market is unchanged");
});

test("Ticketmaster: the venue record's country, never the scope's", () => {
  const base = { id: "e1", name: "Show", url: "https://www.ticketmaster.co.uk/e1", dates: { start: { localDate: "2027-03-05", dateTime: "2027-03-05T20:00:00Z" } } };
  const withCountry = mapTicketmasterEvent({ ...base, _embedded: { venues: [{ id: "v", name: "V", country: { countryCode: "IE" } }] } } as never, { market: "GB" }, observedAt)!;
  assert.equal(withCountry.venue!.countryCode, "IE");
  const without = mapTicketmasterEvent({ ...base, _embedded: { venues: [{ id: "v", name: "V" }] } } as never, { market: "GB" }, observedAt)!;
  assert.equal(without.venue!.countryCode, null);
  assert.equal(without.market, "GB", "market stays the scope market");
});

test("ordinary page text is not a UK postcode", () => {
  for (const text of ["Download MP3 2nd single", "Q4 1st release", "v2 3rd edition", "Track B2 5th", "St Helier JE2 4WD", "St Peter Port GY1 1AA", "Douglas IM1 1EE"]) {
    const inherited = ld({ name: "Own Night", url: "https://uk.example/own" }) + `<footer>${text}</footer>`;
    assert.equal(extractFromFetchedDocuments([doc("https://uk.example/gigs", inherited)], ["EVENTS"], "The Hall").eventCandidates[0]!.venueCountryCode, null, text);
    const named = ld({ name: "Named", url: "https://uk.example/n", location: { name: `Stage, ${text}` } });
    assert.equal(extractFromFetchedDocuments([doc("https://uk.example/gigs2", named)], ["EVENTS"]).eventCandidates[0]!.venueCountryCode, null, text);
  }
});

test("real UK addresses are recognised", () => {
  for (const text of ["The Hall, 1 High Street, Leeds LS1 4AB", "10 Downing Street, London SW1A 2AA", "Cardiff CF10 1AA", "Belfast BT1 5GS"]) {
    const named = ld({ name: "Named", url: "https://uk.example/n", location: { name: `Stage, ${text}` } });
    assert.equal(extractFromFetchedDocuments([doc("https://uk.example/gigs2", named)], ["EVENTS"]).eventCandidates[0]!.venueCountryCode, "GB", text);
  }
});