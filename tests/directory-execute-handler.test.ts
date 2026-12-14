import test from 'node:test';import assert from 'node:assert/strict';
import {handleDirectoryExecute} from '../src/nexus/source-discovery/directory-execute-handler.ts';
import {SupabaseDirectoryResultStore,SupabaseContinuousDirectoryLedger} from '../src/nexus/source-discovery/continuous-directory-store.ts';
import {directoryBudgetAccountingRequired} from '../src/nexus/http.ts';
import {handleContinuousDirectoryRequest,type ContinuousHttpOptions} from '../src/nexus/source-discovery/continuous-directory-http.ts';
import {policyHash} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
import {InMemoryNexusResultStore} from '../src/nexus/executor.ts';
import {nexusSignatureFor} from '../src/nexus/transport.ts';
import {POST} from '../app/api/integrations/nexus/directory-execute/route.ts';

const env={NEXUS_DIRECTORY_STANDING_POLICY_ID:'p1',NEXUS_DIRECTORY_STANDING_POLICY_SHA256:'a'.repeat(64),NEXT_PUBLIC_SUPABASE_URL:'https://db.example',SUPABASE_SECRET_KEY:'k',NEXUS_HMAC_SECRET:'s'};
const req=()=>new Request('http://127.0.0.1/api/integrations/nexus/directory-execute',{method:'POST',body:'{}'});
function fakeClient(row:{data:unknown;error:unknown},seen:{table?:string;policyId?:string;url?:string;key?:string}={}){
 return (url:string,key:string)=>{seen.url=url;seen.key=key;return {from:(table:string)=>{seen.table=table;return {select:()=>({eq:(_c:string,v:string)=>{seen.policyId=v;return {single:async()=>row}}})}}} as any};
}

test('handler keeps the route fail-closed configuration responses',async()=>{
 const never=async()=>{throw Error('must not run')};
 assert.equal((await handleDirectoryExecute(req(),{...env,NEXUS_DIRECTORY_STANDING_POLICY_ID:''},{handleContinuous:never})).status,404);
 assert.equal((await handleDirectoryExecute(req(),{...env,NEXUS_DIRECTORY_STANDING_POLICY_SHA256:undefined},{handleContinuous:never})).status,404);
 for(const name of ['NEXT_PUBLIC_SUPABASE_URL','SUPABASE_SECRET_KEY','NEXUS_HMAC_SECRET'] as const){
  const response=await handleDirectoryExecute(req(),{...env,[name]:' '},{handleContinuous:never});
  assert.equal(response.status,503);assert.deepEqual(await response.json(),{code:'DIRECTORY_CONFIGURATION_MISSING'});
 }
 for(const row of [{data:null,error:{message:'x'}},{data:{enabled:false,policy_sha256:env.NEXUS_DIRECTORY_STANDING_POLICY_SHA256,policy:{}},error:null},{data:{enabled:true,policy_sha256:'b'.repeat(64),policy:{}},error:null}]){
  const response=await handleDirectoryExecute(req(),env,{createSupabaseClient:fakeClient(row),handleContinuous:never});
  assert.equal(response.status,404);assert.deepEqual(await response.json(),{code:'DIRECTORY_STANDING_POLICY_INACTIVE'});
 }
});

test('handler passes the loaded policy to the continuous handler; Vercel route path injects no render adapter',async()=>{
 const seen:Record<string,string>={};let captured:ContinuousHttpOptions|null=null;
 const policy={policyId:'p1'};
 const deps={createSupabaseClient:fakeClient({data:{enabled:true,policy_sha256:env.NEXUS_DIRECTORY_STANDING_POLICY_SHA256,policy},error:null},seen),
  handleContinuous:async(_r:Request,o:ContinuousHttpOptions)=>{captured=o;return Response.json({ok:true})}};
 const response=await handleDirectoryExecute(req(),{...env,SUPABASE_SECRET_KEY:undefined,SUPABASE_SERVICE_ROLE_KEY:'legacy'},deps);
 assert.equal(response.status,200);
 assert.deepEqual(seen,{url:'https://db.example',key:'legacy',table:'nexus_directory_standing_policy',policyId:'p1'});
 const options=captured as unknown as ContinuousHttpOptions;
 assert.equal(options.policy,policy);assert.equal(options.approvedPolicyHash,env.NEXUS_DIRECTORY_STANDING_POLICY_SHA256);
 assert.equal(options.executor.secret,'s');assert.ok(options.executor.store instanceof SupabaseDirectoryResultStore);assert.ok(options.ledger instanceof SupabaseContinuousDirectoryLedger);
 assert.equal('sourceDiscoveryOptions' in options.executor,false);
 const renderAdapter={name:'fake',render:async()=>({finalUrl:'https://x.example/',html:''})};
 await handleDirectoryExecute(req(),env,{...deps,sourceDiscoveryOptions:{renderAdapter}});
 assert.equal((captured as unknown as ContinuousHttpOptions).executor.sourceDiscoveryOptions?.renderAdapter,renderAdapter);
});

test('route delegates to the shared handler with process.env',async()=>{
 const saved=process.env.NEXUS_DIRECTORY_STANDING_POLICY_ID;delete process.env.NEXUS_DIRECTORY_STANDING_POLICY_ID;
 try{const response=await POST(req());assert.equal(response.status,404);assert.deepEqual(await response.json(),{code:'DIRECTORY_STANDING_POLICY_INACTIVE'});}
 finally{if(saved!==undefined)process.env.NEXUS_DIRECTORY_STANDING_POLICY_ID=saved;}
});

test('budget accounting is required on Vercel Production or by the explicit service flag only',()=>{
 assert.equal(directoryBudgetAccountingRequired({VERCEL_ENV:'production'}),true);
 assert.equal(directoryBudgetAccountingRequired({AIRE_DIRECTORY_BUDGET_ACCOUNTING:'required'}),true);
 assert.equal(directoryBudgetAccountingRequired({VERCEL_ENV:'preview'}),false);
 assert.equal(directoryBudgetAccountingRequired({AIRE_DIRECTORY_BUDGET_ACCOUNTING:'yes'}),false);
 assert.equal(directoryBudgetAccountingRequired({}),false);
});

// Continuous request fixture (same shape as tests/continuous-directory-http.test.ts).
const now=Date.parse('2026-10-21T12:00:00Z'),secret='isolated-test-secret',canonical='11111111-1111-4111-8111-111111111111';
const policy={policyId:'test',version:1,enabled:true,validFrom:'2026-10-21T00:00:00Z',validUntil:'2026-11-21T00:00:00Z',countries:['GB','ZA'],maxVenuesPerDay:1000,maxRequestsPerDay:14000,maxRequestsPerVenue:14,maxBatchVenues:26,paidProviderBudgetUsd:0,minHostDelayMs:1500,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
const payload={contractVersion:'nexus.source-discovery-request.v1',discoveryRequestId:'22222222-2222-4222-8222-222222222222',idempotencyKey:'33333333-3333-4333-8333-333333333333',correlationId:'44444444-4444-4444-8444-444444444444',originatingProduct:'event_suite_resources',subjectReference:{canonicalEntityId:canonical,entityType:'VENUE',candidateReference:null},verifiedSourceUrl:'https://venue.example/',acquisitionGoal:'VENUE_EMAIL',venueName:'Test Venue',requestedExtractors:['IDENTITY','PUBLIC_CONTACT','VENUE_FACTS'],freshnessRequirements:{maxAgeHours:720},crawlBudget:{maxRequests:14,maxPages:8,maxBytesPerResponse:1500000,maxRedirects:4,maxRetries:1,timeoutMs:15000,minRequestDelayMs:1500},existingEvidenceRefs:['e:1'],requestedBy:{actorType:'SYSTEM',actorId:'isolated-proof'},createdAt:'2026-10-21T12:00:00Z'};
const context={policyId:policy.policyId,policySha256:policyHash(policy),queueId:'test',identityKey:'canonical:'+canonical,country:'GB',verifiedAt:'2026-10-20T00:00:00Z',evidenceRef:'e:1',gaps:['PUBLIC_CONTACT'],attempts:0};
function signed(){const body=JSON.stringify({payload,directoryContext:context}),timestamp=String(now/1000);return new Request('http://127.0.0.1/api/integrations/nexus/directory-execute',{method:'POST',headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)},body});}
const result=()=>({contractVersion:'nexus.source-discovery-result.v1',discoveryRequestId:payload.discoveryRequestId,idempotencyKey:payload.idempotencyKey,subjectReference:payload.subjectReference,source:{verifiedUrl:payload.verifiedSourceUrl,finalUrl:payload.verifiedSourceUrl,observedAt:new Date(now).toISOString(),sourceHash:'abc'},crawl:{status:'COMPLETED',warnings:[],requestCount:2,pageCount:1,bytesRead:10,redirects:0,blockedCount:0,retryable:false},identityFacts:[],publicContacts:[],venueFacts:[],imageCandidates:[],eventCandidates:[],evidenceRefs:[]});

test('service flag routes the signed directory request through per-host batch budget accounting outside Vercel',async()=>{
 const saved={v:process.env.VERCEL_ENV,f:process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING};
 const run=async()=>{
  const store=new InMemoryNexusResultStore();let reserved=0,completed=0;
  const reserve=store.reserveBatchRequest!.bind(store),complete=store.completeBatchRequest!.bind(store);
  store.reserveBatchRequest=async(input)=>{reserved++;return reserve(input)};store.completeBatchRequest=async(input)=>{completed++;return complete(input)};
  const response=await handleContinuousDirectoryRequest(signed(),{policy,approvedPolicyHash:policyHash(policy),now:()=>now,ledger:{reserve:async()=>true,complete:async()=>{}},executor:{secret,store,executeSourceDiscovery:async()=>result()}});
  return {status:response.status,reserved,completed};
 };
 try{
  delete process.env.VERCEL_ENV;process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING='required';
  assert.deepEqual(await run(),{status:200,reserved:1,completed:1});
  delete process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING;
  assert.deepEqual(await run(),{status:200,reserved:0,completed:0});
 }finally{
  if(saved.v===undefined)delete process.env.VERCEL_ENV;else process.env.VERCEL_ENV=saved.v;
  if(saved.f===undefined)delete process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING;else process.env.AIRE_DIRECTORY_BUDGET_ACCOUNTING=saved.f;
 }
});
