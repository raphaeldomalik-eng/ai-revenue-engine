import assert from "node:assert/strict";
import test from "node:test";
import { assessWebsiteIdentity } from "../src/nexus/official-website-discovery.ts";
import { boundStoredCrawlWarnings } from "../src/nexus/executor.ts";

// Second-20 diagnostics (2026-12-13): the inventory held EN6 2HN for a theatre whose own site,
// on a domain spelling the full venue name, states EN6 2HZ in the same postcode sector.
const assess = (finalUrl: string, address: string, heldAddress = "EN6 2HN", venueName = "Wyllyotts Theatre") => assessWebsiteIdentity({
  venueName, country: "GB", heldAddress, context: { locality: "Enfield", existingFacts: [] }, finalUrl,
  identityFacts: [{ fieldName: "siteName", value: venueName, sourceUrl: finalUrl }, { fieldName: "address", value: address, sourceUrl: finalUrl }],
});

test("a venue-named domain with an address in the held postcode sector is the same venue", () => {
  const r = assess("https://wyllyottstheatre.co.uk/", "Wyllyotts Theatre, Wyllyotts Place, Darkes Lane, Potters Bar, EN6 2HZ");
  assert.equal(r.verified, true);
  assert.ok(r.signals.includes("first-party address in the held postcode sector"));
});

test("another sector, or a domain that does not spell the venue name, is still a conflict", () => {
  assert.equal(assess("https://wyllyottstheatre.co.uk/", "Darkes Lane, Potters Bar, EN6 5AB").reason, "ADDRESS_POSTCODE_CONFLICT");
  assert.equal(assess("https://whatsonpottersbar.co.uk/", "Darkes Lane, Potters Bar, EN6 2HZ").reason, "ADDRESS_POSTCODE_CONFLICT");
  assert.equal(assess("https://clockbarn.co.uk/", "Clock Barn, GU8 4AB", "GU8 4AY", "Clock Barn Hall").reason, "ADDRESS_POSTCODE_CONFLICT");
});

test("a result stored before the warnings bound replays within the contract", () => {
  const long = "Evidence gaps (" + "VENUE_FACTS:parking, ".repeat(30) + ") remain beyond the finite crawl budget.";
  const stored = { evidence: [{ payload: { firstPassAcquisition: { crawl: { requestCount: 6, warnings: [long, long, "  "] } }, note: { warnings: ["kept as is"] } } }] };
  const replayed = boundStoredCrawlWarnings(stored);
  const warnings = replayed.evidence[0]!.payload.firstPassAcquisition.crawl.warnings;
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.length <= 256);
  assert.deepEqual(replayed.evidence[0]!.payload.note.warnings, ["kept as is"], "only crawl summaries are bounded");
  assert.equal(stored.evidence[0]!.payload.firstPassAcquisition.crawl.warnings.length, 3, "the stored value is not mutated");
});
