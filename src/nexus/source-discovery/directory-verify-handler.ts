import {createClient,type SupabaseClient} from '@supabase/supabase-js';
import {directoryAuditConfigFromEnvironment} from './directory-audit-capture.ts';
import {SupabaseContinuousDirectoryLedger,SupabaseDirectoryResultStore} from './continuous-directory-store.ts';
import {handleDirectoryVerificationRequest,validatedVerificationContinuation,type DirectoryVerificationOptions,type VerificationPolicy} from './continuous-directory-verification.ts';
import {policyHash} from './continuous-directory-policy.ts';
import {validatedVerificationRecovery} from './continuous-directory-recovery.ts';
import type {RenderAdapter} from './render.ts';
import type {DocumentCache} from './types.ts';

/**
 * Environment read by the standing directory-verify endpoint (values are never logged or echoed):
 * required NEXUS_DIRECTORY_STANDING_POLICY_ID/_SHA256, NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY,
 * NEXUS_HMAC_SECRET; optional NEXUS_DIRECTORY_AUDIT_REQUEST_ID/_VALID_FROM/_VALID_UNTIL (invalid or absent disables audit capture only).
 */
export type DirectoryVerifyEnv=Readonly<Record<string,string|undefined>>;
export type DirectoryVerifyDeps={
 /** Injected only by the private SA render service. Vercel passes none. */
 renderAdapter?:RenderAdapter;
 /** The SA render service's write-only page archive. Vercel passes none. */
 documentCache?:DocumentCache;
 /** Set where nothing else ends a visit: past it no result is stored and the receipt is closed. */
 deadlineAt?:number;
 /** Test seams; production uses the Supabase client and the existing verification handler. */
 createSupabaseClient?:(url:string,key:string)=>SupabaseClient;
 handleVerification?:(request:Request,options:DirectoryVerificationOptions)=>Promise<Response>;
};
const ORIGINAL_POLICY_ID='resources-directory-uk-verify-canary-20261022';
const CONTINUATION_POLICY_ID='resources-directory-uk-verify-continuation-20261024';

/** Shared body of POST /api/integrations/nexus/directory-verify (Vercel route and the private SA render service). */
export async function handleDirectoryVerify(request:Request,env:DirectoryVerifyEnv,deps:DirectoryVerifyDeps={}):Promise<Response>{
 const policyId=env.NEXUS_DIRECTORY_STANDING_POLICY_ID?.trim(),approvedPolicyHash=env.NEXUS_DIRECTORY_STANDING_POLICY_SHA256?.trim();
 if(!policyId||!approvedPolicyHash)return Response.json({code:'DIRECTORY_STANDING_POLICY_INACTIVE'},{status:404});
 const url=env.NEXT_PUBLIC_SUPABASE_URL?.trim(),key=(env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY)?.trim(),secret=env.NEXUS_HMAC_SECRET?.trim();
 if(!url||!key||!secret)return Response.json({code:'DIRECTORY_CONFIGURATION_MISSING'},{status:503});
 const client=(deps.createSupabaseClient??((u,k)=>createClient(u,k,{auth:{persistSession:false,autoRefreshToken:false}})))(url,key);
 const {data,error}=await client.from('nexus_directory_standing_policy').select('policy,policy_sha256,enabled').eq('policy_id',policyId).single();
 if(error||!data?.enabled||data.policy_sha256!==approvedPolicyHash||policyHash(data.policy)!==approvedPolicyHash)return Response.json({code:'DIRECTORY_STANDING_POLICY_INACTIVE'},{status:404});
 let policy=data.policy as VerificationPolicy,selectedHash=approvedPolicyHash;
 // The one-off continuation has its own short window and budget. Requests
 // retain the original policy hash; no existing request or result is rewritten.
 if(policyId===ORIGINAL_POLICY_ID&&policy.validUntil!==null&&Date.now()>=Date.parse(policy.validUntil)){
  const {data:next,error:nextError}=await client.from('nexus_directory_standing_policy').select('policy,policy_sha256,enabled').eq('policy_id',CONTINUATION_POLICY_ID).single();
  if(!nextError&&next?.enabled){
   const candidate=next.policy as VerificationPolicy;
   try{
    const continuation=validatedVerificationContinuation(candidate);
    if(continuation?.sourcePolicyId===policyId&&continuation.sourcePolicySha256===approvedPolicyHash
     &&candidate.policyId===CONTINUATION_POLICY_ID&&next.policy_sha256===policyHash(candidate)){
     policy=candidate;selectedHash=next.policy_sha256;
    }
   }catch{return Response.json({code:'DIRECTORY_CONTINUATION_SCOPE_INVALID'},{status:404})}
  }
 }
 const continuation=validatedVerificationContinuation(policy);
 let recovery:ReturnType<typeof validatedVerificationRecovery>;
 try{recovery=validatedVerificationRecovery(policy)}catch{return Response.json({code:'DIRECTORY_RECOVERY_SCOPE_INVALID'},{status:404})}
 return (deps.handleVerification??handleDirectoryVerificationRequest)(request,{auditCapture:directoryAuditConfigFromEnvironment(env),policy,approvedPolicyHash:selectedHash,secret,
  ledger:new SupabaseContinuousDirectoryLedger(client),store:new SupabaseDirectoryResultStore(client),
  ...(deps.renderAdapter?{renderAdapter:deps.renderAdapter}:{}),...(deps.documentCache?{documentCache:deps.documentCache}:{}),...(deps.deadlineAt===undefined?{}:{deadlineAt:deps.deadlineAt}),
  recoveryReady:recovery?async(entry,now)=>{
   const {data:prior,error:priorError}=await client.from('nexus_directory_work_receipt')
    .select('state,request_count,next_attempt_at,identity_key,host')
    .eq('policy_id',entry.sourcePolicyId).eq('queue_id',entry.queueId)
    .order('reserved_at',{ascending:false}).limit(1).maybeSingle();
   if(priorError)return false;
   if(entry.mode==='UNRESERVED')return prior===null;
   return prior?.state==='RETRYABLE'&&prior.request_count===entry.priorRequestCount
    &&prior.identity_key===entry.identityKey&&prior.host===entry.host
    &&Boolean(prior.next_attempt_at)&&Date.parse(prior.next_attempt_at)<=Date.parse(now);
  }:undefined,
  continuationReady:continuation?async(entry,now)=>{
   const {data:prior,error:priorError}=await client.from('nexus_directory_work_receipt')
    .select('state,request_count,next_attempt_at,identity_key,host')
    .eq('policy_id',continuation.sourcePolicyId).eq('queue_id',entry.queueId)
    .order('reserved_at',{ascending:false}).limit(1).maybeSingle();
   return !priorError&&prior?.state==='RETRYABLE'&&prior.request_count===continuation.priorRequestCount
    &&prior.identity_key===entry.identityKey&&prior.host===entry.host
    &&Boolean(prior.next_attempt_at)&&Date.parse(prior.next_attempt_at)<=Date.parse(now);
  }:undefined});
}
