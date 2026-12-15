import { prioritiseOverview, type QueueRow } from "../../src/operator-ui/overview-priority.ts";
import type { OperatorOverview } from "../../src/operator-ui/logic.ts";
// Local Next build + disposable AIRE migrations. Never use a hosted database.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { chromium,expect } from "@playwright/test";
import { createPreviewDatabase, asMember, receiveScenario, operatorId } from "./database.ts";

const db=await createPreviewDatabase();
const {lead_id:id}=await receiveScenario(db);

const baseReport={refreshedAt:new Date().toISOString(),inbound:{activeGenuine:0,canonicalLeads:1,sourceActivities:1},
  prospects:{identityDecisions:0,contactable:0,canonical:0},research:{failedToday:0,totalRuns:0,activeOrPartialRuns:0},
  attention:[],recentChanges:[]} as unknown as OperatorOverview;
const read=()=>asMember(db,operatorId,async tx=>{
  const queue=async(view:string,classification="ALL")=>(await tx.query<QueueRow>(
    "select * from list_incoming_lead_queue(p_view=>$1,p_classification=>$2,p_limit=>6)",[view,classification])).rows;
  return prioritiseOverview(baseReport,await queue("follow-up-due"),await queue("needs-review"),
    await queue("high-intent"),await queue("high-intent","NEEDS_REVIEW"));
});
const before=await read();
assert.equal(before.inbound.needsReview,1);
await asMember(db,operatorId,tx=>tx.query("select update_incoming_lead($1,'SET_WORK_PLAN',$2::jsonb)",[id,
  JSON.stringify({ownerId:operatorId,nextAction:"Check original enquiry",followUpAt:new Date(Date.now()-86400000).toISOString()})]));
const report=await read();
assert.equal(report.inbound.followUpDue,1);
const base="http://127.0.0.1:3194";
const server=spawn(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","3194"],
  {stdio:"inherit",env:{NODE_ENV:"production",PATH:process.env.PATH,HOME:process.env.HOME,NEXT_TELEMETRY_DISABLED:"1"}});
try {
  const url=base+"/operator";
  await expect.poll(()=>fetch(url).then(r=>r.status).catch(()=>0),{timeout:20000}).toBe(200);
  const browser=await chromium.launch({channel:"chrome"});
  try {
    const page=await browser.newPage();

    let overview=report;
    await page.route("**/*",async route=>{
      const u=new URL(route.request().url());
      if(u.origin!==base) return route.abort();
      if(u.pathname==="/api/operator") return route.fulfill({json:{access:"OPERATOR",overview}});
      return u.pathname.startsWith("/api/")?route.abort():route.continue();
    });
    await page.goto(url);
    await expect(page.getByRole("heading",{name:"Review overdue work"})).toBeVisible();
    await expect(page.locator(".highest-value-action a")).toHaveAttribute("href","/operator/incoming-leads?view=follow-up-due");
    await expect(page.locator(".overview-attention .overview-item")).toHaveCount(1);
    await expect(page.locator(".overview-item").first()).toHaveAttribute("href","/operator/incoming-leads/"+id);
    overview=prioritiseOverview(baseReport,[],[],[],[]);
    await page.setViewportSize({width:390,height:844});
    await page.reload();
    await expect(page.getByRole("heading",{name:"No overdue or pending reviews"})).toBeVisible();
    console.log("OVERVIEW_PRIORITY_PASS authenticated isolated queue, overdue route, unique lead, empty state");
  } finally { await browser.close(); }
} finally { server.kill(); await db.close(); }
