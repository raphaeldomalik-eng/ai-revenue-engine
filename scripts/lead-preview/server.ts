// Local acceptance adapter only. Never import live credentials or provider clients.
import { qualificationEvidence } from "../../src/incoming-leads/qualification.ts";
import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import path from 'node:path';
import { createPreviewDatabase, asMember, asService, operatorId, viewerId, adminId, receiveScenario } from './database.ts';
import type { PGlite } from '@electric-sql/pglite';
import { ATTENTION_SEGMENTS, buildAttentionBoard } from '../../src/incoming-leads/attention.ts';
import { PipelineStore, PipelineStoreError, sqlRpc } from '../../src/pipeline/store.ts';
import { intakeObservation, operatorObservation } from '../../src/pipeline/intake.ts';
import { PipelineInputError } from '../../src/pipeline/contracts.ts';
import { runPipelineWorker } from '../../src/pipeline/worker.ts';
import { InMemoryNexusResultStore } from '../../src/nexus/executor.ts';
import { pipelineSeedObservations } from './pipeline-fixtures.ts';
import { bristolScope, fixtureTicketmasterFetch, johannesburgScope } from './discovery-fixtures.ts';
import { decorateOverview, discoveryFailure } from '../../src/discovery/api.ts';
import { validateScope } from '../../src/discovery/contracts.ts';
import { planScope } from '../../src/discovery/planner.ts';
import { DiscoveryStore } from '../../src/discovery/store.ts';
import { fetchTicketmasterScope } from '../../src/discovery/ticketmaster.ts';
import { industryAction, industryFailure, industryRead } from '../../src/industry/api.ts';
import { IndustryStore } from '../../src/industry/store.ts';
import { resultStoreTerminalUrlHistory } from '../../src/nexus/source-discovery/terminal-url-history.ts';
import { deadArtistUrl, industryFixtureExecutor, industrySeedObservations } from './industry-fixtures.ts';

const state = globalThis as typeof globalThis & { aireLeadPreviewDb?: Promise<PGlite>; aireIndustryResults?: Promise<InMemoryNexusResultStore> };
// One retained result store for every preview worker run, so the crawler's dead-page history (the
// fictional 404 roster site) persists and is never fetched or queued again.
function previewResults() {
  state.aireIndustryResults ??= (async () => { const store = new InMemoryNexusResultStore(); await resultStoreTerminalUrlHistory(store).set({ url: deadArtistUrl, status: 404, observedAt: '2026-11-01T00:00:00.000Z', source: 'DIRECT_HTTP_RESPONSE' }); return store; })();
  return state.aireIndustryResults;
}
export function previewEnabled() {
  if (process.env.AIRE_LEAD_PREVIEW !== '1') return false;
  if (process.env.VERCEL || Object.keys(process.env).some(key => /SUPABASE|OPENAI_API_KEY|APOLLO_API_KEY/.test(key) && process.env[key])) throw Error('Preview refuses hosted deployment or live provider configuration');
  if (!process.env.AIRE_LEAD_PREVIEW_SECRET) throw Error('Preview session signing key missing');
  return true;
}
function sign(role: string) { return createHmac('sha256', process.env.AIRE_LEAD_PREVIEW_SECRET!).update(role).digest('hex'); }
function identity(request: Request) {
  const cookie = request.headers.get('cookie')?.split(';').map(v => v.trim()).find(v => v.startsWith('aire_preview='))?.slice(13) ?? '';
  const [role, signature = ''] = cookie.split('.');
  if (!['operator','viewer','admin'].includes(role) || signature.length !== 64 || !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(role)))) return null;
  return { id: role === 'operator' ? operatorId : role === 'admin' ? adminId : viewerId, role, access: role.toUpperCase() };
}
function localRequest(request: Request) {
  // Next dev can canonicalise request.url to localhost while the browser uses 127.0.0.1.
  const host=request.headers.get('host');
  if (!['localhost:3123','127.0.0.1:3123'].includes(host??'')) throw Error('Preview is loopback-only');
  const origin=`http://${host}`;
  if (request.method !== 'GET' && request.headers.get('origin') !== origin) throw Error('Preview requires same-origin requests');
  return origin;
}
export async function previewSession(request: Request) {
  if (!previewEnabled()) return new NextResponse('Not found', { status: 404 });
  const origin=localRequest(request);
  if (request.method === 'POST') {
    const data = await request.formData(); const role = String(data.get('role'));
    if (!['operator','viewer','admin'].includes(role)) return new NextResponse('Invalid synthetic role', { status: 400 });
    const response = NextResponse.redirect(new URL(role==='admin'?'/operator/pipeline':'/operator/incoming-leads?view=today',origin),303);
    response.cookies.set('aire_preview',`${role}.${sign(role)}`,{ httpOnly:true,sameSite:'strict',path:'/',maxAge:28800 });
    return response;
  }
  return new NextResponse(`<!doctype html><html><head><meta name="robots" content="noindex,nofollow"><title>AIRE isolated lead preview</title></head><body style="font:18px system-ui;background:#f4f7fb;color:#172b4d;padding:8vh 12%;max-width:780px"><p>AIRE #123 · LOCAL ACCEPTANCE PREVIEW</p><h1>Work a lead from evidence to opportunity</h1><p>This is the existing AIRE workspace with three fictional records in a separate local PostgreSQL database. No customer data, external messages, enrichment or paid providers.</p><form method="post"><button name="role" value="operator" style="padding:16px;font:inherit">Open synthetic operator</button> <button name="role" value="viewer" style="padding:16px;font:inherit">Open read-only viewer</button> <button name="role" value="admin" style="padding:16px;font:inherit">Open synthetic admin (pipeline)</button></form><p>Demo roles are acceptance fixtures, not real user authentication. Decisions persist locally across reloads and server restarts.</p></body></html>`,{headers:{'content-type':'text/html','x-robots-tag':'noindex, nofollow','cache-control':'no-store'}});
}
async function database() {
  state.aireLeadPreviewDb ??= (async () => {
    const key=process.env.AIRE_LEAD_PREVIEW_DATA_KEY??'default';
    if(!/^(default|\d{13})$/.test(key)) throw Error('Invalid local preview data key');
    const db = await createPreviewDatabase(path.resolve(`scratch/aire-123-preview-${key}`));
    for (const scenario of ['demo','trial','held']) await receiveScenario(db,scenario);
    // Fictional pipeline observations, routed by the real intake path. The pipeline stays paused.
    await asService(db, async tx => { const store = new PipelineStore(sqlRpc((sql,args)=>tx.query(sql,args) as any)); for (const seed of [...pipelineSeedObservations, ...industrySeedObservations]) await intakeObservation(seed, store); });
    // Fictional discovery scopes (Bristol for LTH/Global/Resources, Johannesburg for Ticket Report).
    await asService(db, async tx => { const discovery = new DiscoveryStore(sqlRpc((sql,args)=>tx.query(sql,args) as any)); await discovery.upsertScope(validateScope(bristolScope), 'Preview fixture scope'); await discovery.upsertScope(validateScope(johannesburgScope), 'Preview fixture scope'); });
    return db;
  })();
  return state.aireLeadPreviewDb;
}
// Same member-checked RPCs as /api/pipeline in Production; only the worker run is preview-specific,
// and it uses the offline fixture executor instead of the network.
async function pipelinePreview(db: PGlite, request: Request, actor: { id: string; role: string; access: string }) {
  const memberStore = (tx: { query: PGlite['query'] }) => new PipelineStore(sqlRpc((sql,args)=>tx.query(sql,args) as any));
  try {
    if (request.method==='GET') return NextResponse.json({overview:await asMember(db,actor.id,tx=>memberStore(tx).overview()),preview:true});
    const body=await request.json();
    if (body.action==='PREVIEW_RUN_WORKER') {
      if (!['operator','admin'].includes(actor.role)) return NextResponse.json({message:'Active operator access is required.'},{status:403});
      const resultStore=await previewResults();
      const report=await asService(db,tx=>runPipelineWorker({store:memberStore(tx),discovery:new DiscoveryStore(sqlRpc((sql,args)=>tx.query(sql,args) as any)),industry:new IndustryStore(sqlRpc((sql,args)=>tx.query(sql,args) as any)),resultStore,executeSourceDiscovery:industryFixtureExecutor as any,workerId:'preview-fixture-worker',batchSize:5,leaseSeconds:120}));
      return NextResponse.json({report});
    }
    if (body.action==='INTAKE') return NextResponse.json({result:await asMember(db,actor.id,tx=>intakeObservation(operatorObservation(body,actor.id),memberStore(tx)))});
    return NextResponse.json({result:await asMember(db,actor.id,tx=>memberStore(tx).operatorAction(String(body.action),body.workId??null,String(body.reason??'')))});
  } catch (error) {
    if (error instanceof PipelineInputError) return NextResponse.json({code:error.code,message:'The observation is incomplete or invalid.'},{status:400});
    const code=error instanceof PipelineStoreError?error.code:'AIRE_PIPELINE_STORE_FAILED';
    const status=/REQUIRED$/.test(code)&&/(MEMBER|OPERATOR|WRITER|ADMIN)/.test(code)?403:409;
    return NextResponse.json({code,message:code.replace(/^AIRE_PIPELINE_/,'').replace(/_/g,' ').toLowerCase()},{status});
  }
}

// Same member-checked discovery RPCs as /api/discovery. Two preview-only actions stand in for the
// custodian and the cron: switching the LOCAL database's structured-provider flag (admin only; no
// Production RPC exists for it) and running the worker with the offline Ticketmaster-shaped fixture.
async function discoveryPreview(db: PGlite, request: Request, actor: { id: string; role: string; access: string }) {
  const rpcFor = (tx: { query: PGlite['query'] }) => sqlRpc((sql,args)=>tx.query(sql,args) as any);
  try {
    if (request.method==='GET') return NextResponse.json({overview:decorateOverview(await asMember(db,actor.id,tx=>new DiscoveryStore(rpcFor(tx)).overview())),preview:true});
    const body=await request.json();
    if (body.action==='PLAN_SCOPE') return NextResponse.json({result:await asMember(db,actor.id,tx=>planScope({store:new PipelineStore(rpcFor(tx)),discovery:new DiscoveryStore(rpcFor(tx)),scopeKey:String(body.scopeKey??''),reason:String(body.reason??'')}))});
    if (body.action==='UPSERT_SCOPE') return NextResponse.json({result:await asMember(db,actor.id,tx=>new DiscoveryStore(rpcFor(tx)).upsertScope(validateScope(body.scope),String(body.reason??'')))});
    if (body.action==='PREVIEW_SET_FIXTURE_PROVIDER') {
      if (actor.role!=='admin') return NextResponse.json({message:'Only the synthetic admin can switch the local fixture provider.'},{status:403});
      await db.query('update aire_pipeline_control set structured_providers_enabled = $1, paused = false',[body.enabled===true]);
      return NextResponse.json({result:{structuredProvidersEnabled:body.enabled===true,localPreviewOnly:true}});
    }
    if (body.action==='PREVIEW_RUN_WORKER') {
      if (!['operator','admin'].includes(actor.role)) return NextResponse.json({message:'Active operator access is required.'},{status:403});
      const resultStore=await previewResults();
      const report=await asService(db,tx=>{ const rpc=rpcFor(tx); return runPipelineWorker({store:new PipelineStore(rpc),discovery:new DiscoveryStore(rpc),industry:new IndustryStore(rpc),resultStore,executeSourceDiscovery:industryFixtureExecutor as any,
        structuredProviders:{TICKETMASTER:(scope,maxRequests)=>fetchTicketmasterScope({apiKey:'preview-fixture-no-network',scope,maxRequests,fetchImpl:fixtureTicketmasterFetch(),sleep:async()=>{}})},
        workerId:'preview-fixture-worker',batchSize:6,leaseSeconds:120}); });
      return NextResponse.json({report});
    }
    return NextResponse.json({message:'Unknown discovery action.'},{status:400});
  } catch (error) {
    const { status, body } = discoveryFailure(error);
    return NextResponse.json(body,{status});
  }
}

// Same member-checked industry RPCs and shared handlers as /api/industry. No preview-only action:
// industry records arrive from the fixture worker runs on the Pipeline and Discovery pages.
async function industryPreview(db: PGlite, request: Request, actor: { id: string; role: string; access: string }) {
  const storeFor = (tx: { query: PGlite['query'] }) => new IndustryStore(sqlRpc((sql,args)=>tx.query(sql,args) as any));
  try {
    if (request.method==='GET') { const url=new URL(request.url); return NextResponse.json({...await asMember(db,actor.id,tx=>industryRead(storeFor(tx),url.searchParams.get('view')??'overview',url.searchParams)),preview:true}); }
    const body=await request.json();
    if (JSON.stringify(body).length>5_000) return NextResponse.json({message:'Request is too large.'},{status:413});
    const result=await asMember(db,actor.id,tx=>industryAction(storeFor(tx),body));
    if (result===null) return NextResponse.json({message:'Unknown industry action.'},{status:400});
    return NextResponse.json({result});
  } catch (error) {
    const { status, body } = industryFailure(error);
    return NextResponse.json(body,{status});
  }
}

export async function previewApi(request: Request) {
  try {
    if (!previewEnabled()) return NextResponse.json({message:'Not found'},{status:404});
    localRequest(request);
    const actor=identity(request);
    if (!actor) return NextResponse.json({message:'Open a synthetic preview session at /lead-preview.'},{status:401});
    const url=new URL(request.url);
    if (url.pathname==='/api/operator') return NextResponse.json({access:actor.access,preview:true});
    const db=await database();
    if (url.pathname==='/api/pipeline') return await pipelinePreview(db,request,actor);
    if (url.pathname==='/api/discovery') return await discoveryPreview(db,request,actor);
    if (url.pathname==='/api/industry') return await industryPreview(db,request,actor);
    if (request.method==='POST') {
      if (!['operator','admin'].includes(actor.role)) return NextResponse.json({message:'Active operator access is required.'},{status:403});
      const body=await request.json();
      if (body.action==='PREVIEW_RECEIVE') return NextResponse.json(await receiveScenario(db,String(body.scenario)));
      // Same RPC used by the production route; database checks roles and records actor/before/after.
      return await asMember(db,actor.id,async tx=>{
        if (body.action==='BULK') {
          const result=await tx.query<any>('select bulk_update_incoming_leads($1::uuid[],$2,$3::jsonb) as count',[body.leadIds,body.bulkAction,JSON.stringify(body.value??{})]);
          return NextResponse.json({count:result.rows[0].count});
        }
        const linked=body.action==="PROGRESS_OPPORTUNITY" && body.value?.stage==="qualified";
        if(body.action==="QUALIFY" || linked){
          const record=(await tx.query<any>("select *,updated_at::text as updated_at from incoming_leads where id=$1",[body.leadId])).rows[0];
          const history=(await tx.query<any>("select * from incoming_lead_changes where incoming_lead_id=$1",[body.leadId])).rows;
          const source=(await tx.query<any>("select * from incoming_submissions where id=$1",[body.value?.source])).rows[0];
          const evidence=record && qualificationEvidence(JSON.parse(JSON.stringify(record)),history,actor.id,body.value,source,linked);
          if(!evidence) return NextResponse.json({message:"Check ownership and evidence."},{status:409});
          body.value=evidence;
        }
        const result=await tx.query('select * from update_incoming_lead($1,$2,$3::jsonb)',[body.leadId,body.action,JSON.stringify(body.value??{})]);
        return NextResponse.json({lead:result.rows[0],message:'Incoming lead updated.'});
      });
    }
    return await asMember(db,actor.id,async tx=>{
      const rows=async(sql:string,args:unknown[]=[]) => (await tx.query<any>(sql,args)).rows;
      // Same Auth-backed directory as Production: name metadata, falling back to the email.
      const members=await rows('select * from revenue_member_directory()');
      const leadId=url.searchParams.get('leadId');
      if (leadId) {
        const lead=(await rows('select *,updated_at::text as updated_at from incoming_leads where id=$1',[leadId]))[0];
        if(!lead) return NextResponse.json({message:'Lead not found'},{status:404});
        return NextResponse.json({access:actor.access,preview:true,userId:actor.id,lead,members,
          changes:await rows('select * from incoming_lead_changes where incoming_lead_id=$1 order by created_at desc',[leadId]),
          notes:await rows('select * from incoming_lead_notes where incoming_lead_id=$1 order by created_at desc',[leadId]),
          submissions:await rows('select * from incoming_submissions where incoming_lead_id=$1 order by occurred_at desc',[leadId]),
          activities:await rows('select * from activities where incoming_lead_id=$1 order by occurred_at desc',[leadId]),evidence:[],
          account:(await rows('select * from accounts where id=$1',[lead.account_id]))[0]??null,
          contact:(await rows('select * from contacts where id=$1',[lead.contact_id]))[0]??null,
          opportunity:(await rows('select * from product_opportunities where id=$1',[lead.product_opportunity_id]))[0]??null,
          opportunityCandidates:await rows("select id,stage from product_opportunities where account_id=$1 and product_id=$2 and stage not in ('converted','disqualified','lost')",[lead.account_id,lead.product_id])});
      }
      if (url.searchParams.get('view')==='today') {
        const segment=url.searchParams.get('segment');
        const open=await rows("select * from incoming_leads where not is_test and stage not in ('CONVERTED','DISQUALIFIED','LOST') order by last_activity_at desc limit 2000");
        const board=buildAttentionBoard(open,{ownerId:url.searchParams.get('mine')==='1'?actor.id:null,segment:(ATTENTION_SEGMENTS as readonly string[]).includes(segment??'')?segment as any:null});
        return NextResponse.json({access:actor.access,preview:true,userId:actor.id,members,board,truncated:false});
      }
      const p=url.searchParams; const owner=p.get('owner')??'ALL'; const page=Math.max(1,Number(p.get('page')??1)); const pageSize=25;
      const leads=await rows('select * from list_incoming_lead_queue($1,$2,$3,$4,$5,$6,$7,$8,null,null,$9,$10,$11,$12,$13)',[
        p.get('view')??'all',p.get('search')||null,p.get('source')??'ALL',p.get('classification')??'ALL',p.get('intent')??'ALL',
        ['ALL','UNASSIGNED'].includes(owner)?null:owner,owner==='UNASSIGNED',p.get('stage')??'ALL',p.get('followUpState')??'ALL',p.get('dataQualityState')??'ALL',p.get('enrichmentState')??'ALL',pageSize,(page-1)*pageSize]);
      const all=await rows('select id,hold_reason,hold_review_condition,hold_review_at from incoming_leads');
      for(const lead of leads) { Object.assign(lead,all.find(r=>r.id===lead.id)); lead.owner_display_name=members.find(m=>m.user_id===lead.owner_id)?.display_name; }
      const metrics=(await rows('select incoming_lead_operational_metrics() as metrics'))[0].metrics;
      const counts=(await rows("select count(*)::int as total, count(*) filter(where owner_id is null)::int as unassigned, count(*) filter(where lead_classification='EXISTING_CUSTOMER' or stage='TRIAL_ACTIVE')::int as customers from incoming_leads"))[0];
      return NextResponse.json({access:actor.access,preview:true,leads,totalCount:Number(leads[0]?.total_count??0),members,page,pageSize,metrics:{...metrics,totalLeads:counts.total,unassigned:counts.unassigned,customers:counts.customers}});
    });
  } catch(error) {
    const message=error instanceof Error?error.message:'Preview action failed';
    return NextResponse.json({message},{status:400});
  }
}
