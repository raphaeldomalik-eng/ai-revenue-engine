import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const pgliteModule=process.env.PGLITE_MODULE_PATH??path.resolve('../nexus-identity-work/node_modules/@electric-sql/pglite/dist/index.js');
const pglitePackage:string='@electric-sql/pglite';
const {PGlite}=process.env.PGLITE_MODULE_PATH?await import(pathToFileURL(pgliteModule).href):await import(pglitePackage).catch(()=>import(pathToFileURL(pgliteModule).href));

// Same Production-shaped lineage as resources-standing-governance-sql.test.ts, then the throughput control migration.
const hash='a'.repeat(64);
const policy={enabled:true,standing:true,validFrom:'2020-01-01',validUntil:null,quotaMode:'PER_RUN',paidProviderBudgetUsd:.05,publicationAllowed:false,productPublicationAllowed:false,outreachAllowed:false,maxVenuesPerRun:10,maxRequestsPerRun:140,maxVenuesPerDay:100,maxRequestsPerDay:1400,maxRequestsPerVenue:14,braveMaxRequestsPerRun:2,serperMaxRequestsPerRun:8,braveMonthlyBudgetUsd:10,providerLimits:{brave:{monthlyUsd:10,dailyRequests:50,reserveUsd:.5},serper:{allocationUsd:5,dailyRequests:100}},minHostDelayMs:1500,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,countries:['GB','ZA'],actions:['VERIFY_WEBSITE','ENRICH_VERIFIED_VENUE','DISCOVER_WEBSITE']};
const migration=(suffix:string)=>{const file=fs.readdirSync('supabase/migrations').find(n=>n.endsWith(suffix));assert(file,suffix);return fs.readFileSync('supabase/migrations/'+file,'utf8');};
const THROUGHPUT='_resources_provider_throughput_control.sql';

async function fixture({acceleration=true}={}){
 const db=new PGlite();
 await db.exec("create role anon;create role authenticated;create role service_role;create schema auth;create function auth.role() returns text language sql as $$select current_setting('request.jwt.claim.role',true)$$;select set_config('request.jwt.claim.role','service_role',false)");
 for(const suffix of ['_resources_directory_standing_policy.sql','_resources_directory_search_allowance.sql','_resources_directory_transient_search_cache.sql','_resources_provider_and_run_budgets.sql','_resources_directory_store_result_v2_and_run_queue_isolation.sql','_resources_brave_monthly_budget_ceiling.sql','_resources_standing_governance.sql','_resources_expired_grant_accounting.sql',...(acceleration?['_resources_initial_inventory_phase.sql','_resources_inventory_search_acceleration.sql']:[])])await db.exec(migration(suffix));
 await db.query('insert into public.nexus_directory_standing_policy(policy_id,policy_sha256,policy,enabled) values($1,$2,$3,true)',['p',hash,policy]);
 await db.exec("insert into public.nexus_directory_search_allowance(allowance_id,provider_id,policy_id,requires_run,allocated_micro_usd,price_per_request_micro_usd,max_requests,reserved_micro_usd,request_count,verified_at,expires_at,verification_ref,enabled) values('brave','brave-web-search','p',true,10000000,5000,2000,4050000,810,now()-interval '1 hour',now()+interval '1 year','verified dashboard',true),('serper','serper-google-search','p',true,5000000,1000,5000,1342000,1342,now()-interval '1 hour',now()+interval '1 year','verified dashboard',true)");
 const clock=async()=>(await db.query('select clock_timestamp()::text n')).rows[0].n as string;
 const month=(await clock()).slice(0,7);
 const observe=async(provider:string,extra:Record<string,unknown>={})=>(await db.query('select public.observe_directory_provider_balance($1,$2,$3,$4) r',['p',hash,provider,{verifiedAt:await clock(),verificationRef:'signed-in-dashboard-evidence',availableMicroUsd:provider==='brave-web-search'?5920000:46197000,ledgerReservedMicroUsd:provider==='brave-web-search'?4050000:1342000,ledgerRequestCount:provider==='brave-web-search'?810:1342,ledgerMonthReservedMicroUsd:0,providerMonth:month,providerMonthConsumedMicroUsd:provider==='brave-web-search'?4075000:0,...(provider==='brave-web-search'?{grantRemainingMicroUsd:0}:{}),...extra}])).rows[0].r;
 await observe('brave-web-search');await observe('serper-google-search');
 const policyBefore=(await db.query("select policy_sha256,policy from public.nexus_directory_standing_policy where policy_id='p'")).rows[0];
 const signatures=['public.reserve_directory_search(jsonb)','public.directory_provider_budget_state(text,timestamptz)','public.claim_directory_provider_alert(text,text,text,text,text,jsonb)','public.complete_directory_provider_alert(text,text,text,text,text,uuid)'];
 const definitions=async()=>Object.fromEntries(await Promise.all(signatures.map(async sig=>[sig,(await db.query('select md5(pg_get_functiondef($1::regprocedure)) h',[sig])).rows[0].h])));
 const definitionsBefore=await definitions();
 const sql=migration(THROUGHPUT);await db.exec(sql);await db.exec(sql);
 const open=async(remaining=0)=>acceleration
  ?(await db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',{snapshotSha256:'d'.repeat(64),total:1000,remaining,byCountry:{GB:remaining/2,ZA:remaining/2}}])).rows[0].r
  :(await db.query('select public.open_nexus_directory_run($1,$2,$3,10,140) r',['p',hash,'worker'])).rows[0].r;
 const reserve=async(runId:string,key:string,provider='serper-google-search')=>(await db.query('select public.reserve_directory_search($1) r',[{allowanceId:provider==='brave-web-search'?'brave':'serper',runId,querySha256:key.repeat(64),requestKey:'request-'+key,parameters:{provider}}])).rows[0].r;
 const state=async(provider:'brave'|'serper')=>(await db.query('select public.directory_provider_budget_state($1) r',[provider])).rows[0].r;
 // Receipts counted by the provider daily ceiling, backdated beyond the durable provider spacing.
 const fill=async(provider:'serper'|'brave',n:number)=>db.query(`insert into public.nexus_directory_search_receipt(query_sha256,allowance_id,request_key,parameters,reserved_micro_usd,state,reserved_at) select md5(n::text||$2)||md5($2||n::text),$2,$2||n,'{}',${provider==='serper'?1000:5000},'COMPLETED',clock_timestamp()-interval '5 seconds' from generate_series(1,$1) n`,[n,provider]);
 const enable=(provider:string,daily:number|null=null)=>db.query("insert into public.nexus_directory_provider_throughput(policy_id,provider_id,enabled,daily_limit,authorisation_ref,enabled_at) values('p',$1,true,$2,'OWNER 2026-12-13 balance-bounded throughput',now()) on conflict(policy_id,provider_id) do update set enabled=true,daily_limit=excluded.daily_limit,updated_at=now()",[provider,daily]);
 return {db,observe,open,reserve,state,fill,enable,clock,policyBefore,definitions,definitionsBefore};
}

test('throughput control is OFF by default: fixed daily ceilings and USD 5 Serper ceiling remain, policy hash unchanged',async()=>{
 const f=await fixture();try{
  const run=await f.open(0);assert.equal(run.executionPhase,'ONGOING_ENRICHMENT');await f.fill('serper',100);
  assert.equal((await f.reserve(run.runId,'a')).reason,'PROVIDER_DAILY_BUDGET');
  const s=await f.state('serper');assert.equal(s.internalCeilingMicroUsd,5000000);assert.equal(s.actualRemainingAllowanceMicroUsd,3658000);
  assert.equal(s.throughput.mode,'FIXED_DAILY_CEILING');assert.equal(s.throughput.dailyLimit,100);assert.equal(s.throughput.todayRequestCount,100);
  assert.deepEqual((await f.db.query("select policy_sha256,policy from public.nexus_directory_standing_policy where policy_id='p'")).rows[0],f.policyBefore);
  assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_provider_throughput')).rows[0].n,0);
  await assert.rejects(f.db.exec("insert into public.nexus_directory_provider_throughput(policy_id,provider_id,enabled) values('p','serper-google-search',true)"),/check/i,'enabling needs an authorisation reference');
  await assert.rejects(f.db.exec("insert into public.nexus_directory_provider_throughput(policy_id,provider_id,enabled,authorisation_ref,enabled_at) values('p','google-places',true,'owner approval ref',now())"),/check/i,'only the two governed search providers');
  const priv=(await f.db.query("select has_table_privilege('anon','public.nexus_directory_provider_throughput','select') t,has_function_privilege('authenticated','public.directory_provider_throughput_allows(text,text,bigint)','execute') a,has_function_privilege('anon','public.directory_provider_throughput_report(text,text,timestamptz)','execute') r")).rows[0];
  assert.deepEqual(priv,{t:false,a:false,r:false});
 }finally{await f.db.close();}
});

test('enabled Serper uses the allowance ceiling in every phase, with no internal daily ceiling, bounded by the observed balance',async()=>{
 const f=await fixture();try{
  await f.enable('serper-google-search');
  // Atlas raises the allowance to the authorised stock: journalled 1,342 + observed 46,197 remaining credits.
  await f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=47539000,max_requests=47539 where allowance_id='serper'");
  const s=await f.state('serper');assert.equal(s.internalCeilingMicroUsd,47539000);assert.equal(s.actualRemainingAllowanceMicroUsd,46197000);assert.equal(s.conservativeRemainingMicroUsd,46197000);assert.equal(s.remainingRequests,46197);
  assert.equal(s.throughput.mode,'BALANCE_BOUNDED');assert.equal(s.throughput.dailyLimit,null);assert.match(s.throughput.authorisationRef,/OWNER 2026-12-13/);
  const run=await f.open(0);assert.equal(run.executionPhase,'ONGOING_ENRICHMENT','recurring enrichment, not only the initial inventory');
  await f.fill('serper',500);
  assert.equal((await f.reserve(run.runId,'a')).state,'RESERVED','500 already today: no 100 ceiling');
  assert.equal((await f.state('serper')).throughput.todayRequestCount,501);
  // A ceiling above the provider balance is still bounded by the balance.
  await f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=50000000,max_requests=50000 where allowance_id='serper'");
  assert.equal((await f.state('serper')).conservativeRemainingMicroUsd,46197000-1000,'projected balance after the new ledger debt');
  // Never more than the USD 50 of Serper credit ever purchased.
  await assert.rejects(f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=50000001 where allowance_id='serper'"),/check/i);
  await assert.rejects(f.db.exec("update public.nexus_directory_search_allowance set max_requests=50001 where allowance_id='serper'"),/check/i);
  // Brave keeps its fixed ceiling unless separately enabled.
  assert.equal((await f.state('brave')).throughput.mode,'FIXED_DAILY_CEILING');
 }finally{await f.db.close();}
});

test('a bounded daily limit is a ceiling; rate limit, per-run cap and per-run spend cap still hold',async()=>{
 const f=await fixture();try{
  await f.enable('serper-google-search',103);
  await f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=47539000,max_requests=47539 where allowance_id='serper'");
  const run=await f.open(0);await f.fill('serper',101);
  assert.equal((await f.reserve(run.runId,'a')).state,'RESERVED');
  assert.equal((await f.reserve(run.runId,'b')).reason,'PROVIDER_RATE_LIMIT','durable provider spacing is unchanged');
  await f.db.exec("update public.nexus_directory_search_receipt set reserved_at=clock_timestamp()-interval '5 seconds'");
  assert.equal((await f.reserve(run.runId,'b')).state,'RESERVED');
  await f.db.exec("update public.nexus_directory_search_receipt set reserved_at=clock_timestamp()-interval '5 seconds'");
  assert.equal((await f.reserve(run.runId,'c')).reason,'PROVIDER_DAILY_BUDGET','103 reached');
  await f.enable('serper-google-search',null);
  await f.db.query("update public.nexus_directory_run set serper_requests=serper_max_requests where run_id=$1",[run.runId]);
  assert.equal((await f.reserve(run.runId,'d')).reason,'RUN_PROVIDER_BUDGET');
  await f.db.query("update public.nexus_directory_run set serper_requests=0 where run_id=$1",[run.runId]);
  await f.db.query("insert into public.nexus_directory_search_receipt(query_sha256,allowance_id,request_key,parameters,reserved_micro_usd,state,reserved_at) select md5('spend'||n)||md5(n||'spend'),'serper','spend'||n,jsonb_build_object('runId',$1::text),1000,'COMPLETED',clock_timestamp()-interval '5 seconds' from generate_series(1,50) n",[run.runId]);
  assert.equal((await f.reserve(run.runId,'d')).reason,'RUN_SEARCH_SPEND_BUDGET');
  assert.equal((await f.reserve(run.runId,'b')).reason,'IN_FLIGHT_OR_UNKNOWN','a known query is never bought twice');
 }finally{await f.db.close();}
});

test('exhaustion stops cleanly without a daily reason; a replenishing observation is detected and resumes admission',async()=>{
 const f=await fixture();try{
  await f.enable('serper-google-search');
  await f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=47539000,max_requests=47539 where allowance_id='serper'");
  const run=await f.open(0);
  assert.equal((await f.observe('serper-google-search',{availableMicroUsd:500})).state,'RECORDED');
  const denied=await f.reserve(run.runId,'a');assert.equal(denied.state,'DENIED');assert.equal(denied.reason,'ALLOCATION_EXHAUSTED');
  assert.equal((await f.state('serper')).currentStage,'blocked');
  assert.equal((await f.state('serper')).throughput.replenishedMicroUsd,0);
  await f.observe('serper-google-search',{availableMicroUsd:10000500});
  const s=await f.state('serper');assert.equal(s.throughput.replenishedMicroUsd,10000000);assert.ok(s.throughput.replenishmentObservedAt);
  assert.equal((await f.reserve(run.runId,'a')).state,'RESERVED');
  // Journalled spend between observations is not mistaken for replenishment.
  await f.observe('serper-google-search',{availableMicroUsd:9999500,ledgerReservedMicroUsd:1343000,ledgerRequestCount:1343});
  assert.equal((await f.state('serper')).throughput.replenishedMicroUsd,0);
  // The allowance ceiling still binds even when the balance is replenished beyond it.
  await f.db.exec("update public.nexus_directory_search_allowance set reserved_micro_usd=allocated_micro_usd-500 where allowance_id='serper'");
  await f.db.exec("update public.nexus_directory_search_receipt set reserved_at=clock_timestamp()-interval '5 seconds'");
  assert.equal((await f.reserve(run.runId,'b')).reason,'ALLOCATION_EXHAUSTED');
 }finally{await f.db.close();}
});

test('enabled Brave keeps its USD 10 monthly allowance, lifts the 50 daily ceiling, and the USD 0.50 account reserve still binds',async()=>{
 const f=await fixture();try{
  await f.enable('brave-web-search');
  await f.observe('brave-web-search',{availableMicroUsd:10000000,providerMonthConsumedMicroUsd:0});
  let b=await f.state('brave');assert.equal(b.internalCeilingMicroUsd,10000000);assert.equal(b.conservativeRemainingMicroUsd,9500000);assert.equal(b.remainingRequests,1900);
  await assert.rejects(f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=10000001 where allowance_id='brave'"),/check/i,'Brave stays at USD 10 per month');
  await f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=8000000,max_requests=1600 where allowance_id='brave'");
  b=await f.state('brave');assert.equal(b.internalCeilingMicroUsd,8000000,'the allowance sets the ceiling');assert.equal(b.conservativeRemainingMicroUsd,8000000);
  await f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=10000000,max_requests=2000 where allowance_id='brave'");
  const run=await f.open(0);await f.fill('brave',60);
  assert.equal((await f.reserve(run.runId,'a','brave-web-search')).state,'RESERVED','no 50 daily ceiling');
  await f.observe('brave-web-search',{availableMicroUsd:504999,ledgerReservedMicroUsd:4050000});
  await f.db.exec("update public.nexus_directory_search_receipt set reserved_at=clock_timestamp()-interval '5 seconds'");
  assert.equal((await f.reserve(run.runId,'b','brave-web-search')).reason,'PROVIDER_ACCOUNT_RESERVE');
 }finally{await f.db.close();}
});

test('disabling the row restores the fixed ceilings; Serper can claim exhaustion alerts; unknown providers cannot',async()=>{
 const f=await fixture();try{
  await f.enable('serper-google-search');const run=await f.open(0);await f.fill('serper',100);
  assert.equal((await f.reserve(run.runId,'a')).state,'RESERVED');
  await f.db.exec("update public.nexus_directory_provider_throughput set enabled=false,updated_at=now()");
  await f.db.exec("update public.nexus_directory_search_receipt set reserved_at=clock_timestamp()-interval '5 seconds'");
  assert.equal((await f.reserve(run.runId,'b')).reason,'PROVIDER_DAILY_BUDGET');
  assert.equal((await f.state('serper')).internalCeilingMicroUsd,5000000);
  const period=(await f.clock()).slice(0,7);
  const claim=(await f.db.query('select public.claim_directory_provider_alert($1,$2,$3,$4,$5,$6) r',['p',hash,'serper-google-search','blocked',period,{provider:'serper'}])).rows[0].r;assert.equal(claim.state,'CLAIMED');
  const done=(await f.db.query('select public.complete_directory_provider_alert($1,$2,$3,$4,$5,$6) r',['p',hash,'serper-google-search','blocked',period,'11111111-1111-4111-8111-111111111111'])).rows[0].r;assert.equal(done.state,'COMPLETED');
  assert.equal((await f.db.query('select public.claim_directory_provider_alert($1,$2,$3,$4,$5,$6) r',['p',hash,'google-places','blocked',period,{}])).rows[0].r.reason,'PROVIDER_NOT_ALERTABLE');
 }finally{await f.db.close();}
});

test('rollback refuses while Serper is above the old bound, then restores the reviewed definitions exactly',async()=>{
 const f=await fixture();try{
  const rollback=fs.readFileSync('release/rollback/resources-provider-throughput-rollback.sql','utf8');
  await f.enable('serper-google-search');
  await f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=47539000,max_requests=47539 where allowance_id='serper'");
  await assert.rejects(f.db.exec(rollback),/ROLLBACK_ALLOWANCE_ABOVE_PREVIOUS_BOUND/);
  await f.db.exec("update public.nexus_directory_search_allowance set allocated_micro_usd=5000000,max_requests=5000 where allowance_id='serper'");
  assert.notDeepEqual(await f.definitions(),f.definitionsBefore);
  await f.db.exec(rollback);
  assert.deepEqual(await f.definitions(),f.definitionsBefore,'every patched function is restored byte for byte');
  assert.equal((await f.db.query("select to_regclass('public.nexus_directory_provider_throughput') t")).rows[0].t,null);
  const run=await f.open(0);await f.fill('serper',100);assert.equal((await f.reserve(run.runId,'a')).reason,'PROVIDER_DAILY_BUDGET');
 }finally{await f.db.close();}
});

test('applies to the lineage without the inventory acceleration gate as well',async()=>{
 const f=await fixture({acceleration:false});try{
  const run=await f.open();assert.equal(run.state,'OPENED');await f.fill('serper',100);
  assert.equal((await f.reserve(run.runId,'a')).reason,'PROVIDER_DAILY_BUDGET');
  await f.enable('serper-google-search');assert.equal((await f.reserve(run.runId,'a')).state,'RESERVED');
 }finally{await f.db.close();}
});
