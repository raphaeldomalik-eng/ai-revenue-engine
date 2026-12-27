/**
 * Private SA render service: the existing standing directory-execute and directory-verify endpoints with a Playwright
 * render adapter. Binds to loopback only; exposure is via `tailscale serve` on the tailnet (see docs/operations/sa-render-worker.md).
 * Serves POST /api/integrations/nexus/directory-execute and POST /api/integrations/nexus/directory-verify, sharing one
 * request slot, the read-only POST /api/integrations/nexus/directory-outcome, which takes no slot, plus unauthenticated GET /healthz (no secrets, no database read). directory-search and directory-run stay on Vercel.
 * Never logs bodies, headers, URLs or configuration values.
 *
 * Run: node --experimental-strip-types scripts/directory-render-server.ts
 */
import {createServer,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import {existsSync,statfsSync} from 'node:fs';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {handleDirectoryExecute,type DirectoryExecuteEnv} from '../src/nexus/source-discovery/directory-execute-handler.ts';
import {handleDirectoryVerify} from '../src/nexus/source-discovery/directory-verify-handler.ts';
import {handleDirectoryOutcome} from '../src/nexus/source-discovery/directory-outcome.ts';
import {handleResearchJobRequest} from '../src/nexus/research-job.ts';
import {researchJobReader,type ReadClient} from '../src/nexus/research-job-store.ts';
import {hostedWorkerGate,runHostedBatch} from '../src/pipeline/hosted.ts';
import {PipelineStore,supabaseRpc} from '../src/pipeline/store.ts';
import {directoryBudgetAccountingRequired} from '../src/nexus/http.ts';
import {NEXUS_MAX_BODY_BYTES} from '../src/nexus/transport.ts';
import type {SourceDiscoveryExecutorOptions} from '../src/nexus/executor.ts';
import type {RenderAdapter} from '../src/nexus/source-discovery/render.ts';
import type {DocumentCache} from '../src/nexus/source-discovery/types.ts';
import {evidenceArchiveFromEnv,type FileEvidenceArchive} from '../src/nexus/source-discovery/evidence-archive.ts';

export type EnvLike=Readonly<Record<string,string|undefined>>;
export const DIRECTORY_EXECUTE_PATH='/api/integrations/nexus/directory-execute';
export const DIRECTORY_VERIFY_PATH='/api/integrations/nexus/directory-verify';
export const RESEARCH_JOB_PATH='/api/nexus/research-job';
export const DIRECTORY_OUTCOME_PATH='/api/integrations/nexus/directory-outcome';
export const HEALTH_PATH='/healthz';
export const DEFAULT_REQUEST_TIMEOUT_MS=280_000;
const BUSY_RETRY_AFTER_SECONDS=30;
const DEFAULT_DISK_PATH='/var/lib/aire-render';
const LATENCY_WINDOW=50;
const ROUTES={[DIRECTORY_EXECUTE_PATH]:'directory-execute',[DIRECTORY_VERIFY_PATH]:'directory-verify',[RESEARCH_JOB_PATH]:'research-job'} as const;
type RouteName=(typeof ROUTES)[keyof typeof ROUTES];

/** Names (never values) of required configuration that is absent or wrong. Empty means the service may start. */
export function missingRenderServerEnv(env:EnvLike):string[]{
 const missing:string[]=[];
 // Both directory-execute and directory-verify read exactly these; the NEXUS_DIRECTORY_AUDIT_* selector is optional.
 for(const name of ['NEXUS_DIRECTORY_STANDING_POLICY_ID','NEXUS_DIRECTORY_STANDING_POLICY_SHA256','NEXT_PUBLIC_SUPABASE_URL','NEXUS_HMAC_SECRET'] as const)
  if(!env[name]?.trim())missing.push(name);
 if(!env.SUPABASE_SECRET_KEY?.trim()&&!env.SUPABASE_SERVICE_ROLE_KEY?.trim())missing.push('SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY');
 // Per-host batch-budget accounting must be on; outside Vercel it is only on through this explicit flag.
 if(env.AIRE_DIRECTORY_BUDGET_ACCOUNTING?.trim()!=='required'||!directoryBudgetAccountingRequired(env))missing.push('AIRE_DIRECTORY_BUDGET_ACCOUNTING=required');
 const timeout=env.AIRE_REQUEST_TIMEOUT_MS?.trim();
 if(timeout&&!(Number.isInteger(Number(timeout))&&Number(timeout)>=1000))missing.push('AIRE_REQUEST_TIMEOUT_MS');
 return missing;
}

/** A git SHA only; anything else is reported as 'unknown' so /healthz cannot echo configuration. */
export function releaseVersion(env:EnvLike):string{
 const sha=env.AIRE_RELEASE_SHA?.trim();
 return sha&&/^[0-9a-f]{7,40}$/i.test(sha)?sha.toLowerCase():'unknown';
}

export type BrowserStats={launched:boolean;restarts:number};
export type RenderServerOptions={
 env:EnvLike;
 renderAdapter:RenderAdapter;
 maxBodyBytes?:number;
 /** Per-request hard timeout; on expiry the caller gets 504 and the slot is freed. */
 requestTimeoutMs?:number;
 /** Called after a timeout, e.g. to close the shared browser so in-flight rendering stops (it relaunches on the next request). */
 onTimeout?:()=>void|Promise<void>;
 browserStats?:()=>BrowserStats;
 /** Test seams; default to the shared route handlers and host probes. */
 handle?:(request:Request,env:DirectoryExecuteEnv,sourceDiscoveryOptions:SourceDiscoveryExecutorOptions,deadlineAt:number)=>Promise<Response>;
 handleVerify?:(request:Request,env:DirectoryExecuteEnv,renderAdapter:RenderAdapter,deadlineAt:number,documentCache?:DocumentCache)=>Promise<Response>;
 handleResearchJob?:(request:Request,env:EnvLike,renderAdapter:RenderAdapter)=>Promise<Response>;
 handleOutcome?:(request:Request,env:EnvLike)=>Promise<Response>;
 diskFreeMb?:()=>number|null;
 /** MI-18 SA raw-evidence archive (absent/null = off). The music research lane reads and writes it; directory-execute/verify only write. */
 evidenceArchive?:FileEvidenceArchive|null;
 log?:(line:string)=>void;
};

const mb=(bytes:number)=>Math.round(bytes/1048576);

function defaultDiskFreeMb():number|null{
 try{const path=existsSync(DEFAULT_DISK_PATH)?DEFAULT_DISK_PATH:process.cwd();const s=statfsSync(path);return mb(Number(s.bavail)*Number(s.bsize));}catch{return null;}
}

function percentile(values:number[],p:number):number|null{
 if(!values.length)return null;
 const sorted=[...values].sort((a,b)=>a-b);
 return sorted[Math.min(sorted.length-1,Math.max(0,Math.ceil(p/100*sorted.length)-1))];
}

/** Counts only: receipt.actualHttpRequestsKnown and any crawl observability renderedPages. Never URLs or text. */
export function receiptCounts(body:unknown):{crawlRequests?:number;renderedPages?:number}{
 const out:{crawlRequests?:number;renderedPages?:number}={};
 if(!body||typeof body!=='object')return out;
 const receipt=(body as {receipt?:{actualHttpRequestsKnown?:unknown}}).receipt;
 if(typeof receipt?.actualHttpRequestsKnown==='number')out.crawlRequests=receipt.actualHttpRequestsKnown;
 let rendered:number|undefined,visited=0;
 const walk=(value:unknown,depth:number)=>{
  if(!value||typeof value!=='object'||depth>8||++visited>5000)return;
  if(Array.isArray(value)){for(const item of value)walk(item,depth+1);return;}
  for(const [key,child] of Object.entries(value)){
   if(key==='renderedPages'&&typeof child==='number')rendered=(rendered??0)+child;
   else walk(child,depth+1);
  }
 };
 walk((body as {result?:unknown}).result,0);
 if(rendered!==undefined)out.renderedPages=rendered;
 return out;
}

function reply(res:ServerResponse,status:number,body:Record<string,unknown>,headers:Record<string,string>={}){
 const text=JSON.stringify(body);
 res.writeHead(status,{'content-type':'application/json','content-length':String(Buffer.byteLength(text)),...headers});
 res.end(text);
}

async function readCapped(req:IncomingMessage,limit:number):Promise<Buffer|null>{
 const declared=Number(req.headers['content-length']);
 if(Number.isFinite(declared)&&declared>limit)return null;
 const chunks:Buffer[]=[];let length=0;
 for await(const chunk of req){length+=(chunk as Buffer).length;if(length>limit)return null;chunks.push(chunk as Buffer);}
 return Buffer.concat(chunks);
}

const TIMED_OUT=Symbol('timeout');

export function createDirectoryRenderServer(options:RenderServerOptions):Server{
 const limit=options.maxBodyBytes??NEXUS_MAX_BODY_BYTES;
 const timeoutMs=options.requestTimeoutMs??DEFAULT_REQUEST_TIMEOUT_MS;
 const handleExecute=options.handle??((request,env,sourceDiscoveryOptions,deadlineAt)=>handleDirectoryExecute(request,env,{sourceDiscoveryOptions,deadlineAt}));
 const handleVerify=options.handleVerify??((request,env,renderAdapter,deadlineAt,documentCache)=>handleDirectoryVerify(request,env,{renderAdapter,deadlineAt,...(documentCache?{documentCache}:{})}));
 const handleResearchJob=options.handleResearchJob??((request,env,renderAdapter)=>{
  const enabled=env.AIRE_NEXUS_RESEARCH_JOB_ENABLED?.trim()==='true';
  const secret=env.NEXUS_HMAC_SECRET?.trim()??'';
  const gate=enabled?hostedWorkerGate(env as NodeJS.ProcessEnv):null;
  const client=gate?.ok?gate.client:null;
  return handleResearchJobRequest(request,{
   enabled,secret,
   store:client?new PipelineStore(supabaseRpc(client)):null,
   readTree:client?researchJobReader(client as unknown as ReadClient):null,
   run:client?(workerId,batchSize,acceptanceRun)=>runHostedBatch(client,workerId,batchSize,acceptanceRun,{renderAdapter,renderTourWidgets:true,...(options.evidenceArchive?{documentCache:options.evidenceArchive}:{})}):null,
  });
 });
 const handleOutcome=options.handleOutcome??((request,env)=>handleDirectoryOutcome(request,env));
 const log=options.log??(line=>console.log(line));
 const diskFreeMb=options.diskFreeMb??defaultDiskFreeMb;
 const visitArchive=options.evidenceArchive?.writeOnly();
 const sourceDiscoveryOptions:SourceDiscoveryExecutorOptions={renderAdapter:options.renderAdapter,...(visitArchive?{documentCache:visitArchive}:{})};
 const version=releaseVersion(options.env);
 const startedAt=Date.now();
 const counters={total:0,ok:0,busy503:0,errors:0,lastDurationMs:null as number|null};
 const durations:number[]=[];
 let busy=false;

 const health=()=>{
  const memory=process.memoryUsage();
  const browser=options.browserStats?.()??{launched:false,restarts:0};
  return {ok:true,version,busy,uptimeSec:Math.round((Date.now()-startedAt)/1000),
   browser:{launched:Boolean(browser.launched),restarts:Number(browser.restarts)||0},
   process:{rssMb:mb(memory.rss),heapMb:mb(memory.heapUsed)},
   host:{loadavg1:Math.round(os.loadavg()[0]*100)/100,cpuCount:os.availableParallelism?.()??os.cpus().length,freeMemMb:mb(os.freemem()),totalMemMb:mb(os.totalmem()),diskFreeMb:diskFreeMb()},
   requests:{...counters,p50Ms:percentile(durations,50),p95Ms:percentile(durations,95)},
   evidenceArchive:options.evidenceArchive?options.evidenceArchive.stats():{enabled:false}};
 };

 const server=createServer(async(req,res)=>{
  const path=(req.url??'').split('?')[0];
  if(path===HEALTH_PATH&&req.method==='GET'){req.resume();return reply(res,200,health(),{'cache-control':'no-store'});}
  // Recovery reads must answer while a visit holds the slot, and they start nothing, so they take no slot.
  if(req.method==='POST'&&path===DIRECTORY_OUTCOME_PATH){
   try{
    const body=await readCapped(req,limit);
    if(!body){res.on('finish',()=>req.destroy());return reply(res,413,{code:'NEXUS_PAYLOAD_TOO_LARGE'},{connection:'close'});}
    const headers=new Headers();
    for(const name of ['content-type','x-nexus-timestamp','x-nexus-signature']){const value=req.headers[name];if(typeof value==='string')headers.set(name,value);}
    const response=await handleOutcome(new Request(`http://127.0.0.1${path}`,{method:'POST',headers,body:new Uint8Array(body)}),options.env);
    const out=Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status,{'content-type':'application/json','content-length':String(out.length),'cache-control':'no-store'});return res.end(out);
   }catch{if(!res.headersSent)return reply(res,500,{code:'RENDER_SERVICE_FAILED'});return res.end();}
  }
  const route:RouteName|undefined=req.method==='POST'?ROUTES[path as keyof typeof ROUTES]:undefined;
  if(!route){req.resume();return reply(res,404,{code:'NOT_FOUND'});}
  counters.total++;
  if(busy){counters.busy503++;req.resume();return reply(res,503,{code:'RENDER_SERVICE_BUSY'},{'retry-after':String(BUSY_RETRY_AFTER_SECONDS)});}
  busy=true;const started=Date.now();let status=500;let counts:ReturnType<typeof receiptCounts>={};
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const body=await readCapped(req,limit);
   if(!body){status=413;res.on('finish',()=>req.destroy());reply(res,413,{code:'NEXUS_PAYLOAD_TOO_LARGE'},{connection:'close'});return;}
   const headers=new Headers();
   for(const name of ['content-type','x-nexus-timestamp','x-nexus-signature','x-nexus-cache-only']){const value=req.headers[name];if(typeof value==='string')headers.set(name,value);}
   const request=new Request(`http://127.0.0.1${path}`,{method:'POST',headers,body:new Uint8Array(body)});
   const work=route==='directory-execute'
    ?handleExecute(request,options.env,sourceDiscoveryOptions,started+timeoutMs)
    :route==='directory-verify'
     ?handleVerify(request,options.env,options.renderAdapter,started+timeoutMs,visitArchive)
     :handleResearchJob(request,options.env,options.renderAdapter);
   work.catch(()=>{});// an abandoned (timed-out) request must not raise an unhandled rejection
   const timeout=new Promise<typeof TIMED_OUT>(resolve=>{timer=setTimeout(()=>resolve(TIMED_OUT),timeoutMs);});
   const response=await Promise.race([work,timeout]);
   if(response===TIMED_OUT){
    status=504;reply(res,504,{code:'RENDER_SERVICE_TIMEOUT'});
    try{await options.onTimeout?.();}catch{}
    return;
   }
   status=response.status;
   const out=Buffer.from(await response.arrayBuffer());
   if((response.headers.get('content-type')??'').includes('json')&&out.length<=8_000_000){try{counts=receiptCounts(JSON.parse(out.toString('utf8')));}catch{}}
   const outHeaders:Record<string,string>={'content-length':String(out.length)};
   response.headers.forEach((value,name)=>{if(name==='content-type'||name==='retry-after')outHeaders[name]=value;});
   res.writeHead(status,outHeaders);res.end(out);
  }catch{
   status=500;if(!res.headersSent)reply(res,500,{code:'RENDER_SERVICE_FAILED'});else res.end();
  }finally{
   if(timer)clearTimeout(timer);
   busy=false;
   const durationMs=Date.now()-started;
   counters.lastDurationMs=durationMs;
   if(status>=200&&status<300)counters.ok++;else if(status>=500)counters.errors++;
   durations.push(durationMs);if(durations.length>LATENCY_WINDOW)durations.shift();
   // Route, status, duration and counts only: no body, headers, URLs or configuration values.
   log(JSON.stringify({event:'directory_request',route,status,durationMs,...counts,rssMb:mb(process.memoryUsage().rss)}));
  }
 });
 server.headersTimeout=15_000;server.requestTimeout=60_000;
 return server;
}

async function main(){
 const missing=missingRenderServerEnv(process.env);
 if(missing.length){console.error(JSON.stringify({event:'startup_refused',missing}));process.exit(78);}
 const port=Number(process.env.AIRE_RENDER_PORT||8787);
 if(!Number.isInteger(port)||port<1||port>65535){console.error(JSON.stringify({event:'startup_refused',missing:['AIRE_RENDER_PORT']}));process.exit(78);}
 const requestTimeoutMs=Number(process.env.AIRE_REQUEST_TIMEOUT_MS?.trim()||DEFAULT_REQUEST_TIMEOUT_MS);
 let evidenceArchive:FileEvidenceArchive|null=null;
 try{evidenceArchive=evidenceArchiveFromEnv(process.env);}catch{console.error(JSON.stringify({event:'startup_refused',missing:['AIRE_EVIDENCE_ARCHIVE_*']}));process.exit(78);}
 const {createPlaywrightRenderAdapter,closeSharedBrowser,sharedBrowserStats}=await import('../src/nexus/source-discovery/render-playwright.ts');
 const server=createDirectoryRenderServer({env:process.env,renderAdapter:createPlaywrightRenderAdapter(),requestTimeoutMs,
  browserStats:sharedBrowserStats,onTimeout:closeSharedBrowser,evidenceArchive});
 let stopping=false;
 const stop=async(signal:string)=>{
  if(stopping)return;stopping=true;
  console.log(JSON.stringify({event:'shutdown',signal}));
  server.close();
  await closeSharedBrowser();
  process.exit(0);
 };
 process.on('SIGTERM',()=>void stop('SIGTERM'));process.on('SIGINT',()=>void stop('SIGINT'));
 server.listen(port,'127.0.0.1',()=>console.log(JSON.stringify({event:'listening',host:'127.0.0.1',port,version:releaseVersion(process.env),requestTimeoutMs})));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)void main();
