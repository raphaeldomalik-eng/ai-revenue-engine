import test from 'node:test';import assert from 'node:assert/strict';
import {cleanVenueName,townFromAddress,searchLocality,ukPostcode,discoveryLadder,landingPage,ladderCandidates,domainsInDirectoryResult} from '../src/nexus/search/discovery-ladder.ts';
import {withKnowledgeGraphWebsite,mapSerperPlaces} from '../src/nexus/search/governed-directory-search.ts';
import {DirectorySearchAllocationDeniedError} from '../src/nexus/search/brave-public-web-search.ts';
import {handleDirectorySearchRequest} from '../src/nexus/search/continuous-directory-search.ts';
import {policyHash} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
import {nexusSignatureFor} from '../src/nexus/transport.ts';
import {boundCrawlWarnings} from '../src/nexus/executor.ts';

test('inventory names are cleaned to trading names without dropping identity words',()=>{
 assert.equal(cleanVenueName('ANRÁN : Luxury Boutique Wedding Venue'),'Anran');
 assert.equal(cleanVenueName('The Wardrobe Cafe Bar & Jazz Club'),'The Wardrobe');
 assert.equal(cleanVenueName('LANGLEY`S RESTAURANT'),"Langley's");
 assert.equal(cleanVenueName('CARY ARMS AND SPA'),'Cary Arms');
 assert.equal(cleanVenueName('Tower Of Song Music Venue'),'Tower Of Song');
 assert.equal(cleanVenueName('LIVERPOOL CRICKET CLUB'),'Liverpool Cricket Club');
 assert.equal(cleanVenueName('BUDE BEACH HUT WEDDINGS'),'Bude Beach Hut Weddings');
 assert.equal(cleanVenueName('Pizza Pilgrims Canary Wharf'),'Pizza Pilgrims Canary Wharf');
 assert.equal(cleanVenueName('CIVIC HALL'),'Civic Hall');
});

test('post town and postcode come from the held address when the locality is only a country',()=>{
 assert.equal(townFromAddress('41-45 ST GILES STREET, NORWICH, NORFOLK, NR2 1JR'),'Norwich');
 assert.equal(townFromAddress('BEACH HUT EXTRA LARGE 1 AND 2, SUMMERLEAZE BEACH, BUDE, CORNWALL, EX23 8HN'),'Bude');
 assert.equal(townFromAddress('CLOCK BARN FARM, HAMBLEDON ROAD, GODALMING, SURREY, GU8 4AY'),'Godalming');
 assert.equal(townFromAddress('CALVERLEY STREET, LEEDS, LS1 1UR, CITY WALK, HOLBECK, LEEDS, LS11 9AT'),'Leeds');
 assert.equal(townFromAddress('HALL ROAD, ELSENHAM, BISHOPS STORTFORD, CM22 6FL'),'Bishops Stortford');
 assert.equal(townFromAddress('RG21 8YT'),null);
 assert.equal(ukPostcode('CARR BANK, MANSFIELD, NOTTINGHAMSHIRE, NG18 2AL'),'NG18 2AL');
 assert.equal(searchLocality('United Kingdom','158 EWELL ROAD, SURBITON, SURREY, KT6 6HE'),'Surbiton');
 assert.equal(searchLocality('Reading','RG21 8YT'),'Reading');
});

test('the ladder is bounded, uses town and postcode, and keeps an alternative provider',()=>{
 const steps=discoveryLadder({name:'ANRÁN : Luxury Boutique Wedding Venue',locality:'Torquay',address:'TQ13 7LY'});
 assert.deepEqual(steps.map(s=>s.source),['WEB','PLACES','WEB','WEB','WEB_ALTERNATIVE','WEB_ALTERNATIVE']);
 assert.equal(steps[0]!.query,'Anran Torquay');assert.equal(steps[1]!.query,'Anran TQ13 7LY');
 assert.ok(steps.filter(s=>s.source!=='WEB_ALTERNATIVE').length<=4&&steps.filter(s=>s.source==='WEB_ALTERNATIVE').length<=2);
 assert.ok(!steps.some(s=>/united kingdom/i.test(s.query)));
});

test('deep links resolve to the homepage, or to the venue page of a multi-location operator',()=>{
 assert.equal(landingPage('https://www.liverpoolcricketclub.co.uk/membership/membership-form/','LIVERPOOL CRICKET CLUB'),'https://www.liverpoolcricketclub.co.uk/');
 assert.equal(landingPage('https://shaw-theatre.com/whats-on/some-show','The Shaw Theatre'),'https://shaw-theatre.com/');
 assert.equal(landingPage('https://www.greeneking.co.uk/pubs/greater-london/ye-olde-cock-tavern/feedback-survey','Ye Olde Cock Tavern'),'https://www.greeneking.co.uk/pubs/greater-london/ye-olde-cock-tavern/');
 assert.equal(landingPage('https://www.pizzapilgrims.co.uk/pizzerias/canary-wharf?x=1','Pizza Pilgrims Canary Wharf'),'https://www.pizzapilgrims.co.uk/pizzerias/canary-wharf/');
});

test('business-profile websites count only at the held postcode; directory snippets can name the venue domain',()=>{
 const identity={name:'Carr Bank Wedding Venue',locality:'United Kingdom',address:'CARR BANK, MANSFIELD, NOTTINGHAMSHIRE, NG18 2AL'};
 const places=[{url:'https://other-carr.example/',title:'Carr Bank Wedding Venue',snippet:'1 High St, Leeds LS1 1AA'},{url:'https://carrbank.example/',title:'Carr Bank Wedding Venue',snippet:'Carr Bank, Mansfield NG18 2AL'}];
 const out=ladderCandidates([{source:'PLACES',query:'q',provider:'serper-google-search',observedAt:'2026-12-13T00:00:00Z',results:places}],identity);
 assert.deepEqual(out.candidates.map(c=>c.websiteSeed),['https://carrbank.example/']);
 const derived=domainsInDirectoryResult({url:'https://www.hitched.co.uk/x.htm',title:'Bude Beach Hut Weddings',snippet:'Visit budebeachhutweddings.co.uk for prices'},'BUDE BEACH HUT WEDDINGS');
 assert.deepEqual(derived.map(r=>r.url),['https://budebeachhutweddings.co.uk/']);
 const viaDirectory=ladderCandidates([{source:'WEB',query:'q',provider:'serper-google-search',observedAt:'2026-12-13T00:00:00Z',results:[{url:'https://www.hitched.co.uk/x.htm',title:'Bude Beach Hut Weddings',snippet:'Visit budebeachhutweddings.co.uk for prices'}]}],{name:'BUDE BEACH HUT WEDDINGS',locality:null,address:'SUMMERLEAZE BEACH, BUDE, CORNWALL, EX23 8HN'});
 assert.equal(viaDirectory.candidates[0]!.websiteSeed,'https://budebeachhutweddings.co.uk/');assert.equal(viaDirectory.derivedResults[0]!.url,viaDirectory.candidates[0]!.sourceUrl);
});

test('knowledge-graph and Places payloads map to search results only',()=>{
 assert.equal(withKnowledgeGraphWebsite([{url:'https://x.example/',title:'X'}],{knowledgeGraph:{title:'Cary Arms',website:'https://caryarms.co.uk/',type:'Hotel'}},10)[0]!.url,'https://caryarms.co.uk/');
 assert.equal(withKnowledgeGraphWebsite([],{knowledgeGraph:{title:'X',website:'javascript:alert(1)'}},10).length,0);
 assert.deepEqual(mapSerperPlaces({places:[{title:'A',address:'B',website:'https://a.example/'},{title:'No site'}]},10),[{url:'https://a.example/',title:'A',snippet:'B'}]);
});

test('crawl warnings are trimmed, bounded and de-duplicated for the shared contract',()=>{
 const bounded=boundCrawlWarnings(['  x  ','x','','y'.repeat(400)]);
 assert.deepEqual(bounded.slice(0,1),['x']);assert.equal(bounded.length,2);assert.ok(bounded.every(w=>w.length<=256&&w===w.trim()&&w));
});

const now=Date.parse('2026-12-13T12:00:00Z'),id='11111111-1111-4111-8111-111111111111',secret='fixture';
const policy={policyId:'directory',version:3,enabled:true,actions:['DISCOVER_WEBSITE','VERIFY_WEBSITE','ENRICH_VERIFIED_VENUE'],validFrom:'2026-12-01T00:00:00Z',validUntil:'2027-01-01T00:00:00Z',countries:['GB'],maxVenuesPerDay:100,maxRequestsPerDay:1400,maxRequestsPerVenue:14,maxBatchVenues:10,paidProviderBudgetUsd:0,minHostDelayMs:1500,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
const scope={mode:'NAME',query:'"CARY ARMS AND SPA" "United Kingdom" "United Kingdom" official website',category:'events_venue'};
const input={contractVersion:'nexus.research-request.v1',requestId:id,idempotencyKey:id,correlationId:id,originatingProduct:'event_suite_resources',subject:{entityType:'UNKNOWN',canonicalEntityId:null,candidateReference:{sourceSystem:'test',sourceRecordId:'1'}},researchPurpose:'SOURCE_ENTITY_CLASSIFICATION',requestedFactTypes:['sourceCandidates'],providerAllowances:['PUBLIC_WEB'],costCeiling:{currency:'USD',amount:0},freshnessRequirements:{maxAgeHours:720},existingEvidenceRefs:['stock:1'],requestedBy:{actorType:'SYSTEM',actorId:'directory'},createdAt:new Date(now).toISOString(),researchContext:{targetName:'CARY ARMS AND SPA',locality:'United Kingdom',territory:'GB',existingFacts:[{fieldName:'directorySearch',value:scope,evidenceRef:'stock:1'},{fieldName:'sourceLineage',value:[],evidenceRef:'stock:1'},{fieldName:'formattedAddress',value:'BABBACOMBE BEACH, TORQUAY, TQ1 3LX',evidenceRef:'stock:1'}]}};
const context={policyId:policy.policyId,policySha256:policyHash(policy),action:'DISCOVER_WEBSITE',queueId:'search:1',identityKey:'test:1',country:'GB',evidenceRef:'stock:1',sourceLineage:[],canonicalImportAllowed:false};
const request=()=>{const body=JSON.stringify({payload:input,directoryContext:context}),timestamp=String(now/1000);return new Request('https://aire.example/api/integrations/nexus/directory-search',{method:'POST',body,headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)}});};
const provider=(id:string,answers:Array<unknown[]|Error>,queries:string[])=>{const usage={requests:0,cacheReused:0,reservedCreditMicroUsd:0,observedAt:new Date(now).toISOString()};return {id,usage,costModel:{kind:'ZERO_INCREMENTAL' as const,currency:'USD',amountPerCall:0},search:async({query}:{query:string})=>{queries.push(id+':'+query);const a=answers.shift()??[];if(a instanceof Error)throw a;usage.requests++;return a as Array<{url:string;title:string}>;}};};

test('NAME discovery walks the ladder until a candidate appears and stays inside the Nexus evidence contract',async()=>{
 const queries:string[]=[],sleeps:number[]=[];
 const web=provider('serper-google-search',[[{url:'https://www.tripadvisor.co.uk/Hotel_Review-x',title:'Cary Arms - Tripadvisor'}],[{url:'https://www.caryarms.co.uk/rooms/suite',title:'Rooms | Cary Arms & Spa'}]],queries);
 const places=provider('serper-google-search',[new DirectorySearchAllocationDeniedError('PROVIDER_RATE_LIMIT'),[]],queries);
 const response=await handleDirectorySearchRequest(request(),{policy,approvedPolicyHash:policyHash(policy),secret,now:()=>now,sleep:async ms=>{sleeps.push(ms);},searchProvider:null,ladderProvidersFor:()=>({web,places,alternative:null})});
 const data=await response.json();assert.equal(response.status,200,JSON.stringify(data));
 assert.deepEqual(queries,['serper-google-search:Cary Arms Torquay','serper-google-search:Cary Arms TQ1 3LX','serper-google-search:Cary Arms TQ1 3LX','serper-google-search:"Cary Arms" TQ1 3LX']);
 const search=data.result.evidence[0].payload.directorySearch;
 assert.equal(search.query,scope.query);assert.equal(search.ladder.length,3);
 assert.equal(search.candidates[0].websiteSeed,'https://www.caryarms.co.uk/');assert.equal(search.candidates[0].sourceUrl,'https://www.caryarms.co.uk/rooms/suite');
 assert.ok(search.candidates.every((c:{sourceUrl:string})=>search.results.some((r:{url:string})=>r.url===c.sourceUrl)));
 assert.equal(data.result.providerUsage[0].callCount,3);assert.ok(sleeps.length>0);
});

test('NAME discovery reports an allocation denial when no step could search',async()=>{
 const queries:string[]=[];const deny=()=>provider('x',Array(8).fill(new DirectorySearchAllocationDeniedError('ALLOCATION_EXHAUSTED')),queries);
 const response=await handleDirectorySearchRequest(request(),{policy,approvedPolicyHash:policyHash(policy),secret,now:()=>now,sleep:async()=>{},searchProvider:null,ladderProvidersFor:()=>({web:deny(),places:deny(),alternative:deny()})});
 assert.equal(response.status,409);assert.deepEqual((await response.json()).receipt.denialReasons,['ALLOCATION_EXHAUSTED']);
});

test('retained later steps are ranked before any new search, with no provider spend',async()=>{
 const queries:string[]=[];
 const web=provider('serper-google-search',[],queries);
 const response=await handleDirectorySearchRequest(request(),{
  policy,approvedPolicyHash:policyHash(policy),secret,now:()=>now,searchProvider:null,
  ladderProvidersFor:()=>({web,places:null,alternative:null,retained:async steps=>[
   {...steps[0],provider:web.id,observedAt:new Date(now).toISOString(),results:[{url:'https://caryarms.example/',title:'Cary Arms'}]},
   {...steps[1],provider:web.id,observedAt:new Date(now).toISOString(),results:[{url:'https://operator.example/locations/torquay/18',title:'Cary Arms',snippet:'Babbacombe Beach, Torquay TQ1 3LX'}]}
  ]})});
 const body=await response.json();
 assert.equal(response.status,200);
 assert.deepEqual(queries,[]);
 assert.equal(body.receipt.cacheReused,2);
 assert.equal(body.receipt.requests,0);
 assert.equal(body.result.evidence[0].payload.directorySearch.candidates[0].websiteSeed,'https://operator.example/locations/torquay/18');
});
