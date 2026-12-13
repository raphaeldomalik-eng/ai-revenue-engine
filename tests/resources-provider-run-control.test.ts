import test from 'node:test';import assert from 'node:assert/strict';
import {handleDirectoryRunControl} from '../src/nexus/source-discovery/directory-run-control.ts';
import {nexusSignatureFor} from '../src/nexus/transport.ts';
test('provider monitoring reuses signed run control and cannot select arbitrary RPCs or recipients',async()=>{
 const secret='fixture',hash='a'.repeat(64),calls:string[]=[];
 const request=(action:string,extra:Record<string,unknown>={},signed=true)=>{const body=JSON.stringify({action,policyId:'p',policySha256:hash,workerId:'worker',...extra}),timestamp=String(Math.floor(Date.now()/1000));return new Request('https://aire.example/api/integrations/nexus/directory-run',{method:'POST',body,headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':signed?nexusSignatureFor(timestamp,body,secret):'wrong'}});};
 const options={secret,policyId:'p',policySha256:hash,invoke:async(name:string)=>{calls.push(name);return {state:'READ'};}};
 assert.equal((await handleDirectoryRunControl(request('PROVIDER_STATUS',{},false),options)).status,401);
 assert.equal((await handleDirectoryRunControl(request('PROVIDER_STATUS',{policyId:'other'}),options)).status,403);
 assert.equal((await handleDirectoryRunControl(request('arbitrary_rpc'),options)).status,403);
 assert.equal((await handleDirectoryRunControl(request('PROVIDER_STATUS'),options)).status,200);assert.deepEqual(calls,['read_directory_provider_budget_status']);
 assert.equal((await handleDirectoryRunControl(request('CLAIM_PROVIDER_ALERT',{providerId:'google-places',stage:'blocked',period:'2026-10'}),options)).status,403);
 assert.equal((await handleDirectoryRunControl(request('CLAIM_PROVIDER_ALERT',{providerId:'serper-google-search',stage:'replenished',period:'2026-12'}),options)).status,403);
});
test('Serper exhaustion stages can be claimed and completed through the same signed alert actions as Brave',async()=>{
 const secret='fixture',hash='a'.repeat(64),calls:Array<[string,Record<string,unknown>]>=[];
 const request=(action:string,extra:Record<string,unknown>={})=>{const body=JSON.stringify({action,policyId:'p',policySha256:hash,workerId:'worker',...extra}),timestamp=String(Math.floor(Date.now()/1000));return new Request('https://aire.example/api/integrations/nexus/directory-run',{method:'POST',body,headers:{'x-nexus-timestamp':timestamp,'x-nexus-signature':nexusSignatureFor(timestamp,body,secret)}});};
 const options={secret,policyId:'p',policySha256:hash,invoke:async(name:string,args:Record<string,unknown>)=>{calls.push([name,args]);return {state:'CLAIMED'};}};
 assert.equal((await handleDirectoryRunControl(request('CLAIM_PROVIDER_ALERT',{providerId:'serper-google-search',stage:'blocked',period:'2026-12',alert:{provider:'serper'}}),options)).status,200);
 assert.equal((await handleDirectoryRunControl(request('COMPLETE_PROVIDER_ALERT',{providerId:'serper-google-search',stage:'blocked',period:'2026-12',messageQueueId:null}),options)).status,200);
 assert.deepEqual(calls.map(([name,args])=>[name,args.p_provider]),[['claim_directory_provider_alert','serper-google-search'],['complete_directory_provider_alert','serper-google-search']]);
});
