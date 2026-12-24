// Read-only answer to "what happened to this request?" for Nexus recovery after a lost connection. The body is the
// stored directory-verify or directory-execute envelope, signed again. It reads the stored result and the receipt
// rows and nothing else: no reservation, website visit, completion, spend or write exists on this path.
import {createClient,type SupabaseClient} from '@supabase/supabase-js';
import {validateResearchRequest,validateResearchResult,validateSourceDiscoveryRequest,validateSourceDiscoveryResult} from '../contracts.ts';
import {boundStoredCrawlWarnings,retryableProviderFailure,sourceDiscoveryExecutionKey,type NexusResultStore} from '../executor.ts';
import {SupabaseNexusResultStore} from '../persistence.ts';
import {parseNexusEnvelope,verifyNexusSignature,NEXUS_MAX_BODY_BYTES} from '../transport.ts';
import {verificationFingerprint} from './continuous-directory-verification.ts';
import {storedDirectoryVerifierAcquisition} from './stored-directory-verifier.ts';
import {verificationKey} from './verification-history.ts';

export type ReceiptState={policyId:string;state:string;requestCount:number|null;reservedAt:string;leaseUntil:string|null;nextAttemptAt:string|null;completedAt:string|null};
// What is known when the answer is not simply the stored result. Verify and enrich write a receipt before their first
// website visit. NOT_STORED is claimed only when a receipt taken for this request has ended and left no result; with no
// such receipt the request may still be on its way, so the answer is UNKNOWN.
// NOT_STORED speaks of an ended attempt only. Receipts are held per identity and queue, not per send, so a later send
// of the same request may still be in flight, and a visit whose result failed to store reads the same way. A caller
// acts on it only once its last send is older than the signature age plus the run limit, and never reads it as
// "nothing was spent".
function unfinished(receipts:ReceiptState[],createdAt:string,nowMs:number):{outcome:'RUNNING'|'NOT_STORED'|'UNKNOWN';reason:string}{
 const open=receipts.find(r=>r.state==='RESERVED');
 if(open)return Date.parse(open.leaseUntil??'')>nowMs?{outcome:'RUNNING',reason:'RECEIPT_OPEN'}:{outcome:'UNKNOWN',reason:'RECEIPT_NEVER_CLOSED'};
 if(!receipts.length)return {outcome:'UNKNOWN',reason:'NO_RECEIPT'};
 return receipts.some(r=>Date.parse(r.reservedAt)>=Date.parse(createdAt))?{outcome:'NOT_STORED',reason:'ATTEMPT_ENDED_WITHOUT_RESULT'}:{outcome:'UNKNOWN',reason:'ONLY_EARLIER_RECEIPTS'};
}

export type DirectoryOutcomeOptions={secret:string;store:Pick<NexusResultStore,'get'>;receipts:(identityKey:string,queueId:string)=>Promise<ReceiptState[]>;now?:()=>number};

// A stored result means the crawl finished, and every history write is awaited. A write that failed is named in it.
const urlHistory=(stored:unknown)=>/TERMINAL_URL_HISTORY_WRITE_FAILED|Terminal URL history write failed/.test(JSON.stringify(stored))?'INCOMPLETE':'COMPLETE';

export async function handleDirectoryOutcomeRequest(request:Request,options:DirectoryOutcomeOptions):Promise<Response>{
 const nowMs=options.now?.()??Date.now();
 const body=await request.text();
 if(Buffer.byteLength(body,'utf8')>NEXUS_MAX_BODY_BYTES)return Response.json({code:'NEXUS_PAYLOAD_TOO_LARGE'},{status:413});
 if(!options.secret||!verifyNexusSignature(request.headers.get('x-nexus-signature'),request.headers.get('x-nexus-timestamp'),body,options.secret,nowMs))return Response.json({code:'NEXUS_SIGNATURE_INVALID'},{status:401});
 let kind:'VERIFY'|'ENRICH',key:string,createdAt:string,identityKey:string,queueId:string,matches:(stored:Record<string,unknown>)=>boolean,view:(stored:Record<string,unknown>)=>Record<string,unknown>;
 try{
  const payload=parseNexusEnvelope(body),context=JSON.parse(body).directoryContext as Record<string,unknown>;
  if(typeof context?.identityKey!=='string'||typeof context.queueId!=='string')return Response.json({code:'DIRECTORY_QUEUE_CONTEXT_REQUIRED'},{status:400});
  identityKey=context.identityKey;queueId=context.queueId;
  if(payload.researchPurpose!==undefined){
   const input=validateResearchRequest(payload),fingerprint=verificationFingerprint(input,context,context.policySha256);
   kind='VERIFY';key=verificationKey(input.idempotencyKey);createdAt=input.createdAt;
   matches=stored=>stored.directoryRequestSha256===fingerprint;
   view=stored=>{const seen=storedDirectoryVerifierAcquisition(stored,input);return {result:validateResearchResult(seen),verification:seen.directoryVerification}};
  }else{
   const input=validateSourceDiscoveryRequest(payload);
   kind='ENRICH';key=sourceDiscoveryExecutionKey(input.idempotencyKey,undefined,input.acquisitionGoal);createdAt=input.createdAt;
   matches=stored=>{const result=validateSourceDiscoveryResult(stored);return result.source.verifiedUrl===input.verifiedSourceUrl&&JSON.stringify(result.subjectReference)===JSON.stringify(input.subjectReference)};
   view=stored=>({result:validateSourceDiscoveryResult(stored)});
  }
 }catch{return Response.json({code:'DIRECTORY_REQUEST_INVALID'},{status:400})}
 try{
  const found=await options.store.get(key),stored=found?boundStoredCrawlWarnings(found):found;
  const receipts=await options.receipts(identityKey,queueId);
  if(!stored)return Response.json({...unfinished(receipts,createdAt,nowMs),kind,receipts,urlHistory:'UNKNOWN'});
  if(!matches(stored))return Response.json({code:'DIRECTORY_REPLAY_SUBJECT_MISMATCH'},{status:409});
  // A stored temporary failure with an open receipt is being tried again: the stored result is not the outcome.
  if(retryableProviderFailure(stored)&&receipts.some(r=>r.state==='RESERVED'))return Response.json({...unfinished(receipts,createdAt,nowMs),kind,receipts,urlHistory:'UNKNOWN'});
  return Response.json({outcome:'STORED',kind,...view(stored),retryableFailure:retryableProviderFailure(stored),urlHistory:urlHistory(stored),receipts});
 }catch{return Response.json({code:'DIRECTORY_OUTCOME_UNAVAILABLE'},{status:503})}
}

// A database that does not answer must end the request with a refusal to be retried, not hold it open.
const DATABASE_READ_LIMIT_MS=10_000;

/** Needs no standing policy: an outcome must stay readable after the policy window that produced it has closed. */
export async function handleDirectoryOutcome(request:Request,env:Readonly<Record<string,string|undefined>>,deps:{createSupabaseClient?:(url:string,key:string)=>SupabaseClient;fetch?:typeof fetch;readLimitMs?:number}={}):Promise<Response>{
 const url=env.NEXT_PUBLIC_SUPABASE_URL?.trim(),key=(env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY)?.trim(),secret=env.NEXUS_HMAC_SECRET?.trim();
 if(!url||!key||!secret)return Response.json({code:'DIRECTORY_CONFIGURATION_MISSING'},{status:503});
 const limited:typeof fetch=(input,init)=>(deps.fetch??fetch)(input,{...init,signal:AbortSignal.timeout(deps.readLimitMs??DATABASE_READ_LIMIT_MS)});
 const client=(deps.createSupabaseClient??((u,k)=>createClient(u,k,{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:limited}})))(url,key);
 return handleDirectoryOutcomeRequest(request,{secret,store:new SupabaseNexusResultStore(client),receipts:async(identityKey,queueId)=>{
  const {data,error}=await client.from('nexus_directory_work_receipt').select('policy_id,state,request_count,reserved_at,lease_until,next_attempt_at,completed_at')
   .eq('identity_key',identityKey).eq('queue_id',queueId).order('reserved_at',{ascending:false}).limit(10);
  if(error)throw error;
  return (data??[]).map(row=>({policyId:row.policy_id,state:row.state,requestCount:row.request_count,reservedAt:row.reserved_at,leaseUntil:row.lease_until,nextAttemptAt:row.next_attempt_at,completedAt:row.completed_at}));
 }});
}
