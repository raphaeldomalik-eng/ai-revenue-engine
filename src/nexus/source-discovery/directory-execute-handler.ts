import {createClient,type SupabaseClient} from '@supabase/supabase-js';
import {SupabaseDirectoryResultStore,SupabaseContinuousDirectoryLedger} from './continuous-directory-store.ts';
import {handleContinuousDirectoryRequest,type ContinuousHttpOptions} from './continuous-directory-http.ts';
import type {RecoveryPolicy} from './continuous-directory-recovery.ts';
import type {SourceDiscoveryExecutorOptions} from '../executor.ts';

/**
 * Environment read by the standing directory-execute endpoint (values are never logged or echoed):
 * NEXUS_DIRECTORY_STANDING_POLICY_ID/_SHA256, NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY, NEXUS_HMAC_SECRET.
 */
export type DirectoryExecuteEnv=Readonly<Record<string,string|undefined>>;
export type DirectoryExecuteDeps={
 deadlineAt?:number;
 /** Optional crawl options for this runtime, e.g. the private SA render service injects a render adapter. Vercel passes none. */
 sourceDiscoveryOptions?:SourceDiscoveryExecutorOptions;
 /** Test seams; production uses the Supabase client and the existing continuous-directory handler. */
 createSupabaseClient?:(url:string,key:string)=>SupabaseClient;
 handleContinuous?:(request:Request,options:ContinuousHttpOptions)=>Promise<Response>;
};

/** Shared body of POST /api/integrations/nexus/directory-execute (Vercel route and the private SA render service). */
export async function handleDirectoryExecute(request:Request,env:DirectoryExecuteEnv,deps:DirectoryExecuteDeps={}):Promise<Response>{
 const policyId=env.NEXUS_DIRECTORY_STANDING_POLICY_ID?.trim(),approvedPolicyHash=env.NEXUS_DIRECTORY_STANDING_POLICY_SHA256?.trim();
 if(!policyId||!approvedPolicyHash)return Response.json({code:'DIRECTORY_STANDING_POLICY_INACTIVE'},{status:404});
 const url=env.NEXT_PUBLIC_SUPABASE_URL?.trim(),key=(env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY)?.trim(),secret=env.NEXUS_HMAC_SECRET?.trim();
 if(!url||!key||!secret)return Response.json({code:'DIRECTORY_CONFIGURATION_MISSING'},{status:503});
 const client=(deps.createSupabaseClient??((u,k)=>createClient(u,k,{auth:{persistSession:false,autoRefreshToken:false}})))(url,key);
 const {data,error}=await client.from('nexus_directory_standing_policy').select('policy,policy_sha256,enabled').eq('policy_id',policyId).single();
 if(error||!data?.enabled||data.policy_sha256!==approvedPolicyHash)return Response.json({code:'DIRECTORY_STANDING_POLICY_INACTIVE'},{status:404});
 const executor:ContinuousHttpOptions['executor']={secret,store:new SupabaseDirectoryResultStore(client),...(deps.sourceDiscoveryOptions?{sourceDiscoveryOptions:deps.sourceDiscoveryOptions}:{})};
 return (deps.handleContinuous??handleContinuousDirectoryRequest)(request,{policy:data.policy as RecoveryPolicy,approvedPolicyHash,ledger:new SupabaseContinuousDirectoryLedger(client),executor,...(deps.deadlineAt===undefined?{}:{deadlineAt:deps.deadlineAt})});
}
