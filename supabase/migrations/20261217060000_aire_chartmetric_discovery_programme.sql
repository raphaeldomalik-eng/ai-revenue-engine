-- Recurring Music Discovery programme (Prestige-Nexus#137, owner approval 17 December 2026).
-- Basic bulk discovery only: about 35 credits and never more than 40 in a calendar month, 11 approved genres (Britpop
-- not queried until its Chartmetric classification is verified). Additive: nothing existing is changed and nothing is
-- spent by this migration. Spending needs the programme flag, the live switch, the credential and the monthly allowance
-- opened below, which the broker reserves atomically.
--
--   aire_chartmetric_open_discovery_month   opens one allowance for the current UTC month, at most 40 credits, valid
--                                           only for that month, and never beside another active Music Discovery allowance.
--   aire_chartmetric_record_discovery_page  keeps every artist ever returned (first seen, last seen, times seen) and
--                                           reports how many on a page were new and how many seen before. History is kept.
--   aire_chartmetric_record_discovery_run   stores each run's receipt: credits, requests, new and repeat artists.

set local lock_timeout = '5s';

create table if not exists public.aire_chartmetric_discovery_observation (
  cm_artist text primary key check (length(cm_artist) between 1 and 40),
  name text check (name is null or length(name) <= 300),
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null,
  times_seen integer not null default 1 check (times_seen >= 1),
  first_query text not null,
  last_query text not null,
  last_kind text not null,
  latest_row jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.aire_chartmetric_discovery_page (
  period text not null check (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  run_key text not null,
  kind text not null check (kind in ('UNDISCOVERED_MONTHLY','DEVELOPING_WEEKLY','FIRST_RELEASE_WEEKLY')),
  query_id text not null,
  observed_at timestamptz not null,
  row_count integer not null check (row_count >= 0),
  new_artists integer not null check (new_artists >= 0),
  repeat_artists integer not null check (repeat_artists >= 0),
  primary key (period, run_key, kind, query_id)
);

create table if not exists public.aire_chartmetric_discovery_run (
  run_key text primary key,
  period text not null,
  week_start date not null,
  stopped_because text not null,
  credits_charged integer not null check (credits_charged >= 0),
  requests integer not null check (requests >= 0),
  new_artists integer not null check (new_artists >= 0),
  repeat_artists integer not null check (repeat_artists >= 0),
  receipt jsonb not null,
  recorded_at timestamptz not null default now()
);

alter table public.aire_chartmetric_discovery_observation enable row level security;
alter table public.aire_chartmetric_discovery_page enable row level security;
alter table public.aire_chartmetric_discovery_run enable row level security;
revoke all on public.aire_chartmetric_discovery_observation, public.aire_chartmetric_discovery_page, public.aire_chartmetric_discovery_run
  from public, anon, authenticated;

create or replace function public.aire_chartmetric_open_discovery_month(p_period text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_start timestamptz;
  v_end timestamptz;
  v_id text := 'music-discovery-' || p_period;
  v_row public.aire_chartmetric_allowance;
  v_spent integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;
  if p_period is null or p_period !~ '^\d{4}-(0[1-9]|1[0-2])$' then
    raise exception 'CHARTMETRIC_DISCOVERY_PERIOD_INVALID';
  end if;
  v_start := (p_period || '-01 00:00:00+00')::timestamptz;
  v_end := v_start + interval '1 month';
  if now() < v_start or now() >= v_end then
    raise exception 'CHARTMETRIC_DISCOVERY_PERIOD_NOT_CURRENT';
  end if;

  select * into v_row from public.aire_chartmetric_allowance where allowance_id = v_id;
  if found then
    return jsonb_build_object('status', 'EXISTS', 'allowanceId', v_id, 'maxCredits', v_row.max_credits,
                              'creditsConsumed', v_row.credits_consumed + v_row.credits_reserved);
  end if;

  -- An enabled allowance whose window has passed cannot spend; stop it holding the single enabled slot.
  update public.aire_chartmetric_allowance set enabled = false, updated_at = now()
   where programme = 'MUSIC_DISCOVERY' and enabled and valid_until <= now();
  if exists (select 1 from public.aire_chartmetric_allowance where programme = 'MUSIC_DISCOVERY' and enabled) then
    return jsonb_build_object('status', 'OTHER_ALLOWANCE_ACTIVE', 'allowanceId', null, 'maxCredits', 0, 'creditsConsumed', 0);
  end if;

  -- The 40-credit ceiling is for the whole calendar month, so credits any earlier Music Discovery allowance already spent
  -- in this month (the December pilot, for one) come off it. A month that is already spent opens nothing.
  select coalesce(sum(credits_consumed + credits_reserved), 0) into v_spent from public.aire_chartmetric_allowance
   where programme = 'MUSIC_DISCOVERY' and valid_from >= v_start and valid_from < v_end;
  if v_spent >= 40 then
    return jsonb_build_object('status', 'MONTH_BUDGET_SPENT', 'allowanceId', null, 'maxCredits', 0, 'creditsConsumed', v_spent);
  end if;
  insert into public.aire_chartmetric_allowance (allowance_id, enabled, max_credits, programme, valid_from, valid_until, updated_by)
  values (v_id, true, 40 - v_spent, 'MUSIC_DISCOVERY', v_start, v_end, 'discovery-programme');
  return jsonb_build_object('status', 'OPENED', 'allowanceId', v_id, 'maxCredits', 40 - v_spent, 'creditsConsumed', 0);
end;
$$;

create or replace function public.aire_chartmetric_discovery_month_status(p_period text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;
  return jsonb_build_object('monthlyDone',
    (select count(distinct query_id) >= 10 from public.aire_chartmetric_discovery_page
      where period = p_period and kind = 'UNDISCOVERED_MONTHLY'));
end;
$$;

create or replace function public.aire_chartmetric_record_discovery_page(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_at timestamptz := (p->>'observedAt')::timestamptz;
  v_period text := to_char(v_at at time zone 'UTC', 'YYYY-MM');
  v_prior public.aire_chartmetric_discovery_page;
  v_new integer;
  v_repeat integer;
  v_rows integer := jsonb_array_length(coalesce(p->'rows', '[]'::jsonb));
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;
  if p->>'runKey' is null or p->>'queryId' is null or p->>'kind' is null then
    raise exception 'CHARTMETRIC_DISCOVERY_PAGE_INVALID';
  end if;
  -- The same page of the same run is never counted twice.
  select * into v_prior from public.aire_chartmetric_discovery_page
   where period = v_period and run_key = p->>'runKey' and kind = p->>'kind' and query_id = p->>'queryId';
  if found then
    return jsonb_build_object('newArtists', v_prior.new_artists, 'repeatArtists', v_prior.repeat_artists);
  end if;

  with incoming as (
    select distinct on (r->>'cm_artist') r->>'cm_artist' as cm_artist, left(r->>'name', 300) as name, r
      from jsonb_array_elements(p->'rows') r
     where r->>'cm_artist' is not null and length(r->>'cm_artist') <= 40
  ), upserted as (
    insert into public.aire_chartmetric_discovery_observation as o
      (cm_artist, name, first_seen_at, last_seen_at, times_seen, first_query, last_query, last_kind, latest_row)
    select cm_artist, name, v_at, v_at, 1, p->>'queryId', p->>'queryId', p->>'kind', jsonb_strip_nulls(r) from incoming
    on conflict (cm_artist) do update set
      name = coalesce(excluded.name, o.name), last_seen_at = greatest(o.last_seen_at, excluded.last_seen_at),
      times_seen = o.times_seen + 1, last_query = excluded.last_query, last_kind = excluded.last_kind,
      latest_row = excluded.latest_row, updated_at = now()
    returning (xmax = 0) as inserted
  )
  select count(*) filter (where inserted), count(*) filter (where not inserted) into v_new, v_repeat from upserted;

  insert into public.aire_chartmetric_discovery_page (period, run_key, kind, query_id, observed_at, row_count, new_artists, repeat_artists)
  values (v_period, p->>'runKey', p->>'kind', p->>'queryId', v_at, v_rows, v_new, v_repeat);
  return jsonb_build_object('newArtists', v_new, 'repeatArtists', v_repeat);
end;
$$;

create or replace function public.aire_chartmetric_record_discovery_run(p jsonb)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;
  insert into public.aire_chartmetric_discovery_run
    (run_key, period, week_start, stopped_because, credits_charged, requests, new_artists, repeat_artists, receipt)
  values (p->>'runKey', p->>'period', (p->>'weekStart')::date, p->>'stoppedBecause', (p->>'creditsCharged')::int,
          (p->>'requests')::int, (p->>'newArtists')::int, (p->>'repeatArtists')::int, p)
  on conflict (run_key) do update set
    stopped_because = excluded.stopped_because, credits_charged = greatest(public.aire_chartmetric_discovery_run.credits_charged, excluded.credits_charged),
    requests = excluded.requests, new_artists = excluded.new_artists, repeat_artists = excluded.repeat_artists, receipt = excluded.receipt, recorded_at = now();
end;
$$;

revoke all on function public.aire_chartmetric_open_discovery_month(text) from public, anon, authenticated;
revoke all on function public.aire_chartmetric_discovery_month_status(text) from public, anon, authenticated;
revoke all on function public.aire_chartmetric_record_discovery_page(jsonb) from public, anon, authenticated;
revoke all on function public.aire_chartmetric_record_discovery_run(jsonb) from public, anon, authenticated;
grant execute on function public.aire_chartmetric_open_discovery_month(text) to service_role;
grant execute on function public.aire_chartmetric_discovery_month_status(text) to service_role;
grant execute on function public.aire_chartmetric_record_discovery_page(jsonb) to service_role;
grant execute on function public.aire_chartmetric_record_discovery_run(jsonb) to service_role;
