import {createClient} from '@supabase/supabase-js';
import {handleDirectorySearchRequest} from '../../../../../src/nexus/search/continuous-directory-search.ts';
import {configuredDirectorySearch,configuredDirectoryLadderProviders} from '../../../../../src/nexus/search/brave-search-store.ts';
import type {StandingPolicy} from '../../../../../src/nexus/source-discovery/continuous-directory-policy.ts';
export const runtime='nodejs';
export const maxDuration=120;
export async function POST(request:Request){
 const policyId=process.env.NEXUS_DIRECTORY_STANDING_POLICY_ID?.trim(),approvedPolicyHash=process.env.NEXUS_DIRECTORY_STANDING_POLICY_SHA256?.trim();
 if(!policyId||!approvedPolicyHash)return Response.json({code:'DIRECTORY_STANDING_POLICY_INACTIVE'},{status:404});
 const url=process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(),key=(process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim(),secret=process.env.NEXUS_HMAC_SECRET?.trim();
 if(!url||!key||!secret)return Response.json({code:'DIRECTORY_CONFIGURATION_MISSING'},{status:503});
 const client=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});
 const {data,error}=await client.from('nexus_directory_standing_policy').select('policy,policy_sha256,enabled').eq('policy_id',policyId).single();
 if(error||!data?.enabled||data.policy_sha256!==approvedPolicyHash)return Response.json({code:'DIRECTORY_STANDING_POLICY_INACTIVE'},{status:404});
 // The durable cache binds the full normalized query and parameters. Request ID is
 // intentionally not its key, so a redelivery or another venue cannot rebuy it.
 return handleDirectorySearchRequest(request,{policy:data.policy as StandingPolicy,approvedPolicyHash,secret,searchProvider:null,providerFor:(key,scope)=>configuredDirectorySearch(client,key,scope),ladderProvidersFor:(key,scope)=>configuredDirectoryLadderProviders(client,key,scope)});
}
