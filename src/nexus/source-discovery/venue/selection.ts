import { VENUE_ACCESS_DETAIL } from "./page-tier.ts";
import { canonicalHttpsUrl } from "../network.ts";
import { isPdfUrl, pathWords, planableUrl } from "../planner.ts";

/** Venue crawl dimensions. The shared planner schedules these; it does not interpret them. */
export const VENUE_DIMENSIONS = {
  contact: ["PUBLIC_CONTACT:DIRECT", "PUBLIC_CONTACT:EMAIL"],
  spaces: ["VENUE_FACTS:SPACES"],
  capacity: ["VENUE_FACTS:CAPACITY"],
  facilities: ["VENUE_FACTS:FACILITIES"],
  accessibility: ["VENUE_FACTS:ACCESSIBILITY"],
  images: ["IMAGE_CANDIDATES:IMAGES"],
  identity: ["IDENTITY:NAME", "IDENTITY:ADDRESS"],
  description: ["VENUE_DESCRIPTION:CHARACTER"],
} as const;

const SKIP_PATH = /\b(?:whats?-?on|whatson|tickets?|box-?office|news|blog|shop|store|cart|privacy|cookies?|careers?|jobs|search|login|account|directions-from|catalogue|catalog)\b/i;
const CONTACT = /\b(?:contact|faq(?:s)?|enquir\w*|inquir\w*|bookings?|hire|private[- ](?:hire|events?|experiences?|functions?)|get[- ]in[- ]touch|find[- ]us)\b/i;
const SPACES = /\b(?:spaces?|rooms?|venues|halls?|suites?|studios?|auditor(?:ium|ia)|ballrooms?|lounges?|terraces?|pavilions?|floor[- ]?plans?|our[- ]venue|function[- ]spaces?)\b/i;
const HIRE = /\b(?:special[- ]events?|corporate[- ]events?|events?[- ](?:hire|enquir\w*|spaces?|venues|team|packages?|and[- ]functions?)|(?:group|large)[- ](?:group[- ])?bookings?|venue[- ]hire|private[- ](?:hire|events?|dining|parties|experiences?|functions?|rooms?|spaces?|venues?)|functions?|hire|weddings?|conferenc\w*|meetings?|corporate|exhibitions?|banquets?|parties|celebrations?|filming|photo[- ]shoots?)\b/i;
const CAPACITY = /\b(?:capacit\w*|specifications?|tech(?:nical)?[- ]specs?|floor[- ]?plans?|dimensions|seating|layouts?|brochures?|venue[- ]packs?|fact[- ]?sheets?)\b/i;
const ACCESS_ROUTE = /\b(?:parking|getting[- ]here|directions)\b/i;
const PRACTICAL = /\b(?:facilit\w*|amenit\w*|how[- ]to[- ](?:get|find)|catering|bars?|licen[cs]ing|audio[- ]?visual|\bav\b|staging|load[- ]?in|accommodation|cloakroom|toilets?|curfew|wifi|wi-fi)\b/i;
const IMAGES = /\b(?:galler(?:y|ies)|photos?|images|pictures|virtual[- ]tour|media)\b/i;
const ABOUT = /\b(?:about|our[- ]story|the[- ]venue|visit|location|history)\b/i;
const PDF_USEFUL = /\b(?:venue|hire|wedding|weddings|conferenc\w*|capacity|floor|plan|technical|spec|brochure|pack|access|room|rooms|space|spaces|events?|corporate|meetings?|functions?|parties|party|private|exclusive|faqs?)\b/i;
/** The pages an organiser books from; they lead within their tier. */
const CORE_EVENT_HIRE = /\b(?:venue[- ]hire|private[- ](?:hire|events?|dining|parties|functions?)|exclusive[- ](?:hire|use)|hire|functions?|function[- ]rooms?|weddings?|corporate|conferenc\w*|meetings?|events?[- ](?:spaces?|hire|venues?)|spaces?|capacit\w*|floor[- ]?plans?|brochures?|(?:venue|event|wedding|hire)[- ]packs?)\b/i;
/** Bedrooms, spa and leisure pages whose rooms, suites and packages are not event spaces. */
const LEISURE_OR_STAY = /\b(?:spa|spas|treatments?|wellness|beauty|massages?|stay|stays|overnight|bedrooms?|guest[- ]rooms?|hotel[- ]rooms?|accommodation|glamping)\b/i;
const PDF_SKIP = /\b(?:menu|privacy|policy|job|accounts|minutes|newsletter|voucher)\b/i;

export type VenueLinkAssessment = {
  url: string;
  dims: string[];
  strength: number;
  reason: string;
};

function words(url: string, label: string): string {
  return `${pathWords(url)} ${label}`.replace(/\s+/g, " ").trim();
}

/** Path, link text, navigation marker, and PDF context. Keyword match alone does not select a page. */
export function assessVenueLink(url: string, label = ""): VenueLinkAssessment | null {
  if (!planableUrl(url)) return null;
  if (/directions-from|\/(?:menu|catalogue|catalog)(?:\/|$)/i.test(new URL(url).pathname)) return null;
  const inNavigation = /\bnav\b/i.test(label);
  const text = words(url, label.replace(/\bnav\b/gi, " "));
  const pdf = isPdfUrl(url);
  if (pdf && (PDF_SKIP.test(text) || !PDF_USEFUL.test(text))) return null;
  if (!pdf && SKIP_PATH.test(text) && !CONTACT.test(text) && !SPACES.test(text)) return null;
  const dims = new Set<string>();
  const reasons: string[] = [];
  if (inNavigation) reasons.push("primary-navigation");
  if (CONTACT.test(text)) { VENUE_DIMENSIONS.contact.forEach((dim) => dims.add(dim)); reasons.push("contact-route"); }
  if (SPACES.test(text) || HIRE.test(text)) { VENUE_DIMENSIONS.spaces.forEach((dim) => dims.add(dim)); reasons.push("space-or-hire"); }
  const path = new URL(url).pathname;
  if (CAPACITY.test(text) || pdf) { VENUE_DIMENSIONS.capacity.forEach((dim) => dims.add(dim)); reasons.push(pdf ? "venue-pdf" : "capacity-or-specification"); }
  const accessRoute = VENUE_ACCESS_DETAIL.test(text) || ACCESS_ROUTE.test(text);
  if (PRACTICAL.test(text) || accessRoute) {
    if (accessRoute) dims.add("VENUE_FACTS:ACCESSIBILITY");
    dims.add("VENUE_FACTS:FACILITIES");
    reasons.push("practical-detail");
  }
  if (IMAGES.test(text)) { dims.add("IMAGE_CANDIDATES:IMAGES"); reasons.push("gallery"); }
  if (ABOUT.test(text)) {
    VENUE_DIMENSIONS.identity.forEach((dim) => dims.add(dim));
    dims.add("VENUE_DESCRIPTION:CHARACTER");
    reasons.push("venue-character");
  }
  if (HIRE.test(text)) { dims.add("VENUE_DESCRIPTION:CHARACTER"); reasons.push("event-use"); }
  if (!dims.size) return null;
  const depth = path.split("/").filter(Boolean).length;
  const explicitFaq = /\bfaq(?:s)?\b/i.test(text);
  const namedSpacePage = /\/(?:spaces|rooms)\/[^/]+\/?$/i.test(path);
  // The boost needs the hire purpose in the path itself: anchor text alone ("Venue hire" on another property's
  // contact page of a group site) must not lift that page above the venue's own landing page.
  const core = CORE_EVENT_HIRE.test(pathWords(url)), leisure = LEISURE_OR_STAY.test(text);
  const purpose = core && !leisure ? 4 : leisure && !core ? -4 : 0;
  const strength = (inNavigation ? 4 : 0) + Math.min(reasons.length, 4) * 2 + (pdf ? 3 : 0) + (explicitFaq ? 3 : 0) + (namedSpacePage ? 5 : 0) + purpose - Math.min(depth, 4);
  return { url, dims: [...dims], strength: Math.max(strength, 1), reason: reasons.join("+") };
}

export function venueLinkDimensions(url: string, label = ""): string[] {
  return assessVenueLink(url, label)?.dims ?? [];
}

export function venueLinkStrength(url: string, label = ""): number {
  return assessVenueLink(url, label)?.strength ?? 1;
}

export function rankVenueLinks(htmlAnchors: Array<{ href: string; label: string }>, pageUrl: string): VenueLinkAssessment[] {
  const ranked = new Map<string, VenueLinkAssessment>();
  for (const anchor of htmlAnchors) {
    const url = canonicalHttpsUrl(anchor.href, pageUrl);
    if (!url || new URL(url).origin !== new URL(pageUrl).origin) continue;
    const assessment = assessVenueLink(url, anchor.label);
    if (!assessment) continue;
    const existing = ranked.get(url);
    if (!existing || assessment.strength > existing.strength) ranked.set(url, assessment);
  }
  return [...ranked.values()].sort((a, b) => b.strength - a.strength || a.url.localeCompare(b.url));
}
