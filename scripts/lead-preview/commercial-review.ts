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
        assert.equal(data.action,"ADD_NOTE");
        await update(user,data.action,data.value);
        return route.fulfill({json:{message:"Saved"}});
      }
      const json=await asMember(db,user,async tx=>({
        lead:(await tx.query("select * from incoming_leads where id=$1",[id])).rows[0],
        changes:(await tx.query("select * from incoming_lead_changes where incoming_lead_id=$1 order by created_at desc",[id])).rows,
        members:(await tx.query("select * from revenue_members")).rows,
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
    await panel.locator("select").selectOption({label:"Next step agreed"});
    await panel.locator("textarea").fill("Fixture decision 1");
    await panel.getByText("Record outcome",{exact:true}).click();
    await expect(panel).toContainText("Outcome recorded");
    await expect(panel).toContainText("Review the reported result");
    await update(adminId,"SET_WORK_PLAN",{...plan,ownerId:adminId});
    await page.reload();
    await expect(panel).toContainText("Awaiting acceptance");
    await expect(panel.locator("button")).toHaveCount(0);
    await panel.locator("summary").click();
    await expect(panel.locator("details").getByText(/Fixture decision 1/)).toBeVisible();
    user=viewerId;
    await page.reload();
    await expect(panel).toBeVisible();
    await expect(panel.locator("button")).toHaveCount(0);
    assert.equal((await db.query("select * from incoming_lead_notes where incoming_lead_id=$1 and actor_id=$2",[id,operatorId])).rows.length,2);
    console.log("COMMERCIAL_REVIEW_PASS owner acceptance, persisted outcome, replacement, reload and viewer denial");
  } finally { await browser.close(); }
} finally { server.kill(); await db.close(); }
