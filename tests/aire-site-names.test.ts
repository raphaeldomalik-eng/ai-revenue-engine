import assert from "node:assert/strict";
import test from "node:test";
import { extractResourcesFromDocuments, NAME_CONFIRMED, NAME_UNCONFIRMED } from "../src/nexus/source-discovery/extractors/resources.ts";
import { extractEventsFromDocuments, statedNewDate } from "../src/nexus/source-discovery/extractors/events.ts";

const page = (head: string, body = "") => ({ url: "https://quaylantern.example/", body: `<html><head>${head}</head><body>${body}</body></html>`, contentType: "text/html", bytes: 100, sourceHash: "h", observedAt: "2026-12-23T00:00:00.000Z", kind: "HTML" as const });
const siteName = (head: string, body = "") => {
  const fact = extractResourcesFromDocuments([page(head, body)], ["IDENTITY"]).identityFacts.find((item) => item.fieldName === "siteName");
  return fact ? [fact.value, fact.confidence ?? null] : null;
};
const og = (name: string) => `<meta property="og:site_name" content="${name}">`;

test("a tagline is cut only where the site shows its own name elsewhere", () => {
  assert.deepEqual(siteName(`<title>Lantern Sounds | Tickets and dates | 4 May</title>${og("Lantern Sounds")}`), ["Lantern Sounds", NAME_CONFIRMED]);
  assert.deepEqual(siteName(`<title>Quay Lantern | Home of loud nights</title>`), ["Quay Lantern", NAME_CONFIRMED]);
  // Nothing on the page says which part is the name: the name is marked unconfirmed.
  assert.deepEqual(siteName(`<title>Sunfield Weekender 2027 – The biggest party</title>`), ["Sunfield Weekender 2027", NAME_UNCONFIRMED]);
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
