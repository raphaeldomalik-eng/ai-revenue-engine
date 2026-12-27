import assert from "node:assert/strict";
import test from "node:test";
import { decidingEvidence } from "../src/nexus/source-discovery/deciding-evidence.ts";

test("keeps postcodes and whether the stated name is the venue's beside each page hash, never a name or contact and a recorded keep-until date", () => {
  const url = "https://www.yonder40events.com/?ref=someone@example.com";
  const fact = (fieldName: string, value: string) => ({ fieldName, value, sourceUrl: url });
  const kept = decidingEvidence({
    venueName: "Bar Yonder", country: "GB", observedAt: "2026-12-26T17:09:00.000Z", documents: [{ url, sourceHash: "a".repeat(64) }],
    identityFacts: [fact("siteName", "Jane Example Events"), fact("explicitVenueName", "Call 020 7946 0000"),
      fact("operatorName", "bookings@example.com"), fact("address", "Harbour Rooms, 2 Quay Road, tel 020 7946 0000, BS1 4ZZ"),
      fact("siteDescription", "Write to someone@example.com")],
  });
  assert.equal(kept.keepUntil, "2027-03-26");
  assert.deepEqual(kept.pages, [{ sourceHash: "a".repeat(64), statesName: true, statesVenueName: false, postcodes: ["BS1 4ZZ"] }]);
  assert.doesNotMatch(JSON.stringify(kept), /@|7946|Quay|Jane|yonder40/);
});

test("a South African telephone number is not read as a postcode", () => {
  const url = "https://example.co.za/";
  const read = (address: string) => decidingEvidence({ venueName: "Bar Yonder", country: "ZA", observedAt: "2026-12-26T00:00:00.000Z",
    documents: [{ url, sourceHash: "b".repeat(64) }], identityFacts: [{ fieldName: "address", value: address, sourceUrl: url }] }).pages[0]!.postcodes;
  assert.deepEqual(read("12 Quay Road, tel 082 555 1234"), []);
  assert.deepEqual(read("12 Quay Road, Exampleton, 8001, South Africa"), ["8001"]);
});
test("the stored record matches names as the reason does, and reads South African addresses whole", () => {
  const url = "https://example.co.za/";
  const page = (country: "GB" | "ZA", venueName: string, fieldName: string, value: string) => decidingEvidence({ venueName, country, observedAt: "2026-12-26T00:00:00.000Z",
    documents: [{ url, sourceHash: "c".repeat(64) }], identityFacts: [{ fieldName, value, sourceUrl: url }] }).pages[0]!;
  for (const name of ["Fox and Hounds", "Museum of Zedland", "Zonk's Tavern"]) assert.equal(page("GB", name, "siteName", name).statesVenueName, true, name);
  assert.deepEqual(page("ZA", "Bar Yonder", "address", "12 Quay Road, Exampleton, 2196, Gauteng").postcodes, ["2196"]);
  assert.deepEqual(page("ZA", "Bar Yonder", "address", "12 Quay Road, tel 082\u2013555\u20131234").postcodes, []);
  assert.deepEqual(page("ZA", "Bar Yonder", "address", "12 Quay Road, tel 082/555/1234").postcodes, []);
});

test("a longer or different name is not the venue's, and no other four figures are kept as a postcode", () => {
  const url = "https://example.co.za/";
  const page = (venueName: string, fieldName: string, value: string) => decidingEvidence({ venueName, country: "ZA", observedAt: "2026-12-26T00:00:00.000Z",
    documents: [{ url, sourceHash: "d".repeat(64) }], identityFacts: [{ fieldName, value, sourceUrl: url }] }).pages[0]!;
  for (const [held, stated] of [["The Crown", "The Rose and Crown"], ["The Bell", "The Bell Jar Cafe"], ["\u00d8l", "L Bar"], ["\u0411\u0430\u0440 1", "Studio 1"]] as const)
    assert.equal(page(held, "siteName", stated).statesVenueName, false, `${held} / ${stated}`);
  for (const address of ["12 Main Road, Tel 021 555, 1234", "Since 1987 South Africa", "Exampleton, sam.lee.1987", "Exampleton, PO Box 4821", "Exampleton, ext 4321"])
    assert.deepEqual(page("Bar Yonder", "address", address).postcodes, [], address);
  assert.deepEqual(page("Bar Yonder", "address", "460 President Street, Silverton, Pretoria, 0184 South Africa").postcodes, ["0184"]);
});
