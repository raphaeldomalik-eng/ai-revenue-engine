import assert from "node:assert/strict";
import test from "node:test";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";
import { trimFactText, withoutVisitorText } from "../src/nexus/source-discovery/extractors/address-safety.ts";

type Extractor = "IDENTITY" | "VENUE_FACTS" | "PUBLIC_CONTACT" | "SOURCE_CLASSIFICATION";
const read = (bodyHtml: string, extractors: Extractor[] = ["IDENTITY", "VENUE_FACTS", "PUBLIC_CONTACT", "SOURCE_CLASSIFICATION"]) =>
  extractFromFetchedDocuments([{ url: "https://www.examplehall.co.uk/contact", body: `<html><head><title>Example Hall</title></head><body><h1>Example Hall</h1>${bodyHtml}</body></html>`, contentType: "text/html", bytes: bodyHtml.length, sourceHash: "h", observedAt: "2026-12-23T00:00:00Z", kind: "HTML" }], extractors, "Example Hall");

test("a facility fact stops at contact furniture, an address or a phone number (invented text)", () => {
  assert.equal(trimFactText("wifi", "Wifi Find Us 1 High Street, Testville AB1 2CD 01234 567 890"), "Wifi");
  assert.equal(trimFactText("avProduction", "projector! Find out more FIND US / CALL US 01234 567 890"), "projector");
  assert.equal(trimFactText("wifi", "free wifi throughout the building"), "free wifi throughout the building");
  assert.equal(trimFactText("parking", "car park with 40 spaces, call us on 01234 567 890"), "car park with 40 spaces");
  assert.equal(trimFactText("publicTransport", "public transport Traveline 0871 200 22 33 Metro 0191 123 4567"), null);
  assert.equal(trimFactText("publicTransport", "public transport 01234 567 890"), null);
  assert.equal(trimFactText("publicTransport", "public transport links: Testville station is a 5 minute walk"), "public transport links: Testville station is a 5 minute walk");
  assert.equal(trimFactText("publicTransport", "train station 200 metres away"), "train station 200 metres away");
});

test("on a page, a facility fact does not carry the contact block that follows it", () => {
  const facts = read(`<p>Free wifi Find Us 1 High Street, Testville AB1 2CD 01234 567 890</p><p>Public transport 0871 200 22 33</p>`).venueFacts;
  const wifi = facts.filter((fact) => fact.fieldName === "wifi").map((fact) => String(fact.value));
  assert.ok(wifi.length >= 1 && wifi.every((value) => !/find us|01234|AB1/i.test(value)), JSON.stringify(wifi));
  assert.equal(facts.filter((fact) => fact.fieldName === "publicTransport").length, 0);
});

test("visitor containers are removed from the page, and a page without any is returned untouched", () => {
  const plain = `<html><body><h1>Example Hall</h1><p>Free wifi.</p></body></html>`;
  assert.equal(withoutVisitorText(plain), plain);
  const withComment = `<html><body><h1>Example Hall</h1><p>Free wifi.</p><div class="comment-body"><p>Alex says: email alex@visitormail.co.uk, there is a projector and a car park</p></div><footer>Contact</footer></body></html>`;
  const stripped = withoutVisitorText(withComment);
  assert.ok(!/alex|visitormail\.co\.uk|projector/i.test(stripped) && /Free wifi/.test(stripped) && /Contact/.test(stripped), stripped);
});

test("no contact and no facility fact is taken from inside a comment container (invented text)", () => {
  const page = `<p>Bookings: hire@examplehall.co.uk</p><section class="comments-area"><div class="comment-body"><p>Alex says: write to alex.visitor@visitormail.co.uk or ring 01234 567 890. There is a projector and a car park.</p></div></section>`;
  const result = read(page);
  const values = result.publicContacts.map((contact) => String(contact.value).toLowerCase());
  assert.ok(values.some((value) => value.includes("hire@examplehall.co.uk")), JSON.stringify(values));
  assert.ok(!values.some((value) => value.includes("visitor") || value.includes("01234")), JSON.stringify(values));
  assert.ok(!result.publicContacts.some((contact) => /alex/i.test(String(contact.label ?? ""))));
  assert.equal(result.venueFacts.filter((fact) => ["avProduction", "parking"].includes(fact.fieldName)).length, 0);
});

test("an email in the venue's own footer is still read when a comment section exists", () => {
  const page = `<div class="comments"><p>Alex: hi</p></div><footer><p>Email: office@examplehall.co.uk</p></footer>`;
  const values = read(page).publicContacts.map((contact) => String(contact.value).toLowerCase());
  assert.ok(values.includes("office@examplehall.co.uk"), JSON.stringify(values));
});
