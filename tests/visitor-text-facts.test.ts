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

const factsOf = (html: string, field: string) => read(html).venueFacts.filter((fact) => fact.fieldName === field).map((fact) => String(fact.value));

test("1. a question answered with a refusal is no positive fact; a question answered otherwise keeps its answer (helper and page)", () => {
  assert.equal(trimFactText("parking", "On-site parking? No, sorry"), null);
  assert.equal(trimFactText("wifi", "Free wifi? Unfortunately not"), null);
  assert.equal(trimFactText("parking", "On-site parking? Yes, 50 free spaces"), "On-site parking? Yes, 50 free spaces");
  assert.equal(trimFactText("avProduction", "projector! Find out more"), "projector");
  assert.ok(!factsOf("<p>On-site parking? No, sorry</p>", "parking").some((value) => /^on-site parking$/i.test(value)));
  assert.ok(!factsOf("<p>Free wifi? Unfortunately not</p>", "wifi").some((value) => /^free wifi$/i.test(value)));
  assert.ok(factsOf("<p>On-site parking? Yes, 50 free spaces</p>", "parking").some((value) => /50 free spaces/.test(value)));
});

test("2. public transport with real content stays, with only a phone list or provider name it goes (helper and page)", () => {
  for (const text of ["Public transport: Northern Line and DLR", "Public transport: ferry from Woolwich Pier", "Public transport: Overground and airport shuttle, 2 miles", "Public transport: 200 metres from the 42 bus"]) {
    assert.equal(trimFactText("publicTransport", text), text, text);
  }
  assert.equal(trimFactText("publicTransport", "Public transport: Traveline 0871 200 22 33"), null);
  assert.equal(trimFactText("publicTransport", "Public transport: Arriva"), null);
  assert.ok(factsOf("<p>Public transport: Northern Line and DLR</p>", "publicTransport").some((value) => /Northern Line/.test(value)));
  assert.ok(factsOf("<p>Public transport: ferry from Woolwich Pier</p>", "publicTransport").some((value) => /ferry/.test(value)));
});

test("3. a postcode cut needs upper case and a valid ending, so a bus time is not a postcode (helper and page)", () => {
  assert.equal(trimFactText("publicTransport", "Bus stop served by X1 7am to 11pm daily"), "Bus stop served by X1 7am to 11pm daily");
  assert.equal(trimFactText("wifi", "Free wifi AB1 2DE"), "Free wifi");
  assert.equal(trimFactText("wifi", "Free wifi AB1 2CD"), "Free wifi AB1 2CD");
  assert.ok(factsOf("<p>Bus stop served by X1 7am to 11pm daily</p>", "publicTransport").some((value) => /11pm daily/.test(value)));
});

test("4. nothing dangles after a cut (helper and page)", () => {
  assert.equal(trimFactText("parking", "Car park, please email us to book"), "Car park");
  assert.equal(trimFactText("parking", "Car park for or by call us on 01234 567 890"), "Car park");
  assert.ok(factsOf("<p>Car park, please email us to book</p>", "parking").every((value) => !/please$/i.test(value)));
});

test("5. a number range or a year pair is not a phone number (helper and page)", () => {
  assert.equal(trimFactText("parking", "Car park open 2026-2027 1000 spaces"), "Car park open 2026-2027 1000 spaces");
  assert.equal(trimFactText("parking", "Car park 01234 567 890"), "Car park");
  assert.equal(trimFactText("parking", "Car park +44 1234 567890"), "Car park");
  assert.ok(factsOf("<p>Car park open 2026-2027 1000 spaces</p>", "parking").some((value) => /2026-2027 1000/.test(value)));
});

test("6. the venue's own address inside a feedback container is kept; a visitor's is not (page)", () => {
  const page = `<div class="feedback"><p>Bookings: hire@examplehall.co.uk</p><p>Alex says write to alex.visitor@visitormail.co.uk</p></div>`;
  const values = read(page).publicContacts.map((contact) => String(contact.value).toLowerCase());
  assert.ok(values.includes("hire@examplehall.co.uk"), JSON.stringify(values));
  assert.ok(!values.some((value) => value.includes("visitor")), JSON.stringify(values));
});
