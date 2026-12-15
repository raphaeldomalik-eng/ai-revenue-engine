alter table public.ai_outreach_drafts
  add column incoming_lead_id uuid references public.incoming_leads(id);

create unique index ai_outreach_one_manual_draft_per_lead
  on public.ai_outreach_drafts (incoming_lead_id) where incoming_lead_id is not null;

-- Inbound drafts and reviews are written only through the guarded operation below.
create policy "composer inbound drafts use guarded creation"
  on public.ai_outreach_drafts as restrictive for insert to authenticated
  with check (incoming_lead_id is null);

create policy "composer inbound versions use guarded creation"
  on public.ai_outreach_draft_versions as restrictive for insert to authenticated
  with check (exists (
    select 1 from public.ai_outreach_drafts d where d.id=draft_id and d.incoming_lead_id is null
  ));

create policy "composer inbound reviews use guarded review"
  on public.ai_outreach_draft_reviews as restrictive for insert to authenticated
  with check (exists (
    select 1 from public.ai_outreach_draft_versions v
    join public.ai_outreach_drafts d on d.id=v.draft_id
    where v.id=draft_version_id and d.incoming_lead_id is null
  ));

create function public.save_manual_inbound_composer(p_actor uuid, p_lead_id uuid, p_action text, p_data jsonb)
returns jsonb
language plpgsql security definer set search_path=pg_catalog,public,private
as $function$
declare
  v_lead public.incoming_leads%rowtype;
  v_plan public.incoming_lead_changes%rowtype;
  v_source public.incoming_submissions%rowtype;
  v_draft_id uuid;
  v_version public.ai_outreach_draft_versions%rowtype;
  v_initial_id uuid;
  v_prefix text;
  v_subject text := btrim(coalesce(p_data->>'subject',''));
  v_body text := btrim(coalesce(p_data->>'body',''));
  v_note text := btrim(coalesce(p_data->>'note',''));
begin
  if not exists (select 1 from public.revenue_members m
    where m.user_id=p_actor and m.active and m.member_role in ('operator','admin')) then
    raise exception 'MANUAL_DRAFT_OPERATOR_REQUIRED';
  end if;

  select * into v_lead from public.incoming_leads where id=p_lead_id for update;
  if not found or v_lead.owner_id is distinct from p_actor or v_lead.is_test
    or v_lead.account_id is null or v_lead.hold_reason is not null
    or v_lead.stage in ('CONVERTED','LOST','DISQUALIFIED')
    or v_lead.lead_classification not in ('NEEDS_REVIEW','GENUINE_PROSPECT')
    or nullif(btrim(v_lead.next_action),'') is null or v_lead.follow_up_at is null then
    raise exception 'MANUAL_DRAFT_CASE_NOT_ELIGIBLE';
  end if;

  if exists (select 1 from public.ai_prospect_candidates p where p.account_id=v_lead.account_id and p.status='BLOCKED')
    or exists (select 1 from public.outreach_suppressions s where s.account_id=v_lead.account_id and s.active
      and (s.contact_id is null or s.contact_id=v_lead.contact_id)) then
    raise exception 'MANUAL_DRAFT_CASE_NOT_ELIGIBLE';
  end if;

  select * into v_plan from public.incoming_lead_changes
  where incoming_lead_id=p_lead_id and action='SET_WORK_PLAN'
  order by created_at desc,id desc limit 1;
  v_prefix := 'Work review · '||v_plan.id::text||' · Accepted · ';
  if not found or jsonb_populate_record(null::public.incoming_leads,v_plan.new_values) is distinct from v_lead
    or not exists (
      select 1 from public.incoming_lead_changes c
      where c.incoming_lead_id=p_lead_id and c.actor_id=p_actor and c.action='ADD_NOTE'
      and c.created_at>v_plan.created_at and starts_with(c.new_values->>'note',v_prefix)
      and nullif(btrim(substr(c.new_values->>'note',length(v_prefix)+1)),'') is not null
      and jsonb_populate_record(null::public.incoming_leads,c.previous_values) is not distinct from v_lead
    ) then
    raise exception 'MANUAL_DRAFT_ACCEPTED_PLAN_REQUIRED';
  end if;

  select * into v_source from public.incoming_submissions
    where incoming_lead_id=p_lead_id and not is_test
    and source_category in ('DEMO_REQUEST','TALK_TO_SALES') and processing_state='PROCESSED'
    order by occurred_at,id limit 1;
  if not found then raise exception 'MANUAL_DRAFT_INBOUND_SOURCE_REQUIRED'; end if;

  select id into v_draft_id from public.ai_outreach_drafts where incoming_lead_id=p_lead_id;
  select * into v_version from public.ai_outreach_draft_versions
    where draft_id=v_draft_id and sequence_number=0 order by revision_number desc limit 1;

  if p_action in ('create','edit') and
    (length(v_subject) not between 1 and 45 or length(v_body) not between 1 and 4000) then
    raise exception 'MANUAL_DRAFT_TEXT_INVALID';
  end if;

  if p_action='create' then
    if v_draft_id is not null then
      select id into v_initial_id from public.ai_outreach_draft_versions
        where draft_id=v_draft_id and sequence_number=0 and revision_number=0
          and subject=v_subject and body_plain_text=v_body;
      if v_initial_id is null then raise exception 'MANUAL_DRAFT_ALREADY_EXISTS'; end if;
      return jsonb_build_object('draftId',v_draft_id,'versionId',v_initial_id);
    else
      insert into public.ai_outreach_drafts
        (incoming_lead_id,account_id,prompt_version,originating_lane,evidence_snapshot,stop_state,status,created_by)
      values (p_lead_id,v_lead.account_id,'outreach-composer-v1','INBOUND_MANUAL',
        jsonb_build_array(jsonb_build_object('id',v_source.id,'claim',v_source.source_category,
          'occurredAt',v_source.occurred_at,'sourceTitle','Retained AIRE incoming submission')),
        'BLOCKED','BLOCKED',p_actor)
      returning id into v_draft_id;
      insert into public.ai_outreach_draft_versions
        (draft_id,sequence_number,revision_number,source_kind,prompt_version,sequence_stage,model_status,
         message_type,subject,body_plain_text,rendered_body,created_by)
      values (v_draft_id,0,0,'HUMAN_EDIT','outreach-composer-v1','EMAIL_1','HUMAN_REVIEW_REQUIRED',
        'INBOUND_MANUAL',v_subject,v_body,v_body,p_actor)
      returning * into v_version;
    end if;
  elsif p_action='edit' then
    if v_version.id is null or p_data->>'versionId' is distinct from v_version.id::text then
      raise exception 'MANUAL_DRAFT_VERSION_CHANGED';
    end if;
    if (v_version.subject,v_version.body_plain_text) is distinct from (v_subject,v_body) then
      insert into public.ai_outreach_draft_versions
        (draft_id,sequence_number,revision_number,source_kind,prompt_version,sequence_stage,model_status,
         message_type,subject,body_plain_text,rendered_body,created_by)
      values (v_draft_id,0,v_version.revision_number+1,'HUMAN_EDIT','outreach-composer-v1','REVISION',
        'HUMAN_REVIEW_REQUIRED','INBOUND_MANUAL',v_subject,v_body,v_body,p_actor)
      returning * into v_version;
    end if;
  elsif p_action in ('RATE','REJECT') then
    if v_version.id is null or p_data->>'versionId' is distinct from v_version.id::text
      or length(v_note) not between 1 and 1000 then
      raise exception 'MANUAL_DRAFT_REVIEW_INVALID';
    end if;
    insert into public.ai_outreach_draft_reviews(draft_version_id,action,note,created_by)
    select v_version.id,p_action,v_note,p_actor
    where not exists (select 1 from public.ai_outreach_draft_reviews
      where draft_version_id=v_version.id and action=p_action and note=v_note and created_by=p_actor);
  else
    raise exception 'MANUAL_DRAFT_ACTION_INVALID';
  end if;
  return jsonb_build_object('draftId',v_draft_id,'versionId',v_version.id);
end;
$function$;
revoke all on function public.save_manual_inbound_composer(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.save_manual_inbound_composer(uuid,uuid,text,jsonb) to service_role;
