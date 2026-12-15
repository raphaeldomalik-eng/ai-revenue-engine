import assert from "node:assert/strict";
import test from "node:test";
import { crawlVerifiedSource, extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";
import { VENUE_EXTRACTORS, venueCrawlProfiles } from "../src/nexus/source-discovery/venue/profiles.ts";
import { venueTarget } from "../src/nexus/source-discovery/venue/targeted-acquisition.ts";

const home = "https://operator.co.uk/properties/river-hall/";
const name = "River Hall";
const body = '<h1>River Hall</h1><div class="address"><span>Park Street</span><span>Leeds</span><span>LS1 1AA</span></div>'+
  '<a href="mailto:info@operator.co.uk">Information</a><p>Our meetings space is ideal for weddings catering from 5 to 130 guests.</p>';
function link(path:string,text:string) { return '<a href="'+home+path+'">'+text+'</a>'; }

async function run(pages: Record<string,string>, pdfs = 1, requests = 6) {
  const calls:string[]=[];
  const result = await crawlVerifiedSource({
    verifiedUrl:home, scopeUrl:home, venueName:name, emailGoal:true,subjectType:"VENUE",
    requestedExtractors:[...VENUE_EXTRACTORS],
    profiles:venueCrawlProfiles(undefined,{venueName:name,emailGoal:true,completeContent:true}),
    budget:{maxPages:6,maxRequests:requests,maxPdfDocuments:pdfs,maxBytesPerResponse:1000000,maxRedirects:2,maxRetries:0,minRequestDelayMs:0,timeoutMs:8000},
    sleep:async()=>{},resolveHost:async()=>[{address:"93.184.216.34",family:4}],
    fetchImpl:async input=>{
      const url=String(input);
      if(url.endsWith("/robots.txt"))return new Response("",{status:404});
      assert.ok(url.startsWith(home));
      const path=url.slice(home.length);calls.push(path);
      return new Response(pages[path]??"",{status:pages[path]?200:404,headers:{"content-type":path.endsWith(".pdf")?"application/pdf":"text/html"}});
    }
  });
  return {calls,result,facts:extractFromFetchedDocuments(result.documents,[...VENUE_EXTRACTORS],name)};
}

test("a venue range leaves room layouts open and hire pages outrank parent navigation",async()=>{
  const {calls,facts}=await run({"":body+link("cafe","Cafe")+link("rooms","Rooms")+link("hotel-room-rates","Rates")+
    '<a href="/properties/other/chart">Room capacities</a>'+link("layout","Room layouts")+link("event-bookings","Event bookings"),
    layout:"<h2>Oak Room</h2><table><tr><th>Room</th><th>Theatre</th><th>Boardroom</th></tr><tr><td>Oak Room</td><td>70</td><td>18</td></tr></table>",
    "event-bookings":'<a href="mailto:events@operator.co.uk">Events team</a>'});
  assert.deepEqual(calls,["","layout","event-bookings"]);
  const values=facts.venueFacts.filter(f=>f.fieldName==="capacity").map(f=>f.value as {count:number;space:string|null});
  assert.ok(values.some(f=>!f.space && f.count===130));
  assert.deepEqual(values.filter(f=>f.space==="Oak Room").map(f=>f.count).sort(),[18,70]);
  assert.ok(facts.publicContacts.some(c=>c.purpose==="SALES_HIRE"));
});

test("a linked conference brochure can be read within the existing PDF and request allowances",async()=>{
  const stream="BT /F1 12 Tf 72 720 Td (River Hall conference brochure. Enquiries: events@operator.co.uk available for bookings.) Tj ET";
  const pdf="%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n5 0 obj << /Length "+stream.length+" >> stream\n"+stream+"\nendstream\nendobj\n%%EOF";
  const pages={"":body+link("privacy.pdf","Privacy notice")+link("brochure.pdf","Conference brochure"),"brochure.pdf":pdf};
  const allowed=await run(pages);
  assert.deepEqual(allowed.calls,["","brochure.pdf"]);
  assert.match(allowed.result.documents[1]!.pdfPages![0]!,/conference brochure/);
  assert.deepEqual((await run(pages,0)).calls,[""]);
  assert.deepEqual((await run(pages,1,2)).calls,[""]);
});

test("conflicting parking terms justify one arrival check, with no inferred visitor concession",async()=>{
  const {calls,facts}=await run({"":body+"<p>Car park</p><p>Free parking for residents</p><p>Parking for registered guests only</p>"+
    "<p>Train station nearby</p>"+link("directions","Directions")+link("getting-here","Getting here"),
    directions:"<p>Car park</p><p>Free parking for residents</p><p>Parking available for all hotel customers, guests, visitors</p>"});
  assert.deepEqual(calls,["","directions"]);
  assert.ok(facts.venueFacts.some(f=>f.fieldName==="parking"&&f.reviewRequired&&String(f.value).includes("visitors")));
  assert.ok(!facts.venueFacts.some(f=>f.fieldName==="parking"&&!f.reviewRequired&&String(f.value).includes("visitors")));
});

test("access details remain scoped and the count of accessible bays is not general parking",async()=>{
  const {facts}=await run({"":body+"<p>Flat terrain between parking and entrance</p><p>Number of wheelchair accessible parking spaces: 3</p><p>Parking drop-off point adjacent to entrance</p>"});
  assert.ok(facts.venueFacts.some(f=>f.fieldName==="accessibility"&&String(f.value).includes("Flat terrain")&&String(f.value).includes("drop-off")));
  assert.ok(!facts.venueFacts.some(f=>f.fieldName==="parking"));
  assert.equal(venueTarget(home+"bedrooms","Book a room"),undefined);
  assert.equal(venueTarget(home+"policy.pdf","Meetings brochure"),undefined);
});
