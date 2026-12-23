// Every page here is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { headingNamesSite, titlePartNamingSite } from "../src/nexus/source-discovery/extractors/name-safety.ts";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";

const read = (title: string, heading: string, venueName = "") => extractFromFetchedDocuments([{
  url: "https://lanternlive.example/", body: `<html><head><title>${title}</title></head><body><h1>${heading}</h1></body></html>`,
  contentType: "text/html", kind: "HTML", sourceHash: "x", observedAt: "2026-12-23T00:00:00.000Z",
} as never], ["IDENTITY"], venueName).identityFacts.filter((fact) => fact.fieldName === "explicitVenueName").map((fact) => fact.value);

test("a heading is borne out by the title or the address", () => {
  assert.equal(headingNamesSite("Lantern Live Agency", "Home", "https://lanternlive.example/"), true);
  assert.equal(headingNamesSite("Copper Hall", "Copper Hall | Tickets", "https://site.example/"), true);
  assert.equal(headingNamesSite("Summer tour announced", "Lantern Live", "https://lanternlive.example/"), false);
  assert.equal(headingNamesSite("Under maintenance", "Under maintenance", "https://lanternlive.example/"), false);
});

test("without a held name an unsupported heading is not a name; with one nothing changes", () => {
  assert.deepEqual(read("Lantern Live", "Summer tour announced"), []);
  assert.deepEqual(read("Lantern Live", "Lantern Live Agency"), ["Lantern Live Agency"]);
  assert.deepEqual(read("Home", "Summer tour announced", "Copper Hall"), ["Summer tour announced"]);
  assert.deepEqual(read("", "Copper Hall"), ["Copper Hall"]);
});

test("the one title part the address bears out is the name when none is held", () => {
  assert.equal(titlePartNamingSite("Lantern Live | Booking Agents", "https://lanternlive.example/"), "Lantern Live");
  assert.equal(titlePartNamingSite("Trees | 2000trees Festival", "https://2000trees.example/"), "Trees | 2000trees Festival");
  assert.equal(titlePartNamingSite("Booking Agents | Bristol", "https://lanternlive.example/"), "Booking Agents | Bristol");
  // A place or a second word of the name is never cut off, and the name is never cut down to it.
  for (const [title, url] of [
    ["The Lantern Rooms | Bristol", "https://lanternroomsbristol.example/"],
    ["Tin Roof | Margate", "https://margate.example/"],
    ["Lantern Live | Leeds", "https://leedsmusic.example/"],
    ["Salt | Pepper", "https://pepper.example/"],
    ["Mango | Midnight Records", "https://midnightrecords.example/"],
  ]) assert.equal(titlePartNamingSite(title!, url!), title);
});
