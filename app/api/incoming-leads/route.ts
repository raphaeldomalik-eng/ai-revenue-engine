import { workforce } from "../../../src/incoming-leads/workforce";
import { qualificationEvidence } from "../../../src/incoming-leads/qualification";
import { directReview, reviewedReferrals } from "../../../src/incoming-leads/commercial-review";
import { NextResponse } from "next/server";
import { createServerSupabaseClient } from "../../../src/lib/supabase-server";
import { ATTENTION_SEGMENTS, buildAttentionBoard, type AttentionLead, type AttentionSegment } from "../../../src/incoming-leads/attention";

const TODAY_LEAD_LIMIT = 2000;

const VIEWS = new Set(["needs-review", "active-leads", "high-intent", "follow-up-due", "incomplete-data", "incomplete-work", "existing-customers", "excluded", "all"]);
const SOURCE_CATEGORIES = new Set(["ALL", "DEMO_REQUEST", "TALK_TO_SALES", "TRIAL_STARTED", "PRODUCT_ENQUIRY", "RESOURCE_DOWNLOAD", "TEMPLATE_DOWNLOAD", "NEWSLETTER_SIGNUP", "INTERNAL_TEST"]);
const CLASSIFICATIONS = new Set(["ALL", "NEEDS_REVIEW", "GENUINE_PROSPECT", "EXISTING_CUSTOMER", "PARTNER", "SUPPLIER", "COMPETITOR", "TICKETING_PROVIDER", "INTERNAL", "TEST_SYNTHETIC", "OTHER_NON_LEAD"]);
const INTENTS = new Set(["ALL", "VERY_HIGH", "HIGH", "MEDIUM", "LOW", "NURTURE", "EXCLUDED"]);
const STAGES = new Set(["ALL", "NEW", "REVIEWING", "QUALIFIED", "CONTACTED", "DEMO_SCHEDULED", "TRIAL_ACTIVE", "PROPOSAL", "NURTURE", "CONVERTED", "DISQUALIFIED", "LOST"]);
const FOLLOW_UP_STATES = new Set(["ALL", "DUE", "SCHEDULED", "NONE"]);
const DATA_QUALITY_STATES = new Set(["ALL", "INCOMPLETE", "COMPLETE"]);
const ENRICHMENT_STATES = new Set(["ALL", "NOT_ELIGIBLE", "BLOCKED_UNTIL_IDENTITY_RESOLVED", "EVIDENCE_AVAILABLE", "NOT_ENRICHED"]);

async function readAccess(client: Awaited<ReturnType<typeof createServerSupabaseClient>>) {
  const { data: auth } = await client.auth.getUser();
  if (!auth.user) return { error: NextResponse.json({ message: "Sign in is required." }, { status: 401 }) };
  const { data: member, error } = await client.from("revenue_members").select("member_role, active").eq("user_id", auth.user.id).maybeSingle();
  if (error || !member?.active) return { error: NextResponse.json({ message: "Active membership is required." }, { status: 403 }) };
  return { access: String(member.member_role).toUpperCase() as "VIEWER" | "OPERATOR" | "ADMIN", memberRole: String(member.member_role).toLowerCase(), userId: auth.user.id };
}

// Team display names come from the existing Supabase Auth identity through
// revenue_member_directory() (active members only). Until that migration is applied the plain
// membership list is used and owners show as "Teammate xxxxxxxx".
async function readMembers(client: Awaited<ReturnType<typeof createServerSupabaseClient>>) {
  const directory = await client.rpc("revenue_member_directory");
  if (!directory.error) return { data: (directory.data ?? []) as Array<{ user_id: string; member_role: string; active: boolean; display_name: string | null }>, error: null };
  return client.from("revenue_members").select("user_id,member_role,active").eq("active", true);
}

function oneOf(value: string | null, choices: Set<string>, fallback: string) {
  return choices.has(value ?? fallback) ? value ?? fallback : null;
}

function dateValue(value: string | null, end = false) {
  if (!value) return null;
  const parsed = new Date(`${value}${end ? "T23:59:59.999Z" : "T00:00:00.000Z"}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export async function GET(request: Request) {
  if (process.env.AIRE_LEAD_PREVIEW === '1') return (await import('../../../scripts/lead-preview/server')).previewApi(request);
  const client = await createServerSupabaseClient();
  const access = await readAccess(client);
  if (access.error) return access.error;
  const url = new URL(request.url);
  if (url.searchParams.get("view") === "meta") return NextResponse.json({ access: access.access });
  if(url.searchParams.get("view")==="workforce"){
    const headers={"Cache-Control":"private, no-store"};
    const [leads,history,directory]=await Promise.all([
      client.from("incoming_leads").select("id,organisation_name,display_name,owner_id,stage,lead_classification,account_id,identity_review_state,highest_intent_source_category,latest_source_category,next_action,follow_up_at,hold_reason,hold_review_at,hold_review_condition,product_opportunity_id,created_at",{count:"exact"}).eq("is_test",false).limit(1000),
      client.from("incoming_lead_changes").select("id,incoming_lead_id,actor_id,action,previous_values,new_values,created_at",{count:"exact"}).order("created_at").order("id").limit(1000),
      readMembers(client)
    ]);
    if(leads.error||history.error||directory.error||!leads.data||!history.data||leads.count!==leads.data.length||history.count!==history.data.length)
      return NextResponse.json({message:"Complete responsibilities unavailable."},{status:503,headers});
    const report=workforce(leads.data,history.data);
    const ids=[...new Set<string>(report.cases.flatMap(c=>c.opportunityId?[c.opportunityId]:[]))];
    const forecasts=[];
    for(let offset=0;offset<ids.length;offset+=40){
      const result=await client.from("product_opportunities").select("id,estimated_value,currency,stage").in("id",ids.slice(offset,offset+40));
      if(!result.error&&result.data) forecasts.push(...result.data);
    }
    return NextResponse.json({...report,forecasts,userId:access.userId,members:directory.data??[]},{headers});
  }
  if (url.searchParams.get("view")==="direct-progress") {
    const result=await client.from("incoming_leads")
      .select("id,display_name,organisation_name,owner_id,stage,lead_classification,current_intent,next_action,follow_up_at,hold_reason,product_opportunity_id,conversion_reference,highest_intent_source_category,latest_source_category,identity_review_state,communication_policy",{count:"exact"})
      .eq("is_test",false).in("highest_intent_source_category",["DEMO_REQUEST","TALK_TO_SALES"]).limit(1000);
    if (result.error || !result.data || result.count!==result.data.length)
      return NextResponse.json({message:"Complete direct enquiry totals unavailable."},{status:503});
    const ids=directReview(result.data,null).decisions.map(d=>d.leadId);
    const sources=ids.length?await client.from("incoming_submissions")
      .select("incoming_lead_id,source_category,occurred_at,product_code,processing_state,environment,is_test",{count:"exact"})
      .in("incoming_lead_id",ids).eq("is_test",false).eq("environment","PRODUCTION")
      .in("source_category",["TALK_TO_SALES","DEMO_REQUEST"]).limit(1000):{error:null,data:[],count:0};
    const evidence=sources.error||!sources.data||sources.data.length!==sources.count?null:sources.data;
    return NextResponse.json(directReview(result.data,evidence),{headers:{"Cache-Control":"private, no-store"}});
  }
  const leadId = url.searchParams.get("leadId");
  if (leadId) {
    const [{ data: lead, error: leadError }, { data: changes, error: changesError }, { data: notes, error: notesError }, { data: submissions, error: submissionsError }, { data: activities, error: activitiesError }, { data: members, error: membersError }] = await Promise.all([
      client.from("incoming_leads").select("*").eq("id", leadId).maybeSingle(),
      client.from("incoming_lead_changes").select("*").eq("incoming_lead_id", leadId).order("created_at", { ascending: false }),
      client.from("incoming_lead_notes").select("*").eq("incoming_lead_id", leadId).order("created_at", { ascending: false }),
      client.from("incoming_submissions").select("*").eq("incoming_lead_id", leadId).order("occurred_at", { ascending: false }),
      client.from("activities").select("*").eq("incoming_lead_id", leadId).order("occurred_at", { ascending: false }),
      readMembers(client),
    ]);
    if (leadError || changesError || notesError || submissionsError || activitiesError || membersError) return NextResponse.json({ message: "Incoming Leads data is unavailable until the V1 migration is applied." }, { status: 503 });
    if (!lead) return NextResponse.json({ message: "Incoming lead not found." }, { status: 404 });
    const [account, contact, opportunity, evidence] = await Promise.all([
      lead.account_id ? client.from("accounts").select("id,name,website,organisation_type").eq("id", lead.account_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
      lead.contact_id ? client.from("contacts").select("id,full_name,email,phone,role_title,verification_status").eq("id", lead.contact_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
      lead.product_opportunity_id ? client.from("product_opportunities").select("id,stage,conversion_route,next_action,metadata,estimated_value,currency,created_at").eq("id", lead.product_opportunity_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
      lead.account_id ? client.from("research_evidence").select("id,evidence_type,claim,source_url,source_title,observed_at,confidence,created_at").eq("account_id", lead.account_id).order("created_at", { ascending: false }).limit(25) : Promise.resolve({ data: [], error: null }),
    ]);
    if (account.error || contact.error || opportunity.error || evidence.error) return NextResponse.json({ message: "Incoming lead enrichment evidence is unavailable." }, { status: 503 });
    // Only explicitly reviewed same-opportunity referrals. Never join on organisation alone.
    let responses=null;
    let responseState="disabled";
    if(process.env.AIRE_RESPONSE_REVIEW_ENABLED==="true" && ["ADMIN","OPERATOR"].includes(access.access)
      && lead.account_id && opportunity.data?.id && opportunity.data.id===lead.product_opportunity_id) {
      try {
        const linked=await client.from("activities").select("activity_type,summary,account_id,opportunity_id,occurred_at,metadata")
          .eq("account_id",lead.account_id).eq("opportunity_id",opportunity.data.id).eq("summary","REFERRED")
          .order("occurred_at",{ascending:false}).limit(100);
        if(linked.error || !Array.isArray(linked.data)) responseState="unavailable";
        else {responseState="checked";responses=reviewedReferrals(linked.data,lead.account_id,opportunity.data.id);}
      } catch {responseState="unavailable";}
    }
    const candidates = lead.account_id ? await client.from('product_opportunities').select('id,stage').eq('account_id',lead.account_id).eq('product_id',lead.product_id).not('stage','in','(converted,disqualified,lost)') : {data:[],error:null};
    if (candidates.error) return NextResponse.json({message:'Opportunity candidates are unavailable.'},{status:503});
    return NextResponse.json({ access: access.access, userId: access.userId, lead, responses, responseState, changes: changes ?? [], notes: notes ?? [], submissions: submissions ?? [], activities: activities ?? [], members: members ?? [], account: account.data, contact: contact.data, opportunity: opportunity.data, opportunityCandidates:candidates.data??[], evidence: evidence.data ?? [] });
  }

  if (url.searchParams.get("view") === "today") {
    const segment = url.searchParams.get("segment");
    if (segment && !(ATTENTION_SEGMENTS as readonly string[]).includes(segment)) return NextResponse.json({ message: "Attention segment is invalid." }, { status: 400 });
    // select("*") keeps the board readable before optional hold columns exist; RLS still governs every row.
    const [open, membersResult] = await Promise.all([
      client.from("incoming_leads").select("*").eq("is_test", false).not("stage", "in", "(CONVERTED,DISQUALIFIED,LOST)").order("last_activity_at", { ascending: false }).limit(TODAY_LEAD_LIMIT),
      readMembers(client),
    ]);
    if (open.error || membersResult.error) return NextResponse.json({ message: "Today's sales priorities are unavailable." }, { status: 503 });
    const board = buildAttentionBoard((open.data ?? []) as AttentionLead[], { ownerId: url.searchParams.get("mine") === "1" ? access.userId : null, segment: segment as AttentionSegment | null });
    return NextResponse.json({ access: access.access, userId: access.userId, members: membersResult.data ?? [], board, truncated: (open.data?.length ?? 0) >= TODAY_LEAD_LIMIT });
  }

  const view = oneOf(url.searchParams.get("view"), VIEWS, "needs-review");
  const source = oneOf(url.searchParams.get("source"), SOURCE_CATEGORIES, "ALL");
  const classification = oneOf(url.searchParams.get("classification"), CLASSIFICATIONS, "ALL");
  const intent = oneOf(url.searchParams.get("intent"), INTENTS, "ALL");
  const stage = oneOf(url.searchParams.get("stage"), STAGES, "ALL");
  const followUpState = oneOf(url.searchParams.get("followUpState"), FOLLOW_UP_STATES, "ALL");
  const dataQualityState = oneOf(url.searchParams.get("dataQualityState"), DATA_QUALITY_STATES, "ALL");
  const enrichmentState = oneOf(url.searchParams.get("enrichmentState"), ENRICHMENT_STATES, "ALL");
  const search = (url.searchParams.get("search") ?? "").trim();
  const owner = url.searchParams.get("owner") ?? "ALL";
  const page = Math.max(1, Math.min(Number(url.searchParams.get("page") ?? 1) || 1, 100000));
  const pageSize = [25, 50, 100].includes(Number(url.searchParams.get("pageSize"))) ? Number(url.searchParams.get("pageSize")) : 25;
  if (!view || !source || !classification || !intent || !stage || !followUpState || !dataQualityState || !enrichmentState || search.length > 200) return NextResponse.json({ message: "One or more incoming lead filters are invalid." }, { status: 400 });

  const membersResult = await readMembers(client);
  if (membersResult.error) return NextResponse.json({ message: "Incoming Lead members are unavailable." }, { status: 503 });
  const members = membersResult.data ?? [];
  const ownerId = owner === "ALL" || owner === "UNASSIGNED" ? null : members.some((member) => member.user_id === owner) ? owner : null;
  if (!ownerId && owner !== "ALL" && owner !== "UNASSIGNED") return NextResponse.json({ message: "Incoming Lead owner filter is invalid." }, { status: 400 });
  const [queue, metrics, sourceActivities] = await Promise.all([
    client.rpc("list_incoming_lead_queue", {
      p_view: view, p_search: search || null, p_source: source, p_classification: classification, p_intent: intent,
      p_owner_id: ownerId, p_owner_unassigned: owner === "UNASSIGNED", p_stage: stage,
      p_date_from: dateValue(url.searchParams.get("dateFrom")), p_date_to: dateValue(url.searchParams.get("dateTo"), true),
      p_follow_up_state: followUpState, p_data_quality_state: dataQualityState, p_enrichment_state: enrichmentState,
      p_limit: pageSize, p_offset: (page - 1) * pageSize,
    }),
    client.rpc("incoming_lead_operational_metrics"),
    client.from("incoming_submissions").select("id", { count: "exact", head: true }),
  ]);
  if (queue.error || metrics.error || sourceActivities.error) return NextResponse.json({ message: "Incoming Leads data is unavailable until the operator workspace migration is applied." }, { status: 503 });
  const leads = queue.data ?? [];
  if (leads.length) {
    const holds=await client.from('incoming_leads').select('id,hold_reason,hold_review_condition,hold_review_at').in('id',leads.map((lead:any)=>lead.id));
    if(holds.error) return NextResponse.json({message:'Lead workflow migration is required.'},{status:503});
    for(const lead of leads) Object.assign(lead,holds.data?.find((row:any)=>row.id===lead.id));
  }
  for (const lead of leads as Array<Record<string, unknown>>) {
    const owner = members.find((member) => member.user_id === lead.owner_id) as { display_name?: string | null } | undefined;
    if (owner?.display_name && !lead.owner_display_name) lead.owner_display_name = owner.display_name;
  }
  const totals=await client.from('incoming_leads').select('id',{count:'exact',head:true});
  if(totals.error) return NextResponse.json({message:'Lead totals are unavailable.'},{status:503});
  return NextResponse.json({ access: access.access, view, leads, totalCount: Number(leads[0]?.total_count ?? 0), metrics: { ...(metrics.data ?? {}), sourceActivities: sourceActivities.count ?? 0,totalLeads:totals.count??0 }, members, page, pageSize });
}

export async function POST(request: Request) {
  if (process.env.AIRE_LEAD_PREVIEW === '1') return (await import('../../../scripts/lead-preview/server')).previewApi(request);
  const client = await createServerSupabaseClient();
  const access = await readAccess(client);
  if (access.error) return access.error;
  if (access.memberRole !== "operator" && access.memberRole !== "admin") return NextResponse.json({ message: "Active operator access is required." }, { status: 403 });
  let body: { action?: string; leadId?: string; leadIds?: string[]; bulkAction?: string; value?: Record<string, unknown>; payload?: Record<string, unknown> };
  try { body = await request.json(); } catch { return NextResponse.json({ message: "A valid JSON request is required." }, { status: 400 }); }
  try {
    if (body.action === "INGEST") {
      if (!body.payload || JSON.stringify(body.payload).length > 100000) throw new Error("INCOMING_SUBMISSION_PAYLOAD_TOO_LARGE");
      const { data, error } = await client.rpc("ingest_incoming_submission", { p_payload: body.payload });
      if (error) throw new Error(error.message);
      return NextResponse.json({ result: data });
    }
    if (body.action === "BULK") {
      if (!Array.isArray(body.leadIds) || !body.bulkAction) throw new Error("INCOMING_LEAD_BULK_SELECTION_INVALID");
      const { data, error } = await client.rpc("bulk_update_incoming_leads", { p_lead_ids: body.leadIds, p_action: body.bulkAction, p_value: body.value ?? {} });
      if (error) throw new Error(error.message);
      return NextResponse.json({ count: data, message: `${data} incoming lead${data === 1 ? "" : "s"} updated.` });
    }
    if (!body.leadId || !body.action) throw new Error("INCOMING_LEAD_INPUT_INVALID");
    const linked=body.action==="PROGRESS_OPPORTUNITY" && body.value?.stage==="qualified";
    if(body.action==="QUALIFY" || linked){
      const input=body.value??{};
      if(typeof input.source!=="string") return NextResponse.json({message:"Select the original enquiry."},{status:400});
      const [record,history,source]=await Promise.all([
        client.from("incoming_leads").select("*").eq("id",body.leadId).maybeSingle(),
        client.from("incoming_lead_changes").select("*").eq("incoming_lead_id",body.leadId).order("created_at",{ascending:false}),
        client.from("incoming_submissions").select("id,incoming_lead_id,is_test").eq("id",input.source).eq("incoming_lead_id",body.leadId).maybeSingle()
      ]);
      if(record.error || history.error || source.error || !record.data || !history.data)
        return NextResponse.json({message:"Cannot verify the saved plan or source."},{status:503});
      const evidence=qualificationEvidence(record.data,history.data,access.userId,input,source.data,linked);
      if(!evidence) return NextResponse.json({message:"Refresh and check the responsible owner, accepted plan and original enquiry."},{status:409});
      body.value=evidence;
    }
    const { data, error } = await client.rpc("update_incoming_lead", { p_lead_id: body.leadId, p_action: body.action, p_value: body.value ?? {} });
    if (error) throw new Error(error.message);
    return NextResponse.json({ lead: data, message: "Incoming lead updated." });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Incoming lead action failed.";
    const known = message.match(/INCOMING_[A-Z_]+/)?.[0];
    if(known?.startsWith("INCOMING_LEAD_QUALIFICATION_")) return NextResponse.json({message:"The record or responsibility has changed. Refresh and confirm the current plan before qualifying."},{status:409});
    if(known==="INCOMING_LEAD_COMMERCIAL_VERSION_INVALID")return NextResponse.json({message:"Refresh the case and verify the current owner, classification and dated plan."},{status:409});
    const isInput = known?.includes("NOT_FOUND") || known?.includes("REQUIRED") || known?.includes("INVALID") || known?.includes("TOO_LARGE") || known?.includes("EXCLUDED") || known?.includes("RESTORE");
    return NextResponse.json({ code: known ?? "INCOMING_LEAD_ACTION_FAILED", message: known ? message : "Incoming lead action failed." }, { status: isInput ? 400 : 502 });
  }
}
