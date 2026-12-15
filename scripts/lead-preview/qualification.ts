import { qualificationEvidence, type QualificationLead } from "../../src/incoming-leads/qualification.ts";
import type { Change } from "../../src/incoming-leads/commercial-review.ts";
// Local Next build + disposable AIRE migrations. Never use a hosted database.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { chromium,expect } from "@playwright/test";
import { createPreviewDatabase, asMember, receiveScenario, operatorId, adminId, viewerId } from "./database.ts";

const db=await createPreviewDatabase();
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
        assert.ok(["SET_WORK_PLAN","ADD_NOTE","QUALIFY","LINK_OPPORTUNITY","PROGRESS_OPPORTUNITY"].includes(data.action));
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
      user=viewerId;
      await page.reload();
      await expect(timeline).toContainText("Fixture stage decision");
      await expect(planPanel.getByText("Record opportunity progression",{exact:true})).toBeDisabled();
      console.log("QUALIFICATION_PASS accepted responsibility, retained source, qualify, link once, progress, reload, viewer denial");
    }
  } finally { await browser.close(); }
} finally { server.kill(); await db.close(); }
