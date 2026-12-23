import test,{after,before} from 'node:test';import assert from 'node:assert/strict';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import {createDirectoryRenderServer,missingRenderServerEnv,releaseVersion,receiptCounts,DIRECTORY_EXECUTE_PATH,DIRECTORY_VERIFY_PATH,DIRECTORY_OUTCOME_PATH,HEALTH_PATH,type RenderServerOptions} from '../scripts/directory-render-server.ts';
import type {SourceDiscoveryExecutorOptions} from '../src/nexus/executor.ts';
import type {RenderAdapter} from '../src/nexus/source-discovery/render.ts';

const secretValue='never-log-this-secret';
const env={NEXUS_DIRECTORY_STANDING_POLICY_ID:'p',NEXUS_DIRECTORY_STANDING_POLICY_SHA256:'h',NEXT_PUBLIC_SUPABASE_URL:'https://db.example',SUPABASE_SECRET_KEY:secretValue,NEXUS_HMAC_SECRET:secretValue,AIRE_DIRECTORY_BUDGET_ACCOUNTING:'required',AIRE_RELEASE_SHA:'ABCDEF1234567'};
const renderAdapter={name:'fake-adapter',render:async()=>({finalUrl:'https://x.example/',html:''})};
type Call={route:'execute'|'verify';body:string;signature:string|null;cacheOnly:string|null;options?:SourceDiscoveryExecutorOptions;adapter?:RenderAdapter;env:unknown};
const calls:Call[]=[];
const logs:string[]=[];
let gate:Promise<void>|null=null;
const okBody={result:{crawl:{observability:{renderedPages:2}},nested:[{renderedPages:1}]},receipt:{actualHttpRequestsKnown:5}};
const outcomeReads:string[]=[];
const server=createDirectoryRenderServer({handleOutcome:async(request)=>{outcomeReads.push(await request.text());return Response.json({outcome:'UNKNOWN'});},env,renderAdapter,maxBodyBytes:1024,log:line=>logs.push(line),browserStats:()=>({launched:true,restarts:3}),diskFreeMb:()=>1234,
 handle:async(request,handlerEnv,options)=>{calls.push({route:'execute',body:await request.text(),signature:request.headers.get('x-nexus-signature'),cacheOnly:request.headers.get('x-nexus-cache-only'),options,env:handlerEnv});if(gate)await gate;return Response.json(okBody,{headers:{'retry-after':'7','set-cookie':'x=1'}});},
 handleVerify:async(request,handlerEnv,adapter)=>{calls.push({route:'verify',body:await request.text(),signature:request.headers.get('x-nexus-signature'),cacheOnly:request.headers.get('x-nexus-cache-only'),adapter,env:handlerEnv});if(gate)await gate;return Response.json({ok:'verify'});}});
let base='';
const listen=async(s:Server)=>{await new Promise<void>(resolve=>s.listen(0,'127.0.0.1',resolve));return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;};
before(async()=>{base=await listen(server);});
after(async()=>{await new Promise(resolve=>server.close(resolve));});
const post=(body='{"marker":"body-content"}',path=DIRECTORY_EXECUTE_PATH,at=()=>base)=>fetch(at()+path+'?token=query-secret',{method:'POST',headers:{'content-type':'application/json','x-nexus-signature':'sig','x-nexus-timestamp':'1','x-nexus-cache-only':'true'},body});
const waitFor=async(n:number)=>{while(calls.length<n)await new Promise(r=>setTimeout(r,5));};

test('startup refuses missing configuration and missing mandatory budget accounting by name only',()=>{
 assert.deepEqual(missingRenderServerEnv(env),[]);
 assert.deepEqual(missingRenderServerEnv({...env,SUPABASE_SECRET_KEY:undefined,SUPABASE_SERVICE_ROLE_KEY:'legacy'}),[]);
 assert.deepEqual(missingRenderServerEnv({...env,AIRE_DIRECTORY_BUDGET_ACCOUNTING:'optional'}),['AIRE_DIRECTORY_BUDGET_ACCOUNTING=required']);
 assert.deepEqual(missingRenderServerEnv({...env,AIRE_REQUEST_TIMEOUT_MS:'soon'}),['AIRE_REQUEST_TIMEOUT_MS']);
 assert.deepEqual(missingRenderServerEnv({...env,AIRE_REQUEST_TIMEOUT_MS:'120000'}),[]);
 const missing=missingRenderServerEnv({});
 assert.deepEqual(missing,['NEXUS_DIRECTORY_STANDING_POLICY_ID','NEXUS_DIRECTORY_STANDING_POLICY_SHA256','NEXT_PUBLIC_SUPABASE_URL','NEXUS_HMAC_SECRET','SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY','AIRE_DIRECTORY_BUDGET_ACCOUNTING=required']);
 assert.equal(JSON.stringify(missingRenderServerEnv({...env,NEXUS_HMAC_SECRET:''})).includes(secretValue),false);
});

test('release version is a git SHA or unknown, never arbitrary configuration',()=>{
 assert.equal(releaseVersion(env),'abcdef1234567');
 assert.equal(releaseVersion({AIRE_RELEASE_SHA:secretValue}),'unknown');
 assert.equal(releaseVersion({}),'unknown');
});

test('serves only the two POST directory routes and GET /healthz; search and run stay on Vercel',async()=>{
 const before=calls.length;
 assert.equal((await fetch(base+'/')).status,404);
 assert.equal((await fetch(base+DIRECTORY_EXECUTE_PATH)).status,404);
 assert.equal((await fetch(base+DIRECTORY_VERIFY_PATH)).status,404);
 assert.equal((await fetch(base+DIRECTORY_EXECUTE_PATH,{method:'PUT',body:'{}'})).status,404);
 assert.equal((await fetch(base+HEALTH_PATH,{method:'POST',body:'{}'})).status,404);
 for(const path of ['/api/integrations/nexus/execute','/api/integrations/nexus/directory-search','/api/integrations/nexus/directory-run',DIRECTORY_EXECUTE_PATH+'/x'])
  assert.equal((await post('{}',path)).status,404);
 assert.equal(calls.length,before);
});

test('rejects an oversize body before the handler runs',async()=>{
 const before=calls.length;
 const response=await post('x'.repeat(4096));
 assert.equal(response.status,413);assert.deepEqual(await response.json(),{code:'NEXUS_PAYLOAD_TOO_LARGE'});
 assert.equal(calls.length,before);
});

test('execute: injects the render adapter and forwards the signed body and headers only',async()=>{
 const response=await post();
 assert.equal(response.status,200);assert.deepEqual(await response.json(),okBody);
 assert.equal(response.headers.get('retry-after'),'7');assert.equal(response.headers.get('set-cookie'),null);
 const call=calls.at(-1)!;
 assert.equal(call.route,'execute');assert.equal(call.options!.renderAdapter,renderAdapter);assert.equal(call.body,'{"marker":"body-content"}');assert.equal(call.signature,'sig');assert.equal(call.env,env);
});

test('verify: served on the same server with the render adapter injected',async()=>{
 const response=await post('{"marker":"verify-body"}',DIRECTORY_VERIFY_PATH);
 assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:'verify'});
 const call=calls.at(-1)!;
 assert.equal(call.route,'verify');assert.equal(call.adapter,renderAdapter);assert.equal(call.body,'{"marker":"verify-body"}');
 assert.equal(call.signature,'sig');assert.equal(call.cacheOnly,'true');assert.equal(call.env,env);
});

test('one slot is shared across both routes: a second request on either route gets 503 with Retry-After',async()=>{
 let release!:()=>void;gate=new Promise<void>(resolve=>{release=resolve});
 const before=calls.length;
 const first=post('{"first":true}',DIRECTORY_EXECUTE_PATH);
 await waitFor(before+1);
 for(const path of [DIRECTORY_VERIFY_PATH,DIRECTORY_EXECUTE_PATH]){
  const second=await post('{"second":true}',path);
  assert.equal(second.status,503);assert.equal(second.headers.get('retry-after'),'30');assert.deepEqual(await second.json(),{code:'RENDER_SERVICE_BUSY'});
 }
 const health=await (await fetch(base+HEALTH_PATH)).json();
 assert.equal(health.busy,true);
 release();gate=null;
 assert.equal((await first).status,200);
 assert.equal(calls.length,before+1);
 assert.equal((await post('{}',DIRECTORY_VERIFY_PATH)).status,200);
});

test('/healthz has the monitoring shape and no secret-like fields or values',async()=>{
 const response=await fetch(base+HEALTH_PATH);
 assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
 const health=await response.json();
 assert.deepEqual(Object.keys(health).sort(),['browser','busy','evidenceArchive','host','ok','process','requests','uptimeSec','version']);
 assert.deepEqual(health.evidenceArchive,{enabled:false});// MI-18 archive is off unless configured
 assert.equal(health.ok,true);assert.equal(health.version,'abcdef1234567');assert.equal(health.busy,false);
 assert.deepEqual(health.browser,{launched:true,restarts:3});
 assert.deepEqual(Object.keys(health.process).sort(),['heapMb','rssMb']);
 assert.deepEqual(Object.keys(health.host).sort(),['cpuCount','diskFreeMb','freeMemMb','loadavg1','totalMemMb']);
 assert.equal(health.host.diskFreeMb,1234);
 assert.deepEqual(Object.keys(health.requests).sort(),['busy503','errors','lastDurationMs','ok','p50Ms','p95Ms','total']);
 assert.ok(health.requests.total>=health.requests.ok+health.requests.busy503);assert.ok(health.requests.busy503>=2);
 assert.equal(typeof health.requests.p50Ms,'number');assert.equal(typeof health.requests.p95Ms,'number');
 const text=JSON.stringify(health);
 assert.equal(text.includes(secretValue),false);assert.equal(text.includes('db.example'),false);
 assert.equal(/secret|key|token|password|supabase|hmac|url/i.test(text),false);
});

test('a request that exceeds the hard timeout gets 504, frees the slot and triggers the timeout hook',async()=>{
 let timeouts=0,release!:()=>void;const hang=new Promise<void>(resolve=>{release=resolve});
 const timeoutLogs:string[]=[];
 const options:RenderServerOptions={env,renderAdapter,requestTimeoutMs:50,log:line=>timeoutLogs.push(line),onTimeout:()=>{timeouts++;},
  handle:async()=>{await hang;return Response.json({late:true});},handleVerify:async()=>Response.json({ok:true})};
 const slow=createDirectoryRenderServer(options);const at=await listen(slow);
 try{
  const response=await post('{}',DIRECTORY_EXECUTE_PATH,()=>at);
  assert.equal(response.status,504);assert.deepEqual(await response.json(),{code:'RENDER_SERVICE_TIMEOUT'});
  assert.equal(timeouts,1);
  assert.equal((await post('{}',DIRECTORY_VERIFY_PATH,()=>at)).status,200);
  const health=await (await fetch(at+HEALTH_PATH)).json();
  assert.equal(health.busy,false);assert.equal(health.requests.errors,1);assert.equal(health.requests.ok,1);
  assert.equal(JSON.parse(timeoutLogs[0]).status,504);
 }finally{release();await new Promise(resolve=>slow.close(resolve));}
});

test('receipt counts read numbers only',()=>{
 assert.deepEqual(receiptCounts(okBody),{crawlRequests:5,renderedPages:3});
 assert.deepEqual(receiptCounts({result:null}),{});
 assert.deepEqual(receiptCounts('x'),{});
});

test('one JSON log line per served request: route, status, duration, counts and rss only',()=>{
 assert.ok(logs.length>0);
 const allowed=new Set(['event','route','status','durationMs','crawlRequests','renderedPages','rssMb']);
 for(const line of logs){
  assert.equal(line.includes('body-content'),false);assert.equal(line.includes(secretValue),false);assert.equal(line.includes('query-secret'),false);assert.equal(line.includes('http'),false);
  const entry=JSON.parse(line);
  for(const key of Object.keys(entry))assert.ok(allowed.has(key),key);
  assert.equal(entry.event,'directory_request');assert.ok(['directory-execute','directory-verify'].includes(entry.route));
  assert.equal(typeof entry.status,'number');assert.equal(typeof entry.durationMs,'number');assert.equal(typeof entry.rssMb,'number');
 }
 const execute=logs.map(l=>JSON.parse(l)).find(e=>e.route==='directory-execute'&&e.status===200);
 assert.equal(execute.crawlRequests,5);assert.equal(execute.renderedPages,3);
});

test('the outcome route answers while a visit holds the slot, and runs no visit handler',async()=>{
 let release!:()=>void;gate=new Promise<void>(resolve=>{release=resolve});
 const before=calls.length;
 const first=post('{"first":true}',DIRECTORY_EXECUTE_PATH);
 await waitFor(before+1);
 const read=await post('{"marker":"outcome-body"}',DIRECTORY_OUTCOME_PATH);
 assert.equal(read.status,200);assert.deepEqual(await read.json(),{outcome:'UNKNOWN'});
 assert.equal(outcomeReads.at(-1),'{"marker":"outcome-body"}');
 assert.equal(calls.length,before+1);
 assert.equal((await fetch(base+DIRECTORY_OUTCOME_PATH)).status,404);
 release();gate=null;await first;
});
