import assert from "node:assert/strict";
import test from "node:test";
import { plausibleSpaceName } from "../src/nexus/source-discovery/extractors/name-safety.ts";
import { extractResourcesFromDocuments } from "../src/nexus/source-discovery/extractors/resources.ts";

const REFUSED = [
  // A call to action in front.
  "BOOK A MEETING ROOM SPACE", "Book Your Function Room", "Book the Ballroom", "Book Now", "Book Online",
  "Read More Farm Cottage", "Enquire Vineyard Cottage", "Enquire Now", "Discover Our Garden Room", "Explore the Orchard Suite",
  "View All Rooms", "See More Spaces", "Find Out More", "Click Here", "Reserve Your Table",
  // An event at a place, not a place.
  "Wedding Open Evenings Co. Down", "Wedding Open Day", "Open Weekend", "Wedding Bridal Fair Co. Down", "Summer Wedding Fayre",
  "Christmas Fair", "Village Summer Fayre", "Fayres", "Christmas Fayre Room", "Wedding Showround in County Down", "Private Show Rounds", "Wedding Showcase", "Viewing Evenings",
];
const KEPT = [
  "The Gallery Room", "The Pamper Room", "Farm Cottage", "The Showroom", "Wedding Barn", "Evening Bar", "The Book Room",
  "Book Room", "The Reading Room", "The Open Hearth", "Open Plan Studio", "The Fair View Suite", "Fairfax Hall", "The Round Room",
  "Discovery Suite", "The Viewing Gallery", "The Explorers Lounge", "The Fayre Room", "Fayre Barn",
];

test("calls to action and events at a place are not space names", () => {
  for (const name of REFUSED) assert.equal(plausibleSpaceName(name), false, name);
});

test("real room names that share a word with them are kept", () => {
  for (const name of KEPT) assert.equal(plausibleSpaceName(name), true, name);
});

// Every place a space name can come from on a page.
const PLACES: Array<[string, (name: string) => string]> = [
  ["list heading", (h) => `<h2>${h}</h2><dl><dt>Theatre</dt><dd>60</dd><dt>Banquet</dt><dd>40</dd></dl>`],
  ["table heading", (h) => `<h2>${h}</h2><table><tr><td>Theatre</td><td>60</td></tr><tr><td>Banquet</td><td>40</td></tr></table>`],
  ["section text", (h) => `<h2>${h}</h2><p>This room can accommodate up to 60 guests standing.</p>`],
  ["page heading", (h) => `<h1>${h}</h1><p>Up to 60 guests theatre style.</p>`],
  ["table row", (h) => `<table><tr><th>Room</th><th>Theatre</th><th>Banquet</th></tr><tr><td>${h}</td><td>60</td><td>40</td></tr></table>`],
];
const read = (html: string) => extractResourcesFromDocuments([{
  url: "https://example-lodge.test/spaces", finalUrl: "https://example-lodge.test/spaces", status: 200, contentType: "text/html",
  body: `<html><head><title>Example Lodge</title></head><body><main>${html}</main></body></html>`,
  sourceHash: "space-name-labels", observedAt: "2026-12-24T00:00:00.000Z",
} as unknown as Parameters<typeof extractResourcesFromDocuments>[0][number]], ["VENUE_FACTS"], "Example Lodge");
const spacesRead = (html: string) => read(html).venueFacts.flatMap((fact) => fact.fieldName === "spaces" ? [String(fact.value)]
  : fact.fieldName === "capacity" && (fact.value as { space: string | null }).space ? [(fact.value as { space: string }).space] : []);

test("an advert or button is refused as a room wherever it stands, and the figures stay with the venue", () => {
  for (const [place, page] of PLACES) {
    for (const name of ["BOOK A MEETING ROOM SPACE", "Read More Farm Cottage", "Wedding Open Evenings Co. Down", "Wedding Bridal Fair Co. Down", "Wedding Showround in County Down"])
      assert.deepEqual(spacesRead(page(name)), [], `${place}: ${name}`);
    assert.ok(spacesRead(page("The Gallery Room")).includes("The Gallery Room"), `${place}: real room lost`);
  }
});
