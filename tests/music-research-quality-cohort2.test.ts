import test from "node:test";
import assert from "node:assert/strict";
import { extractIndustryMentions } from "../src/industry/extract.ts";
import { extractEventsFromDocuments } from "../src/nexus/source-discovery/extractors/events.ts";
import { normaliseFirstPartyEvents } from "../src/discovery/first-party.ts";
import { assessStaticRetrieval, hasUnrenderedTourWidget } from "../src/nexus/source-discovery/spa.ts";
import { identityProfile } from "../src/nexus/source-discovery/extractors/profiles.ts";
import type { FetchedDocument } from "../src/nexus/source-discovery/types.ts";

function htmlDoc(url: string, body: string): FetchedDocument {
  return {
    url,
    kind: "HTML",
    contentType: "text/html; charset=utf-8",
    body,
    bytes: Buffer.byteLength(body, "utf8"),
    sourceHash: "hash-test",
    observedAt: "2026-12-15T05:30:00.000Z",
  };
}

test("Publisher: Young Songs classifies as ORGANISATION (Nexus-eligible) rather than PERSON", () => {
  const doc = htmlDoc("https://www.arloparksofficial.com/contact", `
    <html><body>
      <p>Label: Transgressive Records</p>
      <p>Publisher: Young Songs</p>
    </body></html>
  `);
  const res = extractIndustryMentions({
    documents: [doc],
    result: { eventCandidates: [], publicContacts: [] },
    source: { subjectKey: "artist:arlo-parks", entityType: "CREATIVE_ENTITY", label: "Arlo Parks", sourceUrl: "https://www.arloparksofficial.com/", locality: null },
    resultRef: "nexus_executor_results:c2-arlo",
    observedAt: "2026-12-15T05:30:00.000Z",
  });
  const pub = res.mentions.find((m) => m.relation === "PUBLISHED_BY");
  assert.ok(pub, "expected PUBLISHED_BY mention for Young Songs");
  assert.equal("kind" in pub.to ? pub.to.kind : null, "ORGANISATION");
  assert.equal("name" in pub.to ? pub.to.name : null, "Young Songs");
  const label = res.mentions.find((m) => m.relation === "SIGNED_TO");
  assert.ok(label, "expected SIGNED_TO mention for Transgressive Records");
  assert.equal("kind" in label.to ? label.to.kind : null, "ORGANISATION");
});

test("Meta description label prose, multi-line heading contact blocks, and management/press domains extract cleanly", () => {
  const doc = htmlDoc("https://currentsofficial.com/", `
    <html>
      <head>
        <meta name="description" content="Official website and merchandise store for Currents. The Way It Ends out now via Sharptone Records!">
      </head>
      <body>
        <h3>Management</h3>
        <p>Good Fight Entertainment</p>
        <h3>Press</h3>
        <p>Atom Splitter PR</p>
      </body>
    </html>
  `);
  const res = extractIndustryMentions({
    documents: [doc],
    result: {
      eventCandidates: [],
      publicContacts: [
        { type: "EMAIL", value: "agent@unitedtalent.com", purpose: "BOOKINGS", label: "Bookings", sourceUrl: "https://currentsofficial.com/contact", reviewRequired: false },
      ] as never,
    },
    source: { subjectKey: "artist:currents", entityType: "CREATIVE_ENTITY", label: "Currents", sourceUrl: "https://currentsofficial.com/", locality: null },
    resultRef: "nexus_executor_results:c2-currents",
    observedAt: "2026-12-15T05:30:00.000Z",
  });
  assert.ok(res.mentions.some((m) => m.relation === "SIGNED_TO" && "name" in m.to && m.to.name === "Sharptone Records"));
  assert.ok(res.mentions.some((m) => m.relation === "MANAGES" && "name" in m.from && m.from.name === "Good Fight Entertainment"));
  assert.ok(res.mentions.some((m) => m.relation === "REPRESENTS_PR" && "name" in m.from && m.from.name === "Atom Splitter PR"));
  assert.ok(res.mentions.some((m) => m.relation === "BOOKS" && "name" in m.from && m.from.name === "Unitedtalent"));
});

test("Shopify-sized HTML with embedded Bandsintown widget triggers EMBEDDED_TOUR_WIDGET until JSON-LD events render", () => {
  const filler = "Official merch store item ".repeat(40);
  const unrendered = `<html><body><main>${filler}<a class="bit-widget-initializer" data-artist-name="Bleed From Within"></a><script src="https://widget.bandsintown.com/main.min.js"></script></main></body></html>`;
  const before = assessStaticRetrieval(unrendered);
  assert.equal(before.shell, false, "storefront body is >400 chars so not a thin SPA shell");
  assert.equal(hasUnrenderedTourWidget(unrendered), true);
  assert.ok(before.signals.includes("EMBEDDED_TOUR_WIDGET"));

  const rendered = `<html><head><script type="application/ld+json">{"@type":"MusicEvent","name":"Bleed From Within","startDate":"2026-11-10T19:00:00Z"}</script></head><body><main>${filler}<a class="bit-widget-initializer"></a></main></body></html>`;
  assert.equal(hasUnrenderedTourWidget(rendered), false);
});

test("JSON-LD MusicEvent preserves venue locality and country without stamping GB onto international shows or country as city", () => {
  const doc = htmlDoc("https://www.westsidecowboy.com/", `
    <html><head>
      <script type="application/ld+json">[
        {"@type":"MusicEvent","name":"Westside Cowboy at Barrowland","startDate":"2027-03-23T19:00:00Z","location":{"@type":"Place","name":"Barrowland","address":{"@type":"PostalAddress","addressLocality":"Glasgow","addressCountry":"GB"}}},
        {"@type":"MusicEvent","name":"Westside Cowboy at duo MUSIC EXCHANGE","startDate":"2027-03-03T19:00:00Z","location":{"@type":"Place","name":"duo MUSIC EXCHANGE","address":{"@type":"PostalAddress","addressLocality":"Tokyo","addressCountry":"Japan"}}},
        {"@type":"MusicEvent","name":"Westside Cowboy Country-As-City Guard","startDate":"2027-04-01T19:00:00Z","location":{"@type":"Place","name":"Mystery Hall","address":{"@type":"PostalAddress","addressLocality":"United Kingdom","addressCountry":"United Kingdom"}}}
      ]</script>
    </head><body>Tour</body></html>
  `);
  const extracted = extractEventsFromDocuments([doc]);
  assert.equal(extracted.eventCandidates.length, 3);
  const { events } = normaliseFirstPartyEvents(
    { eventCandidates: extracted.eventCandidates } as never,
    {
      originatingProduct: "prestige_nexus",
      scopeKey: null,
      market: "GB",
      workItemId: "w-1",
      resultRef: "nexus_executor_results:c2-wc",
      sourceSubject: { subjectKey: "artist:wc", entityType: "CREATIVE_ENTITY", label: "Westside Cowboy", locality: null, sourceUrl: "https://www.westsidecowboy.com/" },
    },
    "Europe/London",
  );
  const glasgow = events.find((e) => e.venue?.label === "Barrowland");
  const tokyo = events.find((e) => e.venue?.label === "duo MUSIC EXCHANGE");
  const guard = events.find((e) => e.venue?.label === "Mystery Hall");
  assert.equal(glasgow?.venue?.locality, "Glasgow");
  assert.equal(glasgow?.venue?.countryCode, "GB");
  assert.equal(tokyo?.venue?.locality, "Tokyo");
  assert.equal(tokyo?.venue?.countryCode, "JP");
  assert.equal(guard?.venue?.locality, null, "country name must never be stored as locality");
  assert.equal(guard?.venue?.countryCode, "GB");
});

test("Artist bio, discography, releases and press pages are prioritised by identityProfile", () => {
  assert.ok(identityProfile.linkDimensions("https://fontainesdc.com/pages/music", "Music").includes("IDENTITY:NAME"));
  assert.ok(identityProfile.linkDimensions("https://example.band/bio", "Biography").includes("IDENTITY:NAME"));
  assert.ok(identityProfile.linkDimensions("https://example.band/releases", "Releases").includes("IDENTITY:NAME"));
  assert.ok(identityProfile.linkDimensions("https://example.band/press", "EPK").includes("IDENTITY:NAME"));
});
