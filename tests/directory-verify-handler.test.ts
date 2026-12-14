import test from 'node:test';import assert from 'node:assert/strict';
import {handleDirectoryVerify} from '../src/nexus/source-discovery/directory-verify-handler.ts';
import {SupabaseDirectoryResultStore,SupabaseContinuousDirectoryLedger} from '../src/nexus/source-discovery/continuous-directory-store.ts';
import {policyHash} from '../src/nexus/source-discovery/continuous-directory-policy.ts';
import type {DirectoryVerificationOptions} from '../src/nexus/source-discovery/continuous-directory-verification.ts';
import {POST} from '../app/api/integrations/nexus/directory-verify/route.ts';

const policy={policyId:'p1',version:1};
const hash=policyHash(policy);
const env={NEXUS_DIRECTORY_STANDING_POLICY_ID:'p1',NEXUS_DIRECTORY_STANDING_POLICY_SHA256:hash,NEXT_PUBLIC_SUPABASE_URL:'https://db.example',SUPABASE_SECRET_KEY:'k',NEXUS_HMAC_SECRET:'s'};
const req=()=>new Request('http://127.0.0.1/api/integrations/nexus/directory-verify',{method:'POST',body:'{}'});
function fakeClient(row:{data:unknown;error:unknown},seen:{table?:string;policyId?:string;url?:string;key?:string}={}){
 return (url:string,key:string)=>{seen.url=url;seen.key=key;return {from:(table:string)=>{seen.table=table;return {select:()=>({eq:(_c:string,v:string)=>{seen.policyId=v;return {single:async()=>row}}})}}} as any};
}
const never=async()=>{throw Error('must not run')};

test('verify handler keeps the route fail-closed configuration responses',async()=>{
 assert.equal((await handleDirectoryVerify(req(),{...env,NEXUS_DIRECTORY_STANDING_POLICY_ID:''},{handleVerification:never})).status,404);
 assert.equal((await handleDirectoryVerify(req(),{...env,NEXUS_DIRECTORY_STANDING_POLICY_SHA256:undefined},{handleVerification:never})).status,404);
 for(const name of ['NEXT_PUBLIC_SUPABASE_URL','SUPABASE_SECRET_KEY','NEXUS_HMAC_SECRET'] as const){
  const response=await handleDirectoryVerify(req(),{...env,[name]:' '},{handleVerification:never});
  assert.equal(response.status,503);assert.deepEqual(await response.json(),{code:'DIRECTORY_CONFIGURATION_MISSING'});
 }
 // Disabled, stored-hash mismatch, and content-hash mismatch all stay inactive.
 for(const row of [{data:null,error:{message:'x'}},{data:{enabled:false,policy_sha256:hash,policy},error:null},{data:{enabled:true,policy_sha256:'b'.repeat(64),policy},error:null},{data:{enabled:true,policy_sha256:hash,policy:{...policy,version:2}},error:null}]){
  const response=await handleDirectoryVerify(req(),env,{createSupabaseClient:fakeClient(row),handleVerification:never});
  assert.equal(response.status,404);assert.deepEqual(await response.json(),{code:'DIRECTORY_STANDING_POLICY_INACTIVE'});
 }
});

test('verify handler passes the loaded policy; Vercel path injects no render adapter, SA service injects one',async()=>{
 const seen:Record<string,string>={};let captured:DirectoryVerificationOptions|null=null;
 const deps={createSupabaseClient:fakeClient({data:{enabled:true,policy_sha256:hash,policy},error:null},seen),
  handleVerification:async(_r:Request,o:DirectoryVerificationOptions)=>{captured=o;return Response.json({ok:true})}};
 const response=await handleDirectoryVerify(req(),{...env,SUPABASE_SECRET_KEY:undefined,SUPABASE_SERVICE_ROLE_KEY:'legacy'},deps);
 assert.equal(response.status,200);
 assert.deepEqual(seen,{url:'https://db.example',key:'legacy',table:'nexus_directory_standing_policy',policyId:'p1'});
 const options=captured as unknown as DirectoryVerificationOptions;
 assert.deepEqual(options.policy,policy);assert.equal(options.approvedPolicyHash,hash);assert.equal(options.secret,'s');
 assert.ok(options.store instanceof SupabaseDirectoryResultStore);assert.ok(options.ledger instanceof SupabaseContinuousDirectoryLedger);
 assert.equal(options.auditCapture,undefined);assert.equal(options.recoveryReady,undefined);assert.equal(options.continuationReady,undefined);
 assert.equal('renderAdapter' in options,false);
 const renderAdapter={name:'fake',render:async()=>({finalUrl:'https://x.example/',html:''})};
 await handleDirectoryVerify(req(),{...env,NEXUS_DIRECTORY_AUDIT_REQUEST_ID:'r',NEXUS_DIRECTORY_AUDIT_VALID_FROM:'a',NEXUS_DIRECTORY_AUDIT_VALID_UNTIL:'b'},{...deps,renderAdapter});
 const injected=captured as unknown as DirectoryVerificationOptions;
 assert.equal(injected.renderAdapter,renderAdapter);
 assert.deepEqual(injected.auditCapture,{requestId:'r',validFrom:'a',validUntil:'b'});
});

test('verify route delegates to the shared handler with process.env',async()=>{
 const saved=process.env.NEXUS_DIRECTORY_STANDING_POLICY_ID;delete process.env.NEXUS_DIRECTORY_STANDING_POLICY_ID;
 try{const response=await POST(req());assert.equal(response.status,404);assert.deepEqual(await response.json(),{code:'DIRECTORY_STANDING_POLICY_INACTIVE'});}
 finally{if(saved!==undefined)process.env.NEXUS_DIRECTORY_STANDING_POLICY_ID=saved;}
});
