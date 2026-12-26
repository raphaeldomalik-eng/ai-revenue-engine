import {withinDeadline,DEADLINE_EXCEEDED} from './directory-claim.ts';
import {createHash} from 'node:crypto';
export type DirectoryAction='ENRICH_VERIFIED_VENUE'|'VERIFY_WEBSITE'|'DISCOVER_WEBSITE';
export type StandingPolicy={policyId:string;version:number;enabled:boolean;validFrom:string;validUntil:string|null;standing?:boolean;productPublicationAllowed?:boolean;providerLimits?:{brave:{monthlyUsd:number;dailyRequests:number;reserveUsd:number};serper:{allocationUsd:number;dailyRequests:number}};countries:string[];actions?:string[];allowedIdentityKeys?:string[];maxVenuesPerDay?:number;maxRequestsPerDay?:number;quotaMode?:'PER_RUN';maxVenuesPerRun?:number;maxRequestsPerRun?:number;braveMaxRequestsPerRun?:number;serperMaxRequestsPerRun?:number;maxRequestsPerVenue:number;maxBatchVenues:number;paidProviderBudgetUsd:number;minHostDelayMs:number;freshnessHours:number;maxAttempts:number;retryBackoffHours:number;stopAfterConsecutiveFailures:number;publicationAllowed:boolean;outreachAllowed:boolean};
/** Requests an adaptive crawl extension may add above the policy's per-venue budget. The database reservation
 * (nexus_directory_adaptive_budget) remains the authority on whether the extension is enabled. */
export const ADAPTIVE_MAX_EXTRA_REQUESTS=26;
export type DirectoryWork={queueId:string;identityKey:string;country:string;verifiedSourceUrl:string;verifiedAt:string|null;evidenceRef:string;entityType:string;gaps:string[];ownership:string;status:string;attempts:number;requestBudget:number;adaptiveExtraRequests?:number;runId?:string;cacheObservedAt?:string;cacheSatisfiedGaps?:string[];nextAttemptAt?:string;identityConflict?:boolean;suppressed?:boolean};
export type Reservation={policyId:string;policySha256:string;queueId:string;identityKey:string;country:string;host:string;reservationKey:string;requestBudget:number;day:string;runId?:string;action?:DirectoryAction};
export type ExecutionReceipt={requestCount:number;costUsd:number;status:string;retryable?:boolean;resultRef?:string;nextAttemptAt?:string;failureCode?:string;crawlStatus?:string;incompleteReason?:string;unreadByKind?:Record<string,number>};
/** The receipt's own word on the visit: absent when no crawl status is known. */
export const incompleteness=(visit:{crawlStatus?:string;incompleteReason?:string;unreadByKind?:Record<string,number>})=>visit.crawlStatus?{crawlStatus:visit.crawlStatus,incomplete:visit.crawlStatus!=='COMPLETED',...(visit.incompleteReason?{incompleteReason:visit.incompleteReason}:{}),...(visit.unreadByKind?{unreadByKind:visit.unreadByKind}:{})}:{};
export type Completion=Reservation&{state:string;requestCount:number|null;costUsd:number|null;nextAttemptAt:string|null;error?:string;resultRef?:string;crawlStatus?:string;incomplete?:boolean;incompleteReason?:string;unreadByKind?:Record<string,number>};
export type ContinuousLedger={reserve:(r:Reservation)=>Promise<boolean>;complete:(r:Completion)=>Promise<void>;denialReason?:(r:Reservation)=>Promise<string|null>;nextEligibleAt?:(r:Reservation)=>Promise<string|null>;openReceipt?:(policyId:string,identityKey:string,queueId:string)=>Promise<{reservationKey:string;day:string}|null>;isQuarantined?:(policyId:string,identityKey:string)=>Promise<boolean>};
const stable=(v:unknown):string=>Array.isArray(v)?'['+v.map(stable).join(',')+']':v&&typeof v==='object'?'{'+Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>JSON.stringify(k)+':'+stable(x)).join(',')+'}':JSON.stringify(v)??'null';
export const policyHash=(p:unknown)=>createHash('sha256').update(stable(p)).digest('hex');
export const standingPolicyAllows=(p:StandingPolicy,action:DirectoryAction)=>(p.actions??['ENRICH_VERIFIED_VENUE']).includes(action);
export function validateStandingPolicy(p:StandingPolicy,approvedHash:string,now:string){
 if(!approvedHash||policyHash(p)!==approvedHash)throw Error('STANDING_POLICY_HASH_MISMATCH');
 const time=Date.parse(now),start=Date.parse(p.validFrom),standing=p.standing===true&&p.validUntil===null,end=p.validUntil===null?Infinity:Date.parse(p.validUntil);
 const limits=p.providerLimits;
 if(standing&&(!limits||!Number.isFinite(limits.brave.monthlyUsd)||limits.brave.monthlyUsd<=0||limits.brave.monthlyUsd>10||!Number.isFinite(limits.brave.reserveUsd)||limits.brave.reserveUsd<.5||!Number.isSafeInteger(limits.brave.dailyRequests)||limits.brave.dailyRequests<1||limits.brave.dailyRequests>50||!Number.isFinite(limits.serper.allocationUsd)||limits.serper.allocationUsd<=0||limits.serper.allocationUsd>5||!Number.isSafeInteger(limits.serper.dailyRequests)||limits.serper.dailyRequests<1||limits.serper.dailyRequests>100||typeof p.productPublicationAllowed!=='boolean'||!Number.isSafeInteger(p.maxVenuesPerDay)||!Number.isSafeInteger(p.maxRequestsPerDay)||Number(p.maxVenuesPerDay)<1||Number(p.maxRequestsPerDay)<1))throw Error('STANDING_POLICY_SCOPE_INVALID');
 if(!p.enabled||!Number.isFinite(time)||!Number.isFinite(start)||(!standing&&!Number.isFinite(end))||time<start||time>=end)throw Error('STANDING_POLICY_INACTIVE');
 const positive=[p.version,...(p.quotaMode==='PER_RUN'?[p.maxVenuesPerRun,p.maxRequestsPerRun]:[p.maxVenuesPerDay,p.maxRequestsPerDay]),p.maxRequestsPerVenue,p.maxBatchVenues,p.minHostDelayMs,p.freshnessHours,p.maxAttempts,p.retryBackoffHours,p.stopAfterConsecutiveFailures];
 if(!p.policyId||positive.some(n=>!Number.isSafeInteger(n)||Number(n)<1)||p.maxRequestsPerVenue>14||p.maxBatchVenues>(p.quotaMode==='PER_RUN'?500:50)||(p.quotaMode==='PER_RUN'&&(Number(p.maxVenuesPerRun)>500||Number(p.maxRequestsPerRun)>2500))||p.minHostDelayMs<1000||p.maxAttempts>5||!Number.isFinite(p.paidProviderBudgetUsd)||p.paidProviderBudgetUsd<0||p.paidProviderBudgetUsd>(standing ? .05 : 0)||p.publicationAllowed!==false||p.outreachAllowed!==false||!p.countries.length||p.countries.some(c=>!['GB','ZA'].includes(c)))throw Error('STANDING_POLICY_SCOPE_INVALID');
 if([p.braveMaxRequestsPerRun,p.serperMaxRequestsPerRun].some(n=>n!==undefined&&(!Number.isSafeInteger(n)||n<0||n>500)))throw Error('STANDING_POLICY_PROVIDER_BUDGET_INVALID');
 if(p.actions&&(!Array.isArray(p.actions)||!p.actions.length||p.actions.some(a=>!['ENRICH_VERIFIED_VENUE','VERIFY_WEBSITE','DISCOVER_WEBSITE'].includes(a))))throw Error('STANDING_POLICY_ACTION_INVALID');
 if(p.allowedIdentityKeys&&(!Array.isArray(p.allowedIdentityKeys)||p.allowedIdentityKeys.length<1||p.allowedIdentityKeys.length>Number(p.maxVenuesPerDay??p.maxVenuesPerRun)
  ||new Set(p.allowedIdentityKeys).size!==p.allowedIdentityKeys.length
  ||p.allowedIdentityKeys.some(key=>!/^event_suite_resources:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key))))
  throw Error('STANDING_POLICY_IDENTITY_SCOPE_INVALID');
 return Object.freeze({...p,countries:[...p.countries]});
}
export function selectContinuousWork(items:DirectoryWork[],p:StandingPolicy,now:string){
 const selected:DirectoryWork[]=[],reuseCache:DirectoryWork[]=[],quarantined:DirectoryWork[]=[],websiteResolution:DirectoryWork[]=[],deferred:DirectoryWork[]=[];const hosts=new Set<string>(),identities=new Set<string>();const time=Date.parse(now);
 for(const item of items){
  if(!p.countries.includes(item.country)||(p.allowedIdentityKeys&&!p.allowedIdentityKeys.includes(item.identityKey))||item.suppressed||item.identityConflict||['BLOCKED','PROHIBITED','AMBIGUOUS','QUARANTINED'].includes(item.status)||item.attempts>=p.maxAttempts){quarantined.push(item);continue;}
  if(!item.gaps.length)continue;
  if(item.cacheObservedAt&&item.gaps.every(g=>(item.cacheSatisfiedGaps||[]).includes(g))&&Number.isFinite(Date.parse(item.cacheObservedAt))&&Date.parse(item.cacheObservedAt)<=time&&time-Date.parse(item.cacheObservedAt)<p.freshnessHours*3600000){reuseCache.push(item);continue;}
  let u:URL;try{u=new URL(item.verifiedSourceUrl)}catch{websiteResolution.push(item);continue;}
  const action=(item as DirectoryWork&{action?:DirectoryAction}).action??'ENRICH_VERIFIED_VENUE';
  if(!standingPolicyAllows(p,action))throw Error('STANDING_POLICY_ACTION_DENIED');
  if(u.protocol!=='https:'||u.username||u.password||!item.evidenceRef||(action==='VERIFY_WEBSITE'?item.entityType!=='UNKNOWN':!item.verifiedAt||!Number.isFinite(Date.parse(item.verifiedAt))||Date.parse(item.verifiedAt)>time||item.entityType!=='VENUE')){websiteResolution.push(item);continue;}
  if(item.nextAttemptAt&&(!Number.isFinite(Date.parse(item.nextAttemptAt))||Date.parse(item.nextAttemptAt)>time)){deferred.push(item);continue;}
  const adaptiveExtra=item.adaptiveExtraRequests??0;
  if(!Number.isInteger(adaptiveExtra)||adaptiveExtra<0||adaptiveExtra>ADAPTIVE_MAX_EXTRA_REQUESTS||!Number.isInteger(item.requestBudget)||item.requestBudget<1||item.requestBudget>p.maxRequestsPerVenue+adaptiveExtra)throw Error('WORK_REQUEST_BUDGET_INVALID');
  const host=u.hostname.toLowerCase();if(hosts.has(host)||identities.has(item.identityKey)||selected.length>=p.maxBatchVenues){deferred.push(item);continue;}
  hosts.add(host);identities.add(item.identityKey);selected.push(item);
 }
 return {selected,reuseCache,quarantined,websiteResolution,deferred};
}
/** The one formula for a send's receipt key. */
export const reservationKeyFor=(send:{policy:string;version:number;queue:string;attempt:number;day:string;runId:string|null;evidence:unknown;url:unknown})=>policyHash(send);
export function reservationFor(item:DirectoryWork,p:StandingPolicy,approvedHash:string,day:string):Reservation{
  return {...(item.runId?{runId:item.runId}:{}),policyId:p.policyId,policySha256:approvedHash,queueId:item.queueId,identityKey:item.identityKey,country:item.country,host:new URL(item.verifiedSourceUrl).hostname.toLowerCase(),requestBudget:item.requestBudget,day,action:(item as DirectoryWork&{action?:DirectoryAction}).action??'ENRICH_VERIFIED_VENUE',reservationKey:reservationKeyFor({policy:p.policyId,version:p.version,queue:item.queueId,attempt:item.attempts,day,runId:item.runId??null,evidence:item.evidenceRef,url:item.verifiedSourceUrl})};
}
/** What a finished visit writes on its receipt. */
export function settlement(receipt:ExecutionReceipt,attempts:number,backoffHours:number,now:string){
  const ok=!receipt.retryable&&['COMPLETED','PARTIAL'].includes(receipt.status);
  const state=ok?'COMPLETED':receipt.status==='BLOCKED'||receipt.retryable===false?'QUARANTINED':'RETRYABLE';
  const nextRetryAt=state==='RETRYABLE'?new Date(Math.max(Date.parse(now)+backoffHours*3600000*2**attempts,Number.isFinite(Date.parse(receipt.nextAttemptAt??''))?Date.parse(receipt.nextAttemptAt!):0)).toISOString():null;
  return {state,nextRetryAt};
}
/** Uses the existing AIRE executor via a supplied adapter. No crawler/provider implementation here. */
export async function runContinuousDirectoryTick(items:DirectoryWork[],policy:StandingPolicy,approvedHash:string,ledger:ContinuousLedger,execute:(item:DirectoryWork,reservation:Reservation)=>Promise<ExecutionReceipt>,now=new Date().toISOString(),deadlineAt?:number,resultUnderway?:()=>boolean){
 const p=validateStandingPolicy(policy,approvedHash,now),selection=selectContinuousWork(items,p,now),day=new Date(now).toISOString().slice(0,10);
 const result={selected:selection.selected.length,cacheReused:selection.reuseCache.length,quarantined:selection.quarantined.length,needsWebsiteResolution:selection.websiteResolution.length,deferred:selection.deferred.length,executed:0,denied:0,denialReasons:[] as string[],actualHttpRequestsKnown:0,actualRequestsUnknown:0,knownCostUsd:0,unknownCostReceipts:0,nextAttemptAt:null as string|null,stopped:null as string|null};let failures=0;
 const retainGuard=(value:string|null)=>{if(value&&Number.isFinite(Date.parse(value))&&Date.parse(value)>Date.parse(now)&&(!result.nextAttemptAt||Date.parse(value)>Date.parse(result.nextAttemptAt)))result.nextAttemptAt=value;};
 for(const item of selection.selected){
  if(p.quotaMode==='PER_RUN'&&!/^[a-f0-9-]{36}$/i.test(item.runId??''))throw Error('DIRECTORY_RUN_ID_REQUIRED');
  const reservation=reservationFor(item,p,approvedHash,day);
  if(!await ledger.reserve(reservation)){result.denied++;const reason=await ledger.denialReason?.(reservation);if(reason)result.denialReasons.push(reason);retainGuard(await ledger.nextEligibleAt?.(reservation)??null);continue;}
  result.executed++;
  let receipt:ExecutionReceipt;
  try{receipt=await withinDeadline(execute(item,reservation),deadlineAt,resultUnderway)}catch(error){
   failures++;result.actualRequestsUnknown++;result.unknownCostReceipts++;
   const nextRetryAt=new Date(Date.parse(now)+p.retryBackoffHours*3600000*2**item.attempts).toISOString();retainGuard(nextRetryAt);
   await ledger.complete({...reservation,state:'RETRYABLE',requestCount:null,costUsd:null,nextAttemptAt:nextRetryAt,error:error instanceof Error?error.message:'EXECUTION_FAILED',...(error instanceof Error&&error.message===DEADLINE_EXCEEDED?{incomplete:true,incompleteReason:DEADLINE_EXCEEDED}:{})});
   if(failures>=p.stopAfterConsecutiveFailures){result.stopped='CONSECUTIVE_FAILURE_LIMIT';break;}continue;
  }
  if(!Number.isSafeInteger(receipt.requestCount)||receipt.requestCount<0||receipt.requestCount>item.requestBudget||!Number.isFinite(receipt.costUsd)||receipt.costUsd<0||result.knownCostUsd+receipt.costUsd>p.paidProviderBudgetUsd){
   await ledger.complete({...reservation,state:'QUARANTINED',requestCount:Number.isFinite(receipt.requestCount)?receipt.requestCount:null,costUsd:Number.isFinite(receipt.costUsd)?receipt.costUsd:null,nextAttemptAt:null,error:'EXECUTOR_BUDGET_VIOLATION'});result.stopped='EXECUTOR_BUDGET_VIOLATION';break;
  }
  result.actualHttpRequestsKnown+=receipt.requestCount;result.knownCostUsd+=receipt.costUsd;
  failures=0;
  const {state,nextRetryAt}=settlement(receipt,item.attempts,p.retryBackoffHours,now);retainGuard(nextRetryAt);
  await ledger.complete({...reservation,state,requestCount:receipt.requestCount,costUsd:receipt.costUsd,resultRef:receipt.resultRef,nextAttemptAt:nextRetryAt,...(receipt.failureCode?{error:receipt.failureCode}:{}),...incompleteness(receipt)});
   if(receipt.failureCode&&['TERMINAL_URL_HISTORY_READ_FAILED','TERMINAL_URL_HISTORY_WRITE_FAILED'].includes(receipt.failureCode)){result.stopped=receipt.failureCode;break;}
  if(failures>=p.stopAfterConsecutiveFailures){result.stopped='CONSECUTIVE_FAILURE_LIMIT';break;}
 }
 return result;
}
