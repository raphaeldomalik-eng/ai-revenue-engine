import test from 'node:test';
import assert from 'node:assert/strict';
import {assessWebsiteIdentity,siteOperatedBySubject} from '../src/nexus/official-website-discovery.ts';
import {ladderCandidates,landingPage,searchLocality} from '../src/nexus/search/discovery-ladder.ts';
import {propertyScopeFor} from '../src/nexus/source-discovery/property-scope.ts';
import {reconcileVerification} from '../src/nexus/source-discovery/verification-history.ts';
import {storedDirectoryVerifierAcquisition} from '../src/nexus/source-discovery/stored-directory-verifier.ts';
import type {ResearchRequest} from '../src/nexus/contracts.ts';

// Minimal observations from the frozen 14 December cohort. No network adapters.
const at='2026-12-14T11:00:00Z';
const receipt={source:'WEB' as const,query:'fixture',observedAt:at,provider:'serper-google-search'};
function assess(name:string,locality:string,address:string,url:string,title:string,observed?:string,searched=true) {
 const identityFacts=[{fieldName:'siteName',value:title,sourceUrl:url},
   ...(observed?[{fieldName:'address',value:observed,sourceUrl:url}]:[])];
 return assessWebsiteIdentity({venueName:name,heldAddress:address,country:'GB',finalUrl:url,
   context:{locality,targetWebsite:url,existingFacts:[{fieldName:'formattedAddress',value:address,evidenceRef:'held'}]},
   identityFacts,requireOperatedSite:searched});
}

test('Newport profile outranks a similar domain and retains the property, never a brand-wide grant',()=>{
 const name='HOLIDAY INN',address='THE COLDRA, NEWPORT, SOUTH WALES, NP18 2YG';
 const url='https://www.ihg.com/holidayinn/hotels/gb/en/newport/nptuk/hoteldetail';
 assert.equal(searchLocality('United Kingdom',address),'Newport');
 const {candidates}=ladderCandidates([{...receipt,results:[{url:'https://holidayinn.example/',title:'Holiday Inn'}]},
  {...receipt,source:'PLACES',results:[{url:url+'?cm_mmc=GoogleMaps',title:'Holiday Inn Newport by IHG',snippet:'The Coldra, Newport NP18 2YG, United Kingdom'}]}],
  {name,address,locality:null});
 assert.equal(candidates[0].websiteSeed,url);
 assert.equal(candidates[0].identityEstablished,false);
 assert.equal(propertyScopeFor(url,name),url+'/');
 assert.equal(landingPage('https://operator.example/venues/fox-hall/city/42?venueId=17&utm_source=x','Fox Hall'),'https://operator.example/venues/fox-hall/city/42?venueId=17');
 assert.equal(assess(name,'Newport',address,'https://www.ihg.com/holidayinn/','IHG Hotels & Resorts').verified,false);
});

test('Elgin selects the council deep link and vetoes a contradictory country before every shortcut',()=>{
 const name='Elgin Library',locality='Elgin',address='Cooper Park, Elgin IV30 1HS, UK';
 const url='https://www.moray.gov.uk/library-locations/elgin-library/';
 const {candidates}=ladderCandidates([{...receipt,results:[
  {url:'https://www.elginlibrary.org/',title:'Elgin Community Library',snippet:'108 Thoma Drive, Elgin, OK, 73538, US'},
  {url:'https://elginlibrary.example/',title:'Elgin Library'},{url,title:name}]}],{name,locality,address});
 assert.deepEqual(candidates.map(c=>c.websiteSeed),[url,'https://elginlibrary.example/']);
 assert.equal(assess(name,locality,address,'https://www.elginlibrary.org/','Elgin Community Library','108 Thoma Drive, Elgin, OK, 73538, US').reason,'ADDRESS_COUNTRY_CONFLICT');
 assert.equal(assess(name,locality,address,'https://elginlibrary.example/',name).verified,false);
 assert.equal(assess(name,locality,address,url,name,'IV30 1HS, United States').reason,'ADDRESS_COUNTRY_CONFLICT');
 // Synthetic positive and negative controls for a council branch.
 // Accepted cost of refusing listings: a council's own page found by search waits for review.
 assert.equal(assess(name,locality,address,url,name,address).reason,'GROUP_PAGE_OPERATOR_NOT_PROVEN');
 assert.equal(assess(name,locality,address,url,name,address,false).scopeUrl,url);
 assert.equal(assess(name,locality,address,url,name,'Cooper Park, Elgin IV30 2AB').verified,false);
});

test('RWA uses the homepage brand, full name and postcode together, not a loose acronym or a third party',()=>{
 const name='The Royal West Of England Academy',url='https://www.rwa.org.uk/';
 const title="Royal West of England Academy | What's On | RWA Bristol";
 const first=ladderCandidates([{...receipt,results:[{url,title:'RWA Bristol',snippet:'Browse art exhibitions at Royal West of England Academy of art gallery and museum.'},
  {url:'https://arts.example/explore/royal-west-of-england-academy',title:'Royal West of England Academy',snippet:'Bristol art'}]}],{name,locality:'Bristol',address:'BS8 1PX'});
 assert.equal(first.candidates[0].websiteSeed,url);
 assert.equal(first.candidates[0].identityEstablished,false);
 const decision=assess(name,'Bristol','BS8 1PX',url,title,'Queen’s Road, Bristol BS8 1PX');
 assert.equal(decision.verified,true);
 assert.ok(decision.signals.includes('matching property postcode'));
 assert.equal(siteOperatedBySubject(name,url,[]).operated,false);
 assert.equal(siteOperatedBySubject(name,url,[{fieldName:'siteName',value:title,sourceUrl:url+'reviews'}]).operated,false);
 assert.equal(assess(name,'Bristol','BS8 1PX',url,title,'Bristol BS1 1AA').verified,false);
});

test('Glen Clova stays conflicted and Royal Exchange still lacks location proof',()=>{
 assert.equal(assess('Glen Clova Hotel','Dundee','DD8 4QR','https://clova.com/','Glen Clova Hotel & Lodges','Glen Clova, Nr Kirriemuir, Angus, Scotland DD8 4QS').reason,'ADDRESS_POSTCODE_CONFLICT');
 assert.equal(assess('The Royal Exchange','London','Bank, City of London, London, EC3V 3LN','https://www.theroyalexchange.co.uk/','The Royal Exchange').reason,'NAME_ALIGNED_WITHOUT_LOCATION_OR_IDENTITY_PROOF');
});

test('both published controls retain positive first-party evidence',()=>{
 assert.equal(assess('Lost And Found Taproom','Brighton','BN1 6JG','https://lostandfoundbrighton.com/','Craft Beer Taproom Brighton | Lost And Found','298 Ditchling Road, Brighton BN1 6JG').verified,true);
 assert.equal(assess('OXFORD BELFRY HOTEL AND','Thame','LONDON ROAD, MILTON COMMON, THAME, OX9 2JW','https://www.theoxfordbelfry.co.uk/','Oxford Belfry Hotel & Spa','Oxford Belfry, London Road, Thame OX9 2JW').verified,true);
});

test('retrieval failures retain prior verification while competing identities and conflicts require reconciliation',()=>{
 const prior={requestId:'id',state:'VERIFIED',url:'https://www.covecafehayle.com/',reason:'VERIFIED_DIRECT',evidenceRef:'source:1',observedAt:at,seed:'www.covecafehayle.com'};
 const failed={state:'UNVERIFIED',reason:'DNS',url:null};
 const history=reconcileVerification([prior],failed,'https://covecafe.co.uk/');
 assert.equal(history.disposition,'PRIOR_VERIFICATION_RETAINED');
 assert.equal(history.current.url,null);
 assert.equal(history.previous[0].evidenceRef,'source:1');
 assert.equal(reconcileVerification([prior],{...failed,reason:'ADDRESS_POSTCODE_CONFLICT'},prior.url).disposition,'RECONCILIATION_REQUIRED');
 assert.equal(reconcileVerification([prior],{...prior,url:'https://other.example/'},prior.url).disposition,'RECONCILIATION_REQUIRED');
});

test('an unresolved conflict cannot be cleared by replaying only one cached decision',()=>{
 const held={directoryVerification:{state:'UNVERIFIED',reason:'VERIFICATION_HISTORY_CONFLICT'},evidence:[]};
 assert.equal(storedDirectoryVerifierAcquisition(held,{researchContext:{territory:'GB'}} as ResearchRequest),held);
});

test('a stale wrong-country approval cannot be reused for acquisition',()=>{
 const directoryVerification={state:'VERIFIED',url:'https://elginlibrary.org/'};
 const cached={directoryVerification,facts:[{fieldName:'officialWebsite'}],evidence:[{payload:{directoryVerification,firstPassAcquisition:{},identityFacts:[{fieldName:'address',value:'Elgin, OK 73538, USA'}]}}]};
 const view=storedDirectoryVerifierAcquisition(cached,{researchContext:{territory:'GB'}} as ResearchRequest) as typeof cached;
 assert.equal(view.directoryVerification.state,'UNVERIFIED');
 assert.equal(view.evidence[0].payload.firstPassAcquisition,undefined);
 assert.deepEqual(view.facts,[]);
 assert.equal(cached.directoryVerification.state,'VERIFIED');
});
