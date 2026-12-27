import { listedDomainLabels } from "./public-suffix.ts";
import { VENUE_EMAIL_RELATIONSHIPS } from "./contracts.ts";

/**
 * Shared venue-email acceptance for official-website discovery and the crawler email dimension.
 * Profiles import this module directly so they do not depend on the discovery orchestrator.
 */

type RejectionCategory = "SOCIAL_PROFILE" | "MAPS_OR_SEARCH_ENGINE" | "DIRECTORY" | "TICKETING" | "TRAVEL_OR_BOOKING_PLATFORM" | "REVIEW_SITE" | "AGGREGATOR" | "CACHED_OR_MIRRORED";
const REJECTED_HOSTS: Record<RejectionCategory, string[]> = {
  SOCIAL_PROFILE: ["facebook.com", "fb.com", "instagram.com", "tiktok.com", "linkedin.com", "twitter.com", "x.com", "youtube.com", "youtu.be", "linktr.ee", "pinterest.com", "threads.net", "snapchat.com", "wa.me", "whatsapp.com"],
  MAPS_OR_SEARCH_ENGINE: ["goo.gl", "g.page", "bing.com", "duckduckgo.com", "yahoo.com", "apple.com", "waze.com", "here.com", "openstreetmap.org", "mapquest.com", "maptons.com", "directmap.co.za", "directmap.info", "mapcarta.com", "toponavi.com", "yandex.ru", "yandex.com", "moovitapp.com"],
  DIRECTORY: ["tortoisepath.com", "yell.com", "thomsonlocal.com", "192.com", "cylex-uk.co.uk", "cylex.co.za", "hotfrog.co.uk", "hotfrog.co.za", "scoot.co.uk", "freeindex.co.uk", "brownbook.net", "foursquare.com", "yelp.com", "yelp.co.uk", "brabys.com", "yellowpages.co.za", "yellowpages.net", "sayellow.com", "sa-venues.com", "snupit.co.za", "localbusinesses.co.za", "bizcommunity.com", "infobel.com", "cybo.com", "companieshouse.gov.uk", "find-and-update.company-information.service.gov.uk", "endole.co.uk", "opencorporates.com", "bark.com", "hireaspace.co.uk", "tagvenue.com", "venuedirectory.com", "venuescanner.com", "headbox.com", "coolplaces.co.uk", "hitched.co.uk", "bridebook.com", "confetti.co.uk", "venuefinder.com", "hirespace.com", "venuelist.co.za", "weddingvenues.co.za", "conference-venues.co.za", "eventective.com", "partyvenues.co.za", "uniquevenues.co.uk", "squaremeal.co.uk", "designmynight.com", "zomato.com", "opentable.co.uk", "opentable.com", "dineplan.com", "seatme.co.za", "cylex.net.za", "infobel.co.za", "yellosa.co.za", "eventvenuessa.co.za", "za-southafrica.com", "africa-places.com", "worldorgs.com", "worldplaces.me", "joyribbons.com", "theaisle.co.za", "whalecoastdirectory.co.za", "pretoria.co.za", "findmy.co.za", "sabusinesslistings.co.za", "hotelcontact.net", "procompare.co.za", "castawayza.co.za", "momsdirectory.co.za", "blaauwberg.net", "cvent.com", "wheretostay.co.za", "where2stay.co.za", "roomsforafrica.com", "sleeping-out.co.za", "dirtyboots.co.za", "topweddingsuppliers.co.za", "tietheknot.co.za", "weddingmate.co.za", "linkabride.co.za", "theknot.com", "zola.com", "eventbookr.com", "10times.com", "privateproperty.co.za", "property24.com", "seymourproperties.co.za", "harcourts.co.za", "seeff.com", "anvilproperty.co.za", "officeplace.co.za", "rentbyowner.com", "fresha.com", "aeroleads.com", "rentechdigital.com", "infoisinfo.co.za", "africabizinfo.com", "africabz.com", "com-gauteng.com", "findglocal.com", "showme.co.za", "inyourpocket.com", "top-rated.online", "taxigator.net", "grabvil.com", "turnupx.com", "threegigs.co.za", "medpages.info", "artefacts.co.za", "indeed.com", "givingmore.co.za", "sadcgov.com", "govonline.co.za", "hotel.com.au", "capetownhotelsearch.com", "capetown-hotels-za.com", "res-discover.com", "zaagster.com", "myguidecapetown.com", "myguidejohannesburg.com", "evendo.com", "capetownwithkids.com", "dinokeng.co.za"],
  TICKETING: ["eventbrite.com", "eventbrite.co.uk", "eventbrite.co.za", "ticketmaster.co.uk", "ticketmaster.com", "seetickets.com", "skiddle.com", "dice.fm", "ticketweb.uk", "gigantic.com", "fatsoma.com", "ents24.com", "songkick.com", "bandsintown.com", "quicket.co.za", "computicket.com", "webtickets.co.za", "howler.co.za", "tixsa.co.za", "plankton.mobi", "ticketpro.co.za", "stubhub.com", "stubhub.co.uk", "viagogo.com", "twickets.live", "allevents.in", "meetup.com", "residentadvisor.net", "ra.co", "wegottickets.com", "ticketsource.co.uk", "feverup.com"],
  TRAVEL_OR_BOOKING_PLATFORM: ["booking.com", "expedia.com", "expedia.co.uk", "hotels.com", "airbnb.com", "airbnb.co.uk", "airbnb.co.za", "agoda.com", "trivago.com", "trivago.co.uk", "trivago.co.za", "lastminute.com", "laterooms.com", "kayak.com", "kayak.co.uk", "lekkeslaap.co.za", "travelground.com", "safarinow.com", "hostelworld.com", "trip.com", "planetofhotels.com", "skyscanner.com", "skyscanner.net", "skyscanner.qa", "skyscanner.co.za", "skyscanner.gg", "lodging-world.com", "guestreservations.com", "bnbfinder.co.za", "hopegoo.com", "destinali.com", "onthebeach.co.uk", "directbooking.ro", "ticati.com", "letsbookhotel.com", "businesshotels.com", "travelweekly.com", "travelweekly-asia.com", "reserving.com", "hotwire.com", "vrbo.com"],
  REVIEW_SITE: ["tripadvisor.com", "tripadvisor.co.uk", "tripadvisor.co.za", "trustpilot.com", "reviews.io", "hellopeter.com", "feefo.com"],
  AGGREGATOR: ["wikipedia.org", "wikiwand.com", "wikidata.org", "timeout.com", "visitlondon.com", "visitbritain.com", "southafrica.net", "whatsonstage.com", "list.co.uk", "designmynight.com", "happyfresh.co.za", "medium.com", "blogspot.com", "wordpress.com", "reddit.com", "quora.com", "magicpin.com", "restaurantguru.com", "wanderlog.com", "mindtrip.ai", "scribd.com", "vota.org", "b2bhint.com", "goafricaonline.com", "shazam.com", "citizen.co.za", "novanews.co.za", "iol.co.za", "news24.com", "timeslive.co.za", "dailymaverick.co.za", "mg.co.za", "moneyweb.co.za", "capetownetc.com", "goodthingsguy.com", "whatsonincapetown.com", "capetownmagazine.com", "capetown.travel", "cometocapetown.com", "westcoastway.co.za", "vaalmeander.co.za", "visitstellenbosch.org", "sahistory.org.za", "saflii.org", "opengazettes.org.za", "pmg.org.za", "elections.org.za", "ivote.co.za", "etenders.gov.za", "issuu.com", "shutterstock.com", "gettyimages.com", "jambase.com", "researchgate.net", "journals.co.za", "tandfonline.com"],
  CACHED_OR_MIRRORED: ["webcache.googleusercontent.com", "cc.bingj.com", "archive.org", "archive.ph", "archive.today", "translate.goog"],
};
const SOCIAL_HOSTS = ["facebook.com", "instagram.com", "linkedin.com", "twitter.com", "x.com", "youtube.com", "tiktok.com", "linktr.ee"];
// Measured historical false-positive: these hotel subdomains belong to a
// multi-property booking directory, not to the named hotel or its operator.
REJECTED_HOSTS.TRAVEL_OR_BOOKING_PLATFORM.push("hotels-of-london.com");
// Listing, venue-finding, food-ordering and travel-guide hosts observed in the 2026-12-13 second-20 search
// receipts. Each took a verification slot (or a candidate rank) that the venue's own site needed.
REJECTED_HOSTS.DIRECTORY.push("venuecrew.com", "weddingvenuelist.co.uk", "hallmatch.co.uk", "cornwallweddings.co.uk", "wheree.com", "planomato.com", "conferences-uk.org.uk", "functionfixers.co.uk", "dine.co.uk", "checkmypostcode.uk", "dine-online.co.uk", "scoresonthedoors.org.uk", "eatwisely.co.uk");
REJECTED_HOSTS.TRAVEL_OR_BOOKING_PLATFORM.push("thefork.co.uk", "thefork.com", "just-eat.co.uk", "deliveroo.co.uk", "ubereats.com", "lartisien.com", "visasignaturehotels.com");
REJECTED_HOSTS.AGGREGATOR.push("forbestravelguide.com", "theluxuryeditor.com", "luxuryrestaurantguide.com", "cntraveler.com", "guide.michelin.com");
/** "the-lanesborough.at-london-hotels.com", "st-giles-house-hotel.in-norfolk.com": per-hotel subdomains of an affiliate booking network. */
const AFFILIATE_HOTEL_NETWORK = /^(?:at-[a-z-]+-hotels|in-[a-z]+(?:-[a-z]+)?)\.com$/;
const GENERIC_NAME_TOKENS = new Set(["the", "and", "venue", "venues", "grand", "hall", "halls", "club", "barn", "hotel", "hotels", "conference", "conferences", "centre", "center", "room", "rooms", "house", "lodge", "manor", "estate", "farm", "inn", "arms", "bar", "lounge", "studio", "studios", "event", "events", "function", "functions", "park", "gardens", "garden", "court", "place", "spa", "country", "city", "town", "village", "community", "church", "theatre", "theater", "arena", "pavilion", "suite", "suites", "space", "spaces", "loft", "warehouse", "boutique", "guest", "guesthouse", "resort", "retreat", "restaurant", "cafe", "social", "sports", "golf", "cricket", "rugby", "football", "bowls", "royal", "old", "new"]);
const SECOND_LEVEL_SUFFIX = /^(?:co|org|ac|gov|net|com|ltd|plc|me|nic|web|nom|sch|police|mod|nhs)\.(?:uk|za)$/;
const FREE_MAIL_DOMAINS = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk", "live.com", "live.co.uk", "msn.com", "yahoo.com", "yahoo.co.uk", "ymail.com", "icloud.com", "me.com", "aol.com", "btinternet.com", "sky.com", "talktalk.net", "virginmedia.com", "gmx.com", "protonmail.com", "proton.me", "mweb.co.za", "telkomsa.net", "vodamail.co.za", "webmail.co.za", "iafrica.com", "absamail.co.za", "lantic.net", "polka.co.za", "afrihost.co.za", "cybersmart.co.za"]);
const PLATFORM_OR_PLACEHOLDER_EMAIL_DOMAIN = /(?:^|\.)(?:eventsuite\.[a-z.]+|prestigeid\.[a-z.]+|prestige-id\.[a-z.]+|example\.(?:com|org|net)|sentry\.io|wixpress\.com|domain\.com|email\.com|yourdomain\.[a-z.]+|yoursite\.[a-z.]+|mysite\.com|website\.com|company\.com)$/;
const NON_CONTACT_MAILBOX = /^(?:no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|abuse|webmaster|hostmaster|privacy|dpo|gdpr|dataprotection|unsubscribe|bounce[s]?)$/;
const DESIGNER_CONTEXT = /\b(?:designed|developed|built|created)\s+by\b|\b(?:website|site|web)\s+(?:by|design(?:ed)?(?:\s+by)?)\b|\bpowered by\b|\bweb\s?design\b|\b(?:web\s*)?(?:designer|developer)\b/i;
const PRIVACY_CONTEXT = /\b(?:privacy\s+(?:officer|team|contact|e-?mail|enquir\w*|requests?)|data[- ]protection|dpo|gdpr)\b|\bprivacy\s*[:=]/i;
// A newsletter's standalone policy link is not a contact role. Explicit
// questions about a policy/notice still identify a privacy-only destination.
const PRIVACY_POLICY_ENQUIRY = /\b(?:questions?|queries|enquir\w*|inquir\w*|requests?|concerns?|information|contact(?:\s+us)?)\s+(?:about|regarding|concerning|on)\s+(?:(?:this|our|the)\s+)?privacy(?:\s+(?:policy|notice))?\b|\bprivacy\s+(?:policy|notice)\s*[:;,\-]?\s*(?:(?:for|if you have)\s+(?:any\s+)?)?(?:questions?|queries|enquir\w*|inquir\w*|requests?|concerns?)\b/i;
const EXPLICIT_VENUE_CONTACT = /(?:^|[^a-z])(?:e-?mails?|enquir(?:y|ies)|inquir(?:y|ies)|bookings?|reservations?|venue[- ]hire|contact(?:\s+us)?|functions?)\s*[:\-]/i;
const PURPOSE_PUBLISHED_CONTACT = /\b(?:venue[- ]hire|private[- ](?:hire|events?|dining)|hire|functions?|sales|conference|corporate support|corporate|weddings?|meetings?|events? enquiries|all other enquiries|general enquiries|box[- ]office|ticket(?:ing| sales)?|bookings?|reservations?|enquir(?:y|ies)|inquir(?:y|ies)|special requests|larger groups|contact form|please (?:email|contact)|email (?:[A-Z][\p{L}'-]+|us)|contact (?:[A-Z][\p{L}'-]+|us)|drop us a note)\b/iu;
const NAMED_STAFF_CONTACT = /\b(?:please )?(?:email|contact)\s+[A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+){0,2}\b/iu;
const VENUE_ROLE_MAILBOX = /^(?:info|hello|hi|contact|contactus|enquiries|enquiry|enquire|inquiries|inquiry|bookings?|book|events?|eventsteam|functions?|hire|venuehire|privatehire|venues?|office|boxoffice|tickets?|ticketsales|reception|reservations?|hospitality|conference|conferences|conferencing|weddings?|sales|admin|manager|management|frontdesk|guests?|stay|marketing|press|technical|general|notes|groups?|meetings?|catering|restaurant|studio|team|mail|welcome)$/;
const EMAIL_SHAPE = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

function normalise(value: string) { return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
function hostMatches(host: string, domain: string) { return host === domain || host.endsWith(`.${domain}`); }
function isSocialUrl(value: string) {
  const host = new URL(value).hostname.toLowerCase().replace(/^www\./, "");
  return SOCIAL_HOSTS.some((socialHost) => host === socialHost || host.endsWith(`.${socialHost}`));
}

/** Venue-type words that may stand in for one another in a name match ("Foo Hotel" / "Foo Inn"). Shared by name matching and group-property pages. */
export const INTERCHANGEABLE_VENUE_SUFFIXES: ReadonlySet<string> = new Set([
  "venue", "venues", "centre", "center", "hall", "halls", "room", "rooms", "space", "spaces",
  "function", "functions", "event", "events", "estate", "farm", "lodge", "hotel", "guesthouse",
  "inn", "resort", "retreat", "garden", "gardens", "park", "club", "group", "bar", "lounge",
  "restaurant", "cafe", "bistro", "grill", "theatre", "theater", "studio", "studios", "house",
  "manor", "villa", "villas", "court", "place", "pavilion", "arena",
]);

export function distinctiveNameTokens(name: string) {
  return normalise(name).split(/\s+/).filter((token) => token.length > 2 && !GENERIC_NAME_TOKENS.has(token));
}
export function isGenericVenueName(name: string) { return distinctiveNameTokens(name).length === 0; }

export function candidateRejection(value: string): RejectionCategory | "INVALID_URL" | null {
  let parsed: URL;
  try { parsed = new URL(value); } catch { return "INVALID_URL"; }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return "INVALID_URL";
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":") || !host.includes(".")) return "INVALID_URL";
  if (/(?:^|\.)google\.[a-z.]+$/.test(host) || host.endsWith(".googleusercontent.com") || host === "maps.app.goo.gl") return host.startsWith("webcache.") ? "CACHED_OR_MIRRORED" : "MAPS_OR_SEARCH_ENGINE";
  if (isSocialUrl(parsed.toString())) return "SOCIAL_PROFILE";
  for (const [category, domains] of Object.entries(REJECTED_HOSTS) as Array<[RejectionCategory, string[]]>) {
    if (domains.some((domain) => hostMatches(host, domain))) return category;
  }
  const reg = registrableDomain(host);
  if (/(?:^|-)(?:hotelsearch|hotels-za)\.|^[a-z0-9-]+-hotels-[a-z]{2,}\.com$/i.test(reg) || (host !== reg && (/(?:hotelsearch|hotels-za|res-discover)/i.test(reg) || AFFILIATE_HOTEL_NETWORK.test(reg)))) {
    return "DIRECTORY";
  }
  return null;
}

export function registrableDomain(host: string) {
  const labels = host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "").split(".");
  const listed = listedDomainLabels(labels);
  if (listed) return labels.slice(-listed).join(".");
  const tail = labels.slice(-2).join(".");
  return SECOND_LEVEL_SUFFIX.test(tail) ? labels.slice(-3).join(".") : tail;
}

type EmailVerdict = { accepted: true; email: string; relationship: typeof VENUE_EMAIL_RELATIONSHIPS[number] } | { accepted: false; reason: string };

function emailShapeVerdict(value: string): { email: string; mailbox: string; domain: string } | { reason: string } {
  const email = value.trim().toLowerCase().replace(/^mailto:/, "").split("?")[0]!;
  if (!EMAIL_SHAPE.test(email) || email.length > 254) return { reason: "INVALID_EMAIL" };
  const [mailbox, domain] = email.split("@") as [string, string];
  if (/\.(?:png|jpe?g|gif|webp|svg|css|js)$/.test(domain)) return { reason: "INVALID_EMAIL" };
  if (PLATFORM_OR_PLACEHOLDER_EMAIL_DOMAIN.test(domain)) return { reason: "PLATFORM_RELAY_OR_PLACEHOLDER" };
  if (candidateRejection(`https://${domain}/`)) return { reason: "THIRD_PARTY_PLATFORM_DOMAIN" };
  if (NON_CONTACT_MAILBOX.test(mailbox)) return { reason: "NON_CONTACT_MAILBOX" };
  if (mailbox!==mailbox.replace(/^(?:\\?u00(?:3c|3e))+/i,'')&&NON_CONTACT_MAILBOX.test(mailbox.replace(/^(?:\\?u00(?:3c|3e))+/i,''))) return {reason:'INVALID_EMAIL'};
  return { email, mailbox, domain };
}

/**
 * Deployed extractors could split a label from a glued address ("bookings@venue" also yielding "s@venue").
 * A fragment whose full labelled form was extracted from the same page is not an address the venue published.
 */
export function isLabelSplitFragment(value: string, samePageEmails: string[]) {
  const email = value.toLowerCase();
  return samePageEmails.some((other) => other !== email && other.endsWith(email) && /^(?:email|e-mail|enquiries|bookings?)$/.test(other.slice(0, other.length - email.length)));
}

/** A held venue email must itself be venue evidence; relay, platform, and third-party platform addresses never qualify. */
export function acceptHeldVenueEmail(value: string): EmailVerdict {
  const shape = emailShapeVerdict(value);
  if ("reason" in shape) return { accepted: false, reason: shape.reason };
  return { accepted: true, email: shape.email, relationship: "HELD_VENUE_EVIDENCE" };
}

/** The verified official page is contact provenance. Mailbox domains, venue-name
 * tokens and generic role labels are never additional acceptance requirements.
 * Explicit unrelated-purpose and positive other-property evidence still exclude. */
export function acceptVenueEmail(value: string, verifiedSiteUrl: string, venueName: string, context = ""): EmailVerdict {
  const shape = emailShapeVerdict(value);
  if ("reason" in shape) return { accepted: false, reason: shape.reason };
  const siteDomain = registrableDomain(new URL(verifiedSiteUrl).hostname);
  const emailDomain = registrableDomain(shape.domain);
  const nearby = context.slice(-768);
  const venueService=/\b(?:venue.?hire|private.?hire|weddings?|event.?book\w*|general enquir\w*|conference|functions?|reservations?|sales)\b/i.test(nearby);
  if(!venueService&&/\b(?:press|media)\s+(?:only|enquir\w*|contacts?)|\b(?:recruitment|careers?|vacancies)\b/i.test(nearby))return {accepted:false,reason:'NON_VENUE_CONTACT_PURPOSE'};
  if (/^(?:press|media|pr|recruitment|recruiting|careers?|jobs?|hr|vacancies)(?:[._+-]|$)/i.test(shape.mailbox)) return {accepted:false,reason:'NON_VENUE_CONTACT_PURPOSE'};
  if (DESIGNER_CONTEXT.test(nearby)) return { accepted: false, reason: "DESIGNER_OR_VENDOR" };
  if (PRIVACY_CONTEXT.test(nearby) || PRIVACY_POLICY_ENQUIRY.test(nearby)) return { accepted: false, reason: "PRIVACY_OR_DPO" };
  if (/\bfinance\s*(?:&|and)\s*personnel\b|\baccounts department\s*:/i.test(nearby)) return {accepted:false,reason:'NON_ENQUIRY_DEPARTMENT'};
  if (/\b(?:copyright infringement|infringes your copyright|intellectual property|designated agent|legal[- ]only|legal enquiries)\b/i.test(nearby)) return {accepted:false,reason:'LEGAL_ONLY_CONTACT'};
  if (/\b(?:travel (?:insurance|protection) plan|insurance benefits|insurance (?:provider|claims)|Allianz Partners)\b/i.test(nearby)) return {accepted:false,reason:'INSURANCE_PROVIDER_CONTACT'};
  if (/\bticketing\s+provider\b/i.test(nearby)) return { accepted: false, reason: "THIRD_PARTY_PLATFORM_DOMAIN" };
  if (/\bseparately operated (?:programme|program|business)\b/i.test(nearby)) return {accepted:false,reason:'NON_VENUE_PROGRAMME_CONTACT'};
  if (/\/(?:partners|suppliers|sponsors)(?:\/|$)/i.test(new URL(verifiedSiteUrl).pathname)&&!PURPOSE_PUBLISHED_CONTACT.test(nearby)) return {accepted:false,reason:'UNRELATED_PARTNER_CONTACT'};
  if (/\b(?:nearby|local|recommended)\s+(?:hotels?|accommodation)|\baccommodation directory\b/i.test(nearby)) return { accepted:false,reason:'UNRELATED_ACCOMMODATION_CONTACT' };
  // The separately operated programme previously confirmed on Oran Mor's site
  // is not its venue enquiry route. This is purpose evidence, not domain scoring.
  if (/\ba play,?\s*a pie (?:and|&) a pint\b/i.test(nearby) && !/\ba play,?\s*a pie (?:and|&) a pint\b/i.test(venueName) && !venueService) return {accepted:false,reason:'NON_VENUE_PROGRAMME_CONTACT'};
  // Subject-to-page and sibling-property scope belongs to the existing accepted
  // website association, not another name comparison inside email validation.
  return {accepted:true,email:shape.email,relationship:emailDomain===siteDomain?'VERIFIED_SITE_DOMAIN':'PUBLISHED_ON_VERIFIED_SITE'};
}
