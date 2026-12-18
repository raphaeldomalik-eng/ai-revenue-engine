-- Standard weekly Chartmetric acquisition (owner decision MI-16; Prestige-Nexus#137): rows are tagged by career stage.
-- Additive: the earlier profile and kind values stay valid.
alter table public.aire_chartmetric_discovery_page drop constraint if exists aire_chartmetric_discovery_page_profile_check;
alter table public.aire_chartmetric_discovery_page add constraint aire_chartmetric_discovery_page_profile_check
  check (profile is null or profile in ('E','G','D_LOW','D_MAIN','F','UNDISCOVERED','DEVELOPING','MID_LEVEL'));
alter table public.aire_chartmetric_discovery_page drop constraint if exists aire_chartmetric_discovery_page_kind_check;
alter table public.aire_chartmetric_discovery_page add constraint aire_chartmetric_discovery_page_kind_check
  check (kind in ('UNDISCOVERED_MONTHLY','DEVELOPING_WEEKLY','FIRST_RELEASE_WEEKLY','EXPLOSIVE_GROWTH','GROWTH','STAGE_WEEKLY'));
alter table public.aire_chartmetric_discovery_row drop constraint if exists aire_chartmetric_discovery_row_profile_check;
alter table public.aire_chartmetric_discovery_row add constraint aire_chartmetric_discovery_row_profile_check
  check (profile in ('E','G','D_LOW','D_MAIN','F','UNDISCOVERED','DEVELOPING','MID_LEVEL'));
