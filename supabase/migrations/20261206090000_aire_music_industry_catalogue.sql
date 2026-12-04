-- AIRE Slice 5: music industry catalogue, relationship intelligence and governed read projections.
--
-- Extends the Slice 3 pipeline and the Slice 4 discovery register rather than adding a parallel
-- catalogue:
--   * one AIRE industry profile per real-world party, keyed by the same identity keys the pipeline
--     uses (domain:, ext:, name:, canonical:), so a party with several industry roles (manager and
--     promoter, venue and festival organiser) is one record with several roles, never one per role;
--   * evidenced relationships (management, booking, label, publishing, promotion, performance, venue
--     operation, employment, service provision) with provenance, strength, confidence, verification
--     state, observation dates, validity period, conflicts and history;
--   * a per-root visit ledger so follow-up research cannot loop (agency -> artist -> agency ...);
--   * retained extraction per stored crawl result, so a replay reuses evidence instead of recrawling;
--   * operator review of relationships and an operator-initiated referral of eligible event organisers
--     into the existing prospect qualification queue (ai_prospect_candidates, REVIEW_REQUIRED).
--
-- Ownership: Prestige Nexus remains the canonical identity, relationship and evidence authority. AIRE
-- never writes Nexus tables; canonical_entity_id is only a Nexus-supplied reference. These profiles
-- are AIRE execution state and read projections, not a competing canonical catalogue.
--
-- Fail-closed defaults:
--   * every table is RLS-enabled with no grants to anon/authenticated; reads go through
--     member-checked SECURITY DEFINER functions, evidence writes are service-role only;
--   * AIRE never marks a relationship confirmed on its own: CORROBORATED needs two independent source
--     domains and at least one non-weak statement; only an operator confirms, and never on weak
--     evidence alone; NEXUS_CONFIRMED has no writer here;
--   * no contact values are stored for industry parties (PERSON records carry name and role only);
--   * nothing here sends, publishes, schedules, calls a provider or changes an existing lead.

create table if not exists public.aire_industry_entity (
  id uuid primary key default gen_random_uuid(),
  subject_key text not null unique check (length(subject_key) between 3 and 512),
  kind text not null check (kind in ('PERSON','ORGANISATION','CREATIVE_ENTITY','VENUE')),
  label text not null check (length(label) between 1 and 300),
  aliases text[] not null default '{}' check (cardinality(aliases) <= 20),
  locality text check (locality is null or length(locality) <= 120),
  market text check (market is null or market ~ '^[A-Z]{2}$'),
  official_url text check (official_url is null or (official_url ~ '^https://' and length(official_url) <= 2048)),
  genres text[] not null default '{}' check (cardinality(genres) <= 12),
  genre_evidence jsonb not null default '[]'::jsonb check (jsonb_typeof(genre_evidence) = 'array' and jsonb_array_length(genre_evidence) <= 50),
  canonical_entity_id uuid,
  identity_authority text not null default 'AIRE_PROPOSED' check (identity_authority in ('AIRE_PROPOSED','NEXUS_CANONICAL')),
  review_state text not null default 'CANDIDATE' check (review_state in ('CANDIDATE','CONFLICT')),
  conflicts jsonb not null default '[]'::jsonb check (jsonb_typeof(conflicts) = 'array'),
  evidence_count integer not null default 0 check (evidence_count >= 0),
  first_observed_at timestamptz not null default now(),
  last_observed_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists aire_industry_entity_geo_idx on public.aire_industry_entity (market, locality);
create index if not exists aire_industry_entity_label_idx on public.aire_industry_entity (lower(label));

create table if not exists public.aire_industry_entity_key (
  key text primary key check (length(key) between 3 and 512),
  entity_id uuid not null references public.aire_industry_entity (id),
  created_at timestamptz not null default now()
);
create index if not exists aire_industry_entity_key_entity_idx on public.aire_industry_entity_key (entity_id);

-- Industry roles: many per party, each with its own evidence and strength.
create table if not exists public.aire_industry_role (
  entity_id uuid not null references public.aire_industry_entity (id),
  role text not null check (role in (
    'ARTIST','BAND','PERFORMER','DJ',
    'MANAGER','BOOKING_AGENT','PROMOTER','PRODUCER','PUBLICIST','TALENT_BUYER',
    'RECORD_LABEL','BOOKING_AGENCY','MANAGEMENT_COMPANY','PUBLISHER','DISTRIBUTOR',
    'VENUE','VENUE_OPERATOR','FESTIVAL','EVENT_ORGANISER',
    'PRODUCTION_SUPPLIER','SOUND_SUPPLIER','LIGHTING_SUPPLIER','STAGING_SUPPLIER','MARKETING_SERVICE','PR_AGENCY','EVENT_SERVICES')),
  strength text not null check (strength in ('STRONG','MODERATE','WEAK')),
  evidence_refs jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence_refs) = 'array' and jsonb_array_length(evidence_refs) <= 50),
  first_observed_at timestamptz not null default now(),
  last_observed_at timestamptz not null default now(),
  primary key (entity_id, role)
);
create index if not exists aire_industry_role_role_idx on public.aire_industry_role (role);

create table if not exists public.aire_industry_relationship (
  id uuid primary key default gen_random_uuid(),
  from_entity_id uuid not null references public.aire_industry_entity (id),
  relation text not null check (relation in (
    'MANAGES','BOOKS','REPRESENTS_PR','SIGNED_TO','PUBLISHED_BY','DISTRIBUTED_BY','PRODUCED_BY',
    'PROMOTES_AT','PERFORMS_AT','OPERATES','ORGANISES','EMPLOYED_BY','MEMBER_OF','SUPPLIES','BOOKS_TALENT_FOR')),
  to_entity_id uuid not null references public.aire_industry_entity (id),
  strength text not null default 'WEAK' check (strength in ('STRONG','MODERATE','WEAK')),
  confidence numeric(4,3) not null default 0 check (confidence between 0 and 1),
  verification_state text not null default 'UNVERIFIED' check (verification_state in (
    'UNVERIFIED','CORROBORATED','OPERATOR_CONFIRMED','NEXUS_CONFIRMED','DISPUTED','ENDED','REJECTED')),
  confirmation text check (confirmation is null or confirmation in ('OPERATOR_CONFIRMED','OPERATOR_REJECTED')),
  confirmed_by text,
  confirmed_at timestamptz,
  is_current boolean not null default true,
  valid_from date,
  valid_to date,
  review_state text not null default 'CANDIDATE' check (review_state in ('CANDIDATE','CONFLICT')),
  conflicts jsonb not null default '[]'::jsonb check (jsonb_typeof(conflicts) = 'array'),
  source_domains integer not null default 0 check (source_domains >= 0),
  evidence_count integer not null default 0 check (evidence_count >= 0),
  first_observed_at timestamptz not null default now(),
  last_observed_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint aire_industry_relationship_distinct check (from_entity_id <> to_entity_id),
  unique (from_entity_id, relation, to_entity_id)
);
create index if not exists aire_industry_relationship_to_idx on public.aire_industry_relationship (to_entity_id, relation);

-- One row per evidenced statement. Repeat observations of the same statement are reused.
create table if not exists public.aire_industry_relationship_evidence (
  id uuid primary key default gen_random_uuid(),
  relationship_id uuid not null references public.aire_industry_relationship (id),
  fingerprint text not null unique check (length(fingerprint) between 16 and 128),
  assertion text not null check (assertion in ('CURRENT','ENDED','DENIED')),
  strength text not null check (strength in ('STRONG','MODERATE','WEAK')),
  confidence numeric(4,3) not null check (confidence between 0 and 1),
  source_kind text not null check (source_kind in ('FIRST_PARTY_SUBJECT','FIRST_PARTY_COUNTERPARTY','FIRST_PARTY_THIRD','PROVIDER','SECONDARY','OPERATOR')),
  source_url text check (source_url is null or (source_url ~ '^https://' and length(source_url) <= 2048)),
  source_domain text check (source_domain is null or length(source_domain) <= 253),
  evidence_ref text not null check (length(evidence_ref) between 3 and 512),
  excerpt text check (excerpt is null or length(excerpt) <= 280),
  valid_from date,
  valid_to date,
  work_item_id uuid references public.aire_pipeline_work_item (id),
  observed_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists aire_industry_relationship_evidence_rel_idx on public.aire_industry_relationship_evidence (relationship_id, observed_at);

create table if not exists public.aire_industry_relationship_history (
  id bigint generated always as identity primary key,
  relationship_id uuid not null references public.aire_industry_relationship (id),
  from_state text,
  to_state text not null,
  reason text not null check (length(reason) between 3 and 500),
  actor text not null check (length(actor) between 1 and 160),
  created_at timestamptz not null default now()
);
create index if not exists aire_industry_relationship_history_rel_idx on public.aire_industry_relationship_history (relationship_id, created_at);

-- Retained deterministic extraction per stored crawl result (replays reuse it; no recrawl).
create table if not exists public.aire_industry_retained_extraction (
  result_ref text primary key check (length(result_ref) between 8 and 512),
  extraction jsonb not null check (jsonb_typeof(extraction) = 'object' and length(extraction::text) <= 200000),
  created_at timestamptz not null default now()
);

-- Circular-discovery guard: a subject is followed at most once per research root.
create table if not exists public.aire_industry_visit (
  root_key text not null check (length(root_key) between 3 and 512),
  subject_key text not null check (length(subject_key) between 3 and 512),
  depth integer not null check (depth between 0 and 5),
  created_at timestamptz not null default now(),
  primary key (root_key, subject_key)
);

-- Operator referral of an eligible party into the existing prospect qualification workflow.
create table if not exists public.aire_industry_referral (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null unique references public.aire_industry_entity (id),
  strategy text not null check (strategy = 'EVENT_ORGANISER_ENGAGEMENT'),
  state text not null check (state in ('REFERRED','MATCHED_EXISTING')),
  candidate_id uuid,
  reason text not null check (length(reason) between 5 and 500),
  actor text not null,
  created_at timestamptz not null default now()
);

alter table public.aire_industry_entity enable row level security;
alter table public.aire_industry_entity_key enable row level security;
alter table public.aire_industry_role enable row level security;
alter table public.aire_industry_relationship enable row level security;
alter table public.aire_industry_relationship_evidence enable row level security;
alter table public.aire_industry_relationship_history enable row level security;
alter table public.aire_industry_retained_extraction enable row level security;
alter table public.aire_industry_visit enable row level security;
alter table public.aire_industry_referral enable row level security;
revoke all on table public.aire_industry_entity, public.aire_industry_entity_key, public.aire_industry_role,
  public.aire_industry_relationship, public.aire_industry_relationship_evidence, public.aire_industry_relationship_history,
  public.aire_industry_retained_extraction, public.aire_industry_visit, public.aire_industry_referral from public, anon, authenticated;
grant select on table public.aire_industry_entity, public.aire_industry_entity_key, public.aire_industry_role,
  public.aire_industry_relationship, public.aire_industry_relationship_evidence, public.aire_industry_relationship_history,
  public.aire_industry_retained_extraction, public.aire_industry_visit, public.aire_industry_referral to service_role;

create or replace function private.aire_industry_member_role()
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_role text;
begin
  if auth.role() = 'service_role' then
    return 'service_role';
  end if;
  select member.member_role into v_role from public.revenue_members member where member.user_id = auth.uid() and member.active;
  if v_role is null then
    raise exception 'AIRE_PIPELINE_MEMBER_REQUIRED';
  end if;
  return v_role;
end;
$$;

-- Commercial strategies are separate programmes. Only event organiser engagement feeds sales
-- qualification; venue welcome and the supplier catalogue are not sales prospecting.
create or replace function private.aire_industry_strategies(p_entity uuid)
returns text[]
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  -- People are never a commercial strategy: they are recorded by name and role for intelligence only.
  select case when exists (select 1 from public.aire_industry_entity e where e.id = p_entity and e.kind = 'PERSON') then array['INTELLIGENCE_ONLY']
  else coalesce(nullif(array_remove(array[
    case when exists (select 1 from public.aire_industry_role r where r.entity_id = p_entity and r.role in ('PROMOTER','EVENT_ORGANISER','FESTIVAL','TALENT_BUYER')) then 'EVENT_ORGANISER_ENGAGEMENT' end,
    case when exists (select 1 from public.aire_industry_role r where r.entity_id = p_entity and r.role in ('VENUE','VENUE_OPERATOR')) then 'VENUE_WELCOME' end,
    case when exists (select 1 from public.aire_industry_role r where r.entity_id = p_entity and r.role in
      ('PRODUCTION_SUPPLIER','SOUND_SUPPLIER','LIGHTING_SUPPLIER','STAGING_SUPPLIER','MARKETING_SERVICE','PR_AGENCY','EVENT_SERVICES')) then 'INDUSTRY_SUPPLIER_CATALOGUE' end
  ], null), '{}'), array['INTELLIGENCE_ONLY']) end;
$$;

-- Recompute strength, confidence, verification and validity from the evidence. Deterministic.
create or replace function private.aire_industry_rescore(p_rel uuid, p_actor text, p_reason text)
returns public.aire_industry_relationship
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  r public.aire_industry_relationship;
  v_pos_at timestamptz;
  v_domains int;
  v_max int;
  v_conf numeric;
  v_neg public.aire_industry_relationship_evidence;
  v_state text;
  v_current boolean := true;
  v_valid_to date := null;
  v_conflicts jsonb;
begin
  select * into r from public.aire_industry_relationship where id = p_rel for update;
  select max(e.observed_at), count(distinct e.source_domain),
         max(case e.strength when 'STRONG' then 3 when 'MODERATE' then 2 else 1 end), max(e.confidence)
    into v_pos_at, v_domains, v_max, v_conf
    from public.aire_industry_relationship_evidence e where e.relationship_id = p_rel and e.assertion = 'CURRENT';
  select * into v_neg from public.aire_industry_relationship_evidence e
   where e.relationship_id = p_rel and e.assertion in ('ENDED','DENIED') order by e.observed_at desc, e.created_at desc limit 1;
  v_conflicts := r.conflicts;

  if v_neg.id is not null and (v_pos_at is null or v_neg.observed_at >= v_pos_at) then
    if v_neg.assertion = 'ENDED' then
      v_state := 'ENDED'; v_current := false; v_valid_to := coalesce(v_neg.valid_to, v_neg.observed_at::date);
    else
      v_state := 'DISPUTED'; v_current := v_pos_at is not null;
      if v_pos_at is not null and not exists (select 1 from jsonb_array_elements(v_conflicts) c where c->>'code' = 'ASSERTION_CONFLICT') then
        v_conflicts := v_conflicts || jsonb_build_object('code', 'ASSERTION_CONFLICT', 'detail', 'A source denies a relationship another source states.', 'observedAt', v_neg.observed_at);
      end if;
    end if;
  elsif r.confirmation = 'OPERATOR_REJECTED' then
    v_state := 'REJECTED'; v_current := false;
  elsif r.confirmation = 'OPERATOR_CONFIRMED' then
    v_state := 'OPERATOR_CONFIRMED';
  elsif coalesce(v_domains, 0) >= 2 and coalesce(v_max, 1) >= 2 then
    v_state := 'CORROBORATED';
  else
    v_state := 'UNVERIFIED';
  end if;

  update public.aire_industry_relationship x
     set verification_state = v_state,
         is_current = v_current,
         valid_to = v_valid_to,
         strength = case coalesce(v_max, (select max(case e.strength when 'STRONG' then 3 when 'MODERATE' then 2 else 1 end)
                                              from public.aire_industry_relationship_evidence e where e.relationship_id = p_rel))
                      when 3 then 'STRONG' when 2 then 'MODERATE' else 'WEAK' end,
         -- Weak-only evidence never scores above 0.4, however often it repeats.
         confidence = case when coalesce(v_max, 1) <= 1 then least(coalesce(v_conf, 0.3), 0.4)
                           else least(0.95, coalesce(v_conf, 0.5) + 0.1 * greatest(coalesce(v_domains, 1) - 1, 0)) end,
         source_domains = coalesce(v_domains, 0),
         conflicts = v_conflicts,
         review_state = case when jsonb_array_length(v_conflicts) > 0 and x.confirmation is null then 'CONFLICT' else x.review_state end,
         evidence_count = (select count(*)::int from public.aire_industry_relationship_evidence e where e.relationship_id = p_rel),
         updated_at = now()
   where x.id = p_rel
  returning * into r;
  if v_state is distinct from (select h.to_state from public.aire_industry_relationship_history h where h.relationship_id = p_rel order by h.id desc limit 1) then
    insert into public.aire_industry_relationship_history (relationship_id, from_state, to_state, reason, actor)
    values (p_rel, (select h.to_state from public.aire_industry_relationship_history h where h.relationship_id = p_rel order by h.id desc limit 1),
            v_state, p_reason, p_actor);
  end if;
  return r;
end;
$$;

-- Record one party with its identity keys and evidenced roles. Keys are locked in a stable order so
-- concurrent workers cannot create the same party twice. Several matching parties are flagged for
-- Nexus review; AIRE never merges them.
create or replace function public.aire_industry_record_entity(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_keys text[] := coalesce(array(select distinct k from jsonb_array_elements_text(p->'keys') k where length(k) between 3 and 512), '{}');
  v_key text;
  v_ids uuid[];
  v_row public.aire_industry_entity;
  v_conflicts jsonb := '[]'::jsonb;
  v_outcome text;
  v_role text;
  v_strength text := coalesce(nullif(p->>'strength', ''), 'WEAK');
  v_ref text := p->>'evidenceRef';
  v_canonical uuid := nullif(p->>'canonicalEntityId', '')::uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if cardinality(v_keys) = 0 or cardinality(v_keys) > 12 or nullif(trim(p->>'label'), '') is null or v_ref is null
     or coalesce(p->>'kind', '') not in ('PERSON','ORGANISATION','CREATIVE_ENTITY','VENUE') then
    raise exception 'AIRE_INDUSTRY_ENTITY_INVALID';
  end if;
  foreach v_key in array (select array_agg(k order by k) from unnest(v_keys) k) loop
    perform pg_advisory_xact_lock(hashtext('aire-industry-entity:' || v_key));
  end loop;

  select array_agg(distinct k.entity_id) into v_ids from public.aire_industry_entity_key k where k.key = any (v_keys);
  if v_ids is null then
    insert into public.aire_industry_entity (subject_key, kind, label, locality, market, official_url, canonical_entity_id, identity_authority)
    values (v_keys[1], p->>'kind', left(trim(p->>'label'), 300), nullif(p->>'locality', ''), nullif(upper(p->>'market'), ''),
            nullif(p->>'officialUrl', ''), v_canonical, case when v_canonical is null then 'AIRE_PROPOSED' else 'NEXUS_CANONICAL' end)
    returning * into v_row;
    v_outcome := 'CREATED';
  else
    select * into v_row from public.aire_industry_entity where id = any (v_ids) order by first_observed_at, id limit 1 for update;
    v_outcome := 'MATCHED';
    if cardinality(v_ids) > 1 then
      v_conflicts := v_conflicts || jsonb_build_object('code', 'KEY_COLLISION', 'entityIds', to_jsonb(v_ids));
    end if;
    if v_row.kind <> p->>'kind' then
      v_conflicts := v_conflicts || jsonb_build_object('code', 'KIND_MISMATCH', 'existing', v_row.kind, 'observed', p->>'kind', 'evidenceRef', v_ref);
    end if;
    if v_canonical is not null and v_row.canonical_entity_id is not null and v_row.canonical_entity_id <> v_canonical then
      v_conflicts := v_conflicts || jsonb_build_object('code', 'CANONICAL_MISMATCH', 'existing', v_row.canonical_entity_id, 'observed', v_canonical);
    end if;
    update public.aire_industry_entity e
       set aliases = case when lower(e.label) <> lower(trim(p->>'label')) and not (lower(trim(p->>'label')) = any (select lower(a) from unnest(e.aliases) a))
                           and cardinality(e.aliases) < 20 then e.aliases || left(trim(p->>'label'), 300) else e.aliases end,
           locality = coalesce(e.locality, nullif(p->>'locality', '')),
           market = coalesce(e.market, nullif(upper(p->>'market'), '')),
           official_url = coalesce(e.official_url, nullif(p->>'officialUrl', '')),
           canonical_entity_id = coalesce(e.canonical_entity_id, v_canonical),
           identity_authority = case when coalesce(e.canonical_entity_id, v_canonical) is null then 'AIRE_PROPOSED' else 'NEXUS_CANONICAL' end,
           conflicts = case when jsonb_array_length(v_conflicts) > 0 then e.conflicts || v_conflicts else e.conflicts end,
           review_state = case when jsonb_array_length(v_conflicts) > 0 then 'CONFLICT' else e.review_state end,
           last_observed_at = now(), updated_at = now()
     where e.id = v_row.id
    returning * into v_row;
  end if;

  insert into public.aire_industry_entity_key (key, entity_id) select k, v_row.id from unnest(v_keys) k on conflict (key) do nothing;

  for v_role in select jsonb_array_elements_text(coalesce(p->'roles', '[]'::jsonb)) loop
    insert into public.aire_industry_role (entity_id, role, strength, evidence_refs)
    values (v_row.id, v_role, v_strength, jsonb_build_array(v_ref))
    on conflict (entity_id, role) do update
      set strength = case when greatest(case aire_industry_role.strength when 'STRONG' then 3 when 'MODERATE' then 2 else 1 end,
                                        case excluded.strength when 'STRONG' then 3 when 'MODERATE' then 2 else 1 end) = 3 then 'STRONG'
                          when greatest(case aire_industry_role.strength when 'STRONG' then 3 when 'MODERATE' then 2 else 1 end,
                                        case excluded.strength when 'STRONG' then 3 when 'MODERATE' then 2 else 1 end) = 2 then 'MODERATE' else 'WEAK' end,
          evidence_refs = case when aire_industry_role.evidence_refs @> excluded.evidence_refs or jsonb_array_length(aire_industry_role.evidence_refs) >= 50
                               then aire_industry_role.evidence_refs else aire_industry_role.evidence_refs || excluded.evidence_refs end,
          last_observed_at = now();
  end loop;

  -- Genres only from evidence; each genre keeps the reference that supports it.
  if jsonb_array_length(coalesce(p->'genres', '[]'::jsonb)) > 0 then
    update public.aire_industry_entity e
       set genres = (select coalesce(array_agg(g order by g), '{}') from (
                       select g from (select unnest(e.genres) g union select lower(jsonb_array_elements_text(p->'genres'))) u order by g limit 12) gs),
           genre_evidence = case when jsonb_array_length(e.genre_evidence) >= 40 then e.genre_evidence
                                 else e.genre_evidence || jsonb_build_array(jsonb_build_object('genres', p->'genres', 'evidenceRef', v_ref)) end
     where e.id = v_row.id;
  end if;
  update public.aire_industry_entity set evidence_count = evidence_count + 1 where id = v_row.id;

  if v_outcome = 'CREATED' or jsonb_array_length(v_conflicts) > 0 then
    perform private.aire_pipeline_log(nullif(p->>'workItemId', '')::uuid, 'INDUSTRY_ENTITY_' || v_outcome, null, v_row.review_state,
      jsonb_build_object('entityId', v_row.id, 'kind', v_row.kind, 'conflicts', jsonb_array_length(v_conflicts)), 'service_role');
  end if;
  return jsonb_build_object('outcome', v_outcome, 'entityId', v_row.id, 'subjectKey', v_row.subject_key, 'reviewState', v_row.review_state, 'conflicts', v_conflicts);
end;
$$;

create or replace function public.aire_industry_record_relationship(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_from public.aire_industry_entity;
  v_to public.aire_industry_entity;
  v_rel public.aire_industry_relationship;
  v_other public.aire_industry_relationship;
  v_existing public.aire_industry_relationship_evidence;
  v_url text := nullif(p->>'sourceUrl', '');
  v_outcome text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  select e.* into v_from from public.aire_industry_entity e join public.aire_industry_entity_key k on k.entity_id = e.id where k.key = p->>'fromKey';
  select e.* into v_to from public.aire_industry_entity e join public.aire_industry_entity_key k on k.entity_id = e.id where k.key = p->>'toKey';
  if v_from.id is null or v_to.id is null then
    raise exception 'AIRE_INDUSTRY_ENTITY_NOT_FOUND';
  end if;
  if v_from.id = v_to.id or nullif(p->>'fingerprint', '') is null or nullif(p->>'evidenceRef', '') is null
     or (p->>'relation' in ('EMPLOYED_BY','MEMBER_OF') and v_from.kind <> 'PERSON') then
    raise exception 'AIRE_INDUSTRY_RELATIONSHIP_INVALID';
  end if;

  select * into v_existing from public.aire_industry_relationship_evidence where fingerprint = p->>'fingerprint';
  if found then
    update public.aire_industry_relationship set last_observed_at = now() where id = v_existing.relationship_id;
    return jsonb_build_object('outcome', 'EVIDENCE_REUSED', 'relationshipId', v_existing.relationship_id);
  end if;

  insert into public.aire_industry_relationship (from_entity_id, relation, to_entity_id, valid_from)
  values (v_from.id, p->>'relation', v_to.id, nullif(p->>'validFrom', '')::date)
  on conflict (from_entity_id, relation, to_entity_id) do update
    set last_observed_at = now(), valid_from = coalesce(aire_industry_relationship.valid_from, excluded.valid_from)
  returning * into v_rel;
  v_outcome := case when v_rel.first_observed_at = v_rel.last_observed_at then 'CREATED' else 'MATCHED' end;

  insert into public.aire_industry_relationship_evidence (relationship_id, fingerprint, assertion, strength, confidence, source_kind, source_url,
    source_domain, evidence_ref, excerpt, valid_from, valid_to, work_item_id, observed_at)
  values (v_rel.id, p->>'fingerprint', coalesce(nullif(p->>'assertion', ''), 'CURRENT'), coalesce(nullif(p->>'strength', ''), 'WEAK'),
    least(1, greatest(0, coalesce((p->>'confidence')::numeric, 0.3))), p->>'sourceKind', v_url,
    lower(substring(v_url from '^https://(?:www\.)?([^/:?#]+)')), p->>'evidenceRef', left(nullif(p->>'excerpt', ''), 280),
    nullif(p->>'validFrom', '')::date, nullif(p->>'validTo', '')::date, nullif(p->>'workItemId', '')::uuid,
    coalesce((p->>'observedAt')::timestamptz, now()));

  v_rel := private.aire_industry_rescore(v_rel.id, 'service_role', 'Evidence recorded from ' || coalesce(p->>'sourceKind', 'source'));

  -- Two organisations both stated as the current manager or booking agent of the same act: surface
  -- both for review instead of picking one.
  if v_rel.relation in ('MANAGES','BOOKS') and v_rel.is_current and v_from.kind <> 'PERSON' then
    for v_other in
      select r.* from public.aire_industry_relationship r join public.aire_industry_entity f on f.id = r.from_entity_id
       where r.to_entity_id = v_rel.to_entity_id and r.relation = v_rel.relation and r.is_current
         and r.from_entity_id <> v_rel.from_entity_id and f.kind <> 'PERSON'
         -- One source naming two agents (e.g. by territory) is consistent; two sources disagreeing is not.
         and not exists (select 1 from public.aire_industry_relationship_evidence e1
                           join public.aire_industry_relationship_evidence e2 on e2.source_domain = e1.source_domain
                          where e1.relationship_id = r.id and e2.relationship_id = v_rel.id and e1.assertion = 'CURRENT' and e2.assertion = 'CURRENT')
         -- A person and the company they work for are one claim, not two.
         and not exists (select 1 from public.aire_industry_relationship emp
                          where emp.relation = 'EMPLOYED_BY' and ((emp.from_entity_id = r.from_entity_id and emp.to_entity_id = v_rel.from_entity_id)
                             or (emp.from_entity_id = v_rel.from_entity_id and emp.to_entity_id = r.from_entity_id)))
    loop
      update public.aire_industry_relationship x
         set conflicts = x.conflicts || jsonb_build_object('code', 'COMPETING_CLAIM', 'relationshipId', v_other.id, 'fromEntityId', v_other.from_entity_id),
             review_state = case when x.confirmation is null then 'CONFLICT' else x.review_state end, updated_at = now()
       where x.id = v_rel.id and not exists (select 1 from jsonb_array_elements(x.conflicts) c where c->>'relationshipId' = v_other.id::text);
      update public.aire_industry_relationship x
         set conflicts = x.conflicts || jsonb_build_object('code', 'COMPETING_CLAIM', 'relationshipId', v_rel.id, 'fromEntityId', v_rel.from_entity_id),
             review_state = case when x.confirmation is null then 'CONFLICT' else x.review_state end, updated_at = now()
       where x.id = v_other.id and not exists (select 1 from jsonb_array_elements(x.conflicts) c where c->>'relationshipId' = v_rel.id::text);
    end loop;
    select * into v_rel from public.aire_industry_relationship where id = v_rel.id;
  end if;

  perform private.aire_pipeline_log(nullif(p->>'workItemId', '')::uuid, 'INDUSTRY_RELATIONSHIP_' || v_outcome, null, v_rel.verification_state,
    jsonb_build_object('relationshipId', v_rel.id, 'relation', v_rel.relation, 'strength', p->>'strength', 'assertion', coalesce(p->>'assertion', 'CURRENT')), 'service_role');
  return jsonb_build_object('outcome', v_outcome, 'relationshipId', v_rel.id, 'verificationState', v_rel.verification_state,
                            'reviewState', v_rel.review_state, 'isCurrent', v_rel.is_current);
end;
$$;

-- Follow-up guard. VISIT: first time this root reaches the subject. CYCLE: already reached from this
-- root (agency -> artist -> agency). ROOT_LIMIT: the root has used its follow-up allowance.
create or replace function public.aire_industry_visit(p_root text, p_subject text, p_depth integer, p_max integer)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_outcome text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  perform pg_advisory_xact_lock(hashtext('aire-industry-visit:' || p_root));
  if exists (select 1 from public.aire_industry_visit where root_key = p_root and subject_key = p_subject) then
    v_outcome := 'CYCLE';
  elsif (select count(*) from public.aire_industry_visit where root_key = p_root) >= least(greatest(coalesce(p_max, 0), 0), 50) then
    v_outcome := 'ROOT_LIMIT';
  else
    insert into public.aire_industry_visit (root_key, subject_key, depth) values (p_root, p_subject, least(greatest(p_depth, 0), 5));
    return 'VISIT';
  end if;
  perform private.aire_pipeline_log(null, 'INDUSTRY_VISIT_' || v_outcome, null, null,
    jsonb_build_object('rootKey', left(p_root, 200), 'subjectKey', left(p_subject, 200)), 'service_role');
  return v_outcome;
end;
$$;

create or replace function public.aire_industry_retain_extraction(p_result_ref text, p_extraction jsonb)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  insert into public.aire_industry_retained_extraction (result_ref, extraction) values (p_result_ref, p_extraction) on conflict (result_ref) do nothing;
end;
$$;

create or replace function public.aire_industry_retained(p_result_ref text)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  return (select m.extraction from public.aire_industry_retained_extraction m where m.result_ref = p_result_ref);
end;
$$;

-- Operator review. Confirmation needs at least one non-weak current statement: AIRE never turns
-- weak evidence (co-occurrence, secondary mentions) into a confirmed commercial relationship.
create or replace function public.aire_industry_review_relationship(p_id uuid, p_decision text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_actor text := private.aire_pipeline_writer();
  v_rel public.aire_industry_relationship;
begin
  if p_reason is null or length(trim(p_reason)) < 5 then
    raise exception 'AIRE_PIPELINE_REASON_REQUIRED';
  end if;
  select * into v_rel from public.aire_industry_relationship where id = p_id for update;
  if not found then
    raise exception 'AIRE_INDUSTRY_RELATIONSHIP_NOT_FOUND';
  end if;
  if p_decision = 'CONFIRM' then
    if not exists (select 1 from public.aire_industry_relationship_evidence e where e.relationship_id = p_id and e.assertion = 'CURRENT' and e.strength in ('STRONG','MODERATE')) then
      raise exception 'AIRE_INDUSTRY_WEAK_EVIDENCE';
    end if;
    if v_rel.verification_state = 'ENDED' then
      raise exception 'AIRE_INDUSTRY_RELATIONSHIP_ENDED';
    end if;
    update public.aire_industry_relationship set confirmation = 'OPERATOR_CONFIRMED', confirmed_by = v_actor, confirmed_at = now(), review_state = 'CANDIDATE' where id = p_id;
  elsif p_decision = 'REJECT' then
    update public.aire_industry_relationship set confirmation = 'OPERATOR_REJECTED', confirmed_by = v_actor, confirmed_at = now(), review_state = 'CANDIDATE' where id = p_id;
  elsif p_decision = 'MARK_ENDED' then
    insert into public.aire_industry_relationship_evidence (relationship_id, fingerprint, assertion, strength, confidence, source_kind, evidence_ref, excerpt, valid_to, observed_at)
    values (p_id, 'operator-ended:' || md5(p_id::text || clock_timestamp()::text), 'ENDED', 'MODERATE', 0.7, 'OPERATOR',
            'operator-review:' || v_actor, left(p_reason, 280), current_date,
            -- The operator's decision is the latest word, even over evidence stamped later than now().
            greatest(now(), (select max(e.observed_at) + interval '1 second' from public.aire_industry_relationship_evidence e where e.relationship_id = p_id)));
  elsif p_decision = 'REOPEN' then
    update public.aire_industry_relationship set confirmation = null, confirmed_by = null, confirmed_at = null where id = p_id;
  else
    raise exception 'AIRE_INDUSTRY_DECISION_INVALID';
  end if;
  v_rel := private.aire_industry_rescore(p_id, v_actor, 'Operator ' || lower(p_decision) || ': ' || left(trim(p_reason), 400));
  perform private.aire_pipeline_log(null, 'INDUSTRY_RELATIONSHIP_REVIEWED', null, v_rel.verification_state,
    jsonb_build_object('relationshipId', p_id, 'decision', p_decision, 'reason', left(p_reason, 500)), v_actor);
  return jsonb_build_object('relationshipId', p_id, 'verificationState', v_rel.verification_state, 'reviewState', v_rel.review_state, 'isCurrent', v_rel.is_current);
end;
$$;

-- Operator referral into the existing prospect qualification queue. Only event organisers, promoters,
-- festivals and talent buyers qualify; people, unsupported markets, unresolved conflicts and
-- weak-only role evidence are refused. Creates one REVIEW_REQUIRED candidate (relationship UNKNOWN):
-- qualification, not an opportunity, and no outreach. Existing candidates are matched, never changed.
create or replace function public.aire_industry_refer_for_qualification(p_entity_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_actor text := private.aire_pipeline_writer();
  v_entity public.aire_industry_entity;
  v_referral public.aire_industry_referral;
  v_candidate uuid;
  v_run uuid;
  v_host text;
  v_key text;
begin
  if p_reason is null or length(trim(p_reason)) < 5 then
    raise exception 'AIRE_PIPELINE_REASON_REQUIRED';
  end if;
  select * into v_entity from public.aire_industry_entity where id = p_entity_id for update;
  if not found then
    raise exception 'AIRE_INDUSTRY_ENTITY_NOT_FOUND';
  end if;
  select * into v_referral from public.aire_industry_referral where entity_id = p_entity_id;
  if found then
    return jsonb_build_object('outcome', 'ALREADY_REFERRED', 'state', v_referral.state, 'candidateId', v_referral.candidate_id);
  end if;
  if v_entity.kind = 'PERSON' then
    raise exception 'AIRE_INDUSTRY_PERSON_NOT_REFERRABLE';
  end if;
  if not ('EVENT_ORGANISER_ENGAGEMENT' = any (private.aire_industry_strategies(p_entity_id))) then
    raise exception 'AIRE_INDUSTRY_NOT_QUALIFICATION_STRATEGY';
  end if;
  if coalesce(v_entity.market, '') not in ('GB','ZA') then
    raise exception 'AIRE_INDUSTRY_MARKET_UNSUPPORTED';
  end if;
  if v_entity.review_state = 'CONFLICT' then
    raise exception 'AIRE_INDUSTRY_CONFLICT_UNRESOLVED';
  end if;
  if not exists (select 1 from public.aire_industry_role r where r.entity_id = p_entity_id
                  and r.role in ('PROMOTER','EVENT_ORGANISER','FESTIVAL','TALENT_BUYER') and r.strength in ('STRONG','MODERATE')) then
    raise exception 'AIRE_INDUSTRY_WEAK_EVIDENCE';
  end if;

  v_key := 'aire-industry:' || v_entity.subject_key;
  v_host := lower(substring(v_entity.official_url from '^https://(?:www\.)?([^/:?#]+)'));
  select c.id into v_candidate from public.ai_prospect_candidates c
   where c.canonical_key = v_key
      or (v_host is not null and lower(substring(c.website from '^https?://(?:www\.)?([^/:?#]+)')) = v_host)
   order by c.created_at limit 1;
  if v_candidate is not null then
    insert into public.aire_industry_referral (entity_id, strategy, state, candidate_id, reason, actor)
    values (p_entity_id, 'EVENT_ORGANISER_ENGAGEMENT', 'MATCHED_EXISTING', v_candidate, left(trim(p_reason), 500), v_actor)
    returning * into v_referral;
  else
    insert into public.ai_prospect_discovery_runs (territory_code, focus, status, budget, summary, provider, created_by, completed_at)
    values (v_entity.market, 'ALL', 'COMPLETED', '{"maxCandidates":1,"maxSearchCalls":0}'::jsonb,
            jsonb_build_object('source', 'aire_industry_catalogue', 'referral', true, 'outreach', false),
            'aire-industry-catalogue', auth.uid(), now())
    returning id into v_run;
    insert into public.ai_prospect_candidates (discovery_run_id, canonical_key, candidate_name, organiser_name, website, territory_code,
      origin, status, relationship, facts, inferences, unknowns, source_urls)
    values (v_run, v_key, v_entity.label, v_entity.label, v_entity.official_url, v_entity.market, 'ORGANISATION_FIRST', 'REVIEW_REQUIRED', 'UNKNOWN',
      (select coalesce(jsonb_agg(jsonb_build_object('fact', 'industryRole', 'value', r.role, 'strength', r.strength, 'evidenceRefs', r.evidence_refs)), '[]'::jsonb)
         from public.aire_industry_role r where r.entity_id = p_entity_id),
      '[]'::jsonb,
      jsonb_build_array('Commercial fit, buyer and contact are not established; qualification decides.'),
      case when v_entity.official_url is null then '[]'::jsonb else jsonb_build_array(v_entity.official_url) end)
    returning id into v_candidate;
    insert into public.aire_industry_referral (entity_id, strategy, state, candidate_id, reason, actor)
    values (p_entity_id, 'EVENT_ORGANISER_ENGAGEMENT', 'REFERRED', v_candidate, left(trim(p_reason), 500), v_actor)
    returning * into v_referral;
  end if;
  perform private.aire_pipeline_log(null, 'INDUSTRY_REFERRED_' || v_referral.state, null, 'REVIEW_REQUIRED',
    jsonb_build_object('entityId', p_entity_id, 'candidateId', v_candidate, 'reason', left(p_reason, 500)), v_actor);
  return jsonb_build_object('outcome', v_referral.state, 'candidateId', v_candidate);
end;
$$;

-- Directory read model: filter by role, kind, genre (evidenced), market, locality, relation, text.
-- No contact values are returned for any party.
create or replace function public.aire_industry_directory(p jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_role text := private.aire_industry_member_role();
  v_limit int := least(greatest(coalesce((p->>'limit')::int, 50), 1), 100);
  v_offset int := greatest(coalesce((p->>'offset')::int, 0), 0);
  v_q text := nullif(lower(trim(p->>'q')), '');
begin
  return (
    with filtered as (
      select e.* from public.aire_industry_entity e
       where (v_q is null or lower(e.label) like '%' || v_q || '%' or exists (select 1 from unnest(e.aliases) a where lower(a) like '%' || v_q || '%'))
         and (nullif(p->>'role', '') is null or exists (select 1 from public.aire_industry_role r where r.entity_id = e.id and r.role = p->>'role'))
         and (nullif(p->>'kind', '') is null or e.kind = p->>'kind')
         and (nullif(p->>'genre', '') is null or lower(p->>'genre') = any (e.genres))
         and (nullif(p->>'market', '') is null or e.market = upper(p->>'market'))
         and (nullif(p->>'locality', '') is null or lower(e.locality) = lower(p->>'locality'))
         and (nullif(p->>'relation', '') is null or exists (select 1 from public.aire_industry_relationship x
               where x.relation = p->>'relation' and (x.from_entity_id = e.id or x.to_entity_id = e.id)))
         and (nullif(p->>'strategy', '') is null or (p->>'strategy') = any (private.aire_industry_strategies(e.id)))
    )
    select jsonb_build_object(
      'viewerRole', v_role,
      'total', (select count(*)::int from filtered),
      'items', coalesce((select jsonb_agg(row_to_json(i)) from (
        select f.id, f.subject_key as "subjectKey", f.kind, f.label, f.aliases, f.locality, f.market, f.official_url as "officialUrl", f.genres,
               f.identity_authority as "identityAuthority", f.canonical_entity_id as "canonicalEntityId", f.review_state as "reviewState",
               (select coalesce(jsonb_agg(jsonb_build_object('role', r.role, 'strength', r.strength) order by r.role), '[]'::jsonb)
                  from public.aire_industry_role r where r.entity_id = f.id) as roles,
               (select count(*)::int from public.aire_industry_relationship x where x.from_entity_id = f.id or x.to_entity_id = f.id) as "relationshipCount",
               (select count(*)::int from public.aire_industry_relationship x where (x.from_entity_id = f.id or x.to_entity_id = f.id)
                   and x.verification_state in ('CORROBORATED','OPERATOR_CONFIRMED','NEXUS_CONFIRMED')) as "verifiedRelationshipCount",
               private.aire_industry_strategies(f.id) as strategies,
               (select jsonb_build_object('state', rf.state, 'candidateId', rf.candidate_id) from public.aire_industry_referral rf where rf.entity_id = f.id) as referral,
               f.last_observed_at as "lastObservedAt"
          from filtered f order by f.label, f.id limit v_limit offset v_offset) i), '[]'::jsonb)
    ));
end;
$$;

create or replace function public.aire_industry_dossier(p_entity_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_role text := private.aire_industry_member_role();
  v_entity public.aire_industry_entity;
  v_keys text[];
begin
  select * into v_entity from public.aire_industry_entity where id = p_entity_id;
  if not found then
    raise exception 'AIRE_INDUSTRY_ENTITY_NOT_FOUND';
  end if;
  select array_agg(k.key) into v_keys from public.aire_industry_entity_key k where k.entity_id = p_entity_id;
  return jsonb_build_object(
    'viewerRole', v_role,
    'entity', jsonb_build_object('id', v_entity.id, 'subjectKey', v_entity.subject_key, 'kind', v_entity.kind, 'label', v_entity.label,
      'aliases', v_entity.aliases, 'locality', v_entity.locality, 'market', v_entity.market, 'officialUrl', v_entity.official_url,
      'genres', v_entity.genres, 'genreEvidence', v_entity.genre_evidence, 'identityAuthority', v_entity.identity_authority,
      'canonicalEntityId', v_entity.canonical_entity_id, 'reviewState', v_entity.review_state, 'conflicts', v_entity.conflicts,
      'identityKeys', to_jsonb(v_keys), 'firstObservedAt', v_entity.first_observed_at, 'lastObservedAt', v_entity.last_observed_at,
      'contactPolicy', case when v_entity.kind = 'PERSON' then 'PERSON_NAME_AND_ROLE_ONLY' else 'NO_CONTACT_VALUES_IN_CATALOGUE' end),
    'roles', (select coalesce(jsonb_agg(jsonb_build_object('role', r.role, 'strength', r.strength, 'evidenceRefs', r.evidence_refs,
                'firstObservedAt', r.first_observed_at, 'lastObservedAt', r.last_observed_at) order by r.role), '[]'::jsonb)
                from public.aire_industry_role r where r.entity_id = p_entity_id),
    'strategies', to_jsonb(private.aire_industry_strategies(p_entity_id)),
    'referral', (select jsonb_build_object('state', rf.state, 'candidateId', rf.candidate_id, 'reason', rf.reason, 'createdAt', rf.created_at)
                   from public.aire_industry_referral rf where rf.entity_id = p_entity_id),
    'relationships', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', x.id, 'direction', case when x.from_entity_id = p_entity_id then 'OUTGOING' else 'INCOMING' end, 'relation', x.relation,
        'counterpart', jsonb_build_object('id', c.id, 'label', c.label, 'kind', c.kind),
        'strength', x.strength, 'confidence', x.confidence, 'verificationState', x.verification_state, 'reviewState', x.review_state,
        'isCurrent', x.is_current, 'validFrom', x.valid_from, 'validTo', x.valid_to, 'conflicts', x.conflicts, 'sourceDomains', x.source_domains,
        'firstObservedAt', x.first_observed_at, 'lastObservedAt', x.last_observed_at,
        'evidence', (select coalesce(jsonb_agg(jsonb_build_object('assertion', ev.assertion, 'strength', ev.strength, 'confidence', ev.confidence,
                       'sourceKind', ev.source_kind, 'sourceUrl', ev.source_url, 'evidenceRef', ev.evidence_ref, 'excerpt', ev.excerpt,
                       'validFrom', ev.valid_from, 'validTo', ev.valid_to, 'observedAt', ev.observed_at) order by ev.observed_at), '[]'::jsonb)
                       from public.aire_industry_relationship_evidence ev where ev.relationship_id = x.id),
        'history', (select coalesce(jsonb_agg(jsonb_build_object('fromState', h.from_state, 'toState', h.to_state, 'reason', h.reason,
                       'actor', case when h.actor like 'member:%' then 'operator' else h.actor end, 'at', h.created_at) order by h.id), '[]'::jsonb)
                       from public.aire_industry_relationship_history h where h.relationship_id = x.id)
      ) order by x.is_current desc, x.relation, c.label), '[]'::jsonb)
      from public.aire_industry_relationship x
      join public.aire_industry_entity c on c.id = case when x.from_entity_id = p_entity_id then x.to_entity_id else x.from_entity_id end
      where x.from_entity_id = p_entity_id or x.to_entity_id = p_entity_id),
    -- Live Circuit / discovery tie-in: Slice 4 event relationships recorded under the same keys.
    'events', (select coalesce(jsonb_agg(jsonb_build_object('eventId', ev.id, 'title', ev.title, 'localDate', ev.local_date, 'venueLabel', ev.venue_label,
                 'locality', ev.locality, 'relation', d.relation, 'status', ev.status, 'reviewState', ev.review_state) order by ev.local_date), '[]'::jsonb)
                 from public.aire_discovery_relationship d
                 join public.aire_discovery_event ev on 'event:' || ev.id::text = d.to_key
                where d.from_key = any (v_keys) and d.relation in ('PERFORMS_AT','PROMOTES')),
    'venueEvents', (select coalesce(jsonb_agg(jsonb_build_object('eventId', ev.id, 'title', ev.title, 'localDate', ev.local_date, 'performers', ev.performers) order by ev.local_date), '[]'::jsonb)
                 from public.aire_discovery_event ev where ev.venue_subject_key = any (v_keys)),
    'research', jsonb_build_object(
      'followUps', (select count(*)::int from public.aire_industry_visit v where v.subject_key = any (v_keys)),
      'roots', (select coalesce(jsonb_agg(distinct v.root_key), '[]'::jsonb) from public.aire_industry_visit v where v.subject_key = any (v_keys)),
      'workItems', (select coalesce(jsonb_agg(jsonb_build_object('purpose', w.purpose, 'state', w.state, 'holdReason', w.hold_reason, 'depth', w.depth) order by w.created_at desc), '[]'::jsonb)
                      from (select * from public.aire_pipeline_work_item w0 where w0.subject_key = any (v_keys) order by w0.created_at desc limit 10) w))
  );
end;
$$;

create or replace function public.aire_industry_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_role text := private.aire_industry_member_role();
begin
  return jsonb_build_object(
    'generatedAt', now(),
    'viewerRole', v_role,
    'control', (select jsonb_build_object('paused', c.paused, 'killSwitch', c.kill_switch, 'paidProvidersEnabled', c.paid_providers_enabled,
                 'structuredProvidersEnabled', c.structured_providers_enabled) from public.aire_pipeline_control c where c.singleton),
    'metrics', jsonb_build_object(
      'entities', (select count(*)::int from public.aire_industry_entity),
      'multiRoleEntities', (select count(*)::int from (select entity_id from public.aire_industry_role group by entity_id having count(*) > 1) m),
      'people', (select count(*)::int from public.aire_industry_entity where kind = 'PERSON'),
      'relationships', (select count(*)::int from public.aire_industry_relationship),
      'currentRelationships', (select count(*)::int from public.aire_industry_relationship where is_current),
      'historicalRelationships', (select count(*)::int from public.aire_industry_relationship where not is_current),
      'conflicts', (select count(*)::int from public.aire_industry_relationship where review_state = 'CONFLICT')
                   + (select count(*)::int from public.aire_industry_entity where review_state = 'CONFLICT'),
      'weakOnly', (select count(*)::int from public.aire_industry_relationship where strength = 'WEAK'),
      'evidence', (select count(*)::int from public.aire_industry_relationship_evidence),
      'duplicatesPrevented', (select coalesce(sum(evidence_count - 1), 0)::int from public.aire_industry_entity),
      'followUps', (select count(*)::int from public.aire_industry_visit),
      'cyclesPrevented', (select count(*)::int from public.aire_pipeline_work_event where event = 'INDUSTRY_VISIT_CYCLE'),
      'rootLimitsReached', (select count(*)::int from public.aire_pipeline_work_event where event = 'INDUSTRY_VISIT_ROOT_LIMIT'),
      'referrals', (select count(*)::int from public.aire_industry_referral)),
    'byRole', (select coalesce(jsonb_object_agg(role, n), '{}'::jsonb) from (select role, count(*)::int n from public.aire_industry_role group by role) r),
    'byVerification', (select coalesce(jsonb_object_agg(verification_state, n), '{}'::jsonb)
                         from (select verification_state, count(*)::int n from public.aire_industry_relationship group by verification_state) v),
    'genres', (select coalesce(jsonb_object_agg(g, n), '{}'::jsonb) from (select g, count(*)::int n from public.aire_industry_entity, unnest(genres) g group by g) gs),
    -- Grouped states for handoff readiness (no row-level data).
    'entityStates', (select coalesce(jsonb_agg(row_to_json(s)), '[]'::jsonb) from (
        select kind, review_state as "reviewState", (canonical_entity_id is not null) as canonical, count(*)::int as n
          from public.aire_industry_entity group by kind, review_state, (canonical_entity_id is not null)) s),
    'relationshipStates', (select coalesce(jsonb_agg(row_to_json(s)), '[]'::jsonb) from (
        select relation, verification_state as "verificationState", review_state as "reviewState", is_current as "isCurrent", count(*)::int as n
          from public.aire_industry_relationship group by relation, verification_state, review_state, is_current) s),
    'linkedEvents', (select count(distinct d.to_key)::int from public.aire_discovery_relationship d
                      where d.relation = 'PERFORMS_AT' and d.from_key in (select key from public.aire_industry_entity_key)),
    'cities', (select coalesce(jsonb_agg(row_to_json(c) order by c.entities desc, c.locality), '[]'::jsonb) from (
        select e.market, coalesce(e.locality, 'Unplaced') as locality, count(*)::int as entities,
               count(*) filter (where exists (select 1 from public.aire_industry_role r where r.entity_id = e.id and r.role in ('ARTIST','BAND','PERFORMER','DJ')))::int as artists,
               count(*) filter (where exists (select 1 from public.aire_industry_role r where r.entity_id = e.id and r.role in ('MANAGER','BOOKING_AGENT','PROMOTER','PRODUCER','PUBLICIST','TALENT_BUYER')))::int as professionals,
               count(*) filter (where exists (select 1 from public.aire_industry_role r where r.entity_id = e.id and r.role in ('RECORD_LABEL','BOOKING_AGENCY','MANAGEMENT_COMPANY','PUBLISHER','DISTRIBUTOR','EVENT_ORGANISER')))::int as organisations,
               count(*) filter (where exists (select 1 from public.aire_industry_role r where r.entity_id = e.id and r.role in ('VENUE','VENUE_OPERATOR','FESTIVAL')))::int as "venuesAndFestivals",
               count(*) filter (where exists (select 1 from public.aire_industry_role r where r.entity_id = e.id and r.role in
                 ('PRODUCTION_SUPPLIER','SOUND_SUPPLIER','LIGHTING_SUPPLIER','STAGING_SUPPLIER','MARKETING_SERVICE','PR_AGENCY','EVENT_SERVICES')))::int as suppliers
          from public.aire_industry_entity e group by e.market, coalesce(e.locality, 'Unplaced')) c),
    'reviewQueue', (select coalesce(jsonb_agg(row_to_json(q)), '[]'::jsonb) from (
        select x.id, x.relation, f.id as "fromId", f.label as "fromLabel", f.kind as "fromKind", t.id as "toId", t.label as "toLabel", t.kind as "toKind",
               x.strength, x.confidence, x.verification_state as "verificationState", x.review_state as "reviewState", x.is_current as "isCurrent",
               x.conflicts, x.evidence_count as "evidenceCount", x.source_domains as "sourceDomains", x.last_observed_at as "lastObservedAt"
          from public.aire_industry_relationship x
          join public.aire_industry_entity f on f.id = x.from_entity_id
          join public.aire_industry_entity t on t.id = x.to_entity_id
         where x.confirmation is null and (x.review_state = 'CONFLICT' or x.verification_state in ('UNVERIFIED','DISPUTED'))
           and x.relation in ('MANAGES','BOOKS','REPRESENTS_PR','SIGNED_TO','PUBLISHED_BY','DISTRIBUTED_BY','PRODUCED_BY','OPERATES','ORGANISES','SUPPLIES','PROMOTES_AT','BOOKS_TALENT_FOR','EMPLOYED_BY')
         order by (x.review_state = 'CONFLICT') desc, x.last_observed_at desc limit 100) q),
    'referrals', (select coalesce(jsonb_agg(jsonb_build_object('entityId', rf.entity_id, 'label', e.label, 'state', rf.state, 'candidateId', rf.candidate_id, 'createdAt', rf.created_at)
                    order by rf.created_at desc), '[]'::jsonb)
                    from public.aire_industry_referral rf join public.aire_industry_entity e on e.id = rf.entity_id)
  );
end;
$$;

revoke all on function private.aire_industry_member_role() from public, anon;
revoke all on function private.aire_industry_strategies(uuid) from public, anon;
revoke all on function private.aire_industry_rescore(uuid, text, text) from public, anon, authenticated;
revoke all on function public.aire_industry_record_entity(jsonb) from public, anon, authenticated;
revoke all on function public.aire_industry_record_relationship(jsonb) from public, anon, authenticated;
revoke all on function public.aire_industry_visit(text, text, integer, integer) from public, anon, authenticated;
revoke all on function public.aire_industry_retain_extraction(text, jsonb) from public, anon, authenticated;
revoke all on function public.aire_industry_retained(text) from public, anon, authenticated;
revoke all on function public.aire_industry_review_relationship(uuid, text, text) from public, anon;
revoke all on function public.aire_industry_refer_for_qualification(uuid, text) from public, anon;
revoke all on function public.aire_industry_directory(jsonb) from public, anon;
revoke all on function public.aire_industry_dossier(uuid) from public, anon;
revoke all on function public.aire_industry_overview() from public, anon;
grant execute on function private.aire_industry_member_role() to authenticated, service_role;
grant execute on function private.aire_industry_strategies(uuid) to authenticated, service_role;
grant execute on function public.aire_industry_record_entity(jsonb) to service_role;
grant execute on function public.aire_industry_record_relationship(jsonb) to service_role;
grant execute on function public.aire_industry_visit(text, text, integer, integer) to service_role;
grant execute on function public.aire_industry_retain_extraction(text, jsonb) to service_role;
grant execute on function public.aire_industry_retained(text) to service_role;
grant execute on function public.aire_industry_review_relationship(uuid, text, text) to authenticated, service_role;
grant execute on function public.aire_industry_refer_for_qualification(uuid, text) to authenticated, service_role;
grant execute on function public.aire_industry_directory(jsonb) to authenticated, service_role;
grant execute on function public.aire_industry_dossier(uuid) to authenticated, service_role;
grant execute on function public.aire_industry_overview() to authenticated, service_role;
