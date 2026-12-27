// A held name with a leading "The" is matched without it only when the site states the held postcode.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assessVenue } from "../src/nexus/source-discovery/venue-verdict.ts";

const url = "https://lanternhall.example/";
function site(name: string, postalCode: string | null, address = url) {
  const json = JSON.stringify({ "@context": "https://schema.org", "@type": "Organization", name, address: { "@type": "PostalAddress", streetAddress: "1 Test Row", addressLocality: "Bristol", ...(postalCode ? { postalCode } : {}) } });
  const body = `<html><head><title>${name}</title><meta property="og:site_name" content="${name}"><script type="application/ld+json">${json}</script></head><body><h1>${name}</h1><p>${"Live music and theatre every week in the heart of the city. ".repeat(6)}</p></body></html>`;
  return { url: address, body, contentType: "text/html", bytes: body.length, sourceHash: createHash("sha256").update(body).digest("hex"), observedAt: "2026-12-27T09:00:00.000Z", kind: "HTML" as const };
}
const decide = (held: string, heldAddress: string, document: ReturnType<typeof site>) => assessVenue(held, {
  country: "GB", heldAddress, evidenceRef: null, finalUrl: document.url, documents: [document],
  context: { locality: "Bristol", existingFacts: [], territory: "GB", targetWebsite: document.url } as unknown as Parameters<typeof assessVenue>[1]["context"],
});

test("the site's name without The verifies when it states the held postcode", () => {
  assert.equal(decide("The Lantern Hall", "1 Test Row, Bristol BS1 1AA", site("Lantern Hall", "BS1 1AA")).verified, true);
});

test("a different business of the same name in the same town is not accepted", () => {
  for (const postcode of ["BS8 4ZZ", "BS1 1AB", null])
    assert.equal(decide("The Lantern Hall", "1 Test Row, Bristol BS1 1AA", site("Lantern Hall", postcode)).verified, false, String(postcode));
  assert.equal(decide("The Lantern Hall", "Bristol", site("Lantern Hall", "BS1 1AA")).verified, false, "no held postcode");
});

test("a longer name at the same postcode is another business", () => {
  const dental = site("Lantern Hall Dental Practice", "BS1 1AA", "https://lanternhalldental.example/");
  assert.equal(decide("The Lantern Hall", "1 Test Row, Bristol BS1 1AA", dental).verified, false);
});

test("one remaining word is too little to drop The", () => {
  assert.equal(decide("The Lantern", "1 Test Row, Bristol BS1 1AA", site("Lantern", "BS1 1AA", "https://somewhere.example/")).verified, false);
});
