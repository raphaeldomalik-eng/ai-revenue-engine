import { createServerSupabaseClient } from "../../../../../src/lib/supabase-server";

const reject = (status:number) => new Response(null,{status});
async function operator() {
  const client = await createServerSupabaseClient();
  const { data:{user}, error } = await client.auth.getUser();
  if (error || !user) return null;
  const member = await client.from("revenue_members").select("member_role")
    .eq("user_id",user.id).eq("active",true).maybeSingle();
  return !member.error && ["operator","admin"].includes(member.data?.member_role) ? client : null;
}

export async function GET(request:Request) {
  if (process.env.AIRE_RESPONSE_REVIEW_ENABLED !== "true") return reject(404);
  const client = await operator();
  if (!client) return reject(403);
  const q = new URL(request.url).searchParams;
  const offset = Number(q.get("offset"));
  if (!Number.isSafeInteger(offset) || offset<0 || offset>2147483647) return reject(400);
  const {data,error} = await client.rpc("outreach_response_work",{
    p_mine:q.get("mine")==="true",p_completed:q.get("done")==="true",p_offset:offset,p_limit:5
  });
  if (error || !Array.isArray(data)) return reject(503);
  return Response.json(data,{headers:{"Cache-Control":"private, no-store"}});
}

export async function POST(request:Request) {
  if (process.env.AIRE_RESPONSE_REVIEW_ENABLED !== "true") return reject(404);
  if (request.headers.get("origin")!==new URL(request.url).origin ||
    request.headers.get("content-type")!=="application/json") return reject(403);
  const client = await operator();
  if (!client) return reject(403);
  const input = await request.json().catch(()=>null);
  if (!input || typeof input.id!=="string") return reject(400);
  const p_id = input.id;
  const result = input.action==="assign"
    ? await client.rpc("assign_outreach_response",{p_id,p_owner:input.owner,p_due:input.due})
    : input.action==="accept" ? await client.rpc("accept_outreach_response",{p_id})
    : input.action==="review" ? await client.rpc("review_outreach_response",{
        p_id,p_decision:input.decision,p_feedback:input.feedback,p_opportunity:input.opportunity||null
      }) : null;
  if (!result) return reject(400);
  return reject(result.error ? 409 : 204);
}
