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

/** Inventory names often carry descriptors ("ANRÁN : Luxury Boutique Wedding Venue"). The trading name is tried
 * only when the held name fails; location, operator and conflict checks are unchanged. */
export function assessVenue(venueName:string,page:VenuePage,heldExtraction?:Extraction){
 let assessment=assessVenuePage(venueName,page,heldExtraction);
 const tradingName=cleanVenueName(venueName);
 if(!assessment.verified&&!assessment.reason.includes('CONFLICT')&&tradingName!==venueName)assessment=assessVenuePage(tradingName,page);
 return assessment;
}
