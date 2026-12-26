// The render server's deadline reaches the visit through both routes. Real server and handlers, a stand-in database
// on localhost, invented venue on a reserved domain.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {createDirectoryRenderServer,DIRECTORY_EXECUTE_PATH,DIRECTORY_VERIFY_PATH} from '../scripts/directory-render-server.ts';
import {policyHash} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
import {nexusSignatureFor} from '../src/nexus/transport.ts';

const id='11111111-1111-4111-8111-111111111111',secret='fixture-only';
const policy={policyId:'wiring-test',version:2,enabled:true,actions:['ENRICH_VERIFIED_VENUE','VERIFY_WEBSITE'],validFrom:'2026-10-21T00:00:00Z',validUntil:'2027-01-01T00:00:00Z',countries:['GB'],maxVenuesPerDay:100,maxRequestsPerDay:1400,maxRequestsPerVenue:14,maxBatchVenues:26,paidProviderBudgetUsd:0,minHostDelayMs:1000,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
const listen=async(server:Server)=>{await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;};
const close=(server:Server)=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());});

/** Answers as the database would, but holds the reservation until after the request's deadline, and every call of the
 * visit after it far longer: only the wait ending at the deadline closes the receipt promptly. */
function standInDatabase(holdMs:number){
 const closed:any[]=[],times={reserved:0,closed:0};let done!:()=>void;const first=new Promise<void>(resolve=>{done=resolve;});
 const server=createServer((req,res)=>{
  let body='';req.on('data',chunk=>body+=chunk);
  req.on('end',async()=>{
   const path=(req.url??'').split('?')[0]!;
   const answer=(value:unknown)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
   if(path.endsWith('/nexus_directory_standing_policy'))return answer({policy,policy_sha256:policyHash(policy),enabled:true});
   if(path.endsWith('/rpc/reserve_nexus_directory_work')){await new Promise(resolve=>setTimeout(resolve,holdMs));times.reserved=Date.now();return answer({state:'RESERVED'});}
   if(path.endsWith('/rpc/complete_nexus_directory_work')){times.closed=Date.now();closed.push(JSON.parse(body).p_receipt);answer({state:'RECORDED'});return done();}
   if(times.reserved)await new Promise(resolve=>setTimeout(resolve,4000));
   if(path.includes('/rpc/'))return answer({state:'STORED'});
   return answer([]);
  });
 });
 return {server,closed,first,times};
}

async function visit(path:string,payload:unknown,context:unknown){
 const database=standInDatabase(1500),databaseUrl=await listen(database.server);
 const old=process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING;process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING='required';
 const env={NEXUS_DIRECTORY_STANDING_POLICY_ID:policy.policyId,NEXUS_DIRECTORY_STANDING_POLICY_SHA256:policyHash(policy),NEXT_PUBLIC_SUPABASE_URL:databaseUrl,SUPABASE_SECRET_KEY:'fixture-only',NEXUS_HMAC_SECRET:secret,AIRE_DIRECTORY_BUDGET_ACCOUNTING:'required'};
 const server=createDirectoryRenderServer({env,requestTimeoutMs:1000,log:()=>{},renderAdapter:{render:async()=>{throw Error('NOT_RENDERED');}} as never});
 try{
  const url=await listen(server),body=JSON.stringify({payload,directoryContext:context}),timestamp=String(Math.floor(Date.now()/1000));
  const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body});
  assert.equal(response.status,504,await response.clone().text());
  let timer:ReturnType<typeof setTimeout>|undefined;
  await Promise.race([database.first,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('NO_RECEIPT_CLOSE')),15000);})]);clearTimeout(timer);
  assert.ok(database.times.closed-database.times.reserved<3000,'closed at the deadline, not when the work ended: '+(database.times.closed-database.times.reserved));
  return database.closed;
 }finally{
  if(old===undefined)delete process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING;else process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING=old;
  await close(server);await close(database.server);
 }
}
const endedByDeadline=(closed:any[])=>{assert.equal(closed.length,1);assert.equal(closed[0].error,'DEADLINE_EXCEEDED',JSON.stringify(closed[0]));assert.equal(closed[0].state,'RETRYABLE');assert.equal(closed[0].incompleteReason,'DEADLINE_EXCEEDED');};
const shared=()=>({policyId:policy.policyId,policySha256:policyHash(policy),country:'GB',attempts:0});

test('contact reading on the render server: the request deadline reaches the visit',{timeout:40000},async()=>{
 const now=new Date().toISOString();
 const payload={contractVersion:'nexus.source-discovery-request.v1',discoveryRequestId:'22222222-2222-4222-8222-222222222222',idempotencyKey:'33333333-3333-4333-8333-333333333333',correlationId:'44444444-4444-4444-8444-444444444444',originatingProduct:'event_suite_resources',subjectReference:{canonicalEntityId:id,entityType:'VENUE',candidateReference:null},verifiedSourceUrl:'https://venue.invalid/',acquisitionGoal:'VENUE_EMAIL',venueName:'Test Venue',requestedExtractors:['IDENTITY','PUBLIC_CONTACT','VENUE_FACTS'],freshnessRequirements:{maxAgeHours:720},crawlBudget:{maxRequests:3,maxPages:2,maxBytesPerResponse:1000000,maxRedirects:2,maxRetries:0,timeoutMs:2000,minRequestDelayMs:1500},existingEvidenceRefs:['e:1'],requestedBy:{actorType:'SYSTEM',actorId:'isolated-proof'},createdAt:now};
 endedByDeadline(await visit(DIRECTORY_EXECUTE_PATH,payload,{...shared(),queueId:'test',identityKey:'canonical:'+id,verifiedAt:new Date(Date.now()-86_400_000).toISOString(),evidenceRef:'e:1',gaps:['PUBLIC_CONTACT']}));
});

test('homepage check on the render server: the request deadline reaches the visit',{timeout:40000},async()=>{
 const now=new Date().toISOString();
 const payload={contractVersion:'nexus.research-request.v1',requestId:id,idempotencyKey:id,correlationId:id,originatingProduct:'event_suite_resources',subject:{canonicalEntityId:null,entityType:'UNKNOWN',candidateReference:{sourceSystem:'openstreetmap',sourceRecordId:'node/1'}},researchPurpose:'SOURCE_ENTITY_CLASSIFICATION',requestedFactTypes:['officialWebsite','schemaOrgTypes','address','classificationSignals'],providerAllowances:['PUBLIC_WEB'],costCeiling:{currency:'USD',amount:0},freshnessRequirements:{maxAgeHours:720},existingEvidenceRefs:['osm:node/1'],requestedBy:{actorType:'SYSTEM',actorId:'directory'},createdAt:new Date(now).toISOString(),researchContext:{targetName:'Alpha Hall',targetWebsite:'https://alpha.invalid/',territory:'GB',locality:'Bristol',existingFacts:[{fieldName:'formattedAddress',value:'10 High Street, Bristol, BS1 1AA',evidenceRef:'osm:node/1'}]}};
 endedByDeadline(await visit(DIRECTORY_VERIFY_PATH,payload,{...shared(),action:'VERIFY_WEBSITE',canonicalImportAllowed:false,queueId:'a'.repeat(64),identityKey:'openstreetmap:node/1',evidenceRef:'osm:node/1',gaps:['OFFICIAL_WEBSITE','SOURCE_CLASSIFICATION'],requestBudget:6}));
});
