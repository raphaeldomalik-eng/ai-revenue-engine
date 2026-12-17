import test from "node:test";
import assert from "node:assert/strict";
import { inferPerformersFromEventTitle } from "../src/discovery/first-party.ts";
import { sourceName } from "../src/industry/extract.ts";

const CLUB = "The Earl Haig Club";
const bill = (title: string, venue: string | null = CLUB) => inferPerformersFromEventTitle(title, venue, CLUB);

test("an act billed at the house is named, whichever room or address the listing uses", () => {
  assert.deepEqual(bill("James Oliver Band Christmas Eve at The Earl Haig Bar", "23 Penlline Road, Whitchurch, CF14 2AA Cardiff"), ["James Oliver Band"]);
  assert.deepEqual(bill("The Jedis, Christmas Eve at The Earl Haig Club Bar", "23 Penlline Road, Whitchurch"), ["The Jedis"]);
});

test("a country qualifier marks a one-word act and a closing full stop is dropped", () => {
  assert.deepEqual(bill("Man (Wales)"), ["Man"]);
  assert.deepEqual(bill("The Midnight Riders."), ["The Midnight Riders"]);
  assert.deepEqual(bill("Friday Live with The Band R.E.M."), ["The Band R.E.M."]);
});

test("evenings, dates and pastimes billed at the house name nobody", () => {
  for (const title of ["Quiz Night at the Earl Haig Club Bar", "Christmas at The Earl Haig Club", "Darts at The Earl Haig Bar",
    "Jazz at The Earl Haig Club", "Live Music at The Earl Haig Club", "Rockers Reunion at The Earl Haig Club", "Monday Night Jam Session"]) {
    assert.deepEqual(bill(title), [], title);
  }
});

test("page-title wording is never recorded as a source's name", () => {
  const url = "https://www.oldmarketassembly.co.uk/";
  assert.equal(sourceName("Christmas", url), "oldmarketassembly.co.uk");
  assert.equal(sourceName("Welcome to", url), "oldmarketassembly.co.uk");
  assert.equal(sourceName("ABOUT US…", url), "oldmarketassembly.co.uk");
  assert.equal(sourceName("Home - Cocomo", url), "Cocomo");
  assert.equal(sourceName("Home | The Bamboo", url), "The Bamboo");
  assert.equal(sourceName("Welcome to Lesedi", url), "Lesedi");
  assert.equal(sourceName("Welcome — we are happy to have you here.", url), "oldmarketassembly.co.uk");
  assert.equal(sourceName("Welcome to our Local Lapa.", url), "oldmarketassembly.co.uk");
  assert.equal(sourceName("Old Market Assembly", url), "Old Market Assembly");
  assert.equal(sourceName("The Christmas Steps", url), "The Christmas Steps");
  assert.equal(sourceName("Tom-Tom Club - Bristol", url), "Tom-Tom Club - Bristol");
});
