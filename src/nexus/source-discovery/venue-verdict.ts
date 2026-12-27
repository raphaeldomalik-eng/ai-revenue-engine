// The website-identity decision for one venue visit, shared by the live visit and by replay from kept pages.
import type {ResearchContext} from '../contracts.ts';
import {assessWebsiteIdentity} from '../official-website-discovery.ts';
import {cleanVenueName} from '../search/discovery-ladder.ts';
import {extractFromFetchedDocuments,type CrawlOutput} from './crawler.ts';

export type VenuePage={
 country:Parameters<typeof assessWebsiteIdentity>[0]['country'];heldAddress:string|null;context:ResearchContext;evidenceRef:string|null;
 documents:CrawlOutput['documents'];finalUrl:string;
};
type Extraction=ReturnType<typeof extractFromFetchedDocuments>;

export function assessVenuePage(venueName:string,page:VenuePage,
 extraction:Extraction=extractFromFetchedDocuments(page.documents,['IDENTITY','SOURCE_CLASSIFICATION','PUBLIC_CONTACT'],venueName)){
 return assessWebsiteIdentity({venueName,country:page.country,heldAddress:page.heldAddress,context:page.context,finalUrl:page.finalUrl,
  identityFacts:extraction.identityFacts,contactObservations:extraction.publicContacts,
  requireOperatedSite:/^directory-search:/.test(String(page.evidenceRef??'')),documents:page.documents});
}

const GB_POSTCODE=/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi;
const postcodes=(value:unknown)=>typeof value==='string'?(value.match(GB_POSTCODE)??[]).map(code=>code.replace(/\s+/g,'').toUpperCase()):[];
const host=(url:string)=>new URL(url).hostname.toLowerCase().replace(/^www\./,'');

/** The held full postcode, stated as an address on a page of this same site. */
function statesHeldPostcode(page:VenuePage,extraction:Extraction){
 const held=new Set(postcodes(page.heldAddress));
 return page.country==='GB'&&extraction.identityFacts.some(fact=>fact.fieldName==='address'&&Boolean(fact.sourceUrl)
  &&host(fact.sourceUrl!)===host(page.finalUrl)&&postcodes(fact.value).some(code=>held.has(code)));
}

/** "The Lantern Hall" held, "Lantern Hall" on its own site. Only when two other words of the name remain. */
function withoutLeadingThe(name:string){
 const rest=name.replace(/^\s*the\s+/i,'');
 return rest!==name&&rest.split(/[^\p{L}\p{N}]+/u).filter(word=>word.length>2).length>=2?rest:null;
}

/** Inventory names often carry descriptors ("ANRÁN : Luxury Boutique Wedding Venue"). The trading name is tried
 * only when the held name fails; location, operator and conflict checks are unchanged. */
export function assessVenue(venueName:string,page:VenuePage,
 heldExtraction:Extraction=extractFromFetchedDocuments(page.documents,['IDENTITY','SOURCE_CLASSIFICATION','PUBLIC_CONTACT'],venueName)){
 let assessment=assessVenuePage(venueName,page,heldExtraction);
 const tradingName=cleanVenueName(venueName);
 const open=()=>!assessment.verified&&!assessment.reason.includes('CONFLICT');
 if(open()&&tradingName!==venueName)assessment=assessVenuePage(tradingName,page);
 const shorter=withoutLeadingThe(tradingName);
 if(open()&&shorter&&statesHeldPostcode(page,heldExtraction)){
  const second=assessVenuePage(shorter,page);
  if(second.verified)assessment=second;
 }
 return assessment;
}
