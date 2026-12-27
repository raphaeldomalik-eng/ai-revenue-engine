import type { ContentCoverage } from "./content-coverage.ts";
import type {CrawlDiagnostic,CrawlDisposition} from './crawl-disposition.ts';
import type { EntityType, SourceExtractor } from "../contracts.ts";
import type { Dimension, ExtractorProfile } from "./planner.ts";
import type { OriginPoliteness } from "./politeness.ts";
import type { RenderAdapter, RenderPolicy } from "./render.ts";
import type { OriginGrant, RedirectHop } from "./site-identity.ts";
import type { WebsiteOpportunity } from "./website-opportunity.ts";

export type ResolveHost = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type CrawlBudget = {
  maxPages: number;
  maxRequests: number;
  maxBytesPerResponse: number;
  maxRedirects: number;
  maxRetries: number;
  timeoutMs: number;
  minRequestDelayMs: number;
  /** Optional internal ceilings; V1 requests omit them and receive the defaults. */
  maxPdfDocuments?: number;
  maxSitemapFetches?: number;
  maxRetryAfterMs?: number;
  /**
   * Venue crawls only. A ranked first-party venue PDF may use this ceiling
   * instead of maxBytesPerResponse. The venue PDF policy still caps it.
   * HTML and unrelated PDFs stay on maxBytesPerResponse.
   */
  maxRelevantPdfBytes?: number;
  /**
   * Opt-in adaptive extension. Once maxPages or maxRequests is reached, the gap-planned crawl may continue,
   * but only for candidates that serve a still-open relevance dimension (for venues: rooms, capacities,
   * facilities, accessibility and their brochures) at planner tier 2 or better. Generic about, FAQ or visit
   * pages are never read in the extension. It stops when those dimensions are satisfied, no relevant
   * candidate remains, or any ceiling below is reached. Absent: the base budget is a hard stop.
   */
  adaptiveExtension?: AdaptiveCrawlExtension;
};
export type AdaptiveCrawlExtension = {
  /** Pages beyond maxPages. */
  maxExtraPages: number;
  /** Requests beyond maxRequests (robots, sitemaps and retries included). */
  maxExtraRequests: number;
  /** Wall-clock ceiling for the whole crawl, base phase included. */
  maxElapsedMs: number;
  /** Ceiling on bytes read across the whole crawl. */
  maxTotalBytes: number;
  /** Dimensions whose open gaps justify extension pages. */
  dimensions: string[];
  /**
   * Planner tiers read in the extension. Default [2]: hire, spaces, rooms, facilities and accessibility pages.
   * Tier 1 (home, contact, FAQ, about, visit) is read within the base budget only.
   * Relevant PDFs (brochures, capacity charts) are also eligible, still capped by maxPdfDocuments.
   */
  tiers?: number[];
};
export type DocumentKind = "HTML" | "PDF" | "CALENDAR";
export type FetchedDocument = {
  url: string;
  body: string;
  contentType: string | null;
  bytes: number;
  sourceHash: string;
  observedAt: string;
  kind?: DocumentKind;
  /** PDF text per page (1-based page N is index N-1); absent for HTML. */
  pdfPages?: string[];
  etag?: string | null;
  lastModified?: string | null;
  retrieval?: "STATIC" | "RENDERED" | "CACHE_FRESH" | "REVALIDATED";
  /** Deterministic markup derived from embedded hydration data in this same response. */
  derivedMarkup?: string;
  shellSignals?: string[];
  /** Set only on a document replayed from the SA evidence archive: how the archived body was originally acquired. */
  archivedRetrieval?: "STATIC" | "RENDERED";
};
export type CrawlStats = {
  requestCount: number;
  pageCount: number;
  bytesRead: number;
  redirects: number;
  unreadPages?: string[];
  blockedCount: number;
  retries: number;
  warnings: string[];
  status: "COMPLETED" | "PARTIAL" | "BLOCKED" | "FAILED";
  failureClass?: "TERMINAL" | "RETRYABLE";
  diagnostics?: CrawlDiagnostic[];
  disposition?: CrawlDisposition;
};
export type CrawlStopReason =
  | "VERIFICATION_EVIDENCE_COMPLETE" | "DIMENSIONS_SATISFIED" | "GAPS_EXHAUSTED" | "NO_GAP_CANDIDATES" | "QUEUE_EXHAUSTED" | "PAGE_BUDGET" | "REQUEST_BUDGET"
  | "ROBOTS_BLOCKED" | "ROBOTS_UNAVAILABLE" | "ENTRY_FAILED";
export type CrawlObservability = {
  verifiedUrl: string;
  canonicalOrigin: string;
  grantedOrigins: Array<{ origin: string; grant: OriginGrant }>;
  /** Present only for a venue page on a multi-property operator site: the crawl was confined to this path prefix. */
  verifiedScope?: { kind: "PATH_PREFIX"; url: string; sharedPages: string[] };
  redirectChain: RedirectHop[];
  robots: Array<{ origin: string; status: "FETCHED" | "ABSENT" | "UNAVAILABLE"; sitemapDirectives: number }>;
  sitemap: { consulted: boolean; fetched: string[]; urlsSeen: number; candidatesAdded: number; reason: string | null };
  mode: "GAP_PLANNER" | "LINK_FOLLOWING";
  staticPages: number;
  renderedPages: number;
  renderNeededButUnavailable: string[];
  hydrationPages: number;
  pdfDocuments: number;
  pdfPagesWithText: number;
  requests: number;
  bytes: number;
  redirects: number;
  retries: number;
  retryAfterWaits: number;
  cacheFreshHits: number;
  revalidatedNotModified: number;
  singleFlightHits: number;
  /** Bounded response ledger: URLs/status/size/hash only, never response bodies or headers. */
  responseManifest: Array<{ url: string; status: number; contentType: string | null; bytes: number; responseHash: string }>;
  responseManifestOmitted: number;
  blockedPages: Array<{ url: string; reason: string }>;
  skippedContent: Array<{ url: string; reason: string }>;
  selections: Array<{ url: string; kind: string; reason: string }>;
  dimensionsRequested: Dimension[];
  dimensionsSatisfied: Dimension[];
  dimensionsMissing: Dimension[];
  stopReason: CrawlStopReason;
  /** Contact-page candidates still queued when the crawl stopped. Zero means none remained. */
  contactPathsRemaining: number;
  unreadByKind?: { hire: number; contact: number; other: number };
  finalStatus: CrawlStats["status"];
  subjectType: EntityType;
  extractors: SourceExtractor[];
  /** Filled after extraction by the caller that ran the extractors (see observability.ts). */
  extractorYields?: ExtractorYields;
  contentCoverage?: ContentCoverage;
  websiteOpportunity?: WebsiteOpportunity;
};
export type ExtractorYields = {
  identityFacts: number;
  contacts: { email: number; phone: number; form: number; other: number; reviewRequired: number };
  venueFacts: { spaces: number; namedSpaceCapacities: number; venueCapacities: number; facilities: number; accessibility: number; conflicts: number; reviewRequired: number };
  images: { total: number; restricted: number; unknownRights: number; exactVenue: number };
  events: number;
  evidenceRefs: number;
  pdfEvidence: number;
};
export type CrawlOutput = {
  verifiedUrl: string;
  finalUrl: string;
  documents: FetchedDocument[];
  stats: CrawlStats;
  canonicalOrigin?: string;
  observability?: CrawlObservability;
  websiteOpportunity?: WebsiteOpportunity;
  evidenceManifest?: { version: 1; attemptedRequests: number; requests: CrawlObservability["responseManifest"]; requestsOmitted: number; unrecordedRequests: number; pages: Array<{ url: string; sourceHash: string; contentType: string | null; bytes: number; kind: DocumentKind; retrieval: string | null; publisherType: "VERIFIED_FIRST_PARTY" | "THIRD_PARTY_DIRECTORY"; subjectAssignment: "TARGET" | "UNRESOLVED"; evidenceRefs: string[] }> };
};

/** Prior observation of one URL; supplied by the caller's existing evidence store, not a crawler-owned cache. */
export type CachedDocument = FetchedDocument & { etag: string | null; lastModified: string | null };
export type DocumentCache = {
  get(url: string): Promise<CachedDocument | null>;
  set(document: CachedDocument): Promise<void>;
  /** Given each final document of a crawl, as the extractors saw it. Only a cache that serves replays needs it. */
  keep?(document: FetchedDocument): Promise<void>;
};

export type TerminalUrlObservation = { url: string; status: 404 | 410; observedAt: string; source: "DIRECT_HTTP_RESPONSE" };
export type TerminalUrlHistory = {
  get(url: string): Promise<TerminalUrlObservation | null>;
  set(observation: TerminalUrlObservation): Promise<void>;
};

export type CrawlInput = {
  /** Private, bounded exact-canary evidence only; never included in crawler outputs. */
  auditCapture?: import('./directory-audit-capture.ts').CrawlAuditSink;
  /** Durable exact-URL HTTP 404/410 evidence. Never expires automatically. */
  terminalUrlHistory?: TerminalUrlHistory;
  verifiedUrl: string;
  requestedExtractors: SourceExtractor[];
  budget: CrawlBudget;
  /** Independently evidenced first-party pages supplied by the caller's existing evidence boundary. Never guessed paths. */
  seedUrls?: string[];
  /** Recorded for telemetry only; the core never branches on subject type. */
  subjectType?: EntityType;
  /** Extractor profiles that prioritise pages and judge sufficiency; defaults to the registry for requestedExtractors. */
  profiles?: ExtractorProfile[];
  fetchImpl?: FetchLike;
  resolveHost?: ResolveHost;
  userAgent?: string;
  politeness?: OriginPoliteness;
  documentCache?: DocumentCache;
  /** Documents observed within this window are reused without a request; older ones are revalidated. */
  freshnessMaxAgeHours?: number;
  renderAdapter?: RenderAdapter;
  renderPolicy?: RenderPolicy;
  /** Music research only: render a page whose only events sit in an embedded tour widget. Off by default, so
   * Resources/UK-100 crawls that also request EVENTS keep their existing render decisions and budget. */
  renderTourWidgets?: boolean;
  /** When set, PUBLIC_CONTACT:EMAIL stays open until an accepted venue email is evidenced. */
  emailGoal?: boolean;
  /** Directory verification only. No classification, publication or authority grant. */
  directoryIdentity?: (documents: FetchedDocument[]) => boolean;
  /** Hard host allowlist for an owner-authorized batch; checked for every network request, including redirects and robots. */
  allowedHosts?: string[];
  venueName?: string;
  /** Non-venue music research only: also plan the source's roster, line-up and release pages. */
  listPages?: boolean;
  /** True once the caller no longer holds the work being crawled: no further request or render is started. */
  claimLost?: () => boolean;
  /** From a read that ran out of time: the pages it did not reach, and the pages it did. */
  readFirst?: string[];
  alreadyRead?: string[];
  /**
   * Path-prefix scope (HTTPS URL ending in "/") for a venue page on a multi-property operator website. Every static,
   * rendered, redirected and seeded page must stay under it, apart from operator-shared contact/brochure/terms pages
   * linked from inside it. Sitemaps and sibling subdomains are not used. Absent: the verified origin is the scope.
   */
  scopeUrl?: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};
