import type { ResourceExtraction } from "../extractors/resources.ts";
import type { Candidate } from "../planner.ts";

// Planning signals only. A room count, group capacity or a general inbox
// cannot stand in for a layout chart or a dedicated hire contact.
export const VENUE_DETAIL = "VENUE_FACTS:ROOM_DETAIL";
export const HIRE_CONTACT = "PUBLIC_CONTACT:HIRE";
export const ARRIVAL_DETAIL = "VENUE_FACTS:ARRIVAL_DETAIL";
export const ACCESS_DETAIL = "VENUE_FACTS:ACCESS_DETAIL";

export function venueTarget(url: string, label: string) {
  const leaf = new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "";
  const text = (leaf + " " + label).replace(/[-_+.]/g, " ");
  if (/\b(?:cookies?|accessibility statement|news|press|privacy|jobs|policy|minutes|menus?|gift|bedrooms?|room rates?|hotel rooms?|tickets?|directions from)\b/i.test(text)) return;
  if (/\b(?:floor plans?|room layouts?|capacit(?:y|ies)|(?:room|meeting|conference|venue|event|technical) (?:specifications?|specs?|dimensions?|plans?|guides?)|seating plans?)\b/i.test(text)) return "spec";
  if (/\b(?:brochures?|hire packs?|conference packs?|venue packs?|event packs?|fact sheets?)\b/i.test(text)) return "brochure";
  if (/\b(?:(?:event|meeting|conference|room|hire|venue)s? (?:enquir\w*|inquir\w*|bookings?|contacts?|reservations?)|book (?:a |the |our )?(?:meeting|space|hall|conference room|function room)|request (?:a )?proposal)\b/i.test(text)) return "booking";
  if (/\b(?:(?:meetings?|events?|conference|function|banquet) (?:rooms?|spaces?|suites?|facilities)|(?:room|hall|space|venue|private) hire|hire (?:our|the|us)|meetings and events)\b/i.test(text)) return "hire";
  if (/\b(?:accessible|accessibility|access guide|disabled access)\b/i.test(text)) return "access";
  if (/\b(?:facilities|amenities|technical equipment)\b/i.test(text)) return "facilities";
  if (/\b(?:directions|parking|public transport|getting here|find us|how to (?:reach|find))\b/i.test(text)) return "arrival";
  if (/\b(?:contact|enquiries|get in touch)\b/i.test(text)) return "contact";
}

export function detailDimensions(url: string, label: string): string[] {
  switch (venueTarget(url, label)) {
    case "spec": case "brochure": case "hire": return [VENUE_DETAIL];
    case "booking": return [HIRE_CONTACT];
    case "access": return [ACCESS_DETAIL];
    case "arrival": return [ARRIVAL_DETAIL];
    default: return [];
  }
}

export class VenueNeeds {
  private readonly fields = new Set<string>();
  private readonly visited = new Set<string>();
  private readonly spaces = new Set<string>();
  private readonly layouts = new Set<string>();
  private readonly hirePages = new Set<string>();
  private readonly attempts = new Map<string,number>();
  private parkingReview = false;
  private parkingOnlyAccess = false;
  private contactConflict = false;
  private hasHireContact = false;
  hasEmail = false;
  hasAddress = false;

  observe(url: string, label: string, evidence: ResourceExtraction) {
    const route = venueTarget(url,label);
    const belongs = (source: string) => source === url || (source.startsWith(url + "#page=") && /^\d+$/.test(source.slice(url.length + 6)));
    if (route) this.visited.add(route);
    if (route === "hire") this.hirePages.add(url);
    this.contactConflict ||= evidence.warnings.some(w=>w.startsWith("MAILTO_LABEL_CONFLICT:"));
    this.hasAddress ||= evidence.identityFacts.some(f=>f.fieldName==="address" && typeof f.value==="string" && !!f.value.trim());
    for (const c of evidence.publicContacts) {
      if (c.reviewRequired || !belongs(c.sourceUrl) || c.type !== "EMAIL") continue;
      this.hasEmail = true;
      if (c.purpose==="BOOKINGS" || c.purpose==="SALES_HIRE") this.hasHireContact = true;
    }
    for (const f of evidence.venueFacts) {
      if (!belongs(f.sourceUrl)) continue;
      if (f.fieldName === "parking" && f.reviewRequired) this.parkingReview = true;
      if (f.reviewRequired || (f.confidence ?? 0) < .8) continue;
      this.fields.add(f.fieldName);
      if (f.fieldName === "accessibility" && typeof f.value === "string" && /\bparking\b/i.test(f.value)) this.parkingOnlyAccess = true;
      if (f.fieldName === "spaces" && typeof f.value === "string") this.spaces.add(f.value.toLowerCase());
      if (f.fieldName === "capacity" && f.value && typeof f.value === "object") {
        const {space,layout} = f.value as {space?:string;layout?:string};
        if (typeof space==="string" && space && typeof layout==="string" && layout && layout !== "unspecified") this.layouts.add(space.toLowerCase());
      }
    }
  }

  satisfied() {
    const done = [];
    if (!this.needsLayout) done.push(VENUE_DETAIL);
    if (this.hasHireContact && !this.contactConflict) done.push(HIRE_CONTACT);
    if (this.visited.has("arrival") && !this.parkingReview && this.fields.has("publicTransport") && this.fields.has("parking")) done.push(ARRIVAL_DETAIL);
    if (this.visited.has("access") && this.fields.has("accessibility")) done.push(ACCESS_DETAIL);
    return done;
  }

  private get needsLayout() {
    return !this.layouts.size || [...this.spaces].some(name=>!this.layouts.has(name));
  }

  // Only explicitly linked sources already admitted by the crawler. Prefer
  // direct specifications over inferred facilities. A failed attempt does
  // not mark a field complete or grant additional request allowance.
  priority(item: Candidate) {
    const route = venueTarget(item.url,item.label);
    if (!route && item.source==="LINK" && item.kind==="PAGE" && item.discoveredFrom && this.hirePages.has(item.discoveredFrom) &&
        item.dims.includes("VENUE_FACTS:SPACES") && this.needsLayout &&
        !/\b(?:bedrooms?|beds?|spa|hotel rooms?|rooms and suites|rates?|offers?|menu|shop|cafe)\b/i.test(item.label) &&
        /\b[\p{Lu}][\p{L}'-]+ (?:Room|Hall|Suite|Studio|Ballroom)\b/u.test(item.label)) return 87;
    if (!route || item.source !== "LINK" || item.kind === "CALENDAR") return 0;
    const tried = this.attempts.get(route) ?? 0;
    if (tried >= (route === "spec" || route === "hire" ? 3 : 2)) return 0;
    const missing = (...fields:string[]) => fields.some(field=>!this.fields.has(field));
    switch (route) {
      case "spec": return this.needsLayout ? 100 : 0;
      case "hire": return missing("hireSuitability") || this.needsLayout ? 95 : 0;
      case "brochure": return this.needsLayout || missing("hireSuitability") ? 90 : 0;
      case "booking": return !this.hasHireContact || this.contactConflict ? 85 : 0;
      case "contact": return !this.hasEmail || !this.hasAddress ? 80 : 0;
      case "facilities": return !this.visited.has(route) && missing("parking","publicTransport","accessibility","wifi","catering") ? 75 : 0;
      case "arrival": return !this.visited.has(route) && (missing("parking","publicTransport") || this.parkingReview) ? 70 : 0;
      case "access": return !this.visited.has(route) && (missing("accessibility") || this.parkingOnlyAccess) ? 65 : 0;
    }
  }

  attempted(item: Candidate) {
    const route = venueTarget(item.url,item.label);
    if (route) this.attempts.set(route,(this.attempts.get(route) ?? 0)+1);
  }
}
