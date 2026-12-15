import { NextResponse } from "next/server";
import { validateHumanEditedComposerText } from "../../../../../src/ai-sales-team/outreach-composer-persistence";
import { productionActivation } from "../../../../../src/lib/server-production-activation";
import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "../../../../../src/lib/supabase-server";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const reply = (value: object, status = 200) => NextResponse.json(value, {
  status, headers: { "Cache-Control": "private, no-store" },
});

async function context(request: Request) {
  if (!productionActivation().outreachComposerPersistence) return reply({ message: "Composer draft persistence is disabled." }, 503);
  const client = await createServerSupabaseClient();
  const { data: { user } } = await client.auth.getUser();
  if (!user) return reply({ message: "Sign in is required." }, 401);
  const { data: member, error } = await client.from("revenue_members").select("active,member_role").eq("user_id", user.id).maybeSingle();
  if (error || !member?.active) return reply({ message: "Active workspace membership is required." }, 403);
  const leadId = new URL(request.url).searchParams.get("leadId");
  if (!leadId || !uuid.test(leadId)) return reply({ message: "An incoming lead is required." }, 400);
  return { client, leadId, userId: user.id, operator: ["operator", "admin"].includes(member.member_role) };
}

export async function GET(request: Request) {
  const access = await context(request);
  if (access instanceof Response) return access;
  const { client, leadId } = access;
  const { data: lead, error: leadError } = await client.from("incoming_leads").select("id,owner_id").eq("id", leadId).maybeSingle();
  if (leadError || !lead) return reply({ message: "Incoming lead unavailable." }, 404);
  const { data: draft, error } = await client.from("ai_outreach_drafts")
    .select("id,evidence_snapshot,ai_outreach_draft_versions(id,revision_number,subject,body_plain_text,ai_outreach_draft_reviews(action,note,created_at))")
    .eq("incoming_lead_id", leadId)
    .order("revision_number", { referencedTable: "ai_outreach_draft_versions", ascending: false }).maybeSingle();
  if (error) return reply({ message: "Manual Composer storage is unavailable." }, 503);
  return reply({ draft, canWrite: access.operator && lead.owner_id === access.userId });
}

export async function POST(request: Request) {
  const access = await context(request);
  if (access instanceof Response) return access;
  if (!access.operator) return reply({ message: "Active operator access is required." }, 403);
  const input = await request.json().catch(() => null);
  if (!input || typeof input.action !== "string") return reply({ message: "Invalid draft action." }, 400);
  let data;
  const versionId = typeof input.versionId === "string" && uuid.test(input.versionId) ? input.versionId : undefined;
  if ((input.action === "create" || (input.action === "edit" && versionId)) &&
    typeof input.subject === "string" && typeof input.body === "string" && input.body.length <= 4000) {
    try {
      const { subject, bodyPlainText } = validateHumanEditedComposerText(input.subject, input.body, "EMAIL_1");
      data = { subject, body: bodyPlainText, versionId };
    } catch (e) {
      return reply({ message: e instanceof Error ? e.message : "Draft text is invalid." }, 400);
    }
  } else if (["RATE", "REJECT"].includes(input.action) && typeof input.versionId === "string" &&
    uuid.test(input.versionId) && typeof input.note === "string" && input.note.trim().length > 0 && input.note.length <= 1000) {
    data = { versionId: input.versionId, note: input.note };
  } else {
    return reply({ message: "Invalid draft or feedback." }, 400);
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !key) return reply({ message: "Manual Composer storage is unavailable." }, 503);

  // Only this server-side call can reach the write function, after checking the flag and signed session.
  const writer = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const result = await writer.rpc("save_manual_inbound_composer", {
    p_actor: access.userId, p_lead_id: access.leadId, p_action: input.action, p_data: data,
  });
  if (result.error) {
    if (["MANUAL_DRAFT_ALREADY_EXISTS", "MANUAL_DRAFT_VERSION_CHANGED"].includes(result.error.message)) {
      return reply({ message: "The draft has changed. Reload it before editing or reviewing." }, 409);
    }
    const denied = result.error.message.startsWith("MANUAL_DRAFT_");
    return reply({ message: denied ? "This action requires an eligible case, an accepted work plan and retained inbound evidence." : "Manual Composer storage is unavailable." }, denied ? 409 : 503);
  }
  return reply(result.data);
}
