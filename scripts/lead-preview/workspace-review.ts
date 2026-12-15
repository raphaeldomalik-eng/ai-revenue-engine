// Disposable pg_virtualenv only. Two independent sessions exercise the real row lock.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {spawn} from "node:child_process";
import {chromium,expect} from "@playwright/test";
import pg from "pg";
import {viewerId, operatorId, previewMembers, previewRoles, previewMigrations} from "./database.ts";

const {PGHOST:host, PGPORT:port, PGUSER:user, PGPASSWORD:password}=process.env;
assert.ok(host && (host==="localhost" || host==="127.0.0.1" || host.startsWith("/")) && port && user && password);
const options={host,port:Number(port),user,password,database:"postgres",statement_timeout:10000};
const admin=new pg.Client(options), owner=new pg.Client(options);
await admin.connect();
try {
  assert.match((await admin.query("show cluster_name")).rows[0].cluster_name,/regress/);
  await admin.query(previewRoles);
  for(const name of [...previewMigrations.slice(0,3),
    "20260822000002_ai_prospect_review_decisions_v1.sql",
    "20260823000001_operator_prospect_performance_v1.sql",
    "20260831220417_operator_prospect_identity_review_v1.sql",
    "20261215043500_operator_review_integrity.sql"]) {
    if(name.startsWith("20260823"))await admin.query("alter table ai_prospect_candidates add column contact_research jsonb");
    const sql=await readFile("supabase/migrations/"+name,"utf8");
    await admin.query(sql.replace("create extension if not exists pgcrypto;",""));
  }
  await admin.query(previewMembers);
  const ids:string[]=[];
  for(const age of [2,1]){
    const run=(await admin.query("insert into ai_prospect_discovery_runs(territory_code,focus,status,started_at,completed_at) values ('GB','ALL','COMPLETED',now()-interval '4 days',now()-interval '3 days') returning id")).rows[0].id;
    ids.push((await admin.query(`insert into ai_prospect_candidates(discovery_run_id,canonical_key,candidate_name,organiser_name,territory_code,origin,status,relationship,source_urls,last_seen_at)
      values ($1,'fixture','Synthetic festival','Fixture organiser','GB','EVENT_FIRST','REVIEW_REQUIRED','UNKNOWN','["https://example.invalid/"]',now()-$2::int*interval '1 day') returning id`,[run,age])).rows[0].id);
  }
  await owner.connect();
  for(const client of [admin,owner]){
    await client.query("set role authenticated");
    await client.query("select set_config('app.preview_role','authenticated',false),set_config('app.preview_user',$1,false)",[operatorId]);
  }
  const inventory=async()=> (await owner.query("select list_ai_prospect_inventory('ALL','festival',p_page=>10) data")).rows[0].data;
  const inv=await inventory();
  assert.equal(inv.total,1);
  assert.equal(inv.inventoryCounts.NEEDS_REVIEW,1);
  assert.equal(inv.candidates[0].appearance_count,2);
  assert.equal(inv.candidates[0].id,ids[1]);
  const id=ids[1];
  const version=inv.candidates[0].updated_at;
  const save=(client:pg.Client,key:string,action="Check organiser",resolution="UNRESOLVED",outcome:string|null=null,org:unknown=null)=>
    client.query(`select record_ai_prospect_review($1,$2,p_relationship_type=>'ORGANISES',
      p_evidence_refs=>'["https://example.invalid/"]',p_new_organisation=>$3,p_next_action=>$4,
      p_outcome=>$5,p_idempotency_key=>$6) receipt`,[id,resolution,org,action,outcome,key]);
  const k="s9|"+version+"|first";
  await admin.query("select set_config('app.preview_user',$1,false)",[viewerId]);
  await assert.rejects(save(admin,k),/OPERATOR_REQUIRED/);
  await admin.query("select set_config('app.preview_user',$1,false)",[operatorId]);
  await assert.rejects(save(owner,k,"Check","UNRESOLVED","QUALIFY"),/IDENTITY_GATE_FAILED/);
  await admin.query("begin");
  const first=await save(admin,k);
  const second=save(owner,k);
  const pid=(await admin.query("select pg_backend_pid() pid")).rows[0].pid;
  let blocked=false;
  for(let i=0;i<60&&!blocked;i++){
    blocked=(await admin.query("select exists(select from pg_stat_activity where $1=any(pg_blocking_pids(pid))) waiting",[pid])).rows[0].waiting;
    if(!blocked)await new Promise(resolve=>setTimeout(resolve,25));
  }
  await admin.query("commit");
  assert.deepEqual((await second).rows,first.rows);
  assert.ok(blocked);
  await assert.rejects(save(owner,k,"Changed"),/KEY_CONFLICT/);
  await assert.rejects(save(owner,k+"2"),/STALE/);
  const counts=async()=> (await owner.query("select (select count(*)::int from ai_prospect_review_decisions) decisions,(select count(*)::int from ai_prospect_identity_resolutions) identities")).rows[0];
  assert.deepEqual(await counts(),{decisions:1,identities:1});
  console.log("S9_LOCK_PASS viewer denial, rollback, same key contention, stale and conflicting writes");
  const base="http://127.0.0.1:3195";
  const server=spawn(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","3195"],
    {stdio:"inherit",env:{NODE_ENV:"production",PATH:process.env.PATH,HOME:process.env.HOME,NEXT_TELEMETRY_DISABLED:"1"}});
  try{
    await expect.poll(()=>fetch(base+"/operator/prospects").then(r=>r.status).catch(()=>0),{timeout:20000}).toBe(200);
    const browser=await chromium.launch({channel:"chrome"});
    try{
      const page=await browser.newPage();
      page.setDefaultTimeout(8000);
      let posts=0;
      await page.route("**/*",async route=>{
        const req=route.request(),u=new URL(req.url());
        if(u.origin!==base)return route.abort();
        if(u.pathname!=="/api/operator")return u.pathname.startsWith("/api/")?route.abort():route.continue();
        if(req.method()==="POST"){
          const b=req.postDataJSON();
          assert.equal(b.candidateId,id);
          posts++;
          await save(owner,b.idempotencyKey,b.nextAction,b.resolutionStatus,b.outcome,b.newOrganisation);
          return route.abort();
        }
        if(u.searchParams.get("view")==="review-history"){
          const key=u.searchParams.get("key");
          if(key)return route.fulfill({json:{saved:!!(await owner.query("select id from ai_prospect_review_operations where candidate_id=$1 and idempotency_key=$2",[id,key])).rowCount}});
          return route.fulfill({json:{history:(await owner.query("select * from ai_prospect_review_decisions")).rows,identity:(await owner.query("select * from ai_prospect_identity_resolutions")).rows}});
        }
        return route.fulfill({json:{...await inventory(),access:"OPERATOR",runs:[],latestRunId:null}});
      });
      await page.goto(base+"/operator/prospects?saved=ALL&search=festival");
      const review=page.getByRole("button",{name:"Review",exact:true}).first();
      await review.click();
      await page.getByText("Confirm suggested organiser",{exact:false}).first().click();
      await page.getByLabel("Next accountable action").fill("Confirm the buyer");
      await page.getByRole("button",{name:"Qualify",exact:true}).click();
      const submit=page.getByRole("button",{name:"Save review",exact:true});
      await submit.click();
      await expect(page.getByText(/Save result unknown/)).toBeVisible();
      await submit.click();
      await expect(page.getByText(/Review saved\. Decision history/)).toBeVisible();
      assert.equal(posts,1);
      await page.reload();
      await review.click();
      await expect(page.getByLabel("Next accountable action")).toHaveValue("Confirm the buyer");
      assert.deepEqual(await counts(),{decisions:2,identities:2});
      const history=(await owner.query("select list_ai_prospect_run_history() data")).rows[0].data;
      assert.equal(history.runs.length,2);
      for(const run of history.runs){
        assert.equal(run.currentDispositions.qualified,1);
        assert.equal(run.decisionsDuringRun,null);
        const current=(await owner.query("select operator_run_current_dispositions($1) data",[run.id])).rows[0].data;
        assert.deepEqual(Object.values(current),[{id,status:"QUALIFIED"}]);
      }
      const accepted=(await inventory()).candidates[0];
      const org=accepted.prospect_intelligence.organisationResolution.canonicalOrganisationId;
      const existing=await owner.query(`select record_ai_prospect_review($1,'RESOLVED',p_canonical_organisation_id=>$2,
        p_relationship_type=>'ORGANISES',p_evidence_refs=>'["https://example.invalid/"]',p_idempotency_key=>$3) receipt`,
        [id,org,"s9|"+accepted.updated_at+"|existing"]);
      assert.equal(existing.rows[0].receipt.canonicalOrganisationId,org);
      const changeKey="s9|"+(await inventory()).candidates[0].updated_at+"|conflict";
      await assert.rejects(save(owner,changeKey,"Check","NOT_APPLICABLE","QUALIFY"),/EVENT_IDENTITY_REQUIRED/);
      await assert.rejects(save(owner,changeKey,"Check","CONFLICTING_EVIDENCE","QUALIFY"),/IDENTITY_GATE_FAILED/);
      const blockKey=changeKey+"block";
      const block=()=>owner.query(`select record_ai_prospect_review($1,'KEEP',p_relationship_type=>'NOT_APPLICABLE',
        p_outcome=>'BLOCK',p_reason_code=>'NOT_RELEVANT',p_review_note=>'Fixture only',p_idempotency_key=>$2) receipt`,[id,blockKey]);
      assert.deepEqual((await block()).rows,(await block()).rows);
      assert.deepEqual(await counts(),{decisions:4,identities:3});
      assert.equal((await inventory()).inventoryCounts.BLOCKED,1);
      const currentRun=history.runs[0].id;
      await admin.query(`insert into ai_prospect_candidates(discovery_run_id,canonical_key,candidate_name,territory_code,origin,status,relationship,dedupe_of_candidate_id,source_urls)
        values ($1,'other','Other festival','GB','ORGANISATION_FIRST','REJECTED','UNKNOWN',$2,'["https://example.invalid/"]')`,[currentRun,id]);
      const inserted=await inventory();
      assert.equal(inserted.total,2);
      assert.equal(inserted.inventoryCounts.REJECTED,1);
      assert.equal(inserted.inventoryCounts.DUPLICATES,0);
      const filtered=(await owner.query("select list_ai_prospect_inventory('ALL','synthetic') data")).rows[0].data;
      assert.equal(filtered.inventoryCounts.ALL,1);
      assert.equal(filtered.inventoryCounts.REJECTED,0);
      console.log("S9_BROWSER_PASS lost reply, receipt recovery, reload, one transition across two runs");
    }finally{await browser.close();}
  }finally{server.kill();}
}finally{await Promise.all([owner.end(),admin.end()]);}
