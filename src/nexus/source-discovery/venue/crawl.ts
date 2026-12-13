import { extractFromFetchedDocuments } from "../crawler.ts";
import { crawlVerifiedSource } from "../crawler.ts";
import { visibleText } from "../html.ts";
import type { RenderAdapter, RenderPolicy } from "../render.ts";
import type { CrawlBudget, CrawlInput, CrawlOutput } from "../types.ts";
import { buildVenueEvidencePackage, classifyVenueSpace, namedSpacesInText, type VenueEvidencePackage } from "./evidence.ts";
import { planVenueHttpsTarget, sameAuthorisedVenueSite, type VenueAuthorityPlan } from "./http-authority.ts";
import { VENUE_RELEVANT_PDF_BYTES } from "./pdf-policy.ts";
import { VENUE_EXTRACTORS, venueCrawlProfiles } from "./profiles.ts";

/**
 * Venue adaptive extension. A venue that lists nine hire rooms needs more than eight pages; a pub with one
 * function room does not. After the base budget, up to 12 more pages may be read, but only hire, room,
 * capacity, facilities and accessibility pages (planner tier 2) or relevant brochures that still serve an
 * open gap. About, FAQ, visit and news pages never use the extension. Ceilings: 26 more requests,
 * 120 s for the whole crawl, 20 MB read in total. The crawl stops earlier once room pages are read
 * and the gaps close, or when no relevant candidate remains.
 */
export const VENUE_ADAPTIVE_EXTENSION: NonNullable<CrawlBudget["adaptiveExtension"]> = Object.freeze({
  maxExtraPages: 12,
  maxExtraRequests: 26,
  maxElapsedMs: 120_000,
  maxTotalBytes: 20_000_000,
  dimensions: ["VENUE_FACTS:SPACES", "VENUE_FACTS:CAPACITY", "VENUE_FACTS:FACILITIES", "VENUE_FACTS:ACCESSIBILITY"],
  tiers: [2],
}) as NonNullable<CrawlBudget["adaptiveExtension"]>;

/** Bounded venue budget. The gap planner stops when venue dimensions are satisfied. */
export const VENUE_CRAWL_BUDGET: CrawlBudget = {
  maxPages: 8,
  maxRequests: 14,
  maxBytesPerResponse: 1_500_000,
  maxRedirects: 4,
  maxRetries: 1,
  timeoutMs: 12_000,
  minRequestDelayMs: 200,
  maxPdfDocuments: 2,
  maxSitemapFetches: 2,
  maxRelevantPdfBytes: VENUE_RELEVANT_PDF_BYTES,
  adaptiveExtension: VENUE_ADAPTIVE_EXTENSION,
};

export type VenueCrawlResult = {
  authority: VenueAuthorityPlan;
  sameSite: boolean;
  crawl: CrawlOutput | null;
  evidence: VenueEvidencePackage | null;
  refusal: string | null;
};

export async function crawlVenueOfficialSite(args: {
  authorisedUrl: string;
  venueName?: string;
  budget?: CrawlBudget;
  renderAdapter?: RenderAdapter;
  renderPolicy?: RenderPolicy;
} & Pick<CrawlInput, "fetchImpl" | "resolveHost" | "userAgent" | "politeness" | "now" | "sleep" | "terminalUrlHistory">): Promise<VenueCrawlResult> {
  const authority = planVenueHttpsTarget(args.authorisedUrl);
  if (!authority.crawlUrl) {
    return { authority, sameSite: false, crawl: null, evidence: null, refusal: authority.refusal };
  }
  const crawl = await crawlVerifiedSource({
    verifiedUrl: authority.crawlUrl,
    requestedExtractors: [...VENUE_EXTRACTORS],
    profiles: venueCrawlProfiles(undefined, { emailGoal: true, venueName: args.venueName ?? "" }),
    budget: args.budget ?? VENUE_CRAWL_BUDGET,
    subjectType: "VENUE",
    emailGoal: true,
    venueName: args.venueName,
    fetchImpl: args.fetchImpl,
    resolveHost: args.resolveHost,
    userAgent: args.userAgent,
    politeness: args.politeness,
    terminalUrlHistory: args.terminalUrlHistory,
    now: args.now,
    sleep: args.sleep,
    renderAdapter: args.renderAdapter,
    renderPolicy: args.renderPolicy,
  });

  const sameSite = sameAuthorisedVenueSite(authority.authorisedUrl, crawl.finalUrl);
  if (!sameSite) {
    return { authority, sameSite: false, crawl, evidence: null, refusal: "CROSS_SITE_FINAL_URL" };
  }
  const extracted = extractFromFetchedDocuments(crawl.documents, [...VENUE_EXTRACTORS], args.venueName);
  const evidence = buildVenueEvidencePackage(extracted);
  const seen = new Set([...evidence.spaces, ...evidence.reviewSpaces].map((item) => item.name.toLowerCase()));
  for (const document of crawl.documents) {
    if (document.kind === "PDF") continue;
    for (const name of namedSpacesInText(visibleText(document.body), document.url)) {
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      const capacityLinked = evidence.capacities.some((item) => item.space?.toLowerCase() === key);
      const status = classifyVenueSpace(name, { listingContext: true, capacityLinked });
      if (status === "reject") continue;
      seen.add(key);
      const item = { name, sourceUrl: document.url, evidenceRef: `source:${document.sourceHash}:space-caption`, status };
      if (status === "confirmed") evidence.spaces.push(item);
      else evidence.reviewSpaces.push(item);
    }
  }
  return { authority, sameSite: true, crawl, evidence, refusal: null };
}
