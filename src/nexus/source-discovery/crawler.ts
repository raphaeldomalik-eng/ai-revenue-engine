import {candidateRejection} from '../venue-email.ts';
import {classifyCrawlDisposition} from './crawl-disposition.ts';
import { createHash } from "node:crypto";
import type { SourceExtractor } from "../contracts.ts";
import { classifyContent, decodeText, inflateBoundedDocument, refuseByHeaders, TYPE_BYTE_LIMITS, type ContentKind } from "./content.ts";
import { extractEventsFromDocuments } from "./extractors/events.ts";
import { createObservation, profilesFor } from "./extractors/profiles.ts";
import { extractResourcesFromDocuments } from "./extractors/resources.ts";
import { documentNavigationHtml, hrefTags, selfClosingTags, tags, visibleText } from "./html.ts";
import { calendarFallbackUrl, discoverCalendarUrls, discoverLikelyEventDetailUrls, discoverUsefulSourceUrls } from "./links.ts";
import { assertPublicNetworkTarget, canonicalHttpsUrl, classifyTransportFailure, defaultResolveHost, DiscoveryTimeout, fetchPinned, NetworkRefusal, UnsupportedContent } from "./network.ts";
import { VENUE_DETAIL, VenueNeeds } from "./venue/targeted-acquisition.ts";
import { extractPdfText } from "./pdf.ts";
import { pdfFetchCeiling } from "./venue/pdf-policy.ts";
import { GapPlanner, isPdfUrl, planableUrl, planKey, type Candidate, type Dimension, type DocumentObservation, type ExtractorProfile, type ProfileState } from "./planner.ts";
import { parseRetryAfter, sharedOriginPoliteness, type OriginPoliteness, type ResponseSnapshot } from "./politeness.ts";
import { DEFAULT_RENDER_POLICY, guardedRender } from "./render.ts";
import { SiteIdentity } from "./site-identity.ts";
import { withinPropertyScope } from "./property-scope.ts";
import { acceptVenueEmail } from "../venue-email.ts";
import { conventionalSitemapUrls, inflateSitemap, parseSitemap, rankChildSitemaps, robotsSitemapDirectives, SITEMAP_LIMITS } from "./sitemap.ts";
import { assessStaticRetrieval, hydrationMarkup } from "./spa.ts";
import { assessWebsiteOpportunity } from "./website-opportunity.ts";
import { listPageKind, readListedNames } from "../../industry/lists.ts";
import type { CachedDocument, CrawlBudget, CrawlInput, CrawlObservability, CrawlOutput, CrawlStats, CrawlStopReason, FetchLike, FetchedDocument, ResolveHost } from "./types.ts";

export { assertPublicNetworkTarget, canonicalHttpsUrl, isPublicHttpsUrl, isPublicNetworkAddress } from "./network.ts";
export type { CrawlBudget, CrawlInput, CrawlObservability, CrawlOutput, CrawlStats, FetchLike, FetchedDocument, ResolveHost } from "./types.ts";

const DEFAULT_MAX_PDFS = 3;
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
const PAGE_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1";
const CALENDAR_ACCEPT = "text/calendar,*/*;q=0.1";
const PDF_ACCEPT = "application/pdf,*/*;q=0.1";
const SITEMAP_ACCEPT = "application/xml,text/xml;q=0.9,text/plain;q=0.5,*/*;q=0.1";
function manifestSafeUrl(value: string) {
  const safe = new URL(value); safe.hash = "";
  for (const key of [...safe.searchParams.keys()]) if (/(?:token|secret|password|auth|session|signature|^sig$|^key$|email|code)/i.test(key)) safe.searchParams.delete(key);
  return safe.toString();
}

function realSleep(ms: number) {
  return ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export function robotsAllows(robotsText: string, targetUrl: string, token: string): boolean {
  if (!robotsText.trim()) return true;
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> = [];
  let agents: string[] = [];
  let rules: Array<{ allow: boolean; path: string }> = [];
  const flush = () => {
    if (agents.length || rules.length) groups.push({ agents, rules });
    agents = [];
    rules = [];
  };
  for (const raw of robotsText.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const index = line.indexOf(":");
    if (!line || index < 0) continue;
    const key = line.slice(0, index).toLowerCase().trim();
    const value = line.slice(index + 1).trim();
    if (key === "user-agent") {
      if (rules.length) flush();
      agents.push(value.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && agents.length && value) {
      rules.push({ allow: key === "allow", path: value });
    }
  }
  flush();
  const normalized = token.toLowerCase();
  const specific = groups.filter((group) => group.agents.some((agent) => agent !== "*" && normalized.includes(agent)));
  const applicable = specific.length ? specific : groups.filter((group) => group.agents.includes("*"));
  const target = new URL(targetUrl);
  const path = `${target.pathname || "/"}${target.search}`;
  const matching = applicable.flatMap((group) => group.rules)
    .filter((rule) => {
      const anchored = rule.path.endsWith("$");
      const body = anchored ? rule.path.slice(0, -1) : rule.path;
      const pattern = body.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      return new RegExp(`^${pattern}${anchored ? "$" : ""}`).test(path);
    })
    .sort((a, b) => b.path.replace(/\*/g, "").length - a.path.replace(/\*/g, "").length || Number(b.allow) - Number(a.allow));
  return matching[0]?.allow ?? true;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

class CrawlRefusal extends Error {
  failureClass: "TERMINAL" | "RETRYABLE";
  /** A transport failure that a bounded in-crawl retry may resolve. */
  transient: boolean;

  constructor(message: string, failureClass: "TERMINAL" | "RETRYABLE", transient = false) {
    super(message);
    this.name = "CrawlRefusal";
    this.failureClass = failureClass;
    this.transient = transient;
  }
}

/** Operational evidence-storage failure: never an optional page failure or transport retry. */
class TerminalUrlHistoryFailure extends Error {
  readonly code: "TERMINAL_URL_HISTORY_READ_FAILED" | "TERMINAL_URL_HISTORY_WRITE_FAILED";
  readonly url: string;
  readonly status: 404 | 410 | null;
  constructor(operation: "READ" | "WRITE", url: string, status: 404 | 410 | null = null) {
    super(`Terminal URL history ${operation.toLowerCase()} failed; all crawl work blocked pending operational recovery.`);
    this.name = "TerminalUrlHistoryFailure";
    this.code = operation === "READ" ? "TERMINAL_URL_HISTORY_READ_FAILED" : "TERMINAL_URL_HISTORY_WRITE_FAILED";
    this.url = url;
    this.status = status;
  }
}

function transportRefusal(error: unknown): CrawlRefusal {
  const failure = classifyTransportFailure(error);
  return new CrawlRefusal(refusalMessage(error, "Discovery request failed."), failure === "CERTIFICATE" ? "TERMINAL" : "RETRYABLE", failure === "TRANSIENT");
}

/** A transient transport retry is taken only inside maxRetries and only while the request budget has room. */
function canRetryTransient(ctx: Ctx, error: unknown, attempt: number): error is CrawlRefusal {
  return error instanceof CrawlRefusal && error.transient && attempt < ctx.budget.maxRetries && ctx.stats.requestCount < ctx.budget.maxRequests;
}

function backoff(ctx: Ctx, attempt: number) {
  return ctx.sleep(Math.min(250 * 2 ** attempt, 2000));
}

function redirectRefusal(from: string, location: string | null, reason: string): CrawlRefusal {
  let host = "";
  try { host = location ? new URL(location, from).hostname.toLowerCase() : ""; } catch { /* invalid location has no host */ }
  return new CrawlRefusal(`Redirect target is not an allowed same-site public HTTPS URL (${reason}${host ? `; refused host ${host}` : ""}).`, "TERMINAL");
}

class ContentSkipped extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentSkipped";
  }
}

function refusalMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function rememberFailure(stats: CrawlStats, error: unknown) {
  if (!(error instanceof CrawlRefusal)) return;
  if (error.failureClass === "TERMINAL" || stats.failureClass !== "TERMINAL") stats.failureClass = error.failureClass;
}

type RobotsRecord = { text: string; status: "FETCHED" | "ABSENT" | "UNAVAILABLE"; error?: CrawlRefusal };

type Ctx = {
  budget: CrawlBudget;
  stats: CrawlStats;
  obs: CrawlObservability;
  site: SiteIdentity;
  fetchImpl?: FetchLike;
  resolveHost: ResolveHost;
  userAgent: string;
  politeness: OriginPoliteness;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  robots: Map<string, RobotsRecord>;
  input: CrawlInput;
  singleFlightBase: number;
};

function hashText(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Pages the chooser still held when the visit ended, one kind each: numbers only. */
export function unreadByKind(pending: ReadonlyArray<{ url: string; dims: readonly string[] }>) {
  // No team kind: the chooser rates no page as a team page, so such a count would always read zero.
  const count = { hire: 0, contact: 0, other: 0 };
  for (const { dims } of pending) {
    const kind = dims.some((dim) => dim === "VENUE_FACTS:SPACES" || dim === "VENUE_FACTS:CAPACITY") ? "hire"
      : dims.some((dim) => dim.startsWith("PUBLIC_CONTACT")) ? "contact" : "other";
    count[kind] += 1;
  }
  return count;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DiscoveryTimeout()), timeoutMs); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One network request: public-network check, budget accounting, per-origin politeness, single-flight, size ceiling. */
function diagnostic(ctx:Ctx,url:string,error:unknown){
 if((ctx.stats.diagnostics??=[]).length>=256)return;
 const e=error as Error&{code?:string;cause?:{code?:string}};
 ctx.stats.diagnostics.push({url:manifestSafeUrl(url),observedAt:ctx.now().toISOString(),code:String(e?.code??e?.cause?.code??e?.name??'UNKNOWN').slice(0,128),message:refusalMessage(error,'Request failed.').slice(0,1024)});
}
async function terminalSnapshot(ctx: Ctx, url: string): Promise<ResponseSnapshot | null> {
  let held;
  try { held = await ctx.input.terminalUrlHistory?.get(url); }
  catch { throw new TerminalUrlHistoryFailure("READ", url); }
  if (held) {
    if ((ctx.stats.diagnostics ??= []).length < 256) ctx.stats.diagnostics.push({ url: manifestSafeUrl(url), observedAt: held.observedAt, code: "TERMINAL_URL_HISTORY", status: held.status, message: "Reused direct HTTP observation; no network request." });
    return { status: held.status, headers: new Headers(), bytes: new Uint8Array() };
  }
  return null;
}

// Statuses that say "not now": a time-out, too many requests and every server-side error, the 52x range included.
const isTemporaryStatus = (status: number) => status === 408 || status === 429 || status >= 500;

async function retainTerminalSnapshot(ctx: Ctx, url: string, snapshot: ResponseSnapshot): Promise<ResponseSnapshot> {
  if (snapshot.status === 404 || snapshot.status === 410) {
    try { await ctx.input.terminalUrlHistory?.set({ url, status: snapshot.status, observedAt: ctx.now().toISOString(), source: "DIRECT_HTTP_RESPONSE" }); }
    catch {
      // Preserve the real response even when its durable write fails. It is not a fabricated transport status.
      if ((ctx.stats.diagnostics ??= []).length < 256) ctx.stats.diagnostics.push({ url: manifestSafeUrl(url), observedAt: ctx.now().toISOString(), code: "HTTP_" + snapshot.status, status: snapshot.status });
      if (ctx.obs.responseManifest.length < 256) ctx.obs.responseManifest.push({ url: manifestSafeUrl(url), status: snapshot.status, contentType: snapshot.headers.get("content-type"), bytes: snapshot.bytes.length, responseHash: createHash("sha256").update(snapshot.bytes).digest("hex") });
      else ctx.obs.responseManifestOmitted++;
      throw new TerminalUrlHistoryFailure("WRITE", url, snapshot.status);
    }
  }
  return snapshot;
}

async function networkRequest(ctx: Ctx, url: string, accept: string, maxBytes: number, headers: Record<string, string> = {}): Promise<ResponseSnapshot> {
  const allowedHosts = ctx.input.allowedHosts;
  if (allowedHosts?.length && !allowedHosts.includes(new URL(url).hostname.toLowerCase())) {
    ctx.stats.blockedCount += 1;
    ctx.obs.blockedPages.push({ url, reason: "BATCH_SCOPE_ORIGIN_DENIED" });
    throw new CrawlRefusal("Request origin is outside the approved batch host scope.", "TERMINAL");
  }
  try {
    if (ctx.fetchImpl) await assertPublicNetworkTarget(url, ctx.resolveHost);
  } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
    if (!(error instanceof NetworkRefusal)) {
      // A resolver failure is a transport attempt, counted exactly as the pinned production path counts it.
      ctx.stats.requestCount += 1;
      ctx.input.auditCapture?.failure(url,/size limit/i.test(String(error))?'RESPONSE_SIZE_LIMIT':error instanceof UnsupportedContent?'CONTENT_TYPE_NOT_READ':'RESPONSE_UNAVAILABLE');
    diagnostic(ctx,url,error);
      throw transportRefusal(error);
    }
    ctx.stats.blockedCount += 1;
    ctx.obs.blockedPages.push({ url, reason: "NON_PUBLIC_NETWORK_TARGET" });
    throw new CrawlRefusal(refusalMessage(error, "Refused a non-public HTTPS URL."), "TERMINAL");
  }
  const held = await terminalSnapshot(ctx, url);
  if (held) return held;
  ctx.stats.requestCount += 1;
  const origin = new URL(url).origin;
  const key = `${url}\n${accept}\n${JSON.stringify(headers)}`;
  try {
    const snapshot = await ctx.politeness.singleFlight(key, () => ctx.politeness.run(origin, ctx.budget.minRequestDelayMs, async () => {
      // Recheck after the origin queue: another request may have just observed this exact URL.
      const held = await terminalSnapshot(ctx, url);
      if (held) { ctx.stats.requestCount -= 1; return held; }
      // Checked after the origin queue, immediately before the site is contacted.
      if (ctx.input.claimLost?.()) {
        ctx.stats.requestCount -= 1;
        // Kept, so that the next attempt opens them. A read whose claim is lost stores nothing.
        if (!url.endsWith("/robots.txt")) (ctx.stats.unreadPages ??= []).push(url);
        throw new CrawlRefusal("The time allowed for this read ran out; this page was not read.", "TERMINAL");
      }
      if (!ctx.fetchImpl) {
        const response = await fetchPinned({ url, resolveHost: ctx.resolveHost, userAgent: ctx.userAgent, accept, maxBytes, timeoutMs: ctx.budget.timeoutMs, headers, skipBodyStatuses: [404, 410], refuseContentType: refuseByHeaders });
        return retainTerminalSnapshot(ctx, url, { status: response.status, headers: response.headers, bytes: new Uint8Array(await response.arrayBuffer()) });
      }
      const fetchImpl = ctx.fetchImpl;
      const responseSnapshot = await withTimeout((async () => {
        const response = await fetchImpl(url, { redirect: "manual", headers: { "User-Agent": ctx.userAgent, Accept: accept, ...headers } });
        if (response.status === 404 || response.status === 410) {
          await response.body?.cancel().catch(() => undefined);
          return { status: response.status, headers: response.headers, bytes: new Uint8Array() };
        }
        const contentType = response.headers.get("content-type");
        const refusal = response.status >= 200 && response.status < 300 ? refuseByHeaders(contentType) : null;
        if (refusal) {
          await response.body?.cancel().catch(() => undefined);
          throw new UnsupportedContent(refusal);
        }
        const contentLength = Number(response.headers.get("content-length"));
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error("Response exceeded the discovery size limit.");
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > maxBytes) throw new Error("Response exceeded the discovery size limit.");
        return { status: response.status, headers: response.headers, bytes };
      })(), ctx.budget.timeoutMs);
      return retainTerminalSnapshot(ctx, url, responseSnapshot);
    }));
    ctx.input.auditCapture?.response({url,status:snapshot.status,contentType:snapshot.headers.get('content-type'),contentEncoding:snapshot.headers.get('content-encoding'),bytes:snapshot.bytes});
    const retryAfter=snapshot.headers.get('retry-after'),delay=parseRetryAfter(retryAfter,ctx.now().getTime());
    const challenge=/cf-chl-|challenge-platform|verify (?:that )?you are human|<title>\s*(?:just a moment|attention required)/i.test(new TextDecoder().decode(snapshot.bytes.subarray(0,16000)))&&(snapshot.status===403||snapshot.status===503||snapshot.status===200);
    if((snapshot.status>=400||challenge)&&(ctx.stats.diagnostics??=[]).length<256)ctx.stats.diagnostics.push({url:manifestSafeUrl(url),observedAt:ctx.now().toISOString(),code:challenge?'BOT_WAF_CHALLENGE':'HTTP_'+snapshot.status,status:snapshot.status,retryAfter:retryAfter?.slice(0,128)??null,retryNotBefore:delay===null?null:new Date(ctx.now().getTime()+delay).toISOString()});
    if (delay!==null)ctx.politeness.noteRetryAfter(origin,delay);
    if (ctx.obs.responseManifest.length < 256) {
      ctx.obs.responseManifest.push({ url: manifestSafeUrl(url), status: snapshot.status, contentType: snapshot.headers.get("content-type"), bytes: snapshot.bytes.length, responseHash: createHash("sha256").update(snapshot.bytes).digest("hex") });
    } else ctx.obs.responseManifestOmitted += 1;
    return snapshot;
  } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
    ctx.input.auditCapture?.failure(url,/size limit/i.test(String(error))?'RESPONSE_SIZE_LIMIT':error instanceof UnsupportedContent?'CONTENT_TYPE_NOT_READ':'RESPONSE_UNAVAILABLE');
    diagnostic(ctx,url,error);
    if (error instanceof CrawlRefusal) throw error;
    if (error instanceof UnsupportedContent) throw new ContentSkipped(error.message);
    if (error instanceof NetworkRefusal) throw new CrawlRefusal(error.message, "TERMINAL");
    if (error instanceof Error && error.message === "Response exceeded the discovery size limit.") throw error;
    throw transportRefusal(error);
  }
}

/** Backoff honours Retry-After (bounded) and shares the cooldown with every crawl of the same origin. */
async function retryDelay(ctx: Ctx, snapshot: ResponseSnapshot, url: string, attempt: number): Promise<"RETRY" | "DEFER"> {
  const origin = new URL(url).origin;
  const retryAfter = parseRetryAfter(snapshot.headers.get("retry-after"), ctx.now().getTime());
  if (retryAfter !== null) {
    ctx.politeness.noteRetryAfter(origin, retryAfter);
    if (retryAfter > (ctx.budget.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS)) return "DEFER";
    ctx.obs.retryAfterWaits += 1;
    return "RETRY";
  }
  await backoff(ctx, attempt);
  return "RETRY";
}

async function fetchRobots(ctx: Ctx, origin: string): Promise<string> {
  let current = `${origin}/robots.txt`;
  let redirects = 0;
  let attempt = 0;
  const maxBytes = Math.min(ctx.budget.maxBytesPerResponse, 500_000);
  // An apex that redirects to www answers with www's own robots.txt. Record it for that origin too, so
  // the redirected page does not buy the same file again (2026-11-10: veldandsea fetched it three times).
  const settled = (text: string) => {
    const finalOrigin = new URL(current).origin;
    if (redirects > 0 && finalOrigin !== origin && !ctx.robots.has(finalOrigin)) ctx.robots.set(finalOrigin, { text, status: text ? "FETCHED" : "ABSENT" });
    return text;
  };
  for (;;) {
    if (ctx.stats.requestCount >= ctx.budget.maxRequests) {
      throw new CrawlRefusal("Crawl request budget exhausted before robots.txt could be checked.", "TERMINAL");
    }
    let snapshot: ResponseSnapshot;
    try {
      snapshot = await networkRequest(ctx, current, "text/plain,*/*;q=0.1", maxBytes);
    } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
      if (error instanceof ContentSkipped) return "";
      if (canRetryTransient(ctx, error, attempt)) {
        await backoff(ctx, attempt);
        ctx.stats.retries += 1;
        attempt += 1;
        continue;
      }
      if (error instanceof CrawlRefusal) throw error;
      throw new CrawlRefusal(refusalMessage(error, "robots.txt request failed."), "TERMINAL");
    }
    if (REDIRECT_STATUSES.has(snapshot.status)) {
      const location = snapshot.headers.get("location");
      const decision = ctx.site.decideRedirect(current, location, snapshot.status, "ROBOTS");
      if (!decision.next) {
        ctx.stats.blockedCount += 1;
        ctx.obs.blockedPages.push({url:current,reason:`REDIRECT_${decision.reason}`});
        throw redirectRefusal(current, location, decision.reason);
      }
      if (redirects >= ctx.budget.maxRedirects) throw new CrawlRefusal("Redirect budget exhausted.", "TERMINAL");
      current = decision.next;
      redirects += 1;
      ctx.stats.redirects += 1;
      attempt = 0;
      continue;
    }
    if (isTemporaryStatus(snapshot.status) && attempt < ctx.budget.maxRetries) {
      if (await retryDelay(ctx, snapshot, current, attempt) === "DEFER") throw new CrawlRefusal(`robots.txt returned HTTP ${snapshot.status} with a Retry-After beyond the crawl bound.`, "RETRYABLE");
      ctx.stats.retries += 1;
      attempt += 1;
      continue;
    }
    if (isTemporaryStatus(snapshot.status)) throw new CrawlRefusal(`robots.txt returned HTTP ${snapshot.status}`, "RETRYABLE");
    if (snapshot.status === 404 || snapshot.status === 410) return settled("");
    if (snapshot.status < 200 || snapshot.status >= 300) throw new CrawlRefusal(`robots.txt returned HTTP ${snapshot.status}`, "TERMINAL");
    if (snapshot.bytes.length > maxBytes) throw new CrawlRefusal("robots.txt exceeded the discovery size limit.", "TERMINAL");
    return settled(decodeText(snapshot.bytes, snapshot.headers.get("content-type")));
  }
}

async function ensureRobots(ctx: Ctx, origin: string): Promise<RobotsRecord> {
  const existing = ctx.robots.get(origin);
  if (existing) return existing;
  let record: RobotsRecord;
  try {
    const text = await fetchRobots(ctx, origin);
    record = { text, status: text ? "FETCHED" : "ABSENT" };
  } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
    record = { text: "", status: "UNAVAILABLE", error: error instanceof CrawlRefusal ? error : new CrawlRefusal(refusalMessage(error, "robots.txt unavailable"), "RETRYABLE") };
  }
  ctx.robots.set(origin, record);
  ctx.obs.robots.push({ origin, status: record.status, sitemapDirectives: robotsSitemapDirectives(record.text).length });
  return record;
}

async function robotsFor(ctx: Ctx, url: string): Promise<string> {
  const record = await ensureRobots(ctx, new URL(url).origin);
  if (record.status === "UNAVAILABLE") {
    ctx.stats.blockedCount += 1;
    throw new CrawlRefusal(`robots.txt for ${new URL(url).origin} could not be checked: ${record.error?.message ?? "unavailable"}`, record.error?.failureClass ?? "RETRYABLE");
  }
  return record.text;
}

type FetchMode = { expected: "PAGE" | "CALENDAR" | "PDF" | "SITEMAP"; entry: boolean; venueRelevantPdf?: boolean };

function responseCeiling(ctx: Ctx, mode: FetchMode): number {
  if (mode.expected === "PDF") {
    return pdfFetchCeiling({
      relevantPdfBytes: mode.venueRelevantPdf ? ctx.budget.maxRelevantPdfBytes : undefined,
      genericMaxBytes: ctx.budget.maxBytesPerResponse,
    });
  }
  const typeCeiling = mode.expected === "SITEMAP" ? TYPE_BYTE_LIMITS.XML : TYPE_BYTE_LIMITS.HTML;
  return Math.min(ctx.budget.maxBytesPerResponse, typeCeiling);
}

/** Fetch with redirect, robots, retry, revalidation, and content-type safety. */
async function fetchResource(ctx: Ctx, url: string, mode: FetchMode): Promise<{ url: string; snapshot: ResponseSnapshot; kind: ContentKind; cached?: CachedDocument; notModified?: boolean }> {
  let current = url;
  let redirects = 0;
  const accept = mode.expected === "CALENDAR" ? CALENDAR_ACCEPT : mode.expected === "PDF" ? PDF_ACCEPT : mode.expected === "SITEMAP" ? SITEMAP_ACCEPT : PAGE_ACCEPT;
  const cache = mode.expected === "SITEMAP" ? undefined : ctx.input.documentCache;
  const followRedirect = (location: string | null, status: number) => {
    const decision = ctx.site.decideRedirect(current, location, status, mode.entry && redirects < ctx.budget.maxRedirects ? "ENTRY" : "PAGE");
    if (!decision.next) {
      ctx.stats.blockedCount += 1;
      ctx.stats.failureClass = "TERMINAL";
      ctx.obs.blockedPages.push({ url: current, reason: `REDIRECT_${decision.reason}` });
      throw redirectRefusal(current, location, decision.reason);
    }
    if (redirects >= ctx.budget.maxRedirects) throw new CrawlRefusal("Redirect budget exhausted.", "TERMINAL");
    current = decision.next;
    redirects += 1;
    ctx.stats.redirects += 1;
  };
  for (let attempt = 0; attempt <= ctx.budget.maxRetries; attempt += 1) {
    // Fetch-layer guard for a path-scoped venue page: no page, PDF or calendar outside the verified prefix
    // (or an admitted operator-shared page) is requested, whatever queued it.
    if (mode.expected !== "SITEMAP" && !ctx.site.inScope(current)) {
      ctx.stats.blockedCount += 1;
      ctx.obs.blockedPages.push({ url: current, reason: "OUTSIDE_PROPERTY_SCOPE" });
      throw new CrawlRefusal(`Request is outside the verified property path scope: ${current}`, "TERMINAL");
    }
    const robotsText = await robotsFor(ctx, current);
    if (!robotsAllows(robotsText, current, ctx.userAgent)) {
      ctx.stats.blockedCount += 1;
      ctx.obs.blockedPages.push({ url: current, reason: "ROBOTS_DISALLOW" });
      throw new Error(`robots.txt disallows ${current}`);
    }
    // A prior success cache cannot override a later terminal HTTP observation.
    const held = await terminalSnapshot(ctx, current);
    if (held) throw new CrawlRefusal(`Source returned HTTP ${held.status} (retained direct observation; not fetched).`, "TERMINAL");
    const cached = cache ? await cache.get(current) : null;
    if (cached && ctx.input.freshnessMaxAgeHours && ctx.now().getTime() - Date.parse(cached.observedAt) <= ctx.input.freshnessMaxAgeHours * 3_600_000) {
      ctx.obs.cacheFreshHits += 1;
      return { url: current, snapshot: { status: 200, headers: new Headers(), bytes: new Uint8Array() }, kind: cached.kind ?? "HTML", cached };
    }
    if (ctx.stats.requestCount >= ctx.budget.maxRequests) throw new Error("Crawl request budget exhausted.");
    const conditional: Record<string, string> = {};
    if (cached?.etag) conditional["If-None-Match"] = cached.etag;
    if (cached?.lastModified) conditional["If-Modified-Since"] = cached.lastModified;
    const ceiling = responseCeiling(ctx, mode);
    let snapshot: ResponseSnapshot;
    try {
      snapshot = await networkRequest(ctx, current, accept, ceiling, conditional);
    } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
      if (!canRetryTransient(ctx, error, attempt)) throw error;
      await backoff(ctx, attempt);
      ctx.stats.retries += 1;
      continue;
    }
    if (snapshot.status === 304 && cached) {
      ctx.obs.revalidatedNotModified += 1;
      return { url: current, snapshot, kind: cached.kind ?? "HTML", cached, notModified: true };
    }
    if (REDIRECT_STATUSES.has(snapshot.status)) {
      followRedirect(snapshot.headers.get("location"), snapshot.status);
      attempt -= 1;
      continue;
    }
    if (isTemporaryStatus(snapshot.status) && attempt < ctx.budget.maxRetries) {
      if (await retryDelay(ctx, snapshot, current, attempt) === "DEFER") throw new CrawlRefusal(`HTTP ${snapshot.status} from ${current} with a Retry-After beyond the crawl bound; deferred.`, "RETRYABLE");
      ctx.stats.retries += 1;
      continue;
    }
    if (isTemporaryStatus(snapshot.status)) throw new CrawlRefusal(`HTTP ${snapshot.status} from ${current}`, "RETRYABLE");
    if (snapshot.status < 200 || snapshot.status >= 300) throw new CrawlRefusal(`HTTP ${snapshot.status} from ${current}`, "TERMINAL");
    let bytes = snapshot.bytes;
    try {
      bytes = inflateBoundedDocument(snapshot.bytes, snapshot.headers.get("content-encoding"), snapshot.headers.get("content-type"), current, ceiling);
    } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
      throw new ContentSkipped(error instanceof Error ? error.message : "Compressed document could not be decoded within bounds.");
    }
    const headers = bytes === snapshot.bytes ? snapshot.headers : new Headers(snapshot.headers);
    if (bytes !== snapshot.bytes) headers.delete("content-encoding");
    const decoded = { ...snapshot, bytes, headers };
    // A 200 with nothing in it says nothing about the site: a fault to try again, not an answer.
    if (mode.expected === "PAGE" && !decodeText(decoded.bytes, decoded.headers.get("content-type")).trim()) throw new CrawlRefusal(`Empty page from ${current}`, "RETRYABLE");
    const decision = classifyContent(decoded.headers.get("content-type"), decoded.bytes, current, mode.expected);
    if (!decision.kind) throw new ContentSkipped(decision.reason);
    if (decoded.bytes.length > ceiling) throw new ContentSkipped(`${decision.kind} body exceeded its size limit.`);
    if (decision.kind === "HTML") {
      // A refresh stub is navigation, not evidence that the venue has no email.
      // Use exactly the HTTP redirect path; every next request still checks
      // robots, pinned public DNS, batch hosts, delays and the HTTP ceiling.
      const head = tags(documentNavigationHtml(decodeText(decoded.bytes, decoded.headers.get("content-type"))), "head")[0]?.inner ?? "";
      const refresh = selfClosingTags(head, "meta").find(tag => tag.attrs["http-equiv"]?.trim().toLowerCase() === "refresh");
      const target = refresh?.attrs.content?.match(/^\s*\d+(?:\.\d+)?\s*;\s*url\s*=\s*(.*?)\s*$/i)?.[1]?.replace(/^(['"])(.*)\1$/, "$2");
      if (target) {
        followRedirect(target, snapshot.status);
        attempt -= 1;
        continue;
      }
    }
    return { url: current, snapshot: decoded, kind: decision.kind };
  }
  throw new CrawlRefusal(`Retries exhausted for ${current}`, "RETRYABLE");
}

async function fetchDocument(ctx: Ctx, url: string, mode: FetchMode): Promise<FetchedDocument> {
  const result = await fetchResource(ctx, url, mode);
  const observedAt = ctx.now().toISOString();
  if (result.cached) {
    return { ...result.cached, url: result.url, observedAt: result.notModified ? observedAt : result.cached.observedAt, retrieval: result.notModified ? "REVALIDATED" : "CACHE_FRESH" };
  }
  const contentType = result.snapshot.headers.get("content-type");
  const etag = result.snapshot.headers.get("etag");
  const lastModified = result.snapshot.headers.get("last-modified");
  let document: FetchedDocument;
  if (result.kind === "PDF") {
    const pdf = extractPdfText(result.snapshot.bytes);
    for (const warning of pdf.warnings) ctx.stats.warnings.push(`PDF ${result.url}: ${warning}`);
    document = {
      url: result.url, body: pdf.pages.join("\n\f\n"), contentType, bytes: result.snapshot.bytes.length,
      sourceHash: createHash("sha256").update(result.snapshot.bytes).digest("hex"), observedAt, kind: "PDF", pdfPages: pdf.pages,
      etag, lastModified, retrieval: "STATIC",
    };
  } else {
    const body = decodeText(result.snapshot.bytes, contentType);
    document = { url: result.url, body, bytes: result.snapshot.bytes.length, contentType, sourceHash: hashText(body), observedAt, kind: result.kind === "CALENDAR" ? "CALENDAR" : "HTML", etag, lastModified, retrieval: "STATIC" };
  }
  if (ctx.input.documentCache && mode.expected !== "SITEMAP") await ctx.input.documentCache.set({ ...document, etag, lastModified });
  return document;
}

function emptyObservability(verifiedUrl: string, site: SiteIdentity, args: CrawlInput, profiles: ExtractorProfile[]): CrawlObservability {
  return {
    verifiedUrl, canonicalOrigin: site.canonicalOrigin, grantedOrigins: [], redirectChain: [], robots: [],
    sitemap: { consulted: false, fetched: [], urlsSeen: 0, candidatesAdded: 0, reason: null },
    mode: gapPlanned(profiles) ? "GAP_PLANNER" : "LINK_FOLLOWING",
    subjectType: args.subjectType ?? "UNKNOWN", extractors: [...args.requestedExtractors],
    staticPages: 0, renderedPages: 0, renderNeededButUnavailable: [], hydrationPages: 0, pdfDocuments: 0, pdfPagesWithText: 0, contactPathsRemaining: 0,
    requests: 0, bytes: 0, redirects: 0, retries: 0, retryAfterWaits: 0, cacheFreshHits: 0, revalidatedNotModified: 0, singleFlightHits: 0,
    blockedPages: [], skippedContent: [], selections: [], responseManifest: [], responseManifestOmitted: 0, dimensionsRequested: [...new Set(profiles.flatMap((profile) => profile.dimensions))], dimensionsSatisfied: [], dimensionsMissing: [],
    stopReason: "QUEUE_EXHAUSTED", finalStatus: "COMPLETED",
  };
}

function finish(ctx: Ctx, output: { verifiedUrl: string; finalUrl: string; documents: FetchedDocument[] }, stopReason: CrawlStopReason, satisfied: Dimension[] = []): CrawlOutput {
  const obs = ctx.obs;
  obs.canonicalOrigin = ctx.site.canonicalOrigin;
  obs.grantedOrigins = ctx.site.grantedOrigins();
  if (ctx.site.scopeUrl) obs.verifiedScope = { kind: "PATH_PREFIX", url: ctx.site.scopeUrl, sharedPages: [...ctx.site.sharedPages] };
  obs.redirectChain = [...ctx.site.redirectChain];
  obs.requests = ctx.stats.requestCount;
  obs.bytes = ctx.stats.bytesRead;
  obs.redirects = ctx.stats.redirects;
  obs.retries = ctx.stats.retries;
  obs.singleFlightHits = ctx.politeness.singleFlightHits - ctx.singleFlightBase;
  obs.stopReason = stopReason;
  obs.finalStatus = ctx.stats.status;
  obs.dimensionsSatisfied = obs.dimensionsRequested.filter((dim) => satisfied.includes(dim));
  obs.dimensionsMissing = obs.dimensionsRequested.filter((dim) => !satisfied.includes(dim));
  ctx.stats.disposition=classifyCrawlDisposition({...output,stats:ctx.stats,observability:obs});
  // A failed robots/transport check says access is unproven, not that the
  // website is known to prohibit us. Explicit refusals retain BLOCKED.
  if(ctx.stats.status==='BLOCKED'&&['HTTP_403_ACCESS_UNCERTAIN','HTTP_401_AUTH_REQUIRED','BOT_WAF_CHALLENGE_SUSPECTED','DNS_TEMPORARY'].includes(ctx.stats.disposition.code)){ctx.stats.status='FAILED';obs.finalStatus='FAILED';}
  const websiteOpportunity = assessWebsiteOpportunity(output.documents);
  obs.websiteOpportunity = websiteOpportunity;
  return { ...output, stats: ctx.stats, canonicalOrigin: ctx.site.canonicalOrigin, observability: obs, websiteOpportunity,
    evidenceManifest: { version: 1, attemptedRequests: ctx.stats.requestCount, requests: obs.responseManifest, requestsOmitted: obs.responseManifestOmitted,
      unrecordedRequests: Math.max(0, ctx.stats.requestCount - obs.responseManifest.length - obs.responseManifestOmitted),
      pages: output.documents.filter((item) => item.kind !== "CALENDAR").map((item) => ({ url: item.url, sourceHash: item.sourceHash, contentType: item.contentType, bytes: item.bytes, kind: item.kind ?? "HTML", retrieval: item.retrieval ?? null, publisherType: candidateRejection(item.url) ? "THIRD_PARTY_DIRECTORY" as const : "VERIFIED_FIRST_PARTY" as const, subjectAssignment: candidateRejection(item.url) ? "UNRESOLVED" as const : "TARGET" as const, evidenceRefs: [] })) } };
}

/** Thin static shells are first read through embedded hydration data, then (only if still inadequate) rendered. */
async function completeStaticRetrieval(ctx: Ctx, document: FetchedDocument, renderedSoFar: { count: number }): Promise<FetchedDocument> {
  if (document.kind !== "HTML") return document;
  // A replay of an archived rendered body is already the rendered result: no second render, no extra request.
  if (document.archivedRetrieval === "RENDERED") return document;
  const assessment = assessStaticRetrieval(document.body);
  const derived = hydrationMarkup(assessment);
  const enriched: FetchedDocument = derived ? { ...document, derivedMarkup: derived, shellSignals: assessment.signals } : assessment.shell ? { ...document, shellSignals: assessment.signals } : document;
  if (derived) ctx.obs.hydrationPages += 1;
  const hydrationAdequate = visibleText(derived).length >= 400;
  const wantsEvents = ctx.input.requestedExtractors.includes("EVENTS");
  const needsTourWidgetRender = ctx.input.renderTourWidgets === true && wantsEvents && assessment.signals.includes("EMBEDDED_TOUR_WIDGET");
  if ((!assessment.shell || hydrationAdequate) && !needsTourWidgetRender) return enriched;
  const adapter = ctx.input.renderAdapter;
  const policy = ctx.input.renderPolicy ?? DEFAULT_RENDER_POLICY;
  if (ctx.input.claimLost?.()) {
    // A render that would have run is left to do, so the read is partial and not complete.
    if (adapter && renderedSoFar.count < policy.maxRenderedPages) {
      (ctx.stats.unreadPages ??= []).push(document.url);
      if (ctx.stats.status === "COMPLETED") ctx.stats.status = "PARTIAL";
      ctx.stats.warnings.push(`The time allowed for this read ran out; ${document.url} was not rendered.`);
    }
    return enriched;
  }
  if (!adapter || renderedSoFar.count >= policy.maxRenderedPages || ctx.stats.requestCount >= ctx.budget.maxRequests) {
    ctx.obs.renderNeededButUnavailable.push(document.url);
    ctx.stats.warnings.push(adapter
      ? `Static retrieval of ${document.url} is a client-rendered shell (${assessment.signals.join(", ")}); the rendered-page bound was reached.`
      : `Static retrieval of ${document.url} is a client-rendered shell (${assessment.signals.join(", ")}); no rendering adapter is available in this runtime.`);
    return enriched;
  }
  try {
    renderedSoFar.count += 1;
    ctx.stats.requestCount += 1;
    const robotsText = ctx.robots.get(new URL(document.url).origin)?.text ?? "";
    const rendered = await guardedRender({
      adapter, url: document.url, policy, maxBytes: Math.min(ctx.budget.maxBytesPerResponse, TYPE_BYTE_LIMITS.HTML), userAgent: ctx.userAgent,
      resolveHost: ctx.resolveHost, isAllowedOrigin: (origin) => ctx.site.isAllowedOrigin(origin), isAllowedDocument: (url) => ctx.site.isAllowedUrl(url), robotsAllows: (url) => robotsAllows(robotsText, url, ctx.userAgent),
    });
    ctx.obs.renderedPages += 1;
    const renderedDocument: FetchedDocument = { ...document, url: rendered.finalUrl, body: rendered.html, bytes: Buffer.byteLength(rendered.html, "utf8"), sourceHash: hashText(rendered.html), retrieval: "RENDERED", shellSignals: assessment.signals, derivedMarkup: derived || undefined };
    // Retain the rendered result under the requested URL so an interrupted handoff replays it without re-rendering.
    // Only when the render stayed on the requested URL, and with no validators: a stale rendered page is fully
    // re-fetched and re-rendered, never revalidated against the static shell's ETag.
    if (ctx.input.documentCache && rendered.finalUrl === document.url) {
      try { await ctx.input.documentCache.set({ ...renderedDocument, etag: null, lastModified: null, archivedRetrieval: "RENDERED" }); } catch { /* retention never fails a crawl */ }
    }
    return renderedDocument;
  } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
    ctx.stats.warnings.push(`Rendered fallback for ${document.url} failed safely: ${refusalMessage(error, "unknown error")}`);
    return enriched;
  }
}

// A link is a list link when its address names a list, or its own words are exactly the name of one.
const LINKS_KEPT_AHEAD_OF_LISTS = 3;
const LIST_LABEL: Array<[string, RegExp]> = [
  ["roster", /^(?:nav )?(?:our )?(?:roster|artists|acts|clients)$/i],
  ["lineup", /^(?:nav )?(?:20\d\d )?line[- ]?up(?: 20\d\d)?$/i],
  ["releases", /^(?:nav )?(?:our |latest )?(?:releases|discography|catalogue)$/i],
  ["shows", /^(?:nav )?(?:our |upcoming |latest )?(?:events|shows|gigs|tour|tour dates|live dates|what[’']?s on)$/i],
  ["articles", /^(?:nav )?(?:our |latest )?(?:news|blog|articles|features|interviews|reviews|stories|journal|magazine)$/i],
];
// Index pages of shows and writing are named by their last part; a single show or story lives below one.
const INDEX_PATH: Array<[string, RegExp]> = [
  ["shows", /\/(?:events|shows|gigs|tour|tour-dates|live|dates|whats-on|what-s-on)\/?$/i],
  ["articles", /\/(?:news|blog|articles|features|interviews|reviews|stories|journal|magazine)\/?$/i],
];
const indexKind = (url: string): string | null => listPageKind(url) ?? INDEX_PATH.find(([, pattern]) => pattern.test(new URL(url).pathname))?.[0] ?? null;
const MAX_ENTRIES_PER_INDEX = 12;

/** A link a music-research crawl may open: on the site, plannable and admitted by the same rules as any other. */
function plannedLink(href: string, document: FetchedDocument, site: SiteIdentity): string | null {
  const url = site.canonicalize(href, document.url);
  return url && url !== document.url && planableUrl(url) && site.isAllowedOrigin(new URL(url).origin) && site.admitUrl(url, document.url) ? url : null;
}

// How to reach, book or send work to the organisation. These pages are opened before any entry of an index.
const REACH_PATH = /\/(?:contact(?:-us)?|get-in-touch|bookings?|book-us|submissions?|submit(?:-(?:music|a-demo|demos?))?|demos?)\/?$/i;
const REACH_LABEL = /^(?:nav )?(?:contact(?: us)?|get in touch|bookings?|book us|submissions?|submit (?:music|a demo|demos?)|demos?)$/i;
const reachLinks = (document: FetchedDocument, site: SiteIdentity): string[] => [...new Set(anchorLinks(document).flatMap((anchor) => {
  const url = plannedLink(anchor.href, document, site);
  return url && (REACH_PATH.test(new URL(url).pathname) || REACH_LABEL.test(anchor.label.trim())) ? [url] : [];
}))].slice(0, 3);

/**
 * The pages below an index page, wanted only when the index itself gave nothing: no listed names and no events.
 */
function indexEntryLinks(document: FetchedDocument, site: SiteIdentity): string[] {
  if (!indexKind(document.url)) return [];
  const below = `${new URL(document.url).pathname.replace(/\/$/, "")}/`;
  if (readListedNames({ url: document.url, body: `${document.body}${document.derivedMarkup ?? ""}` }).length) return [];
  if (extractEventsFromDocuments([document], { venueName: "" }).eventCandidates.length) return [];
  const links = anchorLinks(document).map((anchor) => anchor.href).filter((href) => { try { return new URL(href, document.url).pathname.startsWith(below); } catch { return false; } });
  return [...new Set(links.flatMap((href) => plannedLink(href, document, site) ?? []))].slice(0, MAX_ENTRIES_PER_INDEX);
}
function listPageLinks(document: FetchedDocument, site: SiteIdentity, taken: Set<string>): string[] {
  const links = anchorLinks(document).flatMap((anchor) => {
    // A link the site rules would refuse must not use up its kind.
    const url = plannedLink(anchor.href, document, site);
    return url ? [{ url, label: anchor.label.trim() }] : [];
  });
  const found: string[] = [];
  // An address that names the list is surer than a label, so addresses choose first.
  for (const kindOf of [(link: { url: string }) => indexKind(link.url), (link: { label: string }) => LIST_LABEL.find(([, pattern]) => pattern.test(link.label))?.[0]]) {
    for (const link of links) {
      const kind = kindOf(link);
      if (!kind || taken.has(kind)) continue;
      taken.add(kind);
      found.push(link.url);
    }
  }
  return found;
}

async function legacyLinkFollowing(ctx: Ctx, args: CrawlInput, verifiedUrl: string): Promise<CrawlOutput> {
  const documents: FetchedDocument[] = [];
  // `rank` only matters for a music-research crawl (listPages): the lowest is opened next.
  const queue: Array<{ url: string; calendar: boolean; rank?: number }> = [{ url: verifiedUrl, calendar: false, rank: 0 }];
  let pagesTried = 0;
  const queuedPages = new Set([verifiedUrl]);
  const queuedCalendars = new Set<string>();
  let calendarBudgetTruncated = false;
  let requiredTraversalIncomplete = false;
  const rendered = { count: 0 };
  const listKinds = new Set<string>();
  // A continued read: the pages left unread come next, and pages already read are not opened again.
  for (const url of args.alreadyRead ?? []) queuedPages.add(url);
  for (const url of args.readFirst ?? []) {
    if (url === verifiedUrl || !ctx.site.admitUrl(url, verifiedUrl)) continue;
    // A feed left unread is still a feed: it is never counted as a page.
    const calendar = ICS_URL.test(url);
    if (calendar) queuedCalendars.add(url);
    else queuedPages.add(url);
    queue.push({ url, calendar, rank: calendar ? 5 : 0.5 });
  }
  while (queue.length && ctx.stats.requestCount < args.budget.maxRequests) {
    // Music research: a page a list names can be queued after many other links, so the next page is chosen by rank
    // and the same page limit is applied when a page is opened, not when it is queued.
    let chosen = 0;
    if (args.listPages) {
      for (let i = 1; i < queue.length; i += 1) if ((queue[i]!.rank ?? 0) < (queue[chosen]!.rank ?? 0)) chosen = i;
      if (!queue[chosen]!.calendar && pagesTried >= args.budget.maxPages) {
        for (let i = queue.length - 1; i >= 0; i -= 1) if (!queue[i]!.calendar) queue.splice(i, 1);
        continue;
      }
    }
    const item = queue.splice(chosen, 1)[0]!;
    const next = item.url;
    if (!item.calendar) pagesTried += 1;
    const robotsText = ctx.robots.get(new URL(next).origin)?.text ?? "";
    if (ctx.robots.has(new URL(next).origin) && !robotsAllows(robotsText, next, ctx.userAgent)) {
      ctx.stats.blockedCount += 1;
      if (item.calendar) ctx.stats.warnings.push(`Optional calendar skipped by robots.txt: ${next}`);
      else {
        ctx.stats.warnings.push(`robots.txt disallows required HTML source: ${next}`);
        requiredTraversalIncomplete = true;
      }
      continue;
    }
    try {
      let document = await fetchDocument(ctx, next, { expected: item.calendar ? "CALENDAR" : "PAGE", entry: next === verifiedUrl && documents.length === 0 });
      if (document.url !== next) queuedPages.add(document.url);
      if (!item.calendar) document = await completeStaticRetrieval(ctx, document, rendered);
      documents.push(document);
      ctx.stats.bytesRead += document.bytes;
      if (item.calendar || document.kind === "CALENDAR") continue;
      ctx.stats.pageCount += 1;
      if (document.kind === "PDF") { ctx.obs.pdfDocuments += 1; continue; }
      if (document.retrieval !== "RENDERED") ctx.obs.staticPages += 1;
      const sourceLinks = discoverUsefulSourceUrls(document, args.requestedExtractors, ctx.site);
      const detailLinks = args.requestedExtractors.includes("EVENTS") && !extractEventsFromDocuments([document]).eventCandidates.length
        ? discoverLikelyEventDetailUrls(document, ctx.site)
        : [];
      // Music research on a non-venue source, inside the same page limit: first the highest ranked links of the entry
      // page, then one roster, line-up, release, show and article index, then what those list (one from each in turn),
      // then everything else.
      const ranked: Array<[string, number]> = [];
      if (args.listPages) {
        if (documents.length === 1) sourceLinks.slice(0, LINKS_KEPT_AHEAD_OF_LISTS).forEach((link) => ranked.push([link, 1]));
        listPageLinks(document, ctx.site, listKinds).forEach((link) => ranked.push([link, 2]));
        reachLinks(document, ctx.site).forEach((link) => ranked.push([link, 2.5]));
        indexEntryLinks(document, ctx.site).forEach((link, i) => ranked.push([link, 3 + i / 100]));
      }
      for (const link of [...sourceLinks, ...detailLinks]) ranked.push([link, args.listPages ? 4 : 0]);
      const queueLimit = args.listPages ? args.budget.maxPages * 8 : args.budget.maxPages;
      for (const [link, rank] of ranked) {
        if (/\.ics(?:$|\?)|[?&]format=ical(?:&|$)/i.test(link)) continue;
        const waiting = args.listPages ? queue.find((entry) => entry.url === link) : undefined;
        if (waiting) waiting.rank = Math.min(waiting.rank ?? rank, rank);
        else if (!queuedPages.has(link) && queuedPages.size < queueLimit && ctx.site.admitUrl(link, document.url)) {
          queuedPages.add(link);
          queue.push({ url: link, calendar: false, rank });
        }
      }
      if (args.requestedExtractors.includes("EVENTS")) {
        const explicit = discoverCalendarUrls(document, ctx.site);
        const fallback = explicit.length || extractEventsFromDocuments([document]).eventCandidates.length ? [] : [calendarFallbackUrl(document)].filter((url): url is string => Boolean(url));
        for (const url of [...explicit, ...fallback]) {
          if (queuedCalendars.has(url) || queuedPages.has(url)) continue;
          if (queuedPages.size + queuedCalendars.size >= args.budget.maxRequests - 1) {
            calendarBudgetTruncated = true;
            continue;
          }
          queuedCalendars.add(url);
          queue.push({ url, calendar: true, rank: 5 });
        }
      }
    } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
      rememberFailure(ctx.stats, error);
      if (error instanceof ContentSkipped) ctx.obs.skippedContent.push({ url: next, reason: error.message });
      if (item.calendar) ctx.stats.warnings.push(`Optional calendar unavailable: ${next}: ${error instanceof Error ? error.message : "unknown error"}`);
      else {
        ctx.stats.warnings.push(`Required HTML source unavailable: ${next}: ${error instanceof Error ? error.message : "unknown error"}`);
        requiredTraversalIncomplete = true;
      }
      if (ctx.stats.requestCount >= args.budget.maxRequests) break;
    }
  }
  const pendingRequiredHtml = queue.some((item) => !item.calendar);
  if (pendingRequiredHtml) {
    requiredTraversalIncomplete = true;
    ctx.stats.warnings.push("Required HTML pages remain beyond the finite crawl budget.");
  }
  if (queue.some((item) => item.calendar) || calendarBudgetTruncated) ctx.stats.warnings.push("Optional calendar evidence was omitted at the finite crawl budget.");
  if (!documents.length) ctx.stats.status = ctx.stats.blockedCount ? "BLOCKED" : "FAILED";
  else if (requiredTraversalIncomplete) ctx.stats.status = "PARTIAL";
  if (ctx.stats.status === "COMPLETED" || ctx.stats.status === "PARTIAL") ctx.stats.failureClass = undefined;
  const stop: CrawlStopReason = !documents.length ? "ENTRY_FAILED" : pendingRequiredHtml ? "REQUEST_BUDGET" : "QUEUE_EXHAUSTED";
  return finish(ctx, { verifiedUrl, finalUrl: documents[0]?.url ?? verifiedUrl, documents }, stop, documents.length ? ctx.obs.dimensionsRequested : []);
}

const ICS_URL = /\.ics(?:$|\?)|[?&]format=ical(?:&|$)/i;
const TRACKING_PARAM = /^(?:tracking|utm_[a-z_]+|fbclid|gclid|mc_[a-z]+)$/i;

/** Aggregates extractor profiles; the core only combines their answers, it never interprets a dimension. */
class ProfileSet {
  readonly profiles: ExtractorProfile[];
  readonly requested: Dimension[];
  readonly priority: Dimension[];
  private readonly states = new Map<string, ProfileState>();

  constructor(profiles: ExtractorProfile[]) {
    this.profiles = profiles;
    this.requested = [...new Set(profiles.flatMap((profile) => profile.dimensions))];
    this.priority = [...new Set(profiles.flatMap((profile) => profile.priorityDimensions))];
    for (const profile of profiles) this.states.set(profile.extractor, {});
  }

  linkDimensions(url: string, label: string): Dimension[] {
    return [...new Set(this.profiles.flatMap((profile) => profile.linkDimensions(url, label)))];
  }

  /** Present only when a requested profile ranks pages by venue information value. */
  get tierOf(): ((url: string, label: string) => number) | undefined {
    const tiering = this.profiles.filter((profile) => profile.pageTier);
    return tiering.length ? (url, label) => Math.min(...tiering.map((profile) => profile.pageTier!(url, label))) : undefined;
  }

  pdfDimensions(url: string, label: string): Dimension[] | null {
    const dims = this.profiles.flatMap((profile) => profile.pdfDimensions(url, label) ?? []);
    return dims.length ? [...new Set(dims)] : null;
  }

  strength(url: string, label: string): number {
    return Math.max(1, ...this.profiles.map((profile) => profile.linkStrength?.(url, label) ?? 1));
  }

  observe(document: FetchedDocument, observation: DocumentObservation, selectedFor: Dimension[]): Dimension[] {
    for (const profile of this.profiles) profile.observe(document, observation, this.states.get(profile.extractor)!, selectedFor);
    return this.profiles.flatMap((profile) => profile.satisfied(this.states.get(profile.extractor)!));
  }

  followUps(document: FetchedDocument, observation: DocumentObservation, open: Set<Dimension>) {
    return this.profiles.flatMap((profile) => profile.followUps?.(document, observation, open) ?? []);
  }
}

function anchorLinks(document: FetchedDocument): Array<{ href: string; label: string; type: string }> {
  const html = `${document.body}${document.derivedMarkup ?? ""}`;
  const navigation = `${tags(html, "nav").map((tag) => tag.inner).join("\n")}\n${tags(html, "header").map((tag) => tag.inner).join("\n")}`;
  const navigationHrefs = new Set(hrefTags(navigation).map((anchor) => anchor.attrs.href ?? ""));
  return hrefTags(html).map((anchor) => {
    const href = anchor.attrs.href ?? "";
    const label = visibleText(anchor.inner).slice(0, 200) || (anchor.attrs.title ?? anchor.attrs["aria-label"] ?? "");
    return { href, label: navigationHrefs.has(href) && href ? `nav ${label}`.trim() : label, type: anchor.attrs.type ?? "" };
  });
}

async function consultSitemaps(ctx: Ctx, planner: GapPlanner, set: ProfileSet, reason: string) {
  const obs = ctx.obs.sitemap;
  obs.consulted = true;
  obs.reason = reason;
  // A path-scoped venue page shares its origin's sitemaps with every other property; they are not read.
  if (ctx.site.scopeUrl) { obs.reason = `${reason}; skipped: sitemaps are outside the verified property path scope`; return; }
  const origin = ctx.site.canonicalOrigin;
  const robots = await ensureRobots(ctx, origin).catch(error => { if (error instanceof TerminalUrlHistoryFailure) throw error; return null; });
  const declared = robotsSitemapDirectives(robots?.text ?? "").map((url) => ctx.site.canonicalize(url, `${origin}/`)).filter((url): url is string => Boolean(url) && ctx.site.isAllowedOrigin(new URL(url!).origin));
  const queue: Array<{ url: string; depth: number }> = (declared.length ? declared : conventionalSitemapUrls(origin)).map((url) => ({ url, depth: 0 }));
  const seen = new Set<string>();
  const maxFetches = ctx.budget.maxSitemapFetches ?? SITEMAP_LIMITS.maxFetches;
  const open = new Set(planner.unsatisfied());
  let foundUrlset = false;
  while (queue.length && obs.fetched.length < maxFetches && ctx.stats.requestCount < ctx.budget.maxRequests - 1) {
    const item = queue.shift()!;
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    if (foundUrlset && item.depth === 0 && !declared.length) break;
    try {
      const result = await fetchResource(ctx, item.url, { expected: "SITEMAP", entry: false });
      obs.fetched.push(result.url);
      const bytes = result.kind === "GZIP" ? inflateSitemap(result.snapshot.bytes) : result.snapshot.bytes;
      if (!bytes) { ctx.stats.warnings.push(`Sitemap ${item.url} could not be decompressed within bounds.`); continue; }
      const parsed = parseSitemap(decodeText(bytes, result.snapshot.headers.get("content-type")));
      obs.urlsSeen += parsed.urls.length;
      if (parsed.kind === "INDEX") {
        if (item.depth + 1 > SITEMAP_LIMITS.maxDepth) continue;
        const children = rankChildSitemaps(parsed.urls.map((entry) => ctx.site.canonicalize(entry.loc, result.url)).filter((url): url is string => Boolean(url) && ctx.site.isAllowedOrigin(new URL(url!).origin)));
        queue.unshift(...children.slice(0, maxFetches).map((url) => ({ url, depth: item.depth + 1 })));
        continue;
      }
      foundUrlset = true;
      for (const entry of parsed.urls) {
        const url = ctx.site.canonicalize(entry.loc, result.url);
        if (!url || !ctx.site.isAllowedOrigin(new URL(url).origin) || planner.has(url) || !planableUrl(url)) continue;
        const pdf = isPdfUrl(url);
        const dims = pdf ? set.pdfDimensions(url, "") : set.linkDimensions(url, "");
        if (!dims || !dims.some((dim) => open.has(dim))) continue;
        planner.add({ url, kind: pdf ? "PDF" : "PAGE", dims, source: "SITEMAP", discoveredFrom: result.url, label: "", strength: set.strength(url, "") });
        obs.candidatesAdded += 1;
      }
    } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
      if (error instanceof ContentSkipped) ctx.obs.skippedContent.push({ url: item.url, reason: error.message });
      if (!(error instanceof CrawlRefusal && /HTTP 404|HTTP 410/.test(error.message))) ctx.stats.warnings.push(`Sitemap unavailable: ${item.url}: ${refusalMessage(error, "unknown error")}`);
    }
  }
}

// Prefer admitted links on the current property to speculative sitemap
// work. Use only the final segment and anchor, never a shared parent slug.
function enrichmentRoute(url: string, label: string) {
  const text = ((new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "") + " " + label).replace(/[-_]+/g," ");
  if (/\b(?:press|jobs|privacy|policy|accessibility statement|news|directions from)\b/i.test(text)) return;
  if (/\b(?:capacities|capacity chart|room layouts?|floor plans?)\b/i.test(text)) return "capacity";
  if (/\b(?:accessibility|access guide|disabled access)\b/i.test(text)) return "accessibility";
  if (/\b(?:technical specifications|technical specs|av equipment)\b/i.test(text)) return "technical";
  return directoryRoute(url, label);
}

function directoryRoute(url: string, label: string) {
  const leaf = new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "";
  const text = (leaf + " " + label).replace(/[-_]+/g," ");
  if (/\b(?:press|media enquiries|jobs|privacy|policy|accessibility statement|directions from)\b/i.test(text)) return;
  if (/\b(?:directions|getting (?:here|there)|how to (?:reach|find)|find us|where (?:we are|to find)|location|travel information|access and facilities)\b/i.test(text)) return "location";
  if (/\b(?:(?:meetings?|conference|function|events?) (?:rooms?|spaces?|facilities)|(?:room|venue|hall|space|private) hire|hire (?:us|our|the)|conference facilities)\b/i.test(text)) return "rooms";
  if (/\b(?:contact|visit us|our address)\b/i.test(text)) return "contact";
  if (/\b(?:facilities|amenities)\b/i.test(text)) return "facilities";
}

async function gapPlannedCrawl(ctx: Ctx, args: CrawlInput, verifiedUrl: string, set: ProfileSet): Promise<CrawlOutput> {
  // A form gap is closed by reading the contact page; it never takes a round-robin turn ahead of other gaps.
  const planner = new GapPlanner(set.requested, set.requested.filter((dim) => !dim.endsWith(":FORM")), undefined, { tierOf: set.tierOf });
  const documents: FetchedDocument[] = [];
  const rendered = { count: 0 };
  const maxPdfs = args.budget.maxPdfDocuments ?? DEFAULT_MAX_PDFS;
  let pdfs = 0;
  let pages = 0;
  let retryableCandidateFailure = false;
  let stop: CrawlStopReason = "QUEUE_EXHAUSTED";
  const fetchedKeys = new Set<string>();
  const targetListing = /^\/venues\/venue-[^/]+-\d+\/?$/i.test(new URL(verifiedUrl).pathname);
  planner.add({ url: verifiedUrl, kind: "PAGE", dims: set.requested, source: "ENTRY", discoveredFrom: null, label: "", strength: 100 });
  for (const seed of (args.seedUrls ?? []).slice(0, 8)) {
    const url = canonicalHttpsUrl(seed);
    if (!url || !ctx.site.isAllowedUrl(url) || !planableUrl(url) || planner.has(url)) continue;
    const dims = set.linkDimensions(url, 'evidenced contact page');
    if (dims.length) planner.add({url, kind:'PAGE', dims, source:'LINK', discoveredFrom:null, label:'independently evidenced page', strength:3});
  }

  const admit = (href: string, label: string, type: string, from: FetchedDocument) => {
    const url = ctx.site.canonicalize(href, from.url);
    if (!url || planner.has(url) || url === from.url) return;
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) if (TRACKING_PARAM.test(key)) parsed.searchParams.delete(key);
    const clean = parsed.toString();
    if (planner.has(clean) || ICS_URL.test(clean) || !planableUrl(clean)) return;
    // Third-party directory detail pages are subject-scoped. Related venue cards,
    // guides, navigation and footer links are not evidence for the requested venue.
    if (targetListing && parsed.origin === new URL(verifiedUrl).origin
      && parsed.pathname.replace(/\/$/, "") !== new URL(verifiedUrl).pathname.replace(/\/$/, "")) {
      ctx.obs.skippedContent.push({ url: clean, reason: "UNRELATED_DIRECTORY_LISTING_SCOPE" });
      return;
    }
    if (!ctx.site.isAllowedOrigin(parsed.origin)) {
      const dims = set.linkDimensions(clean, label).filter((dim) => set.priority.includes(dim));
      if (!dims.length || !ctx.site.admitLinkedSubdomain(clean, from.url)) return;
    }
    if (ctx.site.scopeUrl && !ctx.site.admitUrl(clean, from.url)) {
      ctx.obs.skippedContent.push({ url: clean, reason: "OUTSIDE_PROPERTY_SCOPE" });
      return;
    }
    if (isPdfUrl(clean, type)) {
      const dims = set.pdfDimensions(clean, label);
      if (dims) planner.add({ url: clean, kind: "PDF", dims, source: "LINK", discoveredFrom: from.url, label, strength: set.strength(clean, label) });
      return;
    }
    const dims = set.linkDimensions(clean, label);
    if (args.directoryIdentity && set.tierOf?.(clean,label) !== 4) {
      const route = directoryRoute(clean,label);
      const dim = route === "location" || route === "contact" ? "IDENTITY:ADDRESS"
        : route === "rooms" ? "VENUE_FACTS:SPACES" : route === "facilities" ? "VENUE_FACTS:FACILITIES" : null;
      if (dim && set.requested.includes(dim) && !dims.includes(dim)) dims.push(dim);
    }
    if (dims.length) planner.add({ url: clean, kind: "PAGE", dims, source: "LINK", discoveredFrom: from.url, label, strength: set.strength(clean, label) });
  };

  let sitemapTried = false;
  let roomEvidence = false;
  let inspectedRooms = false;
  let verified = false;
  const observed = new Set<string>();
  const inspected = new Set<string>();
  const needs = set.requested.includes(VENUE_DETAIL) ? new VenueNeeds() : null;
  // Identity and a mailbox do not establish practical completeness. After
  // verification spend only the remaining base allowance on linked gaps.
  function remainingRoutes() {
    const missing = (...fields: string[]) => fields.some(field => !observed.has(field));
    const routes = [];
    if (missing("spaces", "capacity")) routes.push("rooms");
    if (missing("capacity")) routes.push("capacity");
    if (missing("accessibility", "parking", "publicTransport", "wifi", "catering")) routes.push("facilities");
    if (missing("accessibility")) routes.push("accessibility");
    if (missing("avProduction", "sound", "lighting")) routes.push("technical");
    if (missing("parking", "publicTransport")) routes.push("location");
    return routes.filter(route => !inspected.has(route));
  }
  let scopedEmail = false;
  // Adaptive extension: past the base budget, only pages that serve an open relevance gap are read,
  // inside hard page, request, time and byte ceilings (see CrawlBudget.adaptiveExtension).
  const extension = args.budget.adaptiveExtension;
  const startedAt = Date.now();
  const baseRequests = args.budget.maxRequests;
  let extending = false;
  const relevant = (item: Candidate, tier: number) => !!extension && ((extension.tiers ?? [2]).includes(tier) || item.kind === "PDF")
    && item.dims.some((dim) => extension.dimensions.includes(dim) && planner.open().includes(dim));
  for (;;) {
    if (documents.length && planner.allSatisfied()) { stop = "DIMENSIONS_SATISFIED"; break; }
    if (documents.length && !planner.open().length) { stop = "GAPS_EXHAUSTED"; break; }
    if (!extending && (pages >= args.budget.maxPages || ctx.stats.requestCount >= baseRequests)) {
      const baseStop: CrawlStopReason = pages >= args.budget.maxPages ? "PAGE_BUDGET" : "REQUEST_BUDGET";
      if (verified || !extension || !planner.pending().some((item) => relevant(item, planner.tierFor(item)))) { stop = baseStop; break; }
      extending = true;
      // The fetch layer enforces ctx.budget.maxRequests; widen it only by the extension's own allowance.
      ctx.budget = { ...ctx.budget, maxRequests: baseRequests + extension.maxExtraRequests };
      ctx.stats.warnings.push(`ADAPTIVE_EXTENSION_STARTED: base ${baseStop} with relevant pages pending for ${extension.dimensions.filter((dim) => planner.open().includes(dim)).join(", ")}`);
    }
    if (extending && extension) {
      if (pages >= args.budget.maxPages + extension.maxExtraPages) { stop = "PAGE_BUDGET"; break; }
      if (ctx.stats.requestCount >= baseRequests + extension.maxExtraRequests) { stop = "REQUEST_BUDGET"; break; }
      if (Date.now() - startedAt >= extension.maxElapsedMs) { ctx.stats.warnings.push("ADAPTIVE_EXTENSION_TIME_LIMIT"); stop = "REQUEST_BUDGET"; break; }
      if (ctx.stats.bytesRead >= extension.maxTotalBytes) { ctx.stats.warnings.push("ADAPTIVE_EXTENSION_BYTE_LIMIT"); stop = "REQUEST_BUDGET"; break; }
      if (!planner.pending().some((item) => relevant(item, planner.tierFor(item)))) { stop = "GAPS_EXHAUSTED"; break; }
    }
    if (pages >= args.budget.maxPages && !extending) { stop = "PAGE_BUDGET"; break; }
    if (ctx.stats.requestCount >= ctx.budget.maxRequests) { stop = "REQUEST_BUDGET"; break; }
    let preferred: Candidate | null = null;
    // Verification and direct Resources acquisition share the same bounded
    // profile. The latter already has an authenticated property URL.
    const targeted = needs && documents.length && !extending &&
      (args.directoryIdentity ? verified : args.scopeUrl && needs.hasAddress);
    if (targeted && needs) {
      const open = new Set(planner.open());
      const allowed = (item: Candidate, tier: number) => tier !== 4 &&
        new URL(item.url).origin === new URL(documents[0]!.url).origin &&
        (!ctx.site.scopeUrl || withinPropertyScope(item.url,ctx.site.scopeUrl));
      let best = 0;
      for (const item of planner.pending()) {
        if (!item.dims.some(d=>open.has(d)) || !allowed(item,planner.tierFor(item)) ||
            (item.kind === "PDF" && pdfs >= maxPdfs)) continue;
        best = Math.max(best,needs.priority(item));
      }
      if (best) preferred = planner.next(pdfs < maxPdfs,(item,tier)=>allowed(item,tier) && needs.priority(item)===best);
      if (preferred) needs.attempted(preferred);
      else if (args.directoryIdentity || !args.emailGoal || needs.hasEmail) {
        stop = args.directoryIdentity ? "VERIFICATION_EVIDENCE_COMPLETE" : "NO_GAP_CANDIDATES";
        break;
      }
    }
    if (!preferred && args.directoryIdentity && documents.length && !extending) {
      const located = planner.satisfied.has("IDENTITY:ADDRESS");
      const routes = verified ? remainingRoutes() : [...(!located ? ["location","contact"] : []), ...(!inspectedRooms ? ["rooms","facilities"] : [])];
      for (const route of routes) {
        preferred = planner.next(false, (item, tier) => item.kind === "PAGE" && item.source === "LINK" &&
          (!verified || (tier !== 4 && item.discoveredFrom !== null)) &&
          new URL(item.url).origin === new URL(documents[0]!.url).origin &&
          (!ctx.site.scopeUrl || withinPropertyScope(item.url, ctx.site.scopeUrl)) &&
          (verified ? enrichmentRoute : directoryRoute)(item.url,item.label) === route);
        if (preferred) {
          if (verified) inspected.add(route);
          break;
        }
      }
      if (verified && !preferred) { stop = "VERIFICATION_EVIDENCE_COMPLETE"; break; }
    }
    if (!preferred && documents.length && !sitemapTried && !extending) {
      const uncovered = planner.uncoveredGaps(set.priority);
      const spare = (args.budget.maxRequests - ctx.stats.requestCount) - Math.min(args.budget.maxPages - pages, planner.gapServingCount());
      if (uncovered.length && spare >= 1) {
        sitemapTried = true;
        await consultSitemaps(ctx, planner, set, `No linked candidate for ${uncovered.join(", ")}`);
        continue;
      }
    }
    const candidate = preferred ?? planner.next(pdfs < maxPdfs, extending ? relevant : undefined);
    if (!candidate) {
      if (extending) { stop = "GAPS_EXHAUSTED"; break; }
      if (documents.length && !sitemapTried && planner.open().some((dim) => set.priority.includes(dim)) && ctx.stats.requestCount < args.budget.maxRequests - 1) {
        sitemapTried = true;
        await consultSitemaps(ctx, planner, set, "Linked candidates exhausted with open gaps");
        continue;
      }
      stop = documents.length ? "NO_GAP_CANDIDATES" : "ENTRY_FAILED";
      break;
    }
    planner.markDone(candidate.url);
    const entry = candidate.source === "ENTRY";
    try {
      let document = await fetchDocument(ctx, candidate.url, {
        expected: candidate.kind,
        entry,
        venueRelevantPdf: candidate.kind === "PDF" && ctx.budget.maxRelevantPdfBytes != null,
      });
      planner.markDone(document.url);
      if (fetchedKeys.has(planKey(document.url))) continue;
      fetchedKeys.add(planKey(document.url));
      documents.push(document);
      ctx.stats.bytesRead += document.bytes;
      if (document.kind !== "CALENDAR") {
        document = await completeStaticRetrieval(ctx, document, rendered);
        documents[documents.length - 1] = document;
        ctx.stats.pageCount += 1;
        pages += 1;
        if (document.kind === "PDF") {
          pdfs += 1;
          ctx.obs.pdfDocuments += 1;
          ctx.obs.pdfPagesWithText += (document.pdfPages ?? []).filter((page) => page.trim()).length;
        } else if (document.retrieval !== "RENDERED") ctx.obs.staticPages += 1;
      }
      if (candidate.kind === "PAGE" && document.kind === "CALENDAR") continue;
      const observation = createObservation(document, args.requestedExtractors, args.venueName);
      planner.setSatisfied(set.observe(document, observation, candidate.dims));
      if (needs && document.kind !== "CALENDAR" && (!ctx.site.scopeUrl || withinPropertyScope(document.url,ctx.site.scopeUrl))) {
        needs.observe(document.url,candidate.label,observation.resources());
        planner.setSatisfied(needs.satisfied());
      }
      if (args.directoryIdentity && document.kind === "HTML" &&
          (!ctx.site.scopeUrl || withinPropertyScope(document.url,ctx.site.scopeUrl))) {
        const route = directoryRoute(document.url,candidate.label);
        const detail = enrichmentRoute(document.url,candidate.label);
        if (detail) inspected.add(detail);
        inspectedRooms ||= route === "rooms";
        for (const fact of observation.resources().venueFacts) {
          if (!fact.reviewRequired && fact.sourceUrl === document.url) observed.add(fact.fieldName);
        }
        roomEvidence ||= observation.resources().venueFacts.some(f => f.fieldName === "hireSuitability" && !f.reviewRequired);
        // A chain can use an opaque property code rather than repeating
        // the brand as separate words. Only an in-scope, reviewed route
        // can satisfy this goal, and identity must still pass below.
        scopedEmail ||= Boolean(ctx.site.scopeUrl && observation.resources().publicContacts.some(c =>
          c.type === "EMAIL" && !c.reviewRequired && c.sourceUrl === document.url &&
          acceptVenueEmail(c.value,c.sourceUrl,args.venueName ?? "",c.label ?? "").accepted));
        verified = roomEvidence && planner.satisfied.has("IDENTITY:ADDRESS") &&
          (scopedEmail || planner.satisfied.has("PUBLIC_CONTACT:EMAIL")) && args.directoryIdentity(documents);
      }
      if (document.kind !== "HTML") continue;
      for (const link of anchorLinks(document)) admit(link.href, link.label, link.type, document);
      for (const followUp of set.followUps(document, observation, new Set(planner.unsatisfied()))) {
        // A room page first queued as a plain link still gains the needs its follow-up names (add() merges dims).
        if ((planner.has(followUp.url) && followUp.source !== "LINK") || (followUp.kind === "PAGE" && ICS_URL.test(followUp.url))) continue;
        planner.add({ ...followUp, discoveredFrom: document.url, label: "", strength: followUp.kind === "CALENDAR" ? 0 : 1 });
      }
    } catch (error) {
    if (error instanceof TerminalUrlHistoryFailure) throw error;
      rememberFailure(ctx.stats, error);
      if (error instanceof ContentSkipped) ctx.obs.skippedContent.push({ url: candidate.url, reason: error.message });
      const message = error instanceof Error ? error.message : "unknown error";
      if (entry) {
        ctx.stats.warnings.push(`Required HTML source unavailable: ${candidate.url}: ${message}`);
        // A byte ceiling is a page failure, not proof that every independently eligible page is unavailable.
        // Keep the ceiling intact; use the existing robots/sitemap and request budgets for recovery.
        if (/size limit|body exceeded its size limit/i.test(message) && args.requestedExtractors.includes('PUBLIC_CONTACT')) {
          retryableCandidateFailure = true;
          if (!planner.gapServingCount() && !sitemapTried) {
            sitemapTried = true;
            await consultSitemaps(ctx, planner, set, 'Oversized entry; independently eligible contact pages');
          }
          if (planner.gapServingCount()) continue;
        }
        stop = "ENTRY_FAILED";
        break;
      }
      if (error instanceof CrawlRefusal && error.failureClass === "RETRYABLE") retryableCandidateFailure = true;
      ctx.stats.warnings.push(`${candidate.kind === "CALENDAR" ? "Optional calendar" : candidate.kind === "PDF" ? "Optional PDF" : "Candidate page"} unavailable: ${candidate.url}: ${message}`);
    }
  }
  const gapsLeft = planner.unsatisfied().filter((dim) => set.priority.includes(dim));
  const budgetStopped = stop === "PAGE_BUDGET" || stop === "REQUEST_BUDGET";
  const pendingGapCandidates = budgetStopped && planner.gapServingCount() > 0;
  if (pendingGapCandidates) ctx.stats.warnings.push(`Evidence gaps (${planner.unsatisfied().join(", ")}) remain beyond the finite crawl budget.`);
  const htmlDocuments = documents.filter((item) => item.kind !== "CALENDAR");
  if (!htmlDocuments.length) ctx.stats.status = ctx.stats.blockedCount ? "BLOCKED" : "FAILED";
  else if ((pendingGapCandidates && gapsLeft.length) || retryableCandidateFailure) ctx.stats.status = "PARTIAL";
  if (ctx.stats.status === "COMPLETED" || ctx.stats.status === "PARTIAL") ctx.stats.failureClass = undefined;
  ctx.obs.selections = planner.selections;
  ctx.obs.unreadByKind = unreadByKind(planner.pending());
  ctx.obs.contactPathsRemaining = planner.pending().filter((item) => item.dims.includes("PUBLIC_CONTACT:EMAIL")).length;
  return finish(ctx, { verifiedUrl, finalUrl: htmlDocuments[0]?.url ?? verifiedUrl, documents }, stop, [...planner.satisfied]);
}

export async function crawlVerifiedSource(args: CrawlInput): Promise<CrawlOutput> {
  const verifiedUrl = canonicalHttpsUrl(args.verifiedUrl);
  if (!verifiedUrl) throw new Error("Verified source URL must be public HTTPS.");
  const scopeUrl = args.scopeUrl ? canonicalHttpsUrl(args.scopeUrl) : null;
  if (args.scopeUrl && !scopeUrl) throw new Error("Verified path scope must be public HTTPS.");
  const site = new SiteIdentity(verifiedUrl, 2, scopeUrl);
  for (const url of (args.seedUrls ?? []).slice(0, 8)) site.admitEvidencedUrl(url);
  const profiles = args.profiles ?? profilesFor(args.requestedExtractors, site, { emailGoal: args.emailGoal === true, venueName: args.venueName ?? "" });
  const stats: CrawlStats = { requestCount: 0, pageCount: 0, bytesRead: 0, redirects: 0, blockedCount: 0, retries: 0, warnings: [], status: "COMPLETED" };
  const ctx: Ctx = {
    budget: args.budget, stats, obs: emptyObservability(verifiedUrl, site, args, profiles), site, fetchImpl: args.fetchImpl,
    resolveHost: args.resolveHost ?? defaultResolveHost, userAgent: args.userAgent ?? "AiRevenueEngineNexusSourceDiscovery/1.0",
    politeness: args.politeness ?? sharedOriginPoliteness, sleep: args.sleep ?? realSleep, now: args.now ?? (() => new Date()), robots: new Map(), input: args,
    singleFlightBase: (args.politeness ?? sharedOriginPoliteness).singleFlightHits,
  };
  try {
  const origin = new URL(verifiedUrl).origin;
  const robots = await ensureRobots(ctx, origin);
  if (robots.status === "UNAVAILABLE") {
    const failureClass = robots.error?.failureClass ?? "RETRYABLE";
    stats.warnings.push(`robots.txt could not be checked: ${robots.error?.message ?? "unknown error"}`);
    stats.status = failureClass === "RETRYABLE" ? "FAILED" : "BLOCKED";
    stats.failureClass = failureClass;
    if (failureClass === "TERMINAL") stats.blockedCount = Math.max(stats.blockedCount, 1);
    else stats.blockedCount += 1;
    return finish(ctx, { verifiedUrl, finalUrl: verifiedUrl, documents: [] }, "ROBOTS_UNAVAILABLE");
  }
  if (!robotsAllows(robots.text, verifiedUrl, ctx.userAgent)) {
    stats.status = "BLOCKED";
    stats.blockedCount += 1;
    stats.warnings.push("robots.txt disallows the verified source path.");
    stats.failureClass = "TERMINAL";
    ctx.obs.blockedPages.push({ url: verifiedUrl, reason: "ROBOTS_DISALLOW" });
    return finish(ctx, { verifiedUrl, finalUrl: verifiedUrl, documents: [] }, "ROBOTS_BLOCKED");
  }
  const output = await (gapPlanned(profiles) ? gapPlannedCrawl(ctx, args, verifiedUrl, new ProfileSet(profiles)) : legacyLinkFollowing(ctx, args, verifiedUrl));
  for (const document of output.documents) await args.documentCache?.keep?.(document);
  return output;
  } catch (error) {
    if (!(error instanceof TerminalUrlHistoryFailure)) throw error;
    stats.status = "BLOCKED";
    stats.failureClass = "TERMINAL";
    stats.blockedCount += 1;
    stats.warnings.push(error.message);
    diagnostic(ctx, error.url, error);
    ctx.obs.blockedPages.push({ url: manifestSafeUrl(error.url), reason: error.code });
    // pageCount counts returned evidence pages. Withhold fetched pages on an operational block,
    // while retaining actual requests, bytes and response manifests for audit/accounting.
    const withheldPages = stats.pageCount;
    stats.pageCount = 0;
    if (withheldPages) stats.warnings.push(`${withheldPages} fetched page(s) withheld after terminal URL history failure.`);
    const result = finish(ctx, { verifiedUrl, finalUrl: verifiedUrl, documents: [] }, "ENTRY_FAILED");
    stats.status = "BLOCKED";
    ctx.obs.finalStatus = "BLOCKED";
    stats.disposition = { ...stats.disposition!, code: error.code, category: "EVIDENCE_HELD", retryable: false, businessConclusion: false, url: manifestSafeUrl(error.url), httpStatus: error.status };
    return result;
  }
}

/** Established ranked link-following is kept whenever no requested profile asks for gap planning (e.g. EVENTS-only). */
function gapPlanned(profiles: ExtractorProfile[]) {
  return profiles.some((profile) => profile.strategy === "GAP_PLANNED");
}

/**
 * Almost no text, and nothing stated besides a name, social links or a logo. Judged by how the page is built, never by
 * its words: a maintenance notice, a parked shell and a very small site look alike until it is looked at again.
 */
export function isThinPage(document: FetchedDocument): boolean {
  if (document.kind === "PDF") return false;
  const body = `${document.body}${document.derivedMarkup ?? ""}`;
  if (visibleText(body).trim().length >= 200) return false;
  // Content held elsewhere, or a way to reach someone.
  if (/<(?:iframe|frame|form)\b|http-equiv=["']?refresh|href=["']\s*(?:mailto|tel):/i.test(body)) return false;
  const own = new URL(document.url);
  const ownPage = hrefTags(body).some((link) => {
    try { const url = new URL(link.attrs.href ?? "", own); return url.origin === own.origin && url.pathname !== own.pathname; } catch { return false; }
  });
  if (ownPage || readListedNames({ url: document.url, body }).length) return false;
  const found = extractFromFetchedDocuments([document], ["IDENTITY", "PUBLIC_CONTACT", "EVENTS", "VENUE_FACTS"]);
  return !found.eventCandidates.length && !found.publicContacts.length && !found.venueFacts.length && !found.identityFacts.some((fact) => fact.fieldName === "address");
}

export function extractFromFetchedDocuments(documents: FetchedDocument[], requestedExtractors: SourceExtractor[], venueName = "") {
  const isCalendar = (document: FetchedDocument) => document.kind === "CALENDAR" || /text\/calendar/i.test(document.contentType ?? "") || /(?:\.ics|[?&]format=ical)(?:$|&)/i.test(document.url);
  const resources = extractResourcesFromDocuments(documents.filter((document) => !isCalendar(document)), requestedExtractors, venueName);
  const events = requestedExtractors.includes("EVENTS")
    ? extractEventsFromDocuments(documents.filter((document) => document.kind !== "PDF"), { venueName })
    : { eventCandidates: [], warnings: [], evidenceRefs: [] };
  return {
    ...resources,
    eventCandidates: events.eventCandidates,
    evidenceRefs: [...new Set([...resources.evidenceRefs, ...events.evidenceRefs])],
    warnings: [...resources.warnings, ...events.warnings],
  };
}
