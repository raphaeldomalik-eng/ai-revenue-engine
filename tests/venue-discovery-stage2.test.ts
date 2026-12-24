import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { assessWebsiteIdentity } from "../src/nexus/official-website-discovery.ts";
import { crawlVerifiedSource, extractFromFetchedDocuments, type FetchedDocument } from "../src/nexus/source-discovery/crawler.ts";
import { withinPropertyScope } from "../src/nexus/source-discovery/property-scope.ts";
import { venueCrawlProfiles, VENUE_EXTRACTORS } from "../src/nexus/source-discovery/venue/profiles.ts";

const path = "https://group.example/holidayinn/hotels/gb/en/newport/nptuk/hoteldetail";
const address = "THE COLDRA, NEWPORT, SOUTH WALES, NP18 2YG";
function hotel(url=path, name="Holiday Inn Newport", street="The Coldra", postcode="NP18 2YG", country="United Kingdom") {
  return '<script type="application/ld+json">'+JSON.stringify({"@type":"Hotel",url,name,
    address:{"@type":"PostalAddress",streetAddress:street,addressLocality:"Newport",postalCode:postcode,addressCountry:country}})+'</script>';
}
const visible = "<h1>Holiday Inn Newport</h1><p>The Coldra Newport, NP18 2YG United Kingdom</p>";
// Found by search by default. A property page is only ever accepted on the property rules when the website is already held.
function examine(body:string,url=path,name="HOLIDAY INN",held=address,locality="Newport",searched=true) {
  const doc:FetchedDocument={url,body,kind:"HTML",sourceHash:createHash("sha256").update(body).digest("hex"),
    bytes:Buffer.byteLength(body),observedAt:"2026-12-15T00:00:00Z",contentType:"text/html",retrieval:"STATIC"};
  const extracted=extractFromFetchedDocuments([doc],["IDENTITY","SOURCE_CLASSIFICATION","VENUE_FACTS"],name);
  const verdict=assessWebsiteIdentity({venueName:name,country:"GB",heldAddress:held,finalUrl:url,requireOperatedSite:searched,
    context:{locality,targetWebsite:url,territory:"GB",existingFacts:[{fieldName:"formattedAddress",value:held,evidenceRef:"retained"}]},
    documents:[doc],identityFacts:extracted.identityFacts});
  return {verdict,extracted};
}

test("a property suffix requires corroborated location, street, path and postcode",()=>{
  const {verdict,extracted}=examine(visible+hotel(),path,undefined,undefined,undefined,false);
  assert.deepEqual(extracted.identityFacts.filter(f=>f.fieldName==="address").map(f=>f.value),
    ["The Coldra, Newport, NP18 2YG, United Kingdom","The Coldra Newport, NP18 2YG United Kingdom"]);
  assert.equal(verdict.verified,true);
  assert.equal(verdict.scopeUrl,path+"/");
  // Accepted cost of refusing listings: this genuine chain page waits for review when a search found it.
  assert.equal(examine(visible+hotel()).verdict.reason,"GROUP_PAGE_OPERATOR_NOT_PROVEN");
  assert.equal(withinPropertyScope(path.replace("nptuk","other"),verdict.scopeUrl!),false);
  assert.equal(examine(visible+hotel(path.replace("nptuk","other"))).verdict.verified,false);
  assert.equal(examine(visible+hotel(path,undefined,"Other Road")).verdict.verified,false);
  assert.equal(examine(visible+hotel(path,undefined,undefined,"NP18 2XX")).verdict.verified,false);
  assert.equal(examine(visible+hotel(path,undefined,undefined,undefined,"USA")).verdict.reason,"ADDRESS_COUNTRY_CONFLICT");
  const brand="https://group.example/holidayinn/";
  assert.equal(examine(visible+hotel(brand),brand).verdict.verified,false);
  const wrong=path.replace("/newport/","/cardiff/");
  assert.equal(examine(visible+hotel(wrong),wrong).verdict.verified,false);
  assert.equal(examine(visible+hotel(path,"Holiday Inn Express Newport")).verdict.verified,false);
});

test("a hotel's lobby bar and parent are not the property's classification",()=>{
  const body=visible+hotel().replace('"@type":"Hotel"', '"@type":"Hotel","containsPlace":[{"@type":"BarOrPub"}],"parentOrganization":{"@type":"Organization"}');
  const {extracted}=examine(body);
  const types=extracted.identityFacts.find(f=>f.fieldName==="schemaOrgTypes")!.value as string[];
  assert.ok(types.includes("Hotel"));
  assert.ok(!types.includes("BarOrPub")&&!types.includes("Organization"));
});

test("ordinary opening hours, maps and social links are not geographical proof",()=>{
  const body='<title>The Royal Exchange</title><h1>The Royal Exchange</h1><p>Closed on Sunday and Bank Holidays.</p>'+
    '<iframe src="https://map.example/London"></iframe><a href="https://other.example/EC3V">Map</a>';
  const {verdict,extracted}=examine(body,"https://www.theroyalexchange.co.uk/","The Royal Exchange","Bank, City of London, London, EC3V 3LN","London");
  assert.ok(extracted.identityFacts.some(f=>f.fieldName==="siteDescription"&&String(f.value).includes("Bank Holidays")));
  assert.equal(verdict.verified,false);
});

const library="https://council.gov.uk/libraries/elgin-library/";
const location='<div class="address"><span>Cooper Park</span><span>Elgin</span><span>IV30 1HS</span></div>';
const offer="Our rooms at Elgin Library are available for public use. We have 3 rooms including the Small Meeting Room.";
const page="<title>Elgin Library</title><h1>Elgin Library</h1>"+location;
test("property contact block outranks council footer and negated offers are not suitability",()=>{
  const {extracted}=examine(page+'<footer><div class="address"><span>Council HQ</span><span>Elgin</span><span>IV30 1BX</span></div></footer>'+
    '<p>'+offer.replace("are available","are not available")+'</p>',library,"Elgin Library","Cooper Park, Elgin IV30 1HS, UK","Elgin");
  assert.deepEqual(extracted.identityFacts.filter(f=>f.fieldName==="address").map(f=>f.value),["Cooper Park, Elgin, IV30 1HS"]);
  assert.ok(!extracted.venueFacts.some(f=>f.fieldName==="hireSuitability"));
});

async function crawl(url:string, name:string, pages:Record<string,string>,scopeUrl?:string) {
  const calls:string[]=[];
  const result=await crawlVerifiedSource({verifiedUrl:url,scopeUrl,venueName:name,requestedExtractors:[...VENUE_EXTRACTORS],
    profiles:venueCrawlProfiles(undefined,{venueName:name,emailGoal:true,completeContent:true}),emailGoal:true,
    directoryIdentity:docs=>docs[0]?.url===library,
    budget:{maxPages:4,maxRequests:6,maxBytesPerResponse:1000000,maxRedirects:2,maxRetries:0,minRequestDelayMs:0,timeoutMs:8000},
    resolveHost:async()=>[{address:"93.184.216.34",family:4}],sleep:async()=>{},
    fetchImpl:async input=>{
      const key=String(input);calls.push(key);
      return key.endsWith("/robots.txt")?new Response("",{status:404}):
        new Response(pages[key]??"",{status:pages[key]?200:404,headers:{"content-type":"text/html"}});
    }});
  return {calls,result};
}
test("facility link wins on a located library and the verifier stops with sufficient proof",async()=>{
  const rooms=library+"gallery-and-meeting-rooms/";
  const {calls,result}=await crawl(library,"Elgin Library",{
    [library]:page+'<a href="mailto:library@council.gov.uk">Email</a><a href="/contact">Contact</a>'+
      '<a href="'+library+'gallery/">Gallery</a><a href="'+rooms+'">Gallery and Meeting Rooms</a>',
    [rooms]:page+"<p>"+offer+"</p>",
  },library);
  assert.deepEqual(calls,["https://council.gov.uk/robots.txt",library,rooms]);
  assert.equal(result.observability?.stopReason,"VERIFICATION_EVIDENCE_COMPLETE");
  const facts=extractFromFetchedDocuments(result.documents,[...VENUE_EXTRACTORS],"Elgin Library");
  assert.ok(facts.venueFacts.some(f=>f.fieldName==="hireSuitability"&&f.value===offer&&f.sourceUrl===rooms));
  assert.ok(!facts.venueFacts.some(f=>f.fieldName==="capacity"));
});

test("explicit directions take priority over press, menus and unrelated or external links",async()=>{
  const home="https://exchange.example/find-us/";
  const {calls}=await crawl(home,"Exchange",{
    [home]:'<h1>Exchange</h1><a href="/contact/">Press</a><a href="/private-hire/">Private Hire</a>'+
      '<a href="https://maps.example/directions/">Directions</a><a href="/access-and-facilities/">Access and Facilities</a>',
  });
  assert.equal(calls[2],"https://exchange.example/access-and-facilities/");
  assert.ok(!calls.some(x=>x.includes("maps.example")));
  assert.ok(calls.length<=6);
});
