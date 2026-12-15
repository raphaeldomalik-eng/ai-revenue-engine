import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { crawlVerifiedSource, extractFromFetchedDocuments, type FetchedDocument } from "../src/nexus/source-discovery/crawler.ts";
import { venueCrawlProfiles, VENUE_EXTRACTORS } from "../src/nexus/source-discovery/venue/profiles.ts";

const home = "https://county.gov.uk/libraries/river-library/";
const title = "<h1>River Library</h1>";
const offer = "Our rooms at River Library are available for public use. We have 3 rooms: The Gallery, Oak Room and the Small Meeting Room.";
function extract(body: string, url = home, name = "River Library") {
  const doc: FetchedDocument = {url,body,kind:"HTML",sourceHash:createHash("sha256").update(body).digest("hex"),
    bytes:Buffer.byteLength(body),observedAt:"2026-12-15T00:00:00Z",contentType:"text/html",retrieval:"STATIC"};
  return extractFromFetchedDocuments([doc], [...VENUE_EXTRACTORS], name);
}

test("an owned enumerated offer yields distinct spaces, with ambiguous labels retained for review", () => {
  const facts = extract(title+"<p>"+offer+"</p>").venueFacts;
  assert.deepEqual(facts.filter(f=>f.fieldName==="spaces").map(f=>[f.value,f.reviewRequired]), [
    ["The Gallery",true], ["Oak Room",false], ["Small Meeting Room",false],
  ]);
  assert.ok(!facts.some(f=>f.fieldName==="capacity" || f.value==="River Library"));
  for (const invalid of [offer.replace("3 rooms","4 rooms"),offer.replace("River","Other"),offer.replace("are available","are not available")]) {
    assert.ok(!extract(title+"<p>"+invalid+"</p>").venueFacts.some(f=>f.fieldName==="spaces"));
  }
});

test("an explicit venue guest range stays separate from layout, room names and bedroom totals", () => {
  const range = "Our meetings space is ideal for weddings catering from 5 to 130 guests";
  const facts = extract("<p>With 78 spacious bedrooms.</p><p>"+range+".</p>").venueFacts;
  assert.deepEqual(facts.filter(f=>f.fieldName==="capacity").map(f=>f.value), [{space:null,layout:"unspecified",count:130,statement:range}]);
  assert.ok(facts.some(f=>f.fieldName==="accommodation" && String(f.value).startsWith("78 ")));
  for (const invalid of [range.replace("5 to 130","130 to 5"),range.replace("ideal","not available"),"Outside catering from 5 to 130 guests"]) {
    assert.ok(!extract("<p>"+invalid+"</p>").venueFacts.some(f=>f.fieldName==="capacity"));
  }
});

test("contact rows are subject bound, unambiguous and outside footer navigation", () => {
  const row = '<div class="contact-row"><span>phone_enabled</span><span>01632 960123</span></div>';
  assert.equal(extract(title+row).publicContacts[0]?.normalized,"+441632960123");
  for (const body of [title+"<footer>"+row+"</footer>",title+row+row.replace("123","999"),"<h1>Other Library</h1>"+row]) {
    assert.equal(extract(body).publicContacts.length,0);
  }
});

test("mismatched link text and destination grant neither address routing authority", () => {
  const link='<a href="mailto:desk@county.gov.uk">rooms@county.gov.uk</a>';
  const ambiguous=extract(title+link);
  assert.ok(ambiguous.warnings.some(w=>w.startsWith("MAILTO_LABEL_CONFLICT:")));
  assert.equal(ambiguous.publicContacts.length,0);
  const corroborated=extract(title+link+"<p>Email: rooms@county.gov.uk</p>");
  assert.deepEqual(corroborated.publicContacts.map(c=>c.value),["rooms@county.gov.uk"]);
  assert.equal(extract(title+link.replace("desk@","rooms@")).publicContacts.length,1);
});

test("a hotel front desk requires corroborating visible digits, exact property URL and heading", () => {
  const url="https://group.example/hotels/dale/";
  const page='<script type="application/ld+json">'+JSON.stringify({"@type":"Hotel",url,name:"Dale House"})+
    '</script><h1>Dale House</h1><p>Front desk: +<a href="tel:441632960123">44-1632-960123</a></p>';
  assert.equal(extract(page,url,"Dale House").publicContacts[0]?.normalized,"+441632960123");
  assert.equal(extract(page,url,"Different House").publicContacts.length,0);
  for (const body of [page.replace("tel:4416","tel:4417"),page.replace(url,url+"other"),page.replace("<h1>Dale","<h1>Other")]) {
    assert.equal(extract(body,url,"Dale House").publicContacts.length,0);
  }
});

test("after verification a relevant facility gap outranks navigation and stops on scoped transport proof",async()=>{
  const calls:string[]=[];
  const pages:Record<string,string>={
    [home]:title+'<div class="address"><span>Park Street</span><span>Leeds</span><span>LS1 1AA</span></div>'+
      '<a href="mailto:library@county.gov.uk">Email</a><p>'+offer+'</p>'+
      '<a href="/libraries/other/amenities/">Facilities</a><a href="'+home+'directions/">Directions</a>'+
      '<a href="'+home+'amenities/">Amenities</a><a href="'+home+'news/">News</a>',
    [home+"amenities/"]:'<p>On-site parking</p><p>Complimentary parking for residents</p>'+
      '<p>Number of wheelchair accessible parking spaces: 4</p><h3>Public Transportation</h3><p>County Station</p>',
  };
  const result=await crawlVerifiedSource({verifiedUrl:home,scopeUrl:home,venueName:"River Library",
    requestedExtractors:[...VENUE_EXTRACTORS],profiles:venueCrawlProfiles(undefined,{venueName:"River Library",emailGoal:true,completeContent:true}),
    emailGoal:true,directoryIdentity:docs=>docs[0]?.url===home,
    budget:{maxPages:4,maxRequests:6,maxBytesPerResponse:1000000,maxRedirects:2,maxRetries:0,minRequestDelayMs:0,timeoutMs:8000},
    resolveHost:async()=>[{address:"93.184.216.34",family:4}],sleep:async()=>{},
    fetchImpl:async input=>{
      const key=String(input);calls.push(key);
      return new Response(pages[key]??"",{status:pages[key]?200:404,headers:{"content-type":"text/html"}});
    }});
  assert.deepEqual(calls,["https://county.gov.uk/robots.txt",home,home+"amenities/"]);
  const facts=extractFromFetchedDocuments(result.documents,[...VENUE_EXTRACTORS],"River Library").venueFacts;
  assert.ok(facts.some(f=>f.fieldName==="publicTransport"&&String(f.value).includes("County Station")));
  assert.ok(facts.some(f=>f.fieldName==="parking"&&f.value==="Complimentary parking for residents"));
  assert.equal(result.observability?.stopReason,"VERIFICATION_EVIDENCE_COMPLETE");
});

test("a named room list needs a matching facility heading to distinguish a gallery from navigation",()=>{
  for(const [heading,review] of [["River Library - Gallery and Meeting Rooms",false],["River Library - Photo Gallery and Meeting Rooms",true],["Other Library - Gallery and Meeting Rooms",true]] as const){
    const found=extract("<h1>"+heading+"</h1><p>"+offer+"</p><p>Free Wi-Fi</p>");
    assert.equal(found.venueFacts.some(f=>f.value==="The Gallery" && !f.reviewRequired),!review);
    assert.ok(found.venueFacts.some(f=>f.fieldName==="wifi"&&f.value==="Free Wi-Fi"));
  }
  assert.equal(extract(title+'<a href="mailto:bookings@county.gov.uk">Meeting hire</a>').publicContacts[0]?.purpose,"BOOKINGS");
});

test("access follows a bounded facility block and guest parking terms remain separate from price",()=>{
  const found=extract(title+"<p>Complimentary parking for residents</p><p>Car parking</p><p>Parking for registered guests only</p><p>Number of wheelchair accessible parking spaces: 2</p><p>Ramp access to reception</p><p>Other site</p><p>Ramp access to restaurant</p>");
  assert.ok(found.venueFacts.some(f=>f.fieldName==="accessibility"&&f.value==="wheelchair accessible parking spaces: 2. Ramp access to reception"));
  assert.ok(found.venueFacts.some(f=>f.fieldName==="parking"&&f.value==="Parking for registered guests only"&&f.reviewRequired));
  assert.ok(found.venueFacts.some(f=>f.fieldName==="parking"&&f.value==="Complimentary parking for residents"&&!f.reviewRequired));
});
