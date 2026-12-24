// A visit with a deadline writes results only under its claim. Everything else it writes (page and URL history,
// audit) goes through as before: what was read is kept.
import type {NexusResultStore} from '../executor.ts';

export const DEADLINE_EXCEEDED='DEADLINE_EXCEEDED';
export type VisitClaim={reservationKey:string;deadlineAt:number};
export type ClaimingStore=NexusResultStore&{setClaimed?:(key:string,result:Record<string,unknown>,claim:VisitClaim)=>Promise<void>};
const RESULTS=new Set(['nexus.research-result.v1','nexus.source-discovery-result.v1','nexus.source-discovery-result.v2']);

export function claimedStore<T extends ClaimingStore>(store:T,claim:VisitClaim):T{
 const claimed=Object.create(store) as T;
 claimed.set=async(key:string,result:Record<string,unknown>)=>{
  if(!RESULTS.has(String(result.contractVersion)))return store.set(key,result);
  // Asked here too: a long parse can pass the deadline before any timer has had a turn.
  if(Date.now()>claim.deadlineAt)throw Error(DEADLINE_EXCEEDED);
  return store.setClaimed?store.setClaimed(key,result,claim):store.set(key,result);
 };
 return claimed;
}

/** Ends the wait at the deadline. Work that fails or finishes after it counts as past it. */
export async function withinDeadline<T>(work:Promise<T>,deadlineAt:number|undefined):Promise<T>{
 if(deadlineAt===undefined)return work;
 let timer:ReturnType<typeof setTimeout>|undefined;
 work.catch(()=>{});
 try{
  const value=await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error(DEADLINE_EXCEEDED)),Math.max(0,deadlineAt-Date.now()));})]);
  if(Date.now()>deadlineAt)throw Error(DEADLINE_EXCEEDED);
  return value;
 }catch(error){throw Date.now()>=deadlineAt?Error(DEADLINE_EXCEEDED):error;}
 finally{if(timer)clearTimeout(timer);}
}
