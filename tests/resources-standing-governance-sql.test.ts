import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const pgliteModule=process.env.PGLITE_MODULE_PATH??path.resolve('../nexus-identity-work/node_modules/@electric-sql/pglite/dist/index.js');
const pglitePackage:string='@electric-sql/pglite';
const {PGlite}=process.env.PGLITE_MODULE_PATH?await import(pathToFileURL(pgliteModule).href):await import(pglitePackage).catch(()=>import(pathToFileURL(pgliteModule).href));
const hash='a'.repeat(64);
const policy={enabled:true,standing:true,validFrom:'2020-01-01',validUntil:null,quotaMode:'PER_RUN',paidProviderBudgetUsd:.05,publicationAllowed:false,productPublicationAllowed:false,outreachAllowed:false,maxVenuesPerRun:10,maxRequestsPerRun:140,maxVenuesPerDay:100,maxRequestsPerDay:1400,maxRequestsPerVenue:14,braveMaxRequestsPerRun:2,serperMaxRequestsPerRun:8,braveMaxRequestsPerDay:50,serperMaxRequestsPerDay:100,braveMonthlyBudgetUsd:10,providerLimits:{brave:{monthlyUsd:10,dailyRequests:50,reserveUsd:.5},serper:{allocationUsd:5,dailyRequests:100}},minHostDelayMs:1500,maxAttempts:3,retryBackoffHours:24,stopAfterConsecutiveFailures:5,countries:['GB','ZA'],actions:['VERIFY_WEBSITE','ENRICH_VERIFIED_VENUE','DISCOVER_WEBSITE']};
async function setup({combinedConstraints=false}={}){
 const db=new PGlite();
 await db.exec("create role anon;create role authenticated;create role service_role;create schema auth;create function auth.role() returns text language sql as $$select current_setting('request.jwt.claim.role',true)$$;select set_config('request.jwt.claim.role','service_role',false)");
 const suffixes=['_resources_directory_standing_policy.sql','_resources_directory_search_allowance.sql','_resources_directory_transient_search_cache.sql','_resources_provider_and_run_budgets.sql','_resources_directory_store_result_v2_and_run_queue_isolation.sql','_resources_brave_monthly_budget_ceiling.sql','_resources_standing_governance.sql','_resources_expired_grant_accounting.sql'];
 for(const suffix of suffixes){const file=fs.readdirSync('supabase/migrations').find(n=>n.endsWith(suffix));assert(file);const sql=fs.readFileSync('supabase/migrations/'+file,'utf8');if(combinedConstraints&&suffix==='_resources_standing_governance.sql')await db.exec('alter table public.nexus_directory_search_allowance drop constraint nexus_directory_search_allowance_check1,drop constraint nexus_directory_search_allowance_check2,drop constraint nexus_directory_search_allowance_reserved_micro_usd_check,drop constraint nexus_directory_search_allowance_request_count_check,add constraint old_combined_credit check(reserved_micro_usd>=0 and reserved_micro_usd<=allocated_micro_usd),add constraint old_combined_count check(request_count>=0 and request_count<=max_requests)');try{await db.exec(sql);}catch(error){const e=error as {message:string;position?:string};const pos=Number(e.position);throw Error(file+': '+e.message+' near '+sql.slice(pos-100,pos+100));}}
 await db.query('insert into public.nexus_directory_standing_policy(policy_id,policy_sha256,policy,enabled) values($1,$2,$3,true)',['p',hash,policy]);
 await db.exec("insert into public.nexus_directory_search_allowance(allowance_id,provider_id,policy_id,requires_run,allocated_micro_usd,price_per_request_micro_usd,max_requests,reserved_micro_usd,request_count,verified_at,expires_at,verification_ref,enabled) values('brave','brave-web-search','p',true,10000000,5000,2000,4050000,810,now()-interval '1 hour',now()+interval '1 year','verified dashboard',true),('serper','serper-google-search','p',true,5000000,1000,5000,1342000,1342,now()-interval '1 hour',now()+interval '1 year','verified dashboard',true)");
 const now=(await db.query('select clock_timestamp()::text n')).rows[0].n;
 const month=now.slice(0,7);
 const observe=async(provider:string,extra:Record<string,unknown>={})=>(await db.query('select public.observe_directory_provider_balance($1,$2,$3,$4) r',['p',hash,provider,{verifiedAt:now,verificationRef:'signed-in-dashboard-evidence',availableMicroUsd:provider==='brave-web-search'?5920000:46197000,ledgerReservedMicroUsd:provider==='brave-web-search'?4050000:1342000,ledgerRequestCount:provider==='brave-web-search'?810:1342,ledgerMonthReservedMicroUsd:0,providerMonth:month,providerMonthConsumedMicroUsd:provider==='brave-web-search'?4075000:0,...(provider==='brave-web-search'?{grantRemainingMicroUsd:0}:{}),...extra}])).rows[0].r;
 await observe('brave-web-search');await observe('serper-google-search');
 const open=async()=>(await db.query('select public.open_nexus_directory_run($1,$2,$3,10,140) r',['p',hash,'worker'])).rows[0].r;
 const reserve=async(runId:string,key:string,provider='brave-web-search')=>(await db.query('select public.reserve_directory_search($1) r',[{allowanceId:provider==='brave-web-search'?'brave':'serper',runId,querySha256:key.repeat(64),requestKey:'request-'+key,parameters:{provider}}])).rows[0].r;
 const status=async()=>(await db.query('select public.read_directory_provider_budget_status($1,$2) r',['p',hash])).rows[0].r;
 return {db,observe,open,reserve,status,now,month};
}
test('standing policy requires bounded finance; balances preserve external baselines and provider stocks',async()=>{
 const f=await setup();try{
  const s=await f.status();const b=s.providers.find((p:any)=>p.providerId==='brave-web-search'),r=s.providers.find((p:any)=>p.providerId==='serper-google-search');
  assert.equal(b.currentMonthConsumptionMicroUsd,4075000);assert.equal(b.authoritativeBalanceMicroUsd,5920000);assert.equal(b.conservativeRemainingMicroUsd,5420000);assert.equal(r.actualRemainingAllowanceMicroUsd,3658000);
  assert.equal((await f.open()).state,'OPENED');
  assert.equal((await f.db.query('select public.policy_is_active($1) active',[{...policy,standing:false}])).rows[0].active,false);
  assert.equal((await f.db.query('select public.policy_is_active($1) active',[{...policy,paidProviderBudgetUsd:1}])).rows[0].active,false);
  assert.equal((await f.db.query('select public.policy_is_active($1) active',[{...policy,maxRequestsPerDay:null}])).rows[0].active,false);
  assert.equal((await f.db.query('select public.policy_is_active($1) active',[{...policy,publicationAllowed:true}])).rows[0].active,false);
  assert.equal(b.actualRemainingAllowanceMicroUsd,5925000);
  assert.equal(b.accountCreditBasisMicroUsd,9995000);assert.equal(b.providerRemainingFraction,5920000/9995000);
 }finally{await f.db.close();}
});
test('search reserves race safely, cache precedes budgets, provider scopes and durable spacing stay separate',async()=>{
 const f=await setup();try{
  const run=await f.open();const raced=await Promise.all([f.reserve(run.runId,'b'),f.reserve(run.runId,'b')]);assert.equal(raced.filter(r=>r.state==='RESERVED').length,1);
  assert.equal((await f.reserve(run.runId,'c')).reason,'PROVIDER_RATE_LIMIT');
  assert.equal((await f.reserve(run.runId,'d','serper-google-search')).state,'RESERVED');
  await f.db.query('select public.complete_directory_search($1,$2,$3,$4)',['b'.repeat(64),'request-b',[],{}]);
  await f.db.exec("update public.nexus_directory_search_allowance set enabled=false where allowance_id='brave'");assert.equal((await f.reserve(run.runId,'b')).state,'CACHED');
  const s=await f.status();assert.equal(s.providers.find((p:any)=>p.providerId==='brave-web-search').currentMonthConsumptionMicroUsd,4080000);
  assert.equal((await f.db.query("select request_count from public.nexus_directory_search_allowance where allowance_id='brave'")).rows[0].request_count,811);
 }finally{await f.db.close();}
});
test('account reserve, run spending cap and daily provider cap fail closed without deleting usage',async()=>{
 const f=await setup();try{
  const run=await f.open();await f.observe('brave-web-search',{availableMicroUsd:504999});assert.equal((await f.reserve(run.runId,'b')).reason,'PROVIDER_ACCOUNT_RESERVE');
  await f.db.exec("update public.nexus_directory_search_allowance set provider_account_snapshot=jsonb_set(provider_account_snapshot,'{availableMicroUsd}','5920000') where allowance_id='brave'; update public.nexus_directory_run set brave_requests=2 where run_id='"+run.runId+"'");
  assert.equal((await f.reserve(run.runId,'c')).reason,'RUN_PROVIDER_BUDGET');
  await f.db.query('insert into public.nexus_directory_search_receipt(query_sha256,allowance_id,request_key,parameters,reserved_micro_usd) select lpad(n::text,64,\'0\'),\'serper\',n::text,jsonb_build_object(\'runId\',$1::text),1000 from generate_series(1,51) n',[run.runId]);
  assert.equal((await f.reserve(run.runId,'d','serper-google-search')).reason,'RUN_SEARCH_SPEND_BUDGET');
  assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_search_receipt')).rows[0].n,51);
 }finally{await f.db.close();}
});
test('month rollover removes expired free credit without minting new allowance or resetting lifetime counters',async()=>{
 const f=await setup();try{
  const expiry=new Date(Date.now()+3600000).toISOString();await f.observe('brave-web-search',{grantRemainingMicroUsd:5920000,grantExpiresAt:expiry});
  const n=new Date();const future=new Date(Date.UTC(n.getUTCFullYear(),n.getUTCMonth()+1,2)).toISOString();
  const next=(await f.db.query('select public.directory_provider_budget_state($1,$2::timestamptz) r',['brave',future])).rows[0].r;
  assert.equal(next.projectedBalanceMicroUsd,0);assert.equal(next.currentStage,'blocked');
  assert.equal(next.currentMonthConsumptionMicroUsd,0);
  const row=(await f.db.query("select request_count,reserved_micro_usd,jsonb_array_length(provider_account_history)::int observations from public.nexus_directory_search_allowance where allowance_id='brave'")).rows[0];assert.equal(row.request_count,810);assert.equal(row.reserved_micro_usd,4050000);assert.equal(row.observations,2);
 }finally{await f.db.close();}
});
test('provider daily limits and Brave monthly limit are independent of lifetime counters and do not refund failures',async()=>{
 const f=await setup();try{
  const run=await f.open();
  await f.db.query("insert into public.nexus_directory_search_receipt(query_sha256,allowance_id,request_key,parameters,reserved_micro_usd,state,reserved_at) select lpad(n::text,64,'0'),'brave',n::text,'{}',5000,'FAILED',clock_timestamp()-interval '2 seconds' from generate_series(1,50) n");
  assert.equal((await f.reserve(run.runId,'b')).reason,'PROVIDER_DAILY_BUDGET');
  await f.observe('brave-web-search',{providerMonthConsumedMicroUsd:10000000,ledgerMonthReservedMicroUsd:250000});assert.equal((await f.reserve(run.runId,'c')).reason,'ALLOCATION_EXHAUSTED');
  assert.equal((await f.reserve(run.runId,'d','serper-google-search')).state,'RESERVED');
  await f.db.exec("update public.nexus_directory_search_allowance set request_count=2500,reserved_micro_usd=12500000 where allowance_id='brave'");
  assert.equal((await f.db.query("select request_count from public.nexus_directory_search_allowance where allowance_id='brave'")).rows[0].request_count,2500);
  await assert.rejects(f.db.exec("update public.nexus_directory_search_allowance set request_count=5001 where allowance_id='serper'"),/directory_provider_lifetime_calls/);
 }finally{await f.db.close();}
});
test('alerts use true account/internal fractions at 25 and 10 percent while blocked retains the reserve guard',async()=>{
 const f=await setup();try{
  const state=async(availableMicroUsd:number,providerMonthConsumedMicroUsd=4075000)=>{
   await f.observe('brave-web-search',{availableMicroUsd,providerMonthConsumedMicroUsd,accountCreditBasisMicroUsd:10000000});
   return (await f.status()).providers.find((p:any)=>p.providerId==='brave-web-search');
  };
  const thirty=await state(3000000);assert.equal(thirty.currentStage,'healthy');assert.equal(thirty.conservativeRemainingMicroUsd,2500000);assert.equal(thirty.providerRemainingFraction,.3);
  assert.equal((await state(2500000)).currentStage,'25_percent');assert.equal((await state(1500000)).currentStage,'25_percent');assert.equal((await state(1000000)).currentStage,'10_percent');
  assert.equal((await state(504999)).currentStage,'blocked');
  const internal=await state(4000000,9000000);assert.equal(internal.currentStage,'10_percent');assert.equal(internal.internalRemainingFraction,.1);
  await assert.rejects(f.observe('brave-web-search',{accountCreditBasisMicroUsd:0}),/OBSERVATION_INVALID/);
 }finally{await f.db.close();}
});
test('combined legacy bounds permit Brave month rollover without relaxing Serper stock or nonnegative history',async()=>{
 const f=await setup({combinedConstraints:true});try{
  await f.db.exec("update public.nexus_directory_search_allowance set request_count=2500,reserved_micro_usd=12500000 where allowance_id='brave'");
  const r=(await f.db.query("select request_count,reserved_micro_usd,jsonb_array_length(provider_account_history)::int history from public.nexus_directory_search_allowance where allowance_id='brave'")).rows[0];assert.equal(r.request_count,2500);assert.equal(r.reserved_micro_usd,12500000);assert.equal(r.history,1);
  const now=new Date();const nextMonth=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+1,2)).toISOString();
  const month=(await f.db.query('select public.directory_provider_budget_state($1,$2) r',['brave',nextMonth])).rows[0].r;assert.equal(month.currentMonthConsumptionMicroUsd,0);assert.equal(month.actualRemainingAllowanceMicroUsd,10000000);assert.equal(month.lifetimeRequestCount,2500);assert.equal(month.projectedBalanceMicroUsd,0);
  await assert.rejects(f.db.exec("update public.nexus_directory_search_allowance set request_count=5001 where allowance_id='serper'"),/directory_provider_lifetime_calls/);
  await assert.rejects(f.db.exec("update public.nexus_directory_search_allowance set reserved_micro_usd=5000001 where allowance_id='serper'"),/directory_provider_lifetime_credit/);
  await assert.rejects(f.db.exec("update public.nexus_directory_search_allowance set request_count=-1 where allowance_id='brave'"),/directory_provider_lifetime_calls/);
  await assert.rejects(f.db.exec("update public.nexus_directory_search_allowance set reserved_micro_usd=-1 where allowance_id='brave'"),/directory_provider_lifetime_credit/);
 }finally{await f.db.close();}
});
test('nested provider financial/day limits govern smaller scopes before legacy flat fallbacks',async()=>{
 const f=await setup();try{
  const bounded={...policy,providerLimits:{brave:{monthlyUsd:6,dailyRequests:1,reserveUsd:.75},serper:{allocationUsd:2,dailyRequests:1}}};
  await f.db.query('update public.nexus_directory_standing_policy set policy=$1 where policy_id=$2',[bounded,'p']);
  const s=await f.status();assert.equal(s.providers.find((p:any)=>p.providerId==='brave-web-search').actualRemainingAllowanceMicroUsd,1925000);assert.equal(s.providers.find((p:any)=>p.providerId==='serper-google-search').actualRemainingAllowanceMicroUsd,658000);
  const run=await f.open();
  await f.db.exec("insert into public.nexus_directory_search_receipt(query_sha256,allowance_id,request_key,parameters,reserved_micro_usd,state,reserved_at) values(repeat('1',64),'brave','old-brave','{}',5000,'FAILED',clock_timestamp()-interval '2 seconds'),(repeat('2',64),'serper','old-serper','{}',1000,'FAILED',clock_timestamp()-interval '2 seconds')");
  assert.equal((await f.reserve(run.runId,'b')).reason,'PROVIDER_DAILY_BUDGET');assert.equal((await f.reserve(run.runId,'c','serper-google-search')).reason,'PROVIDER_DAILY_BUDGET');
 }finally{await f.db.close();}
});
test('observations are service-only, policy/provider scoped, monotonic and preserve Serper actual credit expiry',async()=>{
 const f=await setup();try{
  const expired=(await f.db.query('select public.observe_directory_provider_balance($1,$2,$3,$4) r',['p','b'.repeat(64),'brave-web-search',{}])).rows[0].r;assert.equal(expired.reason,'POLICY_SCOPE');
  await assert.rejects(f.observe('brave-web-search',{verifiedAt:'2020-01-01'}),/OBSERVATION_SCOPE/);
  await assert.rejects(f.observe('brave-web-search',{grantRemainingMicroUsd:undefined}),/GRANT_INVALID/);
  await assert.rejects(f.observe('brave-web-search',{grantRemainingMicroUsd:1}),/GRANT_INVALID/);
  await f.observe('serper-google-search',{creditExpiresAt:'2027-04-03T00:00:00Z'});
  const state=(await f.db.query('select public.directory_provider_budget_state($1,$2) r',['serper','2027-04-04T00:00:00Z'])).rows[0].r;
  assert.equal(state.currentStage,'blocked');assert.equal(state.reason,'ALLOWANCE_INACTIVE');assert.match(state.expiresAt,/2027-04-03/);
  const permissions=(await f.db.query("select has_function_privilege('authenticated','public.observe_directory_provider_balance(text,text,text,jsonb)','execute') allowed")).rows[0];assert.equal(permissions.allowed,false);
 }finally{await f.db.close();}
});
test('standing crawl reservations still enforce daily budget and queue-specific identity protections',async()=>{
 const f=await setup();try{
  const run=await f.open();const day=new Date().toISOString().slice(0,10);
  await f.db.query('insert into public.nexus_directory_daily_budget values($1,$2,100,1400)',['p',day]);
  const r=(await f.db.query('select public.reserve_nexus_directory_run_work($1) r',[{policyId:'p',policySha256:hash,runId:run.runId,day,host:'example.test',identityKey:'l:1',queueId:'q:1',reservationKey:'c'.repeat(64),country:'GB',action:'VERIFY_WEBSITE',requestBudget:6}])).rows[0].r;
  assert.equal(r.reason,'DAILY_BUDGET');assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_work_receipt')).rows[0].n,0);
 }finally{await f.db.close();}
});
test('first standing cycle counts earlier same-day PER_RUN crawl receipts and preserves their history',async()=>{
 const f=await setup();try{
  const run=await f.open();const day=new Date().toISOString().slice(0,10);
  await f.db.query("insert into public.nexus_directory_work_receipt(reservation_key,policy_id,day,queue_id,identity_key,host,country,reserved_requests,state) select lpad(n::text,64,'0'),'p',$1,'old-q:'||n,'old-i:'||n,'old.example','GB',14,'COMPLETED' from generate_series(1,100) n",[day]);
  const result=(await f.db.query('select public.reserve_nexus_directory_run_work($1) r',[{policyId:'p',policySha256:hash,runId:run.runId,day,host:'new.example',identityKey:'new:1',queueId:'new:1',reservationKey:'f'.repeat(64),country:'GB',action:'ENRICH_VERIFIED_VENUE',requestBudget:14}])).rows[0].r;
  assert.equal(result.reason,'DAILY_BUDGET');assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_work_receipt')).rows[0].n,100);
  const budget=(await f.db.query('select reserved_venues,reserved_requests from public.nexus_directory_daily_budget')).rows[0];assert.equal(budget.reserved_venues,100);assert.equal(budget.reserved_requests,1400);
 }finally{await f.db.close();}
});
test('Brave alerts claim once per stage/period, retry with original ID and keep queue acknowledgment durable',async()=>{
 const f=await setup();try{
  const claim=async(provider='brave-web-search')=>(await f.db.query('select public.claim_directory_provider_alert($1,$2,$3,$4,$5,$6) r',['p',hash,provider,'25_percent',f.month,{reason:'budget threshold'}])).rows[0].r;
  const a=await claim();assert.equal(a.state,'CLAIMED');assert.equal((await claim()).state,'INFLIGHT');
  await f.db.query('select public.complete_directory_provider_alert($1,$2,$3,$4,$5,$6)',['p',hash,'brave-web-search','25_percent',f.month,null]);const retry=await claim();assert.equal(retry.idempotencyKey,a.idempotencyKey);
  const queue='11111111-1111-4111-8111-111111111111';await f.db.query('select public.complete_directory_provider_alert($1,$2,$3,$4,$5,$6)',['p',hash,'brave-web-search','25_percent',f.month,queue]);assert.equal((await claim()).state,'REUSED');assert.equal((await claim('serper-google-search')).reason,'PROVIDER_NOT_ALERTABLE');
  await f.db.exec("select set_config('request.jwt.claim.role','authenticated',false)");await assert.rejects(f.status(),/SERVICE_ROLE_REQUIRED/);
 }finally{await f.db.close();}
});

test('post-expiry searches spend purchased credit and cannot shrink the already expired grant',async()=>{
 const f=await setup();try{
  const base=Date.parse(f.now),expiry=new Date(base+60000).toISOString();
  await f.observe('brave-web-search',{grantRemainingMicroUsd:920000,grantExpiresAt:expiry});
  await f.db.query("insert into public.nexus_directory_search_receipt(query_sha256,allowance_id,request_key,parameters,reserved_micro_usd,state,reserved_at) values($1,'brave','before','{}',5000,'COMPLETED',$2),($3,'brave','after','{}',5000,'COMPLETED',$4)",['a'.repeat(64),new Date(base+30000).toISOString(),'b'.repeat(64),new Date(base+90000).toISOString()]);
  await f.db.exec("update public.nexus_directory_search_allowance set request_count=request_count+2,reserved_micro_usd=reserved_micro_usd+10000 where allowance_id='brave'");
  const read=async(at:number)=>(await f.db.query('select public.directory_provider_budget_state($1,$2) r',['brave',new Date(at).toISOString()])).rows[0].r;
  const first=await read(base+120000);assert.equal(first.expiredGrantMicroUsd,915000);assert.equal(first.projectedBalanceMicroUsd,4995000);
  await f.db.query("insert into public.nexus_directory_search_receipt(query_sha256,allowance_id,request_key,parameters,reserved_micro_usd,state,reserved_at) values($1,'brave','after-again','{}',5000,'FAILED',$2)",['c'.repeat(64),new Date(base+150000).toISOString()]);
  await f.db.exec("update public.nexus_directory_search_allowance set request_count=request_count+1,reserved_micro_usd=reserved_micro_usd+5000 where allowance_id='brave'");
  const second=await read(base+180000);assert.equal(second.expiredGrantMicroUsd,915000);assert.equal(second.projectedBalanceMicroUsd,4990000);assert.equal(second.lifetimeRequestCount,813);assert.equal(second.lifetimeReservedMicroUsd,4065000);
  assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_search_receipt')).rows[0].n,3);
 }finally{await f.db.close();}
});
test('expired-grant projection retains the hard reserve and does not forgive unjournalled debt',async()=>{
 const f=await setup();try{
  const expiry=new Date(Date.parse(f.now)+60000).toISOString(),after=new Date(Date.parse(f.now)+120000).toISOString();
  await f.observe('brave-web-search',{availableMicroUsd:1010000,grantRemainingMicroUsd:500000,grantExpiresAt:expiry});
  await f.db.exec("update public.nexus_directory_search_allowance set request_count=request_count+3,reserved_micro_usd=reserved_micro_usd+15000 where allowance_id='brave'");
  const state=(await f.db.query('select public.directory_provider_budget_state($1,$2) r',['brave',after])).rows[0].r;
  assert.equal(state.projectedBalanceMicroUsd,495000);assert.equal(state.expiredGrantMicroUsd,500000);assert.equal(state.reason,'PROVIDER_ACCOUNT_RESERVE');assert.equal(state.remainingRequests,0);
 }finally{await f.db.close();}
});

test('initial inventory bypasses only the business venue cap, transitions once, and retains HTTP and legacy counters',async()=>{
 const f=await setup();try{const file=fs.readdirSync('supabase/migrations').find(n=>n.endsWith('_resources_initial_inventory_phase.sql'));if(file)await f.db.exec(fs.readFileSync('supabase/migrations/'+file,'utf8'));const inventory={snapshotSha256:'d'.repeat(64),total:102,remaining:2,byCountry:{GB:1,ZA:1}};const day=new Date().toISOString().slice(0,10);await f.db.query('insert into public.nexus_directory_daily_budget values($1,$2,100,888)',['p',day]);const run=file?(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',inventory])).rows[0].r:await f.open();
 const reserve=async(key:string,runId=run.runId)=>(await f.db.query('select public.reserve_nexus_directory_run_work($1) r',[{policyId:'p',policySha256:hash,runId,day,host:key+'.example',identityKey:key,queueId:key,reservationKey:key.repeat(64),country:'GB',action:'VERIFY_WEBSITE',requestBudget:14}])).rows[0].r;
 assert.equal((await reserve('e')).state,'RESERVED');assert.equal((await f.db.query('select reserved_venues from public.nexus_directory_daily_budget')).rows[0].reserved_venues,101);await f.db.exec('update public.nexus_directory_daily_budget set reserved_requests=1400');assert.equal((await reserve('f')).reason,'DAILY_REQUEST_BUDGET');await f.db.exec("update public.nexus_directory_work_receipt set state='COMPLETED';update public.nexus_directory_run set state='COMPLETED';update public.nexus_directory_daily_budget set reserved_requests=902");
 const ongoing=(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',{...inventory,remaining:0,byCountry:{GB:0,ZA:0}}])).rows[0].r;assert.equal(ongoing.executionPhase,'ONGOING_ENRICHMENT');assert.equal((await reserve('a',ongoing.runId)).state,'RESERVED');await f.db.exec("update public.nexus_directory_work_receipt set state='COMPLETED';update public.nexus_directory_run set state='COMPLETED'");const reopen=(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',inventory])).rows[0].r;assert.equal(reopen.reason,'INVENTORY_ALREADY_COMPLETED');
 }finally{await f.db.close();}
});

test('ongoing phase admits one hundred recurring venues, stops the next, and preserves opening inventory receipts',async()=>{const f=await setup();try{const file=fs.readdirSync('supabase/migrations').find(n=>n.endsWith('_resources_initial_inventory_phase.sql'))!;await f.db.exec(fs.readFileSync('supabase/migrations/'+file,'utf8'));await f.db.query('update public.nexus_directory_standing_policy set policy=$1 where policy_id=$2',[{...policy,productPublicationAllowed:true},'p']);const inventory={snapshotSha256:'e'.repeat(64),total:100,remaining:0,byCountry:{GB:0,ZA:0}},day=new Date().toISOString().slice(0,10);let run:any;for(let n=0;n<101;n++){if(n%10===0){if(run){await f.db.query("update public.nexus_directory_work_receipt set state='COMPLETED' where run_id=$1",[run.runId]);const closed=(await f.db.query('select public.finish_nexus_directory_run($1,$2,$3,$4,$5) r',[run.runId,'worker',{productiveJobs:10},'p',hash])).rows[0].r;assert.equal(closed.state,'COMPLETED');const saved=(await f.db.query('select receipt from public.nexus_directory_run where run_id=$1',[run.runId])).rows[0].receipt;assert.equal(saved.initialInventory.snapshotSha256,inventory.snapshotSha256);}run=(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',inventory])).rows[0].r;}const result=(await f.db.query('select public.reserve_nexus_directory_run_work($1) r',[{policyId:'p',policySha256:hash,runId:run.runId,day,host:'v'+n+'.example',identityKey:'v'+n,queueId:'q'+n,reservationKey:n.toString(16).padStart(64,'0'),country:n%2?'GB':'ZA',action:'VERIFY_WEBSITE',requestBudget:1}])).rows[0].r;assert.equal(result.state,n<100?'RESERVED':'DENIED');if(n===100)assert.equal(result.reason,'DAILY_VENUE_BUDGET');}assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_work_receipt')).rows[0].n,100);assert.equal((await f.db.query('select reserved_requests from public.nexus_directory_daily_budget')).rows[0].reserved_requests,100);assert.equal((await f.status()).providers.length,2);}finally{await f.db.close();}});

async function accelerationFixture(){
 const f=await setup(),files=fs.readdirSync('supabase/migrations');
 await f.db.exec(fs.readFileSync('supabase/migrations/'+files.find(n=>n.endsWith('_resources_initial_inventory_phase.sql'))!,'utf8'));
 const migration=fs.readFileSync('supabase/migrations/'+files.find(n=>n.endsWith('_resources_inventory_search_acceleration.sql'))!,'utf8');await f.db.exec(migration);await f.db.exec(migration);
 const policyHashBefore=(await f.db.query("select policy_sha256,policy from public.nexus_directory_standing_policy where policy_id='p'")).rows[0];
 const open=async(remaining=500)=>(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',{snapshotSha256:'d'.repeat(64),total:1000,remaining,byCountry:{GB:remaining/2,ZA:remaining/2}}])).rows[0].r;
 // The daily counter is the provider's receipts since UTC midnight; earlier spacing is satisfied by backdating.
 const fill=async(provider:'serper'|'brave',n:number)=>f.db.query(`insert into public.nexus_directory_search_receipt(query_sha256,allowance_id,request_key,parameters,reserved_micro_usd,state,reserved_at) select md5(n::text||$2)||md5($2||n::text),$2,$2||n,'{}',${provider==='serper'?1000:5000},'COMPLETED',clock_timestamp()-interval '2 seconds' from generate_series(1,$1) n`,[n,provider]);
 const accel=(sql:string)=>f.db.exec(sql);
 return {...f,open,fill,accel,policyHashBefore};
}
test('inventory acceleration is OFF by default and changes neither the policy nor its hash',async()=>{
 const f=await accelerationFixture();try{
  const run=await f.open();assert.equal(run.executionPhase,'INITIAL_INVENTORY');await f.fill('serper',100);
  assert.equal((await f.reserve(run.runId,'d','serper-google-search')).reason,'PROVIDER_DAILY_BUDGET','the existing ceiling holds until the control row is enabled');
  const after=(await f.db.query("select policy_sha256,policy from public.nexus_directory_standing_policy where policy_id='p'")).rows[0];assert.deepEqual(after,f.policyHashBefore);
  assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_inventory_acceleration')).rows[0].n,0);
  assert.equal((await f.db.query("select has_function_privilege('anon','public.directory_inventory_acceleration_allows(text,text,text,bigint)','execute') a,has_table_privilege('authenticated','public.nexus_directory_inventory_acceleration','select') t")).rows[0].a,false);
  await assert.rejects(f.accel("insert into public.nexus_directory_inventory_acceleration(policy_id,enabled) values('p',true)"),/check/i,'enabling needs an authorisation reference');
 }finally{await f.db.close();}
});
test('an enabled initial-inventory row lifts only the daily ceiling; bounded and unbounded windows both work',async()=>{
 const f=await accelerationFixture();try{
  const run=await f.open();await f.fill('serper',100);
  await f.accel("insert into public.nexus_directory_inventory_acceleration(policy_id,enabled,serper_daily_limit,brave_daily_limit,authorisation_ref,enabled_at) values('p',true,102,null,'owner-approval-2026-11-11 bounded acceptance window',now())");
  assert.equal((await f.reserve(run.runId,'d','serper-google-search')).state,'RESERVED','a bounded window admits up to its own limit');
  await f.db.exec("update public.nexus_directory_run set serper_requests=0");
  assert.equal((await f.reserve(run.runId,'e','serper-google-search')).reason,'PROVIDER_RATE_LIMIT','spacing between provider searches is still enforced');
  await f.db.exec("update public.nexus_directory_search_receipt set reserved_at=clock_timestamp()-interval '5 seconds'");
  assert.equal((await f.reserve(run.runId,'e','serper-google-search')).state,'RESERVED');
  await f.db.exec("update public.nexus_directory_search_receipt set reserved_at=clock_timestamp()-interval '5 seconds';update public.nexus_directory_run set serper_requests=0");
  assert.equal((await f.reserve(run.runId,'f','serper-google-search')).reason,'PROVIDER_DAILY_BUDGET','the bounded limit is a ceiling');
  await f.accel("update public.nexus_directory_inventory_acceleration set serper_daily_limit=null,updated_at=now() where policy_id='p'");
  assert.equal((await f.reserve(run.runId,'f','serper-google-search')).state,'RESERVED','no internal daily ceiling when the limit is null');
  assert.equal((await f.db.query("select policy_sha256 from public.nexus_directory_standing_policy where policy_id='p'")).rows[0].policy_sha256,f.policyHashBefore.policy_sha256);
 }finally{await f.db.close();}
});
test('acceleration never bypasses the per-run cap, spend cap, account balance or the recurring phase',async()=>{
 const f=await accelerationFixture();try{
  await f.accel("insert into public.nexus_directory_inventory_acceleration(policy_id,enabled,authorisation_ref,enabled_at) values('p',true,'owner-approval-2026-11-11 unbounded initial inventory',now())");
  const run=await f.open();await f.fill('serper',500);
  await f.db.exec("update public.nexus_directory_search_receipt set reserved_at=clock_timestamp()-interval '5 seconds'");
  await f.db.exec("update public.nexus_directory_run set serper_requests=serper_max_requests where run_id='"+run.runId+"'");
  assert.equal((await f.reserve(run.runId,'d','serper-google-search')).reason,'RUN_PROVIDER_BUDGET','per-run provider cap stays');
  await f.db.exec("update public.nexus_directory_run set serper_requests=0 where run_id='"+run.runId+"'");
  await f.db.query("update public.nexus_directory_search_allowance set reserved_micro_usd=allocated_micro_usd-500 where allowance_id='serper'");
  const exhausted=await f.reserve(run.runId,'f','serper-google-search');assert.equal(exhausted.state,'DENIED','a nearly exhausted allocation is never exceeded');assert.notEqual(exhausted.reason,'PROVIDER_DAILY_BUDGET');
  await f.db.exec("update public.nexus_directory_search_allowance set reserved_micro_usd=1342000 where allowance_id='serper'");
  await f.db.exec("update public.nexus_directory_run set state='COMPLETED'");
  const recurring=await f.open(0);assert.equal(recurring.executionPhase,'ONGOING_ENRICHMENT');
  assert.equal((await f.reserve(recurring.runId,'1','serper-google-search')).reason,'PROVIDER_DAILY_BUDGET','recurring enrichment keeps its daily provider ceiling');
 }finally{await f.db.close();}
});

async function httpAccountingFixture(){
 const f=await setup(),files=fs.readdirSync('supabase/migrations');
 await f.db.exec(fs.readFileSync('supabase/migrations/'+files.find(n=>n.endsWith('_resources_initial_inventory_phase.sql'))!,'utf8'));
 const migration=fs.readFileSync('supabase/migrations/'+files.find(n=>n.endsWith('_resources_confirmed_http_accounting.sql'))!,'utf8');await f.db.exec(migration);await f.db.exec(migration);
 const day=new Date().toISOString().slice(0,10),inventory={snapshotSha256:'f'.repeat(64),total:1000,remaining:500,byCountry:{GB:250,ZA:250}};
 await f.db.query('insert into public.nexus_directory_daily_budget values($1,$2,100,1398)',['p',day]);
 await f.db.query("insert into public.nexus_directory_work_receipt(reservation_key,policy_id,day,queue_id,identity_key,host,country,reserved_requests,state,request_count,cost_usd,completed_at) select lpad(n::text,64,'0'),'p',$1,'old-q'||n,'old-v'||n,'old'||n||'.example','GB',case when n=100 then 12 else 14 end,'COMPLETED',2,0,now()-interval '1 hour' from generate_series(1,100)n",[day]);
 const open=async()=>(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',inventory])).rows[0].r;
 return {...f,day,open,reserveWork:async(runId:string,key:string,budget=14)=>(await f.db.query('select public.reserve_nexus_directory_run_work($1) r',[{policyId:'p',policySha256:hash,runId,day,host:key+'.example',identityKey:key,queueId:key,reservationKey:key.repeat(64),country:'ZA',action:'ENRICH_VERIFIED_VENUE',requestBudget:budget}])).rows[0].r};
}

test('initial clearance ignores only daily business HTTP volume; recurring, per-run, host and provider guards remain',async()=>{
 const f=await httpAccountingFixture();try{
 const beforeFinance=(await f.status()).providers;
 await f.db.exec('update public.nexus_directory_daily_budget set reserved_requests=5000');
 const before=(await f.open());assert.equal(before.websiteCapacity.available,false);await f.db.exec("update public.nexus_directory_run set state='COMPLETED'");
 // Apply the already released dated exception first, then its phase correction.
 await f.db.exec(fs.readFileSync('supabase/migrations/20261102160000_resources_one_time_http_allowance.sql','utf8'));
 const migration=fs.readFileSync('supabase/migrations/20261102162000_resources_initial_http_clearance.sql','utf8');await f.db.exec(migration);await f.db.exec(migration);
 const run=await f.open();assert.equal(run.executionPhase,'INITIAL_INVENTORY');assert.equal(run.websiteCapacity.available,true);
 assert.equal((await f.open()).reason,'RUN_ACTIVE');
 assert.equal((await f.reserveWork(run.runId,'a',15)).reason,'RESERVATION_SCOPE');
 assert.equal((await f.reserveWork(run.runId,'b')).state,'RESERVED');assert.equal((await f.reserveWork(run.runId,'b')).reason,'REPLAY');
 const sameHost=(await f.db.query('select public.reserve_nexus_directory_run_work($1) r',[{policyId:'p',policySha256:hash,runId:run.runId,day:f.day,host:'b.example',identityKey:'different',queueId:'different',reservationKey:'c'.repeat(64),country:'GB',action:'VERIFY_WEBSITE',requestBudget:14}])).rows[0].r;
 assert.equal(sameHost.reason,'HOST_ACTIVE_OR_COOLDOWN');
 await f.db.query('update public.nexus_directory_run set reserved_requests=max_requests where run_id=$1',[run.runId]);assert.equal((await f.reserveWork(run.runId,'c')).reason,'RUN_BUDGET');
 assert.equal((await f.db.query('select reserved_requests from public.nexus_directory_daily_budget')).rows[0].reserved_requests,5014,'retain all gross debt and usage');
 assert.deepEqual((await f.status()).providers,beforeFinance);
 await f.db.exec("update public.nexus_directory_work_receipt set state='COMPLETED' where state='RESERVED';update public.nexus_directory_run set state='COMPLETED'");
 const inventory={snapshotSha256:'f'.repeat(64),total:1000,remaining:0,byCountry:{GB:0,ZA:0}};
 const recurring=(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',inventory])).rows[0].r;
 assert.equal(recurring.executionPhase,'ONGOING_ENRICHMENT');assert.equal(recurring.websiteCapacity.reason,'DAILY_REQUEST_BUDGET');assert.equal((await f.reserveWork(recurring.runId,'d')).reason,'DAILY_REQUEST_BUDGET');
 assert.equal((await f.db.query("select has_function_privilege('anon','public.reserve_nexus_directory_run_work(jsonb)','execute') allowed")).rows[0].allowed,false);
 await f.db.exec("select set_config('request.jwt.claim.role','anon',false)");await assert.rejects(()=>f.reserveWork(recurring.runId,'e'),/DIRECTORY_SERVICE_ROLE_REQUIRED/);
 }finally{await f.db.close();}
});

test('owner one-time HTTP allowance expires at UTC midnight, keeps counters and provider budgets, and preserves reservation guards',async()=>{
 const f=await httpAccountingFixture();try{
 const migration=fs.readFileSync('supabase/migrations/20261102160000_resources_one_time_http_allowance.sql','utf8');
 const limit= migration.match(/new_limit:='([^\n]+)';/)![1].replaceAll("''", "'");
 assert(limit.includes("d=date '2026-11-02' and p.policy_id='resources-sa-uk-per-run-20261025'"));
 for(const [day,id,expected] of [['2026-11-02','resources-sa-uk-per-run-20261025',2800],['2026-11-03','resources-sa-uk-per-run-20261025',1400],['2026-11-01','resources-sa-uk-per-run-20261025',1400],['2026-11-02','other',1400]] as const){
 const sql=`with p as(select $1::text policy_id,'{"maxRequestsPerDay":1400}'::jsonb policy), scope as(select $2::date d) select ${limit} ceiling from p,scope`;
 assert.equal((await f.db.query(sql,[id,day])).rows[0].ceiling,expected);
 }
 const applied=migration.replaceAll("resources-sa-uk-per-run-20261025","p").replaceAll("2026-11-02",f.day);await f.db.exec(applied);await f.db.exec(applied);
 await f.db.exec('update public.nexus_directory_work_receipt set request_count=reserved_requests');
 const before=(await f.db.query('select reserved_requests from public.nexus_directory_daily_budget')).rows[0].reserved_requests;
 const finance=await f.status();const run=await f.open();assert.equal(run.websiteCapacity.available,true);
 assert.equal((await f.reserveWork(run.runId,'b')).state,'RESERVED');assert.equal((await f.reserveWork(run.runId,'b')).reason,'REPLAY');
 assert.equal((await f.db.query('select reserved_requests from public.nexus_directory_daily_budget')).rows[0].reserved_requests,before+14);
 assert.deepEqual((await f.status()).providers,finance.providers);
 await f.db.exec('update public.nexus_directory_daily_budget set reserved_requests=2800');assert.equal((await f.reserveWork(run.runId,'c')).reason,'DAILY_REQUEST_BUDGET');
 assert.equal((await f.db.query("select has_function_privilege('anon','public.reserve_nexus_directory_run_work(jsonb)','execute') allowed")).rows[0].allowed,false);
 }finally{await f.db.close();}
});

test('confirmed unused HTTP reservations stop consuming the daily ceiling without resetting gross history',async()=>{
 const f=await httpAccountingFixture();try{const run=await f.open();assert.equal(run.websiteCapacity.available,true);assert.equal((await f.reserveWork(run.runId,'b')).state,'RESERVED');
 assert.equal((await f.db.query('select reserved_requests from public.nexus_directory_daily_budget')).rows[0].reserved_requests,1412,'gross historical reservations remain monotonic');assert.equal((await f.db.query('select sum(request_count)::int n from public.nexus_directory_work_receipt')).rows[0].n,200);assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_work_receipt')).rows[0].n,101);
 assert.equal((await f.status()).providers[0].lifetimeRequestCount,810,'search budgets are not refunded');
 }finally{await f.db.close();}
});

test('actual HTTP plus active or uncertain reservations and unjournalled debt still enforce 1400',async()=>{
 for(const mode of ['actual','unknown','active','debt']){const f=await httpAccountingFixture();try{
 if(mode==='actual')await f.db.exec("update public.nexus_directory_work_receipt set request_count=case when reserved_requests=12 then 4 else 14 end");
 if(mode==='unknown')await f.db.exec("update public.nexus_directory_work_receipt set state='RETRYABLE',request_count=null,cost_usd=null,completed_at=null");
 if(mode==='active')await f.db.exec("update public.nexus_directory_work_receipt set state='RESERVED',request_count=null,cost_usd=null,completed_at=null,lease_until=now()+interval '1 hour'");
 if(mode==='debt')await f.db.exec('update public.nexus_directory_daily_budget set reserved_requests=2600');
 const run=await f.open();assert.equal(run.websiteCapacity.available,false,mode);assert.equal((await f.reserveWork(run.runId,'c')).reason,'DAILY_REQUEST_BUDGET',mode);
 assert.equal((await f.db.query('select count(*)::int n from public.nexus_directory_work_receipt')).rows[0].n,100);assert.equal((await f.db.query("select has_function_privilege('anon','public.reserve_nexus_directory_run_work(jsonb)','execute') allowed")).rows[0].allowed,false);
 }finally{await f.db.close();}}
});

test('a run that dies halfway holds its venue until the lease ends, is released by the next reservation, and is counted once',async()=>{
 for(const action of ['VERIFY_WEBSITE','ENRICH_VERIFIED_VENUE']){
  const f=await setup();try{
   const file=fs.readdirSync('supabase/migrations').find(n=>n.endsWith('_resources_initial_inventory_phase.sql'))!;await f.db.exec(fs.readFileSync('supabase/migrations/'+file,'utf8'));
   const inventory={snapshotSha256:'d'.repeat(64),total:10,remaining:2,byCountry:{GB:2,ZA:0}},day=new Date().toISOString().slice(0,10);
   const open=async()=>(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',inventory])).rows[0].r;
   const reserve=async(runId:string,key:string,venue='dead')=>(await f.db.query('select public.reserve_nexus_directory_run_work($1) r',[{policyId:'p',policySha256:hash,runId,day,host:venue+'.example',identityKey:venue,queueId:venue,reservationKey:key.repeat(64),country:'GB',action,requestBudget:6}])).rows[0].r;
   const receipts=async()=>(await f.db.query("select reservation_key,state,request_count,next_attempt_at,receipt->>'error' error,extract(epoch from lease_until-reserved_at)::int lease,extract(epoch from next_attempt_at-now())::int wait from public.nexus_directory_work_receipt order by reserved_at")).rows as any[];
   const spent=async()=>(await f.db.query('select reserved_venues v,reserved_requests r from public.nexus_directory_daily_budget')).rows[0] as any;

   const first=await open();assert.equal((await reserve(first.runId,'a')).state,'RESERVED');
   assert.equal((await receipts())[0].lease,600,'a run receipt is leased for ten minutes');
   // Still held: the same send is a replay, a new key for the same venue is refused.
   assert.equal((await reserve(first.runId,'a')).reason,'REPLAY');
   assert.equal((await reserve(first.runId,'b')).reason,'IDENTITY_ACTIVE_OR_BACKOFF');
   assert.deepEqual(await spent(),{v:1,r:6},'a refusal is not counted');

   // An hour later: the lease and the run are over. Nothing has released it, only a reservation call does.
   await f.db.exec("update public.nexus_directory_work_receipt set reserved_at=reserved_at-interval '1 hour',lease_until=lease_until-interval '1 hour';update public.nexus_directory_run set started_at=started_at-interval '1 hour',lease_until=now()-interval '30 minutes'");
   assert.equal((await receipts())[0].state,'RESERVED');
   const second=await open();assert.equal((await reserve(second.runId,'c')).reason,'IDENTITY_ACTIVE_OR_BACKOFF');
   const [released]=await receipts();
   assert.equal(released.state,'RETRYABLE');assert.equal(released.error,'WORKER_LEASE_EXPIRED');assert.equal(released.request_count,null,'what it spent stays unknown');
   const backoff=policy.retryBackoffHours*3600;assert.ok(released.wait>backoff-120&&released.wait<=backoff,'waits the policy backoff from the release');
   assert.deepEqual(await spent(),{v:1,r:6},'releasing neither refunds nor counts again');

   // After the backoff: one new attempt, counted once more, and the dead one stays in the record.
   await f.db.exec("update public.nexus_directory_work_receipt set next_attempt_at=now()-interval '1 second'");
   assert.equal((await reserve(second.runId,'a')).reason,'REPLAY','the dead send can never be taken again');
   assert.equal((await reserve(second.runId,'c')).state,'RESERVED');
   assert.equal((await reserve(second.runId,'e')).reason,'IDENTITY_ACTIVE_OR_BACKOFF');
   assert.equal((await receipts()).length,2);assert.deepEqual(await spent(),{v:2,r:12});
  }finally{await f.db.close();}
 }
});

test('a visit that finishes late cannot write its result over a newer attempt',async()=>{
 const f=await setup();try{
  const files=fs.readdirSync('supabase/migrations'),apply=async(suffix:string)=>f.db.exec(fs.readFileSync('supabase/migrations/'+files.find(n=>n.endsWith(suffix))!,'utf8'));
  await apply('_nexus_executor_results.sql').catch(()=>{});await apply('_resources_directory_store_result_v2_and_run_queue_isolation.sql');await apply('_resources_initial_inventory_phase.sql');await apply('_directory_claimed_result_store.sql');
  const inventory={snapshotSha256:'d'.repeat(64),total:10,remaining:2,byCountry:{GB:2,ZA:0}},day=new Date().toISOString().slice(0,10);
  const run=(await f.db.query('select public.open_nexus_directory_run($1,$2,$3,10,140,$4) r',['p',hash,'worker',inventory])).rows[0] as any;
  const reserve=async(key:string,venue:string)=>(await f.db.query('select public.reserve_nexus_directory_run_work($1) r',[{policyId:'p',policySha256:hash,runId:run.r.runId,day,host:venue+'.example',identityKey:venue,queueId:venue,reservationKey:key.repeat(64),country:'GB',action:'VERIFY_WEBSITE',requestBudget:6}])).rows[0] as any;
  const key='11111111-1111-5111-8111-111111111111';
  const result=(from:string)=>({contractVersion:'nexus.research-result.v1',requestId:'22222222-2222-4222-8222-222222222222',directoryRequestSha256:'same',from});
  const store=async(from:string,reservation:string,deadline=new Date(Date.now()+60_000))=>((await f.db.query('select public.store_nexus_directory_result_claimed($1,$2,$3,$4) r',[key,result(from),reservation.repeat(64),deadline.toISOString()])).rows[0] as any).r.state;
  const held=async()=>(await f.db.query('select result_payload->>$1 v from public.nexus_executor_results where idempotency_key=$2',['from',key])).rows.map((r:any)=>r.v);

  assert.equal((await reserve('a','dead')).r.state,'RESERVED');
  assert.equal(await store('old','a',new Date(Date.now()-1000)),'DEADLINE_EXCEEDED');assert.deepEqual(await held(),[]);
  // The old attempt is closed as ended; a newer one is running.
  await f.db.exec("update public.nexus_directory_work_receipt set state='RETRYABLE',next_attempt_at=now()-interval '1 second',completed_at=now()-interval '1 hour'");
  assert.equal((await reserve('b','dead')).r.state,'RESERVED');
  assert.equal(await store('old','a'),'CLAIM_LOST','late while the newer attempt runs');assert.deepEqual(await held(),[]);
  assert.equal(await store('new','b'),'STORED');
  await f.db.exec("update public.nexus_directory_work_receipt set state='COMPLETED' where state='RESERVED'");
  assert.equal(await store('old','a'),'CLAIM_LOST','late after the newer attempt stored');assert.deepEqual(await held(),['new']);
  assert.equal(await store('nobody','c'),'CLAIM_LOST');
  // A lease that ran out is no claim either.
  assert.equal((await reserve('d','stale')).r.state,'RESERVED');
  await f.db.exec("update public.nexus_directory_work_receipt set lease_until=now()-interval '1 second' where reservation_key=repeat('d',64)");
  assert.equal(await store('stale','d'),'CLAIM_LOST');
  const fn=(await f.db.query("select proconfig::text c, has_function_privilege('anon',oid,'execute') anon from pg_proc where proname='store_nexus_directory_result_claimed'")).rows[0] as any;
  assert.match(fn.c,/statement_timeout=10s/);assert.equal(fn.anon,false);
 }finally{await f.db.close();}
});
