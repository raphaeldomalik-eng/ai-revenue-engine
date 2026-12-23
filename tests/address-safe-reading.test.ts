import assert from "node:assert/strict";
import test from "node:test";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";
import { vetAddress } from "../src/nexus/source-discovery/extractors/address-safety.ts";
import type { FetchedDocument } from "../src/nexus/source-discovery/types.ts";

// All text below is invented. No retained page content or real person appears in this file.
const page = (body: string, url = "https://hall.example/contact"): FetchedDocument => ({
  url, finalUrl: url, status: 200, contentType: "text/html", kind: "HTML", body,
  fetchedAt: "2026-12-23T00:00:00.000Z", sha256: "a".repeat(64),
} as unknown as FetchedDocument);
const addressesOf = (body: string, venue = "Example Hall") => extractFromFetchedDocuments([page(body)], ["IDENTITY"], venue)
  .identityFacts.filter((fact) => fact.fieldName === "address").map((fact) => String(fact.value));

test("MUST PASS: text from a visitor comment is never read as the venue address", () => {
  const html = `<html><body><h1>Example Hall</h1>
    <div id="comments" class="comment-list"><div class="comment"><p>Posted by Jane Placeholder: Address: 14 Imaginary Close, Faketown, ZZ9 9ZZ</p></div></div>
    <div id="respond"><form><label>Address</label><input name="a"></form></div></body></html>`;
  assert.deepEqual(addressesOf(html), []);
});

test("an HTML comment is never read as the address", () => {
  const html = `<html><body><h1>Example Hall</h1><!-- Address: 9 Old Lane, Nowhere, AB1 2CD --><p>Welcome</p></body></html>`;
  assert.deepEqual(addressesOf(html), []);
});

test("form labels and opening hours are never an address", () => {
  const html = `<html><body><h1>Example Hall</h1>
    <form><p>Address: First name Last name Sign up for news</p></form>
    <p>Address: Mon-Fri 9am-5pm opening hours, Sat closed</p></body></html>`;
  assert.deepEqual(addressesOf(html), []);
});

test("a legal footer is not the venue address", () => {
  const html = `<html><body><h1>Example Hall</h1><footer><p>Registered office: 1 Paper Street, Faketown, AB1 2CD. Company number 123456. All rights reserved.</p></footer></body></html>`;
  assert.deepEqual(addressesOf(html), []);
});

test("a real published address is still read, trimmed to the postcode", () => {
  const html = `<html><body><h1>Example Hall</h1><address>Example Hall, 3 Sample Road, Testville, AB1 2CD Sign up for our mailing list First name</address></body></html>`;
  assert.deepEqual(addressesOf(html), ["Example Hall, 3 Sample Road, Testville, AB1 2CD"]);
});

test("a street-number range is kept whole", () => {
  const html = `<html><body><h1>Example Hall</h1><p>Find us: 87-88 Sample Street, Testville, AB1 2CD</p></body></html>`;
  const found = addressesOf(html);
  assert.ok(found.every((value) => /^87.88 Sample Street/.test(value)), JSON.stringify(found));
});

test("vetAddress: label, phone prefix and repeats are removed; prose and form text are refused", () => {
  assert.equal(vetAddress("Address: 5 Test Lane, Testville, AB1 2CD"), "5 Test Lane, Testville, AB1 2CD");
  assert.equal(vetAddress("01234 567890• 5 Test Lane, Testville, AB1 2CD 01234 567890• 5 Test Lane, Testville, AB1 2CD"), "5 Test Lane, Testville, AB1 2CD");
  assert.equal(vetAddress("5 Test Lane, Testville, AB1 2CD 5 Test Lane, Testville, AB1 2CD 5 Test Lane, Testville, AB1 2CD"), "5 Test Lane, Testville, AB1 2CD");
  assert.equal(vetAddress("Thanks for a lovely evening, we will be back next year"), null);
  assert.equal(vetAddress("Leave a reply, Your email address will not be published, AB1 2CD"), null);
  assert.equal(vetAddress("5 Test Lane, Testville"), null);
  assert.equal(vetAddress("5 Test Lane, Testville", { structured: true }), "5 Test Lane, Testville");
});

// Must-pass per cause (invented text). Each wrong source must give a blank address, never a wrong one.
test("MUST PASS per cause: comment, form, legal footer, opening hours, phone, email", () => {
  const cases: Record<string, string> = {
    comment: `<div class="comments"><p>Great night! Address: 7 Made Up Road, Faketown, AB1 2CD</p></div>`,
    form: `<form><p>Address: 7 Made Up Road, Faketown, AB1 2CD</p><input name="x"></form>`,
    legalFooter: `<footer><p>Registered office: 7 Made Up Road, Faketown, AB1 2CD. Company number 01234567</p></footer>`,
    openingHours: `<p>Address: Open Mon-Fri 9am-5pm, Sat 10am-2pm, closed Sun</p>`,
    phone: `<p>Address: 7 Made Up Road, Faketown, 01234 567890, AB1 2CD</p>`,
    email: `<p>Address: 7 Made Up Road, Faketown, hello@example.test, AB1 2CD</p>`,
  };
  for (const [cause, body] of Object.entries(cases)) {
    assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1>${body}</body></html>`), [], cause);
  }
});

test("the venue name is kept in the stored address (identity verification reads it); display callers may strip it", () => {
  const html = `<html><body><h1>Example Hall</h1><address>Example Hall, 3 Sample Road, Testville, AB1 2CD</address></body></html>`;
  assert.deepEqual(addressesOf(html), ["Example Hall, 3 Sample Road, Testville, AB1 2CD"]);
  assert.equal(vetAddress("Example Hall, 3 Sample Road, Testville, AB1 2CD", { venueName: "Example Hall", stripVenueName: true }), "3 Sample Road, Testville, AB1 2CD");
});

// ---- Reviewer probes and replay-case shapes (invented text; no stored wording, no real person) ----
test("PRIVACY: a person's name in an <address> tag or byline is never the venue address", () => {
  assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1><address class="author">Written by Alex Example</address></body></html>`), []);
  assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1><article><address>Alex Example, Events Editor</address><p>News</p></article></body></html>`), []);
  assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1><address>Alex Example, Events Editor, AB1 2CD</address></body></html>`), [], "even with a postcode there is no street or place");
});

test("PRIVACY: a visitor's home address in a first-person sentence is refused", () => {
  assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1><div><p>Hi Alex Example, I live at 12 Sample Road, Testville AB1 2CD and want to hire</p></div></body></html>`), []);
  assert.equal(vetAddress("I live at 12 Sample Road, Testville AB1 2CD"), null);
  assert.equal(vetAddress("Thanks, we are at 12 Sample Road, Testville AB1 2CD"), null);
});

test("free page text needs a find-us or venue-name cue; a cued address is kept", () => {
  const cued = `<html><body><h1>Example Hall</h1><p>Find us at 12 Sample Road, Testville, AB1 2CD</p></body></html>`;
  assert.ok(addressesOf(cued).some((value) => /12 Sample Road, Testville, AB1 2CD/.test(value)), JSON.stringify(addressesOf(cued)));
  assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1><p>The council wrote to 12 Sample Road, Testville, AB1 2CD last week about bins</p></body></html>`), []);
});

test("replay shapes: sign-up form text, form-label prefix, hours suffix, registered office, contacts in address", () => {
  assert.equal(vetAddress("in our sign-up form and get notified for future events, special offers and more. * All fields are required. First Name Last Name"), null);
  const trimmedOrBlank = (value: string | null, acceptable: string) => assert.ok(value === null || value === acceptable, String(value));
  trimmedOrBlank(vetAddress("* First Name Last Name * indicates required field The Sample Mills Venue Sample Mills Brook Road, Testford, Bradford, West Yorkshire BD13 1QA"), "Brook Road, Testford, Bradford, West Yorkshire BD13 1QA");
  trimmedOrBlank(vetAddress("to find us or send us treats : 77-79 Sample Rd, Testmouth AB1 2CD We are open from 4pm on Mondays, 1pm on Tuesday Get in touch First Name * Last Name *"), "77-79 Sample Rd, Testmouth AB1 2CD");
  assert.equal(vetAddress("for the Example Society and each of its subsidiary companies is 1 Paper Mall, London AB1 2CD. Subsidiary companies:"), null);
  for (const value of [
    "12 Peak Square, Samplefield, Sheffield, South Yorkshire, AB1 2CD 0114 453 9476 hello@example.test",
    "* Get in Touch 01584 878 141 admin@example.test Assembly Rooms, 1 Mill Street, Testlow, AB1 2CD",
    "564 email us Carnegie Drive Testfermline, Fife, AB1 2CD",
  ]) { const got = vetAddress(value); assert.ok(got === null || (!/@|\d{4} \d{3}|email us|get in touch/i.test(got)), `${value} -> ${got}`); }
});

// ---- One rule for every reader: each excluded container x each page shape must give a blank address ----
test("MATRIX: comment, review, testimonial, blockquote, form and registered-office text never gives an address, whichever reader sees it", () => {
  const street = "12 Sample Road, Testville AB1 2CD";
  const shapes = [
    (s: string) => `<p>${s}</p>`,
    (s: string) => `<address>${s}</address>`,
    (s: string) => `<div class="address">${s}</div>`,
    (s: string) => `<p>Find us at ${s}</p>`,
    (s: string) => `<p>Address: ${s}</p>`,
    (s: string) => `<p>Alex Example, ${s}</p>`,
    (s: string) => `<p>Contact Alex Example at ${s}</p>`,
  ];
  const containers: Array<[string, (inner: string) => string]> = [
    ["comment", (i) => `<div class="comment">${i}</div>`],
    ["comments id", (i) => `<section id="comments">${i}</section>`],
    ["review", (i) => `<div class="review">${i}</div>`],
    ["testimonial", (i) => `<div class="testimonials">${i}</div>`],
    ["blockquote", (i) => `<blockquote>${i}</blockquote>`],
    ["form", (i) => `<form>${i}</form>`],
    ["hidden", (i) => `<div hidden>${i}</div>`],
  ];
  for (const [name, wrap] of containers) for (const [index, shape] of shapes.entries()) {
    const got = addressesOf(`<html><body><h1>Example Hall</h1>${wrap(shape(street))}</body></html>`);
    assert.deepEqual(got, [], `${name} / shape ${index}: ${JSON.stringify(got)}`);
  }
  for (const [index, shape] of shapes.entries()) {
    const got = addressesOf(`<html><body><h1>Example Hall</h1><footer>Registered office: ${shape("9 Finance Street, Testford EC1A 1BB")}</footer></body></html>`);
    assert.deepEqual(got, [], `registered office / shape ${index}: ${JSON.stringify(got)}`);
  }
  assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1><footer><p>Registered office: 9 Finance Street, Testford EC1A 1BB</p></footer></body></html>`), []);
  assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1><div class="comment"><p>Alex Example, 12 Sample Road, Testville AB1 2CD</p></div></body></html>`), []);
  assert.deepEqual(addressesOf(`<html><body><h1>Example Hall</h1><blockquote><p>Contact Alex Example at 12 Sample Road, Testville AB1 2CD</p></blockquote></body></html>`), []);
});

test("MATRIX control: the same address in an ordinary venue block is still read", () => {
  const got = addressesOf(`<html><body><h1>Example Hall</h1><p>Find us at 12 Sample Road, Testville AB1 2CD</p></body></html>`);
  assert.ok(got.some((value) => value.includes("12 Sample Road, Testville AB1 2CD")), JSON.stringify(got));
  const footer = addressesOf(`<html><body><h1>Example Hall</h1><footer><p>Example Hall, 1 High Street, Testville AB1 2CD</p></footer></body></html>`);
  assert.ok(footer.length >= 1, JSON.stringify(footer));
});

test("contact furniture before an address is dropped and the address kept (invented text)", () => {
  assert.equal(vetAddress("* Get in Touch 01234 567 890 hello@example.test Sample Rooms, 1 Mill Street, Testlow, AB1 2CD"), "Sample Rooms, 1 Mill Street, Testlow, AB1 2CD");
  assert.equal(vetAddress("564 email us Carnegie Drive Testfermline, Fife, AB1 2CD"), "Carnegie Drive Testfermline, Fife, AB1 2CD");
  assert.equal(vetAddress("· get directions 42 Jamaica Street, Testgow AB1 2CD"), "42 Jamaica Street, Testgow AB1 2CD");
  assert.equal(vetAddress("Message Send  Find Us Pier Place, Heerengracht Street Testtown, 8001 South Africa"), "Pier Place, Heerengracht Street Testtown, 8001 South Africa");
  assert.equal(vetAddress("12 Sample Road, Testville, AB1 2CD 01234 567 890 hello@example.test"), "12 Sample Road, Testville, AB1 2CD");
});
