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

