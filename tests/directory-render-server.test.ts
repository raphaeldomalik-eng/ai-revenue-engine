import test,{after,before} from 'node:test';import assert from 'node:assert/strict';
import type {AddressInfo} from 'node:net';
import {createDirectoryRenderServer,missingRenderServerEnv,DIRECTORY_EXECUTE_PATH} from '../scripts/directory-render-server.ts';
import type {SourceDiscoveryExecutorOptions} from '../src/nexus/executor.ts';

const secretValue='never-log-this-secret';
const env={NEXUS_DIRECTORY_STANDING_POLICY_ID:'p',NEXUS_DIRECTORY_STANDING_POLICY_SHA256:'h',NEXT_PUBLIC_SUPABASE_URL:'https://db.example',SUPABASE_SECRET_KEY:secretValue,NEXUS_HMAC_SECRET:secretValue,AIRE_DIRECTORY_BUDGET_ACCOUNTING:'required'};
const renderAdapter={name:'fake-adapter',render:async()=>({finalUrl:'https://x.example/',html:''})};
const calls:Array<{body:string;signature:string|null;options:SourceDiscoveryExecutorOptions;env:unknown}>=[];
const logs:string[]=[];
let gate:Promise<void>|null=null;
const server=createDirectoryRenderServer({env,renderAdapter,maxBodyBytes:1024,log:line=>logs.push(line),
 handle:async(request,handlerEnv,options)=>{calls.push({body:await request.text(),signature:request.headers.get('x-nexus-signature'),options,env:handlerEnv});if(gate)await gate;return Response.json({ok:true},{headers:{'retry-after':'7','set-cookie':'x=1'}});}});
let base='';
before(async()=>{await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;});
after(async()=>{await new Promise(resolve=>server.close(resolve));});
const post=(body='{"marker":"body-content"}',path=DIRECTORY_EXECUTE_PATH)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json','x-nexus-signature':'sig','x-nexus-timestamp':'1'},body});

test('startup refuses missing configuration and missing mandatory budget accounting by name only',()=>{
 assert.deepEqual(missingRenderServerEnv(env),[]);
 assert.deepEqual(missingRenderServerEnv({...env,SUPABASE_SECRET_KEY:undefined,SUPABASE_SERVICE_ROLE_KEY:'legacy'}),[]);
 assert.deepEqual(missingRenderServerEnv({...env,AIRE_DIRECTORY_BUDGET_ACCOUNTING:'optional'}),['AIRE_DIRECTORY_BUDGET_ACCOUNTING=required']);
 const missing=missingRenderServerEnv({});
 assert.deepEqual(missing,['NEXUS_DIRECTORY_STANDING_POLICY_ID','NEXUS_DIRECTORY_STANDING_POLICY_SHA256','NEXT_PUBLIC_SUPABASE_URL','NEXUS_HMAC_SECRET','SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY','AIRE_DIRECTORY_BUDGET_ACCOUNTING=required']);
 assert.equal(JSON.stringify(missingRenderServerEnv({...env,NEXUS_HMAC_SECRET:''})).includes(secretValue),false);
});

test('serves only POST on the directory-execute path',async()=>{
 const before=calls.length;
 assert.equal((await fetch(base+'/')).status,404);
 assert.equal((await fetch(base+DIRECTORY_EXECUTE_PATH)).status,404);
 assert.equal((await fetch(base+DIRECTORY_EXECUTE_PATH,{method:'PUT',body:'{}'})).status,404);
 assert.equal((await post('{}','/api/integrations/nexus/execute')).status,404);
 assert.equal((await post('{}',DIRECTORY_EXECUTE_PATH+'/x')).status,404);
 assert.equal(calls.length,before);
});

test('rejects an oversize body before the handler runs',async()=>{
 const before=calls.length;
 const response=await post('x'.repeat(4096));
 assert.equal(response.status,413);assert.deepEqual(await response.json(),{code:'NEXUS_PAYLOAD_TOO_LARGE'});
 assert.equal(calls.length,before);
});

test('injects the render adapter and forwards the signed body and headers only',async()=>{
 const response=await post();
 assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true});
 assert.equal(response.headers.get('retry-after'),'7');assert.equal(response.headers.get('set-cookie'),null);
 const call=calls.at(-1)!;
 assert.equal(call.options.renderAdapter,renderAdapter);assert.equal(call.body,'{"marker":"body-content"}');assert.equal(call.signature,'sig');assert.equal(call.env,env);
});

test('a concurrent second request gets 503 with Retry-After while one is running',async()=>{
 let release!:()=>void;gate=new Promise<void>(resolve=>{release=resolve});
 const before=calls.length;
 const first=post('{"first":true}');
 while(calls.length===before)await new Promise(r=>setTimeout(r,5));
 const second=await post('{"second":true}');
 assert.equal(second.status,503);assert.equal(second.headers.get('retry-after'),'30');assert.deepEqual(await second.json(),{code:'RENDER_SERVICE_BUSY'});
 release();gate=null;
 assert.equal((await first).status,200);
 assert.equal((await post()).status,200);
});

test('logs carry status and duration only, never bodies or secrets',()=>{
 assert.ok(logs.length>0);
 for(const line of logs){assert.equal(line.includes('body-content'),false);assert.equal(line.includes(secretValue),false);assert.deepEqual(Object.keys(JSON.parse(line)).sort(),['durationMs','event','status']);}
});
