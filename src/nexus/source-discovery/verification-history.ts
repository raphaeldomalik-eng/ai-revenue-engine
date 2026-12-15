import type {SupabaseClient} from '@supabase/supabase-js';
import {createHash} from 'node:crypto';
import {countryConflict} from '../venue-geography.ts';

export type HistoryScope={identityKey:string;policyId:string;policySha256:string;country:string;requestId:string;since:string};
type Decision={state:string;reason:string;url:string|null;evidenceRef?:string|null};
export type PreviousDecision=Decision & {requestId:string;observedAt:string;seed:string};

export function verificationKey(id:string){
 const h=createHash('sha256').update('directory-verification-v1:'+id).digest('hex');
 return [h.slice(0,8),h.slice(8,12),'5'+h.slice(13,16),'8'+h.slice(17,20),h.slice(20,32)].join('-');
}

/** Resolve only this subject's completed verification attempts. Neither a
 * domain match nor a previous approval grants authority for a new request. */
export async function priorVerifications(client:SupabaseClient,scope:HistoryScope):Promise<PreviousDecision[]>{
 const {data,error}=await client.from('nexus_directory_work_receipt').select('receipt')
  .eq('identity_key',scope.identityKey).eq('policy_id',scope.policyId).eq('country',scope.country)
  .eq('receipt->>action','VERIFY_WEBSITE').eq('receipt->>policySha256',scope.policySha256)
  .gte('completed_at',scope.since).order('completed_at',{ascending:false}).limit(20);
 if(error)throw Error('DIRECTORY_HISTORY_UNAVAILABLE');
 const keys=new Map<string,string>();
 for(const {receipt} of data??[]){
  const id=receipt?.resultRef;
  if(typeof id==='string'&&id!==scope.requestId)keys.set(verificationKey(id),id);
 }
 if(!keys.size)return [];
 const rows=await client.from('nexus_executor_results')
  .select('idempotency_key,reservation:result_payload->directoryReservation,decision:result_payload->directoryVerification,observed:result_payload->>observedAt,id:result_payload->>requestId,identity:result_payload->evidence->0->payload->identityFacts')
  .in('idempotency_key',[...keys.keys()]);
 if(rows.error)throw Error('DIRECTORY_HISTORY_UNAVAILABLE');
 const history:PreviousDecision[]=[];
 for(const row of rows.data??[]){
  const r=row.reservation as Record<string,string>|null,d=row.decision as Decision|null;
  if(keys.get(row.idempotency_key)!==row.id||r?.identityKey!==scope.identityKey||r?.policyId!==scope.policyId||
   r?.policySha256!==scope.policySha256||r?.country!==scope.country||r?.action!=='VERIFY_WEBSITE'||!d?.state||
   !(Date.parse(row.observed)>=Date.parse(scope.since)))continue;
  const foreign=(scope.country==='GB'||scope.country==='ZA')&&Array.isArray(row.identity)&&countryConflict(row.identity,scope.country);
  history.push({requestId:row.id,observedAt:row.observed,seed:r.host,state:foreign?'UNVERIFIED':d.state,
   reason:foreign?'ADDRESS_COUNTRY_CONFLICT':d.reason,url:d.url,evidenceRef:d.evidenceRef});
 }
 return history.sort((a,b)=>a.observedAt.localeCompare(b.observedAt));
}

export function reconcileVerification(previous:PreviousDecision[],current:Decision,seed:string){
 const verified=previous.filter(p=>p.state==='VERIFIED'&&p.url&&p.evidenceRef);
 const site=(url:string)=>url.replace(/^https:\/\/www\./,'https://').replace(/\/$/,'');
 const conflict=/CONFLICT/.test(current.reason)||
  new Set([...verified.map(v=>site(v.url!)),...(current.state==='VERIFIED'&&current.url?[site(current.url)]:[])]).size>1||
  previous.some(p=>/CONFLICT/.test(p.reason)&&p.seed===new URL(seed).hostname);
 const disposition=conflict?'RECONCILIATION_REQUIRED':current.state==='VERIFIED'?'CURRENT_VERIFIED':
  verified.length?'PRIOR_VERIFICATION_RETAINED':'UNRESOLVED';
 return {disposition,previous,current,canonicalMutationAllowed:false,publicationAllowed:false};
}
