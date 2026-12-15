import {candidateFrom,distinctiveNameTokens,registrableDomain,type PublicWebSearchResult} from '../official-website-discovery.ts';
import {foreignSearchLocation} from '../venue-geography.ts';
import {headingNamesVenue,propertyPathEnd} from '../source-discovery/property-scope.ts';

/**
 * Bounded website-discovery ladder for one named venue.
 *
 * A search result is never an official website here: every candidate still goes
 * through first-party identity verification. The ladder only improves which
 * pages are put forward. Search and verified identity are separate decisions.
 */

const fold=(v:string)=>v.normalize('NFKD').replace(/[̀-ͯ]/g,'');
// Trailing descriptors that inventory sources append to a trading name. Explicit
// phrases only: "Liverpool Cricket Club" and "Bude Beach Hut Weddings" stay whole.
const DESCRIPTOR_SUFFIX=/\s+(?:(?:luxury\s+)?(?:boutique\s+)?(?:music|wedding|event|events)\s+venue|venue|restaurant|cafe\s+bar\s*(?:&|and)\s*jazz\s+club|(?:&|and)\s+spa)$/i;
const SEPARATOR=/\s+[:|–—]\s+|\s+-\s+/;

/** Search-ready trading name: separators, descriptors, stray punctuation and SHOUTING removed. */
export function cleanVenueName(raw:string):string{
 let name=fold(String(raw??'')).replace(/[`´‘’]/g,"'").replace(/\s+/g,' ').trim();
 const head=name.split(SEPARATOR)[0]!.trim();
 if(head.length>=3&&distinctiveNameTokens(head).length)name=head;
 for(let i=0;i<2;i++){const next=name.replace(DESCRIPTOR_SUFFIX,'').trim();if(next.length>=3&&distinctiveNameTokens(next).length)name=next;}
 if(name===name.toUpperCase()&&/[A-Z]{3}/.test(name))name=name.toLowerCase().replace(/(^|[\s'(-])(\p{L})/gu,(_,a:string,b:string)=>a+b.toUpperCase()).replace(/'S\b/g,"'s");
 return name;
}

const POSTCODE=/\b([A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?)\s*(\d[ABD-HJLNP-UW-Z]{2})\b/i;
export function ukPostcode(address:string|null|undefined):string|null{
 const m=POSTCODE.exec(String(address??'').toUpperCase());return m?`${m[1]} ${m[2]}`:null;
}
const COUNTIES=new Set(['bedfordshire','berkshire','buckinghamshire','cambridgeshire','cheshire','cornwall','cumbria','derbyshire','devon','dorset','durham','east sussex','essex','gloucestershire','hampshire','herefordshire','hertfordshire','kent','lancashire','leicestershire','lincolnshire','merseyside','middlesex','norfolk','north yorkshire','northamptonshire','northumberland','nottinghamshire','oxfordshire','rutland','shropshire','somerset','staffordshire','suffolk','surrey','tyne and wear','warwickshire','west midlands','west sussex','west yorkshire','south yorkshire','wiltshire','worcestershire','greater london','greater manchester','east yorkshire']);
const COUNTRY_WORDS=new Set(['united kingdom','uk','england','scotland','wales','northern ireland','great britain','south africa']);
const title=(v:string)=>v.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu,(_,a:string,b:string)=>a+b.toUpperCase());

/** The post town of a held UK address: the component just before the first postcode, skipping a county. */
export function townFromAddress(address:string|null|undefined):string|null{
 const parts=String(address??'').split(',').map(p=>p.trim()).filter(Boolean);
 const at=parts.findIndex(p=>POSTCODE.test(p.toUpperCase()));if(at<1)return null;
 for(let i=at-1;i>=0&&i>=at-2;i--){
  const part=parts[i]!.replace(POSTCODE,'').trim(),low=part.toLowerCase();
  if(!part||COUNTIES.has(low)||COUNTRY_WORDS.has(low)||/^(?:south|north|mid|west) wales$/.test(low)||/\d/.test(part)||/\b(?:road|street|lane|place|walk|way|avenue|farm|beach|house|hall)\b/i.test(part))continue;
  return title(part);
 }
 return null;
}
export function searchLocality(locality:string|null|undefined,address:string|null|undefined):string|null{
 const held=String(locality??'').trim();
 if(held&&!COUNTRY_WORDS.has(held.toLowerCase()))return held;
 return townFromAddress(address);
}

export type LadderStep={source:'WEB'|'PLACES'|'WEB_ALTERNATIVE';query:string};
/** At most four Serper and two Brave calls; the policy's per-run provider caps (8/2) still bind. */
export function discoveryLadder(input:{name:string;locality:string|null;address:string|null}):LadderStep[]{
 const clean=cleanVenueName(input.name),full=fold(input.name).replace(/[`´‘’]/g,"'").replace(/\s+/g,' ').trim();
 const town=searchLocality(input.locality,input.address),postcode=ukPostcode(input.address);
 const where=town??postcode;
 const steps:LadderStep[]=[];
 const add=(source:LadderStep['source'],query:string)=>{query=query.replace(/\s+/g,' ').trim();if(query.length>3&&query.length<=400&&!steps.some(s=>s.source===source&&s.query.toLowerCase()===query.toLowerCase()))steps.push({source,query});};
 add('WEB',where?`${clean} ${where}`:clean);
 if(postcode||town)add('PLACES',`${clean} ${postcode??town}`);
 if(postcode)add('WEB',`"${clean}" ${postcode}`);
 add('WEB',`${clean}${town?' '+town:''} venue hire events`);
 add('WEB_ALTERNATIVE',where?`${clean} ${where}`:clean);
 if(full.toLowerCase()!==clean.toLowerCase())add('WEB_ALTERNATIVE',`"${full}"${where?' '+where:''}`);
 else if(postcode&&town)add('WEB_ALTERNATIVE',`"${clean}" ${postcode}`);
 return steps;
}

const slug=(v:string)=>fold(v).toLowerCase().replace(/[^a-z0-9]+/g,'');
/**
 * The page verification should start from. A venue's own site is verified from its
 * homepage; a multi-location operator's page for this venue (…/pubs/ye-olde-cock-tavern/)
 * is kept down to the path segment that names the venue, so another branch's homepage
 * is never verified in its place.
 */
export function landingPage(url:string,venueName:string,property=false):string{
 const u=new URL(url);u.protocol='https:';u.hash='';u.username='';u.password='';
 for(const key of [...u.searchParams.keys()])if(/^(utm_|cm_mmc$|gclid$|srsltid$|fbclid$)/i.test(key))u.searchParams.delete(key);
 const tokens=distinctiveNameTokens(cleanVenueName(venueName)).filter(t=>t.length>=4),segments=u.pathname.split('/').filter(Boolean);
 const last=segments.findLastIndex(s=>tokens.some(t=>slug(s).includes(t)));
 if(property||[...u.searchParams.keys()].some(k=>/^(?:property|hotel|venue|branch|location|site|facility)(?:_?id|code)?$/i.test(k)))return u.href;
 const end=propertyPathEnd(segments,last);
 if(last>=0&&end===segments.length&&(last<end-1||/\.[a-z]+$/i.test(segments[last]!)))return u.href;
 u.search='';
 u.pathname=last>=0?'/'+segments.slice(0,end).join('/')+'/':'/';
 return u.href;
}

const DOMAIN_IN_TEXT=/\b((?:www\.)?[a-z0-9][a-z0-9-]{1,62}(?:\.[a-z0-9-]{1,62})*\.(?:co\.uk|org\.uk|uk|com|net|org|events|london|wedding|bar|pub|restaurant))\b/gi;
/** Venue-named domains quoted in directory titles/snippets (Hitched, TripAdvisor, Companies House). */
export function domainsInDirectoryResult(result:PublicWebSearchResult,venueName:string):PublicWebSearchResult[]{
 const tokens=distinctiveNameTokens(cleanVenueName(venueName)).filter(t=>t.length>=4);if(!tokens.length)return [];
 const own=registrableDomain(new URL(result.url).hostname.toLowerCase());
 const found=new Set<string>();
 for(const m of `${result.title??''} ${result.snippet??''}`.matchAll(DOMAIN_IN_TEXT)){
  const host=m[1]!.toLowerCase().replace(/^www\./,''),reg=registrableDomain(host);
  if(reg===own||!tokens.some(t=>reg.replace(/[^a-z0-9]/g,'').includes(t)))continue;found.add(reg);
 }
 return [...found].slice(0,2).map(reg=>({url:`https://${reg}/`,title:result.title??null,snippet:`Named by directory result ${result.url}`.slice(0,500)}));
}

export type LadderReceipt={source:LadderStep['source'];query:string;provider:string;observedAt:string;results:PublicWebSearchResult[]};
export type LadderCandidate={observedAt:string;websiteSeed:string;sourceUrl:string;websiteAuthority:'UNVERIFIED_SEARCH_RESULT';identityEstablished:false;canonicalImportAllowed:false;searchRank:number;rankingReasons:string[]};

/**
 * Candidates from all ladder receipts, best evidence first. Same selection rules as the
 * single-search path (venue-named domain, else a title-matched site homepage), plus a
 * business-profile website whose listing carries the held postcode or town.
 */
export type DiscoveryIdentity={name:string;locality:string|null;address:string|null;country?:'GB'|'ZA';failedWebsites?:unknown;now?:number};
function failedSeed(seed:string, input:DiscoveryIdentity){
 if(!Array.isArray(input.failedWebsites))return false;
 const u=new URL(seed);
 return input.failedWebsites.some(f=>{
  try{
   const prior=new URL(f.url);
   return prior.hostname.replace(/^www\./,'')===u.hostname.replace(/^www\./,'') &&
     (prior.pathname.replace(/\/$/,'')===u.pathname.replace(/\/$/,'')||Date.parse(f.retryNotBefore)>(input.now??Date.now()));
  }catch{return false;}
 });
}
export function ladderCandidates(receipts:LadderReceipt[],input:DiscoveryIdentity):{candidates:LadderCandidate[];derivedResults:PublicWebSearchResult[]}{
 const name=cleanVenueName(input.name);if(!distinctiveNameTokens(name).length&&!distinctiveNameTokens(input.name).length)return {candidates:[],derivedResults:[]};
 const derived=new Map<string,PublicWebSearchResult>();
 const postcode=ukPostcode(input.address)?.replace(/\s+/g,''),town=searchLocality(input.locality,input.address)?.toLowerCase()??null;
 type Scored=ReturnType<typeof candidateFrom>&{profile:boolean;order:number;exact:boolean;authority:boolean;property:boolean;local:boolean;observedAt:string};
 const scored:Scored[]=[];let order=0;
 for(const receipt of receipts){
  receipt.results.forEach((result,rank)=>{
   const description=result.snippet??'';
   if(foreignSearchLocation(description,input.country??'GB'))return;
   try{new URL(result.url);}catch{return;}
   const pool=[{result,profile:false}];
   if(receipt.source==='PLACES'){
    const where=String(result.snippet??'').toUpperCase().replace(/\s+/g,'');
    // A place listing is only this venue's when it is at the held postcode (or, with no postcode held, in the held town).
    if(postcode?!where.includes(postcode):!(town&&where.toLowerCase().includes(town.replace(/\s+/g,''))))return;
    pool[0]!.profile=true;
   }else if(/^Google business profile/i.test(result.snippet??''))pool[0]!.profile=true;
   else for(const r of domainsInDirectoryResult(result,name)){if(!receipts.some(x=>x.results.some(y=>y.url===r.url)))derived.set(r.url,r);pool.push({result:r,profile:false});}
   for(const item of pool){
    let c;try{c=candidateFrom(item.result,rank,name);}catch{continue;}
    if(item.profile&&c.state==='NOT_EVALUATED'&&c.reasons.includes('TITLE_NAME_ALIGNMENT'))c.reasons.push('BUSINESS_PROFILE_WEBSITE');
    if(c.state!=='NOT_EVALUATED')continue;
    const url=new URL(c.url),title=item.result.title??'',snippet=item.result.snippet??'';
    const named=headingNamesVenue(title,name);
    const exact=!!postcode&&ukPostcode(snippet)?.replace(/\s+/g,'')===postcode;
    const local=!!town&&!slug(name).includes(slug(town))&&slug(title+' '+snippet).includes(slug(town));
    const authority=named&&/\.(?:gov|ac|sch)\.(?:uk|za)$/i.test(url.hostname);
    const property=named&&c.reasons.includes('PROPERTY_PATH_ALIGNMENT')&&
      !/\/(?:directory|listings?|reviews?|blog|news|visit|guide|gallery)\//i.test(url.pathname);
    if(authority)c.reasons.push('INSTITUTION_NAME_ALIGNMENT');
    if(exact)c.reasons.push('POSTCODE_ALIGNMENT');
    if(local)c.reasons.push('LOCALITY_ALIGNMENT');
    scored.push({...c,profile:item.profile,order:order++,exact,local,authority,property,observedAt:receipt.observedAt});
   }
  });
 }
 const apex=(u:string)=>{const x=new URL(u),host=x.hostname.toLowerCase();return x.pathname.replace(/\/+$/,'')===''&&(host===registrableDomain(host)||host==='www.'+registrableDomain(host));};
 const aligned=(c:Scored)=>c.reasons.includes('DOMAIN_NAME_ALIGNMENT')||c.reasons.includes('DOMAIN_ACRONYM_ALIGNMENT');
 const eligible=scored.filter(c=>c.state==='NOT_EVALUATED'&&!/^\/wiki\//i.test(new URL(c.url).pathname)&&(!c.reasons.includes('EVENT_DETAIL_PATH_DEPRIORITISED')||aligned(c))
  &&(c.authority||c.property||aligned(c)||c.reasons.includes('BUSINESS_PROFILE_WEBSITE')||c.reasons.includes('TITLE_NAME_ALIGNMENT')&&apex(c.url)));
 const tier=(c:Scored)=>{
  const title=c.reasons.includes('TITLE_NAME_ALIGNMENT');
  if(c.exact&&title&&(c.profile||c.authority||c.property||apex(c.url)))return 0;
  if(c.authority||c.local&&apex(c.url)&&c.reasons.includes('DOMAIN_ACRONYM_ALIGNMENT'))return 1;
  if(c.profile&&title||c.property&&c.local)return 2;
  if(aligned(c)&&(c.local||title))return 3;
  if(c.property||title&&c.local)return 4;
  return aligned(c)?5:6;
 };
 const sorted=eligible.sort((a,b)=>tier(a)-tier(b)||a.order-b.order);
 const seen=new Set<string>(),out:LadderCandidate[]=[];
 for(const c of sorted){
  const seed=landingPage(c.url,input.name,c.authority||c.profile||c.property),key=new URL(seed).origin;
  if(seen.has(key)||failedSeed(seed,input))continue;
  seen.add(key);
  out.push({websiteSeed:seed,sourceUrl:c.url,websiteAuthority:'UNVERIFIED_SEARCH_RESULT',identityEstablished:false,canonicalImportAllowed:false,searchRank:c.rank,observedAt:c.observedAt,rankingReasons:c.reasons.filter(r=>r!=='EVENT_DETAIL_PATH_DEPRIORITISED'||!aligned(c))});
  if(out.length>=5)break;
 }
 return {candidates:out,derivedResults:[...derived.values()].filter(r=>out.some(c=>c.sourceUrl===r.url))};
}
