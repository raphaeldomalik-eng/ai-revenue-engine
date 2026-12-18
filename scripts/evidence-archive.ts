/**
 * SA raw-evidence archive operations (Prestige-Nexus#137 MI-18). Prints JSON counts only: never page bodies.
 *   verify <root>              re-hash every object, check every URL record resolves; exit 1 on any failure
 *   prune <root> <days>        drop URL records archived before the cut-off, then unreferenced objects
 * Run: node --experimental-strip-types scripts/evidence-archive.ts <command> ...
 */
import {pruneEvidenceArchive,verifyEvidenceArchive} from '../src/nexus/source-discovery/evidence-archive.ts';

const [command,root,days]=process.argv.slice(2);
if(!root){console.error(JSON.stringify({event:'usage',commands:['verify <root>','prune <root> <days>']}));process.exit(64);}
if(command==='verify'){
 const result=verifyEvidenceArchive(root);
 console.log(JSON.stringify({event:'evidence_archive_verify',objects:result.objects,verified:result.verified,failed:result.failed.length,failedDigests:result.failed.slice(0,20),urlRecords:result.urlRecords,danglingUrlRecords:result.danglingUrlRecords}));
 process.exit(result.failed.length||result.danglingUrlRecords?1:0);
}else if(command==='prune'){
 console.log(JSON.stringify({event:'evidence_archive_prune',...pruneEvidenceArchive(root,Number(days))}));
}else{
 console.error(JSON.stringify({event:'usage',commands:['verify <root>','prune <root> <days>']}));process.exit(64);
}
