// Past its deadline a visit writes no result. Everything else it writes (page and URL history, audit) goes through
// as before: what was read is kept. A write begun just before the deadline ends within the database's own statement
// limit; no new attempt of the queue entry is reserved until the retry backoff has passed, and the store function
// never replaces a newer result that did not fail. Precondition: docs/quality/directory-visit-deadline.md.
import type {NexusResultStore} from '../executor.ts';

export const DEADLINE_EXCEEDED='DEADLINE_EXCEEDED';
/** The statement_timeout the database sets for the API's writes. The limit Nexus relies on is built on it. */
export const DATABASE_WRITE_LIMIT_MS=8_000;
const RESULTS=new Set(['nexus.research-result.v1','nexus.source-discovery-result.v1','nexus.source-discovery-result.v2']);

export function deadlineStore<T extends NexusResultStore>(store:T,deadlineAt:number):T{
 const limited=Object.create(store) as T;
 limited.set=async(key:string,result:Record<string,unknown>)=>{
  // Asked at the write itself: a long parse can pass the deadline before any timer has had a turn.
  if(RESULTS.has(String(result.contractVersion))&&Date.now()>deadlineAt)throw Error(DEADLINE_EXCEEDED);
  return store.set(key,result);
 };
 return limited;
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
