// Invented venue. The outcome route and the cache-only verify path must never reserve, visit, complete or write.
import test from 'node:test';
import assert from 'node:assert/strict';
import {handleDirectoryVerificationRequest} from '../src/nexus/source-discovery/continuous-directory-verification.ts';
import {handleDirectoryOutcome,handleDirectoryOutcomeRequest,type DirectoryOutcomeOptions} from '../src/nexus/source-discovery/directory-outcome.ts';
import {policyHash} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
import {InMemoryNexusResultStore,sourceDiscoveryExecutionKey} from '../src/nexus/executor.ts';
import {nexusSignatureFor} from '../src/nexus/transport.ts';
import {CONTRACTS} from '../src/nexus/contracts.ts';

const now=Date.parse('2026-10-21T06:15:00Z'),secret='fixture-only';
const id='11111111-1111-4111-8111-111111111111';
const policy={policyId:'verification-test',version:2,enabled:true,actions:['ENRICH_VERIFIED_VENUE','VERIFY_WEBSITE'],validFrom:'2026-10-21T00:00:00Z',validUntil:'2027-01-01T00:00:00Z',countries:['GB','ZA'],maxVenuesPerDay:100,maxRequestsPerDay:1400,maxRequestsPerVenue:14,maxBatchVenues:26,paidProviderBudgetUsd:0,minHostDelayMs:1000,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
const payload={contractVersion:'nexus.research-request.v1',requestId:id,idempotencyKey:id,correlationId:id,originatingProduct:'event_suite_resources',subject:{canonicalEntityId:null,entityType:'UNKNOWN',candidateReference:{sourceSystem:'openstreetmap',sourceRecordId:'node/1'}},researchPurpose:'SOURCE_ENTITY_CLASSIFICATION',requestedFactTypes:['officialWebsite','schemaOrgTypes','address','classificationSignals'],providerAllowances:['PUBLIC_WEB'],costCeiling:{currency:'USD',amount:0},freshnessRequirements:{maxAgeHours:720},existingEvidenceRefs:['osm:node/1'],requestedBy:{actorType:'SYSTEM',actorId:'directory'},createdAt:new Date(now).toISOString(),researchContext:{targetName:'Alpha Hall',targetWebsite:'https://alpha.example/',territory:'GB',locality:'Bristol',existingFacts:[{fieldName:'formattedAddress',value:'10 High Street, Bristol, BS1 1AA',evidenceRef:'osm:node/1'}]}};
const context={policyId:policy.policyId,policySha256:policyHash(policy),action:'VERIFY_WEBSITE',canonicalImportAllowed:false,queueId:'a'.repeat(64),identityKey:'openstreetmap:node/1',country:'GB',evidenceRef:'osm:node/1',gaps:['OFFICIAL_WEBSITE','SOURCE_CLASSIFICATION'],attempts:0,requestBudget:6};
function request(input:Record<string,unknown>=payload,change:Record<string,unknown>={},signed=true){const body=JSON.stringify({payload:input,directoryContext:{...context,...change}}),timestamp=String(now/1000);return new Request('https://aire.example/api/integrations/nexus/directory-verify',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':signed?nexusSignatureFor(timestamp,body,secret):'invalid'},body});}
function requestAt(at:number,change:Record<string,unknown>={}){const body=JSON.stringify({payload,directoryContext:{...context,attempts:1,...change}}),timestamp=String(at/1000);return new Request('https://aire.example/api/integrations/nexus/directory-verify',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body});}
function harness(city='Bristol'){
 let requests=0,reservations=0;const states:string[]=[];const store=new InMemoryNexusResultStore();
 const fetchImpl=async(input:RequestInfo|URL)=>{requests++;const url=new URL(String(input));if(url.pathname==='/robots.txt')return new Response('',{status:404});return new Response(`<html><head><title>Alpha Hall ${city}</title><script type="application/ld+json">{"@type":"EventVenue","name":"Alpha Hall","address":{"streetAddress":"10 High Street","addressLocality":"${city}","postalCode":"${city==='Bristol'?'BS1 1AA':'YO1 1AA'}"}}</script></head><body><h1>Alpha Hall ${city}</h1><p>Venue hire and conference facilities.</p></body></html>`,{headers:{'content-type':'text/html'}})};
 const options={policy,approvedPolicyHash:policyHash(policy),secret,store,now:()=>now,fetchImpl,resolveHost:async()=>[{address:'1.1.1.1',family:4}],ledger:{reserve:async()=>{reservations++;return true},complete:async(r:{state:string})=>{if(!states.includes(r.state))states.push(r.state)},isQuarantined:async()=>states.includes('QUARANTINED')}};
 return {options,counts:()=>({requests,reservations,states})};
}

const forbidden=(what:string)=>async():Promise<never>=>{throw Error('MUST_NOT_'+what)};
const receipt=(state:string,reservedAt=now,leaseUntil=now+3_600_000)=>({policyId:policy.policyId,state,requestCount:null,reservedAt:new Date(reservedAt).toISOString(),leaseUntil:new Date(leaseUntil).toISOString(),nextAttemptAt:null,completedAt:null});
const receipts:DirectoryOutcomeOptions['receipts']=async()=>[receipt('RESERVED')];
const outcome=(store:DirectoryOutcomeOptions['store'],req:Request,read=receipts)=>handleDirectoryOutcomeRequest(req,{secret,store,receipts:read,now:()=>now});

test('outcome of a verification: nothing stored, then the stored result, with no action of any kind',async()=>{
 const h=harness();
 const before=await(await outcome(h.options.store,request())).json();
 assert.equal(before.outcome,'RUNNING');assert.equal(before.urlHistory,'UNKNOWN');assert.equal(before.receipts[0].state,'RESERVED');
 const answer=async(rows:ReturnType<typeof receipt>[])=>(await(await outcome(h.options.store,request(),async()=>rows)).json()).outcome;
 assert.equal(await answer([]),'UNKNOWN','no receipt: the request may still be on its way');
 assert.equal(await answer([receipt('RESERVED',now,now-1)]),'UNKNOWN','a receipt that was never closed');
 assert.equal(await answer([receipt('RETRYABLE',now-86_400_000)]),'UNKNOWN','only a receipt from before this request');
 assert.equal(await answer([receipt('RETRYABLE')]),'NOT_STORED','this attempt ended and left no result');
 assert.deepEqual(h.counts(),{requests:0,reservations:0,states:[]});
 const first=await(await handleDirectoryVerificationRequest(request(),h.options)).json();
 const spent=h.counts().requests;
 const reader={get:h.options.store.get.bind(h.options.store),set:forbidden('WRITE')};
 const after=await(await outcome(reader,request())).json();
 assert.equal(after.outcome,'STORED',JSON.stringify(after));assert.equal(after.kind,'VERIFY');assert.equal(after.urlHistory,'COMPLETE');
 assert.equal(after.result.requestId,first.result.requestId);assert.equal(after.verification.state,first.verification.state);
 assert.equal(h.counts().requests,spent);
 assert.equal((await outcome(reader,request(payload,{requestBudget:5}))).status,409,'another request may not read this result');
 assert.equal((await outcome(reader,request(payload,{},false))).status,401);
 assert.equal((await outcome(reader,request(),forbidden('GUESS'))).status,503,'unreadable receipts are reported, never guessed');
});

test('the cache-only verify path never reserves, fetches, completes or writes',async()=>{
 const h=harness();
 const cacheOnly=()=>{const r=request();r.headers.set('x-nexus-cache-only','true');return r};
 const locked={...h.options,fetchImpl:forbidden('FETCH'),resolveHost:forbidden('RESOLVE'),ledger:{reserve:forbidden('RESERVE'),complete:forbidden('COMPLETE'),isQuarantined:forbidden('LEDGER')}};
 const missing=await handleDirectoryVerificationRequest(cacheOnly(),locked);
 assert.equal(missing.status,409);assert.equal((await missing.json()).code,'DIRECTORY_CACHED_RESULT_REQUIRED');
 await handleDirectoryVerificationRequest(request(),h.options);
 const stored={get:h.options.store.get.bind(h.options.store),set:forbidden('WRITE')};
 const replay=await handleDirectoryVerificationRequest(cacheOnly(),{...locked,store:stored});
 assert.equal(replay.status,200);assert.equal((await replay.json()).receipt.executed,0);
});

test('outcome of an enrich request is read by its own key, and says when URL history was not fully written',async()=>{
 const input={contractVersion:CONTRACTS.SOURCE_DISCOVERY_REQUEST,discoveryRequestId:id,idempotencyKey:id,correlationId:id,originatingProduct:'event_suite_resources',subjectReference:{canonicalEntityId:null,candidateReference:{sourceSystem:'openstreetmap',sourceRecordId:'node/1'},entityType:'VENUE'},verifiedSourceUrl:'https://alpha.example/',requestedExtractors:['PUBLIC_CONTACT'],acquisitionGoal:'VENUE_EMAIL',freshnessRequirements:{maxAgeHours:168},crawlBudget:{maxPages:2,maxRequests:4,maxBytesPerResponse:500000,maxRedirects:2,maxRetries:0,timeoutMs:5000,minRequestDelayMs:1000,maxSitemapFetches:0},existingEvidenceRefs:['osm:node/1'],requestedBy:{actorType:'SYSTEM',actorId:'directory'},createdAt:new Date(now).toISOString()};
 const envelope=()=>{const body=JSON.stringify({payload:input,directoryContext:{queueId:context.queueId,identityKey:context.identityKey}}),timestamp=String(now/1000);return new Request('https://aire.example/outcome',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body})};
 const store=new InMemoryNexusResultStore();
 const missing=await(await outcome(store,envelope())).json();
 assert.equal(missing.outcome,'RUNNING',JSON.stringify(missing));assert.equal(missing.kind,'ENRICH');
 const result=(warnings:string[])=>({contractVersion:CONTRACTS.SOURCE_DISCOVERY_RESULT_V1,discoveryRequestId:id,idempotencyKey:id,correlationId:id,subjectReference:input.subjectReference,source:{verifiedUrl:input.verifiedSourceUrl,finalUrl:input.verifiedSourceUrl,observedAt:new Date(now).toISOString(),sourceHash:'b'.repeat(64)},crawl:{status:'COMPLETED',warnings,requestCount:2,pageCount:1,bytesRead:100,redirects:0,blockedCount:0,retryable:false},identityFacts:[],publicContacts:[],venueFacts:[],imageCandidates:[],eventCandidates:[],evidenceRefs:[]});
 const key=sourceDiscoveryExecutionKey(id,undefined,'VENUE_EMAIL');
 await store.set(key,result([]));
 const read=await(await outcome(store,envelope())).json();
 assert.equal(read.outcome,'STORED',JSON.stringify(read));assert.equal(read.urlHistory,'COMPLETE');assert.equal(read.result.crawl.requestCount,2);
 await store.set(key,result(['Terminal URL history write failed; all crawl work blocked pending operational recovery.']));
 assert.equal((await(await outcome(store,envelope())).json()).urlHistory,'INCOMPLETE');
});

test('a real history write failure is reported INCOMPLETE, and a death before the result is stored is never COMPLETE',async()=>{
 const gone=async()=>new Response('',{status:404});
 // Every write of a "page is gone" observation fails; the result is still stored.
 const failing=harness();failing.options.fetchImpl=gone;
 const set=failing.options.store.set.bind(failing.options.store);
 failing.options.store.set=async(key,value)=>{if(key.startsWith('terminal-url:'))throw Error('write failed');await set(key,value)};
 await handleDirectoryVerificationRequest(request(),failing.options);
 const failed=await(await outcome(failing.options.store,request())).json();
 assert.equal(failed.outcome,'STORED',JSON.stringify(failed));assert.equal(failed.urlHistory,'INCOMPLETE');

 // The process stops after the visit: nothing, history or result, is written and the receipt is never closed.
 const dead=harness();dead.options.fetchImpl=gone;
 dead.options.store.set=async()=>new Promise<void>(()=>{});
 void handleDirectoryVerificationRequest(request(),dead.options);
 await new Promise(resolve=>setTimeout(resolve,500));
 for(const [rows,expected] of [[[receipt('RESERVED')],'RUNNING'],[[receipt('RESERVED',now,now-1)],'UNKNOWN']] as const){
  const read=await(await outcome(dead.options.store,request(),async()=>[...rows])).json();
  assert.equal(read.outcome,expected);assert.equal(read.urlHistory,'UNKNOWN');
 }
});

test('a database that does not answer ends the outcome request with a refusal to retry',async()=>{
 const hangs:typeof fetch=(_input,init)=>new Promise((_resolve,reject)=>{init?.signal?.addEventListener('abort',()=>reject(init.signal!.reason))});
 const env={NEXT_PUBLIC_SUPABASE_URL:'https://database.example',SUPABASE_SECRET_KEY:'fixture-only',NEXUS_HMAC_SECRET:secret};
 const body=JSON.stringify({payload,directoryContext:context}),timestamp=String(Math.floor(Date.now()/1000));
 const req=new Request('https://aire.example/api/integrations/nexus/directory-outcome',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body});
 const started=Date.now();
 // The read limit's timer does not hold the event loop open; a listening server does. Stand in for it here.
 const held=setInterval(()=>{},1_000);
 const response=await handleDirectoryOutcome(req,env,{fetch:hangs,readLimitMs:200}).finally(()=>clearInterval(held));
 assert.equal(response.status,503);
 assert.equal((await response.json()).code,'DIRECTORY_OUTCOME_UNAVAILABLE');
 assert.ok(Date.now()-started<8_000);
});

test('after a dead attempt is released and its receipt overwritten, its key still reads NOT_STORED',async()=>{
 const h=harness();
 const answer=async(rows:any[])=>{const value=await(await outcome(h.options.store,request(),async()=>rows)).json();return [value.outcome,value.reason];};
 // What the reservation function leaves behind: same row and times of reservation, state RETRYABLE, request count unknown, never completed.
 const released={...receipt('RETRYABLE',now,now-1),nextAttemptAt:new Date(now+86_400_000).toISOString()};
 assert.deepEqual(await answer([released]),['NOT_STORED','ATTEMPT_ENDED_WITHOUT_RESULT']);
 // Until a later reservation releases it, the same dead attempt is not NOT_STORED yet.
 assert.deepEqual(await answer([receipt('RESERVED',now,now-1)]),['UNKNOWN','RECEIPT_NEVER_CLOSED']);
 // A newer attempt for the same venue is running: the venue's receipts, not this send, are what is seen.
 assert.deepEqual(await answer([receipt('RESERVED'),released]),['RUNNING','RECEIPT_OPEN']);
});

test('the answer says which receipt is this send and which is another attempt',async()=>{
 const h=harness();let taken:any;// The reservation is all this needs: refused after its key is taken, so no site is visited.
 h.options.ledger.reserve=async(r?:any)=>{taken=r;return false;};
 await handleDirectoryVerificationRequest(request(),h.options);
 const row=(state:string)=>({...receipt(state),reservationKey:taken.reservationKey as string,day:taken.day as string});
 const other={...receipt('RESERVED'),reservationKey:'f'.repeat(64),day:taken.day as string};
 const answer=async(rows:unknown[],version:number|null=policy.version,change:Record<string,unknown>={})=>await(await handleDirectoryOutcomeRequest(request(payload,change),{secret,now:()=>now,store:{get:async()=>null},receipts:async()=>rows as never,policyVersion:async()=>version})).json();
 const newer=await answer([other,row('RETRYABLE')]);
 assert.equal(newer.outcome,'RUNNING');assert.equal(newer.thisSend,'ENDED','the open receipt is another attempt');
 assert.deepEqual(newer.receipts.map((r:any)=>r.thisSend),[false,true]);
 assert.deepEqual(newer.send,{requestId:payload.requestId,idempotencyKey:payload.idempotencyKey,attempt:1});
 assert.equal(JSON.stringify(newer).includes(taken.reservationKey),false,'keys stay here');
 assert.equal((await answer([row('RESERVED')])).thisSend,'OPEN');
 assert.equal((await answer([other])).thisSend,'NOT_SEEN');
 assert.equal((await answer([])).thisSend,'NOT_SEEN');
 assert.equal((await answer([row('RETRYABLE')],policy.version,{attempts:1})).thisSend,'NOT_SEEN','a later send of the same request is not this one');
 const unsure=await answer([row('RETRYABLE')],null);
 assert.equal(unsure.thisSend,'UNKNOWN');assert.equal(unsure.receipts[0].thisSend,null,'without the policy version nothing is claimed');
});
