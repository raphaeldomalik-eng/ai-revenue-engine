import {handleDirectoryExecute} from '../../../../../src/nexus/source-discovery/directory-execute-handler.ts';
export const runtime='nodejs';
// An adaptive venue crawl may take up to 120 s after its base pages; keep the function alive past the platform default.
export const maxDuration=300;
// Vercel injects no rendering adapter: JavaScript-only pages stay recorded as unrendered by the crawler.
// The private SA render service (scripts/directory-render-server.ts) calls the same handler with a Playwright adapter.
export async function POST(request:Request){
 return handleDirectoryExecute(request,process.env);
}
