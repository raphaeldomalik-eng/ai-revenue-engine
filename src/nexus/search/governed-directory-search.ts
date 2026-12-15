import {createHash} from 'node:crypto';
import type {PublicWebSearchProvider,PublicWebSearchResult} from '../official-website-discovery.ts';
import type {BraveSearchOptions} from './brave-public-web-search.ts';
import {DirectorySearchAllocationDeniedError} from './brave-public-web-search.ts';
import {createSerperPublicWebSearchProvider,createPublicWebSearchBudget,SERPER_RESOLVE_URL} from './serper-public-web-search.ts';

export function serperParameters(input:{query:string;country:'GB'|'ZA';maxResults:number;includeKnowledgeGraph?:boolean},options:{locality?:string;category?:string},places=false):Record<string,string|number>{
 return places?{provider:'serper-google-search',endpoint:'places',q:input.query.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase(),country:input.country,count:Math.min(10,input.maxResults),locality:options.locality??'',category:options.category??''}:
   {provider:'serper-google-search',q:input.query.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase(),country:input.country,count:Math.min(10,input.maxResults),locality:options.locality??'',category:options.category??'',...(input.includeKnowledgeGraph?{knowledgeGraph:1}:{})};
}

/** Serper uses the same durable reservation/cache contract as Brave. The local
 * adapter budget is an additional single-call guard, never shared budget proof. */
export function createGovernedSerperSearch(options:BraveSearchOptions):PublicWebSearchProvider {
 const usage={requests:0,cacheReused:0,reservedCreditMicroUsd:0,resolutionRequests:0,observedAt:undefined as string|undefined};
 return {id:'serper-google-search',usage,costModel:{kind:'ZERO_INCREMENTAL',currency:'USD',amountPerCall:0},async search(input){
  if(!options.apiKey?.trim()||!options.allowanceId||!options.requestKey)throw Error('SERPER_CONFIGURATION_REQUIRED');
  if(!['GB','ZA'].includes(input.country)||!input.query.trim()||input.query.length>400||!Number.isSafeInteger(input.maxResults)||input.maxResults<1)throw Error('SERPER_QUERY_INVALID');
  const parameters=serperParameters(input,options,false);
  const querySha256=createHash('sha256').update(JSON.stringify(parameters)).digest('hex');
  const reservation={allowanceId:options.allowanceId,requestKey:options.requestKey,querySha256,parameters,...(options.runId?{runId:options.runId}:{})};
  const reserved=await options.reserve(reservation);
  if(typeof reserved==='object'&&reserved.state==='CACHED'&&Array.isArray(reserved.results)){usage.cacheReused++;usage.observedAt=reserved.observedAt;return reserved.results;}
  if(reserved!==true&&(typeof reserved!=='object'||reserved.state!=='RESERVED'))throw new DirectorySearchAllocationDeniedError(typeof reserved==='object'&&'reason' in reserved?String(reserved.reason):'ALLOCATION_DENIED');
  usage.requests++;usage.reservedCreditMicroUsd+=typeof reserved==='object'?Number(reserved.reservedMicroUsd??0):0;
  try{
   let responsePayload:unknown;
   const fetchImpl:typeof fetch=async(url,init)=>{
    const resolving=String(url)===SERPER_RESOLVE_URL;
    if(resolving)usage.resolutionRequests++;
    const response=await (options.fetchImpl??fetch)(url,{...init,signal:AbortSignal.timeout(resolving?60000:10000)});
    let bytes=0;const chunks:Uint8Array[]=[];const reader=response.body?.getReader();
    if(reader)while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>131072){await reader.cancel();throw Error('SERPER_RESPONSE_TOO_LARGE');}chunks.push(part.value);}
    const body=Buffer.concat(chunks);
    if(!resolving&&response.ok)try{responsePayload=JSON.parse(body.toString('utf8'));}catch{}
    return new Response(body,{status:response.status,headers:response.headers});
   };
   let results=await createSerperPublicWebSearchProvider({apiKey:options.apiKey,budget:createPublicWebSearchBudget(1),fetchImpl}).search(input);
   if(input.includeKnowledgeGraph)results=withKnowledgeGraphWebsite(results,responsePayload,input.maxResults);
   usage.observedAt=new Date().toISOString();await options.complete?.(reservation,results,{provider:'serper-google-search',observedAt:usage.observedAt,requests:1,resolutionRequests:usage.resolutionRequests,responsePayload});return results;
  }catch{await options.fail?.(reservation,'SERPER_PROVIDER_FAILURE');throw Error('SERPER_PROVIDER_FAILURE');}
 }};
}

/** Unknown outcomes never trigger another purchase. Empty results and an
 * exhausted/inactive allocation may use the independently governed alternative. */
export function preferGovernedSearch(brave:PublicWebSearchProvider|null,serper:PublicWebSearchProvider|null):PublicWebSearchProvider|null {
 if(!brave)return serper;if(!serper)return brave;
 const primary=serper,alternative=brave;
 const usage={requests:0,cacheReused:0,reservedCreditMicroUsd:0,observedAt:undefined as string|undefined};
 const combined:PublicWebSearchProvider={id:primary.id,usage,costModel:{kind:'ZERO_INCREMENTAL',currency:'USD',amountPerCall:0},async search(input){
  let results:PublicWebSearchResult[]=[],primaryCompleted=false;
  try{results=await primary.search(input);primaryCompleted=true;}catch(error){if(!(error instanceof DirectorySearchAllocationDeniedError)||!['ALLOWANCE_INACTIVE','ALLOCATION_EXHAUSTED','RUN_PROVIDER_BUDGET','PROVIDER_BALANCE_LOW','ACCOUNT_BALANCE_LOW','MONTHLY_BUDGET','DAILY_PROVIDER_BUDGET','RATE_LIMIT','PROVIDER_PAUSED','MONTHLY_LIMIT_EXCEEDED','DAILY_LIMIT_EXCEEDED','PROVIDER_DAILY_BUDGET','PROVIDER_RATE_LIMIT','PROVIDER_ACCOUNT_RESERVE','PROVIDER_BALANCE_UNVERIFIED'].includes(error.reason))throw error;}
  let chosen=primary;
  if(!results.length){try{results=await alternative.search(input);chosen=alternative;}catch(error){
   // A completed primary observation remains valid when the alternative guard
   // refuses a request. Unknown provider outcomes still fail closed.
   if(!primaryCompleted||!(error instanceof DirectorySearchAllocationDeniedError))throw error;
  }}
  combined.id=chosen.id;
  for(const key of ['requests','cacheReused','reservedCreditMicroUsd'] as const)usage[key]=(primary.usage?.[key]??0)+(alternative.usage?.[key]??0);
  usage.observedAt=chosen.usage?.observedAt;return results;
 }};return combined;
}

/** Google's business panel names the venue's own website; it is offered first and still verified like any result. */
export function withKnowledgeGraphWebsite(results:PublicWebSearchResult[],payload:unknown,maxResults:number):PublicWebSearchResult[]{
 const kg=payload&&typeof payload==='object'?(payload as {knowledgeGraph?:{website?:unknown;title?:unknown;type?:unknown;description?:unknown}}).knowledgeGraph:null;
 if(!kg||typeof kg.website!=='string'||typeof kg.title!=='string')return results;
 let url:URL;try{url=new URL(kg.website);}catch{return results;}
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return results;
 const entry={url:url.href,title:kg.title.slice(0,500),snippet:('Google business profile website'+(typeof kg.type==='string'?': '+kg.type:'')).slice(0,500)};
 return [entry,...results.filter(r=>r.url!==entry.url)].slice(0,Math.max(1,Math.min(10,maxResults)));
}

export const SERPER_PLACES_URL='https://google.serper.dev/places';
/** Website, name and address of Google Maps listings. Listing websites are search evidence, never identity. */
export function mapSerperPlaces(payload:unknown,maxResults:number):PublicWebSearchResult[]{
 const places=payload&&typeof payload==='object'?(payload as {places?:unknown}).places:null;if(!Array.isArray(places))return [];
 const out:PublicWebSearchResult[]=[];
 for(const p of places){
  if(out.length>=Math.min(10,maxResults))break;
  if(!p||typeof p!=='object')continue;const {website,title,address}=p as {website?:unknown;title?:unknown;address?:unknown};
  if(typeof website!=='string'||typeof title!=='string')continue;
  try{const u=new URL(website);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)continue;out.push({url:u.href,title:title.slice(0,500),snippet:typeof address==='string'?address.slice(0,500):null});}catch{continue;}
 }
 return out;
}
/** Serper Places under the same durable reservation, cache and per-run budget as web search. */
export function createGovernedSerperPlacesSearch(options:BraveSearchOptions):PublicWebSearchProvider{
 const usage={requests:0,cacheReused:0,reservedCreditMicroUsd:0,observedAt:undefined as string|undefined};
 return {id:'serper-google-search',usage,costModel:{kind:'ZERO_INCREMENTAL',currency:'USD',amountPerCall:0},async search(input){
  if(!options.apiKey?.trim()||!options.allowanceId||!options.requestKey)throw Error('SERPER_CONFIGURATION_REQUIRED');
  if(input.country!=='GB'&&input.country!=='ZA'||!input.query.trim()||input.query.length>400)throw Error('SERPER_QUERY_INVALID');
  const parameters=serperParameters(input,options,true);
  const querySha256=createHash('sha256').update(JSON.stringify(parameters)).digest('hex');
  const reservation={allowanceId:options.allowanceId,requestKey:options.requestKey,querySha256,parameters,...(options.runId?{runId:options.runId}:{})};
  const reserved=await options.reserve(reservation);
  if(typeof reserved==='object'&&reserved.state==='CACHED'&&Array.isArray(reserved.results)){usage.cacheReused++;usage.observedAt=reserved.observedAt;return reserved.results;}
  if(reserved!==true&&(typeof reserved!=='object'||reserved.state!=='RESERVED'))throw new DirectorySearchAllocationDeniedError(typeof reserved==='object'&&'reason' in reserved?String(reserved.reason):'ALLOCATION_DENIED');
  usage.requests++;usage.reservedCreditMicroUsd+=typeof reserved==='object'?Number(reserved.reservedMicroUsd??0):0;
  try{
   const response=await (options.fetchImpl??fetch)(SERPER_PLACES_URL,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
    headers:{'X-API-KEY':options.apiKey,'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify({q:input.query,gl:input.country==='GB'?'uk':'za',hl:'en'})});
   let bytes=0;const chunks:Uint8Array[]=[];const reader=response.body?.getReader();
   if(reader)while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>131072){await reader.cancel();throw Error('SERPER_RESPONSE_TOO_LARGE');}chunks.push(part.value);}
   if(!response.ok)throw Error('SERPER_PROVIDER_FAILURE');
   const results=mapSerperPlaces(JSON.parse(Buffer.concat(chunks).toString('utf8')),input.maxResults);
   usage.observedAt=new Date().toISOString();await options.complete?.(reservation,results,{provider:'serper-google-search',endpoint:'places',observedAt:usage.observedAt,requests:1});return results;
  }catch{await options.fail?.(reservation,'SERPER_PROVIDER_FAILURE');throw Error('SERPER_PROVIDER_FAILURE');}
 }};
}