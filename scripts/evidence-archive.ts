/**
 * SA raw-evidence archive operations (Prestige-Nexus#137 MI-18). Prints JSON counts only: never page bodies.
 *   verify <root>                        re-hash every object, check every URL record resolves; exit 1 on any failure
 *   prune <root> <days>                  drop URL records archived before the cut-off, then unreferenced objects
 *   list <root>                          URL-record counts by acquisition mode (STATIC / RENDERED), bytes and age range
 *   replay <root> <url> [maxAgeHours]    offline recovery proof: crawl <url> from the archive alone. robots.txt is
 *                                        answered locally and every page request is refused and counted, so
 *                                        pageRequests must be 0 for the job to be recoverable without re-acquisition.
 *                                        Exit 1 if any page request was needed or no document was served.
 *                                        <url> may be "latest": the newest archived HTML page (exit 0 if the archive is empty).
 * Run: node --experimental-strip-types scripts/evidence-archive.ts <command> ...
 */
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {crawlVerifiedSource,type CrawlBudget} from '../src/nexus/source-discovery/crawler.ts';
import {FileEvidenceArchive,pruneEvidenceArchive,verifyEvidenceArchive} from '../src/nexus/source-discovery/evidence-archive.ts';
import {OriginPoliteness} from '../src/nexus/source-discovery/politeness.ts';

const USAGE=['verify <root>','prune <root> <days>','list <root>','replay <root> <url> [maxAgeHours]'];
const [command,root,arg3,arg4]=process.argv.slice(2);
if(!root){console.error(JSON.stringify({event:'usage',commands:USAGE}));process.exit(64);}

function list(dir:string){
 const urls=join(dir,'urls');
 const byRetrieval:Record<string,number>={};
 let records=0,bytes=0,oldest:string|null=null,newest:string|null=null;
 for(const shard of readdirSync(urls))for(const name of readdirSync(join(urls,shard))){
  if(!name.endsWith('.json'))continue;
  try{
   const r=JSON.parse(readFileSync(join(urls,shard,name),'utf8')) as {archivedAt:string;bytes:number;retrieval?:string};
   records+=1;bytes+=r.bytes??0;
   const mode=r.retrieval??'STATIC';byRetrieval[mode]=(byRetrieval[mode]??0)+1;
   if(!oldest||r.archivedAt<oldest)oldest=r.archivedAt;
   if(!newest||r.archivedAt>newest)newest=r.archivedAt;
  }catch{byRetrieval.UNREADABLE=(byRetrieval.UNREADABLE??0)+1;}
 }
 return {records,byRetrieval,sourceBytes:bytes,oldestArchivedAt:oldest,newestArchivedAt:newest};
}

/** URL of the most recently archived HTML record, for a drill that does not know which page to replay. */
function newestHtmlUrl(dir:string):string|null{
 const urls=join(dir,'urls');
 let best:{url:string;archivedAt:string}|null=null;
 for(const shard of readdirSync(urls))for(const name of readdirSync(join(urls,shard))){
  if(!name.endsWith('.json'))continue;
  try{
   const r=JSON.parse(readFileSync(join(urls,shard,name),'utf8')) as {url:string;archivedAt:string;kind:string|null};
   if(r.kind==='HTML'&&(!best||r.archivedAt>best.archivedAt))best={url:r.url,archivedAt:r.archivedAt};
  }catch{/* unreadable records are verify's concern */}
 }
 return best?.url??null;
}

async function replay(dir:string,requested:string,maxAgeHours:number){
 const url=requested==='latest'?newestHtmlUrl(dir):requested;
 if(!url){console.log(JSON.stringify({event:'evidence_archive_replay',skipped:'ARCHIVE_EMPTY'}));return true;}
 const archive=new FileEvidenceArchive({root:dir,quotaBytes:Number.MAX_SAFE_INTEGER,retentionDays:365});
 let pageRequests=0;
 const fetchImpl=async(input:RequestInfo|URL)=>{
  const target=String(input);
  if(target.endsWith('/robots.txt'))return new Response('User-agent: *\nAllow: /',{headers:{'content-type':'text/plain'}});
  pageRequests+=1;
  throw new Error('NETWORK_FORBIDDEN_IN_REPLAY');
 };
 const budget:CrawlBudget={maxPages:1,maxRequests:4,maxBytesPerResponse:5_000_000,maxRedirects:0,maxRetries:0,timeoutMs:2_000,minRequestDelayMs:0};
 let output:Awaited<ReturnType<typeof crawlVerifiedSource>>|null=null;
 let error:string|null=null;
 try{
  output=await crawlVerifiedSource({
   verifiedUrl:url,requestedExtractors:['IDENTITY'],budget,subjectType:'CREATIVE_ENTITY',fetchImpl,
   resolveHost:async()=>[{address:'93.184.216.34',family:4}],
   politeness:new OriginPoliteness({sleep:async()=>undefined}),sleep:async()=>undefined,now:()=>new Date(),
   documentCache:archive,freshnessMaxAgeHours:maxAgeHours,
  });
 }catch(e){error=e instanceof Error?e.message.slice(0,160):'unknown';}
 const docs=output?.documents??[];
 const result={event:'evidence_archive_replay',pageRequests,documents:docs.length,
  retrievals:docs.map(d=>d.retrieval??null),archivedRetrievals:docs.map(d=>d.archivedRetrieval??'STATIC'),
  sourceHashPrefixes:docs.map(d=>d.sourceHash.slice(0,12)),archive:archive.stats(),error};
 console.log(JSON.stringify(result));
 return pageRequests===0&&docs.length>0&&!error;
}

if(command==='verify'){
 const result=verifyEvidenceArchive(root);
 console.log(JSON.stringify({event:'evidence_archive_verify',objects:result.objects,verified:result.verified,failed:result.failed.length,failedDigests:result.failed.slice(0,20),urlRecords:result.urlRecords,danglingUrlRecords:result.danglingUrlRecords}));
 process.exit(result.failed.length||result.danglingUrlRecords?1:0);
}else if(command==='prune'){
 console.log(JSON.stringify({event:'evidence_archive_prune',...pruneEvidenceArchive(root,Number(arg3))}));
}else if(command==='list'){
 console.log(JSON.stringify({event:'evidence_archive_list',...list(root)}));
}else if(command==='replay'&&arg3){
 const hours=arg4===undefined?12:Number(arg4);
 if(!Number.isFinite(hours)||hours<=0){console.error(JSON.stringify({event:'usage',commands:USAGE}));process.exit(64);}
 process.exit(await replay(root,arg3,hours)?0:1);
}else{
 console.error(JSON.stringify({event:'usage',commands:USAGE}));process.exit(64);
}
