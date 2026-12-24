import assert from "node:assert/strict";
import test from "node:test";
import { extractResourcesFromDocuments, NAME_CONFIRMED, NAME_UNCONFIRMED } from "../src/nexus/source-discovery/extractors/resources.ts";
import { extractEventsFromDocuments, statedNewDate } from "../src/nexus/source-discovery/extractors/events.ts";
import { identityName } from "../src/industry/replay.ts";
import { sourceName } from "../src/industry/extract.ts";

const page = (head: string, body = "") => ({ url: "https://quaylantern.example/", body: `<html><head>${head}</head><body>${body}</body></html>`, contentType: "text/html", bytes: 100, sourceHash: "h", observedAt: "2026-12-23T00:00:00.000Z", kind: "HTML" as const });
const siteName = (head: string, body = "") => {
  const fact = extractResourcesFromDocuments([page(head, body)], ["IDENTITY"]).identityFacts.find((item) => item.fieldName === "siteName");
  return fact ? [fact.value, fact.confidence ?? null] : null;
};
const og = (name: string) => `<meta property="og:site_name" content="${name}">`;

test("a tagline is cut only where the site shows its own name elsewhere", () => {
  assert.deepEqual(siteName(`<title>Lantern Sounds | Tickets and dates | 4 May</title>${og("Lantern Sounds")}`), ["Lantern Sounds", NAME_CONFIRMED]);
  assert.deepEqual(siteName(`<title>Quay Lantern | Home of loud nights</title>`), ["Quay Lantern", NAME_CONFIRMED]);
  assert.deepEqual(siteName(`<title>Quay Lantern | Home of loud nights</title>${og("Quay Lantern")}`), ["Quay Lantern", NAME_CONFIRMED]);
  // Nothing on the page says which part is the name: the name is marked unconfirmed.
  assert.deepEqual(siteName(`<title>Sunfield Weekender 2027 – The biggest party</title>`), ["Sunfield Weekender", NAME_UNCONFIRMED]);
});

test("a publishing company or short name in structured data does not replace the site's name", () => {
  const ld = `<script type="application/ld+json">{"@type":"Organization","name":"Ember Records"}</script>`;
  assert.deepEqual(siteName(`<title>Harbour Map Music</title>${og("Harbour Map Music")}${ld}`), ["Harbour Map Music", NAME_CONFIRMED]);
});

test("a new date is used only when the words state a whole one", () => {
  assert.equal(statedNewDate("This event has been rescheduled to 22nd March 2027."), "2027-03-22");
  assert.equal(statedNewDate("Postponed until Saturday 3 Sept 2027"), "2027-09-03");
  assert.equal(statedNewDate("Rescheduled to 22nd March."), null);
  assert.equal(statedNewDate("Moved to the upstairs room, 4 May 2027"), null);
  assert.equal(statedNewDate("Rescheduled to 31 February 2027"), null);
});

test("an event marked rescheduled or cancelled is never current on the old date", () => {
  const event = (status: string, description: string) => {
    const ld = JSON.stringify({ "@type": "MusicEvent", name: "Lantern Night", url: "https://quaylantern.example/night", startDate: "2027-02-08T20:00:00Z", endDate: "2027-02-08T23:00:00Z", eventStatus: `https://schema.org/${status}`, description, location: { "@type": "Place", name: "Quay Lantern" } });
    return extractEventsFromDocuments([page(`<script type="application/ld+json">${ld}</script>`)], { venueName: "" }).eventCandidates[0]!;
  };
  const moved = event("EventRescheduled", "This event has been rescheduled to 22nd March 2027.");
  assert.deepEqual([new Date(moved.startAt).toISOString(), moved.endAt, moved.timePrecision], ["2027-03-22T00:00:00.000Z", null, "DATE_ONLY"]);
  assert.match(moved.eventStatus!, /Rescheduled/, "the status is kept");
  assert.equal(event("EventRescheduled", "New date to be confirmed.").startAt, "2027-02-08T20:00:00Z");
  assert.equal(event("EventCancelled", "Cancelled.").startAt, "2027-02-08T20:00:00Z");
});

test("a subdomain or a general word never confirms a name, and a stated name beats a tagline title", () => {
  const onHost = (host: string, head: string) => {
    const facts = extractResourcesFromDocuments([{ ...page(head), url: `https://${host}/` }], ["IDENTITY"]).identityFacts.filter((fact) => fact.fieldName === "siteName");
    return facts.length ? [facts[0]!.value, facts[0]!.confidence ?? null] : null;
  };
  for (const [host, word] of [["events.lanternhall.example", "Events"], ["shop.lanternhall.example", "Shop"], ["livemusic.example", "Live Music"], ["home.example", "Home"], ["tickets.lanternhall.co.uk", "Tickets"]] as const) {
    const got = onHost(host, `<title>${word} | ${word}</title>${og(word)}`);
    assert.ok(got === null || got[1] !== NAME_CONFIRMED, `${host}: ${JSON.stringify(got)}`);
  }
  assert.deepEqual(onHost("events.lanternhall.co.uk", `<title>Lantern Hall | What is on</title>${og("Lantern Hall")}`), ["Lantern Hall", NAME_CONFIRMED]);
  // The title alone confirms only the part that is the registered domain, and never a general word.
  assert.deepEqual(onHost("lanternhall.example", `<title>Lantern Hall! | Nights out</title>`), ["Lantern Hall!", NAME_CONFIRMED]);
  assert.notEqual(onHost("lanternhall.example", `<title>Quay Rooms</title>`)?.[1], NAME_CONFIRMED);
  for (const [host, word] of [["venue.example", "Venue"], ["theclub.example", "The Club"], ["events.example", "Events"]] as const) assert.notEqual(onHost(host, `<title>${word}</title>`)?.[1], NAME_CONFIRMED, word);
  const facts = [{ fieldName: "siteName", value: "Dancing till late in the old town", confidence: NAME_UNCONFIRMED }, { fieldName: "tradingName", value: "Lantern Hall" }];
  assert.equal(identityName(facts, ["siteName", "tradingName"]), "Lantern Hall");
  for (const word of ["About Us", "Welcome To The", "Contact", "www.lanternhall.example"]) assert.equal(identityName([{ fieldName: "tradingName", value: word }], ["tradingName"]), null, word);
  assert.equal(sourceName("About Us", "https://lanternhall.example/"), "lanternhall.example");
});

test("only words that give the event's new date move it", () => {
  for (const words of ["Postponed; tickets remain valid until 5 June 2027.", "Rescheduled. Refunds are available until 1 May 2027.", "The show is postponed, doors open as before on 3 May 2027.",
    "Postponed. Published 2 January 2027.", "This night has moved. Tickets on sale from 4 April 2027.", "Postponed to allow refurbishment since 3 March 2027."]) assert.equal(statedNewDate(words), null, words);
  assert.equal(statedNewDate("Now rescheduled from 8 February 2027 to 22 March 2027. Tickets remain valid."), "2027-03-22");
  assert.equal(statedNewDate("Postponed and now taking place on Friday 7 May 2027."), "2027-05-07");
  assert.equal(statedNewDate("New date: 9th June 2027."), "2027-06-09");
});

test("moved with no new date stated is postponed; a listing that names its old date keeps its new one", () => {
  const event = (extra: Record<string, unknown>) => {
    const ld = JSON.stringify({ "@type": "MusicEvent", name: "Lantern Night", url: "https://quaylantern.example/night", startDate: "2027-02-08T20:00:00Z", eventStatus: "https://schema.org/EventRescheduled", location: { "@type": "Place", name: "Quay Lantern" }, ...extra });
    return extractEventsFromDocuments([page(`<script type="application/ld+json">${ld}</script>`)], { venueName: "" }).eventCandidates[0]!;
  };
  // Nothing on the page doubts the listed date: it is the new one, and no old date was given.
  for (const description of ["Tickets stay valid until 5 June 2027.", "Rescheduled to 8 February.", null]) {
    const kept = event({ description });
    assert.match(kept.eventStatus!, /Rescheduled/, String(description));
    assert.equal(kept.startAt, "2027-02-08T20:00:00Z");
    assert.equal(kept.previousDateNotGiven, true);
  }
  for (const description of ["This night is postponed.", "New date to be confirmed.", "Rescheduled to 22nd March."]) {
    assert.match(event({ description }).eventStatus!, /Postponed/, description);
    assert.equal(event({ description }).startAt, "2027-02-08T20:00:00Z");
  }
  assert.match(event({ previousStartDate: "2027-01-04T20:00:00Z" }).eventStatus!, /Rescheduled/);
});

test("the site's own name goes before a slogan, a description and an edition year", () => {
  const facts = (host: string, head: string, body = "") => extractResourcesFromDocuments([{ ...page(head, body), url: `https://${host}/` }], ["IDENTITY"]).identityFacts;
  const name = (host: string, head: string, body = "") => identityName(facts(host, head, body), ["placeName", "tradingName", "siteName", "explicitVenueName"]);
  const slogan = "<h1>The town's small loud room</h1>";
  assert.equal(name("lanternlive.example", `<title>Home</title>${og("Lantern Live")}`, slogan), "Lantern Live");
  assert.equal(facts("lanternlive.example", `<title>Home</title>${og("Lantern Live")}`, slogan).some((fact) => fact.fieldName === "explicitVenueName"), false);
  assert.equal(name("3000firs.example", "<title>FIRS | 3000firs Music Festival UK</title>"), "3000firs");
  assert.equal(name("sunfield.example", "<title>Sunfield Festival 2027 – The town's biggest party</title>"), "Sunfield");
  assert.equal(name("quaypr.example", "<title>Ada Quay PR Consultancy - Music PR Company, Music Marketing</title>"), "Ada Quay PR Consultancy");
  // A real separator, a year in the name, a year the site states, and names that only look alike.
  assert.equal(name("salt-and-ash.example", `<title>Salt - Ash | Tickets</title>${og("Salt - Ash")}`), "Salt - Ash");
  assert.equal(name("studio2019.example", "<title>Studio 2019</title>"), "Studio 2019");
  assert.equal(name("sunfield.example", `<title>Sunfield 2027</title>${og("Sunfield 2027")}`), "Sunfield 2027");
  assert.equal(name("lantern.example", "<title>Lantern Records</title>"), "Lantern Records");
  // A builder's or ticket seller's name is never the site's.
  assert.equal(name("lantern.example", `<title>Home</title>${og("WordPress")}`, "<h1>Lantern Hall</h1>"), "Lantern Hall");
  const seller = `<script type="application/ld+json">{"@type":"Organization","name":"Eventbrite"}</script>`;
  assert.equal(name("lantern.example", `<title>Lantern Hall</title>${seller}`, "<h1>Lantern Hall</h1>"), "Lantern Hall");
});
