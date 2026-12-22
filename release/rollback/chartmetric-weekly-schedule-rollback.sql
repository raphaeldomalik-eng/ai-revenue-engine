-- Rollback for 20261222030000_aire_chartmetric_weekly_schedule.sql. Allowance and ledger rows are kept.
update public.aire_chartmetric_allowance set enabled = false, updated_at = now(), updated_by = 'MI-16 schedule rolled back'
 where allowance_id like 'music-discovery-mi16-run-%' and enabled;
drop function if exists public.aire_chartmetric_open_weekly_run(date);
drop function if exists public.aire_chartmetric_close_weekly_run(text);