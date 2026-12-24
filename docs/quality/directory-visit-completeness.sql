-- The one agreed count of successful directory visits: complete, incomplete, unknown. Read only.
-- A receipt says so itself (receipt.incomplete) from the recovery slice on. Older receipts are not rewritten: their
-- stored result is read. No crawl status anywhere means unknown, which is never counted as complete.
set statement_timeout = '1800ms';
set enable_nestloop = off;
with w as materialized (
  select coalesce(receipt->>'action', 'ENRICH_VERIFIED_VENUE') as action, receipt->>'resultRef' as ref,
         (receipt->>'incomplete')::boolean as incomplete
  from public.nexus_directory_work_receipt
  where state = 'COMPLETED'
), r as materialized (
  select request_id,
         coalesce(result_payload->'crawl'->>'status', result_payload->'directoryCrawlReceipt'->>'status') as status
  from public.nexus_executor_results
  where request_id in (select ref from w where incomplete is null)
)
select w.action,
       case when w.incomplete is false or (w.incomplete is null and r.status = 'COMPLETED') then 'complete'
            when w.incomplete is true or (w.incomplete is null and r.status is not null) then 'incomplete'
            else 'unknown' end as visit,
       count(*)
from w left join r on r.request_id = w.ref
group by 1, 2
order by 1, 2;
