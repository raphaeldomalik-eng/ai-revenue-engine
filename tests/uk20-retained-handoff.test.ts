import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildRetainedHandoff, descriptiveSourcePage, productListCopy } from "../scripts/uk20/retained-handoff.ts";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");

test("programme, gig and menu pages never supply description or room evidence", () => {
  assert.equal(descriptiveSourcePage("https://www.oldbridgeinn.co.uk/events"), false);
  assert.equal(descriptiveSourcePage("https://www.oldbridgeinn.co.uk/events/haiver"), false);
  assert.equal(descriptiveSourcePage("https://brewoodjubileehall.co.uk/live-music-%26-events"), false);
  assert.equal(descriptiveSourcePage("https://www.the-brook.com/events/listening-room-live-sessions/"), false);
  assert.equal(descriptiveSourcePage("https://weymouthpavilion.com/weddings-events/ocean-room/"), true);
  assert.equal(descriptiveSourcePage("https://brewoodjubileehall.co.uk/private-hire-%26-enquiries"), true);
  assert.equal(descriptiveSourcePage("https://weymouthpavilion.com/"), true);
});

function receipt(ordinal: number, body: string) {
  const url = "https://hall.example/hire/";
  const observedAt = "2026-11-20T13:27:00.000Z";
  const page = { url, sha256: sha(body), observedAt };
  return {
    page,
    receipt: {
      number: ordinal, listingId: "00000000-0000-4000-8000-000000000001", canonicalId: "00000000-0000-4000-8000-000000000002",
      venueName: "Example Hall",
      source: { finalUrl: "https://hall.example/", documents: [{ url, body, bytes: body.length, contentType: "text/html", sourceHash: sha(body), observedAt, kind: "HTML" }] },
    },
  };
}

test("held ordinals are refused and retained bodies must match their hashes", () => {
  const { page, receipt: r } = receipt(14, "<h2>Ballroom</h2><p>Up to 200 guests</p>");
  assert.throws(() => buildRetainedHandoff(r as never, "x", [page]), /UK20_HELD:14:FURTHER_EVIDENCE/);
  const ok = receipt(3, "<h2>Ballroom</h2><p>Up to 200 guests</p>");
  assert.throws(() => buildRetainedHandoff(ok.receipt as never, "x", [{ ...ok.page, sha256: "0".repeat(64) }]), /RETAINED_PAGES_MISMATCH/);
  const tampered = structuredClone(ok.receipt);
  tampered.source.documents[0]!.body += " ";
  assert.throws(() => buildRetainedHandoff(tampered as never, "x", [ok.page]), /RETAINED_BODY_HASH_MISMATCH/);
});

test("prepared handoff binds every field to its retained page and withholds contacts and images", () => {
  const { page, receipt: r } = receipt(3,
    `<html><head><meta name="description" content="Example Hall is a riverside venue available for private hire, weddings and conferences."></head>
     <body><h2>Ballroom</h2><p>The capacity for a fully seated event in the Ballroom is approximately 180 or for a standing non-seated event 300.</p>
     <p>Contact events@hall.example</p><img src="/hall.jpg" alt="Ballroom"></body></html>`);
  const h = buildRetainedHandoff(r as never, "receipt-sha", [page]);
  assert.equal(h.ordinal, 3);
  for (const field of [...h.descriptionEvidence, ...h.spaces, ...h.capacities, ...h.practicalFacts]) {
    assert.equal(field.pageSha256, page.sha256);
    assert.ok(field.evidenceRef.startsWith(`source:${page.sha256}:`));
  }
  assert.deepEqual(
    h.capacities.filter((c) => c.space === "Ballroom").map((c) => [c.layout, c.count]),
    [["seated", 180], ["standing", 300]],
  );
  assert.equal(h.withheld.reason, "CONTACT_ROUTING_AND_IMAGE_RIGHTS_NOT_CLEARED");
  assert.ok(!JSON.stringify(h).includes("events@hall.example"));
});

test("accommodation pages and drinks lists never become venue descriptions", () => {
  assert.equal(descriptiveSourcePage("https://www.oldbridgeinn.co.uk/stay"), false);
  assert.equal(productListCopy("Craft beer and Ale fans are well looked after, with rotating guest beers. Cider drinkers can enjoy Aspall, and there is a selection of whites, reds and Prosecco."), true);
  assert.equal(productListCopy("A fresh and versatile space that can accommodate up to 200 delegates."), false);
});
