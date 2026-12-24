// A visit past its deadline stores no result and closes its receipt as ended. Invented venue; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {policyHash,runContinuousDirectoryTick} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
import {claimedStore} from '../src/nexus/source-discovery/directory-claim.ts';
import {InMemoryNexusResultStore,sourceDiscoveryExecutionKey} from '../src/nexus/executor.ts';
import {handleContinuousDirectoryRequest} from '../src/nexus/source-discovery/continuous-directory-http.ts';
import {SupabaseDirectoryResultStore} from '../src/nexus/source-discovery/continuous-directory-store.ts';
import {nexusSignatureFor} from '../src/nexus/transport.ts';

const now='2026-10-21T12:00:00Z';
const policy={policyId:'deadline-test',version:1,enabled:true,validFrom:'2026-10-21T00:00:00Z',validUntil:'2026-11-21T00:00:00Z',countries:['GB'],maxVenuesPerDay:10,maxRequestsPerDay:140,maxRequestsPerVenue:14,maxBatchVenues:1,paidProviderBudgetUsd:0,minHostDelayMs:1500,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
const item={queueId:'a',country:'GB',identityKey:'canonical:a',verifiedSourceUrl:'https://a.example.org',verifiedAt:'2026-10-20T00:00:00Z',evidenceRef:'e:a',entityType:'VENUE' as const,gaps:['PUBLIC_CONTACT'],ownership:'INTERNAL' as const,status:'PENDING' as const,attempts:0,requestBudget:14};
const RESULT={contractVersion:'nexus.research-result.v1',requestId:'r'};
const visit=async(deadlineMs:number,work:(store:InMemoryNexusResultStore)=>Promise<void>)=>{
 const inner=new InMemoryNexusResultStore(),done:any[]=[],deadlineAt=Date.now()+deadlineMs,store=claimedStore(inner,{reservationKey:'k',deadlineAt});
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
 const inner=new InMemoryNexusResultStore(),deadlineAt=Date.now()+50,store=claimedStore(inner,{reservationKey:'k',deadlineAt}),done:any[]=[];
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
 const inner=new InMemoryNexusResultStore(),store=claimedStore(inner,{reservationKey:'k',deadlineAt:Date.now()-1});
 await store.set('history',{contractVersion:'nexus.terminal-url-observation.v1'});
 assert.ok(await inner.get('history'));
});

test('through the contact route: a visit past its deadline stores nothing, and the database is asked under the visit\'s own claim',async()=>{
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
  await new Promise(resolve=>setTimeout(resolve,800));
  assert.equal(await store.get(sourceDiscoveryExecutionKey(payload.idempotencyKey,undefined,payload.acquisitionGoal)),null,'the late result was not stored');
  assert.equal(done.length,1,'and the receipt is written once');
 }finally{if(old===undefined)delete process.env.VERCEL_ENV;else process.env.VERCEL_ENV=old;}
});
test('the directory store sends the claim and the deadline with the result, and refuses anything but stored',async()=>{
 const calls:any[]=[];let state='STORED';
 const directory=new SupabaseDirectoryResultStore({rpc:async(name:string,args:unknown)=>{calls.push([name,args]);return {data:{state},error:null};}} as never);
 const deadlineAt=Date.now()+1000,claimed=claimedStore(directory,{reservationKey:'k',deadlineAt});
 await claimed.set('key',RESULT);
 assert.deepEqual(calls[0],['store_nexus_directory_result_claimed',{p_key:'key',p_result:RESULT,p_reservation_key:'k',p_deadline:new Date(deadlineAt).toISOString()}]);
 state='CLAIM_LOST';await assert.rejects(()=>claimed.set('key',RESULT),/DIRECTORY_RESULT_NOT_STORED/);
 state='DEADLINE_EXCEEDED';await assert.rejects(()=>claimed.set('key',RESULT),/DEADLINE_EXCEEDED/);
});
