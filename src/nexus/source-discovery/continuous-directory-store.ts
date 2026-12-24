import type {SupabaseClient} from '@supabase/supabase-js';
import type {ContinuousLedger,Reservation,Completion} from './continuous-directory-policy.ts';
import {SupabaseNexusResultStore} from '../persistence.ts';
import {priorVerifications,type HistoryScope} from './verification-history.ts';
export class SupabaseDirectoryResultStore extends SupabaseNexusResultStore{
 private readonly directoryClient:SupabaseClient;
 constructor(directoryClient:SupabaseClient){super(directoryClient);this.directoryClient=directoryClient;}
 verificationHistory(scope:HistoryScope){return priorVerifications(this.directoryClient,scope);}
 async setClaimed(key:string,result:Record<string,unknown>,claim:{reservationKey:string;deadlineAt:number}){const {data,error}=await this.directoryClient.rpc('store_nexus_directory_result_claimed',{p_key:key,p_result:result,p_reservation_key:claim.reservationKey,p_deadline:new Date(claim.deadlineAt).toISOString()});if(error)throw error;if(!['STORED','REUSED'].includes(data?.state))throw Error(data?.state==='DEADLINE_EXCEEDED'?'DEADLINE_EXCEEDED':'DIRECTORY_RESULT_NOT_STORED');}
 override async set(key:string,result:Record<string,unknown>){const {data,error}=await this.directoryClient.rpc('store_nexus_directory_result',{p_key:key,p_result:result});if(error)throw error;if(!['STORED','REUSED'].includes(data?.state))throw Error('DIRECTORY_RESULT_NOT_STORED');}
}
/** Shared database reservations enforce budgets across workers, restarts and concurrent ticks. */
export class SupabaseContinuousDirectoryLedger implements ContinuousLedger{
 private readonly denials=new Map<string,string>();
 private readonly client:SupabaseClient;
 constructor(client:SupabaseClient){this.client=client;}
 async denialReason(reservation:Reservation){return this.denials.get(reservation.reservationKey)??null;}
 async isQuarantined(policyId:string,identityKey:string){const {data,error}=await this.client.from('nexus_directory_work_receipt').select('reservation_key').eq('policy_id',policyId).eq('identity_key',identityKey).eq('state','QUARANTINED').limit(1);if(error)throw error;return Boolean(data?.length);}
 async openReceipt(policyId:string,identityKey:string,queueId:string){const {data,error}=await this.client.from('nexus_directory_work_receipt').select('reservation_key,day').eq('policy_id',policyId).eq('identity_key',identityKey).eq('queue_id',queueId).eq('state','RESERVED').limit(1);if(error)throw error;return data?.[0]?{reservationKey:String(data[0].reservation_key),day:String(data[0].day)}:null;}
 async reserve(reservation:Reservation){const {data,error}=await this.client.rpc(reservation.runId?'reserve_nexus_directory_run_work':'reserve_nexus_directory_work',{p_reservation:reservation});if(error)throw error;if(data?.state!=='RESERVED'&&typeof data?.reason==='string')this.denials.set(reservation.reservationKey,data.reason);return data?.state==='RESERVED';}
 async nextEligibleAt(reservation:Reservation){
  // Mirror the existing reservation guard across policy epochs. This is a
  // read of the original receipts; no retry date or usage history is changed.
  const {data,error}=await this.client.from('nexus_directory_work_receipt').select('queue_id,state,next_attempt_at,lease_until').eq('identity_key',reservation.identityKey).in('state',['RESERVED','RETRYABLE']);if(error)throw error;
  const reason=this.denials.get(reservation.reservationKey);
  const daily=reason&&['DAILY_REQUEST_BUDGET','DAILY_VENUE_BUDGET','DAILY_BUDGET'].includes(reason)?[Date.parse(new Date().toISOString().slice(0,10))+86400000]:[];
  const dates=[...daily,...(data??[]).flatMap(row=>row.state==='RESERVED'?[Date.parse(row.lease_until)]:row.queue_id===reservation.queueId?[Date.parse(row.next_attempt_at)]:[])].filter(time=>Number.isFinite(time)&&time>Date.now());
  return dates.length?new Date(Math.max(...dates)).toISOString():null;
 }
 async complete(receipt:Completion){const {data,error}=await this.client.rpc('complete_nexus_directory_work',{p_receipt:receipt});if(error)throw error;if(data?.state!=='RECORDED')throw Error('DIRECTORY_RECEIPT_NOT_RECORDED');}
}
