-- Music Intelligence allocation (Prestige-Nexus#137): Growth and Explosive Growth profiles, with every stored row tagged by
-- run, profile, genre, offset and observation time. Additive: the stage-based kinds stay valid, nothing is dropped.
alter table public.aire_chartmetric_discovery_page
  add column if not exists profile text check (profile is null or profile in ('E','G','D_LOW','D_MAIN','F')),
  add column if not exists genre_slug text,
  add column if not exists row_offset integer not null default 0 check (row_offset >= 0);
alter table public.aire_chartmetric_discovery_page drop constraint if exists aire_chartmetric_discovery_page_kind_check;
alter table public.aire_chartmetric_discovery_page add constraint aire_chartmetric_discovery_page_kind_check
  check (kind in ('UNDISCOVERED_MONTHLY','DEVELOPING_WEEKLY','FIRST_RELEASE_WEEKLY','EXPLOSIVE_GROWTH','GROWTH'));

alter table public.aire_chartmetric_discovery_run alter column week_start drop not null;
alter table public.aire_chartmetric_discovery_run add column if not exists plan text;

-- One row per artist per page: the contract Music Intelligence ingests. Matching is by provider id (cm_artist) only.
create table if not exists public.aire_chartmetric_discovery_row (
  run_key text not null,
  query_id text not null,
  profile text not null check (profile in ('E','G','D_LOW','D_MAIN','F')),
  genre_slug text not null,
  row_offset integer not null check (row_offset >= 0),
  position integer not null check (position >= 0),
  observed_at timestamptz not null,
  cm_artist text not null check (length(cm_artist) between 1 and 40),
  name text check (name is null or length(name) <= 300),
  provider_row jsonb not null,
  new_artist boolean not null,
  primary key (run_key, query_id, cm_artist)
);
alter table public.aire_chartmetric_discovery_row enable row level security;
revoke all on public.aire_chartmetric_discovery_row from public, anon, authenticated;
create index if not exists aire_chartmetric_discovery_row_observed on public.aire_chartmetric_discovery_row (observed_at, profile, genre_slug);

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
  v_offset integer := coalesce((p->>'offset')::integer, 0);
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;
  if p->>'runKey' is null or p->>'queryId' is null or p->>'kind' is null then
    raise exception 'CHARTMETRIC_DISCOVERY_PAGE_INVALID';
  end if;
  select * into v_prior from public.aire_chartmetric_discovery_page
   where period = v_period and run_key = p->>'runKey' and kind = p->>'kind' and query_id = p->>'queryId';
  if found then
    return jsonb_build_object('newArtists', v_prior.new_artists, 'repeatArtists', v_prior.repeat_artists);
  end if;

  create temp table if not exists pg_temp.cm_incoming (cm_artist text, name text, r jsonb, pos integer, is_new boolean) on commit drop;
  truncate pg_temp.cm_incoming;
  insert into pg_temp.cm_incoming (cm_artist, name, r, pos, is_new)
  select distinct on (x.r->>'cm_artist') x.r->>'cm_artist', left(x.r->>'name', 300), x.r, (x.ord - 1)::integer,
         not exists (select 1 from public.aire_chartmetric_discovery_observation o where o.cm_artist = x.r->>'cm_artist')
    from jsonb_array_elements(p->'rows') with ordinality as x(r, ord)
   where x.r->>'cm_artist' is not null and length(x.r->>'cm_artist') <= 40
   order by x.r->>'cm_artist', x.ord;

  insert into public.aire_chartmetric_discovery_observation as o
    (cm_artist, name, first_seen_at, last_seen_at, times_seen, first_query, last_query, last_kind, latest_row)
  select cm_artist, name, v_at, v_at, 1, p->>'queryId', p->>'queryId', p->>'kind', jsonb_strip_nulls(r) from pg_temp.cm_incoming
  on conflict (cm_artist) do update set
    name = coalesce(excluded.name, o.name), last_seen_at = greatest(o.last_seen_at, excluded.last_seen_at),
    times_seen = o.times_seen + 1, last_query = excluded.last_query, last_kind = excluded.last_kind,
    latest_row = excluded.latest_row, updated_at = now();

  select count(*) filter (where is_new), count(*) filter (where not is_new) into v_new, v_repeat from pg_temp.cm_incoming;

  if p->>'profile' is not null then
    insert into public.aire_chartmetric_discovery_row
      (run_key, query_id, profile, genre_slug, row_offset, position, observed_at, cm_artist, name, provider_row, new_artist)
    select p->>'runKey', p->>'queryId', p->>'profile', p->>'genreSlug', v_offset, pos, v_at, cm_artist, name, jsonb_strip_nulls(r), is_new
      from pg_temp.cm_incoming
    on conflict (run_key, query_id, cm_artist) do nothing;
  end if;

  insert into public.aire_chartmetric_discovery_page (period, run_key, kind, query_id, observed_at, row_count, new_artists, repeat_artists, profile, genre_slug, row_offset)
  values (v_period, p->>'runKey', p->>'kind', p->>'queryId', v_at, v_rows, v_new, v_repeat, p->>'profile', p->>'genreSlug', v_offset);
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
    (run_key, period, week_start, plan, stopped_because, credits_charged, requests, new_artists, repeat_artists, receipt)
  values (p->>'runKey', p->>'period', nullif(p->>'weekStart', '')::date, p->>'plan', p->>'stoppedBecause', (p->>'creditsCharged')::int,
          (p->>'requests')::int, (p->>'newArtists')::int, (p->>'repeatArtists')::int, p)
  on conflict (run_key) do update set
    stopped_because = excluded.stopped_because, credits_charged = greatest(public.aire_chartmetric_discovery_run.credits_charged, excluded.credits_charged),
    requests = excluded.requests, new_artists = excluded.new_artists, repeat_artists = excluded.repeat_artists, receipt = excluded.receipt, recorded_at = now();
end;
$$;

revoke all on function public.aire_chartmetric_record_discovery_page(jsonb) from public, anon, authenticated;
revoke all on function public.aire_chartmetric_record_discovery_run(jsonb) from public, anon, authenticated;
grant execute on function public.aire_chartmetric_record_discovery_page(jsonb) to service_role;
grant execute on function public.aire_chartmetric_record_discovery_run(jsonb) to service_role;
