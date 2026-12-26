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
import {reservationKeyFor} from './continuous-directory-policy.ts';
import {verificationKey} from './verification-history.ts';

export type ReceiptState={policyId:string;state:string;requestCount:number|null;reservedAt:string;leaseUntil:string|null;nextAttemptAt:string|null;completedAt:string|null;reservationKey?:string;day?:string};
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

export type DirectoryOutcomeOptions={secret:string;store:Pick<NexusResultStore,'get'>;receipts:(identityKey:string,queueId:string)=>Promise<ReceiptState[]>;policyVersion?:(policyId:string)=>Promise<number|null>;now?:()=>number};

// Receipts are held per venue and queue. A send's own receipt is the one whose key its own fields rebuild; a recovery
// or continuation visit, held under another policy than the request names, counts from attempt 0. Without the policy version nothing is claimed either way.
async function marked(receipts:ReceiptState[],context:Record<string,unknown>,url:unknown,version:DirectoryOutcomeOptions['policyVersion']){
 const rows=await Promise.all(receipts.map(async({reservationKey,day,...row})=>{
  const held=reservationKey&&day?await version?.(row.policyId)??null:null;
  const thisSend=held===null?null:(row.policyId===context.policyId?[Number(context.attempts)]:[Number(context.attempts),0]).some(attempt=>reservationKeyFor({policy:row.policyId,version:held,queue:String(context.queueId),attempt,day:day!,runId:(context.runId as string|undefined)??null,evidence:context.evidenceRef,url})===reservationKey);
  return {...row,thisSend};
 }));
 const own=rows.find(row=>row.thisSend);
 return {rows,thisSend:own?own.state==='RESERVED'?'OPEN':'ENDED':rows.some(row=>row.thisSend===null)?'UNKNOWN':'NOT_SEEN'};
}

// A stored result means the crawl finished, and every history write is awaited. A write that failed is named in it.
const urlHistory=(stored:unknown)=>/TERMINAL_URL_HISTORY_WRITE_FAILED|Terminal URL history write failed/.test(JSON.stringify(stored))?'INCOMPLETE':'COMPLETE';

export async function handleDirectoryOutcomeRequest(request:Request,options:DirectoryOutcomeOptions):Promise<Response>{
 const nowMs=options.now?.()??Date.now();
 const body=await request.text();
 if(Buffer.byteLength(body,'utf8')>NEXUS_MAX_BODY_BYTES)return Response.json({code:'NEXUS_PAYLOAD_TOO_LARGE'},{status:413});
 if(!options.secret||!verifyNexusSignature(request.headers.get('x-nexus-signature'),request.headers.get('x-nexus-timestamp'),body,options.secret,nowMs))return Response.json({code:'NEXUS_SIGNATURE_INVALID'},{status:401});
 let kind:'VERIFY'|'ENRICH',key:string,createdAt:string,identityKey:string,queueId:string,context:Record<string,unknown>,url:unknown,send:Record<string,unknown>,matches:(stored:Record<string,unknown>)=>boolean,view:(stored:Record<string,unknown>)=>Record<string,unknown>;
 try{
  const payload=parseNexusEnvelope(body);context=JSON.parse(body).directoryContext as Record<string,unknown>;
  if(typeof context?.identityKey!=='string'||typeof context.queueId!=='string')return Response.json({code:'DIRECTORY_QUEUE_CONTEXT_REQUIRED'},{status:400});
  identityKey=context.identityKey;queueId=context.queueId;
  if(payload.researchPurpose!==undefined){
   const input=validateResearchRequest(payload),fingerprint=verificationFingerprint(input,context,context.policySha256);
   kind='VERIFY';key=verificationKey(input.idempotencyKey);createdAt=input.createdAt;url=input.researchContext?.targetWebsite;
   send={requestId:input.requestId,idempotencyKey:input.idempotencyKey,attempt:Number(context.attempts)+1};
   matches=stored=>stored.directoryRequestSha256===fingerprint;
   view=stored=>{const seen=storedDirectoryVerifierAcquisition(stored,input);return {result:validateResearchResult(seen),verification:seen.directoryVerification}};
  }else{
   const input=validateSourceDiscoveryRequest(payload);
   kind='ENRICH';key=sourceDiscoveryExecutionKey(input.idempotencyKey,undefined,input.acquisitionGoal);createdAt=input.createdAt;url=input.verifiedSourceUrl;
   send={requestId:input.discoveryRequestId,idempotencyKey:input.idempotencyKey,attempt:Number(context.attempts)+1};
   matches=stored=>{const result=validateSourceDiscoveryResult(stored);return result.source.verifiedUrl===input.verifiedSourceUrl&&JSON.stringify(result.subjectReference)===JSON.stringify(input.subjectReference)};
   view=stored=>({result:validateSourceDiscoveryResult(stored)});
  }
 }catch{return Response.json({code:'DIRECTORY_REQUEST_INVALID'},{status:400})}
 try{
  const found=await options.store.get(key),stored=found?boundStoredCrawlWarnings(found):found;
  const held=await options.receipts(identityKey,queueId),{rows:receipts,thisSend}=await marked(held,context,url,options.policyVersion);
  if(!stored)return Response.json({...unfinished(receipts,createdAt,nowMs),kind,send,thisSend,receipts,urlHistory:'UNKNOWN'});
  if(!matches(stored))return Response.json({code:'DIRECTORY_REPLAY_SUBJECT_MISMATCH'},{status:409});
  // A stored temporary failure with an open receipt is being tried again: the stored result is not the outcome.
  if(retryableProviderFailure(stored)&&receipts.some(r=>r.state==='RESERVED'))return Response.json({...unfinished(receipts,createdAt,nowMs),kind,send,thisSend,receipts,urlHistory:'UNKNOWN'});
  return Response.json({outcome:'STORED',kind,...view(stored),retryableFailure:retryableProviderFailure(stored),urlHistory:urlHistory(stored),send,thisSend,receipts});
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
 return handleDirectoryOutcomeRequest(request,{secret,store:new SupabaseNexusResultStore(client),policyVersion:async policyId=>{
  const {data,error}=await client.from('nexus_directory_standing_policy').select('policy').eq('policy_id',policyId).limit(1);
  if(error)throw error;
  const version=(data?.[0]?.policy as {version?:unknown}|undefined)?.version;
  return typeof version==='number'?version:null;
 },receipts:async(identityKey,queueId)=>{
  const {data,error}=await client.from('nexus_directory_work_receipt').select('policy_id,state,request_count,reserved_at,lease_until,next_attempt_at,completed_at,reservation_key,day')
   .eq('identity_key',identityKey).eq('queue_id',queueId).order('reserved_at',{ascending:false}).limit(10);
  if(error)throw error;
  return (data??[]).map(row=>({policyId:row.policy_id,state:row.state,requestCount:row.request_count,reservedAt:row.reserved_at,leaseUntil:row.lease_until,nextAttemptAt:row.next_attempt_at,completedAt:row.completed_at,reservationKey:row.reservation_key,day:row.day}));
 }});
}
