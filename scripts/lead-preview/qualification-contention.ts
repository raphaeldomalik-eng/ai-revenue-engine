// Disposable pg_virtualenv only. Two independent sessions exercise the real row lock.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import pg from "pg";
import {adminId, operatorId, previewMembers, previewRoles, previewMigrations, scenarioPayload} from "./database.ts";

const {PGHOST:host, PGPORT:port, PGUSER:user, PGPASSWORD:password}=process.env;
assert.ok(host && (host==="localhost" || host==="127.0.0.1" || host.startsWith("/")) && port && user && password);
const options={host,port:Number(port),user,password,database:"postgres",statement_timeout:10000};
const admin=new pg.Client(options), owner=new pg.Client(options);
await admin.connect();
try {
  assert.match((await admin.query("show cluster_name")).rows[0].cluster_name,/regress/);
  await admin.query(previewRoles);
  for(const name of previewMigrations) {
    const sql=await readFile("supabase/migrations/"+name,"utf8");
    await admin.query(sql.replace("create extension if not exists pgcrypto;",""));
  }
  await admin.query(previewMembers);
  await admin.query("select set_config('app.preview_role','service_role',false)");
  const {lead_id:id,submission_id:source}=(await admin.query(
    "select * from ingest_event_suite_incoming_submission($1::jsonb)",[scenarioPayload()])).rows[0];
  await owner.connect();
  for(const [client,actor] of [[admin,adminId],[owner,operatorId]] as const){
    await client.query("set role authenticated");
    await client.query("select set_config('app.preview_role','authenticated',false),set_config('app.preview_user',$1,false)",[actor]);
  }
  const rpc=(c:pg.Client,action:string,value:object)=>c.query("select update_incoming_lead($1,$2,$3::jsonb)",[id,action,value]);
  const assign=(ownerId:string)=>rpc(admin,"SET_WORK_PLAN",{ownerId,nextAction:"Review fit",followUpAt:"2026-12-20T09:00:00Z"});
  async function prepare(){
    await assign(operatorId);
    const {plan,version}=(await owner.query("select id as plan,new_values->>'updated_at' as version from incoming_lead_changes where incoming_lead_id=$1 and action='SET_WORK_PLAN' order by created_at desc limit 1",[id])).rows[0];
    return {plan,version,source,fit:"Fixture requirements confirmed"};
  }
  const note=(plan:string,decision="Accepted")=>rpc(owner,"ADD_NOTE",{note:"Work review · "+plan+" · "+decision+" · Fixture evidence"});
  const input=await prepare();
  await assert.rejects(rpc(owner,"QUALIFY",{reason:"Unbound"}),/VERSION_INVALID/);
  await assert.rejects(rpc(owner,"QUALIFY",input),/ACCEPTANCE_REQUIRED/);
  await note(input.plan);
  await assert.rejects(rpc(admin,"QUALIFY",input),/OWNER_REQUIRED/);
  await assert.rejects(rpc(owner,"QUALIFY",{...input,source:adminId}),/EVIDENCE_REQUIRED/);
  await assert.rejects(rpc(owner,"QUALIFY",{...input,version:"2020-01-01"}),/VERSION_INVALID/);
  await note(input.plan,"Next step agreed");
  await assert.rejects(rpc(owner,"QUALIFY",input),/ACCEPTANCE_REQUIRED/);

  const current=await prepare();
  await note(current.plan);
  const pid=(await owner.query("select pg_backend_pid() pid")).rows[0].pid;
  await admin.query("begin");
  await assign(adminId);
  const pending=assert.rejects(rpc(owner,"QUALIFY",current),/OWNER_REQUIRED/);
  let blocked=false;
  for(let n=0;n<100 && !blocked;n++){
    blocked=(await admin.query("select pg_backend_pid()=any(pg_blocking_pids($1)) blocked",[pid])).rows[0].blocked;
    if(!blocked) await new Promise(resolve=>setTimeout(resolve,20));
  }
  await admin.query("commit");
  await pending;
  assert.ok(blocked,"qualification must wait for reassignment");
  assert.equal((await admin.query("select id from incoming_lead_changes where action='QUALIFY'")).rowCount,0);
  const fresh=await prepare();
  await assert.rejects(rpc(owner,"QUALIFY",{...current,version:fresh.version}),/PLAN_REQUIRED/);
  await note(fresh.plan);
  await rpc(owner,"QUALIFY",fresh);
  await rpc(owner,"LINK_OPPORTUNITY",{reason:"Fixture decision"});
  await assert.rejects(rpc(owner,"PROGRESS_OPPORTUNITY",{stage:"qualified",reason:"Unbound"}),/VERSION_INVALID/);
  assert.equal((await owner.query("select stage from product_opportunities")).rows[0].stage,"identified");
  console.log("CONTENTION_PASS locked reassignment, stale, unaccepted, closed, wrong owner, source, valid and linked RPC");
} finally {await Promise.all([owner.end(),admin.end()]);}
