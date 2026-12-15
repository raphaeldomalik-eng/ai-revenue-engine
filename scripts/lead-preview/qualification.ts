import { qualificationEvidence, type QualificationLead } from "../../src/incoming-leads/qualification.ts";
import type { Change } from "../../src/incoming-leads/commercial-review.ts";
// Local Next build + disposable AIRE migrations. Never use a hosted database.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { chromium,expect } from "@playwright/test";
import { createPreviewDatabase, asMember, receiveScenario, operatorId, adminId, viewerId } from "./database.ts";

import {readFile} from "node:fs/promises";
const db=await createPreviewDatabase();
await db.exec(await readFile("supabase/migrations/20261215050500_supervised_opportunity_evidence.sql","utf8"));
const {lead_id:id}=await receiveScenario(db);
const update=(user:string,action:string,value:unknown)=>asMember(db,user,tx=>
  tx.query("select update_incoming_lead($1,$2,$3::jsonb)",[id,action,JSON.stringify(value)]));
const plan={ownerId:operatorId,nextAction:"Check demo requirements",followUpAt:new Date(Date.now()+86400000).toISOString()};
await update(adminId,"SET_WORK_PLAN",plan);
await assert.rejects(update(viewerId,"ADD_NOTE",{note:"No access"}));
const base="http://127.0.0.1:3194";
const server=spawn(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","3194"],
  {stdio:"inherit",env:{NODE_ENV:"production",PATH:process.env.PATH,HOME:process.env.HOME,NEXT_TELEMETRY_DISABLED:"1"}});
try {
  const url=base+"/operator/incoming-leads/"+id;
  await expect.poll(()=>fetch(url).then(r=>r.status).catch(()=>0),{timeout:20000}).toBe(200);
  const browser=await chromium.launch({channel:"chrome"});
  try {
    const page=await browser.newPage();
    let user=operatorId;
    page.setDefaultTimeout(8000);
    await page.route("**/*",async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==base) return route.abort();
      if(u.pathname==="/api/operator") return route.fulfill({json:{preview:true}});
      if(u.pathname!=="/api/incoming-leads") return u.pathname.startsWith("/api/")?route.abort():route.continue();
      if(req.method()==="POST"){
        const data=req.postDataJSON();
        assert.equal(data.leadId,id);
        assert.ok(["RECORD_CONVERSATION","RECORD_WIN","SET_WORK_PLAN","ADD_NOTE","QUALIFY","LINK_OPPORTUNITY","PROGRESS_OPPORTUNITY"].includes(data.action));
        const linked=data.action==="PROGRESS_OPPORTUNITY" && data.value?.stage==="qualified";
        if(data.action==="QUALIFY" || linked){
          const evidence=await asMember(db,user,async tx=>{
            const lead=(await tx.query<QualificationLead>("select *,updated_at::text as updated_at from incoming_leads where id=$1",[id])).rows[0];
            const history=(await tx.query<Change>("select * from incoming_lead_changes where incoming_lead_id=$1",[id])).rows;
            const source=(await tx.query<{id:string;incoming_lead_id:string;is_test:boolean}>("select * from incoming_submissions where id=$1",[data.value.source])).rows[0];
            return qualificationEvidence(JSON.parse(JSON.stringify(lead)),history,user,data.value,source,linked);
          });
          assert.ok(evidence);
          data.value=evidence;
        }
        await update(user,data.action,data.value);
        return route.fulfill({json:{message:"Saved"}});
      }
      const json=await asMember(db,user,async tx=>({
        lead:(await tx.query("select *,updated_at::text as updated_at from incoming_leads where id=$1",[id])).rows[0],
        changes:(await tx.query("select * from incoming_lead_changes where incoming_lead_id=$1 order by created_at desc",[id])).rows,
        opportunity:(await tx.query("select p.* from product_opportunities p join incoming_leads l on l.product_opportunity_id=p.id where l.id=$1",[id])).rows[0]??null,
        members:(await tx.query("select * from revenue_member_directory()")).rows,
        submissions:(await tx.query("select * from incoming_submissions where incoming_lead_id=$1",[id])).rows,activities:[],notes:[],evidence:[],userId:user,access:user===viewerId?"VIEWER":"OPERATOR"
      }));
      return route.fulfill({json});
    });
    page.on("pageerror",e=>console.error(e.message));
    await page.goto(url);
    const panel=page.getByRole("region",{name:"Commercial responsibility"});
    await expect(panel).toContainText("Awaiting acceptance");
    await expect(panel).toContainText("Supporting evidence · demo request");
    await panel.locator("textarea").fill("Demo request verified in fixture");
    await panel.getByText("Accept responsibility",{exact:true}).click();
    await expect(panel.locator("select")).toBeVisible();
    await page.reload();
    await expect(panel).toContainText("Demo request verified in fixture");

    if(["codex/aire-123-outcome-handoff","codex/aire-123-workforce-queue"].includes(process.env.GITHUB_HEAD_REF??"")){
      await panel.getByRole("combobox",{name:"Outcome"}).selectOption("Decision needed");
      await panel.locator("textarea").fill("Buyer requested a decision on demo scope");
      await panel.getByText("Record outcome",{exact:true}).click();
      await panel.getByText("Prepare handoff",{exact:true}).click();
      const form=page.locator(".lead-work-plan");
      const save=form.getByText("Save work plan",{exact:true});
      await expect(form.getByRole("combobox",{name:"Workforce responsibility"})).toHaveValue("Revenue Director");
      await expect(save).toBeDisabled();
      await expect(form.getByLabel("Recorded next action")).toHaveValue(/Don/);
      await form.getByRole("combobox",{name:"Work owner"}).selectOption(adminId);
      await expect(save).toBeDisabled();
      await form.getByLabel("Follow-up due",{exact:true}).fill("2030-01-10T10:00");
      await save.click();
      await expect(panel).toContainText("Awaiting acceptance");
      await expect(panel.getByText("Accept responsibility",{exact:true})).toHaveCount(0);
      user=adminId;
      await page.reload();
      await expect(panel).toContainText("Handoff from");
      await expect(panel).toContainText("Buyer requested a decision on demo scope");
      await panel.locator("textarea").fill("Scope reviewed by recipient");
      await panel.getByText("Accept responsibility",{exact:true}).click();
      await expect(panel.locator("select")).toBeVisible();
      await page.reload();
      await expect(panel).toContainText("Scope reviewed by recipient");
      assert.deepEqual((await db.query("select owner_id,last_contacted_at,product_opportunity_id from incoming_leads where id=$1",[id])).rows[0],
        {owner_id:adminId,last_contacted_at:null,product_opportunity_id:null});
      await expect(panel).toContainText("Expected result");
      await expect(panel).toContainText("Revenue Director");
      await expect(panel).toContainText("Unknowns");
      console.log("HANDOFF_PASS source outcome, fresh recipient, dated plan, acceptance after reload, no contact");
    } else {
      const review=page.getByRole("region",{name:"Prospect qualification"});
      const qualify=review.getByRole("button",{name:"Qualify prospect"});
      await expect(qualify).toBeDisabled();
      await review.locator("select").selectOption({index:1});
      await review.locator("textarea").fill("Fixture ticketing requirement and organisation match");
      await qualify.click();
      await expect(review).toContainText("Qualification recorded");
      await page.reload();
      await expect(review).toContainText("Fixture ticketing requirement");
      assert.equal((await db.query("select id from product_opportunities")).rows.length,0);
      const planPanel=page.locator(".lead-work-plan");
      const version=async()=> (await db.query<{v:string}>("select updated_at::text v from incoming_leads where id=$1",[id])).rows[0].v;
      await assert.rejects(update(operatorId,"LINK_OPPORTUNITY",{reason:"No supporting exchange",version:await version()}),/CONVERSATION_REQUIRED/);
      await assert.rejects(update(adminId,"LINK_OPPORTUNITY",{reason:"Wrong owner",version:await version()}),/VERSION_INVALID/);
      const acceptPlan=async()=>{
        await planPanel.getByText("Save work plan",{exact:true}).click();
        await expect(panel).toContainText("Awaiting acceptance");
        await panel.locator("textarea").fill("Fixture owner accepts milestone");
        await panel.getByText("Accept responsibility",{exact:true}).click();
        await expect(panel.locator("select")).toBeVisible();
      };
      await acceptPlan();
      const exchange=page.getByRole("region",{name:"Qualified conversation"});
      await exchange.getByRole("combobox").selectOption({index:1});
      await exchange.getByLabel("When it happened").fill(new Date().toISOString().slice(0,19));
      await exchange.getByLabel("Evidence reference").fill("Fixture call 01");
      for(const field of ["Confirmed need and fit","Credible buyer path","Relevant offer","Agreed next step"])
        await exchange.getByLabel(field).fill("Fixture "+field);
      const record=exchange.getByText("Record qualified conversation",{exact:true});
      await expect(record).toBeDisabled();
      await exchange.getByRole("checkbox").check();
      await record.click();
      await expect(exchange).toContainText("Conversation recorded");
      await planPanel.getByLabel("Decision evidence").fill("Fixture fit confirmed");
      await planPanel.getByText("Link justified opportunity",{exact:true}).click();
      await expect(planPanel).toContainText("Linked opportunity: identified");
      await planPanel.getByText("Save work plan",{exact:true}).click();
      await expect(panel).toContainText("Awaiting acceptance");
      await panel.locator("textarea").fill("Reviewed linked opportunity");
      await panel.getByText("Accept responsibility",{exact:true}).click();
      await expect(panel.locator("select")).toBeVisible();
      await planPanel.getByLabel("Original enquiry").selectOption({index:1});
      await planPanel.getByLabel("Decision evidence").fill("Fixture stage decision");
      await planPanel.getByLabel("Next opportunity stage").selectOption("qualified");
      await planPanel.getByText("Record opportunity progression",{exact:true}).click();
      await expect(planPanel).toContainText("Linked opportunity: qualified");
      await page.reload();
      const timeline=page.getByRole("region",{name:"Commercial decisions"});
      for(const phrase of ["Fixture ticketing requirement","Fixture fit confirmed","Fixture stage decision"]) await expect(timeline).toContainText(phrase);
      const read=await db.query("select stage,last_contacted_at,conversion_reference from incoming_leads where id=$1",[id]);
      assert.deepEqual(read.rows[0],{stage:"QUALIFIED",last_contacted_at:null,conversion_reference:null});
      assert.equal((await db.query("select id from product_opportunities")).rows.length,1);
      const progress=async(stage:string,extra:Record<string,string>={})=>update(operatorId,"PROGRESS_OPPORTUNITY",{reason:"Fixture decision",version:await version(),stage,...extra});
      await progress("contacted");await progress("proposal");
      await assert.rejects(progress("converted"),/CONFIRMATION_REQUIRED/);
      await page.reload();
      await expect(planPanel).toContainText("Linked opportunity: proposal");
      await acceptPlan();
      const value=page.getByRole("region",{name:"Commercial value"});
      const recorded=Date.now();
      await expect.poll(()=>Math.floor(Date.now()/1000)).toBeGreaterThan(Math.floor(recorded/1000));
      await value.getByLabel("When it happened").fill(new Date().toISOString().slice(0,19));
      await value.getByLabel("Evidence reference").fill("Fixture contract 01");
      await value.getByText("Record evidenced win",{exact:true}).click();
      await expect(value).toContainText("Buyer agreement recorded");
      await assert.rejects(progress("converted"),/CONFIRMATION_REQUIRED/);
      await value.getByLabel("Customer confirmation date").fill(new Date().toISOString().slice(0,19));
      await value.getByLabel("Customer confirmation reference").fill("Fixture tenant 01");
      await planPanel.getByLabel("Decision evidence").fill("Customer records checked");
      await planPanel.getByText("Record opportunity progression",{exact:true}).click();
      await expect(planPanel).toContainText("Linked opportunity: converted");
      await page.reload();
      await expect(timeline).toContainText("Fixture tenant 01");
      await expect(timeline).toContainText("Fixture contract 01");
      await expect(timeline).toContainText("Fixture call 01");
      assert.equal((await db.query<{conversion_reference:string}>("select conversion_reference from incoming_leads where id=$1",[id])).rows[0].conversion_reference,"Fixture tenant 01");
      console.log("MILESTONE_PASS conversation, buyer agreement, conversion reference, reload, no inferred payment");
      user=viewerId;
      await page.reload();
      await expect(timeline).toContainText("Fixture stage decision");
      await expect(planPanel.getByText("Record opportunity progression",{exact:true})).toBeDisabled();
      console.log("QUALIFICATION_PASS accepted responsibility, retained source, qualify, link once, progress, reload, viewer denial");
    }
  } finally { await browser.close(); }
} finally { server.kill(); await db.close(); }
