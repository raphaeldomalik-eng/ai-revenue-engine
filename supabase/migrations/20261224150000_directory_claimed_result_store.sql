-- A directory visit stores its result only while its own receipt is open and its deadline has not passed.
-- The receipt row is locked for the write, so a late visit can never overwrite a newer attempt's result.
-- Additive: store_nexus_directory_result is unchanged and still does the write.
create function public.store_nexus_directory_result_claimed(p_key text,p_result jsonb,p_reservation_key text,p_deadline timestamptz) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public set statement_timeout to '10s' set lock_timeout to '5s' as $$
declare held public.nexus_directory_work_receipt;
begin
 select * into held from public.nexus_directory_work_receipt where reservation_key=p_reservation_key for update;
 if not found or held.state<>'RESERVED' or held.lease_until<=clock_timestamp() then return jsonb_build_object('state','CLAIM_LOST'); end if;
 if p_deadline is null or clock_timestamp()>p_deadline then return jsonb_build_object('state','DEADLINE_EXCEEDED'); end if;
 return public.store_nexus_directory_result(p_key,p_result);
end $$;
revoke all on function public.store_nexus_directory_result_claimed(text,jsonb,text,timestamptz) from public,anon,authenticated;
grant execute on function public.store_nexus_directory_result_claimed(text,jsonb,text,timestamptz) to service_role;
