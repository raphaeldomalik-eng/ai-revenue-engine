// Past its deadline a visit writes no result. Everything else it writes (page and URL history, audit) goes through
// as before: what was read is kept. A write begun just before the deadline ends within the database's own statement
// limit; no new attempt of the queue entry is reserved until the retry backoff has passed, and the store function
// never replaces a newer result that did not fail. Precondition: docs/quality/directory-visit-deadline.md.
import type {NexusResultStore} from '../executor.ts';

export const DEADLINE_EXCEEDED='DEADLINE_EXCEEDED';
/** The statement_timeout the database sets for the API's writes. The limit Nexus relies on is built on it. */
export const DATABASE_WRITE_LIMIT_MS=8_000;
/** How long the API may wait for a database connection before the statement starts (its default). */
export const DATABASE_POOL_WAIT_MS=10_000;
/** The client sets no limit of its own, so the wait for a result write past the deadline gets this one. */
export const RESULT_WRITE_WAIT_MS=20_000;
const RESULTS=new Set(['nexus.research-result.v1','nexus.source-discovery-result.v1','nexus.source-discovery-result.v2']);

/** `onResultWrite` is told when a result write begins in time: from then on the visit is waited for, not ended. */
export function deadlineStore<T extends NexusResultStore>(store:T,deadlineAt:number,onResultWrite?:()=>void):T{
 const limited=Object.create(store) as T;
 limited.set=async(key:string,result:Record<string,unknown>)=>{
  // Asked at the write itself: a long parse can pass the deadline before any timer has had a turn.
  if(RESULTS.has(String(result.contractVersion))){
   if(Date.now()>=deadlineAt)throw Error(DEADLINE_EXCEEDED);
   onResultWrite?.();
  }
  return store.set(key,result);
 };
 return limited;
}

/** Ends the wait at the deadline. Work that fails or finishes after it counts as past it, unless its result was
 * already being written: then it is waited for ``writeWaitMs`` more, so the receipt says what really happened. */
export async function withinDeadline<T>(work:Promise<T>,deadlineAt:number|undefined,resultUnderway:()=>boolean=()=>false,writeWaitMs=RESULT_WRITE_WAIT_MS):Promise<T>{
 if(deadlineAt===undefined)return work;
 let timer:ReturnType<typeof setTimeout>|undefined;
 work.catch(()=>{});
 try{
  const value=await Promise.race([work,new Promise<never>((_,reject)=>{const end=()=>reject(Error(DEADLINE_EXCEEDED));
   // A timer can fire a little before the clock reaches its time: then it waits out the rest.
   const due=()=>{const rest=deadlineAt-Date.now();if(rest>0)timer=setTimeout(due,rest);else if(resultUnderway())timer=setTimeout(end,writeWaitMs);else end();};
   timer=setTimeout(due,Math.max(0,deadlineAt-Date.now()));})]);
  if(Date.now()>=deadlineAt&&!resultUnderway())throw Error(DEADLINE_EXCEEDED);
  return value;
 }catch(error){throw Date.now()>=deadlineAt&&!resultUnderway()?Error(DEADLINE_EXCEEDED):error;}
 finally{if(timer)clearTimeout(timer);}
}
