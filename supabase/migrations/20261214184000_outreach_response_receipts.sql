-- S6. Existing sales sequences remain the unit of work. Unknown historical purposes stay null.
alter table public.outreach_sequences add column purpose text
  check (purpose in ('SALES','SERVICE','LISTING_OPERATIONAL','RIGHTS_PERMISSION','MARKETING'));
alter table public.outreach_suppressions add column purpose text check (purpose = 'SALES');
-- Null suppression purpose preserves the existing broader stop.
create table public.outreach_responses (
  id uuid primary key default gen_random_uuid(),
  issuer text not null check (issuer in ('mailbox','sendgrid','dispatch')),
  event_key text not null, digest text not null,
  message_id uuid references public.outreach_messages(id),
  purpose text not null, evidence_ref text not null, kind text not null,
  intent text not null, next_action text not null,
  owner_id uuid references public.revenue_members(user_id), accepted_at timestamptz,
  due_at timestamptz, observed_at timestamptz not null,
  received_at timestamptz not null default now(),
  reviewed_by uuid references public.revenue_members(user_id), reviewed_at timestamptz,
  decision text, feedback text, opportunity_id uuid references public.product_opportunities(id),
  -- The authenticated signal as received, kept even when the receipt cannot be attributed to an AIRE send,
  -- and a one-way hash of the recipient so an unattributed stop can hold further contact.
  signal text, recipient_hash text check (recipient_hash ~ '^[a-f0-9]{64}$'),
  unique (issuer,event_key,digest)
);
create index outreach_response_stop_hold on public.outreach_responses(recipient_hash)
  where kind='unmatched' and signal in ('unsubscribe','complaint','refusal');
create index outreach_response_work on public.outreach_responses(due_at) where reviewed_at is null;
create index outreach_response_history on public.outreach_responses(message_id, observed_at);
alter table public.outreach_responses enable row level security;
revoke all on public.outreach_responses from public,anon,authenticated;
grant select on public.outreach_responses to authenticated;
create policy "operators read response evidence" on public.outreach_responses for select to authenticated
  using (private.current_revenue_member_role() in ('operator','admin'));

-- A claim alone never authorises transport. Linearise the final handoff with stops.
alter table public.outreach_messages add column dispatch_started_at timestamptz;
create function private.serialize_outreach_stop() returns trigger language plpgsql security definer
set search_path = pg_catalog, public as $$
begin
  if new.active then
    perform pg_advisory_xact_lock(hashtextextended(new.account_id::text,6));
  end if;
  return new;
end $$;
create trigger outreach_stop_guard before insert or update on public.outreach_suppressions
for each row execute function private.serialize_outreach_stop();

-- Serialize an in-flight claim with receipt admission. Recheck after the application lookup.
create function private.check_outreach_claim() returns trigger language plpgsql security definer
set search_path = pg_catalog, public as $$
begin
  -- The dispatch marker is set only by an existing SENDING claim at final handoff.
  -- No caller may supply it at insert or restart a terminal message to acquire it later.
  if tg_op='INSERT' and new.dispatch_started_at is not null
  then raise exception 'OUTREACH_DISPATCH_MARKER_IMMUTABLE'; end if;
  if tg_op='UPDATE' and old.status in ('SENT','FAILED','CANCELLED')
    and new.status not in ('SENT','FAILED','CANCELLED')
  then raise exception 'OUTREACH_INVALID_CLAIM'; end if;
  if tg_op='UPDATE' and new.dispatch_started_at is distinct from old.dispatch_started_at
    and not (old.status='SENDING' and new.status='SENDING' and old.dispatch_started_at is null)
  then raise exception 'OUTREACH_DISPATCH_MARKER_IMMUTABLE'; end if;
  if new.status <> 'SENDING' then return new; end if;
  if old.status='SENDING' and old.dispatch_started_at is null and new.dispatch_started_at is not null then
    new.dispatch_started_at:=clock_timestamp();
  elsif old.dispatch_started_at is not null or new.dispatch_started_at is not null or old.status='SENDING'
    then raise exception 'OUTREACH_INVALID_CLAIM';
  end if;
  if tg_op='INSERT' or old.status not in ('APPROVED','SCHEDULED','SENDING')
     or (new.account_id,new.contact_id,new.sequence_id,new.recipient_email,new.subject,new.body)
     is distinct from (old.account_id,old.contact_id,old.sequence_id,old.recipient_email,old.subject,old.body)
  then raise exception 'OUTREACH_INVALID_CLAIM'; end if;
  -- Fail closed instead of waiting on a receipt that may be cancelling this row.
  if not pg_try_advisory_xact_lock(hashtextextended(new.account_id::text, 6))
    or not exists(select 1 from public.outreach_sequences s where s.id=new.sequence_id
       and s.account_id=new.account_id and s.contact_id is not distinct from new.contact_id
       and s.status='ACTIVE' and s.purpose='SALES')
    or exists(select 1 from public.outreach_suppressions f where f.active and f.account_id=new.account_id
      and (f.contact_id is null or f.contact_id=new.contact_id))
    -- An authenticated stop that could not be attributed still blocks this address until a reviewer dismisses it.
    or exists(select 1 from public.outreach_responses h where h.kind='unmatched'
      and h.signal in ('unsubscribe','complaint','refusal')
      and h.recipient_hash=encode(sha256(convert_to(lower(trim(new.recipient_email)),'UTF8')),'hex')
      and (h.reviewed_at is null or h.decision='VERIFIED'))
    or exists(select 1 from public.outreach_responses r join public.outreach_messages prev on prev.id=r.message_id
      where prev.account_id=new.account_id and r.purpose='SALES'
        and lower(trim(prev.recipient_email))=lower(trim(new.recipient_email))
        and (r.kind in ('refusal','unsubscribe','bounce','complaint')
          or (r.kind in ('conflict','unknown') and r.reviewed_at is null)))
    or exists(select 1 from public.outreach_messages prior where prior.sequence_id=new.sequence_id
      and prior.id<>new.id and prior.status in ('SENDING','FAILED'))
  then raise exception 'OUTREACH_CLAIM_HELD'; end if;
  return new;
end $$;
create trigger outreach_claim_guard before insert or update on public.outreach_messages
for each row execute function private.check_outreach_claim();

create function public.record_outreach_response(p jsonb) returns uuid
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  m public.outreach_messages%rowtype;
  s public.outreach_sequences%rowtype;
  k text := p->>'kind';
  src text := p->>'issuer';
  ek text := p->>'eventId';
  fingerprint text := p->>'digest';
  ref text := p->>'evidence';
  rid uuid;
  owner uuid;
  v_reason text;
  action text;
  classification text := 'UNKNOWN';
  conflict boolean;
  matched boolean;
  due timestamptz := now();
  sig text := p->>'kind';
  rhash text := p->>'recipientHash';
  prov jsonb := coalesce(p->'provenance','{}'::jsonb);
begin
  if src is null or ek is null or length(ek) not between 1 and 150 or fingerprint is null
    or fingerprint !~ '^[a-f0-9]{64}$' or k is null or ref is null or length(ref) not between 1 and 150
    or not ((src='sendgrid' and k in ('delivered','bounce','unsubscribe','unknown','complaint'))
      or (src='mailbox' and k in ('refusal','unsubscribe','interested','referral','away','ambiguous','objection','information')))
  then raise exception 'INVALID_RECEIPT'; end if;
  if rhash is not null and rhash !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_RECEIPT'; end if;
  if k in ('unsubscribe','refusal','complaint') and rhash is null then raise exception 'INVALID_RECEIPT'; end if;
  perform pg_advisory_xact_lock(hashtextextended(src||':'||ek,7));
  select id into rid from public.outreach_responses where issuer=src and event_key=ek and digest=fingerprint;
  if found then return rid; end if;
  conflict := exists(select 1 from public.outreach_responses where issuer=src and event_key=ek);
  perform pg_advisory_xact_lock(hashtextextended(account_id::text,6))
    from public.outreach_messages where id=(p->>'messageId')::uuid;
  select * into m from public.outreach_messages where id=(p->>'messageId')::uuid for update;
  select * into s from public.outreach_sequences where id=m.sequence_id for update;
  matched := coalesce(s.account_id=m.account_id and m.contact_id is not distinct from s.contact_id
    and m.channel='EMAIL' and m.status in ('SENT','SENDING','FAILED') and m.provider='sendgrid'
    and s.purpose is not null and m.dispatch_started_at is not null and nullif(trim(m.provider_message_id),'') is not null
    and encode(sha256(convert_to(lower(trim(m.recipient_email)),'UTF8')),'hex')=rhash
    and ((src='sendgrid' and prov->>'signed'='true' and prov->>'marker'='true' and (m.provider_message_id=p->>'providerId'
          or starts_with(p->>'providerId',m.provider_message_id||'.')))
      or (src='mailbox' and prov->>'signed'='true' and prov->>'senderAuthenticated'='true' and prov->>'threadBound'='true'
        and m.provider_message_id=p->>'providerId' and m.account_id=(p->>'accountId')::uuid
        and s.id=(p->>'sequenceId')::uuid and m.contact_id is not distinct from (p->>'contactId')::uuid
        and s.purpose=p->>'purpose')),false);
  if not matched then
    k := 'unmatched';
    action := case when sig in ('unsubscribe','refusal','complaint') then 'VERIFY_STOP_BINDING' else 'VERIFY_BINDING' end;
    -- A signed stop that names one of our S6 sends but a different address still stops that send's own sequence.
    if sig in ('unsubscribe','refusal','complaint') and m.id is not null and m.dispatch_started_at is not null
      and prov->>'signed'='true' and (prov->>'marker'='true' or prov->>'senderAuthenticated'='true') then
      update public.outreach_sequences q set status='STOPPED',stop_reason='RESPONSE_UNATTRIBUTED_STOP',updated_at=now()
        where q.id=m.sequence_id and q.status='ACTIVE';
      update public.outreach_messages f set status='CANCELLED',updated_at=now()
        where f.sequence_id=m.sequence_id and f.status in ('APPROVED','SCHEDULED','NEEDS_APPROVAL');
    end if;
  else
    select user_id into owner from public.revenue_members where user_id=s.created_by and active and member_role in ('operator','admin');
    if conflict then k:='conflict'; end if;
    case k
      when 'delivered' then action:='NO_ACTION'; due:=null;
      when 'unknown' then action:='RECONCILE_WITH_PROVIDER';
      when 'bounce' then action:='VERIFY_ADDRESS'; v_reason:='BOUNCED_INVALID';
      when 'unsubscribe','refusal','complaint' then
        classification:='DECLINED'; action:='VERIFY_STOP';
        v_reason:=case when k='unsubscribe' then 'UNSUBSCRIBED' else 'DO_NOT_CONTACT' end;
      when 'interested' then
        if s.purpose='SALES' then classification:='POTENTIAL_OPPORTUNITY'; action:='REFER_TO_DON';
        else action:='REVIEW_NONCOMMERCIAL'; end if;
      when 'information','objection' then
        classification:=upper(k);
        action:=case when s.purpose<>'SALES' then 'REVIEW_NONCOMMERCIAL'
          when k='information' then 'REVIEW_INFORMATION_REQUEST' else 'REVIEW_OBJECTION' end;
      when 'referral' then action:='VERIFY_NEW_CONTACT';
      when 'away' then action:='REVIEW_RETURN_DATE';
      else action:='HUMAN_REVIEW';
    end case;
    if k<>'delivered' then
      -- Do not attach an explicit override recipient's stop to a different person's record.
      if m.contact_id is not null and not exists(select 1 from public.contacts c where c.id=m.contact_id
        and c.account_id=m.account_id and lower(trim(c.email))=lower(trim(m.recipient_email))) then
        m.contact_id:=null;
        action:='VERIFY_BINDING';
      end if;
      if v_reason is not null and s.purpose='SALES' and m.contact_id is not null then
        if not exists(select 1 from public.outreach_suppressions where active and account_id=m.account_id
          and (contact_id is null or contact_id=m.contact_id) and reason in ('DO_NOT_CONTACT','UNSUBSCRIBED','BOUNCED_INVALID'))
        then
          insert into public.outreach_suppressions(account_id,contact_id,reason,purpose)
          values(m.account_id,m.contact_id,v_reason,s.purpose);
        end if;
      end if;
      update public.outreach_sequences q set status='STOPPED',stop_reason='RESPONSE_'||upper(k),updated_at=now()
        where q.status='ACTIVE' and q.account_id=m.account_id
          and (q.id=s.id or (v_reason is not null and q.purpose=s.purpose and (q.contact_id=m.contact_id
            or exists(select 1 from public.outreach_messages addr where addr.sequence_id=q.id
              and lower(trim(addr.recipient_email))=lower(trim(m.recipient_email))))));
      update public.outreach_messages f set status='CANCELLED',updated_at=now()
        where f.account_id=m.account_id and f.status in ('APPROVED','SCHEDULED','NEEDS_APPROVAL')
        and (f.sequence_id=s.id or (v_reason is not null and exists(
          select 1 from public.outreach_sequences q where q.id=f.sequence_id and q.purpose=s.purpose
            and (q.contact_id=m.contact_id or lower(trim(f.recipient_email))=lower(trim(m.recipient_email))))));
    end if;
  end if;
  insert into public.outreach_responses(issuer,event_key,digest,message_id,purpose,evidence_ref,kind,intent,
    next_action,owner_id,due_at,observed_at,signal,recipient_hash)
    values(src,ek,fingerprint,case when matched then m.id end,case when matched then s.purpose else 'UNKNOWN' end,ref,k,classification,
      action,owner,due,(p->>'observedAt')::timestamptz,sig,rhash) returning id into rid;
  if matched then
    insert into public.activities(account_id,contact_id,activity_type,summary,metadata)
      values(m.account_id,m.contact_id,'OUTREACH_RESPONSE',action,
        jsonb_build_object('responseId',rid,'messageId',m.id,'purpose',s.purpose,'kind',k,'intent',classification));
  end if;
  return rid;
end $$;
revoke all on function public.record_outreach_response(jsonb) from public,anon,authenticated;
grant execute on function public.record_outreach_response(jsonb) to service_role;

create function public.review_outreach_response(p_id uuid,p_decision text,p_feedback text,p_opportunity uuid default null)
returns void language plpgsql security definer set search_path = pg_catalog, public as $$
declare r public.outreach_responses%rowtype; m public.outreach_messages%rowtype;
begin
  if not exists(select 1 from public.revenue_members where user_id=auth.uid() and active and member_role in ('operator','admin'))
    then raise exception 'OPERATOR_REQUIRED'; end if;
  select * into r from public.outreach_responses where id=p_id for update;
  if not found or r.reviewed_at is not null or r.due_at is null or r.owner_id is distinct from auth.uid() or r.accepted_at is null or p_decision is null
    or p_decision not in ('VERIFIED','DISMISSED','REFERRED') or nullif(trim(p_feedback),'') is null or length(p_feedback)>500
    then raise exception 'INVALID_REVIEW'; end if;
  select * into m from public.outreach_messages where id=r.message_id;
  if (p_decision='REFERRED' and (r.next_action<>'REFER_TO_DON' or not exists(
    select 1 from public.product_opportunities where id=p_opportunity and account_id=m.account_id and lower(stage::text) not in ('lost','won','converted','disqualified','closed_lost','closed_won'))))
    or (p_decision<>'REFERRED' and p_opportunity is not null)
    then raise exception 'INVALID_REFERRAL'; end if;
  update public.outreach_responses set reviewed_by=auth.uid(),reviewed_at=now(),decision=p_decision,
    feedback=trim(p_feedback),opportunity_id=p_opportunity where id=r.id;
  if m.id is not null then
    insert into public.activities(account_id,contact_id,opportunity_id,activity_type,summary,metadata)
      values(m.account_id,m.contact_id,p_opportunity,'OUTREACH_RESPONSE_REVIEW',p_decision,
        jsonb_build_object('responseId',r.id,'reviewer',auth.uid()));
  end if;
end $$;
revoke all on function public.review_outreach_response(uuid,text,text,uuid) from public,anon;
grant execute on function public.review_outreach_response(uuid,text,text,uuid) to authenticated;

-- Capture uncertainty from the legacy sender even if the provider never issued a message ID.
-- Stop the sequence and refer the attempt, without fabricating a delivery result or re-enrolling.
create function private.record_dispatch_uncertainty() returns trigger language plpgsql security definer
set search_path = pg_catalog, public as $$
declare rid uuid; owner uuid; scope text;
begin
  if old.status<>'SENDING' or new.status<>'FAILED' then return new; end if;
  select coalesce(q.purpose,'UNKNOWN'),rm.user_id into scope,owner from public.outreach_sequences q
    left join public.revenue_members rm on rm.user_id=q.created_by and rm.active and rm.member_role in ('operator','admin')
    where q.id=new.sequence_id;
  insert into public.outreach_responses(issuer,event_key,digest,message_id,purpose,evidence_ref,kind,intent,next_action,owner_id,due_at,observed_at)
    values ('dispatch',new.id::text||'-'||new.send_attempts,encode(sha256(convert_to(new.id::text||'-'||new.send_attempts,'UTF8')),'hex'),
      new.id,scope,new.id::text,'unknown','UNKNOWN','RECONCILE_WITH_PROVIDER',owner,now(),now())
    on conflict do nothing returning id into rid;
  if rid is null then return new; end if;
  update public.outreach_sequences set status='STOPPED',stop_reason='DISPATCH_UNCERTAIN',updated_at=now()
    where id=new.sequence_id and status='ACTIVE';
  update public.outreach_messages set status='CANCELLED',updated_at=now()
    where sequence_id=new.sequence_id and status in ('NEEDS_APPROVAL','APPROVED','SCHEDULED');
  insert into public.activities(account_id,contact_id,activity_type,summary,metadata)
    values(new.account_id,new.contact_id,'OUTREACH_RESPONSE','RECONCILE_WITH_PROVIDER',
      jsonb_build_object('responseId',rid,'messageId',new.id,'purpose',scope));
  return new;
end $$;
create trigger outreach_dispatch_uncertainty after update of status on public.outreach_messages
  for each row execute function private.record_dispatch_uncertainty();

-- A signed operator can take an unassigned exception or explicitly pass it to another active reviewer.
create function public.assign_outreach_response(p_id uuid,p_owner uuid,p_due timestamptz) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare r public.outreach_responses%rowtype;
begin
  if not exists(select 1 from public.revenue_members where user_id=auth.uid() and active and member_role in ('operator','admin'))
    or not exists(select 1 from public.revenue_members where user_id=p_owner and active and member_role in ('operator','admin'))
    or p_due is null or not isfinite(p_due) then raise exception 'INVALID_ASSIGNMENT'; end if;
  select * into r from public.outreach_responses where id=p_id for update;
  if not found or r.reviewed_at is not null or r.due_at is null then raise exception 'INVALID_REVIEW'; end if;
  if r.owner_id=p_owner and r.due_at=p_due then return; end if;
  update public.outreach_responses set owner_id=p_owner,due_at=p_due,
    accepted_at=case when r.owner_id=p_owner then r.accepted_at end where id=p_id;
  if r.message_id is not null then
    insert into public.activities(account_id,contact_id,activity_type,summary,metadata)
      values((select account_id from public.outreach_messages where id=r.message_id),
        (select contact_id from public.outreach_messages where id=r.message_id),
        'OUTREACH_RESPONSE_ASSIGNMENT','Review assigned',jsonb_build_object('responseId',r.id,
        'actor',auth.uid(),'oldOwner',r.owner_id,'owner',p_owner,'oldDue',r.due_at,'due',p_due));
  end if;
end $$;
revoke all on function public.assign_outreach_response(uuid,uuid,timestamptz) from public,anon;
grant execute on function public.assign_outreach_response(uuid,uuid,timestamptz) to authenticated;

-- WF-06 / V3-06: a proposed owner is not an accepted handoff. Read through
-- the existing authenticated operator session, independent of the send switch.
create function public.accept_outreach_response(p_id uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare r public.outreach_responses%rowtype;
begin
  if not exists(select 1 from public.revenue_members where user_id=auth.uid() and active and member_role in ('operator','admin'))
    then raise exception 'OPERATOR_REQUIRED'; end if;
  select * into r from public.outreach_responses where id=p_id and owner_id=auth.uid() for update;
  if not found or r.reviewed_at is not null or r.due_at is null then raise exception 'NOT_ASSIGNED'; end if;
  if r.accepted_at is not null then return; end if;
  update public.outreach_responses set accepted_at=now() where id=p_id;
  if r.message_id is not null then
    insert into public.activities(account_id,contact_id,activity_type,summary,metadata)
      values((select account_id from public.outreach_messages where id=r.message_id),
        (select contact_id from public.outreach_messages where id=r.message_id),
        'OUTREACH_RESPONSE_ACCEPTED','Review responsibility accepted',
        jsonb_build_object('responseId',p_id,'owner',auth.uid()));
  end if;
end $$;
revoke all on function public.accept_outreach_response(uuid) from public,anon;
grant execute on function public.accept_outreach_response(uuid) to authenticated;

create function public.outreach_response_work(p_limit integer default 50, p_offset integer default 0,
  p_mine boolean default false,p_completed boolean default false)
returns table(response_id uuid, message_id uuid, owner_id uuid, handoff text, due_at timestamptz,
  overdue boolean, priority text, evidence_ref text, observed_at timestamptz,
  kind text, intent text, next_action text, remaining_count bigint, purpose text, account_name text,
  decision text,feedback text,reviewed_at timestamptz,opportunity_id uuid,choices jsonb)
-- PL/pgSQL so that creation does not need USAGE on schema auth, which only its owner can delegate.
language plpgsql stable security definer set search_path = pg_catalog, public as $$
#variable_conflict use_column
begin
  return query
  with work as (
    select r.*,case when member.user_id is null then 'UNASSIGNED'
      when r.accepted_at is null then 'AWAITING_ACCEPTANCE' else 'ACCEPTED' end handoff_state,
      case when r.kind in ('bounce','unsubscribe','complaint','refusal') then 1
        when r.kind in ('unmatched','unknown','conflict') then 2
        when r.due_at<=now() then 3 else 4 end urgency
    from public.outreach_responses r
    left join public.revenue_members member on member.user_id=r.owner_id and member.active
      and member.member_role in ('operator','admin')
    where (r.reviewed_at is not null)=p_completed and r.due_at is not null and (not p_mine or r.owner_id=auth.uid())
      and exists(select 1 from public.revenue_members actor where actor.user_id=auth.uid() and actor.active
        and actor.member_role in ('operator','admin'))
  )
  select w.id,w.message_id,w.owner_id,w.handoff_state,w.due_at,w.due_at<=now(),
    case w.urgency when 1 then 'STOP' when 2 then 'EXCEPTION' when 3 then 'DUE' else 'UPCOMING' end,
    w.evidence_ref,w.observed_at,w.kind,w.intent,w.next_action,count(*) over(),w.purpose,a.name::text,
    w.decision,w.feedback,w.reviewed_at,w.opportunity_id,
    case when w.next_action='REFER_TO_DON' and not p_completed then (
      select jsonb_agg(jsonb_build_object('id',o.id,'stage',o.stage) order by o.id)
      from public.product_opportunities o where o.account_id=m.account_id
        and lower(o.stage::text) not in ('lost','won','converted','disqualified','closed_lost','closed_won')) end
  from work w left join public.outreach_messages m on m.id=w.message_id left join public.accounts a on a.id=m.account_id
  order by w.reviewed_at desc,w.urgency,w.due_at,w.received_at,w.id
  limit least(greatest(coalesce(p_limit,50),1),100) offset greatest(coalesce(p_offset,0),0);
end $$;
revoke all on function public.outreach_response_work(integer,integer,boolean,boolean) from public,anon;
grant execute on function public.outreach_response_work(integer,integer,boolean,boolean) to authenticated;
