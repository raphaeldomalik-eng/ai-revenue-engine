// Invented venue. A visit's receipt counts the pages the chooser left unread, by kind: numbers only, no addresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import {handleContinuousDirectoryRequest} from '../src/nexus/source-discovery/continuous-directory-http.ts';
import {policyHash} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
import {unreadByKind} from '../src/nexus/source-discovery/crawler.ts';
import {InMemoryNexusResultStore} from '../src/nexus/executor.ts';
import {nexusSignatureFor} from '../src/nexus/transport.ts';

test('unread pages are counted once each, by kind',()=>{
 const page=(path:string,...dims:string[])=>({url:'https://venue.example'+path,dims});
 assert.deepEqual(unreadByKind([page('/our-team','PUBLIC_CONTACT:EMAIL'),page('/staff/','IDENTITY:NAME'),page('/hire','VENUE_FACTS:SPACES','PUBLIC_CONTACT:EMAIL'),page('/rooms','VENUE_FACTS:CAPACITY'),page('/contact','PUBLIC_CONTACT:EMAIL'),page('/whats-on','EVENTS:LISTINGS'),page('/steamship','EVENTS:LISTINGS')]),{hire:2,contact:2,other:3});
 assert.deepEqual(unreadByKind([]),{hire:0,contact:0,other:0});
});

test('the receipt of a contact reading keeps the counts, and no address',async()=>{
 const old=process.env.VERCEL_ENV;process.env.VERCEL_ENV='production';
 try{
  const now=Date.parse('2026-10-21T12:00:00Z'),secret='isolated-test-secret',canonical='11111111-1111-4111-8111-111111111111';
  const policy={policyId:'test',version:1,enabled:true,validFrom:'2026-10-21T00:00:00Z',validUntil:'2026-11-21T00:00:00Z',countries:['GB'],maxVenuesPerDay:10,maxRequestsPerDay:140,maxRequestsPerVenue:14,maxBatchVenues:1,paidProviderBudgetUsd:0,minHostDelayMs:1500,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
  const links=['contact','our-team','venue-hire','rooms','capacity','accessibility','facilities','whats-on','events','gallery','about','find-us'];
  const fetchImpl=async(input:RequestInfo|URL)=>{const url=new URL(String(input));if(url.pathname!=='/')return url.pathname==='/robots.txt'||url.pathname.includes('sitemap')?new Response('',{status:404}):new Response('<html><body><h1>Page</h1><p>Test Venue information for visitors and hirers of the building.</p></body></html>',{headers:{'content-type':'text/html'}});
   return new Response(`<html><head><title>Test Venue</title></head><body><h1>Test Venue</h1><p>A hall for hire in the town centre.</p>${links.map(l=>`<a href="/${l}">${l.replace('-',' ')}</a>`).join('')}</body></html>`,{headers:{'content-type':'text/html'}});};
  const payload={contractVersion:'nexus.source-discovery-request.v1',discoveryRequestId:'22222222-2222-4222-8222-222222222222',idempotencyKey:'33333333-3333-4333-8333-333333333333',correlationId:'44444444-4444-4444-8444-444444444444',originatingProduct:'event_suite_resources',subjectReference:{canonicalEntityId:canonical,entityType:'VENUE',candidateReference:null},verifiedSourceUrl:'https://venue.example/',acquisitionGoal:'VENUE_EMAIL',venueName:'Test Venue',requestedExtractors:['IDENTITY','PUBLIC_CONTACT','VENUE_FACTS'],freshnessRequirements:{maxAgeHours:720},crawlBudget:{maxRequests:4,maxPages:2,maxBytesPerResponse:1000000,maxRedirects:2,maxRetries:0,timeoutMs:5000,minRequestDelayMs:1500},existingEvidenceRefs:['e:1'],requestedBy:{actorType:'SYSTEM',actorId:'isolated-proof'},createdAt:'2026-10-21T12:00:00Z'};
  const context={policyId:policy.policyId,policySha256:policyHash(policy),queueId:'test',identityKey:'canonical:'+canonical,country:'GB',verifiedAt:'2026-10-20T00:00:00Z',evidenceRef:'e:1',gaps:['PUBLIC_CONTACT'],attempts:0};
  const body=JSON.stringify({payload,directoryContext:context}),timestamp=String(now/1000),done:any[]=[];
  const response=await handleContinuousDirectoryRequest(new Request('https://aire.example/api/integrations/nexus/directory-execute',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body}),
   {policy,approvedPolicyHash:policyHash(policy),now:()=>now,ledger:{reserve:async()=>true,complete:async(r:any)=>{done.push(r)}},executor:{secret,store:new InMemoryNexusResultStore(),sourceDiscoveryOptions:{fetchImpl,resolveHost:async()=>[{address:'1.1.1.1',family:4}]}}});
  const answer=await response.json() as any;
  assert.equal(response.status,200,JSON.stringify(answer));assert.equal(done.length,1,JSON.stringify(answer));
  const counts=done[0].unreadByKind;
  assert.deepEqual(Object.keys(counts).sort(),['contact','hire','other'],JSON.stringify(done[0]));
  assert.ok(counts.hire>0&&counts.contact+counts.other>0,JSON.stringify(counts));
  assert.equal(JSON.stringify(done[0]).includes('venue.example/'),false);
  assert.equal('unreadByKind' in answer.result.crawl,false,'what Nexus receives is unchanged');
 }finally{if(old===undefined)delete process.env.VERCEL_ENV;else process.env.VERCEL_ENV=old;}
});
