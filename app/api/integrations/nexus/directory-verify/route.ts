import {handleDirectoryVerify} from '../../../../../src/nexus/source-discovery/directory-verify-handler.ts';
export const runtime='nodejs';
// Vercel injects no rendering adapter: JavaScript-only pages stay recorded as unrendered by the crawler.
// The private SA render service (scripts/directory-render-server.ts) calls the same handler with a Playwright adapter.
export async function POST(request:Request){
 return handleDirectoryVerify(request,process.env);
}
