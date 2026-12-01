// Generic, offline conversion of a retained UK-20 direct-source receipt into a
// field-level Resources handoff. The current AIRE extractor is re-run over the
// receipt's own hash-verified page bodies: no network, provider or AI call.
// Contacts and images are withheld (routing and image rights are not cleared).
import { createHash } from "node:crypto";
import { extractFromFetchedDocuments } from "../../src/nexus/source-discovery/crawler.ts";
import type { FetchedDocument } from "../../src/nexus/source-discovery/types.ts";
import { venuePageTier } from "../../src/nexus/source-discovery/venue/page-tier.ts";

export const UK20_COHORT = "ENR16-UK20-20261120";
export const UK20_HOLDS: ReadonlyMap<number, string> = new Map([
  [1, "IDENTITY"], [2, "IDENTITY"], [14, "FURTHER_EVIDENCE"], [16, "IDENTITY"],
]);

export type RetainedPage = { url: string; sha256: string; observedAt: string; origin?: "RETAINED_20261120" | "TARGETED_20261201" };
export type Provenance = { sourceUrl: string; observedAt: string; pageSha256: string; evidenceRef: string };

export type RetainedHandoffV2 = {
  type: "AIRE_RETAINED_SOURCE_HANDOFF_V2";
  cohort: string;
  ordinal: number;
  listingId: string;
  canonicalVenueId: string;
  venueName: string;
  officialUrl: string;
  sourceReceiptSha256: string;
  pages: RetainedPage[];
  descriptionEvidence: Array<{ text: string } & Provenance>;
  spaces: Array<{ name: string } & Provenance>;
  capacities: Array<{ space: string | null; layout: string; count: number; statement: string; reviewRequired: boolean } & Provenance>;
  practicalFacts: Array<{ fieldName: string; value: string } & Provenance>;
  withheld: { contacts: number; images: number; reason: string };
};

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

// Pages describing what is on (gigs, programme, tickets, menus) are not
// evidence of what the venue is or offers for hire; their copy must never
// become the venue description or a room. Genuine hire pages that mention
// events (e.g. "/weddings-events/ocean-room/") remain eligible.
const PROGRAMME_PATH = /(?:^|[\/_-])(?:events?|whats-?on|what-s-on|live-music|gigs?|listings?|programme|tickets?|blog|news)(?:[\/_-]|$)/i;
const HIRE_PATH = /(?:^|[\/_&%-])(?:hire|weddings?|functions?|conferenc\w*|meetings?|corporate)(?:[\/_&%-]|$)/i;
const GENERIC_SPACE = /^(?:spaces?|rooms?|venues?|our (?:spaces|rooms|venue)|the venue|hire|private hire)$/i;

/** Drinks lists and menus describe what is sold, not the venue. */
export function productListCopy(text: string): boolean {
  const terms = text.match(/\b(?:beers?|ales?|ipa|lagers?|ciders?|wines?|prosecco|cocktails?|spirits?|gins?|whites|reds|menus?|dishes)\b/gi) ?? [];
  return terms.length >= 3;
}

/** Whether a retained page may supply description or room evidence. */
export function descriptiveSourcePage(url: string, venueName = ""): boolean {
  let path: string;
  try { path = decodeURIComponent(new URL(url).pathname); } catch { return false; }
  if (PROGRAMME_PATH.test(path) && !HIRE_PATH.test(path)) return false;
  if (/(?:^|\/)(?:stay|accommodation|bedrooms?|rooms?-\d+)(?:\/|$)/i.test(path)) return false;
  return venuePageTier(url, "", venueName) !== 4;
}

type RetainedReceipt = {
  number: number;
  listingId: string;
  canonicalId: string;
  venueName: string;
  seed?: string;
  source: { finalUrl?: string | null; documents: FetchedDocument[] };
};

/** Verify every retained page body against its recorded hash and the expected page list. */
export function verifiedDocuments(receipt: RetainedReceipt, expectedPages: RetainedPage[]): FetchedDocument[] {
  const documents = receipt.source?.documents ?? [];
  const actual = documents.map((d) => ({ url: d.url, sha256: d.sourceHash, observedAt: d.observedAt }));
  if (JSON.stringify(actual) !== JSON.stringify(expectedPages)) throw new Error(`RETAINED_PAGES_MISMATCH:${receipt.number}`);
  for (const doc of documents) {
    if (sha256(doc.body) !== doc.sourceHash) throw new Error(`RETAINED_BODY_HASH_MISMATCH:${receipt.number}:${doc.url}`);
  }
  return documents;
}

/** Supplementary official pages fetched by targeted acquisition after the original crawl. */
export function verifiedSupplementary(documents: FetchedDocument[], origin: string): FetchedDocument[] {
  for (const doc of documents) {
    if (new URL(doc.url).origin !== origin) throw new Error(`SUPPLEMENTARY_CROSS_ORIGIN:${doc.url}`);
    if (sha256(doc.body) !== doc.sourceHash) throw new Error(`SUPPLEMENTARY_BODY_HASH_MISMATCH:${doc.url}`);
  }
  return documents;
}

export function buildRetainedHandoff(
  receipt: RetainedReceipt,
  receiptSha256: string,
  expectedPages: RetainedPage[],
  supplementary: FetchedDocument[] = [],
): RetainedHandoffV2 {
  if (UK20_HOLDS.has(receipt.number)) throw new Error(`UK20_HELD:${receipt.number}:${UK20_HOLDS.get(receipt.number)}`);
  const retained = verifiedDocuments(receipt, expectedPages);
  const origin = new URL(expectedPages[0]!.url).origin;
  const extra = verifiedSupplementary(supplementary, origin).filter((d) => !expectedPages.some((p) => p.url === d.url));
  const documents = [...retained, ...extra];
  const pages: RetainedPage[] = [
    ...expectedPages.map((p) => ({ ...p, origin: "RETAINED_20261120" as const })),
    ...extra.map((d) => ({ url: d.url, sha256: d.sourceHash, observedAt: d.observedAt, origin: "TARGETED_20261201" as const })),
  ];
  const byUrl = new Map(pages.map((p) => [p.url, p]));
  const extraction = extractFromFetchedDocuments(
    documents,
    ["IDENTITY", "PUBLIC_CONTACT", "VENUE_FACTS", "IMAGE_CANDIDATES"],
    receipt.venueName,
  );

  const at = (sourceUrl: string, evidenceRef: string): Provenance | null => {
    const page = byUrl.get(sourceUrl);
    if (!page || !evidenceRef?.startsWith(`source:${page.sha256}:`)) return null;
    return { sourceUrl: page.url, observedAt: page.observedAt, pageSha256: page.sha256, evidenceRef };
  };

  const descriptionEvidence: RetainedHandoffV2["descriptionEvidence"] = [];
  for (const fact of extraction.identityFacts ?? []) {
    if (fact.fieldName !== "siteDescription" || typeof fact.value !== "string") continue;
    const p = at(fact.sourceUrl, fact.evidenceRef);
    if (p && descriptiveSourcePage(p.sourceUrl, receipt.venueName) && !productListCopy(fact.value)) {
      descriptionEvidence.push({ text: fact.value, ...p });
    }
  }

  const spaces: RetainedHandoffV2["spaces"] = [];
  const capacities: RetainedHandoffV2["capacities"] = [];
  const practicalFacts: RetainedHandoffV2["practicalFacts"] = [];
  for (const fact of extraction.venueFacts ?? []) {
    const p = at(fact.sourceUrl, fact.evidenceRef);
    if (!p || !descriptiveSourcePage(p.sourceUrl, receipt.venueName)) continue;
    if (fact.fieldName === "spaces" && typeof fact.value === "string") {
      const name = fact.value.trim();
      const selfNamed = name.toLowerCase() === receipt.venueName.trim().toLowerCase();
      if (!GENERIC_SPACE.test(name) && !selfNamed && descriptiveSourcePage(p.sourceUrl, receipt.venueName)) {
        spaces.push({ name, ...p });
      }
    } else if (fact.fieldName === "capacity" && fact.value && typeof fact.value === "object") {
      const v = fact.value as { space?: string | null; layout: string; count: number; statement: string };
      capacities.push({
        space: v.space ?? null, layout: v.layout, count: v.count, statement: v.statement,
        reviewRequired: Boolean(fact.reviewRequired), ...p,
      });
    } else if (fact.fieldName !== "geo" && typeof fact.value === "string") {
      practicalFacts.push({ fieldName: fact.fieldName, value: fact.value, ...p });
    }
  }

  return {
    type: "AIRE_RETAINED_SOURCE_HANDOFF_V2",
    cohort: UK20_COHORT,
    ordinal: receipt.number,
    listingId: receipt.listingId,
    canonicalVenueId: receipt.canonicalId,
    venueName: receipt.venueName,
    officialUrl: receipt.source.finalUrl ?? receipt.seed ?? expectedPages[0]!.url,
    sourceReceiptSha256: receiptSha256,
    pages,
    descriptionEvidence,
    spaces,
    capacities,
    practicalFacts,
    withheld: {
      contacts: (extraction.publicContacts ?? []).length,
      images: (extraction.imageCandidates ?? []).length,
      reason: "CONTACT_ROUTING_AND_IMAGE_RIGHTS_NOT_CLEARED",
    },
  };
}
