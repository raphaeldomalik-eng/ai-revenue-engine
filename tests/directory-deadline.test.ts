// A visit past its deadline stores no result and closes its receipt as ended. Invented venue; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {policyHash,runContinuousDirectoryTick} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
import {deadlineStore,withinDeadline,DATABASE_WRITE_LIMIT_MS,DATABASE_POOL_WAIT_MS,RESULT_WRITE_WAIT_MS} from '../src/nexus/source-discovery/directory-claim.ts';
import {DEFAULT_REQUEST_TIMEOUT_MS} from '../scripts/directory-render-server.ts';
import {NEXUS_MAX_AGE_SECONDS} from '../src/nexus/transport.ts';
import fs from 'node:fs';
import {InMemoryNexusResultStore,sourceDiscoveryExecutionKey} from '../src/nexus/executor.ts';
import {handleDirectoryVerificationRequest} from '../src/nexus/source-discovery/continuous-directory-verification.ts';
import {handleContinuousDirectoryRequest} from '../src/nexus/source-discovery/continuous-directory-http.ts';
import {nexusSignatureFor} from '../src/nexus/transport.ts';

const now='2026-10-21T12:00:00Z';
const policy={policyId:'deadline-test',version:1,enabled:true,validFrom:'2026-10-21T00:00:00Z',validUntil:'2026-11-21T00:00:00Z',countries:['GB'],maxVenuesPerDay:10,maxRequestsPerDay:140,maxRequestsPerVenue:14,maxBatchVenues:1,paidProviderBudgetUsd:0,minHostDelayMs:1500,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
const item={queueId:'a',country:'GB',identityKey:'canonical:a',verifiedSourceUrl:'https://a.example.org',verifiedAt:'2026-10-20T00:00:00Z',evidenceRef:'e:a',entityType:'VENUE' as const,gaps:['PUBLIC_CONTACT'],ownership:'INTERNAL' as const,status:'PENDING' as const,attempts:0,requestBudget:14};
const RESULT={contractVersion:'nexus.research-result.v1',requestId:'r'};
const visit=async(deadlineMs:number,work:(store:InMemoryNexusResultStore)=>Promise<void>)=>{
 const inner=new InMemoryNexusResultStore(),done:any[]=[],deadlineAt=Date.now()+deadlineMs,store=deadlineStore(inner,deadlineAt);
 let late:Promise<unknown>=Promise.resolve();
 const outcome=await runContinuousDirectoryTick([item],policy,policyHash(policy),{reserve:async()=>true,complete:async r=>{done.push(r)}},()=>{const running=work(store as InMemoryNexusResultStore).then(()=>({requestCount:1,costUsd:0,status:'COMPLETED'}));late=running.catch(()=>{});return running;},now,deadlineAt);
 await late;
 return {outcome,done,stored:await inner.get('key')};
};
const ended=(done:any[])=>{assert.equal(done.length,1);assert.equal(done[0].state,'RETRYABLE');assert.equal(done[0].error,'DEADLINE_EXCEEDED');assert.equal(done[0].incomplete,true);assert.equal(done[0].incompleteReason,'DEADLINE_EXCEEDED');assert.ok(done[0].nextAttemptAt);};

test('within the deadline the result is stored and the receipt completed',async()=>{
 const v=await visit(5000,async store=>{await store.set('key',RESULT);});
 assert.ok(v.stored);assert.equal(v.done[0].state,'COMPLETED');
});
test('a visit still running at the deadline is closed then, and its late result is not stored',async()=>{
 let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});
 let closedBeforeItFinished=false,finished=false,refused='';
 const inner=new InMemoryNexusResultStore(),deadlineAt=Date.now()+50,store=deadlineStore(inner,deadlineAt),done:any[]=[];
 let late:Promise<unknown>=Promise.resolve();
 await runContinuousDirectoryTick([item],policy,policyHash(policy),{reserve:async()=>true,complete:async r=>{closedBeforeItFinished=!finished;done.push(r)}},()=>{const running=(async()=>{await wait;finished=true;await store.set('key',RESULT);return {requestCount:1,costUsd:0,status:'COMPLETED'};})();late=running.catch(e=>{refused=(e as Error).message;});return running;},now,deadlineAt);
 ended(done);assert.equal(closedBeforeItFinished,true,'nobody waits for the lease');
 release();await late;
 assert.equal(refused,'DEADLINE_EXCEEDED');assert.equal(await inner.get('key'),null);
});
test('a long parse that blocks past the deadline still stores nothing',async()=>{
 const v=await visit(20,async store=>{await Promise.resolve();const until=Date.now()+80;while(Date.now()<until){/* a slow page or PDF */}await store.set('key',RESULT);});
 ended(v.done);assert.equal(v.stored,null);
});
test('a long parse with nothing to store afterwards is still ended, not completed',async()=>{
 const v=await visit(20,async()=>{await Promise.resolve();const until=Date.now()+80;while(Date.now()<until){/* slow */}});
 ended(v.done);
});
test('what is not a result is still written after the deadline: pages and history stay',async()=>{
 const inner=new InMemoryNexusResultStore(),store=deadlineStore(inner,Date.now()-1);
 await store.set('history',{contractVersion:'nexus.terminal-url-observation.v1'});
 assert.ok(await inner.get('history'));
});

test('through the contact route: a visit past its deadline stores nothing',async()=>{
 const old=process.env.VERCEL_ENV;process.env.VERCEL_ENV='production';
 try{
  const at=Date.parse(now),secret='isolated-test-secret',canonical='11111111-1111-4111-8111-111111111111',route={...policy,policyId:'route'};
  const payload={contractVersion:'nexus.source-discovery-request.v1',discoveryRequestId:'22222222-2222-4222-8222-222222222222',idempotencyKey:'33333333-3333-4333-8333-333333333333',correlationId:'44444444-4444-4444-8444-444444444444',originatingProduct:'event_suite_resources',subjectReference:{canonicalEntityId:canonical,entityType:'VENUE',candidateReference:null},verifiedSourceUrl:'https://venue.example/',acquisitionGoal:'VENUE_EMAIL',venueName:'Test Venue',requestedExtractors:['IDENTITY','PUBLIC_CONTACT','VENUE_FACTS'],freshnessRequirements:{maxAgeHours:720},crawlBudget:{maxRequests:3,maxPages:2,maxBytesPerResponse:1000000,maxRedirects:2,maxRetries:0,timeoutMs:5000,minRequestDelayMs:1500},existingEvidenceRefs:['e:1'],requestedBy:{actorType:'SYSTEM',actorId:'isolated-proof'},createdAt:now};
  const context={policyId:route.policyId,policySha256:policyHash(route),queueId:'test',identityKey:'canonical:'+canonical,country:'GB',verifiedAt:'2026-10-20T00:00:00Z',evidenceRef:'e:1',gaps:['PUBLIC_CONTACT'],attempts:0};
  const body=JSON.stringify({payload,directoryContext:context}),timestamp=String(at/1000),done:any[]=[],store=new InMemoryNexusResultStore();
  const fetchImpl=async()=>{await new Promise(resolve=>setTimeout(resolve,120));return new Response('<html><body><h1>Test Venue</h1><p>A hall for hire.</p></body></html>',{headers:{'content-type':'text/html'}});};
  const response=await handleContinuousDirectoryRequest(new Request('https://aire.example/api/integrations/nexus/directory-execute',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body}),
   {policy:route,approvedPolicyHash:policyHash(route),now:()=>at,deadlineAt:Date.now()+40,ledger:{reserve:async()=>true,complete:async(r:any)=>{done.push(r)}},executor:{secret,store,sourceDiscoveryOptions:{fetchImpl,resolveHost:async()=>[{address:'1.1.1.1',family:4}]}}});
  assert.ok(response.status<500||response.status===503);assert.equal(done.length,1);assert.equal(done[0].error,'DEADLINE_EXCEEDED');assert.equal(done[0].state,'RETRYABLE');
  await new Promise(resolve=>setTimeout(resolve,6000));
  assert.equal(await store.get(sourceDiscoveryExecutionKey(payload.idempotencyKey,undefined,payload.acquisitionGoal)),null,'the late result was not stored');
  assert.equal(done.length,1,'and the receipt is written once');
 }finally{if(old===undefined)delete process.env.VERCEL_ENV;else process.env.VERCEL_ENV=old;}
});
test('the limit Nexus was given holds only with the 8 s database write limit, and the precondition says so',()=>{
 assert.equal(DATABASE_WRITE_LIMIT_MS,8000);assert.equal(DEFAULT_REQUEST_TIMEOUT_MS,280000);
 assert.ok(NEXUS_MAX_AGE_SECONDS*1000+DEFAULT_REQUEST_TIMEOUT_MS+DATABASE_POOL_WAIT_MS+DATABASE_WRITE_LIMIT_MS<=600000);
 const precondition=fs.readFileSync('docs/quality/directory-visit-deadline.md','utf8');
 assert.match(precondition,/statement_timeout=8s/);assert.match(precondition,/rolname = 'authenticator'/);
});

test('through the homepage check: a result that would be stored after the deadline is not stored',async()=>{
 const at=Date.parse('2026-10-21T06:15:00Z'),secret='fixture-only',id='11111111-1111-4111-8111-111111111111';
 const route={policyId:'verification-test',version:2,enabled:true,actions:['ENRICH_VERIFIED_VENUE','VERIFY_WEBSITE'],validFrom:'2026-10-21T00:00:00Z',validUntil:'2027-01-01T00:00:00Z',countries:['GB','ZA'],maxVenuesPerDay:100,maxRequestsPerDay:1400,maxRequestsPerVenue:14,maxBatchVenues:26,paidProviderBudgetUsd:0,minHostDelayMs:1000,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
 const now='2026-10-21T06:15:00Z',at0=now;
 const payload={contractVersion:'nexus.research-request.v1',requestId:id,idempotencyKey:id,correlationId:id,originatingProduct:'event_suite_resources',subject:{canonicalEntityId:null,entityType:'UNKNOWN',candidateReference:{sourceSystem:'openstreetmap',sourceRecordId:'node/1'}},researchPurpose:'SOURCE_ENTITY_CLASSIFICATION',requestedFactTypes:['officialWebsite','schemaOrgTypes','address','classificationSignals'],providerAllowances:['PUBLIC_WEB'],costCeiling:{currency:'USD',amount:0},freshnessRequirements:{maxAgeHours:720},existingEvidenceRefs:['osm:node/1'],requestedBy:{actorType:'SYSTEM',actorId:'directory'},createdAt:now,researchContext:{targetName:'Alpha Hall',targetWebsite:'https://alpha.example/',territory:'GB',locality:'Bristol',existingFacts:[{fieldName:'formattedAddress',value:'10 High Street, Bristol, BS1 1AA',evidenceRef:'osm:node/1'}]}};
 const context={policyId:route.policyId,policySha256:policyHash(route),action:'VERIFY_WEBSITE',canonicalImportAllowed:false,queueId:'a'.repeat(64),identityKey:'openstreetmap:node/1',country:'GB',evidenceRef:'osm:node/1',gaps:['OFFICIAL_WEBSITE','SOURCE_CLASSIFICATION'],attempts:0,requestBudget:6};
 const body=JSON.stringify({payload,directoryContext:context}),timestamp=String(at/1000),done:any[]=[],written:string[]=[],inner=new InMemoryNexusResultStore();
 const store={get:(key:string)=>inner.get(key),set:async(key:string,result:Record<string,unknown>)=>{written.push(String(result.contractVersion));await inner.set(key,result);}};
 const fetchImpl=async(input:RequestInfo|URL)=>{await new Promise(resolve=>setTimeout(resolve,120));if(new URL(String(input)).pathname==='/robots.txt')return new Response('',{status:404});return new Response('<html><head><title>Alpha Hall Bristol</title></head><body><h1>Alpha Hall</h1><p>10 High Street, Bristol BS1 1AA</p></body></html>',{headers:{'content-type':'text/html'}});};
 const response=await handleDirectoryVerificationRequest(new Request('https://aire.example/api/integrations/nexus/directory-verify',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body}),
  {policy:route,approvedPolicyHash:policyHash(route),secret,store,now:()=>at,deadlineAt:Date.now()+40,fetchImpl,resolveHost:async()=>[{address:'1.1.1.1',family:4}],ledger:{reserve:async()=>true,complete:async(r:any)=>{done.push(r)}}} as never);
 assert.equal(done.length,1,String(response.status));assert.equal(done[0].error,'DEADLINE_EXCEEDED');assert.equal(done[0].state,'RETRYABLE');
 await new Promise(resolve=>setTimeout(resolve,9000));
 assert.deepEqual(written.filter(c=>c==='nexus.research-result.v1'),[],'the late result was not stored; written: '+written.join());
});

test('through the contact route: a result being written at the deadline closes the receipt as what it is',async()=>{
 const deadline=Date.now()+12000,slow=async(result:Record<string,unknown>)=>{if(String(result.contractVersion).endsWith('result.v1')||String(result.contractVersion).endsWith('result.v2'))await new Promise(resolve=>setTimeout(resolve,Math.max(0,deadline-Date.now())+200));};
 const old=process.env.VERCEL_ENV;process.env.VERCEL_ENV='production';
 try{
  const at=Date.parse(now),secret='isolated-test-secret',canonical='11111111-1111-4111-8111-111111111111',route={...policy,policyId:'route'};
  const payload={contractVersion:'nexus.source-discovery-request.v1',discoveryRequestId:'22222222-2222-4222-8222-222222222222',idempotencyKey:'33333333-3333-4333-8333-333333333333',correlationId:'44444444-4444-4444-8444-444444444444',originatingProduct:'event_suite_resources',subjectReference:{canonicalEntityId:canonical,entityType:'VENUE',candidateReference:null},verifiedSourceUrl:'https://venue.example/',acquisitionGoal:'VENUE_EMAIL',venueName:'Test Venue',requestedExtractors:['IDENTITY','PUBLIC_CONTACT','VENUE_FACTS'],freshnessRequirements:{maxAgeHours:720},crawlBudget:{maxRequests:3,maxPages:2,maxBytesPerResponse:1000000,maxRedirects:2,maxRetries:0,timeoutMs:5000,minRequestDelayMs:1500},existingEvidenceRefs:['e:1'],requestedBy:{actorType:'SYSTEM',actorId:'isolated-proof'},createdAt:now};
  const context={policyId:route.policyId,policySha256:policyHash(route),queueId:'test',identityKey:'canonical:'+canonical,country:'GB',verifiedAt:'2026-10-20T00:00:00Z',evidenceRef:'e:1',gaps:['PUBLIC_CONTACT'],attempts:0};
  const body=JSON.stringify({payload,directoryContext:context}),timestamp=String(at/1000),done:any[]=[],inner=new InMemoryNexusResultStore(),store=Object.assign(Object.create(inner),{set:async(key:string,result:Record<string,unknown>)=>{await slow(result);await inner.set(key,result);}}) as InMemoryNexusResultStore;
  const fetchImpl=async()=>{return new Response('<html><body><h1>Test Venue</h1><p>A hall for hire.</p></body></html>',{headers:{'content-type':'text/html'}});};
  const response=await handleContinuousDirectoryRequest(new Request('https://aire.example/api/integrations/nexus/directory-execute',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body}),
   {policy:route,approvedPolicyHash:policyHash(route),now:()=>at,deadlineAt:deadline,ledger:{reserve:async()=>true,complete:async(r:any)=>{done.push(r)}},executor:{secret,store,sourceDiscoveryOptions:{fetchImpl,resolveHost:async()=>[{address:'1.1.1.1',family:4}]}}});
  assert.equal(done.length,1,String(response.status));assert.notEqual(done[0].error,'DEADLINE_EXCEEDED');assert.notEqual(done[0].incompleteReason,'DEADLINE_EXCEEDED');
 // The receipt carries the visit's own outcome (this stand-in site reads as retryable), with its requests and result.
 assert.equal(typeof done[0].requestCount,'number');assert.equal(done[0].resultRef,payload.discoveryRequestId);
 assert.ok(await inner.get(sourceDiscoveryExecutionKey(payload.idempotencyKey,undefined,payload.acquisitionGoal)));
 }finally{if(old===undefined)delete process.env.VERCEL_ENV;else process.env.VERCEL_ENV=old;}
});
test('through the homepage check: a result being written at the deadline closes the receipt as what it is',async()=>{
 const deadline=Date.now()+12000,slow=async(result:Record<string,unknown>)=>{if(String(result.contractVersion).endsWith('result.v1')||String(result.contractVersion).endsWith('result.v2'))await new Promise(resolve=>setTimeout(resolve,Math.max(0,deadline-Date.now())+200));};
 const at=Date.parse('2026-10-21T06:15:00Z'),secret='fixture-only',id='11111111-1111-4111-8111-111111111111';
 const route={policyId:'verification-test',version:2,enabled:true,actions:['ENRICH_VERIFIED_VENUE','VERIFY_WEBSITE'],validFrom:'2026-10-21T00:00:00Z',validUntil:'2027-01-01T00:00:00Z',countries:['GB','ZA'],maxVenuesPerDay:100,maxRequestsPerDay:1400,maxRequestsPerVenue:14,maxBatchVenues:26,paidProviderBudgetUsd:0,minHostDelayMs:1000,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
 const now='2026-10-21T06:15:00Z',at0=now;
 const payload={contractVersion:'nexus.research-request.v1',requestId:id,idempotencyKey:id,correlationId:id,originatingProduct:'event_suite_resources',subject:{canonicalEntityId:null,entityType:'UNKNOWN',candidateReference:{sourceSystem:'openstreetmap',sourceRecordId:'node/1'}},researchPurpose:'SOURCE_ENTITY_CLASSIFICATION',requestedFactTypes:['officialWebsite','schemaOrgTypes','address','classificationSignals'],providerAllowances:['PUBLIC_WEB'],costCeiling:{currency:'USD',amount:0},freshnessRequirements:{maxAgeHours:720},existingEvidenceRefs:['osm:node/1'],requestedBy:{actorType:'SYSTEM',actorId:'directory'},createdAt:now,researchContext:{targetName:'Alpha Hall',targetWebsite:'https://alpha.example/',territory:'GB',locality:'Bristol',existingFacts:[{fieldName:'formattedAddress',value:'10 High Street, Bristol, BS1 1AA',evidenceRef:'osm:node/1'}]}};
 const context={policyId:route.policyId,policySha256:policyHash(route),action:'VERIFY_WEBSITE',canonicalImportAllowed:false,queueId:'a'.repeat(64),identityKey:'openstreetmap:node/1',country:'GB',evidenceRef:'osm:node/1',gaps:['OFFICIAL_WEBSITE','SOURCE_CLASSIFICATION'],attempts:0,requestBudget:6};
 const body=JSON.stringify({payload,directoryContext:context}),timestamp=String(at/1000),done:any[]=[],written:string[]=[],inner=new InMemoryNexusResultStore();
 const store={get:(key:string)=>inner.get(key),set:async(key:string,result:Record<string,unknown>)=>{await slow(result);written.push(String(result.contractVersion));await inner.set(key,result);}};
 const fetchImpl=async(input:RequestInfo|URL)=>{if(new URL(String(input)).pathname==='/robots.txt')return new Response('',{status:404});return new Response('<html><head><title>Alpha Hall Bristol</title></head><body><h1>Alpha Hall</h1><p>10 High Street, Bristol BS1 1AA</p></body></html>',{headers:{'content-type':'text/html'}});};
 const response=await handleDirectoryVerificationRequest(new Request('https://aire.example/api/integrations/nexus/directory-verify',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body}),
  {policy:route,approvedPolicyHash:policyHash(route),secret,store,now:()=>at,deadlineAt:deadline,fetchImpl,resolveHost:async()=>[{address:'1.1.1.1',family:4}],ledger:{reserve:async()=>true,complete:async(r:any)=>{done.push(r)}}} as never);
 assert.equal(done.length,1,String(response.status));assert.notEqual(done[0].error,'DEADLINE_EXCEEDED');assert.equal(done[0].state,'COMPLETED');
 assert.ok(written.includes('nexus.research-result.v1'),written.join());
});

test('a write that never answers is waited for only so long, then the visit is ended',{timeout:5000},async()=>{
 const never=new Promise<never>(()=>{}),started=Date.now();
 await assert.rejects(()=>withinDeadline(never,Date.now()+30,()=>true,150),/DEADLINE_EXCEEDED/);
 const waited=Date.now()-started;assert.ok(waited>=170&&waited<2000,String(waited));
 assert.equal(RESULT_WRITE_WAIT_MS,20000,'the pool wait, the statement limit and a margin');
});

test('through the contact route: the second, thin-page write of a visit is not begun after the deadline',async()=>{
 const deadline=Date.now()+9000,slow=async(result:Record<string,unknown>)=>{if(String(result.contractVersion).endsWith('result.v1')||String(result.contractVersion).endsWith('result.v2'))await new Promise(resolve=>setTimeout(resolve,Math.max(0,deadline-Date.now())+200));};
 const old=process.env.VERCEL_ENV;process.env.VERCEL_ENV='production';
 try{
  const written:Record<string,any>[]=[],at=Date.parse(now),secret='isolated-test-secret',canonical='11111111-1111-4111-8111-111111111111',route={...policy,policyId:'route'};
  const payload={contractVersion:'nexus.source-discovery-request.v1',discoveryRequestId:'22222222-2222-4222-8222-222222222222',idempotencyKey:'33333333-3333-4333-8333-333333333333',correlationId:'44444444-4444-4444-8444-444444444444',originatingProduct:'event_suite_resources',subjectReference:{canonicalEntityId:canonical,entityType:'VENUE',candidateReference:null},verifiedSourceUrl:'https://venue.example/',acquisitionGoal:'VENUE_EMAIL',venueName:'Test Venue',requestedExtractors:['IDENTITY','PUBLIC_CONTACT','VENUE_FACTS'],freshnessRequirements:{maxAgeHours:720},crawlBudget:{maxRequests:3,maxPages:2,maxBytesPerResponse:1000000,maxRedirects:2,maxRetries:0,timeoutMs:5000,minRequestDelayMs:1500},existingEvidenceRefs:['e:1'],requestedBy:{actorType:'SYSTEM',actorId:'isolated-proof'},createdAt:now};
  const context={policyId:route.policyId,policySha256:policyHash(route),queueId:'test',identityKey:'canonical:'+canonical,country:'GB',verifiedAt:'2026-10-20T00:00:00Z',evidenceRef:'e:1',gaps:['PUBLIC_CONTACT'],attempts:2};
  const body=JSON.stringify({payload,directoryContext:context}),timestamp=String(at/1000),done:any[]=[],inner=new InMemoryNexusResultStore(),store=Object.assign(Object.create(inner),{set:async(key:string,result:Record<string,unknown>)=>{written.push(result);await slow(result);await inner.set(key,result);}}) as InMemoryNexusResultStore;
  const fetchImpl=async()=>{return new Response('<html><body></body></html>',{headers:{'content-type':'text/html'}});};
  const response=await handleContinuousDirectoryRequest(new Request('https://aire.example/api/integrations/nexus/directory-execute',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body}),
   {policy:route,approvedPolicyHash:policyHash(route),now:()=>at,deadlineAt:deadline,ledger:{reserve:async()=>true,complete:async(r:any)=>{done.push(r)}},executor:{secret,store,sourceDiscoveryOptions:{fetchImpl,resolveHost:async()=>[{address:'1.1.1.1',family:4}]}}});
  await new Promise(resolve=>setTimeout(resolve,500));
 assert.equal(written[0]?.crawl?.disposition?.code,'THIN_PAGE','the visit reads as a thin page: '+response.status+' '+done[0]?.error);
 assert.equal(written.length,1,'the thin-page rewrite was not begun');
 assert.equal(done.length,1);assert.equal(done[0].error,'DEADLINE_EXCEEDED');assert.equal(done[0].state,'RETRYABLE');
 }finally{if(old===undefined)delete process.env.VERCEL_ENV;else process.env.VERCEL_ENV=old;}
});

test('work that fails for another reason after the deadline counts as past it, unless its result was being written',async()=>{
 const late=async()=>{await Promise.resolve();const until=Date.now()+60;while(Date.now()<until){/* a slow parse that then fails */}throw Error('OTHER_FAILURE');};
 await assert.rejects(()=>withinDeadline(late(),Date.now()+20),/DEADLINE_EXCEEDED/);
 await assert.rejects(()=>withinDeadline(late(),Date.now()+20,()=>true),/OTHER_FAILURE/);
});

test('a timer that fires early does not end the visit before the deadline, and at the deadline no write begins',{timeout:5000},async()=>{
 const real=Date.now;let clock=1_000_000;Date.now=()=>clock;
 try{
  const deadlineAt=clock+20,inner=new InMemoryNexusResultStore(),store=deadlineStore(inner,deadlineAt);let over='';
  const waiting=withinDeadline(new Promise<never>(()=>{}),deadlineAt).catch(error=>{over=(error as Error).message;});
  clock=deadlineAt-1;await new Promise(resolve=>setTimeout(resolve,80));
  assert.equal(over,'','the timer has fired, the clock has not reached the deadline');
  clock=deadlineAt;
  await assert.rejects(()=>store.set('key',RESULT),/DEADLINE_EXCEEDED/);assert.equal(await inner.get('key'),null);
  await waiting;assert.equal(over,'DEADLINE_EXCEEDED');
  await assert.rejects(()=>withinDeadline(Promise.resolve(1),deadlineAt),/DEADLINE_EXCEEDED/);
 }finally{Date.now=real;}
});
