// Run after npm run check inside pg_virtualenv on the Linux runner. No live API.
import { spawn } from "node:child_process";
import { createHash,randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { chromium,expect } from "@playwright/test";
import pg from "pg";
import { foundation } from "../../tests/fixtures/s6-foundation.ts";

const {PGPORT, PGHOST, PGUSER, PGPASSWORD} = process.env;
assert.ok(PGPORT && Number(PGPORT)>=5432 && PGUSER && PGPASSWORD && (PGHOST==="localhost" || PGHOST==="127.0.0.1" || PGHOST?.startsWith("/")));
const options = {host:PGHOST,port:Number(PGPORT),user:PGUSER,password:PGPASSWORD,database:"postgres",statement_timeout:5000};
const a = new pg.Client(options), b = new pg.Client(options);
const owner=randomUUID(), account=randomUUID(), contact=randomUUID(), opportunity=randomUUID();
const sequence=randomUUID(), sent=randomUUID(), claim=randomUUID();
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const event = {issuer:"mailbox",accountId:account,contactId:contact,sequenceId:sequence,messageId:sent,
  recipientHash:hash("first@example.invalid"),providerId:"fixture",purpose:"SALES",evidence:"synthetic-source",
  observedAt:new Date().toISOString(),eventId:"fixture",digest:hash("fixture"),kind:"interested",
  provenance:{signed:true,senderAuthenticated:true,threadBound:true}};
await a.connect();
await b.connect();
try {
  const cluster = (await a.query("show cluster_name")).rows[0].cluster_name;
  assert.match(cluster,/regress/);
  await a.query(foundation(owner,account,contact,opportunity));
  for (const file of ["20260819000003_ai_outreach_follow_up.sql","20261214184000_outreach_response_receipts.sql"]) {
    await a.query(readFileSync("supabase/migrations/"+file,"utf8"));
  }
  await a.query(`insert into outreach_sequences(id,account_id,contact_id,created_by,purpose,outreach_goal,overall_strategy)
    values ('${sequence}','${account}','${contact}','${owner}','SALES','fixture','fixture');
    insert into outreach_messages(id,sequence_id,account_id,contact_id,sequence_number,recipient_email,subject,body,rationale,status)
    values ('${sent}','${sequence}','${account}','${contact}',0,'first@example.invalid','s','b','r','APPROVED'),
    ('${claim}','${sequence}','${account}','${contact}',1,'first@example.invalid','s','b','r','APPROVED')`);
  const reserve = "update outreach_messages set status='SENDING' where id=$1";
  const dispatch = "update outreach_messages set dispatch_started_at=now() where id=$1";
  await a.query(reserve,[sent]);
  await a.query(dispatch,[sent]);
  await a.query("update outreach_messages set status='SENT',provider='sendgrid',provider_message_id='fixture' where id=$1",[sent]);
  const stop = "insert into outreach_suppressions(account_id,contact_id,reason) values ($1,$2,'MANUAL_STOP')";
  await a.query("begin");
  await a.query(stop,[account,contact]);
  await assert.rejects(b.query(reserve,[claim]),/OUTREACH_CLAIM_HELD/);
  await a.query("rollback");
  await b.query(reserve,[claim]);
  await a.query("begin");
  await a.query(stop,[account,contact]);
  await assert.rejects(b.query(dispatch,[claim]),/OUTREACH_CLAIM_HELD/);
  await a.query("rollback");
  const receive = "select record_outreach_response($1) id";
  await a.query("begin");
  const first = await a.query(receive,[event]);
  await assert.rejects(b.query(dispatch,[claim]),/OUTREACH_CLAIM_HELD/);
  const replay = b.query(receive,[event]);
  await a.query("commit");
  assert.equal((await replay).rows[0].id,first.rows[0].id);
  await assert.rejects(b.query(dispatch,[claim]),/OUTREACH_CLAIM_HELD/);
  assert.equal((await b.query("select * from outreach_responses")).rows.length,1);
  console.log("S6_TWO_SESSIONS_PASS suppression, receipt, duplicate, final handoff blocked");
  await b.query("set role authenticated");
  const base="http://127.0.0.1:3186";
  const server=spawn(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","3186"],
    {stdio:"inherit",env:{NODE_ENV:"production",PATH:process.env.PATH,HOME:process.env.HOME,NEXT_TELEMETRY_DISABLED:"1"}});
  try {
    await expect.poll(async()=>fetch(base+"/operator/incoming-leads").then(r=>r.status).catch(()=>0),{timeout:20000}).toBe(200);
    const browser=await chromium.launch({channel:"chrome"});
    try {
      const page=await browser.newPage();
      page.setDefaultTimeout(7000);
      let viewer=false;
      await page.route("**/*",async route=>{
        const req=route.request(), url=new URL(req.url());
        if (url.origin!==base) return route.abort();
        if (url.pathname==="/api/operator") return route.fulfill({json:{preview:true}});
        if (url.pathname==="/api/incoming-leads") return route.fulfill({json:{access:viewer?"VIEWER":"OPERATOR",userId:owner,
          members:[{user_id:owner,member_role:"operator"}],board:{items:[],bySegment:{},byReason:{}}}});
        if (url.pathname==="/api/ai-sales/outreach/review") {
          assert.equal(viewer,false);
          if (req.method()==="GET") return route.fulfill({json:(await b.query(
            "select * from outreach_response_work(5,0,$1,$2)",[url.searchParams.get("mine")==="true",url.searchParams.get("done")==="true"])).rows});
          const input=req.postDataJSON();
          if (input.action==="accept") await b.query("select accept_outreach_response($1)",[input.id]);
          else if (input.action==="review") await b.query("select review_outreach_response($1,$2,$3,$4)",
            [input.id,input.decision,input.feedback,input.opportunity]);
          else return route.abort();
          return route.fulfill({status:204});
        }
        return url.pathname.startsWith("/api/") ? route.abort() : route.continue();
      });
      await page.goto(base+"/operator/incoming-leads");
      const panel=page.getByRole("region",{name:"Communication reviews"});
      await expect(panel.getByText("sales · Buying interest",{exact:true})).toBeVisible();
      await panel.locator("summary").click();
      await panel.getByText("Accept responsibility").click();
      await expect(panel.getByText(/^You · accepted · Overdue /)).toBeVisible();
      if (!(await panel.locator("details").evaluate(node=>node.hasAttribute("open")))) await panel.locator("summary").click();
      await panel.locator('select[name="decision"]').selectOption("REFERRED");
      await panel.locator('select[name="opportunity"]').selectOption(opportunity);
      await panel.locator('textarea[name="feedback"]').fill("Synthetic demo request verified");
      await panel.getByText("Record outcome").click();
      await expect(panel.getByText("No reviews in this selection.")).toBeVisible();
      await panel.getByRole("button",{name:"Completed"}).click();
      await expect(panel.getByText("Synthetic demo request verified")).toBeVisible();
      await page.setViewportSize({width:390,height:844});
      await expect(panel.getByText("Referred to Don",{exact:false})).toBeVisible();
      assert.equal((await b.query("select opportunity_id from outreach_responses")).rows[0].opportunity_id,opportunity);
      viewer=true;
      await page.reload();
      await expect(page.getByText("No lead needs attention right now.")).toBeVisible();
      await expect(panel).toHaveCount(0);
      console.log("S6_BROWSER_PASS Sales Today, acceptance, same-account referral, completed outcome, viewer exclusion");
    } finally { await browser.close(); }
  } finally { server.kill(); }
} finally { await Promise.all([a.end(),b.end()]); }
