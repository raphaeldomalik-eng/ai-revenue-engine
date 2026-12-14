/**
 * Private SA render service: the existing standing directory-execute endpoint with a Playwright render adapter.
 * Binds to loopback only; exposure is via `tailscale serve` on the tailnet (see docs/operations/sa-render-worker.md).
 * Serves only POST /api/integrations/nexus/directory-execute, one request at a time. Never logs bodies or secrets.
 *
 * Run: node --experimental-strip-types scripts/directory-render-server.ts
 */
import {createServer,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import {pathToFileURL} from 'node:url';
import {handleDirectoryExecute,type DirectoryExecuteEnv} from '../src/nexus/source-discovery/directory-execute-handler.ts';
import {directoryBudgetAccountingRequired} from '../src/nexus/http.ts';
import {NEXUS_MAX_BODY_BYTES} from '../src/nexus/transport.ts';
import type {SourceDiscoveryExecutorOptions} from '../src/nexus/executor.ts';
import type {RenderAdapter} from '../src/nexus/source-discovery/render.ts';

export type EnvLike=Readonly<Record<string,string|undefined>>;
export const DIRECTORY_EXECUTE_PATH='/api/integrations/nexus/directory-execute';
const BUSY_RETRY_AFTER_SECONDS=30;

/** Names (never values) of required configuration that is absent or wrong. Empty means the service may start. */
export function missingRenderServerEnv(env:EnvLike):string[]{
 const missing:string[]=[];
 for(const name of ['NEXUS_DIRECTORY_STANDING_POLICY_ID','NEXUS_DIRECTORY_STANDING_POLICY_SHA256','NEXT_PUBLIC_SUPABASE_URL','NEXUS_HMAC_SECRET'] as const)
  if(!env[name]?.trim())missing.push(name);
 if(!env.SUPABASE_SECRET_KEY?.trim()&&!env.SUPABASE_SERVICE_ROLE_KEY?.trim())missing.push('SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY');
 // Per-host batch-budget accounting must be on; outside Vercel it is only on through this explicit flag.
 if(env.AIRE_DIRECTORY_BUDGET_ACCOUNTING?.trim()!=='required'||!directoryBudgetAccountingRequired(env))missing.push('AIRE_DIRECTORY_BUDGET_ACCOUNTING=required');
 return missing;
}

export type RenderServerOptions={
 env:EnvLike;
 renderAdapter:RenderAdapter;
 maxBodyBytes?:number;
 /** Test seam; defaults to the shared directory-execute handler. */
 handle?:(request:Request,env:DirectoryExecuteEnv,sourceDiscoveryOptions:SourceDiscoveryExecutorOptions)=>Promise<Response>;
 log?:(line:string)=>void;
};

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

export function createDirectoryRenderServer(options:RenderServerOptions):Server{
 const limit=options.maxBodyBytes??NEXUS_MAX_BODY_BYTES;
 const handle=options.handle??((request,env,sourceDiscoveryOptions)=>handleDirectoryExecute(request,env,{sourceDiscoveryOptions}));
 const log=options.log??(line=>console.log(line));
 const sourceDiscoveryOptions:SourceDiscoveryExecutorOptions={renderAdapter:options.renderAdapter};
 let busy=false;
 const server=createServer(async(req,res)=>{
  const path=(req.url??'').split('?')[0];
  if(path!==DIRECTORY_EXECUTE_PATH||req.method!=='POST'){req.resume();return reply(res,404,{code:'NOT_FOUND'});}
  if(busy){req.resume();return reply(res,503,{code:'RENDER_SERVICE_BUSY'},{'retry-after':String(BUSY_RETRY_AFTER_SECONDS)});}
  busy=true;const started=Date.now();let status=500;
  try{
   const body=await readCapped(req,limit);
   if(!body){status=413;res.on('finish',()=>req.destroy());reply(res,413,{code:'NEXUS_PAYLOAD_TOO_LARGE'},{connection:'close'});return;}
   const headers=new Headers();
   for(const name of ['content-type','x-nexus-timestamp','x-nexus-signature']){const value=req.headers[name];if(typeof value==='string')headers.set(name,value);}
   const request=new Request(`http://127.0.0.1${DIRECTORY_EXECUTE_PATH}`,{method:'POST',headers,body:new Uint8Array(body)});
   const response=await handle(request,options.env,sourceDiscoveryOptions);
   status=response.status;
   const out=Buffer.from(await response.arrayBuffer());
   const outHeaders:Record<string,string>={'content-length':String(out.length)};
   response.headers.forEach((value,name)=>{if(name==='content-type'||name==='retry-after')outHeaders[name]=value;});
   res.writeHead(status,outHeaders);res.end(out);
  }catch{
   status=500;if(!res.headersSent)reply(res,500,{code:'RENDER_SERVICE_FAILED'});else res.end();
  }finally{
   busy=false;
   // Status and duration only: no body, headers, URLs or configuration values.
   log(JSON.stringify({event:'directory_execute',status,durationMs:Date.now()-started}));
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
 const {createPlaywrightRenderAdapter,closeSharedBrowser}=await import('../src/nexus/source-discovery/render-playwright.ts');
 const server=createDirectoryRenderServer({env:process.env,renderAdapter:createPlaywrightRenderAdapter()});
 let stopping=false;
 const stop=async(signal:string)=>{
  if(stopping)return;stopping=true;
  console.log(JSON.stringify({event:'shutdown',signal}));
  server.close();
  await closeSharedBrowser();
  process.exit(0);
 };
 process.on('SIGTERM',()=>void stop('SIGTERM'));process.on('SIGINT',()=>void stop('SIGINT'));
 server.listen(port,'127.0.0.1',()=>console.log(JSON.stringify({event:'listening',host:'127.0.0.1',port})));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)void main();
