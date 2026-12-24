import {handleDirectoryOutcome} from '../../../../../src/nexus/source-discovery/directory-outcome.ts';
export const runtime='nodejs';
// Read-only: the stored result and receipt states of one earlier verify or enrich request.
export async function POST(request:Request){
 return handleDirectoryOutcome(request,process.env);
}
