import test from 'node:test';
import assert from 'node:assert/strict';
import {visitMark} from '../src/nexus/source-discovery/crawl-disposition.ts';
import {policyHash,validateStandingPolicy,selectContinuousWork,runContinuousDirectoryTick} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
const now='2026-10-21T12:00:00Z';
const policy={policyId:'resources-continuous-v1',version:1,enabled:true,validFrom:'2026-10-21T00:00:00Z',validUntil:'2026-11-21T00:00:00Z',countries:['GB','ZA'],maxVenuesPerDay:1000,maxRequestsPerDay:14000,maxRequestsPerVenue:14,maxBatchVenues:26,paidProviderBudgetUsd:0,minHostDelayMs:1500,freshnessHours:720,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,publicationAllowed:false,outreachAllowed:false};
const item=(id='a')=>({queueId:id,country:'GB',identityKey:'canonical:'+id,verifiedSourceUrl:'https://'+id+'.example.org',verifiedAt:'2026-10-20T00:00:00Z',evidenceRef:'e:'+id,entityType:'VENUE',gaps:['PUBLIC_CONTACT'],ownership:'INTERNAL',status:'PENDING',attempts:0,requestBudget:14});
test('completion preserves a longer provider Retry-After over the default next-day backoff',async()=>{
 let completed:any;const future='2026-10-24T12:00:00Z';
 const r=await runContinuousDirectoryTick([item()],policy,policyHash(policy),{reserve:async()=>true,complete:async c=>{completed=c;}},async()=>({requestCount:1,costUsd:0,status:'FAILED',retryable:true,nextAttemptAt:future,failureCode:'HTTP_429_RATE_LIMIT'}),now);
 assert.equal(completed.nextAttemptAt,'2026-10-24T12:00:00.000Z');assert.equal(r.nextAttemptAt,completed.nextAttemptAt);assert.equal(completed.error,'HTTP_429_RATE_LIMIT');
});
test('a per-run policy permits 500 venues without daily quotas and binds reservations to the signed run',async()=>{
 const {maxVenuesPerDay:_venues,maxRequestsPerDay:_requests,...base}=policy;
 const p={...base,quotaMode:'PER_RUN' as const,maxVenuesPerRun:500,maxRequestsPerRun:2500,maxBatchVenues:500};
 assert.doesNotThrow(()=>validateStandingPolicy(p,policyHash(p),now));
 let runId='';await runContinuousDirectoryTick([{...item(),runId:'11111111-1111-4111-8111-111111111111'}],p,policyHash(p),{reserve:async r=>{runId=r.runId??'';return true;},complete:async()=>{}},async()=>({requestCount:1,costUsd:0,status:'COMPLETED'}),now);
 assert.equal(runId,'11111111-1111-4111-8111-111111111111');
 await assert.rejects(()=>runContinuousDirectoryTick([item()],p,policyHash(p),{reserve:async()=>true,complete:async()=>{}},async()=>({requestCount:1,costUsd:0,status:'COMPLETED'}),now),/RUN_ID_REQUIRED/);
});
test('policy hash and explicit activation are required',()=>{
 assert.throws(()=>validateStandingPolicy(policy,'wrong',now),/HASH/);
 assert.throws(()=>validateStandingPolicy({...policy,enabled:false},policyHash({...policy,enabled:false}),now),/INACTIVE/);
 assert.throws(()=>validateStandingPolicy({...policy,paidProviderBudgetUsd:1},policyHash({...policy,paidProviderBudgetUsd:1}),now),/SCOPE/);
});
test('selection reuses fresh evidence and quarantines genuine conflicts without manual review of ordinary gaps',()=>{
 const p=validateStandingPolicy(policy,policyHash(policy),now);
 const rows=[item('a'),{...item('b'),cacheObservedAt:now,cacheSatisfiedGaps:['PUBLIC_CONTACT']},{...item('c'),status:'BLOCKED'},{...item('d'),identityConflict:true},{...item('e'),verifiedAt:null},{...item('f'),gaps:[]}];
 const x=selectContinuousWork(rows,p,now);assert.deepEqual(x.selected.map(x=>x.queueId),['a']);assert.equal(x.reuseCache.length,1);assert.equal(x.quarantined.length,2);assert.equal(x.websiteResolution.length,1);
});
test('one host is selected per tick, backoff is honoured, and suppressed sources stay excluded',()=>{
 const p=validateStandingPolicy(policy,policyHash(policy),now);
 const x=selectContinuousWork([item('a'),{...item('b'),verifiedSourceUrl:item('a').verifiedSourceUrl},{...item('c'),nextAttemptAt:'2026-10-22T00:00:00Z'},{...item('d'),suppressed:true}],p,now);
 assert.equal(x.selected.length,1);assert.equal(x.deferred.length,2);assert.equal(x.quarantined.length,1);
});
test('durable reservation denial never calls executor; lost execution keeps reservation consumed',async()=>{
 let calls=0;const receipts:any[]=[];
 const result=await runContinuousDirectoryTick([item('a'),item('b')],policy,policyHash(policy),{reserve:async r=>r.queueId==='b',complete:async r=>{receipts.push(r)}},async()=>{calls++;throw Error('timeout')},now);
 assert.equal(calls,1);assert.equal(result.denied,1);assert.equal(receipts[0].state,'RETRYABLE');assert.equal(receipts[0].nextAttemptAt,'2026-10-22T12:00:00.000Z');assert.equal(result.actualHttpRequestsKnown,0);assert.equal(result.actualRequestsUnknown,1);
});
test('unsafe executor receipts stop the run and cannot claim zero cost',async()=>{
 const result=await runContinuousDirectoryTick([item('a'),item('b')],policy,policyHash(policy),{reserve:async()=>true,complete:async()=>{}},async()=>({requestCount:15,costUsd:0,status:'COMPLETED'}),now);
 assert.equal(result.stopped,'EXECUTOR_BUDGET_VIOLATION');assert.equal(result.executed,1);
});
test('fresh partial cache does not hide an outstanding email gap',()=>{
 const p=validateStandingPolicy(policy,policyHash(policy),now);
 const result=selectContinuousWork([{...item(),cacheObservedAt:now,cacheSatisfiedGaps:['IDENTITY']}],p,now);
 assert.equal(result.selected.length,1);assert.equal(result.reuseCache.length,0);
});

test('retryable partial results remain retryable rather than complete',async()=>{
 let state='';await runContinuousDirectoryTick([item()],policy,policyHash(policy),{reserve:async()=>true,complete:async r=>{state=r.state}},async()=>({requestCount:2,costUsd:0,status:'PARTIAL',retryable:true}),now);assert.equal(state,'RETRYABLE');
});
test('explicit permanent failure is quarantined',async()=>{
 let state='';await runContinuousDirectoryTick([item()],policy,policyHash(policy),{reserve:async()=>true,complete:async r=>{state=r.state}},async()=>({requestCount:2,costUsd:0,status:'FAILED',retryable:false}),now);assert.equal(state,'QUARANTINED');
});

test('unverified or blocked websites do not stop unrelated eligible work in the tick',async()=>{
 const rows=Array.from({length:7},(_,i)=>item('site'+i));
 const result=await runContinuousDirectoryTick(rows,policy,policyHash(policy),{reserve:async()=>true,complete:async()=>{}},async work=>({requestCount:2,costUsd:0,status:work.queueId==='site6'?'COMPLETED':'BLOCKED',retryable:false}),now);
 assert.equal(result.executed,7);assert.equal(result.stopped,null);
});

test('retry timing is returned from actual completions and durable denied work without executing early',async()=>{
 const next='2026-10-23T12:00:00.000Z';let calls=0;
 const denied=await runContinuousDirectoryTick([item()],policy,policyHash(policy),{reserve:async()=>false,nextEligibleAt:async()=>next,complete:async()=>{throw Error('MUST_NOT_COMPLETE')}},async()=>{calls++;throw Error('MUST_NOT_EXECUTE')},now);
 assert.equal(denied.nextAttemptAt,next);assert.equal(calls,0);
 const failed=await runContinuousDirectoryTick([{...item(),attempts:1}],policy,policyHash(policy),{reserve:async()=>true,complete:async r=>assert.equal(r.nextAttemptAt,next)},async()=>({requestCount:2,costUsd:0,status:'FAILED',retryable:true}),now);
 assert.equal(failed.nextAttemptAt,next);
});

test('terminal-history operational failure quarantines and stops the batch before another venue',async()=>{
 let calls=0;const receipts:any[]=[];
 const result=await runContinuousDirectoryTick([item('a'),item('b')],policy,policyHash(policy),{reserve:async()=>true,complete:async receipt=>{receipts.push(receipt)}},async()=>{calls++;return {requestCount:3,costUsd:0,status:'BLOCKED',retryable:false,failureCode:'TERMINAL_URL_HISTORY_WRITE_FAILED'}},now);
 assert.equal(calls,1);assert.equal(result.stopped,'TERMINAL_URL_HISTORY_WRITE_FAILED');assert.equal(result.actualHttpRequestsKnown,3);assert.equal(receipts[0].state,'QUARANTINED');assert.equal(receipts[0].nextAttemptAt,null);
});

test('a partial visit is kept as completed but marked incomplete, with its reason, and a full one is marked complete',async()=>{
 const mark=async(receipt:Record<string,unknown>)=>{let completed:any;await runContinuousDirectoryTick([item()],policy,policyHash(policy),{reserve:async()=>true,complete:async c=>{completed=c;}},async()=>({requestCount:2,costUsd:0,...receipt}) as any,now);return completed;};
 const partial=await mark({status:'PARTIAL',retryable:false,...visitMark({status:'PARTIAL',warnings:['Required HTML pages remain beyond the finite crawl budget.']})});
 assert.equal(partial.state,'COMPLETED');assert.equal(partial.incomplete,true);assert.equal(partial.crawlStatus,'PARTIAL');assert.equal(partial.incompleteReason,'PAGE_LIMIT');assert.equal(partial.nextAttemptAt,null,'a lasting partial is neither retried nor quarantined');
 const full=await mark({status:'COMPLETED',...visitMark({status:'COMPLETED',warnings:[]})});
 assert.equal(full.incomplete,false);assert.equal(full.crawlStatus,'COMPLETED');assert.equal('incompleteReason' in full,false);
 const temporary=await mark({status:'PARTIAL',retryable:true,...visitMark({status:'PARTIAL',warnings:['Candidate page unavailable: https://a.example.org/x: timed out']})});
 assert.equal(temporary.state,'RETRYABLE');assert.equal(temporary.incomplete,true);assert.equal(temporary.incompleteReason,'PAGE_UNAVAILABLE');
 const unmarked=await mark({status:'COMPLETED'});
 assert.equal('incomplete' in unmarked,false,'no crawl status is unknown, never complete');
});
test('the reason a visit is incomplete is read from what the crawl recorded, or is unknown',()=>{
 assert.equal(visitMark({status:'PARTIAL',unreadPages:['https://a.example.org/x'],warnings:['Required HTML pages remain beyond the finite crawl budget.']}).incompleteReason,'TIME_LIMIT');
 assert.equal(visitMark({status:'PARTIAL',warnings:['Required HTML pages remain beyond the finite crawl budget.','Required HTML source unavailable: https://a.example.org/x: 500']}).incompleteReason,'PAGE_UNAVAILABLE');
 assert.equal(visitMark({status:'PARTIAL',warnings:['Conflicting first-party address evidence requires review.']}).incompleteReason,'UNKNOWN');
 assert.equal(visitMark({status:'BLOCKED',warnings:[],disposition:{code:'ROBOTS_EXCLUDED'}}).incompleteReason,'ROBOTS_EXCLUDED');
 assert.deepEqual(visitMark(undefined),{});
});
