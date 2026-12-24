# Directory visit deadline: precondition before a server release

A visit on the render server writes no result later than 280 s after the request arrived. Nexus relies on one upper
limit of 600 s after the request's own timestamp (300 s signature age + 280 s + the database's write limit).

That holds only while the database limits the API's writes to 8 s. Read it before the release starts (read only):

```sql
select rolname, rolconfig from pg_roles where rolname = 'authenticator';
```

Expected: `rolconfig` contains `statement_timeout=8s`. Read on 24 December 2026: `statement_timeout=8s`,
`lock_timeout=8s`; `service_role` sets none of its own. If it is missing or longer, stop and tell the programme lead.

Also relied on: an ended or released attempt makes its own queue entry (queue_id, not the venue) wait the policy's retry backoff (24 h in every
policy read that day), and `store_nexus_directory_result` never replaces a result that did not fail. Nexus reuses a
request key only more than 900 s after the request (a fixed minimum, set by the programme lead).

Another queue entry of the same venue may start at once. That is enough for two different actions of one venue: each
sends its own request key, so their results are separate rows, and the store function refuses a different request under
the same key. Read the reservation and completion functions again on the day of the release, with the setting above.

## A write in progress at the deadline

The database client does not retry a write and sets no time limit of its own. A visit therefore waits at most 20 s more
for a result write that began in time, then closes its receipt `DEADLINE_EXCEEDED`. A result can appear at most 18 s
after its write was sent (10 s waiting for a database connection, the API's default, plus the 8 s statement limit):
598 s after the request's timestamp. A request held back in the network has no limit the sender can prove; Nexus
keeps its own lower limit of 900 s before it reuses a key.
