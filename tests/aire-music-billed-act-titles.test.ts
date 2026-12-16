import assert from "node:assert/strict";
import test from "node:test";
import { inferPerformersFromEventTitle } from "../src/discovery/first-party.ts";

const VENUE = "The Earl Haig Club";
const bill = (title: string) => inferPerformersFromEventTitle(title, VENUE);

// Titles retained from earlhaigclub.com (Prestige-Nexus#137 acceptance).
test("series and room billings name the act, not the night", () => {
  for (const [title, acts] of [
    ["Monday Jam Session with Ken Woods", ["Ken Woods"]],
    ["Monday Jam Session with The BC 60's", ["The BC 60's"]],
    ["Monday Jam Session with Tattsyrup", ["Tattsyrup"]],
    ["Friday Night Live with The Bella C Collins Band", ["The Bella C Collins Band"]],
    ["Saturday Night Live with the Rattlesnake Band", ["The Rattlesnake Band"]],
    ["Sunday Sessions with Expecting Company", ["Expecting Company"]],
    ["Strictly Acoustic with Andy Johnson", ["Andy Johnson"]],
    ["Christmas with Snatch It Back & Special Guests", ["Snatch It Back"]],
    ["The Red Hot Pokers at The Earl Haig Club Concert Room", ["The Red Hot Pokers"]],
    ["Rockin 58 at the Earl Haig Club Bar", ["Rockin 58"]],
    ["Band of Friends", ["Band of Friends"]],
    ["Yes Please (Yes Tribute)", ["Yes Please"]],
  ] as const) assert.deepEqual(bill(title), acts, title);
});

test("nights with no named act stay unnamed", () => {
  for (const title of [
    "Quiz Night at the Earl Haig Club Bar", "Rockers Reunion at The Earl Haig Club", "Sandboys at The Earl Haig Club Bar",
    "Dolly Parton & Country Legends Tribute Night", "The Jug Band Marie Curie Fundraiser, held in memory of Alun Morris.",
    "Comedy Night with Sam Jones", "Monday Jam Session with Special Guests", "Christmas with Friends",
  ]) assert.deepEqual(bill(title), [], title);
  assert.deepEqual(bill("Life Support"), ["Life Support"]);
});