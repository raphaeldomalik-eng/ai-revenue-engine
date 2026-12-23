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

// ---- Names: real venues must survive (invented analogues of the reviewer's cases) ----
test("MUST KEEP: real venue names that contain menu-like words", () => {
  assert.equal(clean("Whitechapel Gallery"), "Whitechapel Gallery");
  assert.equal(clean("Royal Events Centre"), "Royal Events Centre");
  assert.equal(clean("The Ticket Hall"), "The Ticket Hall");
  assert.equal(clean("Wham Bam Club!"), "Wham Bam Club!");
  assert.equal(clean("Contact Theatre"), "Contact Theatre");
  assert.equal(clean("About Thyme"), "About Thyme");
  assert.equal(clean("About The Example Bars"), "The Example Bars");
});

test("a menu label on its own is not a name; the held venue name always survives", () => {
  for (const label of ["Events", "Contact us", "Gallery", "Tickets", "Food & Drink", "What's on"]) assert.equal(clean(label), null, label);
  assert.equal(clean("Whitechapel Gallery | Events", "Whitechapel Gallery"), "Whitechapel Gallery");
});

test("a clipped name ending in and, &, of, the, at, for or with is never published", () => {
  for (const clipped of ["OXFORD EXAMPLE HOTEL AND", "Example Hotel &", "Hall of the", "Example Arms at", "Rooms for", "Spa with"]) assert.equal(clean(clipped), null, clipped);
  assert.equal(clean("Example Hotel & Spa"), "Example Hotel & Spa");
  assert.equal(clean("Example Hotel and Spa | 4 Star Hotel"), "Example Hotel and Spa | 4 Star Hotel");
});

// ---- Capacity: page furniture, advice and packages never become a room or a venue capacity ----
test("capacity: headings, review sites, FAQ, packages and advice give nothing; a real room still works", async () => {
  const { extractFromFetchedDocuments } = await import("../src/nexus/source-discovery/crawler.ts");
  const run = (body: string, url = "https://hall.example/events") => {
    const doc = { url, finalUrl: url, status: 200, contentType: "text/html", kind: "HTML", fetchedAt: "2026-12-23T00:00:00.000Z", sha256: "c".repeat(64), body: `<html><body><h1>Example Hall</h1>${body}</body></html>` };
    const ex = extractFromFetchedDocuments([doc as never], ["VENUE_FACTS"], "Example Hall");
    return ex.venueFacts.filter((f) => f.fieldName === "capacity").map((f) => [(f.value as { space: string | null }).space, (f.value as { count: number }).count]);
  };
  assert.deepEqual(run(`<h2>Frequently Asked Questions</h2><p>What is the capacity? We can host up to 450 guests for a reception.</p>`), []);
  assert.deepEqual(run(`<h2>Tripadvisor</h2><p>Great wedding, reception capacity 130 guests.</p>`), []);
  assert.deepEqual(run(`<h2>Step 3: check the exits</h2><p>A standing capacity of 100 needs two exits.</p>`), []);
  assert.deepEqual(run(`<h2>This package includes</h2><p>Reception for up to 200 guests.</p>`), []);
  assert.deepEqual(run(`<h2>Need to know</h2><p>Maximum capacity 200 standing.</p>`), []);
  assert.deepEqual(run(`<h2>Tailored to you</h2><p>Dinner for up to 120 guests, capacity 120 seated.</p>`), []);
  assert.deepEqual(run(`<h2>Venue capacity</h2><p>A standing capacity of 100 needs two exits.</p>`, "https://hall.example/guides/venue-capacity-guide"), [], "advice article page");
  const real = run(`<h2>Elibank Suite</h2><p>Capacity 80 theatre.</p>`);
  assert.ok(real.some(([space, count]) => space === "Elibank Suite" && count === 80), JSON.stringify(real));
});
