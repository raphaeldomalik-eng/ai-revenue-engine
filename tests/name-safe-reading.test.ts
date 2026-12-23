import assert from "node:assert/strict";
import test from "node:test";
import { cleanVenueNameCandidate as clean } from "../src/nexus/source-discovery/extractors/name-safety.ts";

// Invented names only.
test("welcome lines, about prefixes and separators are reduced to the name", () => {
  assert.equal(clean("Welcome to The Sample Arms"), "The Sample Arms");
  assert.equal(clean("About The Example Bars"), "The Example Bars");
  assert.equal(clean("SAMPLE TOWN | Club | Sampleton, UK"), "SAMPLE TOWN");
  assert.equal(clean("Example Yard | Testchester Central"), "Example Yard | Testchester Central");
});

test("taglines, banners, menu labels and browser notices are not names", () => {
  for (const bad of [
    "Eat, drink & stay by the river.", "The 2026/27 Classical Season", "A true independent bar with the best breakfast in town",
    "FOOD & DRINK", "KENT'S LARGEST NIGHTCLUB", "Your web browser is out of date.", "Sampleton's premier live music venue",
    "\"A community place for classes, groups and private hire\"",
  ]) assert.equal(clean(bad), null, bad);
});


test("MUST KEEP: real rooms and their capacities survive; headings, packages, shows and bedrooms do not", async () => {
  const { extractFromFetchedDocuments } = await import("../src/nexus/source-discovery/crawler.ts");
  const doc = { url: "https://hall.example/rooms", finalUrl: "https://hall.example/rooms", status: 200, contentType: "text/html", kind: "HTML", fetchedAt: "2026-12-23T00:00:00.000Z", sha256: "b".repeat(64),
    body: `<html><body><h1>Rooms</h1><table><tr><th>Room</th><th>Theatre</th><th>Banquet</th></tr>
      <tr><td>College Suite</td><td>120</td><td>80</td></tr><tr><td>Trinity Suite</td><td>60</td><td>40</td></tr>
      <tr><td>Frequently Asked Questions</td><td>450</td><td>300</td></tr><tr><td>Tripadvisor</td><td>130</td><td>90</td></tr>
      <tr><td>This package includes</td><td>200</td><td>150</td></tr><tr><td>Double Bedroom</td><td>2</td><td>2</td></tr></table></body></html>` };
  const ex = extractFromFetchedDocuments([doc as never], ["VENUE_FACTS"], "Example Hall");
  const spaces = ex.venueFacts.filter((f) => f.fieldName === "spaces").map((f) => String(f.value));
  const capSpaces = ex.venueFacts.filter((f) => f.fieldName === "capacity").map((f) => (f.value as { space: string | null }).space);
  for (const keep of ["College Suite", "Trinity Suite"]) { assert.ok(spaces.includes(keep), `${keep} kept: ${spaces}`); assert.ok(capSpaces.includes(keep), `${keep} capacity kept`); }
  for (const drop of ["Frequently Asked Questions", "Tripadvisor", "This package includes", "Double Bedroom"]) {
    assert.ok(!spaces.includes(drop) && !capSpaces.includes(drop), `${drop} dropped`);
  }
});
