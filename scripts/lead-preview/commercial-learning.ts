import {directReview} from "../../src/incoming-leads/commercial-review.ts";
import {buildAttentionBoard} from "../../src/incoming-leads/attention.ts";
import {spawn} from "node:child_process";
import {chromium,expect} from "@playwright/test";
import {workforce} from "../../src/incoming-leads/workforce.ts";

const base="http://127.0.0.1:3194";
const id="00000000-0000-4000-8000-000000000123";
const server=spawn(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","3194"],
  {stdio:"inherit",env:{NODE_ENV:"production",PATH:process.env.PATH,HOME:process.env.HOME,NEXT_TELEMETRY_DISABLED:"1"}});
try {
  const url=base+"/operator/incoming-leads";
  await expect.poll(()=>fetch(url).then(r=>r.status).catch(()=>0),{timeout:20000}).toBe(200);
  const browser=await chromium.launch({channel:"chrome"});
  try {
    const page=await browser.newPage();

    const run={id,status:"COMPLETED",territory_code:"GB",focus:"VENUE",created_at:new Date().toISOString(),
      summary:{discovered:4,qualified:1,enrichmentAttemptedCount:2,enrichmentMateriallyChangedCount:1}};
    const lead={id,owner_id:"reviewer",display_name:"Fixture case",stage:"NEW",next_action:"Verify fit",follow_up_at:"2026-01-06"};
    const entry={actor_id:"reviewer",incoming_lead_id:id,previous_values:lead};
    const data=workforce([lead],[
      {...entry,id:"p",action:"SET_WORK_PLAN",created_at:"2026-01-01",new_values:lead},
      {...entry,id:"a",action:"ADD_NOTE",created_at:"2026-01-02",new_values:{id,note:"Work review · p · Accepted · Review source"}},
      {...entry,id:"b",action:"ADD_NOTE",created_at:"2026-01-03",new_values:{id,note:"Work review · p · False positive · Contradictory record"}}
    ]);
    const direct=directReview([{...lead,owner_id:null,identity_review_state:"RESOLVED",highest_intent_source_category:"DEMO_REQUEST"}],
      [{incoming_lead_id:id,source_category:"DEMO_REQUEST",product_code:"event-suite",occurred_at:"2026-11-24",processing_state:"PROCESSED",environment:"PRODUCTION",is_test:false}]);
    let reads=0;
    await page.route("**/*",route=>{
      const u=new URL(route.request().url());
      if(u.origin!==base||route.request().method()!=="GET")return route.abort();
      if(u.pathname==="/api/operator")return route.fulfill({json:{access:"VIEWER",runHistory:{pageCount:1,summary:{totalRuns:1,completedRuns:1,appearances:4,introductions:2},runs:[{...run,createdAt:run.created_at,territoryCode:"GB",appearances:4,introductions:2,currentDispositions:{qualified:1,review:1,rejected:2}}]},runs:[run],selectedRun:run,candidates:[],latestRunId:id}});
      if(u.pathname==="/api/incoming-leads" && u.searchParams.get("view")==="direct-progress")return route.fulfill({status:[403,503,200][reads++]??200,json:direct});
      if(u.pathname==="/api/incoming-leads")return route.fulfill({json:u.searchParams.get("view")==="workforce"
        ?{...data,members:[],userId:"viewer"}:{access:"VIEWER",userId:"viewer",board:buildAttentionBoard([]),truncated:false,metrics:{},members:[],leads:[],totalCount:0}});
      return u.pathname.startsWith("/api/")?route.abort():route.continue();
    });
    page.on("pageerror",e=>console.error(e.message));
    await page.goto(url);
    const review=page.getByRole("region",{name:"Direct sales enquiries"});
    const open=review.getByRole("button");
    for(const message of ["Access denied.","Complete direct enquiry figures unavailable.","24/11/2026"]){
      await open.press("Enter",{timeout:8000});
      await expect(review).toContainText(message);
    }
    await expect(review).toContainText("Awaiting allocation");
    await expect(review).toContainText("Plan needs owner");
    await page.evaluate(()=>window.dispatchEvent(new Event("incoming-lead-updated")));
    await expect(review).toContainText("Work changed");
    await expect(review).not.toContainText("24/11/2026");
    await open.press("Enter");
    await expect(review).toContainText("24/11/2026");
    console.log("DIRECT_REVIEW_PASS denial, error, retry, stale invalidation, keyboard recovery");
    const queue=page.getByRole("region",{name:"Workforce responsibilities"});
    await queue.getByText("Review workforce responsibilities").click({timeout:8000});
    await expect(queue).toContainText("Fixture case");
    await queue.locator("summary").click();
    await expect(queue).toContainText("Conversation to confirmed assisted conversion · Unavailable");
    await expect(queue).toContainText("1 of 1 recorded by the due time");
    await expect(queue).toContainText("1440 minutes on average");
    await expect(queue).toContainText("Contradictory record");
    await expect(queue).toContainText("Agreed value unavailable");
    await expect(queue).toContainText("net revenue unavailable");
    await queue.getByLabel("My work").check();
    await expect(queue).toContainText("0 matching cases");
    await page.goto(base+"/operator/runs");
    const inspect=page.getByRole("link",{name:/Inspect/});
    for(const [width,height] of [[1366,768],[1440,900],[1920,1080]]){
      await page.setViewportSize({width,height});
      await inspect.press("Enter",{timeout:8000});
      const dialog=page.getByRole("dialog",{name:"Run inspection"});
      await expect(dialog.getByText(/2 new · 4 appearances/)).toBeVisible();
      await expect(dialog.getByRole("region",{name:"Research yield"})).toContainText("1 of 4");
      await expect(dialog.getByRole("button",{name:"Close inspection"})).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(inspect).toBeFocused();
    }
    console.log("INSPECTION_PASS keyboard, history, focus return at three widths");
    await page.goto(base+"/operator/runs/"+id);
    const yieldPanel=page.getByRole("region",{name:"Research yield"});
    await expect(yieldPanel).toContainText("1 of 4 (25.0%)");
    await expect(yieldPanel).toContainText("1 of 2 (50.0%)");
    await expect(yieldPanel).toContainText("Unavailable — result counts differ");
    console.log("LEARNING_PASS filtered cases, missing denominator, historical yield, incomplete records");
  } finally {await browser.close();}
} finally {server.kill();}
