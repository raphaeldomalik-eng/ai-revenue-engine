-- AIRE #171 V3-06. Preserve the signature, grants and non-qualification paths.
-- Fail closed on drift. Roll back the UI independently, retaining this guard.
do $check$
begin
  if (select md5(replace(prosrc,chr(13),'')) from pg_proc
      where oid='public.update_incoming_lead(uuid,text,jsonb)'::regprocedure)
      is distinct from '9b695d4791b98cf83e5f08ef3c066a2d' then
    raise exception 'Unexpected update_incoming_lead baseline';
  end if;
end
$check$;

create or replace function public.update_incoming_lead(p_lead_id uuid, p_action text, p_value jsonb default '{}'::jsonb)
returns public.incoming_leads
language plpgsql
security definer
set search_path = public, private, pg_catalog
as $$
declare
  v_plan public.incoming_lead_changes;
  v_prefix text;
  v_role text := private.current_revenue_member_role();
  v_old public.incoming_leads;
  v_new public.incoming_leads;
  v_stage text;
  v_owner uuid;
  v_note text;
  v_classification text;
  v_reason text;
  v_excluded boolean;
  v_opp public.product_opportunities;
  v_opp_id uuid;
  v_count integer;
  v_target text;
  v_allowed text[];
  v_next text;
  v_due timestamptz;
  v_previous_opp jsonb;
  v_contacted_at timestamptz;
  v_contact_channel text;
  v_contact_reference text;
  v_contact_summary text;
  v_contact_evidence jsonb;
begin
  if coalesce(v_role,'') not in ('operator','admin') then raise exception 'INCOMING_LEAD_OPERATOR_REQUIRED'; end if;
  select * into v_old from public.incoming_leads where id=p_lead_id for update;
  if not found then raise exception 'INCOMING_LEAD_NOT_FOUND'; end if;

  -- Both paths can write QUALIFIED. Recheck after waiting for the lead lock.
  if p_action='QUALIFY' or (p_action='PROGRESS_OPPORTUNITY' and lower(p_value->>'stage')='qualified') then
    perform 1 from public.revenue_members where user_id=auth.uid() and active
      and member_role in ('operator','admin') for share;
    if not found or v_old.owner_id is distinct from auth.uid() then
      raise exception 'INCOMING_LEAD_QUALIFICATION_OWNER_REQUIRED';
    end if;
    if v_old.updated_at is null or (p_value->>'version')::timestamptz is distinct from v_old.updated_at
      or v_old.is_test is not false or v_old.hold_reason is not null
      or v_old.lead_classification not in ('NEEDS_REVIEW','GENUINE_PROSPECT')
      or v_old.originating_source_category='TRIAL_STARTED' or v_old.latest_source_category='TRIAL_STARTED'
      or v_old.stage not in ('NEW','REVIEWING','CONTACTED','NURTURE','QUALIFIED')
      or (p_action='QUALIFY' and v_old.stage='QUALIFIED')
      or v_old.identity_review_state is distinct from 'RESOLVED'
      or v_old.account_id is null or v_old.contact_id is null
      or v_old.follow_up_at is null or coalesce(v_old.next_action,'') !~ '[^[:space:]]' then
      raise exception 'INCOMING_LEAD_QUALIFICATION_VERSION_INVALID';
    end if;

    select * into v_plan from public.incoming_lead_changes
      where incoming_lead_id=p_lead_id and action='SET_WORK_PLAN' and id=(p_value->>'plan')::uuid;
    if not found or jsonb_populate_record(null::public.incoming_leads,v_plan.new_values) is distinct from v_old
      or exists (select 1 from public.incoming_lead_changes c where c.incoming_lead_id=p_lead_id
        and c.action<>'ADD_NOTE' and c.id<>v_plan.id and c.created_at>=v_plan.created_at) then
      raise exception 'INCOMING_LEAD_QUALIFICATION_PLAN_REQUIRED';
    end if;

    -- #169 acceptance is an actor-bound note with the locked before-image.
    v_prefix := 'Work review · '||v_plan.id::text||' · ';
    if not exists (select 1 from public.incoming_lead_changes c
        where c.incoming_lead_id=p_lead_id and c.actor_id=auth.uid() and c.action='ADD_NOTE'
          and c.created_at>v_plan.created_at
          and jsonb_populate_record(null::public.incoming_leads,c.previous_values) is not distinct from v_old
          and starts_with(c.new_values->>'note',v_prefix||'Accepted · ')
          and substr(c.new_values->>'note',length(v_prefix||'Accepted · ')+1) ~ '[^[:space:]]')
      or exists (select 1 from public.incoming_lead_changes c
        where c.incoming_lead_id=p_lead_id and c.actor_id=auth.uid() and c.action='ADD_NOTE'
          and starts_with(c.new_values->>'note',v_prefix)
          and not starts_with(c.new_values->>'note',v_prefix||'Accepted · ')) then
      raise exception 'INCOMING_LEAD_QUALIFICATION_ACCEPTANCE_REQUIRED';
    end if;

    perform 1 from public.incoming_submissions where id=(p_value->>'source')::uuid
      and incoming_lead_id=p_lead_id and is_test is false for share;
    if not found or jsonb_typeof(p_value->'fit') is distinct from 'string'
      or length(p_value->>'fit')>700 or (p_value->>'fit') !~ '[^[:space:]]' then
      raise exception 'INCOMING_LEAD_PROSPECT_EVIDENCE_REQUIRED';
    end if;
    p_value := jsonb_build_object('stage','qualified','reason',trim(p_value->>'fit')||
      ' · Submission '||(p_value->>'source')::uuid::text||' · Accepted plan '||v_plan.id::text);
  end if;

  v_excluded := v_old.is_test or v_old.lead_classification in ('PARTNER','SUPPLIER','COMPETITOR','TICKETING_PROVIDER','INTERNAL','TEST_SYNTHETIC','OTHER_NON_LEAD');

  if v_old.hold_reason is not null and p_action in ('CHANGE_STAGE','QUALIFY','MOVE_TO_NURTURE','DISQUALIFY','MARK_CONVERTED','MARK_CONTACTED') then raise exception 'INCOMING_LEAD_HOLD_ACTIVE'; end if;
  if p_action in ('QUALIFY','MARK_CONTACTED') and (v_old.stage='TRIAL_ACTIVE' or v_old.lead_classification='EXISTING_CUSTOMER' or v_old.owner_id is null or nullif(trim(v_old.next_action),'') is null or v_old.follow_up_at is null) then raise exception 'INCOMING_LEAD_OPPORTUNITY_INELIGIBLE'; end if;
  if p_action='MARK_CONVERTED' then raise exception 'INCOMING_LEAD_USE_OPPORTUNITY_PROGRESSION'; end if;
  if v_old.product_opportunity_id is not null and p_action in ('CHANGE_STAGE','QUALIFY','MOVE_TO_NURTURE','DISQUALIFY','MARK_CONVERTED','MARK_CONTACTED') then raise exception 'INCOMING_LEAD_USE_OPPORTUNITY_PROGRESSION'; end if;

  if p_action='SET_WORK_PLAN' then
    v_owner := nullif(p_value->>'ownerId','')::uuid;
    if v_owner is null or not exists(select 1 from public.revenue_members where user_id=v_owner and active and member_role in ('operator','admin')) then raise exception 'INCOMING_LEAD_OWNER_INVALID'; end if;
    v_next := nullif(trim(left(p_value->>'nextAction',500)),'');
    v_due := nullif(p_value->>'followUpAt','')::timestamptz;
    if v_next is null or v_due is null then raise exception 'INCOMING_LEAD_WORK_PLAN_REQUIRED'; end if;
    update public.incoming_leads set owner_id=v_owner,next_action=v_next,follow_up_at=v_due,updated_at=now() where id=p_lead_id;
  elsif p_action='HOLD' then
    v_reason := nullif(trim(left(p_value->>'reason',1000)),'');
    v_note := nullif(trim(left(p_value->>'reviewCondition',1000)),'');
    v_due := nullif(p_value->>'reviewAt','')::timestamptz;
    if v_reason is null then raise exception 'INCOMING_LEAD_HOLD_REASON_REQUIRED'; end if;
    if v_note is null or v_due is null then raise exception 'INCOMING_LEAD_HOLD_REVIEW_REQUIRED'; end if;
    update public.incoming_leads set hold_reason=v_reason,hold_review_condition=v_note,hold_review_at=v_due,updated_at=now() where id=p_lead_id;
  elsif p_action='RELEASE_HOLD' then
    if nullif(trim(p_value->>'reason'),'') is null then raise exception 'INCOMING_LEAD_REASON_REQUIRED'; end if;
    update public.incoming_leads set hold_reason=null,hold_review_condition=null,hold_review_at=null,updated_at=now() where id=p_lead_id;
  elsif p_action in ('LINK_OPPORTUNITY','PROGRESS_OPPORTUNITY') then
    if v_excluded or v_old.lead_classification <> 'GENUINE_PROSPECT' or v_old.reviewed_at is null
      or v_old.identity_review_state <> 'RESOLVED' or v_old.account_id is null or v_old.contact_id is null
      or v_old.stage='TRIAL_ACTIVE' or v_old.originating_source_category='TRIAL_STARTED'
      or v_old.hold_reason is not null or v_old.owner_id is null or nullif(trim(v_old.next_action),'') is null or v_old.follow_up_at is null
      or not exists(select 1 from public.revenue_members where user_id=v_old.owner_id and active and member_role in ('operator','admin'))
    then raise exception 'INCOMING_LEAD_OPPORTUNITY_INELIGIBLE'; end if;
    v_reason := nullif(trim(left(p_value->>'reason',1000)),'');
    if v_reason is null then raise exception 'INCOMING_LEAD_REASON_REQUIRED'; end if;
    -- Serialize on the account, including concurrent different leads for the same account/product.
    perform id from public.accounts where id=v_old.account_id for update;
    if p_action='LINK_OPPORTUNITY' then
      v_opp_id := coalesce(v_old.product_opportunity_id,nullif(p_value->>'opportunityId','')::uuid);
      if v_opp_id is null then
        select count(*),min(id::text)::uuid into v_count,v_opp_id from public.product_opportunities
          where account_id=v_old.account_id and product_id=v_old.product_id and stage not in ('converted','disqualified','lost');
        if v_count > 0 then raise exception 'INCOMING_LEAD_OPPORTUNITY_SELECTION_REQUIRED'; end if;
        insert into public.product_opportunities(account_id,product_id,stage,conversion_route,metadata)
          values(v_old.account_id,v_old.product_id,'identified','UNDETERMINED',jsonb_build_object('incomingLead',true,'incomingLeadId',p_lead_id,'fitEvidence',v_reason)) returning id into v_opp_id;
      end if;
      select * into v_opp from public.product_opportunities where id=v_opp_id for update;
      if not found or v_opp.account_id<>v_old.account_id or v_opp.product_id<>v_old.product_id or v_opp.stage in ('converted','disqualified','lost') then raise exception 'INCOMING_LEAD_OPPORTUNITY_INVALID'; end if;
      update public.incoming_leads set product_opportunity_id=v_opp.id,updated_at=now() where id=p_lead_id;
    else
      select * into v_opp from public.product_opportunities where id=v_old.product_opportunity_id for update;
      if not found or v_opp.account_id<>v_old.account_id or v_opp.product_id<>v_old.product_id then raise exception 'INCOMING_LEAD_OPPORTUNITY_INVALID'; end if;
      v_previous_opp := to_jsonb(v_opp);
      v_target := lower(p_value->>'stage');
      v_allowed := case v_opp.stage
        when 'identified' then array['qualified','nurture','disqualified']
        when 'qualified' then array['contacted','demo_scheduled','nurture','lost','disqualified']
        when 'contacted' then array['demo_scheduled','proposal','nurture','lost','disqualified']
        when 'demo_scheduled' then array['proposal','nurture','lost','disqualified']
        when 'proposal' then array['converted','lost','nurture']
        when 'nurture' then array['qualified','lost','disqualified'] else array[]::text[] end;
      if v_target is null or not(v_target=any(v_allowed)) then raise exception 'INCOMING_LEAD_TRANSITION_INVALID'; end if;
      update public.product_opportunities set stage=v_target where id=v_opp.id returning * into v_opp;
      update public.incoming_leads set stage=upper(v_target),updated_at=now() where id=p_lead_id;
      -- Stage recording never sends a message, sets last_contacted_at, or changes product customer state.
    end if;
  elsif p_action='ASSIGN_OWNER' then
    v_owner := nullif(p_value->>'ownerId','')::uuid;
    if v_owner is not null and not exists(select 1 from public.revenue_members where user_id=v_owner and active and member_role in ('operator','admin')) then raise exception 'INCOMING_LEAD_OWNER_INVALID'; end if;
    update public.incoming_leads set owner_id=v_owner, updated_at=now() where id=p_lead_id;
  elsif p_action='MARK_REVIEWED' then
    update public.incoming_leads set reviewed_at=now(), reviewed_by=auth.uid(), updated_at=now() where id=p_lead_id;
  elsif p_action='CLASSIFY' then
    v_classification := upper(nullif(trim(p_value->>'classification'),''));
    v_reason := nullif(left(trim(p_value->>'reason'),1000),'');
    if v_classification not in ('NEEDS_REVIEW','GENUINE_PROSPECT','EXISTING_CUSTOMER','PARTNER','SUPPLIER','COMPETITOR','TICKETING_PROVIDER','INTERNAL','TEST_SYNTHETIC','OTHER_NON_LEAD') then raise exception 'INCOMING_LEAD_CLASSIFICATION_INVALID'; end if;
    if v_classification in ('EXISTING_CUSTOMER','PARTNER','SUPPLIER','COMPETITOR','TICKETING_PROVIDER','INTERNAL','TEST_SYNTHETIC','OTHER_NON_LEAD') and v_reason is null then raise exception 'INCOMING_LEAD_EXCLUSION_REASON_REQUIRED'; end if;
    if v_classification='GENUINE_PROSPECT' and (v_reason is null or v_old.identity_review_state<>'RESOLVED' or v_old.account_id is null or v_old.contact_id is null) then raise exception 'INCOMING_LEAD_PROSPECT_EVIDENCE_REQUIRED'; end if;
    update public.incoming_leads
    set lead_classification=v_classification,
        classification_reason=v_reason,
        classified_at=now(),
        classified_by=auth.uid(),
        reviewed_at=coalesce(reviewed_at,now()),
        reviewed_by=coalesce(reviewed_by,auth.uid()),
        excluded_at=case when v_classification in ('PARTNER','SUPPLIER','COMPETITOR','TICKETING_PROVIDER','INTERNAL','TEST_SYNTHETIC','OTHER_NON_LEAD') then now() else null end,
        excluded_by=case when v_classification in ('PARTNER','SUPPLIER','COMPETITOR','TICKETING_PROVIDER','INTERNAL','TEST_SYNTHETIC','OTHER_NON_LEAD') then auth.uid() else null end,
        updated_at=now()
    where id=p_lead_id;
  elsif p_action='RESTORE' then
    if not v_excluded and v_old.lead_classification <> 'EXISTING_CUSTOMER' then raise exception 'INCOMING_LEAD_RESTORE_NOT_REQUIRED'; end if;
    update public.incoming_leads
    set lead_classification='NEEDS_REVIEW', classification_reason=null,
        classified_at=now(), classified_by=auth.uid(), excluded_at=null, excluded_by=null,
        reviewed_at=null, reviewed_by=null, updated_at=now()
    where id=p_lead_id;
  elsif p_action='CHANGE_STAGE' then
    if v_old.product_opportunity_id is not null then raise exception 'INCOMING_LEAD_USE_OPPORTUNITY_PROGRESSION'; end if;
    if v_excluded then raise exception 'INCOMING_LEAD_EXCLUDED'; end if;
    v_stage=upper(p_value->>'stage');
    if v_stage is null or v_stage not in ('NEW','REVIEWING','NURTURE','DISQUALIFIED','LOST') then raise exception 'INCOMING_LEAD_USE_OPPORTUNITY_PROGRESSION'; end if;
    if v_stage in ('NURTURE','DISQUALIFIED','LOST') and nullif(trim(p_value->>'reason'),'') is null then raise exception 'INCOMING_LEAD_REASON_REQUIRED'; end if;
    if v_stage not in ('NEW','REVIEWING','QUALIFIED','CONTACTED','DEMO_SCHEDULED','TRIAL_ACTIVE','PROPOSAL','NURTURE','CONVERTED','DISQUALIFIED','LOST') then raise exception 'INCOMING_LEAD_STAGE_INVALID'; end if;
    update public.incoming_leads set stage=v_stage,qualification_reason=coalesce(nullif(p_value->>'reason',''),qualification_reason),updated_at=now() where id=p_lead_id;
  elsif p_action='SET_NEXT_ACTION' then
    update public.incoming_leads set next_action=nullif(left(p_value->>'nextAction',500),''),updated_at=now() where id=p_lead_id;
  elsif p_action='SET_FOLLOW_UP' then
    update public.incoming_leads set follow_up_at=nullif(p_value->>'followUpAt','')::timestamptz,updated_at=now() where id=p_lead_id;
  elsif p_action='MARK_CONTACTED' then
    if v_excluded then raise exception 'INCOMING_LEAD_EXCLUDED'; end if;
    v_contact_channel := upper(nullif(trim(p_value->>'channel'),''));
    v_contact_reference := nullif(trim(p_value->>'evidenceReference'),'');
    v_contact_summary := nullif(trim(p_value->>'summary'),'');
    if nullif(trim(p_value->>'contactedAt'),'') is null or v_contact_channel is null or v_contact_reference is null or v_contact_summary is null then
      raise exception 'INCOMING_LEAD_CONTACT_EVIDENCE_REQUIRED';
    end if;
    if v_contact_channel not in ('PHONE','IN_PERSON','VIDEO','EMAIL') or length(v_contact_reference)>1000 or length(v_contact_summary)>2000 then
      raise exception 'INCOMING_LEAD_CONTACT_EVIDENCE_INVALID';
    end if;
    begin
      v_contacted_at := (p_value->>'contactedAt')::timestamptz;
    exception when invalid_datetime_format or datetime_field_overflow then
      raise exception 'INCOMING_LEAD_CONTACT_EVIDENCE_INVALID';
    end;
    if not isfinite(v_contacted_at) or v_contacted_at>now() then raise exception 'INCOMING_LEAD_CONTACT_EVIDENCE_INVALID'; end if;
    -- Manual operator attestation is not a provider delivery receipt. The database records its actor and save time.
    v_contact_evidence := jsonb_build_object('kind','MANUAL_RECORDED','occurredAt',v_contacted_at,'channel',v_contact_channel,
      'evidenceReference',v_contact_reference,'summary',v_contact_summary,'recordedBy',auth.uid(),'deliveryVerified',false);
    update public.incoming_leads set last_contacted_at=greatest(last_contacted_at,v_contacted_at),
      stage=case when stage in ('NEW','REVIEWING') then 'CONTACTED' else stage end,updated_at=now() where id=p_lead_id;
  elsif p_action='ADD_NOTE' then
    v_note=left(trim(p_value->>'note'),2000);
    if v_note is null or v_note='' then raise exception 'INCOMING_LEAD_NOTE_REQUIRED'; end if;
    insert into public.incoming_lead_notes(incoming_lead_id,actor_id,note) values(p_lead_id,auth.uid(),v_note);
  elsif p_action='QUALIFY' then
    if nullif(trim(p_value->>'reason'),'') is null or v_old.identity_review_state<>'RESOLVED' or v_old.account_id is null or v_old.contact_id is null or v_old.lead_classification='EXISTING_CUSTOMER' then raise exception 'INCOMING_LEAD_PROSPECT_EVIDENCE_REQUIRED'; end if;
    if v_excluded then raise exception 'INCOMING_LEAD_EXCLUDED'; end if;
    update public.incoming_leads set lead_classification='GENUINE_PROSPECT',classification_reason=coalesce(nullif(left(p_value->>'reason',1000),''),classification_reason),classified_at=now(),classified_by=auth.uid(),reviewed_at=coalesce(reviewed_at,now()),reviewed_by=coalesce(reviewed_by,auth.uid()),stage='QUALIFIED',qualification_reason=nullif(left(p_value->>'reason',1000),''),updated_at=now() where id=p_lead_id;
  elsif p_action='MOVE_TO_NURTURE' then
    if v_excluded then raise exception 'INCOMING_LEAD_EXCLUDED'; end if;
    update public.incoming_leads set stage='NURTURE',updated_at=now() where id=p_lead_id;
  elsif p_action='DISQUALIFY' then
    update public.incoming_leads set stage='DISQUALIFIED',qualification_reason=nullif(left(p_value->>'reason',1000),''),updated_at=now() where id=p_lead_id;
  elsif p_action='MARK_CONVERTED' then
    if v_excluded then raise exception 'INCOMING_LEAD_EXCLUDED'; end if;
    update public.incoming_leads set stage='CONVERTED',conversion_reference=nullif(left(p_value->>'conversionReference',500),''),updated_at=now() where id=p_lead_id;
  else raise exception 'INCOMING_LEAD_ACTION_INVALID'; end if;

  select * into v_new from public.incoming_leads where id=p_lead_id;
  insert into public.incoming_lead_changes(incoming_lead_id,actor_id,action,previous_values,new_values)
  values(p_lead_id,auth.uid(),p_action,to_jsonb(v_old)||jsonb_build_object('opportunity',v_previous_opp),case when p_action='MARK_CONTACTED' then to_jsonb(v_new)||jsonb_build_object('contactEvidence',v_contact_evidence) when p_action='ADD_NOTE' then jsonb_build_object('note',v_note) when p_action in ('LINK_OPPORTUNITY','PROGRESS_OPPORTUNITY') then to_jsonb(v_new)||jsonb_build_object('opportunity',to_jsonb(v_opp),'evidence',v_reason) when p_action='RELEASE_HOLD' then to_jsonb(v_new)||jsonb_build_object('releaseReason',p_value->>'reason') else to_jsonb(v_new) end);
  return v_new;
end $$;
