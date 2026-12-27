import assert from "node:assert/strict";
import test from "node:test";
import { ladderCandidates } from "../src/nexus/search/discovery-ladder.ts";
import { registeredDomain } from "../src/nexus/source-discovery/network.ts";
import { registrableDomain as siteDomain } from "../src/nexus/source-discovery/site-identity.ts";
import { acceptVenueEmail, registrableDomain as venueDomain } from "../src/nexus/venue-email.ts";

test("names under a shared second level are separate sites in every domain rule", () => {
  for (const [host, own] of [["hlt.uk.com", "hlt.uk.com"], ["www.hlt.uk.com", "hlt.uk.com"], ["tickets.hlt.uk.com", "hlt.uk.com"], ["hall.gb.net", "hall.gb.net"], ["band.za.com", "band.za.com"], ["choir.school.za", "choir.school.za"], ["hall.za.net", "hall.za.net"], ["hall.za.org", "hall.za.org"], ["office.hall.co.uk", "hall.co.uk"], ["shop.hall.com", "hall.com"]]) {
    assert.deepEqual([venueDomain(host), siteDomain(host), registeredDomain(host)], [own, own, own], host);
  }
  assert.equal(siteDomain("uk.com"), null);
  assert.equal(venueDomain("oak.area.sch.uk"), "oak.area.sch.uk");
  const relationship = (email: string) => {
    const verdict = acceptVenueEmail(email, "https://hlt.uk.com/contact", "Harbour Lantern Theatre");
    return verdict.accepted ? verdict.relationship : verdict.reason;
  };
  assert.equal(relationship("bookings@hlt.uk.com"), "VERIFIED_SITE_DOMAIN");
  assert.equal(relationship("bookings@otherhall.uk.com"), "PUBLISHED_ON_VERIFIED_SITE");
});

test("a venue's own uk.com homepage is put forward after the first search", () => {
  const own = { url: "https://hlt.uk.com/", title: "Harbour Lantern Theatre: Home", snippet: "A theatre in the heart of Saltby." };
  const tourism = { url: "https://visit-the-coast.example/things-to-do/harbour-lantern-theatre", title: "Harbour Lantern Theatre | Coast", snippet: "Harbour Lantern Theatre, Saltby, ZZ1 1ZZ" };
  const identity = { country: "GB" as const, name: "Harbour Lantern Theatre", locality: "Saltby", address: "Quay Road, Saltby AB1 2CD", now: Date.parse("2026-12-27T12:00:00.000Z") };
  const found = ladderCandidates([{ source: "WEB", query: "q", provider: "p", observedAt: "2026-12-27T11:00:00.000Z", results: [own, tourism] }], identity).candidates;
  assert.equal(found[0]?.websiteSeed, "https://hlt.uk.com/");
});
